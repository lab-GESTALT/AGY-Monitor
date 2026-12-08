import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { round1, sanitizePath } from './schema.mjs';
import { collectWorkerAudit } from './worker-audit.mjs';

const MIB = 1024 * 1024;
const MAX_DIR_DEPTH = 3;
const MAX_ENTRIES_PER_DIR = 5000;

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
  if (!fs.existsSync(filePath)) return 0;
  try {
    return round1(fs.statSync(filePath).size / MIB);
  } catch {
    return 0;
  }
}

function scanDirStats(rootDir, maxDepth = MAX_DIR_DEPTH, maxEntries = MAX_ENTRIES_PER_DIR) {
  let files = 0;
  let bytes = 0;
  let visited = 0;
  let truncated = false;
  const stack = [{ dir: rootDir, depth: 0 }];

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) {
        truncated = true;
        return { files, sizeMb: round1(bytes / MIB), truncated };
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          stack.push({ dir: full, depth: depth + 1 });
        }
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // transient file
        }
      }
    }
  }

  return { files, sizeMb: round1(bytes / MIB), truncated };
}

export function collectCodexTelemetry(homeDir = os.homedir()) {
  const codexDir = path.join(homeDir, '.codex');
  if (!fs.existsSync(codexDir)) {
    return {
      installed: false,
      threadHistoryMb: 0,
      logsDbMb: 0,
      codexWalMb: 0,
      activeWriterLocks: 0,
    };
  }

  let activeWriterLocks = 0;
  const locksDir = path.join(codexDir, 'thread-writer-locks');
  if (fs.existsSync(locksDir)) {
    try {
      activeWriterLocks = fs.readdirSync(locksDir).length;
    } catch {
      activeWriterLocks = 0;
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

export function collectOrcaTelemetry(homeDir = os.homedir()) {
  const orcaDir = path.join(homeDir, 'AppData', 'Roaming', 'Orca');
  const hangPath = path.join(orcaDir, 'main-thread-hang.json');
  if (!fs.existsSync(hangPath)) {
    return {
      installed: fs.existsSync(orcaDir),
      stallCount: 0,
      maxStallMs: 0,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(hangPath, 'utf8'));
    const obs = Array.isArray(parsed?.observations) ? parsed.observations : [];
    const maxStallMs = obs.reduce((max, item) => Math.max(max, Number(item?.durationMs) || 0), 0);
    return {
      installed: true,
      stallCount: obs.length,
      maxStallMs,
    };
  } catch {
    return {
      installed: true,
      stallCount: 0,
      maxStallMs: 0,
    };
  }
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
  if (!fs.existsSync(magpieDir)) {
    return {
      installed: false,
      usageJsonlMb: 0,
      preset: null,
    };
  }

  const usageJsonlMb = fileSizeMb(path.join(magpieDir, 'usage.jsonl'));
  let preset = null;
  const pluginsYml = path.join(magpieDir, 'plugins.yml');
  if (fs.existsSync(pluginsYml)) {
    try {
      const content = fs.readFileSync(pluginsYml, 'utf8');
      const match = MAGPIE_PRESET_RE.exec(content);
      if (match) preset = match[2];
    } catch {
      preset = null;
    }
  }

  return {
    installed: true,
    usageJsonlMb,
    preset,
  };
}

export function collectBrainTelemetry(homeDir = os.homedir()) {
  const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) {
    return {
      installed: false,
      conversationCount: 0,
      largestConversation: null,
      largestTranscript: null,
      recentTranscripts: [],
    };
  }

  let conversationCount = 0;
  let largestConversation = null;
  let largestTranscript = null;
  const transcripts = [];

  try {
    const dirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    conversationCount = dirs.length;

    for (const d of dirs) {
      const convDir = path.join(brainDir, d.name);
      const stats = scanDirStats(convDir, MAX_DIR_DEPTH, MAX_ENTRIES_PER_DIR);
      if (!largestConversation || stats.sizeMb > largestConversation.sizeMb) {
        largestConversation = { id: d.name, files: stats.files, sizeMb: stats.sizeMb };
      }

      const transcriptPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(transcriptPath)) {
        try {
          const st = fs.statSync(transcriptPath);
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
        } catch {
          // ignore transient transcript file
        }
      }
    }
  } catch {
    return {
      installed: true,
      conversationCount: 0,
      largestConversation: null,
      largestTranscript: null,
      recentTranscripts: [],
    };
  }

  transcripts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const recentTranscripts = transcripts.slice(0, 5).map(({ id, sizeMb, bytes, mtimeIso }) => ({
    id,
    sizeMb,
    bytes,
    mtimeIso,
  }));

  return {
    installed: true,
    conversationCount,
    largestConversation,
    largestTranscript,
    recentTranscripts,
  };
}

function inspectWorkspaceDir(dir, homeDir) {
  const settingsPath = path.join(dir, '.vscode', 'settings.json');
  const displayPath = sanitizePath(settingsPath, homeDir);
  let isParentWithoutGit = false;
  const childRepos = [];

  try {
    if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, '.git'))) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, '.git'))) {
          childRepos.push(entry.name);
        }
      }
      isParentWithoutGit = childRepos.length >= 1;
    }
  } catch {
    isParentWithoutGit = false;
  }

  if (!fs.existsSync(settingsPath)) {
    return {
      path: displayPath,
      exists: false,
      configured: false,
      watcherRules: 0,
      isParentWithoutGit,
      childRepos: childRepos.slice(0, 5),
    };
  }

  try {
    const parsed = parseJsoncObject(fs.readFileSync(settingsPath, 'utf8'));
    if (!parsed.ok) {
      return {
        path: displayPath,
        exists: true,
        configured: false,
        watcherRules: 0,
        isParentWithoutGit,
        childRepos: childRepos.slice(0, 5),
      };
    }
    const cfg = parsed.value;
    const w = cfg?.['files.watcherExclude'] || {};
    const configured = Boolean(
      w['**/node_modules/**'] && w['**/.git/objects/**'] && cfg?.['workbench.reduceMotion'] === 'on'
    );
    return {
      path: displayPath,
      exists: true,
      configured,
      watcherRules: Object.keys(w).length,
      isParentWithoutGit,
      childRepos: childRepos.slice(0, 5),
    };
  } catch {
    return {
      path: displayPath,
      exists: true,
      configured: false,
      watcherRules: 0,
      isParentWithoutGit,
      childRepos: childRepos.slice(0, 5),
    };
  }
}

