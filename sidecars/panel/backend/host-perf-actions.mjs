/**
 * @fileoverview Host Perf Guard backend action controller for the fused AGY Monitor panel.
 *
 * Bridges Plane B core modules (`backend/host-perf-core/*`) to the 8 narrow
 * `/api/host-perf/*` routes, sharing `~/.gemini/antigravity/plugin_data/host-perf-guard/`
 * with the active `host-perf-guard` lifecycle hooks while enforcing:
 * - Zero background polling in backend (client triggers visible-only refreshes);
 * - Non-blocking worker-thread sampling so `/api/telemetry` is never stalled;
 * - Single-flight deduplication and 3s cooldown on live host snapshots;
 * - Narrow allowlisted safe remediation and documented `ConversationService` actions;
 * - Path sanitization so raw home directory paths never leak to HTTP clients.
 */

import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { LOCAL_ENDPOINT_ID } from '../shared/window-bridge-protocol.mjs';
import {
  decodeWorkspaceFileUriToPath,
  parseWorkspaceUrisColumn,
} from '../shared/workspace-uri.mjs';
import { lsRuntimeEndpoint } from './config.mjs';
import { ensureLsEndpointDiscovered } from './ls-discovery.mjs';
import { isSqliteDbReadyForRead } from './sqlite-client.mjs';
import {
  CONFIG_FILENAME,
  DEFAULT_GUARD_CONFIG,
  loadGuardConfig,
  saveGuardConfig,
} from './host-perf-core/hooks/config.mjs';
import { round1, sanitizePath } from './host-perf-core/monitor/schema.mjs';
import { collectHostSnapshot as defaultCollectHostSnapshot } from './host-perf-core/monitor/host-collector.mjs';
import { analyzeSnapshot } from './host-perf-core/monitor/analyzer.mjs';
import {
  collectOrcaWorkerAudit,
  collectSubagentResidue,
  isRawSummaryArchived,
} from './host-perf-core/monitor/worker-audit.mjs';
import { createRotatingLedger } from './host-perf-core/ledger/rotating-ledger.mjs';
import {
  buildOverheadReport,
  summarizeHookOverhead,
} from './host-perf-core/overhead/attribution.mjs';
import {
  listLocks,
  purgeStaleLocks,
  resolveLockDir,
} from './host-perf-core/lock/resource-lock.mjs';
import {
  applyControlledRemediation as defaultApplyControlledRemediation,
  cleanStaleTaskLogs as defaultCleanStaleTaskLogs,
  ensureWorkspaceVscodeSettings,
  reapOrphanHeadlessBrowsers,
  rotateMagpieUsageJsonl,
} from './host-perf-core/remediate/fixer.mjs';
import { collectBrainTelemetry } from './host-perf-core/monitor/fs-collector.mjs';
import { cleanAntigravityCache as defaultCleanAntigravityCache } from './host-perf-core/remediate/cache-cleaner.mjs';

const HOST_LEDGER_FILE = 'host-snapshots.jsonl';
const HOOK_LEDGER_FILE = 'hook-overhead.jsonl';
const LEDGER_MAX_BYTES = 2 * 1024 * 1024;
const LEDGER_MAX_ARCHIVES = 5;
const DEFAULT_COOLDOWN_MS = 3000;
const SAMPLE_WORKER_TIMEOUT_MS = 18_000;
const WORKER_IDLE_TERMINATE_MS = 60_000;
const REPORT_CACHE_MAX_ENTRIES = 8;
const JSON_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });
const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORCA_DISPATCH_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const ALLOWED_CONVERSATION_METHODS = new Set([
  'UpdateConversation',
  'CreateConversation',
  'DeleteConversation',
]);

function isStrictlyInsideDir(candidate, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function readTailUtf8(filePath, maxBytes = 65536) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    const readLen = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - readLen);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
      if (bytesRead <= 0) return '';
      let slice = buf.subarray(0, bytesRead);
      if (start > 0) {
        let offset = 0;
        while (offset < slice.length && (slice[offset] & 0xc0) === 0x80) {
          offset += 1;
        }
        slice = slice.subarray(offset);
        const text = slice.toString('utf8');
        const nl = text.indexOf('\n');
        return nl >= 0 ? text.slice(nl + 1) : '';
      }
      return slice.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function loadSqliteSafe(explicitMod = null) {
  if (explicitMod) return explicitMod;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite');
    return typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    return null;
  }
}

const SUBAGENT_BATCH_CONCURRENCY = 4;

