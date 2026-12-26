import { execFileSync as nodeExecFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { round1, sanitizePath } from './schema.mjs';

const MIB = 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL_ORCA_STATES = new Set(['succeeded', 'failed', 'stopped', 'abandoned', 'cancelled']);
const CONV_EXTS = ['.pb', '.db', '.db-wal'];

const MAX_SUBAGENT_CACHE_ENTRIES = 2048;
const MAX_SQLITE_CACHE_ENTRIES = 16;
const MAX_DIR_CACHE_ENTRIES = 32;
const MAX_PBTXT_CACHE_ENTRIES = 2048;
const ORCA_CLI_CACHE_TTL_MS = 15_000;

const SUBAGENT_DISK_CACHE = new Map();
const SQLITE_SUMMARIES_CACHE = new Map();
const SWARM_EVENTS_CACHE = new Map();
const ANNOTATIONS_DIR_CACHE = new Map();
const PBTXT_ARCHIVED_CACHE = new Map();
let cachedOrcaAudit = null;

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

let cachedSqliteMod = undefined;

function loadBuiltinSqlite(explicitMod = null) {
  if (explicitMod) return explicitMod;
  if (cachedSqliteMod !== undefined) return cachedSqliteMod;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite');
    cachedSqliteMod = typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    cachedSqliteMod = null;
  }
  return cachedSqliteMod;
}

function measureDirBytesBounded(dirPath, maxDepth = 4, maxFiles = 3000) {
  if (!dirPath) return { files: 0, bytes: 0, sampleFile: null };
  let files = 0;
  let bytes = 0;
  let sampleFile = null;
  const stack = [{ dir: dirPath, depth: 0 }];
  while (stack.length > 0 && files < maxFiles) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (files >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
      } else if (ent.isFile()) {
        files += 1;
        try {
          const st = fs.statSync(full);
          bytes += st.size;
          if (!sampleFile || st.size > sampleFile.size) {
            sampleFile = { path: full, mtimeMs: st.mtimeMs, size: st.size };
          }
        } catch {
          // ignore transient file removal
        }
      }
    }
  }
  return { files, bytes, sampleFile };
}

function buildConvFilesIndex(convDir) {
  const index = new Set();
  try {
    const names = fs.readdirSync(convDir);
    for (let i = 0; i < names.length; i += 1) {
      index.add(names[i]);
    }
    return index;
  } catch {
    return null;
  }
}

