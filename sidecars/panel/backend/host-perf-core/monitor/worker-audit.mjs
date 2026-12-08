import { execFileSync as nodeExecFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { round1, sanitizePath } from './schema.mjs';

const MIB = 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL_ORCA_STATES = new Set(['succeeded', 'failed', 'stopped', 'abandoned', 'cancelled']);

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
  if (!dirPath || !fs.existsSync(dirPath)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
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
          bytes += fs.statSync(full).size;
        } catch {
          // ignore transient file removal
        }
      }
    }
  }
  return { files, bytes };
}

function measureSubagentDiskBytes(id, brainDir, convDir) {
  let bytes = 0;
  let hasBrain = false;
  let hasConv = false;

  const brainSub = path.join(brainDir, id);
  if (fs.existsSync(brainSub)) {
    hasBrain = true;
    bytes += measureDirBytesBounded(brainSub, 4, 2000).bytes;
  }

  for (const ext of ['.pb', '.db', '.db-wal']) {
    const convFile = path.join(convDir, `${id}${ext}`);
    if (fs.existsSync(convFile)) {
      hasConv = true;
      try {
        bytes += fs.statSync(convFile).size;
      } catch {
        // ignore transient file
      }
    }
  }

  return { bytes, diskMb: round1(bytes / MIB), hasBrain, hasConv };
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

function isPbtxtArchived(annotationsDir, id) {
  try {
    const p = path.join(annotationsDir, `${id}.pbtxt`);
    if (!fs.existsSync(p)) return false;
    const raw = fs.readFileSync(p, 'utf8');
    return /^\s*archived\s*:\s*true\b/m.test(raw);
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

export function collectSubagentResidue({
  homeDir = os.homedir(),
  staleHours = 24,
  nowMs = Date.now(),
  sqliteModule = null,
} = {}) {
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const dbPath = path.join(agyDir, 'conversation_summaries.db');
  const brainDir = path.join(agyDir, 'brain');
  const convDir = path.join(agyDir, 'conversations');
  const annotationsDir = path.join(agyDir, 'annotations');
  const swarmEventsDir = path.join(agyDir, 'sidecar_data', 'swarm', 'swarm_board', 'events');

  const swarmStats = measureDirBytesBounded(swarmEventsDir, 2, 5000);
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

  if (!fs.existsSync(dbPath) || (!sqliteModule && !isSqliteHeaderReady(dbPath))) {
    return empty;
  }

  const sqlite = loadBuiltinSqlite(sqliteModule);
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') {
    return empty;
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
               title,
               status,
               source,
               parent_conversation_id,
               nesting_depth,
               agent_name,
               not_fully_idle,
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
               title,
               status,
               source,
               parent_conversation_id,
               nesting_depth,
               agent_name,
               not_fully_idle,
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
      return empty;
    } finally {
      try {
        db?.close?.();
      } catch {
        // ignore close error
      }
      db = null;
    }
  }

  const byId = new Map();
  for (const r of rows) {
    const id = String(r?.conversation_id || '').trim();
    if (id) byId.set(id, r);
  }

  let totalSubagents = 0;
  let activeSubagents = 0;
  let orphanParentCount = 0;
  let killedBytes = 0;
  let staleIdleBytes = 0;
  const killedEntries = [];
  const staleIdleEntries = [];

  for (const r of rows) {
    const id = String(r?.conversation_id || '').trim();
    if (!UUID_RE.test(id)) continue;
    const parentId = String(r?.parent_conversation_id || '').trim();
    const depth = Number(r?.nesting_depth || 0);
    const source = Number(r?.source || 0);
    const isChild = Boolean(parentId) || depth > 0 || source === 16;
    if (!isChild) continue;

    totalSubagents += 1;
    const killed = Boolean(Number(r?.killed) || r?.killed === true);
    const statusStr = String(r?.status || '');
    const isRunning = !killed && statusStr.includes('RUNNING');
    if (isRunning) {
      activeSubagents += 1;
      continue;
    }

    const parentExists = !parentId || byId.has(parentId);
    if (!parentExists) {
      orphanParentCount += 1;
    }

    const lastModMs = parseIsoMs(r?.last_modified_time);
    const ageHours = lastModMs > 0 ? Math.max(0, round1((nowMs - lastModMs) / 3_600_000)) : 999;

    if (killed) {
      const disk = measureSubagentDiskBytes(id, brainDir, convDir);
      killedBytes += disk.bytes;
      killedEntries.push({
        id,
        shortId: id.slice(0, 8),
        kind: 'killed',
        agentName: String(r?.agent_name || 'subagent'),
        depth,
        steps: Number(r?.step_count || 0),
        ageHours,
        diskMb: disk.diskMb,
        hasBrain: disk.hasBrain,
        hasConv: disk.hasConv,
        parentExists,
      });
    } else if (ageHours >= staleHours || !parentExists) {
      if (isRawSummaryArchived(r?.raw_summary) || isPbtxtArchived(annotationsDir, id)) {
        continue;
      }
      const disk = measureSubagentDiskBytes(id, brainDir, convDir);
      staleIdleBytes += disk.bytes;
      staleIdleEntries.push({
        id,
        shortId: id.slice(0, 8),
        kind: parentExists ? 'stale-idle' : 'orphan-parent',
        agentName: String(r?.agent_name || 'subagent'),
        depth,
        steps: Number(r?.step_count || 0),
        ageHours,
        diskMb: disk.diskMb,
        hasBrain: disk.hasBrain,
        hasConv: disk.hasConv,
        parentExists,
      });
    }
  }

  killedEntries.sort((a, b) => b.diskMb - a.diskMb || b.ageHours - a.ageHours);
  staleIdleEntries.sort((a, b) => b.diskMb - a.diskMb || b.ageHours - a.ageHours);

  return {
    installed: true,
    sqliteAvailable: true,
    totalConversations: rows.length,
    totalSubagents,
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

    return {
      available: true,
      total: workers.length,
      liveCount,
      unreleasedCount: unreleasedDispatches.length,
      releasedCount,
      unreleasedDispatches,
      samples,
    };
  } catch {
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