async function runWithConcurrency(items, concurrency, workerFn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const results = new Array(list.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < list.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await workerFn(list[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

function isSqliteHeaderReadyFast(dbPath) {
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

function isPbtxtArchivedFast(annotationsDir, id) {
  try {
    const p = path.join(annotationsDir, `${id}.pbtxt`);
    if (!fs.existsSync(p)) return false;
    const raw = fs.readFileSync(p, 'utf8');
    return /^\s*archived\s*:\s*true\b/m.test(raw);
  } catch {
    return false;
  }
}

function parseIsoMsFast(raw) {
  if (!raw) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

function measureDirBytesBoundedFast(dirPath, maxDepth = 4, maxFiles = 2000) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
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
  return bytes;
}

function measureSubagentDiskBytesFast(id, brainDir, convDir) {
  let brainBytes = 0;
  let convBytes = 0;
  const brainSub = path.join(brainDir, id);
  if (fs.existsSync(brainSub)) {
    try {
      const st = fs.lstatSync(brainSub);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        brainBytes = measureDirBytesBoundedFast(brainSub, 4, 2000);
      }
    } catch {
      brainBytes = 0;
    }
  }
  for (const ext of ['.pb', '.db', '.db-wal']) {
    const convFile = path.join(convDir, `${id}${ext}`);
    if (fs.existsSync(convFile)) {
      try {
        convBytes += fs.statSync(convFile).size;
      } catch {
        // ignore transient file
      }
    }
  }
  return { brainBytes, convBytes, bytes: brainBytes + convBytes };
}

function querySubagentCandidatesFast({
  homeDir = os.homedir(),
  staleHours = 24,
  nowMs = Date.now(),
  sqliteModule = null,
} = {}) {
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const dbPath = path.join(agyDir, 'conversation_summaries.db');
  const annotationsDir = path.join(agyDir, 'annotations');
  const empty = {
    sqliteAvailable: false,
    totalConversations: 0,
    killedIds: [],
    staleIdleIds: [],
    runningIds: [],
  };

  if (!fs.existsSync(dbPath) || (!sqliteModule && !isSqliteHeaderReadyFast(dbPath))) {
    return empty;
  }

  const sqlite = loadSqliteSafe(sqliteModule);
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
        // ignore mock without exec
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

  const byId = new Set();
  for (const r of rows) {
    const id = String(r?.conversation_id || '').trim();
    if (id) byId.add(id);
  }

  const killedItems = [];
  const staleIdleItems = [];
  const runningIds = [];
  for (const r of rows) {
    const id = String(r?.conversation_id || '').trim();
    if (!STRICT_UUID_RE.test(id)) continue;
    const killed = Boolean(Number(r?.killed) || r?.killed === true);
    const statusStr = String(r?.status || '');
    const isRunning = !killed && statusStr.includes('RUNNING');
    if (isRunning) {
      runningIds.push(id);
      continue;
    }

    const parentId = String(r?.parent_conversation_id || '').trim();
    const depth = Number(r?.nesting_depth || 0);
    const source = Number(r?.source || 0);
    const isChild = Boolean(parentId) || depth > 0 || source === 16;
    if (!isChild) continue;

    const lastModMs = parseIsoMsFast(r?.last_modified_time);
    const ageHours = lastModMs > 0 ? Math.max(0, round1((nowMs - lastModMs) / 3_600_000)) : 999;
    const steps = Number(r?.step_count || 0);
    const parentExists = !parentId || byId.has(parentId);

    if (killed) {
      killedItems.push({ id, ageHours, steps });
    } else if (ageHours >= staleHours || !parentExists) {
      if (isRawSummaryArchived(r?.raw_summary) || isPbtxtArchivedFast(annotationsDir, id)) {
        continue;
      }
      staleIdleItems.push({ id, ageHours, steps });
    }
  }

  killedItems.sort((a, b) => b.ageHours - a.ageHours || b.steps - a.steps);
  staleIdleItems.sort((a, b) => b.ageHours - a.ageHours || b.steps - a.steps);

  return {
    sqliteAvailable: true,
    totalConversations: rows.length,
    killedIds: killedItems.map((e) => e.id),
    staleIdleIds: staleIdleItems.map((e) => e.id),
    runningIds,
  };
}

export function buildHandoffSummary({
  homeDir = os.homedir(),
  conversationId = '',
  title = '',
  steps = null,
  workspace = '',
  sqliteModule = null,
} = {}) {
  const safeId = CONVERSATION_ID_RE.test(String(conversationId || '').trim())
    ? String(conversationId).trim()
    : '';
  let resolvedTitle = String(title || '').trim();
  let resolvedSteps = Number.isFinite(Number(steps)) && Number(steps) > 0 ? Number(steps) : null;
  let resolvedWorkspace = String(workspace || '').trim();
  let dbMb = null;
  const recentGoals = [];

  if (safeId) {
    const agyDir = path.join(homeDir, '.gemini', 'antigravity');
    const summaryDbPath = path.join(agyDir, 'conversation_summaries.db');
    const sqlite = loadSqliteSafe(sqliteModule);
    if (sqlite && fs.existsSync(summaryDbPath) && (sqliteModule || isSqliteDbReadyForRead(summaryDbPath))) {
      let db = null;
      try {
        db = new sqlite.DatabaseSync(summaryDbPath, { readOnly: true });
        try {
          db.exec?.('PRAGMA busy_timeout = 1000');
        } catch {
          // ignore if mock DatabaseSync has no exec
        }
        const row = db
          .prepare(
            'SELECT title, step_count, workspace_uris FROM conversation_summaries WHERE conversation_id = ?'
          )
          .get(safeId);
        if (row) {
          if (!resolvedTitle && row.title) resolvedTitle = String(row.title).trim();
          if (resolvedSteps === null && Number(row.step_count) > 0) resolvedSteps = Number(row.step_count);
          if (!resolvedWorkspace && row.workspace_uris) {
            const uris = parseWorkspaceUrisColumn(row.workspace_uris);
            if (uris.length > 0) resolvedWorkspace = uris[0];
          }
        }
      } catch {
        // fail-open
      } finally {
        try {
          db?.close?.();
        } catch {
          // ignore
        }
      }
    }

    const convDbPath = path.join(agyDir, 'conversations', `${safeId}.db`);
    let bytes = 0;
    try {
      if (fs.existsSync(convDbPath)) bytes += fs.statSync(convDbPath).size;
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(`${convDbPath}-wal`)) bytes += fs.statSync(`${convDbPath}-wal`).size;
    } catch {
      // ignore
    }
    if (bytes > 0) {
      dbMb = Number((bytes / (1024 * 1024)).toFixed(1));
    }

    const txPath = path.join(agyDir, 'brain', safeId, '.system_generated', 'logs', 'transcript.jsonl');
    const tail = readTailUtf8(txPath, 65536);
    if (tail) {
      const lines = tail.split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0 && recentGoals.length < 3; i -= 1) {
        try {
          const obj = JSON.parse(lines[i]);
          if (obj?.type !== 'USER_INPUT') continue;
          const rawContent =
            typeof obj.content === 'string'
              ? obj.content
              : typeof obj.text === 'string'
                ? obj.text
                : '';
          const cleaned = sanitizePath(rawContent.replace(/\s+/g, ' ').trim(), homeDir);
          if (cleaned) {
            recentGoals.unshift(cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned);
          }
        } catch {
          // ignore truncated first line or malformed json
        }
      }
    }
  }

  let sanitizedWs = '';
  if (resolvedWorkspace) {
    const wsPath = decodeWorkspaceFileUriToPath(resolvedWorkspace) || resolvedWorkspace;
    sanitizedWs = sanitizePath(wsPath, homeDir);
  }

  const sanitizedTitle = sanitizePath(resolvedTitle || '当前工作任务', homeDir);
  const shortId = safeId ? safeId.slice(0, 8) : '';
  const metricsParts = [];
  if (resolvedSteps !== null) metricsParts.push(`${resolvedSteps} steps`);
  if (dbMb !== null) metricsParts.push(`local .db ${dbMb} MB`);

  const lines = [
    '[Handoff 交接上下文]',
    shortId ? `- 原会话：${sanitizedTitle} (${shortId})` : `- 原会话：${sanitizedTitle}`,
  ];
  if (sanitizedWs) {
    lines.push(`- 工作区：${sanitizedWs}`);
  }
  if (metricsParts.length > 0) {
    lines.push(`- 切换原因：原会话已累积 ${metricsParts.join(' / ')}，切换干净新会话卸载本地 Electron DOM 与状态树`);
  }
  if (recentGoals.length > 0) {
    lines.push('- 最近用户诉求：');
    recentGoals.forEach((g, idx) => {
      lines.push(`  ${idx + 1}. ${g}`);
    });
  }
  lines.push(
    '- 接续指令：请基于以上交接上下文继续推进当前任务；如需核对细节可按需读取原会话 transcript.jsonl，不必全量复述。'
  );

  return {
    handoffPrompt: lines.join('\n'),
    sourceMetrics: {
      conversationId: safeId || null,
      shortId: shortId || null,
      title: sanitizedTitle,
      workspace: sanitizedWs || null,
      steps: resolvedSteps,
      dbMb,
      recentGoalsCount: recentGoals.length,
    },
  };
}

export function computeAlertSummary({
  snapshot = null,
  analysis = null,
  workers = null,
  locks = null,
  config = DEFAULT_GUARD_CONFIG,
} = {}) {
  const findings = Array.isArray(analysis?.findings) ? analysis.findings : [];
  const criticalFindings = findings.filter((f) => f?.severity === 'critical');
  const warningFindings = findings.filter((f) => f?.severity === 'warning');
  const freeRamMb = snapshot?.memory?.freeRamMb;
  const killedCount = Number(workers?.antigravity?.killedCount || 0);
  const killedDiskMb = Number(workers?.antigravity?.killedDiskMb || 0);
  const staleLocks = Array.isArray(locks?.stale) ? locks.stale.length : 0;
  const criticalLowRamGb = Number(config?.criticalLowRamGb ?? DEFAULT_GUARD_CONFIG.criticalLowRamGb);
  const criticalLowRamMb = Math.round(
    (Number.isFinite(criticalLowRamGb) && criticalLowRamGb > 0
      ? criticalLowRamGb
      : DEFAULT_GUARD_CONFIG.criticalLowRamGb) * 1024
  );
  const stepsWarn = Number(config?.sessionStepsWarn ?? DEFAULT_GUARD_CONFIG.sessionStepsWarn) || 800;
  const stepsCritical = Number(config?.sessionStepsCritical ?? DEFAULT_GUARD_CONFIG.sessionStepsCritical) || 1500;

  if (
    analysis?.status === 'critical' ||
    criticalFindings.length > 0 ||
    killedDiskMb >= 500 ||
    (typeof freeRamMb === 'number' && Number.isFinite(freeRamMb) && freeRamMb < criticalLowRamMb)
  ) {
    const reason =
      criticalFindings.length > 0
        ? `critical:${criticalFindings.length}`
        : killedDiskMb >= 500
          ? `orphans:${killedDiskMb}MB`
          : 'low-ram';
    return {
      tone: 'critical',
      count: Math.max(1, findings.length || (killedDiskMb >= 500 ? 1 : 0)),
      reason,
      stepsWarn,
      stepsCritical,
    };
  }

  if (
    analysis?.status === 'warning' ||
    warningFindings.length > 0 ||
    staleLocks > 0 ||
    killedCount >= 50
  ) {
    const reason =
      warningFindings.length > 0
        ? `warning:${warningFindings.length}`
        : killedCount >= 50
          ? `orphans:${killedCount}`
          : `stale-locks:${staleLocks}`;
    return {
      tone: 'warning',
      count: Math.max(1, findings.length || staleLocks || (killedCount >= 50 ? 1 : 0)),
      reason,
      stepsWarn,
      stepsCritical,
    };
  }

  return { tone: 'none', count: 0, reason: '', stepsWarn, stepsCritical };
}

export function resolveHostPerfDataDir(explicitDir = null, env = process.env, homeDir = os.homedir()) {
  if (explicitDir && typeof explicitDir === 'string') {
    return path.resolve(explicitDir);
  }
  if (env?.AGY_PERF_DATA_DIR) {
    return path.resolve(env.AGY_PERF_DATA_DIR);
  }
  if (env?.HOST_PERF_DATA_DIR) {
    return path.resolve(env.HOST_PERF_DATA_DIR);
  }
  return path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'host-perf-guard');
}

export function resolveHostPerfWorkspaceRepo(rawRepo, fallbackRepo = process.cwd()) {
  if (!rawRepo || typeof rawRepo !== 'string') {
    return path.resolve(fallbackRepo);
  }
  const trimmed = rawRepo.trim();
  if (!trimmed) {
    return path.resolve(fallbackRepo);
  }
  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    if (!trimmed.toLowerCase().startsWith('file://')) {
      return path.resolve(fallbackRepo);
    }
    try {
      candidate = fileURLToPath(trimmed);
    } catch {
      return path.resolve(fallbackRepo);
    }
  }
  const resolved = path.resolve(candidate);
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolved;
    }
  } catch {
    // fallback
  }
  return path.resolve(fallbackRepo);
}

