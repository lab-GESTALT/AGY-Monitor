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

  if (!fs.existsSync(dbPath)) {
    return empty;
  }

  const sqlite = loadBuiltinSqlite(sqliteModule);
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') {
    return empty;
  }

  let rows = [];
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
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
  } catch {
    return empty;
  } finally {
    try {
      db?.close?.();
    } catch {
      // ignore close error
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
