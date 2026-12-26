import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { round1, sanitizePath } from './schema.mjs';
import { collectWorkerAudit } from './worker-audit.mjs';

const MIB = 1024 * 1024;
const MAX_DIR_DEPTH = 3;
const MAX_ENTRIES_PER_DIR = 3000;
const BRAIN_FULL_SCAN_CONV_LIMIT = 24;
const DIR_CACHE_TTL_MS = 180_000;
const CACHE_DIR_TTL_MS = 300_000;
const TASK_LOGS_RECENT_WINDOW_MS = 60 * 60 * 1000;
const TASK_LOGS_ACTIVE_RECHECK_MS = 3_000;
const TASK_LOGS_ACTIVE_WINDOW_SEC = 300;
const TASK_LOGS_WARN_BYTES = 2 * MIB;
const TASK_LOGS_STALE_AGE_MS = 24 * 60 * 60 * 1000;
const TASK_LOG_FILE_RE = /^task-[^/\\]+\.log$/i;
const MAX_TASK_LOGS_PER_DIR = 512;
const WORKSPACE_CHILD_TTL_MS = 15_000;
const ORCA_FULL_PARSE_LIMIT_BYTES = 4 * MIB;
const ORCA_TAIL_READ_BYTES = 512 * 1024;
const MAGPIE_YML_BOUNDED_BYTES = 64 * 1024;
const MAX_SETTINGS_PARSE_BYTES = 2 * MIB;

const MAX_DIR_TREE_CACHE = 1024;
const MAX_TASK_LOGS_CACHE = 1024;
const MAX_SMALL_CACHE = 64;

export const ANTIGRAVITY_PRODUCT_DIRS = Object.freeze([
  'antigravity',
  'antigravity-ide',
  'antigravity-cli',
]);

const DIR_TREE_CACHE = new Map();
const TASK_LOGS_DIR_CACHE = new Map();
const CODEX_LOCKS_CACHE = new Map();
const ORCA_HANG_CACHE = new Map();
const MAGPIE_PLUGINS_CACHE = new Map();
const WORKSPACE_REPO_CACHE = new Map();
const WORKSPACE_SETTINGS_CACHE = new Map();