function clampInt(raw, fallback, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function parseBool(raw, fallback = false) {
  if (typeof raw === 'boolean') return raw;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return fallback;
}

function jsonResponse(payload, status = 200) {
  return {
    status,
    contentType: 'application/json',
    headers: JSON_HEADERS,
    body: JSON.stringify(payload),
  };
}

function isStrictLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function createHostPerfWorkerPool({
  workerUrl = new URL('./host-perf-sample-worker.mjs', import.meta.url),
  idleTimeoutMs = WORKER_IDLE_TERMINATE_MS,
  WorkerClass = Worker,
} = {}) {
  let activeWorker = null;
  let idleTimer = null;
  let nextId = 1;
  let spawnCount = 0;
  let taskCount = 0;
  const pending = new Map();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleTermination() {
    clearIdleTimer();
    if (!activeWorker || pending.size > 0 || !(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeWorker && pending.size === 0) {
        const staleWorker = activeWorker;
        activeWorker = null;
        staleWorker.terminate().catch(() => {});
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function teardownWorker(reasonErr, targetWorker = activeWorker) {
    if (!targetWorker) return;
    if (activeWorker === targetWorker) {
      activeWorker = null;
      clearIdleTimer();
    }
    for (const [id, entry] of pending.entries()) {
      if (entry.worker !== targetWorker) continue;
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(reasonErr);
    }
    targetWorker.terminate().catch(() => {});
  }

  function ensureWorker() {
    if (activeWorker) return activeWorker;
    const w = new WorkerClass(workerUrl);
    spawnCount += 1;
    w.unref?.();

    w.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (pending.size === 0 && activeWorker === w) {
        w.unref?.();
        scheduleIdleTermination();
      }
      if (msg.ok && (msg.result !== undefined || msg.snapshot !== undefined)) {
        entry.resolve(msg.result !== undefined ? msg.result : msg.snapshot);
      } else {
        entry.reject(new Error(msg?.error || 'Host perf worker failed'));
      }
    });

    w.on('error', (err) => {
      const normalized = err instanceof Error ? err : new Error(String(err));
      teardownWorker(normalized, w);
    });

    w.on('exit', (code) => {
      teardownWorker(new Error(`Host perf worker exited with code ${code}`), w);
    });

    activeWorker = w;
    return w;
  }

  function runTask(workerData, timeoutMs = SAMPLE_WORKER_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      clearIdleTimer();
      let w;
      try {
        w = ensureWorker();
      } catch (err) {
        reject(err);
        return;
      }

      const id = nextId;
      nextId += 1;
      taskCount += 1;
      const taskLabel = workerData?.task || 'snapshot';
      w.ref?.();

      const timer = setTimeout(() => {
        const timedOutEntry = pending.get(id);
        if (!timedOutEntry) return;
        pending.delete(id);
        timedOutEntry.reject(new Error(`Host perf worker task (${taskLabel}) timed out`));
        teardownWorker(new Error(`Host perf worker restarted after ${taskLabel} timeout`), w);
      }, timeoutMs);
      timer.unref?.();

      pending.set(id, { resolve, reject, timer, worker: w });
      try {
        w.postMessage({ id, payload: workerData });
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        if (pending.size === 0 && activeWorker === w) {
          w.unref?.();
          scheduleIdleTermination();
        }
        reject(err);
      }
    });
  }

  async function dispose() {
    clearIdleTimer();
    const cur = activeWorker;
    activeWorker = null;
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error('Host perf worker pool disposed'));
    }
    if (cur) {
      await cur.terminate().catch(() => {});
    }
  }

  function getStats() {
    return {
      hasWorker: Boolean(activeWorker),
      pendingCount: pending.size,
      spawnCount,
      taskCount,
    };
  }

  return { runTask, dispose, getStats };
}

const defaultWorkerPool = createHostPerfWorkerPool();

export function runHostPerfWorkerTask(workerData, timeoutMs = SAMPLE_WORKER_TIMEOUT_MS) {
  return defaultWorkerPool.runTask(workerData, timeoutMs);
}