export function collectAntigravityCacheTelemetry(
  homeDir = os.homedir(),
  { platform = process.platform, userDataDir = null } = {}
) {
  const baseDir = path.resolve(userDataDir || resolveAntigravityUserDataDir(homeDir, platform));
  const displayBase = sanitizePath(baseDir, homeDir);
  if (!fs.existsSync(baseDir)) {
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

  for (const name of ANTIGRAVITY_CACHE_SUBDIRS) {
    const dirPath = path.join(baseDir, name);
    if (!fs.existsSync(dirPath)) continue;
    const st = scanDirStats(dirPath, 4, 10_000);
    breakdown[name] = { files: st.files, sizeMb: st.sizeMb, truncated: st.truncated };
    totalMb = round1(totalMb + st.sizeMb);
    totalFiles += st.files;
  }

  let partitionCount = 0;
  let partitionCacheMb = 0;
  let partitionCacheFiles = 0;
  const partitionsDir = path.join(baseDir, 'Partitions');
  if (fs.existsSync(partitionsDir)) {
    try {
      const partitions = fs.readdirSync(partitionsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      partitionCount = partitions.length;
      for (const part of partitions) {
        for (const name of ANTIGRAVITY_CACHE_SUBDIRS) {
          const partCacheDir = path.join(partitionsDir, part.name, name);
          if (!fs.existsSync(partCacheDir)) continue;
          const st = scanDirStats(partCacheDir, 4, 10_000);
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