function setBounded(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function statOrNull(targetPath) {
  try {
    return fs.statSync(targetPath, { throwIfNoEntry: false }) || null;
  } catch {
    return null;
  }
}

function readTailTextBounded(filePath, fileSize, maxTailBytes) {
  const bytesToRead = Math.min(fileSize, maxTailBytes);
  const offset = Math.max(0, fileSize - bytesToRead);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(bytesToRead);
    const read = fs.readSync(fd, buf, 0, bytesToRead, offset);
    return buf.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readHeadAndTailBounded(filePath, fileSize, chunkBytes) {
  if (fileSize <= chunkBytes * 2) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const headBuf = Buffer.allocUnsafe(chunkBytes);
    const tailBuf = Buffer.allocUnsafe(chunkBytes);
    const headRead = fs.readSync(fd, headBuf, 0, chunkBytes, 0);
    const tailRead = fs.readSync(fd, tailBuf, 0, chunkBytes, fileSize - chunkBytes);
    return `${headBuf.subarray(0, headRead).toString('utf8')}\n${tailBuf.subarray(0, tailRead).toString('utf8')}`;
  } finally {
    fs.closeSync(fd);
  }
}

export const ANTIGRAVITY_CACHE_SUBDIRS = Object.freeze([
  'Cache',
  'Code Cache',
  'GPUCache',
  'GrShaderCache',
  'ShaderCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
]);

export function resolveAntigravityUserDataDir(homeDir = os.homedir(), platform = process.platform) {
  if (platform === 'win32') {
    return path.join(homeDir, 'AppData', 'Roaming', 'Antigravity');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Antigravity');
  }
  return path.join(homeDir, '.config', 'Antigravity');
}

function fileSizeMb(filePath) {
  const st = statOrNull(filePath);
  return st && st.isFile() ? round1(st.size / MIB) : 0;
}

function isDirTreeCacheValid(cached, nowMs, ttlMs = DIR_CACHE_TTL_MS) {
  if (nowMs - cached.cachedAtMs > ttlMs) return false;
  for (let i = 0; i < cached.dirMtimes.length; i += 1) {
    const [dirPath, mtimeMs] = cached.dirMtimes[i];
    const st = statOrNull(dirPath);
    if (!st || !st.isDirectory() || st.mtimeMs !== mtimeMs) {
      return false;
    }
    if (Math.abs(cached.cachedAtMs - mtimeMs) < 50) {
      return false;
    }
  }
  if (cached.sampleFile) {
    const sf = statOrNull(cached.sampleFile.path);
    if (!sf || sf.mtimeMs !== cached.sampleFile.mtimeMs || sf.size !== cached.sampleFile.size) {
      return false;
    }
  }
  return true;
}

function scanDirStats(
  rootDir,
  maxDepth = MAX_DIR_DEPTH,
  maxEntries = MAX_ENTRIES_PER_DIR,
  ttlMs = DIR_CACHE_TTL_MS
) {
  const resolvedRoot = path.resolve(rootDir);
  const rootStat = statOrNull(resolvedRoot);
  if (!rootStat || !rootStat.isDirectory()) {
    return { files: 0, sizeMb: 0, truncated: false };
  }

  const cacheKey = `${resolvedRoot}\0${maxDepth}\0${maxEntries}`;
  const nowMs = Date.now();
  const cached = DIR_TREE_CACHE.get(cacheKey);
  if (cached && isDirTreeCacheValid(cached, nowMs, ttlMs)) {
    return cached.result;
  }

  let files = 0;
  let bytes = 0;
  let visited = 0;
  let truncated = false;
  let sampleFile = null;
  const dirMtimes = [[resolvedRoot, rootStat.mtimeMs]];
  const stack = [{ dir: resolvedRoot, depth: 0, isRoot: true }];

  while (stack.length > 0) {
    const { dir, depth, isRoot } = stack.pop();
    if (!isRoot && dirMtimes.length < 32) {
      const dst = statOrNull(dir);
      if (!dst) continue;
      dirMtimes.push([dir, dst.mtimeMs]);
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      visited += 1;
      if (visited > maxEntries) {
        truncated = true;
        const res = { files, sizeMb: round1(bytes / MIB), truncated };
        setBounded(
          DIR_TREE_CACHE,
          cacheKey,
          { cachedAtMs: nowMs, dirMtimes, sampleFile, result: res },
          MAX_DIR_TREE_CACHE
        );
        return res;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          stack.push({ dir: full, depth: depth + 1, isRoot: false });
        }
      } else if (entry.isFile()) {
        files += 1;
        try {
          const st = fs.statSync(full);
          bytes += st.size;
          if (!sampleFile || st.size > sampleFile.size) {
            sampleFile = { path: full, mtimeMs: st.mtimeMs, size: st.size };
          }
        } catch {
          // transient file
        }
      }
    }
  }

  const result = { files, sizeMb: round1(bytes / MIB), truncated };
  setBounded(
    DIR_TREE_CACHE,
    cacheKey,
    { cachedAtMs: nowMs, dirMtimes, sampleFile, result },
    MAX_DIR_TREE_CACHE
  );
  return result;
}

export function collectCodexTelemetry(homeDir = os.homedir()) {
  const codexDir = path.join(homeDir, '.codex');
  const codexStat = statOrNull(codexDir);
  if (!codexStat || !codexStat.isDirectory()) {
    return {
      installed: false,
      threadHistoryMb: 0,
      logsDbMb: 0,
      codexWalMb: 0,
      activeWriterLocks: 0,
    };
  }

  let activeWriterLocks = 0;
  const locksDir = path.resolve(codexDir, 'thread-writer-locks');
  const locksStat = statOrNull(locksDir);
  if (locksStat && locksStat.isDirectory()) {
    const cachedLocks = CODEX_LOCKS_CACHE.get(locksDir);
    if (cachedLocks && cachedLocks.mtimeMs === locksStat.mtimeMs) {
      activeWriterLocks = cachedLocks.count;
    } else {
      try {
        activeWriterLocks = fs.readdirSync(locksDir).length;
        setBounded(
          CODEX_LOCKS_CACHE,
          locksDir,
          { mtimeMs: locksStat.mtimeMs, count: activeWriterLocks },
          MAX_SMALL_CACHE
        );
      } catch {
        activeWriterLocks = 0;
      }
    }
  }

  return {
    installed: true,
    threadHistoryMb: fileSizeMb(path.join(codexDir, 'thread_history_1.sqlite')),
    logsDbMb: fileSizeMb(path.join(codexDir, 'logs_2.sqlite')),
    codexWalMb: fileSizeMb(path.join(codexDir, 'sqlite', 'codex.db-wal')),
    activeWriterLocks,
  };
}