export function disposeHostPerfWorkerPool() {
  return defaultWorkerPool.dispose();
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, args, { windowsHide: true, ...options }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

async function defaultCallConversationService(method, payload = {}, timeoutMs = 6000) {
  if (!ALLOWED_CONVERSATION_METHODS.has(method)) {
    throw new Error(`Unsupported ConversationService method: ${method}`);
  }
  if (!lsRuntimeEndpoint.baseUrl && lsRuntimeEndpoint.addr !== 'test.invalid') {
    await ensureLsEndpointDiscovered({ force: false }).catch(() => false);
  }
  const baseUrl = String(lsRuntimeEndpoint.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl || !isStrictLoopbackUrl(baseUrl)) {
    throw new Error('Antigravity Language Server loopback endpoint unavailable');
  }
  const csrfToken = String(lsRuntimeEndpoint.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const urlStr = `${baseUrl}/product.v1.ConversationService/${method}`;
  const bodyText = JSON.stringify(payload || {});
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    ...(csrfToken
      ? {
          'x-antigravity-csrf-token': csrfToken,
          'x-codeium-csrf-token': csrfToken,
        }
      : {}),
  };

  if (urlStr.startsWith('https://')) {
    const parsed = new URL(urlStr);
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        req.destroy(new Error('ConversationService request timed out'));
        reject(new Error('ConversationService request timed out'));
      }, timeoutMs);
      timer.unref?.();
      const req = https.request(
        {
          hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
          port: Number(parsed.port || 443),
          path: parsed.pathname,
          method: 'POST',
          rejectUnauthorized: false,
          headers: { ...headers, 'Content-Length': bodyBuf.length },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const raw = Buffer.concat(chunks).toString('utf8');
            const status = Number(res.statusCode || 0);
            if (status >= 200 && status < 300) {
              try {
                resolve(JSON.parse(raw || '{}'));
              } catch {
                resolve({});
              }
            } else {
              reject(new Error(`ConversationService HTTP ${status}: ${raw.slice(0, 160)}`));
            }
          });
        }
      );
      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      req.write(bodyBuf);
      req.end();
    });
  }

  const res = await fetch(urlStr, {
    method: 'POST',
    headers,
    body: bodyText,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ConversationService HTTP ${res.status}: ${text.slice(0, 160)}`);
  }
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

const MAGPIE_PRESET_LINE_RE = /^(\uFEFF?preset[ \t]*:[ \t]*)(['"]?)([a-zA-Z0-9_-]+)\2(?=[ \t]*(?:#.*)?(?:\r?$))/m;

export function switchMagpiePresetEssentials(homeDir = os.homedir()) {
  const pluginsYml = path.join(homeDir, '.config', 'magpie', 'plugins.yml');
  const displayPath = sanitizePath(pluginsYml, homeDir);
  if (!fs.existsSync(pluginsYml)) {
    return { ok: true, changed: false, action: 'missing', path: displayPath };
  }
  const raw = fs.readFileSync(pluginsYml, 'utf8');
  const match = MAGPIE_PRESET_LINE_RE.exec(raw);
  if (!match) {
    return { ok: true, changed: false, action: 'no-preset-key', path: displayPath };
  }
  const currentPreset = match[3];
  if (currentPreset === 'essentials') {
    return { ok: true, changed: false, action: 'already-essentials', path: displayPath, preset: 'essentials' };
  }
  const backupPath = `${pluginsYml}.bak`;
  fs.writeFileSync(backupPath, raw, 'utf8');
  const updated = raw.replace(MAGPIE_PRESET_LINE_RE, '$1$2essentials$2');
  fs.writeFileSync(pluginsYml, updated, 'utf8');
  return {
    ok: true,
    changed: true,
    action: 'updated-to-essentials',
    previousPreset: currentPreset,
    preset: 'essentials',
    path: displayPath,
    backupPath: sanitizePath(backupPath, homeDir),
  };
}

export function createHostPerfController(customDeps = {}) {
  const homeDir = customDeps.homeDir || os.homedir();
  const env = customDeps.env || process.env;
  const platform = customDeps.platform || process.platform;
  const dataDir = resolveHostPerfDataDir(customDeps.dataDir || null, env, homeDir);
  const lockDir = customDeps.lockDir
    ? path.resolve(customDeps.lockDir)
    : resolveLockDir(null, env);
  const defaultRepo = path.resolve(customDeps.repoRoot || process.cwd());
  const cooldownMs =
    typeof customDeps.cooldownMs === 'number' && customDeps.cooldownMs >= 0
      ? customDeps.cooldownMs
      : DEFAULT_COOLDOWN_MS;
  const now = customDeps.now || (() => Date.now());
  const hasInjectedCollector = Boolean(customDeps.collectHostSnapshot || customDeps.execFileSync);
  const hasInjectedFixer = Boolean(customDeps.applyControlledRemediation || customDeps.execFileSync);
  const hasInjectedCacheCleaner = Boolean(
    customDeps.cleanAntigravityCache ||
      customDeps.execFileSync ||
      customDeps.detectRunning ||
      customDeps.probeLocked
  );
  const collectHostSnapshot = customDeps.collectHostSnapshot || defaultCollectHostSnapshot;
  const applyControlledRemediation =
    customDeps.applyControlledRemediation || defaultApplyControlledRemediation;
  const cleanAntigravityCache =
    customDeps.cleanAntigravityCache || defaultCleanAntigravityCache;
  const cleanStaleTaskLogs =
    customDeps.cleanStaleTaskLogs || defaultCleanStaleTaskLogs;
  const callConversationService =
    customDeps.callConversationService || defaultCallConversationService;
  const workerPool = customDeps.workerPool || defaultWorkerPool;
  const execWorkerTask = (payload, timeoutMs) => workerPool.runTask(payload, timeoutMs);

  let lastSnapshotPayload = null;
  let lastSnapshotAtMs = 0;
  let inFlightSnapshot = null;
  let inFlightMutation = null;
  const reportCache = new Map();
  const hostLedgerPath = path.join(dataDir, HOST_LEDGER_FILE);
  const hookLedgerPath = path.join(dataDir, HOOK_LEDGER_FILE);

  function readFileStamp(targetPath) {
    try {
      const st = fs.statSync(targetPath);
      return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino || 0}`;
    } catch {
      return 'missing';
    }
  }

  async function runExclusiveMutation(kind, fn) {
    if (inFlightMutation) {
      return {
        status: 409,
        payload: {
          ok: false,
          kind,
          error: `Another host remediation action (${inFlightMutation}) is already in progress`,
        },
      };
    }
    inFlightMutation = kind;
    try {
      return await fn();
    } finally {
      inFlightMutation = null;
    }
  }

  function makeHostLedger() {
    return createRotatingLedger({
      filePath: path.join(dataDir, HOST_LEDGER_FILE),
      maxBytes: LEDGER_MAX_BYTES,
      maxArchives: LEDGER_MAX_ARCHIVES,
      compress: true,
    });
  }

  function makeHookLedger() {
    return createRotatingLedger({
      filePath: path.join(dataDir, HOOK_LEDGER_FILE),
      maxBytes: 512 * 1024,
      maxArchives: 2,
      compress: false,
    });
  }

  function sanitizeLedgerStats(st, corruptLines) {
    return {
      ...st,
      filePath: sanitizePath(st.filePath, homeDir),
      corruptLines,
    };
  }

  function ensureMutableSnapshot() {
    if (lastSnapshotPayload?.snapshot) {
      const snap = {
        ...lastSnapshotPayload.snapshot,
        filesystem: lastSnapshotPayload.snapshot.filesystem
          ? { ...lastSnapshotPayload.snapshot.filesystem }
          : undefined,
      };
      lastSnapshotPayload = { ...lastSnapshotPayload, snapshot: snap };
      return snap;
    }
    const hostRead = makeHostLedger().readRecords({ limit: 1 });
    const latestRecordedSnapshot =
      hostRead.records.length > 0 ? hostRead.records[hostRead.records.length - 1]?.snapshot : null;
    if (!latestRecordedSnapshot) return null;
    const cloned = {
      ...latestRecordedSnapshot,
      filesystem: latestRecordedSnapshot.filesystem
        ? { ...latestRecordedSnapshot.filesystem }
        : undefined,
    };
    lastSnapshotPayload = {
      snapshot: cloned,
      analysis: analyzeSnapshot(cloned),
      recorded: null,
      cached: true,
    };
    return cloned;
  }

  function buildCompactStatePatch(repoRoot, workersOverride = null) {
    const resolvedRepo = resolveHostPerfWorkspaceRepo(repoRoot, defaultRepo);
    const locks = getLocksPayload();
    const configPayload = getConfigPayload();
    const currentSnapshot = lastSnapshotPayload?.snapshot || null;
    const currentAnalysis =
      lastSnapshotPayload?.analysis || (currentSnapshot ? analyzeSnapshot(currentSnapshot) : null);
    const workers =
      workersOverride ||
      currentSnapshot?.filesystem?.workers || {
        antigravity: {
          installed: fs.existsSync(path.join(homeDir, '.gemini', 'antigravity')),
          sqliteAvailable: false,
          totalConversations: 0,
          totalSubagents: 0,
          activeSubagents: 0,
          killedCount: 0,
          killedDiskMb: 0,
          staleIdleCount: 0,
          staleIdleDiskMb: 0,
          orphanParentCount: 0,
          swarmEventFiles: 0,
          swarmEventMb: 0,
          killedIds: [],
          staleIdleIds: [],
          samples: [],
        },
        orca: {
          available: false,
          total: 0,
          liveCount: 0,
          unreleasedCount: 0,
          releasedCount: 0,
          unreleasedDispatches: [],
          samples: [],
        },
      };
    const alertSummary = computeAlertSummary({
      snapshot: currentSnapshot,
      analysis: currentAnalysis,
      workers,
      locks,
      config: configPayload.config,
    });
    return {
      snapshot: currentSnapshot,
      analysis: currentAnalysis,
      workers,
      locks,
      alertSummary,
      snapshotSource: lastSnapshotPayload ? 'live' : 'none',
      meta: {
        platform,
        cooldownMs,
        sampling: Boolean(inFlightSnapshot),
        isRemoteEndpoint: false,
        lastSampledAt: currentSnapshot?.capturedAt || null,
        dataDir: sanitizePath(dataDir, homeDir),
        repoRoot: sanitizePath(resolvedRepo, homeDir),
      },
    };
  }

  function patchCachedSnapshot(mutator, repoRoot) {
    const snap = ensureMutableSnapshot();
    if (snap && typeof mutator === 'function') {
      mutator(snap);
      lastSnapshotPayload = {
        ...lastSnapshotPayload,
        snapshot: snap,
        analysis: analyzeSnapshot(snap),
      };
    }
    return buildCompactStatePatch(repoRoot);
  }

  function patchFixResultIntoSnapshot(fixResult, repoRoot) {
    const actions = Array.isArray(fixResult?.actions) ? fixResult.actions : [];
    const vscodeStep = actions.find((a) => a && a.step === 'ensure-vscode-settings') || null;
    const magpieStep = actions.find((a) => a && a.step === 'rotate-magpie-usage') || null;
    const browserStep = actions.find((a) => a && a.step === 'reap-headless-chromium') || null;

    return patchCachedSnapshot((snap) => {
      if (!snap.filesystem) return;
      if (vscodeStep?.ok === true && snap.filesystem.workspaceWatchers?.repo) {
        snap.filesystem.workspaceWatchers = {
          ...snap.filesystem.workspaceWatchers,
          repo: {
            ...snap.filesystem.workspaceWatchers.repo,
            exists: true,
            configured: true,
          },
        };
      }
      if (magpieStep?.action === 'archived' && snap.filesystem.magpie) {
        snap.filesystem.magpie = {
          ...snap.filesystem.magpie,
          usageJsonlMb: 0,
        };
      }
      if (Array.isArray(browserStep?.terminated) && browserStep.terminated.length > 0 && Array.isArray(snap.watched)) {
        const killedPids = new Set(browserStep.terminated.map((pid) => Number(pid)));
        snap.watched = snap.watched.filter(
          (p) => !(String(p?.name || '').toLowerCase() === 'chrome-headless-shell' && killedPids.has(Number(p?.pid)))
        );
      }
    }, repoRoot);
  }

  function getConfigPayload() {
    const configPath = path.join(dataDir, CONFIG_FILENAME);
    const active = loadGuardConfig({ dataDir, env });
    return {
      config: { ...active, allowCommands: [...active.allowCommands] },
      defaults: { ...DEFAULT_GUARD_CONFIG, allowCommands: [...DEFAULT_GUARD_CONFIG.allowCommands] },
      configPath: sanitizePath(configPath, homeDir),
      exists: fs.existsSync(configPath),
    };
  }

  function getReportPayload(windowSize = 20) {
    const safeWindow = clampInt(windowSize, 20, 1, 200);
    const cacheKey = `${safeWindow}|${readFileStamp(dataDir)}|${readFileStamp(hostLedgerPath)}|${readFileStamp(hookLedgerPath)}`;
    if (reportCache.has(cacheKey)) {
      return reportCache.get(cacheKey);
    }
    const hostLedger = makeHostLedger();
    const hookLedger = makeHookLedger();
    const hostRead = hostLedger.readRecords({ limit: safeWindow });
    const hookRead = hookLedger.readRecords();
    const report = buildOverheadReport({
      snapshotRecords: hostRead.records,
      hookRecords: hookRead.records,
      window: safeWindow,
    });
    const latestRecorded =
      hostRead.records.length > 0 ? hostRead.records[hostRead.records.length - 1] : null;
    const latestRecordedSnapshot = latestRecorded?.snapshot || null;
    const latestRecordedAnalysis = latestRecordedSnapshot
      ? analyzeSnapshot(latestRecordedSnapshot)
      : null;
    const payload = {
      report,
      hooks: report.hookOverhead || summarizeHookOverhead(hookRead.records),
      latestRecordedSnapshot,
      latestRecordedAnalysis,
      ledgers: {
        host: sanitizeLedgerStats(hostLedger.stats(), hostRead.corruptLines),
        hooks: sanitizeLedgerStats(hookLedger.stats(), hookRead.corruptLines),
      },
    };
    if (reportCache.size >= REPORT_CACHE_MAX_ENTRIES) {
      const oldestKey = reportCache.keys().next().value;
      if (oldestKey !== undefined) reportCache.delete(oldestKey);
    }
    reportCache.set(cacheKey, payload);
    return payload;
  }

  function getLocksPayload() {
    const res = listLocks(lockDir);
    return {
      lockDir: sanitizePath(lockDir, homeDir),
      active: res.active,
      stale: res.stale,
    };
  }

  function getStatePayload(query = {}, opts = undefined) {
    const repoRoot = resolveHostPerfWorkspaceRepo(query?.repo, defaultRepo);
    const endpointId =
      String(opts?.endpointId || LOCAL_ENDPOINT_ID).trim() || LOCAL_ENDPOINT_ID;
    const isRemoteEndpoint = endpointId !== LOCAL_ENDPOINT_ID;
    const { report, hooks, latestRecordedSnapshot, latestRecordedAnalysis, ledgers } =
      getReportPayload(query?.window || 20);
    const locks = getLocksPayload();
    const configPayload = getConfigPayload();
    const currentSnapshot = lastSnapshotPayload?.snapshot || latestRecordedSnapshot;
    const currentAnalysis =
      lastSnapshotPayload?.analysis ||
      (currentSnapshot === latestRecordedSnapshot
        ? latestRecordedAnalysis
        : currentSnapshot
          ? analyzeSnapshot(currentSnapshot)
          : null);
    const workers = currentSnapshot?.filesystem?.workers || {
      antigravity: collectSubagentResidue({ homeDir, sqliteModule: customDeps.sqliteModule }),
      orca: { available: false, total: 0, liveCount: 0, unreleasedCount: 0, releasedCount: 0, unreleasedDispatches: [], samples: [] },
    };
    const alertSummary = computeAlertSummary({
      snapshot: currentSnapshot,
      analysis: currentAnalysis,
      workers,
      locks,
      config: configPayload.config,
    });

    return {
      snapshot: currentSnapshot,
      analysis: currentAnalysis,
      workers,
      alertSummary,
      snapshotSource: lastSnapshotPayload
        ? 'live'
        : currentSnapshot
          ? 'ledger'
          : 'none',
      report,
      hooks,
      ledgers,
      locks,
      config: configPayload,
      meta: {
        platform,
        cooldownMs,
        sampling: Boolean(inFlightSnapshot),
        isRemoteEndpoint,
        lastSampledAt: lastSnapshotPayload?.snapshot?.capturedAt || currentSnapshot?.capturedAt || null,
        dataDir: sanitizePath(dataDir, homeDir),
        repoRoot: sanitizePath(repoRoot, homeDir),
      },
    };
  }

  async function collectSnapshotSafely({ sampleSec, repoRoot }) {
    if (hasInjectedCollector || typeof Worker !== 'function') {
      return collectHostSnapshot({
        sampleSec,
        homeDir,
        repoRoot,
        platform,
        execFileSync: customDeps.execFileSync,
      });
    }
    return execWorkerTask({
      task: 'snapshot',
      sampleSec,
      homeDir,
      repoRoot,
      platform,
    });
  }

  async function runSnapshot(query = {}) {
    const sampleSec = clampInt(query?.sampleSec, 1, 1, 5);
    const record = parseBool(query?.record, true);
    const force = parseBool(query?.force, false);
    const repoRoot = resolveHostPerfWorkspaceRepo(query?.repo, defaultRepo);

    if (!force && lastSnapshotPayload && now() - lastSnapshotAtMs < cooldownMs) {
      return {
        ...lastSnapshotPayload,
        cached: true,
        cooldownRemainingMs: Math.max(0, cooldownMs - (now() - lastSnapshotAtMs)),
      };
    }

    if (inFlightSnapshot) {
      const shared = await inFlightSnapshot;
      return { ...shared, cached: true, coalesced: true };
    }

    inFlightSnapshot = Promise.resolve()
      .then(async () => {
        const snapshot = await collectSnapshotSafely({ sampleSec, repoRoot });
        const analysis = analyzeSnapshot(snapshot);
        let recorded = null;
        if (record) {
          const ledger = makeHostLedger();
          const rec = ledger.append({
            recordedAt: snapshot.capturedAt,
            snapshot,
            analysis: {
              status: analysis.status,
              exitCode: analysis.exitCode,
              findingIds: analysis.findings.map((f) => f.id),
            },
          });
          reportCache.clear();
          recorded = {
            path: sanitizePath(rec.path, homeDir),
            bytes: rec.bytes,
            rotated: rec.rotated,
            pruned: rec.pruned,
          };
        }
        const payload = { snapshot, analysis, recorded, cached: false };
        lastSnapshotPayload = payload;
        lastSnapshotAtMs = now();
        return payload;
      })
      .finally(() => {
        inFlightSnapshot = null;
      });

    return inFlightSnapshot;
  }

  async function handleFixPreview(query = {}) {
    const repoRoot = resolveHostPerfWorkspaceRepo(query?.repo, defaultRepo);
    const magpieMaxMb = clampInt(query?.magpieMaxMb, 20, 1, 10240);
    if (!hasInjectedFixer && typeof Worker === 'function') {
      return execWorkerTask({
        task: 'fix-preview',
        repoRoot,
        homeDir,
        lockDir,
        magpieMaxMb,
        platform,
      });
    }
    return applyControlledRemediation({
      repoRoot,
      homeDir,
      lockDir,
      magpieMaxMb,
      dryRun: true,
      confirmKillBrowsers: false,
      platform,
      execFileSync: customDeps.execFileSync,
    });
  }

  async function handleFixApply(body = {}) {
    const repoRoot = resolveHostPerfWorkspaceRepo(body?.repo, defaultRepo);
    const magpieMaxMb = clampInt(body?.magpieMaxMb, 20, 1, 10240);
    const confirmKillBrowsers = body?.confirmKillBrowsers === true;
    if (!hasInjectedFixer && typeof Worker === 'function') {
      return execWorkerTask({
        task: 'fix-apply',
        repoRoot,
        homeDir,
        lockDir,
        magpieMaxMb,
        confirmKillBrowsers,
        platform,
      });
    }
    return applyControlledRemediation({
      repoRoot,
      homeDir,
      lockDir,
      magpieMaxMb,
      dryRun: false,
      confirmKillBrowsers,
      platform,
      execFileSync: customDeps.execFileSync,
    });
  }

  async function handleCleanCachePreview() {
    if (!hasInjectedCacheCleaner && typeof Worker === 'function') {
      return execWorkerTask({
        task: 'cache-preview',
        homeDir,
        platform,
      });
    }
    return cleanAntigravityCache({
      homeDir,
      userDataDir: customDeps.userDataDir || null,
      dryRun: true,
      platform,
      execFileSync: customDeps.execFileSync,
      detectRunning: customDeps.detectRunning,
      probeLocked: customDeps.probeLocked,
    });
  }

  function handleLocksPurge() {
    const res = purgeStaleLocks(lockDir, { dryRun: false });
    return {
      ok: true,
      lockDir: sanitizePath(lockDir, homeDir),
      removed: res.removed,
      active: res.active,
    };
  }

  function handleConfigSave(body = {}) {
    if (body && body.reset === true) {
      const res = saveGuardConfig(null, { dataDir, env, reset: true });
      return {
        ok: true,
        reset: true,
        config: { ...res.config, allowCommands: [...res.config.allowCommands] },
        defaults: { ...DEFAULT_GUARD_CONFIG, allowCommands: [...DEFAULT_GUARD_CONFIG.allowCommands] },
        configPath: sanitizePath(res.configPath, homeDir),
        exists: false,
      };
    }

    const patch =
      body && typeof body.config === 'object' && body.config !== null ? body.config : body;
    const res = saveGuardConfig(patch, { dataDir, env, reset: false });
    return {
      ok: true,
      reset: false,
      config: { ...res.config, allowCommands: [...res.config.allowCommands] },
      defaults: { ...DEFAULT_GUARD_CONFIG, allowCommands: [...DEFAULT_GUARD_CONFIG.allowCommands] },
      configPath: sanitizePath(res.configPath, homeDir),
      exists: true,
    };
  }

  async function handleHostPerfAction(body = {}) {
    const kind = String(body?.kind || '').trim();
    const repoRoot = resolveHostPerfWorkspaceRepo(body?.repo, defaultRepo);
    const magpieMaxMb = clampInt(body?.magpieMaxMb, 20, 1, 10240);

    switch (kind) {
      case 'quick_release': {
        return runExclusiveMutation(kind, async () => {
          const result =
            !hasInjectedFixer && typeof Worker === 'function'
              ? await execWorkerTask({
                  task: 'fix-apply',
                  repoRoot,
                  homeDir,
                  lockDir,
                  magpieMaxMb,
                  confirmKillBrowsers: false,
                  platform,
                })
              : applyControlledRemediation({
                  repoRoot,
                  homeDir,
                  lockDir,
                  magpieMaxMb,
                  dryRun: false,
                  confirmKillBrowsers: false,
                  platform,
                  execFileSync: customDeps.execFileSync,
                });
          const statePatch = patchFixResultIntoSnapshot(result, repoRoot);
          return { status: 200, payload: { ok: true, kind, result, statePatch } };
        });
      }
      case 'fix_vscode': {
        const result = ensureWorkspaceVscodeSettings(repoRoot, { dryRun: false, homeDir });
        const statePatch = patchCachedSnapshot((snap) => {
          if (result?.ok === true && snap.filesystem?.workspaceWatchers?.repo) {
            snap.filesystem.workspaceWatchers = {
              ...snap.filesystem.workspaceWatchers,
              repo: {
                ...snap.filesystem.workspaceWatchers.repo,
                exists: true,
                configured: true,
              },
            };
          }
        }, repoRoot);
        return { status: 200, payload: { ok: true, kind, result, statePatch } };
      }
      case 'archive_magpie_log': {
        const result = rotateMagpieUsageJsonl(homeDir, { maxMb: 0.001, dryRun: false });
        const statePatch = patchCachedSnapshot((snap) => {
          if (result?.action === 'archived' && snap.filesystem?.magpie) {
            snap.filesystem.magpie = {
              ...snap.filesystem.magpie,
              usageJsonlMb: 0,
            };
          }
        }, repoRoot);
        return { status: 200, payload: { ok: true, kind, result, statePatch } };
      }
      case 'set_magpie_essentials': {
        const result = switchMagpiePresetEssentials(homeDir);
        const statePatch = patchCachedSnapshot((snap) => {
          if (result?.preset === 'essentials' && snap.filesystem?.magpie) {
            snap.filesystem.magpie = {
              ...snap.filesystem.magpie,
              preset: 'essentials',
            };
          }
        }, repoRoot);
        return { status: 200, payload: { ok: true, kind, result, statePatch } };
      }
      case 'purge_locks': {
        const result = handleLocksPurge();
        const statePatch = buildCompactStatePatch(repoRoot);
        return { status: 200, payload: { ok: true, kind, result, statePatch } };
      }
      case 'kill_orphan_browsers': {
        if (body?.confirm !== true) {
          return {
            status: 400,
            payload: { ok: false, kind, error: 'Explicit confirm=true is required to terminate orphan browsers' },
          };
        }
        return runExclusiveMutation(kind, async () => {
          const result =
            !customDeps.execFileSync && typeof Worker === 'function'
              ? await execWorkerTask({
                  task: 'kill-orphan-browsers',
                  homeDir,
                  platform,
                })
              : reapOrphanHeadlessBrowsers({
                  dryRun: false,
                  confirmKill: true,
                  platform,
                  homeDir,
                  execFileSync: customDeps.execFileSync,
                });
          const statePatch = patchCachedSnapshot((snap) => {
            const terminated = Array.isArray(result?.terminated) ? result.terminated : [];
            if (terminated.length > 0 && Array.isArray(snap.watched)) {
              const killedPids = new Set(terminated.map((pid) => Number(pid)));
              snap.watched = snap.watched.filter(
                (p) => !(String(p?.name || '').toLowerCase() === 'chrome-headless-shell' && killedPids.has(Number(p?.pid)))
              );
            }
          }, repoRoot);
          return { status: 200, payload: { ok: true, kind, result, statePatch } };
        });
      }
      case 'archive_conversation': {
        const conversationId = String(body?.conversationId || '').trim();
        if (!CONVERSATION_ID_RE.test(conversationId)) {
          return {
            status: 400,
            payload: { ok: false, kind, error: 'Valid conversationId is required' },
          };
        }
        const result = await callConversationService('UpdateConversation', {
          conversationId,
          annotations: { archived: true },
        });
        const statePatch = buildCompactStatePatch(repoRoot);
        return { status: 200, payload: { ok: true, kind, conversationId, result, statePatch } };
      }
      case 'create_fresh_conversation': {
        const sourceConversationId = String(body?.sourceConversationId || '').trim();
        const sourceTitle = String(body?.sourceTitle || '').trim();
        const sourceSteps = body?.sourceSteps;
        const workspace = String(body?.workspace || body?.repo || '').trim();
        const handoff = buildHandoffSummary({
          homeDir,
          conversationId: sourceConversationId,
          title: sourceTitle,
          steps: sourceSteps,
          workspace,
          sqliteModule: customDeps.sqliteModule,
        });
        const cleanSourceTitle = sourceTitle ? sanitizePath(sourceTitle, homeDir) : '';
        const explicitTitle = body?.title ? sanitizePath(String(body.title).trim(), homeDir) : '';
        const derivedTitle = cleanSourceTitle
          ? `接续 · ${cleanSourceTitle.slice(0, 48)}`
          : handoff.sourceMetrics?.title && handoff.sourceMetrics.title !== '当前工作任务'
            ? `接续 · ${handoff.sourceMetrics.title.slice(0, 48)}`
            : '交接新会话';
        const title = (explicitTitle || derivedTitle).slice(0, 80);
        const result = await callConversationService('CreateConversation', { title });
        return {
          status: 200,
          payload: {
            ok: true,
            kind,
            conversationId: result?.conversation?.id || null,
            title,
            handoffPrompt: handoff.handoffPrompt,
            sourceMetrics: handoff.sourceMetrics,
            result,
          },
        };
      }
      case 'purge_killed_subagents': {
        if (body?.confirm !== true) {
          return {
            status: 400,
            payload: { ok: false, kind, error: 'Explicit confirm=true is required to purge killed subagents' },
          };
        }
        return runExclusiveMutation(kind, async () => {
          const fastMode = body?.fastMode === true;
          const limit = clampInt(body?.limit, fastMode ? 20 : 50, 1, 100);
          const currentConvId = String(body?.currentConversationId || env?.ANTIGRAVITY_CONVERSATION_ID || '')
            .trim()
            .toLowerCase();
          const excludeSet = new Set(
            (Array.isArray(body?.excludeIds) ? body.excludeIds : [])
              .map((id) => String(id || '').trim().toLowerCase())
              .filter((id) => STRICT_UUID_RE.test(id))
          );

          const fastAudit = querySubagentCandidatesFast({
            homeDir,
            sqliteModule: customDeps.sqliteModule,
          });
          const allKilledEligible = (fastAudit.killedIds || []).filter(
            (id) => STRICT_UUID_RE.test(id) && id.toLowerCase() !== currentConvId
          );
          const eligibleIds = allKilledEligible.filter((id) => !excludeSet.has(id.toLowerCase()));
          const targetIds = eligibleIds.slice(0, limit);
          const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
          const convDir = path.join(homeDir, '.gemini', 'antigravity', 'conversations');

          // Measure disk sizes ONLY for the selected batch to avoid crawling 300+ dirs twice.
          const diskById = new Map();
          for (const id of targetIds) {
            diskById.set(id, measureSubagentDiskBytesFast(id, brainDir, convDir));
          }

          const deletedIds = [];
          const failedIds = [];
          let diskCleanupFailedCount = 0;
          let freedBytes = 0;

          await runWithConcurrency(targetIds, SUBAGENT_BATCH_CONCURRENCY, async (id) => {
            const sizes = diskById.get(id) || { brainBytes: 0, convBytes: 0 };
            let deleted = false;
            try {
              await callConversationService('DeleteConversation', { conversationId: id });
              deleted = true;
              deletedIds.push(id);
            } catch {
              failedIds.push(id);
            }
            if (deleted) {
              freedBytes += sizes.convBytes;
              try {
                const brainTarget = path.join(brainDir, id);
                if (fs.existsSync(brainTarget) && isStrictlyInsideDir(brainTarget, brainDir)) {
                  const st = fs.lstatSync(brainTarget);
                  if (!st.isSymbolicLink() && st.isDirectory()) {
                    fs.rmSync(brainTarget, { recursive: true, force: true });
                    freedBytes += sizes.brainBytes;
                  }
                }
              } catch {
                diskCleanupFailedCount += 1;
              }
            }
          });

          const deletedCount = deletedIds.length;
          const failedCount = failedIds.length;
          const freedMb = Math.max(0, round1(freedBytes / (1024 * 1024)));
          const remainingEligibleCount = Math.max(0, eligibleIds.length - targetIds.length);
          const prevSnapKilled = lastSnapshotPayload?.snapshot?.filesystem?.workers?.antigravity?.killedCount;
          const remainingKilledCount =
            excludeSet.size > 0 && Number.isFinite(Number(prevSnapKilled))
              ? Math.max(remainingEligibleCount, Math.max(0, Number(prevSnapKilled) - deletedCount))
              : Math.max(0, eligibleIds.length - deletedCount);

          if (targetIds.length > 0 && deletedCount === 0 && failedCount > 0) {
            return {
              status: 500,
              payload: {
                ok: false,
                kind,
                error: 'Failed to delete killed subagents',
                deletedCount,
                failedCount,
                diskCleanupFailedCount,
                deletedIds,
                failedIds,
                totalBeforeBatch: eligibleIds.length,
                remainingKilledCount,
                remainingEligibleCount,
                freedMb,
              },
            };
          }

          const deletedSetLower = new Set(deletedIds.map((id) => id.toLowerCase()));
          const statePatch = patchCachedSnapshot((snap) => {
            const prevAw = snap.filesystem?.workers?.antigravity;
            if (!snap.filesystem || !prevAw) return;
            const nextKilledCount =
              excludeSet.size > 0
                ? Math.max(remainingEligibleCount, Math.max(0, Number(prevAw.killedCount || 0) - deletedCount))
                : remainingKilledCount;
            const nextKilledDiskMb = Math.max(
              0,
              round1((Number(prevAw.killedDiskMb) || 0) - freedMb)
            );
            const nextAw = {
              ...prevAw,
              totalConversations: Math.max(0, Number(prevAw.totalConversations || 0) - deletedCount),
              totalSubagents: Math.max(0, Number(prevAw.totalSubagents || 0) - deletedCount),
              killedCount: nextKilledCount,
              killedDiskMb: nextKilledCount === 0 ? 0 : nextKilledDiskMb,
              killedIds: Array.isArray(prevAw.killedIds)
                ? prevAw.killedIds.filter((id) => !deletedSetLower.has(String(id || '').toLowerCase()))
                : [],
              samples: Array.isArray(prevAw.samples)
                ? prevAw.samples.filter((s) => !deletedSetLower.has(String(s?.id || '').toLowerCase()))
                : [],
            };
            snap.filesystem = {
              ...snap.filesystem,
              workers: {
                ...snap.filesystem.workers,
                antigravity: nextAw,
              },
            };
          }, repoRoot);

          return {
            status: 200,
            payload: {
              ok: true,
              kind,
              deletedCount,
              failedCount,
              diskCleanupFailedCount,
              deletedIds,
              failedIds,
              totalBeforeBatch: eligibleIds.length,
              remainingKilledCount,
              remainingEligibleCount,
              freedMb,
              statePatch,
            },
          };
        });
      }
      case 'archive_stale_subagents': {
        return runExclusiveMutation(kind, async () => {
          const limit = clampInt(body?.limit, 30, 1, 100);
          const currentConvId = String(body?.currentConversationId || env?.ANTIGRAVITY_CONVERSATION_ID || '')
            .trim()
            .toLowerCase();
          const excludeSet = new Set(
            (Array.isArray(body?.excludeIds) ? body.excludeIds : [])
              .map((id) => String(id || '').trim().toLowerCase())
              .filter((id) => STRICT_UUID_RE.test(id))
          );

          const fastAudit = querySubagentCandidatesFast({
            homeDir,
            sqliteModule: customDeps.sqliteModule,
          });
          const eligibleIds = (fastAudit.staleIdleIds || []).filter(
            (id) =>
              STRICT_UUID_RE.test(id) &&
              id.toLowerCase() !== currentConvId &&
              !excludeSet.has(id.toLowerCase())
          );
          const targetIds = eligibleIds.slice(0, limit);
          const brainDir = path.join(homeDir, '.gemini', 'antigravity', 'brain');
          const convDir = path.join(homeDir, '.gemini', 'antigravity', 'conversations');

          const diskById = new Map();
          for (const id of targetIds) {
            diskById.set(id, measureSubagentDiskBytesFast(id, brainDir, convDir));
          }

          const archivedIds = [];
          const failedIds = [];
          let hiddenBytes = 0;

          await runWithConcurrency(targetIds, SUBAGENT_BATCH_CONCURRENCY, async (id) => {
            try {
              await callConversationService('UpdateConversation', {
                conversationId: id,
                annotations: { archived: true },
              });
              archivedIds.push(id);
              hiddenBytes += diskById.get(id)?.bytes || 0;
            } catch {
              failedIds.push(id);
            }
          });

          const archivedCount = archivedIds.length;
          const failedCount = failedIds.length;
          const hiddenDiskMb = Math.max(0, round1(hiddenBytes / (1024 * 1024)));
          const remainingStaleCount = Math.max(0, eligibleIds.length - archivedCount);

          if (targetIds.length > 0 && archivedCount === 0 && failedCount > 0) {
            return {
              status: 500,
              payload: {
                ok: false,
                kind,
                error: 'Failed to archive stale subagents',
                archivedCount,
                failedCount,
                archivedIds,
                failedIds,
                remainingStaleCount,
              },
            };
          }

          const archivedSetLower = new Set(archivedIds.map((id) => id.toLowerCase()));
          const statePatch = patchCachedSnapshot((snap) => {
            const prevAw = snap.filesystem?.workers?.antigravity;
            if (!snap.filesystem || !prevAw) return;
            const nextAw = {
              ...prevAw,
              staleIdleCount: Math.max(0, Math.min(remainingStaleCount, Number(prevAw.staleIdleCount || 0) - archivedCount)),
              staleIdleDiskMb:
                remainingStaleCount === 0
                  ? 0
                  : Math.max(0, round1((Number(prevAw.staleIdleDiskMb) || 0) - hiddenDiskMb)),
              staleIdleIds: Array.isArray(prevAw.staleIdleIds)
                ? prevAw.staleIdleIds.filter((id) => !archivedSetLower.has(String(id || '').toLowerCase()))
                : [],
              samples: Array.isArray(prevAw.samples)
                ? prevAw.samples.filter((s) => !archivedSetLower.has(String(s?.id || '').toLowerCase()))
                : [],
            };
            snap.filesystem = {
              ...snap.filesystem,
              workers: {
                ...snap.filesystem.workers,
                antigravity: nextAw,
              },
            };
          }, repoRoot);

          return {
            status: 200,
            payload: {
              ok: true,
              kind,
              archivedCount,
              failedCount,
              archivedIds,
              failedIds,
              remainingStaleCount,
              statePatch,
            },
          };
        });
      }
      case 'release_orca_workers': {
        return runExclusiveMutation(kind, async () => {
          let targets = [];
          if (customDeps.execFileSync) {
            const orcaAudit = collectOrcaWorkerAudit({
              homeDir,
              execFileSync: customDeps.execFileSync,
              enabled: true,
            });
            targets = (orcaAudit.unreleasedDispatches || []).filter((d) =>
              ORCA_DISPATCH_ID_RE.test(String(d?.dispatchId || ''))
            );
          } else {
            let listOutput = '';
            try {
              listOutput = await execFileAsync(
                'orca',
                ['orchestration', 'worker-list', '--environment', 'local', '--json'],
                { encoding: 'utf8', timeout: 5000 }
              );
            } catch {
              listOutput = '';
            }
            const orcaAudit = collectOrcaWorkerAudit({
              homeDir,
              execFileSync: () => listOutput,
              enabled: Boolean(listOutput),
            });
            targets = (orcaAudit.unreleasedDispatches || []).filter((d) =>
              ORCA_DISPATCH_ID_RE.test(String(d?.dispatchId || ''))
            );
          }
          const releasedIds = [];
          let failedCount = 0;
          if (customDeps.execFileSync) {
            for (const item of targets) {
              try {
                customDeps.execFileSync(
                  'orca',
                  ['orchestration', 'worker-release', '--environment', 'local', '--dispatch', item.dispatchId],
                  { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
                );
                releasedIds.push(item.dispatchId);
              } catch {
                failedCount += 1;
              }
            }
          } else {
            await runWithConcurrency(targets, SUBAGENT_BATCH_CONCURRENCY, async (item) => {
              try {
                await execFileAsync(
                  'orca',
                  ['orchestration', 'worker-release', '--environment', 'local', '--dispatch', item.dispatchId],
                  { encoding: 'utf8', timeout: 8000 }
                );
                releasedIds.push(item.dispatchId);
              } catch {
                failedCount += 1;
              }
            });
          }
          if (targets.length > 0 && releasedIds.length === 0 && failedCount > 0) {
            return {
              status: 500,
              payload: {
                ok: false,
                kind,
                error: 'Failed to release Orca workers',
                releasedCount: 0,
                failedCount,
                releasedIds,
              },
            };
          }
          const releasedSet = new Set(releasedIds);
          const statePatch = patchCachedSnapshot((snap) => {
            const prevOw = snap.filesystem?.workers?.orca;
            if (!snap.filesystem || !prevOw) return;
            const prevUnreleased = Number(prevOw.unreleasedCount || targets.length || 0);
            const nextOw = {
              ...prevOw,
              unreleasedCount: Math.max(0, prevUnreleased - releasedIds.length),
              releasedCount: Number(prevOw.releasedCount || 0) + releasedIds.length,
              unreleasedDispatches: Array.isArray(prevOw.unreleasedDispatches)
                ? prevOw.unreleasedDispatches.filter((d) => !releasedSet.has(d?.dispatchId))
                : [],
              samples: Array.isArray(prevOw.samples)
                ? prevOw.samples.map((s) =>
                    releasedSet.has(s?.dispatchId) ? { ...s, terminalState: 'released' } : s
                  )
                : [],
            };
            snap.filesystem = {
              ...snap.filesystem,
              workers: {
                ...snap.filesystem.workers,
                orca: nextOw,
              },
            };
          }, repoRoot);

          return {
            status: 200,
            payload: {
              ok: true,
              kind,
              releasedCount: releasedIds.length,
              failedCount,
              releasedIds,
              statePatch,
            },
          };
        });
      }
      case 'audit_task_logs': {
        const minMb = Number.isFinite(Number(body?.minMb)) ? Math.max(1, Number(body.minMb)) : 2;
        const minAgeHours = Number.isFinite(Number(body?.minAgeHours))
          ? Math.max(24, Number(body.minAgeHours))
          : 24;
        const activeAudit = querySubagentCandidatesFast({
          homeDir,
          sqliteModule: customDeps.sqliteModule,
        });
        const excludeIds = new Set(activeAudit.runningIds || []);
        const currentConvId = String(body?.currentConversationId || env?.ANTIGRAVITY_CONVERSATION_ID || '').trim();
        if (currentConvId) excludeIds.add(currentConvId);
        if (Array.isArray(body?.excludeConversationIds)) {
          for (const rawId of body.excludeConversationIds) {
            const cleanId = String(rawId || '').trim();
            if (cleanId) excludeIds.add(cleanId);
          }
        }
        const excludeConversationIds = [...excludeIds];
        const result =
          !hasInjectedFixer &&
          customDeps.useWorkerThread !== false &&
          !customDeps.cleanStaleTaskLogs &&
          typeof Worker === 'function'
            ? await execWorkerTask({
                task: 'audit-task-logs',
                homeDir,
                minMb,
                minAgeHours,
                excludeConversationIds,
              })
            : cleanStaleTaskLogs({
                homeDir,
                dryRun: true,
                confirmClean: false,
                minMb,
                minAgeHours,
                excludeConversationIds,
              });
        return {
          status: 200,
          payload: {
            ok: true,
            kind,
            result,
          },
        };
      }
      case 'clean_stale_task_logs': {
        if (body?.confirm !== true) {
          return {
            status: 400,
            payload: {
              ok: false,
              kind,
              error: 'Explicit confirm=true is required to clean stale task logs',
            },
          };
        }
        return runExclusiveMutation(kind, async () => {
          const minMb = Number.isFinite(Number(body?.minMb)) ? Math.max(1, Number(body.minMb)) : 2;
          const minAgeHours = Number.isFinite(Number(body?.minAgeHours))
            ? Math.max(24, Number(body.minAgeHours))
            : 24;
          const activeAudit = querySubagentCandidatesFast({
            homeDir,
            sqliteModule: customDeps.sqliteModule,
          });
          const excludeIds = new Set(activeAudit.runningIds || []);
          const currentConvId = String(body?.currentConversationId || env?.ANTIGRAVITY_CONVERSATION_ID || '').trim();
          if (currentConvId) excludeIds.add(currentConvId);
          if (Array.isArray(body?.excludeConversationIds)) {
            for (const rawId of body.excludeConversationIds) {
              const cleanId = String(rawId || '').trim();
              if (cleanId) excludeIds.add(cleanId);
            }
          }
          const excludeConversationIds = [...excludeIds];
          const result =
            !hasInjectedFixer &&
            customDeps.useWorkerThread !== false &&
            !customDeps.cleanStaleTaskLogs &&
            typeof Worker === 'function'
              ? await execWorkerTask({
                  task: 'clean-stale-task-logs',
                  homeDir,
                  minMb,
                  minAgeHours,
                  excludeConversationIds,
                })
              : cleanStaleTaskLogs({
                  homeDir,
                  dryRun: false,
                  confirmClean: true,
                  minMb,
                  minAgeHours,
                  excludeConversationIds,
                });
          const statePatch = patchCachedSnapshot((snap) => {
            if (!snap.filesystem?.brain) return;
            if (!customDeps.cleanStaleTaskLogs) {
              const refreshedBrain = collectBrainTelemetry(homeDir);
              snap.filesystem = {
                ...snap.filesystem,
                brain: {
                  ...snap.filesystem.brain,
                  taskLogs: refreshedBrain.taskLogs,
                },
              };
            } else if (snap.filesystem.brain.taskLogs) {
              const prevTl = snap.filesystem.brain.taskLogs;
              const delCount = Array.isArray(result?.removed)
                ? result.removed.length
                : Number(result?.deletedCount || 0);
              const delMb = Number(result?.freedMb || 0);
              const nextStale = Math.max(0, Number(prevTl.staleOversizedCount || 0) - delCount);
              const nextOversized = Math.max(
                Number(prevTl.activeOversizedCount || 0),
                Number(prevTl.oversizedCount || 0) - delCount
              );
              snap.filesystem = {
                ...snap.filesystem,
                brain: {
                  ...snap.filesystem.brain,
                  taskLogs: {
                    ...prevTl,
                    totalFiles: Math.max(0, Number(prevTl.totalFiles || 0) - delCount),
                    totalMb: Math.max(0, round1((Number(prevTl.totalMb) || 0) - delMb)),
                    oversizedCount: nextOversized,
                    staleOversizedCount: nextStale,
                    reclaimableStaleMb:
                      nextStale === 0
                        ? 0
                        : Math.max(0, round1((Number(prevTl.reclaimableStaleMb) || 0) - delMb)),
                  },
                },
              };
            }
          }, repoRoot);
          return {
            status: 200,
            payload: {
              ok: true,
              kind,
              result,
              statePatch,
            },
          };
        });
      }
      default:
        return {
          status: 400,
          payload: { ok: false, error: `Unsupported host perf action kind: ${kind || '(empty)'}` },
        };
    }
  }

  const REMOTE_BLOCKED_ACTIONS = new Set([
    'host_perf_fix_apply',
    'host_perf_locks_purge',
    'host_perf_config',
    'host_perf_action',
  ]);

  async function executeAction(action, data = {}, opts = undefined) {
    try {
      const endpointId =
        String(opts?.endpointId || LOCAL_ENDPOINT_ID).trim() || LOCAL_ENDPOINT_ID;
      const isRemoteEndpoint = endpointId !== LOCAL_ENDPOINT_ID;
      if (isRemoteEndpoint && REMOTE_BLOCKED_ACTIONS.has(action)) {
        return jsonResponse(
          {
            ok: false,
            error: 'Host Perf Guard mutations are restricted to the local workstation endpoint',
          },
          400
        );
      }

      switch (action) {
        case 'host_perf_state':
          return jsonResponse(getStatePayload(data, opts));
        case 'host_perf_snapshot':
          return jsonResponse(await runSnapshot(data));
        case 'host_perf_fix_preview':
          return jsonResponse(await handleFixPreview(data));
        case 'host_perf_fix_apply': {
          const out = await runExclusiveMutation('fix_apply', async () => {
            const result = await handleFixApply(data);
            const statePatch = patchFixResultIntoSnapshot(result, data?.repo);
            return {
              status: 200,
              payload: { ...result, statePatch },
            };
          });
          return jsonResponse(out.payload, out.status);
        }
        case 'host_perf_cache_preview':
          return jsonResponse(await handleCleanCachePreview());
        case 'host_perf_locks_purge': {
          const result = handleLocksPurge();
          const statePatch = buildCompactStatePatch(defaultRepo);
          return jsonResponse({ ...result, statePatch });
        }
        case 'host_perf_config':
          return jsonResponse(handleConfigSave(data));
        case 'host_perf_action': {
          const out = await handleHostPerfAction(data);
          return jsonResponse(out.payload, out.status);
        }
        default:
          return jsonResponse({ error: `Unsupported host perf action: ${action}` }, 404);
      }
    } catch (err) {
      return jsonResponse({ error: err?.message || 'Host perf action failed' }, 500);
    }
  }

  return {
    getStatePayload,
    runSnapshot,
    handleFixPreview,
    handleFixApply,
    handleCleanCachePreview,
    handleLocksPurge,
    handleConfigSave,
    handleHostPerfAction,
    executeAction,
    dispose: () => (customDeps.workerPool ? customDeps.workerPool.dispose() : Promise.resolve()),
  };
}

let defaultController = null;

function getDefaultController() {
  if (!defaultController) {
    defaultController = createHostPerfController();
  }
  return defaultController;
}

export async function executeHostPerfAction(action, data = {}, opts = undefined) {
  if (opts?.hostPerfController) {
    return opts.hostPerfController.executeAction(action, data, opts);
  }
  return getDefaultController().executeAction(action, data, opts);
}
