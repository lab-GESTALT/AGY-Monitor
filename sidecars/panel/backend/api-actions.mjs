/**
 * @fileoverview Sidecar Webview 与主窗口双栖桥接共享的 API 路由分发与运行时引导层。
 *
 * 与 `sidecar_sdk` 完全解耦，使同一套遥测聚合、偏好持久化、云端目录同步与自更新逻辑可同时服务于：
 * 1. Antigravity 2.0 客户端右侧辅助栏 (`main.mjs` -> `SidecarApp`)；
 * 2. Antigravity IDE / 2.0 后台守护桥接进程 (`mcp-entry.mjs` -> `bridge-daemon.mjs`)。
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BRIDGE_API_ROUTE_DEFS, LOCAL_ENDPOINT_ID } from '../shared/window-bridge-protocol.mjs';
import {
  clearRemoteEndpointCaches,
  resolveEndpointContext,
  trackEndpointRequestEnd,
  trackEndpointRequestStart,
} from './endpoint-registry.mjs';
import { isLocalHostRequest, readLocalAsync } from './http-helpers.mjs';
import { revealLocalExportFile, writeLocalExportFile } from './file-exporter.mjs';
import {
  clearScannerRuntimeMemos,
  collectAuthoritativeLiveCascadeIds,
} from './local-scanner.mjs';
import {
  clearRuntimeCaches,
  cloudSyncState,
  computeRuntimeCodeVersion,
  createDefaultSettingsObject,
  inFlightRequests,
  isPlainObject,
  loadSettings,
  lsRuntimeEndpoint,
  normalizeModelDisplayMode,
  normalizeModernUi,
  normalizePluginUpdateMode,
  DEFAULT_WINDOW_MOUNT_MODE,
  normalizeWindowMountMode,
  pluginUpdateState,
  saveSettingsObject,
} from './config.mjs';
import { ensureLsEndpointDiscovered } from './ls-discovery.mjs';
import {
  performPluginUpdate,
  scheduleSidecarRestart,
  setSidecarRestartHandler,
  syncCloudCatalog,
} from './plugin-updater.mjs';
import { getCloudStatus } from './pricing-catalog.mjs';
import { buildTelemetryPayload, clearTelemetryBuilderMemo } from './telemetry-builder.mjs';
import {
  ensureDesktopLaunchEntriesConfigured,
  triggerDesktopHostRelaunch,
} from './desktop-launcher-config.mjs';
import {
  ensureIdeRemoteDebuggingArgv,
  getDefaultWindowBridgeStatus,
  notifyWindowOverlaySetting,
  resolveDevToolsPortCandidates,
  startDefaultWindowBridge,
} from './window-bridge.mjs';
import {
  ensureCliStatusLineConfigured,
  getCliStatusLineRuntimeStatus,
} from './cli-statusline-config.mjs';
import { executeHostPerfAction } from './host-perf-actions.mjs';

export const bootBundleVersion = computeRuntimeCodeVersion();

let standalonePortListener = null;

export function setStandalonePortListener(listener) {
  standalonePortListener = typeof listener === 'function' ? listener : null;
}

export { isLocalHostRequest, readLocalAsync };

const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;

function sanitizePositiveFiniteMs(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 && num <= MAX_SAFE_DATE_MS ? Math.floor(num) : 0;
}

function projectDisplayStep(st) {
  const {
    stepIndex, createdAtMs, isCompactionStep, isImageGenStep, modelKey, modelShort, modelLabel,
    modelUpstream, responseModel, modelSource, tokPerSec, ttftSec, totalDurationSec,
    nativeStreamSec, thinkingDurationSec, hasToolCalls, selectedSpeedReason, anomaly, anomalySig,
    contextTokens, inputTokens, cacheReadTokens,
    outputTokens, thinkingTokens, responseTokens, cacheHitPct, costUsd, inCostUsd,
    cacheCostUsd, outCostUsd, agentId, agentCascadeId, agentKind, agentOrdinal,
    agentCustomRole, agentLabel, agentBadge, agentRole, agentIndex, isSubagent,
    isSideQuestion, sideIndex, turnIndex, isTurnStart, isLatestTurn, turnPrompt,
    turnPromptClean, turnHasMedia, turnMediaOnly, rootTurnIndex, isRootTurnStart,
    isRootLatestTurn, rootTurnPrompt, rootTurnPromptClean, rootTurnHasMedia,
    rootTurnMediaOnly,
  } = st;
  return {
    stepIndex, createdAtMs, isCompactionStep, isImageGenStep, modelKey, modelShort, modelLabel,
    modelUpstream, responseModel, modelSource, tokPerSec, ttftSec, totalDurationSec,
    nativeStreamSec, thinkingDurationSec, hasToolCalls, selectedSpeedReason,
    ...(anomaly ? { anomaly, anomalySig } : {}),
    contextTokens, inputTokens, cacheReadTokens,
    outputTokens, thinkingTokens, responseTokens, cacheHitPct, costUsd, inCostUsd,
    cacheCostUsd, outCostUsd, agentId, agentCascadeId, agentKind, agentOrdinal,
    agentCustomRole, agentLabel, agentBadge, agentRole, agentIndex, isSubagent,
    isSideQuestion, sideIndex, turnIndex, isTurnStart, isLatestTurn, turnPrompt,
    turnPromptClean, turnHasMedia, turnMediaOnly, rootTurnIndex, isRootTurnStart,
    isRootLatestTurn, rootTurnPrompt, rootTurnPromptClean, rootTurnHasMedia,
    rootTurnMediaOnly,
  };
}

const MAX_DISPLAY_STEP_CACHE_ENTRIES = 16;
const MAX_DISPLAY_CACHE_ROWS = 24_000;
const displayStepsCache = new Map();
const displayStepFields = Object.keys(projectDisplayStep({ anomaly: true, anomalySig: '' })).filter(
  (k) => k !== 'anomaly'
);

function buildEndpointErrorResponse(epCtx) {
  return {
    status: Number(epCtx?.status || 400),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      error: epCtx?.error || 'Invalid endpointId',
      ...(epCtx?.retryable ? { retryable: true } : {}),
    }),
  };
}

function resolveActionEndpoint(data, opts) {
  const rawId =
    opts && opts.endpointId !== undefined
      ? opts.endpointId
      : isPlainObject(data) && data.endpointId !== undefined
        ? data.endpointId
        : undefined;
  return resolveEndpointContext(rawId);
}

function stripEndpointField(data) {
  if (!isPlainObject(data) || !Object.prototype.hasOwnProperty.call(data, 'endpointId')) {
    return data;
  }
  const { endpointId: _ignored, ...rest } = data;
  return rest;
}

function sameDisplayRow(a, b) {
  for (const key of displayStepFields) {
    if (a[key] !== b[key]) return false;
  }
  return a.anomaly === b.anomaly || isDeepStrictEqual(a.anomaly, b.anomaly);
}

// One contiguous replacement per agent. Rows are newest-first, so an append
// normally shares the entire suffix. Never assume timestamps or indices are unique.
function projectDisplayRows(old, rows) {
  if (!old || !rows) return { rows: rows?.map(projectDisplayStep), patch: null };
  const limit = Math.min(old.length, rows.length);
  let start = 0;
  while (start < limit && sameDisplayRow(old[start], rows[start])) start++;
  if (start === old.length && start === rows.length) return { rows: old, patch: null };
  let tail = 0;
  while (tail < limit - start &&
      sameDisplayRow(old[old.length - 1 - tail], rows[rows.length - 1 - tail])) tail++;
  const insert = rows.slice(start, rows.length - tail).map(projectDisplayStep);
  return {
    rows: old.slice(0, start).concat(insert, old.slice(old.length - tail)),
    patch: { start, remove: old.length - start - tail, insert, before: old.length, after: rows.length },
  };
}

function projectDisplayTelemetry(payload, requestedRevision, allowDelta) {
  const active = payload.activeConversation;
  const agents = active.agents;
  const endpointKey = payload.endpoint?.id || LOCAL_ENDPOINT_ID;
  const sourceSteps = [active.recentSteps, ...agents.map((agent) => agent.recentSteps)];
  let projected;
  let revision;
  let stepDelta;
  if (typeof requestedRevision === 'string') {
    const cacheKey = `${endpointKey}::${active.cascadeId || '__empty__'}`;
    const scope = [
      endpointKey,
      active.cascadeId,
      ...agents.map((agent) => agent.agentId),
    ];
    const previous = displayStepsCache.get(cacheKey);
    const base = previous && isDeepStrictEqual(scope, previous.scope) ? previous : null;
    const slices = sourceSteps.map((rows, i) => {
      if (base && rows && base.sources[i]?.deref() === rows) {
        return { rows: base.steps[i], patch: null };
      }
      return projectDisplayRows(base?.steps[i], rows);
    });
    projected = slices.map(slice => slice.rows);
    const unchanged = base && projected.every((rows, i) => rows === base.steps[i]);
    revision = unchanged ? base.revision : randomUUID();
    if (!unchanged && allowDelta && base && requestedRevision === base.revision &&
        projected.every((rows, i) => Boolean(rows) === Boolean(base.steps[i]))) {
      const patches = slices.map(slice => slice.patch);
      const edits = patches.reduce((n, patch) => n + (patch?.insert.length || 0), 0);
      const total = projected.reduce((n, rows) => n + (rows?.length || 0), 0);
      if (edits <= 128 && edits * 2 < total) {
        stepDelta = { base: base.revision, patches };
      }
    }
    displayStepsCache.delete(cacheKey);
    const rowCount = projected.reduce((n, rows) => n + (rows?.length || 0), 0);
    let retained = rowCount;
    for (const entry of displayStepsCache.values()) retained += entry.rowCount;
    // Always keep the current revision, including one exceptionally long session.
    for (const [key, entry] of displayStepsCache) {
      if (displayStepsCache.size < MAX_DISPLAY_STEP_CACHE_ENTRIES && retained <= MAX_DISPLAY_CACHE_ROWS) break;
      retained -= entry.rowCount;
      displayStepsCache.delete(key);
    }
    displayStepsCache.set(cacheKey, {
      rowCount,
      scope,
      steps: projected,
      revision,
      sources: sourceSteps.map((steps) => steps ? new WeakRef(steps) : undefined),
    });
  }
  projected ||= sourceSteps.map((steps) => steps?.map(projectDisplayStep));
  const stepsUnchanged = revision !== undefined && requestedRevision === revision;
  return {
    ...payload,
    ...(revision ? { stepRevision: revision, stepsUnchanged } : {}),
    ...(stepDelta ? { stepDelta } : {}),
    activeConversation: {
      ...active,
      recentSteps: stepsUnchanged || stepDelta ? undefined : projected[0],
      agents: agents.map((agent, index) => projected[index + 1]
        ? { ...agent, recentSteps: stepsUnchanged || stepDelta ? undefined : projected[index + 1] }
        : agent),
    },
  };
}

export async function executeTelemetryAction(data, opts = {}) {
  const { onRestart = null } = opts || {};
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const isRemote = epCtx.isRemote;
  const rawConvId = String(
    data?.conversationId || (isRemote ? '' : process.env.ANTIGRAVITY_CONVERSATION_ID || '')
  ).trim();
  const convId = rawConvId && !/[\\/]|\.\./.test(rawConvId) ? rawConvId : '';
  const force = data?.force === '1' || data?.force === true;
  if (lsRuntimeEndpoint.addr !== 'test.invalid') {
    if (!isRemote && !lsRuntimeEndpoint.baseUrl) {
      await ensureLsEndpointDiscovered({ force: false });
    }
    if (isRemote || lsRuntimeEndpoint.baseUrl) {
      const shouldForceCloud = force && Date.now() - cloudSyncState.lastAttemptMs > 15_000;
      if (!isRemote && shouldForceCloud) {
        await Promise.race([
          syncCloudCatalog({ force: true }).catch(() => {}),
          new Promise((r) => setTimeout(r, 1200)),
        ]);
      } else {
        syncCloudCatalog({ force: shouldForceCloud }).catch(() => {});
      }
    }
  }
  const rawScope = String(data?.scope || '').trim();
  const scope =
    rawScope === 'capsule' ||
    rawScope === 'consumption' ||
    rawScope === 'consumption-presets' ||
    rawScope === 'conversation'
      ? rawScope
      : '';
  const filterOpts = {
    range: data?.range || 'all',
    startMs: sanitizePositiveFiniteMs(data?.startMs),
    endMs: sanitizePositiveFiniteMs(data?.endMs),
    ...(scope ? { scope } : {}),
    endpoint: epCtx.endpoint,
  };
  let payload;
  trackEndpointRequestStart(epCtx.endpoint);
  try {
    payload = await buildTelemetryPayload(convId, force, filterOpts);
  } catch (err) {
    if (
      !pluginUpdateState.isUpdating &&
      lsRuntimeEndpoint.addr !== 'test.invalid' &&
      bootBundleVersion &&
      String(computeRuntimeCodeVersion()) !== String(bootBundleVersion)
    ) {
      if (typeof onRestart === 'function') {
        onRestart();
      } else {
        scheduleSidecarRestart(150);
      }
    }
    throw err;
  } finally {
    trackEndpointRequestEnd(epCtx.endpoint);
  }
  if (
    !pluginUpdateState.isUpdating &&
    bootBundleVersion &&
    payload?.uiBundleVersion &&
    String(payload.uiBundleVersion) !== String(bootBundleVersion)
  ) {
    if (typeof onRestart === 'function') {
      onRestart();
    } else {
      scheduleSidecarRestart(150);
    }
  }
  const isScopedConsumptionPayload =
    payload?.scope === 'consumption' || payload?.scope === 'consumption-presets';
  const responsePayload =
    payload?.scope !== 'capsule' && !isScopedConsumptionPayload && data?.stepDetails === 'display'
      ? projectDisplayTelemetry(payload, data.stepRevision, data.stepDelta === '1')
      : payload;
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(responsePayload),
  };
}

export function executeSettingsAction(data) {
  const payload = isPlainObject(data) ? stripEndpointField(data) : {};
  let prevMountMode = DEFAULT_WINDOW_MOUNT_MODE;
  const { ok, current, updated } = saveSettingsObject(
    (currentSettings) => {
      const nextPluginUpdateMode =
        payload.pluginUpdateMode !== undefined
          ? normalizePluginUpdateMode(payload.pluginUpdateMode)
          : normalizePluginUpdateMode(currentSettings.pluginUpdateMode);
      prevMountMode = normalizeWindowMountMode(
        currentSettings.windowMountMode,
        currentSettings.enableWindowOverlay
      );
      const nextWindowMountMode =
        payload.windowMountMode !== undefined
          ? normalizeWindowMountMode(payload.windowMountMode)
          : typeof payload.enableWindowOverlay === 'boolean'
            ? payload.enableWindowOverlay
              ? prevMountMode === 'sidebar'
                ? DEFAULT_WINDOW_MOUNT_MODE
                : prevMountMode
              : 'sidebar'
            : prevMountMode;
      const nextModelDisplayMode =
        payload.modelDisplayMode !== undefined
          ? normalizeModelDisplayMode(payload.modelDisplayMode)
          : typeof payload.showUpstreamModel === 'boolean'
            ? payload.showUpstreamModel
              ? 'upstream'
              : 'short'
            : normalizeModelDisplayMode(
                currentSettings.modelDisplayMode,
                currentSettings.showUpstreamModel
              );
      const nextModernUi =
        payload.modernUi !== undefined
          ? normalizeModernUi(payload.modernUi)
          : payload.experimentalModernUi !== undefined
            ? normalizeModernUi(payload.experimentalModernUi)
            : normalizeModernUi(currentSettings.modernUi);
      return {
        ...currentSettings,
        ...payload,
        modernUi: nextModernUi,
        modelDisplayMode: nextModelDisplayMode,
        pluginUpdateMode: nextPluginUpdateMode,
        windowMountMode: nextWindowMountMode,
      };
    },
    { preserveFutureFields: true }
  );
  if (!ok) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to persist settings' }),
    };
  }
  applyPostSaveSettingsEffects(current, updated, prevMountMode);
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    updated,
    body: JSON.stringify(updated),
  };
}

export function executeResetSettingsAction() {
  const { ok, current, updated } = saveSettingsObject(() => createDefaultSettingsObject(), {
    preserveFutureFields: false,
  });
  if (!ok) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to reset settings' }),
    };
  }
  const prevMountMode = normalizeWindowMountMode(
    current.windowMountMode,
    current.enableWindowOverlay
  );
  applyPostSaveSettingsEffects(current, updated, prevMountMode, { reset: true });
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    updated,
    body: JSON.stringify(updated),
  };
}

function applyPostSaveSettingsEffects(current, updated, prevMountMode, { reset = false } = {}) {
  const windowMountChanged = updated.windowMountMode !== prevMountMode;
  inFlightRequests.clear();
  if (reset || windowMountChanged) {
    clearTelemetryBuilderMemo();
  }
  if (windowMountChanged) {
    void notifyWindowOverlaySetting(updated.enableWindowOverlay);
  }
  if ((updated.enableCliStatusLine !== false) !== (current.enableCliStatusLine !== false)) {
    ensureCliStatusLineConfigured({ enabled: updated.enableCliStatusLine !== false });
  }
  if (
    typeof standalonePortListener === 'function' &&
    Number(updated.standalonePort || 0) !== Number(current.standalonePort || 0)
  ) {
    try {
      standalonePortListener(Number(updated.standalonePort || 0));
    } catch {
      // 忽略独立端口热重载回调异常
    }
  }
}

export function executeRebuildCacheAction(data = undefined, opts = {}) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) {
    return buildEndpointErrorResponse(epCtx);
  }
  const liveCascadeIds = collectAuthoritativeLiveCascadeIds(
    epCtx.isRemote ? epCtx.endpoint : null
  );
  const ok = epCtx.isRemote
    ? clearRemoteEndpointCaches(epCtx.id, { liveCascadeIds })
    : clearRuntimeCaches({ liveCascadeIds });
  if (!ok) {
    return {
      ok: false,
      status: 500,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Failed to clear trajectory cache' }),
    };
  }
  const cachePrefix = `${epCtx.id}::`;
  for (const key of Array.from(displayStepsCache.keys())) {
    if (key.startsWith(cachePrefix)) {
      displayStepsCache.delete(key);
    }
  }
  clearScannerRuntimeMemos(epCtx.isRemote ? epCtx.id : null);
  clearTelemetryBuilderMemo(epCtx.id);
  return {
    ok: true,
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: true, endpointId: epCtx.id, clearedAt: Date.now() }),
  };
}

export async function executeCloudSyncAction() {
  const cloudStatus = await syncCloudCatalog({ force: true });
  clearTelemetryBuilderMemo();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: !cloudStatus.lastSyncError, cloudStatus }),
  };
}

export async function executePluginUpdateAction(opts) {
  const result = await performPluginUpdate({ onRestart: opts?.onRestart });
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ...result, cloudStatus: getCloudStatus() }),
  };
}

export async function executeBridgeRelaunchAction() {
  ensureIdeRemoteDebuggingArgv({ enabled: true });
  const launchConfig = await ensureDesktopLaunchEntriesConfigured({ enabled: true }).catch(
    () => null
  );
  const result = await triggerDesktopHostRelaunch({
    stalePortFiles: resolveDevToolsPortCandidates(),
    readOnlyShortcutPaths: launchConfig?.readOnlyPaths || [],
  });
  return {
    status: result.ok ? 200 : Number(result.status || 500),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeCliStatusLineAction(rawAction) {
  const action = String(rawAction || '').trim();
  if (action !== 'force_install' && action !== 'clear_flags') {
    return {
      status: 400,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({ ok: false, error: 'Unsupported CLI statusLine action' }),
    };
  }

  let current = loadSettings();
  if (action === 'force_install' && current.enableCliStatusLine === false) {
    const saved = saveSettingsObject(
      (cur) => ({
        ...cur,
        enableCliStatusLine: true,
      }),
      { preserveFutureFields: true }
    );
    if (saved.ok) {
      current = saved.updated;
    }
  }

  const result = ensureCliStatusLineConfigured({
    enabled: true,
    forceReplaceCustom: action === 'force_install',
    preserveManagedFlags: false,
  });
  const cliStatusLine = getCliStatusLineRuntimeStatus();
  const ok = Boolean(result?.updated || result?.alreadyConfigured || cliStatusLine.configured);
  return {
    status: ok ? 200 : 500,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok,
      action,
      result,
      cliStatusLine,
      settings: current,
    }),
  };
}

export function executeExportFileAction(data, opts = {}) {
  const result = writeLocalExportFile(data || {}, {
    ...(opts?.exportDir ? { overrideDir: opts.exportDir } : {}),
    ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts?.fallbackDataDir ? { fallbackDataDir: opts.fallbackDataDir } : {}),
  });
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeRevealFileAction(data, opts = {}) {
  const result = revealLocalExportFile(data?.filePath, {
    ...(opts?.platform ? { platform: opts.platform } : {}),
    ...(typeof opts?.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
  });
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

const BRIDGE_ROUTE_LOOKUP = new Map(
  BRIDGE_API_ROUTE_DEFS.map((r) => [`${r.method}:${r.path}`, r.action])
);

export async function dispatchBridgeApiRequest(pathname, method, data, opts = undefined) {
  const action = BRIDGE_ROUTE_LOOKUP.get(`${String(method || '').toUpperCase()}:${pathname}`);
  switch (action) {
    case 'telemetry':
      return executeTelemetryAction(data, opts);
    case 'settings':
      if (isPlainObject(data) && data.__bridgeAction === 'relaunch') {
        return executeBridgeRelaunchAction();
      }
      if (isPlainObject(data) && typeof data.__cliStatusLineAction === 'string') {
        return executeCliStatusLineAction(data.__cliStatusLineAction);
      }
      if (isPlainObject(data) && data.__exportFileAction === 'save') {
        return executeExportFileAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && data.__exportFileAction === 'reveal') {
        return executeRevealFileAction(data.payload || data, opts);
      }
      return executeSettingsAction(data);
    case 'settings_reset':
      return executeResetSettingsAction();
    case 'cache_rebuild':
      return executeRebuildCacheAction(data, opts);
    case 'cloud_sync':
      return executeCloudSyncAction();
    case 'plugin_update':
      return executePluginUpdateAction(opts);
    case 'bridge_relaunch':
      return executeBridgeRelaunchAction();
    case 'export_file':
      return executeExportFileAction(data, opts);
    case 'reveal_file':
      return executeRevealFileAction(data, opts);
    case 'host_perf_state':
    case 'host_perf_snapshot':
    case 'host_perf_fix_preview':
    case 'host_perf_fix_apply':
    case 'host_perf_cache_preview':
    case 'host_perf_locks_purge':
    case 'host_perf_config':
    case 'host_perf_action':
      return executeHostPerfAction(action, data, opts);
    default:
      return {
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Not found' }),
      };
  }
}

/**
 * 启动进程级双栖窗口桥接器（兼容 Sidecar 环境与独立后台守护进程环境）。
 *
 * @param {{ allowDynamicLs?: boolean, onRestart?: () => void }} [options]
 */