const DURATION_MS_RE = /"durationMs"\s*:\s*([0-9]+(?:\.[0-9]+)?)/g;

export function collectOrcaTelemetry(homeDir = os.homedir()) {
  const orcaDir = path.join(homeDir, 'AppData', 'Roaming', 'Orca');
  const hangPath = path.resolve(orcaDir, 'main-thread-hang.json');
  const hangStat = statOrNull(hangPath);
  if (!hangStat || !hangStat.isFile()) {
    return {
      installed: fs.existsSync(orcaDir),
      stallCount: 0,
      maxStallMs: 0,
    };
  }

  const cached = ORCA_HANG_CACHE.get(hangPath);
  if (cached && cached.mtimeMs === hangStat.mtimeMs && cached.size === hangStat.size) {
    return cached.result;
  }

  let result;
  try {
    if (hangStat.size <= ORCA_FULL_PARSE_LIMIT_BYTES) {
      const parsed = JSON.parse(fs.readFileSync(hangPath, 'utf8'));
      const obs = Array.isArray(parsed?.observations) ? parsed.observations : [];
      let maxStallMs = 0;
      for (let i = 0; i < obs.length; i += 1) {
        const dur = Number(obs[i]?.durationMs) || 0;
        if (dur > maxStallMs) maxStallMs = dur;
      }
      result = {
        installed: true,
        stallCount: obs.length,
        maxStallMs,
      };
    } else {
      const tailText = readTailTextBounded(hangPath, hangStat.size, ORCA_TAIL_READ_BYTES);
      let stallCount = 0;
      let maxStallMs = 0;
      DURATION_MS_RE.lastIndex = 0;
      let m;
      while ((m = DURATION_MS_RE.exec(tailText)) !== null) {
        stallCount += 1;
        const dur = Number(m[1]) || 0;
        if (dur > maxStallMs) maxStallMs = dur;
      }
      result = {
        installed: true,
        stallCount,
        maxStallMs,
      };
    }
  } catch {
    result = {
      installed: true,
      stallCount: 0,
      maxStallMs: 0,
    };
  }

  setBounded(
    ORCA_HANG_CACHE,
    hangPath,
    { mtimeMs: hangStat.mtimeMs, size: hangStat.size, result },
    MAX_SMALL_CACHE
  );
  return result;
}