function statExistingConvFiles(id, convDir, convFileSet) {
  const stats = [];
  let bytes = 0;
  let hasConv = false;
  for (let i = 0; i < CONV_EXTS.length; i += 1) {
    const name = `${id}${CONV_EXTS[i]}`;
    if (convFileSet && !convFileSet.has(name)) continue;
    const convFile = path.join(convDir, name);
    const st = statOrNull(convFile);
    if (st && st.isFile()) {
      hasConv = true;
      bytes += st.size;
      stats.push({ ext: CONV_EXTS[i], mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return { hasConv, bytes, stats };
}

function isBrainCacheValid(cached, brainStat) {
  if (!cached.hasBrain && !brainStat) return true;
  if (cached.hasBrain !== Boolean(brainStat && brainStat.isDirectory())) return false;
  if (brainStat.mtimeMs !== cached.brainMtimeMs) return false;
  if (cached.sampleFile && cached.brainFiles <= 16) {
    const sf = statOrNull(cached.sampleFile.path);
    if (!sf || sf.mtimeMs !== cached.sampleFile.mtimeMs || sf.size !== cached.sampleFile.size) {
      return false;
    }
  }
  return true;
}

function measureSubagentDiskBytes(id, resolvedBrainDir, resolvedConvDir, convFileSet) {
  const brainSub = path.join(resolvedBrainDir, id);
  const cacheKey = `${brainSub}\0${resolvedConvDir}`;
  const brainStat = statOrNull(brainSub);
  const brainIsDir = Boolean(brainStat && brainStat.isDirectory());

  const cached = SUBAGENT_DISK_CACHE.get(cacheKey);
  if (cached && isBrainCacheValid(cached, brainIsDir ? brainStat : null)) {
    const convNow = statExistingConvFiles(id, resolvedConvDir, convFileSet);
    if (
      convNow.hasConv === cached.hasConv &&
      convNow.bytes === cached.convBytes &&
      convNow.stats.length === cached.convStats.length
    ) {
      let convMatch = true;
      for (let i = 0; i < convNow.stats.length; i += 1) {
        const a = convNow.stats[i];
        const b = cached.convStats[i];
        if (a.ext !== b.ext || a.mtimeMs !== b.mtimeMs || a.size !== b.size) {
          convMatch = false;
          break;
        }
      }
      if (convMatch) {
        return cached.result;
      }
    }
  }

  let brainBytes = 0;
  let brainFiles = 0;
  let sampleFile = null;
  if (brainIsDir) {
    const measured = measureDirBytesBounded(brainSub, 4, 2000);
    brainBytes = measured.bytes;
    brainFiles = measured.files;
    sampleFile = measured.sampleFile;
  }

  const conv = statExistingConvFiles(id, resolvedConvDir, convFileSet);
  const totalBytes = brainBytes + conv.bytes;
  const result = {
    bytes: totalBytes,
    diskMb: round1(totalBytes / MIB),
    hasBrain: brainIsDir,
    hasConv: conv.hasConv,
  };

  setBounded(
    SUBAGENT_DISK_CACHE,
    cacheKey,
    {
      hasBrain: brainIsDir,
      brainMtimeMs: brainIsDir ? brainStat.mtimeMs : 0,
      brainFiles,
      sampleFile,
      hasConv: conv.hasConv,
      convBytes: conv.bytes,
      convStats: conv.stats,
      result,
    },
    MAX_SUBAGENT_CACHE_ENTRIES
  );

  return result;
}

function measureSwarmEventsCached(swarmEventsDir) {
  const resolved = path.resolve(swarmEventsDir);
  const dirStat = statOrNull(resolved);
  if (!dirStat || !dirStat.isDirectory()) {
    return { files: 0, bytes: 0 };
  }
  const cached = SWARM_EVENTS_CACHE.get(resolved);
  if (cached && cached.mtimeMs === dirStat.mtimeMs) {
    if (!cached.sampleFile || cached.files > 16) {
      return cached.stats;
    }
    const sf = statOrNull(cached.sampleFile.path);
    if (sf && sf.mtimeMs === cached.sampleFile.mtimeMs && sf.size === cached.sampleFile.size) {
      return cached.stats;
    }
  }
  const measured = measureDirBytesBounded(resolved, 2, 5000);
  const stats = { files: measured.files, bytes: measured.bytes };
  setBounded(
    SWARM_EVENTS_CACHE,
    resolved,
    { mtimeMs: dirStat.mtimeMs, files: measured.files, sampleFile: measured.sampleFile, stats },
    MAX_DIR_CACHE_ENTRIES
  );
  return stats;
}

function isSqliteHeaderReady(dbPath) {
  try {
    const st = fs.statSync(dbPath);
    if (!st.isFile() || st.size < 100) return false;
    const fd = fs.openSync(dbPath, 'r');
    try {
      const hdr = Buffer.alloc(16);
      const read = fs.readSync(fd, hdr, 0, 16, 0);
      return read === 16 && hdr.toString('ascii') === 'SQLite format 3\0';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function readVarint(buf, state, end) {
  let result = 0n;
  let shift = 0n;
  while (state.off < end && shift < 64n) {
    const byte = buf[state.off];
    state.off += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return result;
    shift += 7n;
  }
  return result;
}

function skipWireField(buf, state, wireType, end) {
  if (wireType === 0) {
    readVarint(buf, state, end);
  } else if (wireType === 1) {
    state.off = Math.min(end, state.off + 8);
  } else if (wireType === 2) {
    const len = Number(readVarint(buf, state, end));
    state.off = Math.min(end, state.off + Math.max(0, len));
  } else if (wireType === 5) {
    state.off = Math.min(end, state.off + 4);
  } else {
    state.off = end;
  }
}

export function isRawSummaryArchived(rawBlob) {
  if (!rawBlob) return false;
  const buf =
    Buffer.isBuffer(rawBlob)
      ? rawBlob
      : rawBlob instanceof Uint8Array
        ? Buffer.from(rawBlob.buffer, rawBlob.byteOffset, rawBlob.byteLength)
        : null;
  if (!buf || buf.length === 0) return false;
  const state = { off: 0 };
  const end = buf.length;
  try {
    while (state.off < end) {
      const tag = Number(BigInt.asUintN(32, readVarint(buf, state, end)));
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 0) break;
      if (fn === 15 && wt === 2) {
        const len = Number(readVarint(buf, state, end));
        const annEnd = Math.min(end, state.off + Math.max(0, len));
        while (state.off < annEnd) {
          const aTag = Number(BigInt.asUintN(32, readVarint(buf, state, annEnd)));
          const aFn = aTag >>> 3;
          const aWt = aTag & 7;
          if (aFn === 0) break;
          if (aFn === 4 && aWt === 0) {
            if (readVarint(buf, state, annEnd) !== 0n) return true;
          } else {
            skipWireField(buf, state, aWt, annEnd);
          }
        }
        state.off = annEnd;
      } else {
        skipWireField(buf, state, wt, end);
      }
    }
  } catch {
    return false;
  }
  return false;
}

const ARCHIVED_PBTXT_RE = /^\s*archived\s*:\s*true\b/m;

function readPbtxtBounded(pbtxtPath, fileSize) {
  const maxBytes = 65536;
  if (fileSize <= maxBytes) {
    return fs.readFileSync(pbtxtPath, 'utf8');
  }
  const fd = fs.openSync(pbtxtPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function getAnnotationsPbtxtSet(annotationsDir) {
  const resolved = path.resolve(annotationsDir);
  const st = statOrNull(resolved);
  if (!st || !st.isDirectory()) return null;
  const cached = ANNOTATIONS_DIR_CACHE.get(resolved);
  if (cached && cached.mtimeMs === st.mtimeMs) {
    return cached.files;
  }
  const files = new Set();
  try {
    const names = fs.readdirSync(resolved);
    for (let i = 0; i < names.length; i += 1) {
      if (names[i].endsWith('.pbtxt')) files.add(names[i]);
    }
  } catch {
    return null;
  }
  setBounded(ANNOTATIONS_DIR_CACHE, resolved, { mtimeMs: st.mtimeMs, files }, MAX_DIR_CACHE_ENTRIES);
  return files;
}

function isPbtxtArchived(annotationsDir, id, pbtxtSet) {
  try {
    const fileName = `${id}.pbtxt`;
    if (pbtxtSet && !pbtxtSet.has(fileName)) return false;
    const p = path.resolve(annotationsDir, fileName);
    const st = statOrNull(p);
    if (!st || !st.isFile()) return false;
    const cached = PBTXT_ARCHIVED_CACHE.get(p);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.archived;
    }
    const raw = readPbtxtBounded(p, st.size);
    const archived = ARCHIVED_PBTXT_RE.test(raw);
    setBounded(PBTXT_ARCHIVED_CACHE, p, { mtimeMs: st.mtimeMs, size: st.size, archived }, MAX_PBTXT_CACHE_ENTRIES);
    return archived;
  } catch {
    return false;
  }
}

function parseIsoMs(raw) {
  if (!raw) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

function querySummariesFromDb(dbPath, sqliteModule) {
  const sqlite = loadBuiltinSqlite(sqliteModule);
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') {
    return null;
  }
  let rows = [];
  let db = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec?.('PRAGMA busy_timeout = 1000');
      } catch {
        // ignore if mock DatabaseSync has no exec
      }
      try {
        rows = db
          .prepare(
            `SELECT
               conversation_id,
               status,
               source,
               parent_conversation_id,
               nesting_depth,
               agent_name,
               killed,
               step_count,
               last_modified_time,
               raw_summary
             FROM conversation_summaries`
          )
          .all();
      } catch {
        rows = db
          .prepare(
            `SELECT
               conversation_id,
               status,
               source,
               parent_conversation_id,
               nesting_depth,
               agent_name,
               killed,
               step_count,
               last_modified_time
             FROM conversation_summaries`
          )
          .all();
      }
      break;
    } catch (err) {
      const msg = String(err?.message || '');
      if (attempt === 0 && /locked|busy/i.test(msg)) {
        try {
          db?.close?.();
        } catch {
          // ignore
        }
        db = null;
        continue;
      }
      return null;
    } finally {
      try {
        db?.close?.();
      } catch {
        // ignore close error
      }
      db = null;
    }
  }

  const allIds = new Set();
  for (let i = 0; i < rows.length; i += 1) {
    const id = String(rows[i]?.conversation_id || '').trim();
    if (id) allIds.add(id);
  }

  const subagentRows = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const id = String(r?.conversation_id || '').trim();
    if (!UUID_RE.test(id)) continue;
    const parentId = String(r?.parent_conversation_id || '').trim();
    const depth = Number(r?.nesting_depth || 0);
    const source = Number(r?.source || 0);
    if (!parentId && depth <= 0 && source !== 16) continue;

    const killed = Boolean(Number(r?.killed) || r?.killed === true);
    const statusStr = String(r?.status || '');
    const isRunning = !killed && statusStr.includes('RUNNING');
    const parentExists = !parentId || allIds.has(parentId);
    const lastModMs = parseIsoMs(r?.last_modified_time);
    const archivedViaBlob = !killed && !isRunning && isRawSummaryArchived(r?.raw_summary);

    subagentRows.push({
      id,
      shortId: id.slice(0, 8),
      parentExists,
      depth,
      killed,
      isRunning,
      agentName: String(r?.agent_name || 'subagent'),
      steps: Number(r?.step_count || 0),
      lastModMs,
      archivedViaBlob,
    });
  }

  return { totalConversations: rows.length, subagentRows };
}

function loadParsedSummaries(dbPath, sqliteModule) {
  const resolvedDbPath = path.resolve(dbPath);
  if (!sqliteModule) {
    const dbSt = statOrNull(resolvedDbPath);
    if (!dbSt || !dbSt.isFile()) return null;
    const walSt = statOrNull(`${resolvedDbPath}-wal`);
    const walMtime = walSt ? walSt.mtimeMs : 0;
    const walSize = walSt ? walSt.size : 0;
    const cached = SQLITE_SUMMARIES_CACHE.get(resolvedDbPath);
    if (
      cached &&
      cached.dbMtimeMs === dbSt.mtimeMs &&
      cached.dbSize === dbSt.size &&
      cached.walMtimeMs === walMtime &&
      cached.walSize === walSize
    ) {
      return cached.parsed;
    }
    if (!isSqliteHeaderReady(resolvedDbPath)) return null;
    const parsed = querySummariesFromDb(resolvedDbPath, null);
    if (!parsed) return null;
    setBounded(
      SQLITE_SUMMARIES_CACHE,
      resolvedDbPath,
      {
        dbMtimeMs: dbSt.mtimeMs,
        dbSize: dbSt.size,
        walMtimeMs: walMtime,
        walSize: walSize,
        parsed,
      },
      MAX_SQLITE_CACHE_ENTRIES
    );
    return parsed;
  }

  if (!fs.existsSync(resolvedDbPath)) return null;
  return querySummariesFromDb(resolvedDbPath, sqliteModule);
}

export function collectSubagentResidue({
  homeDir = os.homedir(),
  staleHours = 24,
  nowMs = Date.now(),
  sqliteModule = null,
} = {}) {
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const dbPath = path.join(agyDir, 'conversation_summaries.db');
  const brainDir = path.resolve(agyDir, 'brain');
  const convDir = path.resolve(agyDir, 'conversations');
  const annotationsDir = path.join(agyDir, 'annotations');
  const swarmEventsDir = path.join(agyDir, 'sidecar_data', 'swarm', 'swarm_board', 'events');

  const swarmStats = measureSwarmEventsCached(swarmEventsDir);
  const swarmEventFiles = swarmStats.files;
  const swarmEventMb = round1(swarmStats.bytes / MIB);

  const empty = {
    installed: fs.existsSync(agyDir),
    sqliteAvailable: false,
    totalConversations: 0,
    totalSubagents: 0,
    activeSubagents: 0,
    killedCount: 0,
    killedDiskMb: 0,
    staleIdleCount: 0,
    staleIdleDiskMb: 0,
    orphanParentCount: 0,
    swarmEventFiles,
    swarmEventMb,
    killedIds: [],
    staleIdleIds: [],
    samples: [],
  };

  const parsedDb = loadParsedSummaries(dbPath, sqliteModule);
  if (!parsedDb) {
    return empty;
  }

  const { totalConversations, subagentRows } = parsedDb;
  const convFileSet = buildConvFilesIndex(convDir);
  let pbtxtSet = undefined;

  let activeSubagents = 0;
  let orphanParentCount = 0;
  let killedBytes = 0;
  let staleIdleBytes = 0;
  const killedEntries = [];
  const staleIdleEntries = [];

  for (let i = 0; i < subagentRows.length; i += 1) {
    const r = subagentRows[i];
    if (r.isRunning) {
      activeSubagents += 1;
      continue;
    }

    if (!r.parentExists) {
      orphanParentCount += 1;
    }

    const ageHours = r.lastModMs > 0 ? Math.max(0, round1((nowMs - r.lastModMs) / 3_600_000)) : 999;

    if (r.killed) {
      const disk = measureSubagentDiskBytes(r.id, brainDir, convDir, convFileSet);
      killedBytes += disk.bytes;
      killedEntries.push({
        id: r.id,
        shortId: r.shortId,
        kind: 'killed',
        agentName: r.agentName,
        depth: r.depth,
        steps: r.steps,
        ageHours,
        diskMb: disk.diskMb,
        hasBrain: disk.hasBrain,
        hasConv: disk.hasConv,
        parentExists: r.parentExists,
      });
    } else if (ageHours >= staleHours || !r.parentExists) {
      if (r.archivedViaBlob) continue;
      if (pbtxtSet === undefined) {
        pbtxtSet = getAnnotationsPbtxtSet(annotationsDir);
      }
      if (isPbtxtArchived(annotationsDir, r.id, pbtxtSet)) {
        continue;
      }
      const disk = measureSubagentDiskBytes(r.id, brainDir, convDir, convFileSet);
      staleIdleBytes += disk.bytes;
      staleIdleEntries.push({
        id: r.id,
        shortId: r.shortId,
        kind: r.parentExists ? 'stale-idle' : 'orphan-parent',
        agentName: r.agentName,
        depth: r.depth,
        steps: r.steps,
        ageHours,
        diskMb: disk.diskMb,
        hasBrain: disk.hasBrain,
        hasConv: disk.hasConv,
        parentExists: r.parentExists,
      });
    }
  }

  killedEntries.sort((a, b) => b.diskMb - a.diskMb || b.ageHours - a.ageHours);
  staleIdleEntries.sort((a, b) => b.diskMb - a.diskMb || b.ageHours - a.ageHours);

  return {
    installed: true,
    sqliteAvailable: true,
    totalConversations,
    totalSubagents: subagentRows.length,
    activeSubagents,
    killedCount: killedEntries.length,
    killedDiskMb: round1(killedBytes / MIB),
    staleIdleCount: staleIdleEntries.length,
    staleIdleDiskMb: round1(staleIdleBytes / MIB),
    orphanParentCount,
    swarmEventFiles,
    swarmEventMb,
    killedIds: killedEntries.slice(0, 500).map((e) => e.id),
    staleIdleIds: staleIdleEntries.slice(0, 500).map((e) => e.id),
    samples: [...killedEntries.slice(0, 8), ...staleIdleEntries.slice(0, 4)],
  };
}

export function collectOrcaWorkerAudit({
  homeDir = os.homedir(),
  execFileSync = nodeExecFileSync,
  enabled = true,
  cacheTtlMs = execFileSync === nodeExecFileSync ? ORCA_CLI_CACHE_TTL_MS : 0,
} = {}) {
  const unavailable = {
    available: false,
    total: 0,
    liveCount: 0,
    unreleasedCount: 0,
    releasedCount: 0,
    unreleasedDispatches: [],
    samples: [],
  };

  if (!enabled || typeof execFileSync !== 'function') {
    return unavailable;
  }

  const now = Date.now();
  if (
    cacheTtlMs > 0 &&
    execFileSync === nodeExecFileSync &&
    cachedOrcaAudit &&
    cachedOrcaAudit.homeDir === homeDir &&
    now - cachedOrcaAudit.cachedAtMs < cacheTtlMs
  ) {
    return cachedOrcaAudit.value;
  }

  try {
    const raw = String(
      execFileSync('orca', ['orchestration', 'worker-list', '--environment', 'local', '--json'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    )
      .replace(/^\uFEFF/, '')
      .trim();
    if (!raw) return unavailable;
    const parsed = JSON.parse(raw);
    const workers = Array.isArray(parsed?.result?.workers)
      ? parsed.result.workers
      : Array.isArray(parsed?.workers)
        ? parsed.workers
        : [];

    let liveCount = 0;
    let releasedCount = 0;
    const unreleasedDispatches = [];
    const samples = [];

    for (const w of workers) {
      const dispatchId = String(w?.dispatchId || '').trim();
      const state = String(w?.state || '').toLowerCase();
      const liveness = String(w?.liveness || '').toLowerCase();
      const terminalState = String(w?.terminalState || '').toLowerCase();
      const workspace = sanitizePath(String(w?.workspace || ''), homeDir);
      const isTerminal = TERMINAL_ORCA_STATES.has(state) || liveness === 'exited';

      if (!isTerminal) {
        liveCount += 1;
      } else if (terminalState === 'released') {
        releasedCount += 1;
      } else if (dispatchId) {
        unreleasedDispatches.push({
          dispatchId,
          taskId: String(w?.taskId || ''),
          state: state || 'exited',
          liveness: liveness || 'unknown',
          terminalState: terminalState || 'attached',
          workspace,
        });
      }

      if (samples.length < 6) {
        samples.push({
          dispatchId,
          state: state || 'unknown',
          liveness: liveness || 'unknown',
          terminalState: terminalState || 'unknown',
          workspace,
        });
      }
    }

    const result = {
      available: true,
      total: workers.length,
      liveCount,
      unreleasedCount: unreleasedDispatches.length,
      releasedCount,
      unreleasedDispatches,
      samples,
    };
    if (cacheTtlMs > 0 && execFileSync === nodeExecFileSync) {
      cachedOrcaAudit = { homeDir, cachedAtMs: now, value: result };
    }
    return result;
  } catch {
    if (cacheTtlMs > 0 && execFileSync === nodeExecFileSync) {
      cachedOrcaAudit = { homeDir, cachedAtMs: now, value: unavailable };
    }
    return unavailable;
  }
}

export function collectWorkerAudit({
  homeDir = os.homedir(),
  staleHours = 24,
  nowMs = Date.now(),
  execFileSync = nodeExecFileSync,
  includeOrcaCli = false,
  sqliteModule = null,
} = {}) {
  return {
    antigravity: collectSubagentResidue({ homeDir, staleHours, nowMs, sqliteModule }),
    orca: collectOrcaWorkerAudit({ homeDir, execFileSync, enabled: includeOrcaCli }),
  };
}
