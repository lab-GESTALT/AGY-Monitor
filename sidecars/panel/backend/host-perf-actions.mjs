/**
 * @fileoverview Host Perf Guard backend action controller for the fused AGY Monitor panel.
 *
 * Bridges Plane B core modules (`backend/host-perf-core/*`) to the 7 narrow
 * `/api/host-perf/*` routes, sharing `~/.gemini/antigravity/plugin_data/host-perf-guard/`
 * with the active `host-perf-guard` lifecycle hooks while enforcing:
 * - Zero background polling (pure on-demand reads and sampling);
 * - Single-flight deduplication and 3s cooldown on live host snapshots;
 * - Zero arbitrary command execution routes;
 * - Path sanitization so raw home directory paths never leak to HTTP clients.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIG_FILENAME,
  DEFAULT_GUARD_CONFIG,
  loadGuardConfig,
  saveGuardConfig,
} from './host-perf-core/hooks/config.mjs';
import { sanitizePath } from './host-perf-core/monitor/schema.mjs';
import { collectHostSnapshot as defaultCollectHostSnapshot } from './host-perf-core/monitor/host-collector.mjs';
import { analyzeSnapshot } from './host-perf-core/monitor/analyzer.mjs';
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
import { applyControlledRemediation as defaultApplyControlledRemediation } from './host-perf-core/remediate/fixer.mjs';
import { cleanAntigravityCache as defaultCleanAntigravityCache } from './host-perf-core/remediate/cache-cleaner.mjs';

const HOST_LEDGER_FILE = 'host-snapshots.jsonl';
const HOOK_LEDGER_FILE = 'hook-overhead.jsonl';
const LEDGER_MAX_BYTES = 2 * 1024 * 1024;
const LEDGER_MAX_ARCHIVES = 5;
const DEFAULT_COOLDOWN_MS = 3000;
const JSON_HEADERS = Object.freeze({ 'Cache-Control': 'no-store' });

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
  return fs.existsSync(resolved) ? resolved : path.resolve(fallbackRepo);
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
  const collectHostSnapshot = customDeps.collectHostSnapshot || defaultCollectHostSnapshot;
  const applyControlledRemediation =
    customDeps.applyControlledRemediation || defaultApplyControlledRemediation;
  const cleanAntigravityCache =
    customDeps.cleanAntigravityCache || defaultCleanAntigravityCache;

  let lastSnapshotPayload = null;
  let lastSnapshotAtMs = 0;
  let inFlightSnapshot = null;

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
    return {
      report,
      hooks: summarizeHookOverhead(hookRead.records),
      latestRecordedSnapshot: latestRecorded?.snapshot || null,
      ledgers: {
        host: sanitizeLedgerStats(hostLedger.stats(), hostRead.corruptLines),
        hooks: sanitizeLedgerStats(hookLedger.stats(), hookRead.corruptLines),
      },
    };
  }

  function getLocksPayload() {
    const res = listLocks(lockDir);
    return {
      lockDir: sanitizePath(lockDir, homeDir),
      active: res.active,
      stale: res.stale,
    };
  }

  function getStatePayload(query = {}) {
    const repoRoot = resolveHostPerfWorkspaceRepo(query?.repo, defaultRepo);
    const { report, hooks, latestRecordedSnapshot, ledgers } = getReportPayload(query?.window || 20);
    const locks = getLocksPayload();
    const configPayload = getConfigPayload();
    const currentSnapshot = lastSnapshotPayload?.snapshot || latestRecordedSnapshot;
    const currentAnalysis =
      lastSnapshotPayload?.analysis || (currentSnapshot ? analyzeSnapshot(currentSnapshot) : null);

    return {
      snapshot: currentSnapshot,
      analysis: currentAnalysis,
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
        lastSampledAt: lastSnapshotPayload?.snapshot?.capturedAt || currentSnapshot?.capturedAt || null,
        dataDir: sanitizePath(dataDir, homeDir),
        repoRoot: sanitizePath(repoRoot, homeDir),
      },
    };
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
      .then(() => {
        const snapshot = collectHostSnapshot({
          sampleSec,
          homeDir,
          repoRoot,
          platform,
          execFileSync: customDeps.execFileSync,
        });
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

  function handleFixPreview(query = {}) {
    const repoRoot = resolveHostPerfWorkspaceRepo(query?.repo, defaultRepo);
    const magpieMaxMb = clampInt(query?.magpieMaxMb, 20, 1, 10240);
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

  function handleFixApply(body = {}) {
    const repoRoot = resolveHostPerfWorkspaceRepo(body?.repo, defaultRepo);
    const magpieMaxMb = clampInt(body?.magpieMaxMb, 20, 1, 10240);
    const confirmKillBrowsers = body?.confirmKillBrowsers === true;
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

  function handleCleanCachePreview(query = {}) {
    return cleanAntigravityCache({
      homeDir,
      userDataDir: query?.userDataDir || null,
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

  async function executeAction(action, data = {}) {
    try {
      switch (action) {
        case 'host_perf_state':
          return jsonResponse(getStatePayload(data));
        case 'host_perf_snapshot':
          return jsonResponse(await runSnapshot(data));
        case 'host_perf_fix_preview':
          return jsonResponse(handleFixPreview(data));
        case 'host_perf_fix_apply':
          return jsonResponse(handleFixApply(data));
        case 'host_perf_cache_preview':
          return jsonResponse(handleCleanCachePreview(data));
        case 'host_perf_locks_purge':
          return jsonResponse(handleLocksPurge());
        case 'host_perf_config':
          return jsonResponse(handleConfigSave(data));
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
    executeAction,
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
    return opts.hostPerfController.executeAction(action, data);
  }
  return getDefaultController().executeAction(action, data);
}