const MAGPIE_PRESET_RE = /^(?:\uFEFF)?preset[ \t]*:[ \t]*(['"]?)([a-zA-Z0-9_-]+)\1(?=[ \t]*(?:#.*)?(?:\r?$))/m;

export function parseJsoncObject(raw) {
  const input = String(raw ?? '').replace(/^\uFEFF/, '');
  let stripped = '';
  let inString = false;
  let escape = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      stripped += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    stripped += ch;
    i += 1;
  }

  let cleaned = '';
  inString = false;
  escape = false;
  for (let j = 0; j < stripped.length; j += 1) {
    const ch = stripped[j];
    if (inString) {
      cleaned += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < stripped.length && /\s/.test(stripped[k])) k += 1;
      if (stripped[k] === '}' || stripped[k] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Root JSONC value is not an object' };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function collectMagpieTelemetry(homeDir = os.homedir()) {
  const magpieDir = path.join(homeDir, '.config', 'magpie');
  const dirStat = statOrNull(magpieDir);
  if (!dirStat || !dirStat.isDirectory()) {
    return {
      installed: false,
      usageJsonlMb: 0,
      preset: null,
    };
  }

  const usageJsonlMb = fileSizeMb(path.join(magpieDir, 'usage.jsonl'));
  let preset = null;
  const pluginsYml = path.resolve(magpieDir, 'plugins.yml');
  const pluginsStat = statOrNull(pluginsYml);
  if (pluginsStat && pluginsStat.isFile()) {
    const cached = MAGPIE_PLUGINS_CACHE.get(pluginsYml);
    if (cached && cached.mtimeMs === pluginsStat.mtimeMs && cached.size === pluginsStat.size) {
      preset = cached.preset;
    } else {
      try {
        const content = readHeadAndTailBounded(pluginsYml, pluginsStat.size, MAGPIE_YML_BOUNDED_BYTES);
        const match = MAGPIE_PRESET_RE.exec(content);
        preset = match ? match[2] : null;
      } catch {
        preset = null;
      }
      setBounded(
        MAGPIE_PLUGINS_CACHE,
        pluginsYml,
        { mtimeMs: pluginsStat.mtimeMs, size: pluginsStat.size, preset },
        MAX_SMALL_CACHE
      );
    }
  }

  return {
    installed: true,
    usageJsonlMb,
    preset,
  };
}

function scanTaskLogsDirCached(tasksDir, product, conversationId, nowMs) {
  const resolved = path.resolve(tasksDir);
  const dirStat = statOrNull(resolved);
  if (!dirStat || !dirStat.isDirectory()) {
    TASK_LOGS_DIR_CACHE.delete(resolved);
    return [];
  }

  const cached = TASK_LOGS_DIR_CACHE.get(resolved);
  if (cached && cached.dirMtimeMs === dirStat.mtimeMs) {
    if (!cached.hasRecentFiles) {
      if (nowMs - cached.cachedAtMs <= DIR_CACHE_TTL_MS) {
        return cached.files;
      }
    } else if (nowMs - cached.lastActiveStatMs < TASK_LOGS_ACTIVE_RECHECK_MS) {
      return cached.files;
    } else {
      // NTFS in-place O_TRUNC rewrites update file mtime/size without changing parent dir mtime.
      let hasRecent = false;
      const updated = [];
      for (let i = 0; i < cached.files.length; i += 1) {
        const item = cached.files[i];
        if (nowMs - item.mtimeMs <= TASK_LOGS_RECENT_WINDOW_MS) {
          const st = statOrNull(item.fullPath);
          if (!st || !st.isFile()) continue;
          const fresh = {
            ...item,
            bytes: st.size,
            mtimeMs: st.mtimeMs,
          };
          if (nowMs - fresh.mtimeMs <= TASK_LOGS_RECENT_WINDOW_MS) hasRecent = true;
          updated.push(fresh);
        } else {
          updated.push(item);
        }
      }
      cached.files = updated;
      cached.hasRecentFiles = hasRecent;
      cached.lastActiveStatMs = nowMs;
      return updated;
    }
  }

  let entries;
  try {
    entries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  let hasRecentFiles = false;
  const limit = Math.min(entries.length, MAX_TASK_LOGS_PER_DIR);
  for (let i = 0; i < limit; i += 1) {
    const entry = entries[i];
    if (!entry || !TASK_LOG_FILE_RE.test(entry.name)) continue;
    if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
    if (entry.isFile && !entry.isFile()) continue;
    const fullPath = path.join(resolved, entry.name);
    const st = statOrNull(fullPath);
    if (!st || !st.isFile()) continue;
    if (nowMs - st.mtimeMs <= TASK_LOGS_RECENT_WINDOW_MS) {
      hasRecentFiles = true;
    }
    files.push({
      product,
      conversationId,
      file: entry.name,
      fullPath,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
    });
  }

  setBounded(
    TASK_LOGS_DIR_CACHE,
    resolved,
    {
      dirMtimeMs: dirStat.mtimeMs,
      cachedAtMs: nowMs,
      lastActiveStatMs: nowMs,
      hasRecentFiles,
      files,
    },
    MAX_TASK_LOGS_CACHE
  );
  return files;
}

export function collectBrainTelemetry(homeDir = os.homedir(), { nowMs = Date.now() } = {}) {
  const primaryBrainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  const primaryStat = statOrNull(primaryBrainDir);
  const existingProductBrains = [];
  for (let p = 0; p < ANTIGRAVITY_PRODUCT_DIRS.length; p += 1) {
    const product = ANTIGRAVITY_PRODUCT_DIRS[p];
    const bDir = path.join(homeDir, '.gemini', product, 'brain');
    const bStat = product === 'antigravity' ? primaryStat : statOrNull(bDir);
    if (bStat && bStat.isDirectory()) {
      existingProductBrains.push({ product, brainDir: bDir });
    }
  }

  if (existingProductBrains.length === 0) {
    return {
      installed: false,
      conversationCount: 0,
      largestConversation: null,
      largestTranscript: null,
      recentTranscripts: [],
      taskLogs: {
        totalFiles: 0,
        totalMb: 0,
        oversizedCount: 0,
        activeOversizedCount: 0,
        staleOversizedCount: 0,
        reclaimableStaleMb: 0,
        largest: null,
        topFiles: [],
      },
    };
  }

  let conversationCount = 0;
  let largestConversation = null;
  let largestTranscript = null;
  const transcripts = [];
  const allTaskLogs = [];
  const primaryConvs = [];
  const activeCutoffMs = nowMs - TASK_LOGS_ACTIVE_WINDOW_SEC * 1000;
  const staleCutoffMs = nowMs - TASK_LOGS_STALE_AGE_MS;

  for (let p = 0; p < existingProductBrains.length; p += 1) {
    const { product, brainDir } = existingProductBrains[p];
    const isPrimary = product === 'antigravity';
    let entries;
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (let i = 0; i < entries.length; i += 1) {
      const d = entries[i];
      if (!d.isDirectory()) continue;
      const convDir = path.join(brainDir, d.name);

      const tasksDir = path.join(convDir, '.system_generated', 'tasks');
      const taskItems = scanTaskLogsDirCached(tasksDir, product, d.name, nowMs);
      let convTaskBytes = 0;
      let convLatestTaskMtime = 0;
      for (let t = 0; t < taskItems.length; t += 1) {
        const ti = taskItems[t];
        allTaskLogs.push(ti);
        convTaskBytes += ti.bytes;
        if (ti.mtimeMs > convLatestTaskMtime) convLatestTaskMtime = ti.mtimeMs;
      }

      if (isPrimary) {
        conversationCount += 1;
        const transcriptPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
        const st = statOrNull(transcriptPath);
        let transcriptBytes = 0;
        let latestMtimeMs = convLatestTaskMtime;
        if (st && st.isFile()) {
          transcriptBytes = st.size;
          if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
          const item = {
            id: d.name,
            bytes: st.size,
            sizeMb: round1(st.size / MIB),
            mtimeMs: st.mtimeMs,
            mtimeIso: new Date(st.mtimeMs).toISOString(),
          };
          transcripts.push(item);
          if (!largestTranscript || item.bytes > largestTranscript.bytes) {
            largestTranscript = { id: item.id, sizeMb: item.sizeMb, bytes: item.bytes };
          }
        } else if (latestMtimeMs === 0) {
          const cst = statOrNull(convDir);
          if (cst) latestMtimeMs = cst.mtimeMs;
        }
        primaryConvs.push({
          id: d.name,
          convDir,
          transcriptBytes,
          latestMtimeMs,
          taskBytes: convTaskBytes,
          taskCount: taskItems.length,
        });
      }
    }
  }

  let deepScanTargets = primaryConvs;
  if (primaryConvs.length > BRAIN_FULL_SCAN_CONV_LIMIT) {
    const selectedIds = new Set();
    const pickTop = (comparator, count) => {
      const sorted = primaryConvs.slice().sort(comparator);
      for (let i = 0; i < sorted.length && i < count; i += 1) {
        selectedIds.add(sorted[i].id);
      }
    };
    pickTop((a, b) => b.transcriptBytes - a.transcriptBytes, 12);
    pickTop((a, b) => b.latestMtimeMs - a.latestMtimeMs, 12);
    pickTop((a, b) => b.taskBytes - a.taskBytes, 8);
    pickTop((a, b) => b.taskCount - a.taskCount, 4);
    deepScanTargets = primaryConvs.filter((c) => selectedIds.has(c.id));
  }

  for (let i = 0; i < deepScanTargets.length; i += 1) {
    const conv = deepScanTargets[i];
    const stats = scanDirStats(conv.convDir, MAX_DIR_DEPTH, MAX_ENTRIES_PER_DIR);
    if (!largestConversation || stats.sizeMb > largestConversation.sizeMb) {
      largestConversation = { id: conv.id, files: stats.files, sizeMb: stats.sizeMb };
    }
  }

  transcripts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const recentTranscripts = transcripts.slice(0, 5).map(({ id, sizeMb, bytes, mtimeIso }) => ({
    id,
    sizeMb,
    bytes,
    mtimeIso,
  }));

  let totalTaskBytes = 0;
  let oversizedCount = 0;
  let activeOversizedCount = 0;
  let staleOversizedCount = 0;
  let reclaimableStaleBytes = 0;
  for (let i = 0; i < allTaskLogs.length; i += 1) {
    const item = allTaskLogs[i];
    totalTaskBytes += item.bytes;
    if (item.bytes >= TASK_LOGS_WARN_BYTES) {
      oversizedCount += 1;
      if (item.mtimeMs >= activeCutoffMs) {
        activeOversizedCount += 1;
      } else if (item.mtimeMs <= staleCutoffMs) {
        staleOversizedCount += 1;
        reclaimableStaleBytes += item.bytes;
      }
    }
  }

  allTaskLogs.sort((a, b) => b.bytes - a.bytes || b.mtimeMs - a.mtimeMs);
  const formatTaskLogEntry = (item) => {
    const ageSec = Math.max(0, Math.round((nowMs - item.mtimeMs) / 1000));
    return {
      product: item.product,
      conversationId: item.conversationId,
      file: item.file,
      path: sanitizePath(item.fullPath, homeDir),
      bytes: item.bytes,
      sizeMb: round1(item.bytes / MIB),
      mtimeIso: new Date(item.mtimeMs).toISOString(),
      ageSec,
      isActive: item.mtimeMs >= activeCutoffMs,
    };
  };
  const topFiles = allTaskLogs.slice(0, 5).map(formatTaskLogEntry);
  const largest = topFiles.length > 0 ? topFiles[0] : null;

  return {
    installed: true,
    conversationCount,
    largestConversation,
    largestTranscript,
    recentTranscripts,
    taskLogs: {
      totalFiles: allTaskLogs.length,
      totalMb: round1(totalTaskBytes / MIB),
      oversizedCount,
      activeOversizedCount,
      staleOversizedCount,
      reclaimableStaleMb: round1(reclaimableStaleBytes / MIB),
      largest,
      topFiles,
    },
  };
}

function inspectWorkspaceRepoStructure(dir) {
  const resolvedDir = path.resolve(dir);
  const dirStat = statOrNull(resolvedDir);
  if (!dirStat || !dirStat.isDirectory() || fs.existsSync(path.join(resolvedDir, '.git'))) {
    return { isParentWithoutGit: false, childRepos: [] };
  }

  const nowMs = Date.now();
  const cached = WORKSPACE_REPO_CACHE.get(resolvedDir);
  if (
    cached &&
    cached.mtimeMs === dirStat.mtimeMs &&
    nowMs - cached.cachedAtMs < WORKSPACE_CHILD_TTL_MS
  ) {
    return cached.result;
  }

  const childRepos = [];
  try {
    const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry.isDirectory() && fs.existsSync(path.join(resolvedDir, entry.name, '.git'))) {
        childRepos.push(entry.name);
      }
    }
  } catch {
    return { isParentWithoutGit: false, childRepos: [] };
  }

  const result = {
    isParentWithoutGit: childRepos.length >= 1,
    childRepos: childRepos.slice(0, 5),
  };
  setBounded(
    WORKSPACE_REPO_CACHE,
    resolvedDir,
    { mtimeMs: dirStat.mtimeMs, cachedAtMs: nowMs, result },
    MAX_SMALL_CACHE
  );
  return result;
}

function inspectWorkspaceDir(dir, homeDir) {
  const settingsPath = path.resolve(dir, '.vscode', 'settings.json');
  const displayPath = sanitizePath(settingsPath, homeDir);
  const { isParentWithoutGit, childRepos } = inspectWorkspaceRepoStructure(dir);

  const settingsStat = statOrNull(settingsPath);
  if (!settingsStat || !settingsStat.isFile()) {
    return {
      path: displayPath,
      exists: false,
      configured: false,
      watcherRules: 0,
      isParentWithoutGit,
      childRepos,
    };
  }

  const cachedSettings = WORKSPACE_SETTINGS_CACHE.get(settingsPath);
  if (
    cachedSettings &&
    cachedSettings.mtimeMs === settingsStat.mtimeMs &&
    cachedSettings.size === settingsStat.size
  ) {
    return {
      path: displayPath,
      exists: true,
      configured: cachedSettings.configured,
      watcherRules: cachedSettings.watcherRules,
      isParentWithoutGit,
      childRepos,
    };
  }

  let configured = false;
  let watcherRules = 0;
  try {
    if (settingsStat.size <= MAX_SETTINGS_PARSE_BYTES) {
      const parsed = parseJsoncObject(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed.ok) {
        const cfg = parsed.value;
        const w = cfg?.['files.watcherExclude'] || {};
        configured = Boolean(
          w['**/node_modules/**'] && w['**/.git/objects/**'] && cfg?.['workbench.reduceMotion'] === 'on'
        );
        watcherRules = Object.keys(w).length;
      }
    }
  } catch {
    configured = false;
    watcherRules = 0;
  }

  setBounded(
    WORKSPACE_SETTINGS_CACHE,
    settingsPath,
    { mtimeMs: settingsStat.mtimeMs, size: settingsStat.size, configured, watcherRules },
    MAX_SMALL_CACHE
  );

  return {
    path: displayPath,
    exists: true,
    configured,
    watcherRules,
    isParentWithoutGit,
    childRepos,
  };
}

export function collectAntigravityCacheTelemetry(
  homeDir = os.homedir(),
  { platform = process.platform, userDataDir = null } = {}
) {
  const baseDir = path.resolve(userDataDir || resolveAntigravityUserDataDir(homeDir, platform));
  const displayBase = sanitizePath(baseDir, homeDir);
  const baseStat = statOrNull(baseDir);
  if (!baseStat || !baseStat.isDirectory()) {
    return {
      installed: false,
      userDataDir: displayBase,
      totalMb: 0,
      totalFiles: 0,
      breakdown: {},
      partitionCount: 0,
      partitionCacheMb: 0,
      partitionCacheFiles: 0,
    };
  }

  const breakdown = {};
  let totalMb = 0;
  let totalFiles = 0;

  for (let i = 0; i < ANTIGRAVITY_CACHE_SUBDIRS.length; i += 1) {
    const name = ANTIGRAVITY_CACHE_SUBDIRS[i];
    const dirPath = path.join(baseDir, name);
    const stDir = statOrNull(dirPath);
    if (!stDir || !stDir.isDirectory()) continue;
    const st = scanDirStats(dirPath, 4, 10_000, CACHE_DIR_TTL_MS);
    breakdown[name] = { files: st.files, sizeMb: st.sizeMb, truncated: st.truncated };
    totalMb = round1(totalMb + st.sizeMb);
    totalFiles += st.files;
  }

  let partitionCount = 0;
  let partitionCacheMb = 0;
  let partitionCacheFiles = 0;
  const partitionsDir = path.join(baseDir, 'Partitions');
  const partitionsStat = statOrNull(partitionsDir);
  if (partitionsStat && partitionsStat.isDirectory()) {
    try {
      const partEntries = fs.readdirSync(partitionsDir, { withFileTypes: true });
      for (let i = 0; i < partEntries.length; i += 1) {
        const part = partEntries[i];
        if (!part.isDirectory()) continue;
        partitionCount += 1;
        for (let j = 0; j < ANTIGRAVITY_CACHE_SUBDIRS.length; j += 1) {
          const partCacheDir = path.join(partitionsDir, part.name, ANTIGRAVITY_CACHE_SUBDIRS[j]);
          const partStat = statOrNull(partCacheDir);
          if (!partStat || !partStat.isDirectory()) continue;
          const st = scanDirStats(partCacheDir, 4, 10_000, CACHE_DIR_TTL_MS);
          partitionCacheMb = round1(partitionCacheMb + st.sizeMb);
          partitionCacheFiles += st.files;
        }
      }
    } catch {
      partitionCount = 0;
    }
  }

  totalMb = round1(totalMb + partitionCacheMb);
  totalFiles += partitionCacheFiles;

  return {
    installed: true,
    userDataDir: displayBase,
    totalMb,
    totalFiles,
    breakdown,
    partitionCount,
    partitionCacheMb,
    partitionCacheFiles,
  };
}

export function checkWorkspaceWatcherConfig(repoRoot = process.cwd(), homeDir = os.homedir()) {
  return {
    repo: inspectWorkspaceDir(repoRoot, homeDir),
  };
}

export function collectFilesystemTelemetry(
  homeDir = os.homedir(),
  repoRoot = process.cwd(),
  { platform = process.platform, execFileSync = null, includeOrcaCli = false } = {}
) {
  return {
    brain: collectBrainTelemetry(homeDir),
    antigravityCache: collectAntigravityCacheTelemetry(homeDir, { platform }),
    magpie: collectMagpieTelemetry(homeDir),
    codex: collectCodexTelemetry(homeDir),
    orca: collectOrcaTelemetry(homeDir),
    workers: collectWorkerAudit({
      homeDir,
      execFileSync: execFileSync || undefined,
      includeOrcaCli,
    }),
    workspaceWatchers: checkWorkspaceWatcherConfig(repoRoot, homeDir),
  };
}