export function bootWindowBridgeRuntime({ allowDynamicLs = false, onRestart = null } = {}) {
  if (lsRuntimeEndpoint.addr === 'test.invalid') return null;
  if (!allowDynamicLs && !lsRuntimeEndpoint.addr) return null;

  const bootSettings = loadSettings();
  ensureCliStatusLineConfigured({ enabled: bootSettings.enableCliStatusLine !== false });

  const triggerRestart =
    typeof onRestart === 'function' ? onRestart : () => scheduleSidecarRestart(150);
  if (typeof onRestart === 'function') {
    setSidecarRestartHandler(onRestart);
  }

  if (lsRuntimeEndpoint.baseUrl) {
    syncCloudCatalog({ force: false }).catch(() => {});
  } else {
    ensureLsEndpointDiscovered({ force: false })
      .then((ok) => {
        if (ok) {
          syncCloudCatalog({ force: false }).catch(() => {});
        }
      })
      .catch(() => {});
  }

  return startDefaultWindowBridge({
    handleApiRequest: (pathname, method, data, ctx) =>
      dispatchBridgeApiRequest(pathname, method, data, {
        onRestart,
        ...(ctx?.endpointId !== undefined ? { endpointId: ctx.endpointId } : {}),
      }),
    readAssetFn: readLocalAsync,
    bootBundleVersion,
    onVersionDrift: () => {
      if (!pluginUpdateState.isUpdating) triggerRestart();
    },
  });
}

