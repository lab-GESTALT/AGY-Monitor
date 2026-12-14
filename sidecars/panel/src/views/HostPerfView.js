/**
 * @fileoverview View 3: Native Host Performance & Guard View (`HostPerfView.js`).
 *
 * Integrates `antigravity-perf-guard` host telemetry, render/VRAM breakdown,
 * overhead attribution, direct inline remediation, proactive prevention presets,
 * and shared guard threshold config using AGY Monitor's native design system.
 *
 * Visibility-gated auto-refresh (default ON, 15s chained timeout):
 * - Loads instantly on entry and auto-samples if stale or empty;
 * - Cancels timer immediately when switching tabs or hiding the window (0% idle overhead).
 */

import { defineComponent } from '../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../core/domPatch.js';
import { callSidecarApi } from '../core/httpClient.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { i18nStore, t } from '../i18n/index.js';
import { getVisibleMonitorView, showUiToast, uiStore } from '../store/uiStore.js';
import { telemetryStore } from '../store/telemetryStore.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';

const AUTO_REFRESH_STORAGE_KEY = 'agy.hostPerfAutoRefresh';
const AUTO_REFRESH_INTERVAL_MS = 15_000;
const AUTO_REFRESH_LOW_RAM_INTERVAL_MS = 45_000;
const AUTO_REFRESH_IDLE_INTERVAL_MS = 45_000;
const AUTO_REFRESH_IDLE_AFTER_MS = 180_000;
const AUTO_LEDGER_CADENCE_MS = 60_000;

const PREVENTION_PRESETS = Object.freeze({
  proactive: Object.freeze({
    testConcurrency: 2,
    playwrightWorkers: 2,
    sessionLowRamGb: 8,
    criticalLowRamGb: 4.5,
    magpieUsageWarnMb: 10,
    transcriptWarn5Mb: 3,
    transcriptWarn10Mb: 6,
    subagentCountAskThreshold: 12,
    transcriptSubagentAskMb: 4,
    sessionStepsWarn: 600,
    sessionStepsCritical: 1200,
    sessionStepsSubagentAsk: 1500,
    conversationDbWarnMb: 40,
    conversationDbCriticalMb: 80,
    checkCrossHostLocks: true,
  }),
  standard: Object.freeze({
    testConcurrency: 4,
    playwrightWorkers: 2,
    sessionLowRamGb: 4.5,
    criticalLowRamGb: 3.5,
    magpieUsageWarnMb: 20,
    transcriptWarn5Mb: 5,
    transcriptWarn10Mb: 10,
    subagentCountAskThreshold: 20,
    transcriptSubagentAskMb: 8,
    sessionStepsWarn: 800,
    sessionStepsCritical: 1500,
    sessionStepsSubagentAsk: 2000,
    conversationDbWarnMb: 50,
    conversationDbCriticalMb: 100,
    checkCrossHostLocks: true,
  }),
  relaxed: Object.freeze({
    testConcurrency: 6,
    playwrightWorkers: 3,
    sessionLowRamGb: 4,
    criticalLowRamGb: 2.5,
    magpieUsageWarnMb: 30,
    transcriptWarn5Mb: 8,
    transcriptWarn10Mb: 15,
    subagentCountAskThreshold: 30,
    transcriptSubagentAskMb: 10,
    sessionStepsWarn: 1200,
    sessionStepsCritical: 2400,
    sessionStepsSubagentAsk: 3000,
    conversationDbWarnMb: 80,
    conversationDbCriticalMb: 160,
    checkCrossHostLocks: true,
  }),
});

const FINDING_ACTION_TIER = Object.freeze({
  'antigravity-task-log-write-amplification': 0,
  'killed-orphan-subagents-bloat': 0,
  'orca-unreleased-workers': 0,
  'headless-chromium-leak': 0,
  'missing-workspace-watcher-excludes': 0,
  'magpie-background-io-burn': 0,
  'language-server-ssd-write-burn': 1,
  'antigravity-brain-conversation-bloat': 1,
  'external-memory-pressure-spike': 1,
  'low-free-ram': 1,
  'antigravity-gpu-dwm-repaint-storm': 1,
  'antigravity-renderer-ram-bloat': 1,
  'antigravity-gpu-vram-bloat': 1,
  'antigravity-sidecar-io-storm': 1,
  'memory-compression-swap-thrash': 1,
  'host-ssd-write-storm': 2,
  'codex-storage-wal-contention': 2,
  'orca-main-thread-stall': 2,
  'parent-workspace-watcher-churn': 2,
  'antigravity-disk-cache-bloat': 2,
  'multi-virtual-display-compositor-amplification': 2,
  'host-network-inspector-amplification': 2,
  'runaway-background-cpu-burn': 2,
});

const SEVERITY_RANK = Object.freeze({
  critical: 0,
  warning: 1,
  info: 2,
});

const DISABLE_VIRTUAL_DISPLAY_CMD =
  "Get-PnpDevice -Class Display | Where-Object { $_.FriendlyName -match 'Parsec|GameViewer|Oray|Virtual' } | Format-Table Status,FriendlyName,InstanceId";
const PAUSE_GLASSWIRE_CMD =
  'Stop-Service -Name GlassWire -Force; Set-Service -Name GlassWire -StartupType Manual';

function loadAutoRefreshPreference() {
  try {
    const raw = globalThis.localStorage?.getItem?.(AUTO_REFRESH_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
  } catch {
    // ignore restricted storage
  }
  return true;
}

function saveAutoRefreshPreference(enabled) {
  try {
    globalThis.localStorage?.setItem?.(AUTO_REFRESH_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore restricted storage
  }
}

function fmtGiB(mb) {
  if (!Number.isFinite(Number(mb))) return '--';
  return (Number(mb) / 1024).toFixed(1);
}

function fmtMbShort(mb) {
  if (!Number.isFinite(Number(mb))) return '--';
  const val = Number(mb);
  if (Math.abs(val) >= 1024) {
    return `${(val / 1024).toFixed(1)}G`;
  }
  return `${Math.round(val)}M`;
}

function fmtSigned(num, unit = '', decimals = 1) {
  if (!Number.isFinite(Number(num))) return '--';
  const v = Number(num);
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(decimals)}${unit}`;
}

function fmtTimeShort(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function copyTextToClipboard(text, toastMessage = null) {
  const str = String(text || '');
  if (!str) return;
  const msg = toastMessage || t('hostPerf.copiedCmd');
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(str)
      .then(() => showUiToast({ message: msg, tone: 'ok' }))
      .catch(() => {
        showUiToast({ message: msg, detail: str, tone: 'info' });
      });
    return;
  }
  showUiToast({ message: msg, detail: str, tone: 'info' });
}

function clearElement(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function getSubTabOptions() {
  return [
    { value: 'health', label: t('hostPerf.subHealth') },
    { value: 'spend', label: t('hostPerf.subSpend') },
    { value: 'guard', label: t('hostPerf.subGuard') },
  ];
}

function getMaintOptions() {
  return [
    { value: 'workers', label: t('hostPerf.maintWorkers') },
    { value: 'fix', label: t('hostPerf.maintFix') },
    { value: 'cache', label: t('hostPerf.maintCache') },
    { value: 'locks', label: t('hostPerf.maintLocks') },
  ];
}

function getPresetOptions() {
  return [
    { value: 'proactive', label: t('hostPerf.presetProactive') },
    { value: 'standard', label: t('hostPerf.presetStandard') },
    { value: 'relaxed', label: t('hostPerf.presetRelaxed') },
  ];
}

function getSpendSortOptions() {
  return [
    { value: 'cpu', label: t('hostPerf.spendSortCpu') },
    { value: 'ram', label: t('hostPerf.spendSortRam') },
    { value: 'write', label: t('hostPerf.spendSortWrite') },
  ];
}

function detectMatchingPreset(cfg) {
  if (!cfg || typeof cfg !== 'object') return 'standard';
  for (const [key, preset] of Object.entries(PREVENTION_PRESETS)) {
    const matches = Object.entries(preset).every(([field, val]) =>
      typeof val === 'boolean' ? Boolean(cfg[field]) === val : Number(cfg[field]) === Number(val)
    );
    if (matches) return key;
  }
  return '';
}

function resolveLocalizedKey(primaryKey, fallbackKey, vars, rawFallback) {
  const primary = t(primaryKey, vars);
  if (primary !== primaryKey) return primary;
  if (fallbackKey) {
    const secondary = t(fallbackKey, vars);
    if (secondary !== fallbackKey) return secondary;
  }
  return rawFallback;
}

function localizeFinding(f) {
  const id = String(f?.id || '');
  const ev = f?.evidence || {};
  const vars = {
    freeRamMb: ev.freeRamMb ?? '--',
    thresholdMb: ev.thresholdMb ?? '--',
    gpuOneCorePct: ev.gpuOneCorePct ?? 0,
    dwmOneCorePct: ev.dwmOneCorePct ?? 0,
    maxRendererWriteMb: ev.maxRendererWriteMb ?? 0,
    maxRendererWriteMbPerSec: ev.maxRendererWriteMbPerSec ?? 0,
    readMbPerSec: ev.readMbPerSec ?? 0,
    pagefileUsedMb: ev.pagefileUsedMb ?? 0,
    compressionRamMb: ev.compressionRamMb ?? 0,
    cpuSec: ev.cpuSec ?? 0,
    offenderCount: ev.offenderCount ?? 1,
    processName: ev.processName ?? 'process',
    pid: ev.pid ?? 0,
    ramMb: ev.ramMb ?? 0,
    ramPctOfTotal: ev.ramPctOfTotal ?? 0,
    rendererCount: ev.rendererCount ?? 0,
    rendererTotalRamMb: ev.rendererTotalRamMb ?? 0,
    rendererPeakRamMb: ev.rendererPeakRamMb ?? 0,
    totalDedicatedVramMb: ev.totalDedicatedVramMb ?? 0,
    gpuProcessDedicatedVramMb: ev.gpuProcessDedicatedVramMb ?? 0,
    totalSharedGpuMb: ev.totalSharedGpuMb ?? 0,
    diskCacheMb: ev.diskCacheMb ?? 0,
    displayCount: ev.displayCount ?? 0,
    virtualDisplayCount: ev.virtualDisplayCount ?? 0,
    readMb: ev.readMb ?? 0,
    oneCorePct: ev.oneCorePct ?? 0,
    usageJsonlMb: ev.usageJsonlMb ?? 0,
    preset: ev.preset ?? 'unknown',
    threadHistoryMb: ev.threadHistoryMb ?? 0,
    logsDbMb: ev.logsDbMb ?? 0,
    codexWalMb: ev.codexWalMb ?? 0,
    activeWriterLocks: ev.activeWriterLocks ?? 0,
    stallCount: ev.stallCount ?? 0,
    maxStallMs: ev.maxStallMs ?? 0,
    childRepos: Array.isArray(ev.childRepos) ? ev.childRepos.join(', ') : '',
    count: ev.count ?? 0,
    shortId: String(ev.conversationId || '').slice(0, 12) || 'session',
    sizeMb: ev.sizeMb ?? 0,
    files: ev.files ?? 0,
    conversationCount: ev.conversationCount ?? 0,
    killedCount: ev.killedCount ?? 0,
    killedDiskMb: ev.killedDiskMb ?? 0,
    staleIdleCount: ev.staleIdleCount ?? 0,
    staleIdleDiskMb: ev.staleIdleDiskMb ?? 0,
    orphanParentCount: ev.orphanParentCount ?? 0,
    swarmEventFiles: ev.swarmEventFiles ?? 0,
    unreleasedCount: ev.unreleasedCount ?? 0,
    oversizedCount: ev.oversizedCount ?? 0,
    activeOversizedCount: ev.activeOversizedCount ?? 0,
    staleOversizedCount: ev.staleOversizedCount ?? 0,
    reclaimableStaleMb: ev.reclaimableStaleMb ?? 0,
    totalMb: ev.totalMb ?? 0,
    totalFiles: ev.totalFiles ?? 0,
    largestFile: ev.largestFile ?? 'task-*.log',
    largestMb: ev.largestMb ?? 0,
    writeMbPerSec: ev.writeMbPerSec ?? ev.topWriteMbPerSec ?? 0,
    writeMb: ev.writeMb ?? 0,
    writeOpsPerSec: ev.writeOpsPerSec ?? 0,
    physicalWriteMbPerSec: ev.physicalWriteMbPerSec ?? '--',
    physicalWriteIops: ev.physicalWriteIops ?? '--',
    topProcessName: ev.topProcessName ?? ev.processName ?? 'process',
    topPid: ev.topPid ?? ev.pid ?? 0,
    topWriteMbPerSec: ev.topWriteMbPerSec ?? 0,
  };
  const isMagpieGuiCpu = id === 'magpie-background-io-burn' && ev.mode === 'gui-cpu';
  const isLsIpcLikely = id === 'language-server-ssd-write-burn' && ev.ipcLikely === true;
  const baseTitleKey = `hostPerf.f.${id}.title`;
  const baseActionKey = `hostPerf.f.${id}.action`;
  const primaryTitleKey = isMagpieGuiCpu
    ? 'hostPerf.f.magpie-background-io-burn.guiTitle'
    : isLsIpcLikely
      ? 'hostPerf.f.language-server-ssd-write-burn.ipcTitle'
      : baseTitleKey;
  const primaryActionKey = isMagpieGuiCpu
    ? 'hostPerf.f.magpie-background-io-burn.guiAction'
    : isLsIpcLikely
      ? 'hostPerf.f.language-server-ssd-write-burn.ipcAction'
      : baseActionKey;
  const fallbackTitleKey = isMagpieGuiCpu || isLsIpcLikely ? baseTitleKey : '';
  const fallbackActionKey = isMagpieGuiCpu || isLsIpcLikely ? baseActionKey : '';
  return {
    title: resolveLocalizedKey(primaryTitleKey, fallbackTitleKey, vars, f.summary || f.title || id),
    action: resolveLocalizedKey(
      primaryActionKey,
      fallbackActionKey,
      vars,
      f.action || f.recommendation || ''
    ),
  };
}

function sortFindingsByActionability(findings) {
  return [...(Array.isArray(findings) ? findings : [])].sort((a, b) => {
    const tierA = FINDING_ACTION_TIER[a?.id] ?? 2;
    const tierB = FINDING_ACTION_TIER[b?.id] ?? 2;
    if (tierA !== tierB) return tierA - tierB;
    const sevA = SEVERITY_RANK[a?.severity] ?? 2;
    const sevB = SEVERITY_RANK[b?.severity] ?? 2;
    if (sevA !== sevB) return sevA - sevB;
    return String(a?.id || '').localeCompare(String(b?.id || ''));
  });
}

export const HostPerfView = defineComponent({
  name: 'HostPerfView',
  setup({ onCleanup }) {
    let viewScrollbar = null;
    let activeSubTab = 'health';
    let activeMaintTab = 'workers';
    let activePreset = 'standard';
    let spendSortMode = 'cpu';
    let autoRefreshEnabled = loadAutoRefreshPreference();
    let recordEnabled = true;
    let workspaceRepo = '';
    let hasLoadedOnce = false;
    let isDestroyed = false;
    let isSampling = false;
    let pendingForcedResample = false;
    let isSavingConfig = false;
    let isConfigDirty = false;
    let isRunningAction = false;
    let activeAction = null;
    let purgeJob = null;
    let latestState = null;
    let activeConfig = null;
    let lastFixPreview = null;
    let lastCachePreview = null;
    let lastAutoRecordMs = 0;
    let lastInteractionAtMs = Date.now();
    let lastKnownStatus = null;
    let autoRefreshTimer = null;
    let killBrowsersArmed = false;
    let killBrowsersTimer = null;
    let activeKillBrowsersBtn = null;
    let activeKillBrowsersCount = 0;
    let purgeKilledArmed = false;
    let purgeKilledTimer = null;
    let activePurgeKilledBtn = null;
    let activePurgeKilledCount = 0;
    let archiveStaleArmed = false;
    let archiveStaleTimer = null;
    let activeArchiveStaleBtn = null;
    let activeArchiveStaleCount = 0;
    let resetConfigArmed = false;
    let resetConfigTimer = null;
    let unsubWorkspaceChange = null;
    const inlineArmTimers = new Set();
    const infoBadges = [];
    let openInfoBadge = null;
    let lastDefensesSig = null;
    let lastFindingsSig = null;
    let lastWorkersSig = null;
    let lastLocksSig = null;
    let lastSpendSig = null;
    let lastFixPreviewSig = null;
    let lastFixPreviewRef = undefined;
    let lastCachePreviewSig = null;
    let lastCachePreviewRef = undefined;

    function clearInlineArmTimers() {
      for (const id of inlineArmTimers) {
        clearTimeout(id);
      }
      inlineArmTimers.clear();
    }

    function getActiveConversationInfo() {
      const tState = telemetryStore.getState();
      const telemetry = tState?.telemetry || null;
      const activeId =
        tState?.selectedConversationId ||
        tState?.hostRouteConversationId ||
        telemetry?.activeConversation?.cascadeId ||
        '';
      const convList = Array.isArray(telemetry?.conversations) ? telemetry.conversations : [];
      const curConv =
        convList.find((c) => c?.id === activeId || c?.cascadeId === activeId) ||
        telemetry?.activeConversation ||
        null;
      return { activeId, curConv };
    }

    function closeAllInfoBadges() {
      if (!openInfoBadge) return;
      openInfoBadge.close();
      openInfoBadge = null;
    }

    function createInfoBadge(topicKey) {
      const titleId = `hp-info-title-${topicKey}-${infoBadges.length}`;
      const titleEl = h('div', { id: titleId, className: 'host-perf-info-title', text: t(`hostPerf.info.${topicKey}.title`) });
      const howLabelEl = h('span', { className: 'host-perf-info-k', text: t('hostPerf.infoHowLabel') });
      const howValEl = h('p', { className: 'host-perf-info-v', text: t(`hostPerf.info.${topicKey}.how`) });
      const whyLabelEl = h('span', { className: 'host-perf-info-k', text: t('hostPerf.infoWhyLabel') });
      const whyValEl = h('p', { className: 'host-perf-info-v', text: t(`hostPerf.info.${topicKey}.why`) });
      const safetyLabelEl = h('span', { className: 'host-perf-info-k', text: t('hostPerf.infoSafetyLabel') });
      const safetyValEl = h('p', { className: 'host-perf-info-v', text: t(`hostPerf.info.${topicKey}.safety`) });

      const popoverEl = h(
        'div',
        {
          className: 'host-perf-info-popover',
          role: 'dialog',
          'aria-labelledby': titleId,
          hidden: true,
          onClick: (e) => e.stopPropagation(),
        },
        [
          titleEl,
          h('div', { className: 'host-perf-info-sec' }, [howLabelEl, howValEl]),
          h('div', { className: 'host-perf-info-sec' }, [whyLabelEl, whyValEl]),
          h('div', { className: 'host-perf-info-sec is-safety' }, [safetyLabelEl, safetyValEl]),
        ]
      );

      let isOpen = false;
      const btnEl = h(
        'button',
        {
          type: 'button',
          className: 'host-perf-info-btn',
          'aria-label': t('hostPerf.infoAria'),
          title: t(`hostPerf.info.${topicKey}.title`),
          'aria-expanded': 'false',
          'aria-haspopup': 'dialog',
          onClick: (e) => {
            e.stopPropagation();
            if (isOpen) {
              close();
              if (openInfoBadge === badge) openInfoBadge = null;
              return;
            }
            closeAllInfoBadges();
            open();
            openInfoBadge = badge;
          },
        },
        [createSvgIcon('info', { size: 12 })]
      );

      const wrapEl = h('span', { className: 'host-perf-info-wrap' }, [btnEl, popoverEl]);

      function open() {
        isOpen = true;
        patchAttr(btnEl, 'aria-expanded', 'true');
        patchClasses(wrapEl, { 'is-open': true });
        patchClasses(popoverEl, { 'align-right': false, 'is-above': false });
        patchStyleVar(popoverEl, '--hp-pop-x', '0px');
        patchAttr(popoverEl, 'hidden', false);
        try {
          if (typeof window !== 'undefined' && typeof btnEl.getBoundingClientRect === 'function') {
            const btnRect = btnEl.getBoundingClientRect();
            const scrollHost = viewScrollbar?.el;
            const shellHost = typeof btnEl.closest === 'function' ? btnEl.closest('.app-shell') : null;
            const boundsEl =
              scrollHost && typeof scrollHost.getBoundingClientRect === 'function'
                ? scrollHost
                : shellHost;
            const hostRect =
              boundsEl && typeof boundsEl.getBoundingClientRect === 'function'
                ? boundsEl.getBoundingClientRect()
                : {
                    left: 0,
                    top: 0,
                    right: window.innerWidth || 460,
                    bottom: window.innerHeight || 860,
                    width: window.innerWidth || 460,
                    height: window.innerHeight || 860,
                  };
            const containerW = hostRect.width > 0 ? hostRect.width : window.innerWidth || 460;
            const pad = 12;
            const popW = Math.max(200, Math.min(308, Math.floor(containerW - pad * 2)));
            patchStyleVar(popoverEl, '--hp-pop-w', `${popW}px`);
            const minLeft = hostRect.left + pad;
            const maxLeft = Math.max(minLeft, hostRect.right - pad - popW);
            const desiredLeft = Math.max(minLeft, Math.min(btnRect.left - 8, maxLeft));
            const offsetX = Math.round(desiredLeft - btnRect.left);
            patchStyleVar(popoverEl, '--hp-pop-x', `${offsetX}px`);

            const measuredH = Number(popoverEl.offsetHeight || 0);
            const popH = Math.min(measuredH > 0 ? measuredH : 220, 320);
            const spaceBelow = hostRect.bottom - btnRect.bottom - 8;
            const spaceAbove = btnRect.top - hostRect.top - 8;
            const isAbove = spaceBelow < popH && spaceAbove > spaceBelow;
            patchClasses(popoverEl, { 'is-above': isAbove });
          }
        } catch {
          // ignore headless mock DOM
        }
      }

      function close() {
        isOpen = false;
        patchAttr(btnEl, 'aria-expanded', 'false');
        patchClasses(wrapEl, { 'is-open': false });
        patchAttr(popoverEl, 'hidden', true);
      }

      function refreshLabels() {
        patchAttr(btnEl, 'aria-label', t('hostPerf.infoAria'));
        patchAttr(btnEl, 'title', t(`hostPerf.info.${topicKey}.title`));
        patchText(titleEl, t(`hostPerf.info.${topicKey}.title`));
        patchText(howLabelEl, t('hostPerf.infoHowLabel'));
        patchText(howValEl, t(`hostPerf.info.${topicKey}.how`));
        patchText(whyLabelEl, t('hostPerf.infoWhyLabel'));
        patchText(whyValEl, t(`hostPerf.info.${topicKey}.why`));
        patchText(safetyLabelEl, t('hostPerf.infoSafetyLabel'));
        patchText(safetyValEl, t(`hostPerf.info.${topicKey}.safety`));
      }

      const badge = { el: wrapEl, btnEl, popoverEl, open, close, refreshLabels };
      infoBadges.push(badge);
      return badge;
    }

    function disarmPurgeKilled() {
      purgeKilledArmed = false;
      if (purgeKilledTimer) {
        clearTimeout(purgeKilledTimer);
        purgeKilledTimer = null;
      }
      if (activePurgeKilledBtn) {
        patchText(activePurgeKilledBtn, t('hostPerf.btnPurgeKilledSubs', { count: activePurgeKilledCount }));
        patchClasses(activePurgeKilledBtn, { 'is-armed': false });
      }
    }

    function disarmArchiveStale() {
      archiveStaleArmed = false;
      if (archiveStaleTimer) {
        clearTimeout(archiveStaleTimer);
        archiveStaleTimer = null;
      }
      if (activeArchiveStaleBtn) {
        patchText(activeArchiveStaleBtn, t('hostPerf.btnArchiveStaleSubs', { count: activeArchiveStaleCount }));
        patchClasses(activeArchiveStaleBtn, { 'is-armed': false });
      }
    }

    const refreshScroll = () => {
      if (viewScrollbar) {
        viewScrollbar.refresh();
      }
    };

    function isTabActivelyVisible() {
      if (isDestroyed) return false;
      const visibleView = getVisibleMonitorView(uiStore.getState());
      const docHidden = typeof document !== 'undefined' && document.hidden === true;
      return visibleView === 'host_perf' && !docHidden;
    }

    function clearAutoRefreshTimer() {
      if (autoRefreshTimer) {
        clearTimeout(autoRefreshTimer);
        autoRefreshTimer = null;
      }
    }

    function isLowRamBackoffActive(state = latestState) {
      const freeRamMb = Number(state?.snapshot?.memory?.freeRamMb);
      if (!Number.isFinite(freeRamMb)) return false;
      const critGb = Number(activeConfig?.criticalLowRamGb ?? 3.5);
      return freeRamMb < (Number.isFinite(critGb) && critGb > 0 ? critGb : 3.5) * 1024;
    }

    function isIdleBackoffActive(nowMs = Date.now()) {
      return nowMs - lastInteractionAtMs >= AUTO_REFRESH_IDLE_AFTER_MS;
    }

    function markUserInteraction() {
      const wasIdle = isIdleBackoffActive();
      lastInteractionAtMs = Date.now();
      if (wasIdle && !isDestroyed) {
        syncAutoPillUi();
        if (autoRefreshEnabled && isTabActivelyVisible() && !isSampling) {
          scheduleNextAutoRefresh();
        }
      }
    }

    function scheduleNextAutoRefresh() {
      clearAutoRefreshTimer();
      if (isDestroyed || !autoRefreshEnabled || !isTabActivelyVisible()) return;
      const intervalMs = isLowRamBackoffActive()
        ? AUTO_REFRESH_LOW_RAM_INTERVAL_MS
        : isIdleBackoffActive()
          ? AUTO_REFRESH_IDLE_INTERVAL_MS
          : AUTO_REFRESH_INTERVAL_MS;
      autoRefreshTimer = setTimeout(() => {
        autoRefreshTimer = null;
        if (isDestroyed || !autoRefreshEnabled || !isTabActivelyVisible()) return;
        void runLiveSample({ silent: true, isAuto: true });
      }, intervalMs);
    }

    function disarmKillBrowsers() {
      killBrowsersArmed = false;
      if (killBrowsersTimer) {
        clearTimeout(killBrowsersTimer);
        killBrowsersTimer = null;
      }
      if (activeKillBrowsersBtn) {
        patchText(activeKillBrowsersBtn, t('hostPerf.btnKillBrowsers', { count: activeKillBrowsersCount }));
        patchClasses(activeKillBrowsersBtn, { 'is-armed': false });
      }
    }

    function disarmResetConfig() {
      resetConfigArmed = false;
      if (resetConfigTimer) {
        clearTimeout(resetConfigTimer);
        resetConfigTimer = null;
      }
      patchText(resetConfigBtn, t('hostPerf.btnResetConfig'));
      patchClasses(resetConfigBtn, { 'is-armed': false });
    }

    // -----------------------------------------------------------------------
    // Card 1: Host Overview (4-cell flat telemetry matrix + auto-refresh pill)
    // -----------------------------------------------------------------------
    const overviewTitleText = h('span', { text: t('hostPerf.overviewTitle') });
    const statusTagEl = h('span', { className: 'status-tag', text: t('hostPerf.statusIdle') });
    const metaTimeEl = h('span', { className: 'host-perf-meta-time text-mono', text: t('hostPerf.notSampled') });

    const autoRefreshBtn = h(
      'button',
      {
        type: 'button',
        className: autoRefreshEnabled ? 'host-perf-auto-pill is-active' : 'host-perf-auto-pill',
        'aria-pressed': autoRefreshEnabled ? 'true' : 'false',
        'aria-label': t('hostPerf.autoRefreshAria'),
        title: t('hostPerf.autoRefreshAria'),
        onClick: () => {
          markUserInteraction();
          autoRefreshEnabled = !autoRefreshEnabled;
          saveAutoRefreshPreference(autoRefreshEnabled);
          syncAutoPillUi();
          if (autoRefreshEnabled) {
            scheduleNextAutoRefresh();
          } else {
            clearAutoRefreshTimer();
          }
        },
      },
      [autoRefreshEnabled ? t('hostPerf.autoRefreshOn') : t('hostPerf.autoRefreshOff')]
    );

    function syncAutoPillUi() {
      const lowRamBackoff = autoRefreshEnabled && isLowRamBackoffActive();
      const idleBackoff = autoRefreshEnabled && !lowRamBackoff && isIdleBackoffActive();
      patchText(
        autoRefreshBtn,
        lowRamBackoff
          ? t('hostPerf.autoRefreshLowRam')
          : idleBackoff
            ? t('hostPerf.autoRefreshIdle')
            : autoRefreshEnabled
              ? t('hostPerf.autoRefreshOn')
              : t('hostPerf.autoRefreshOff')
      );
      patchClasses(autoRefreshBtn, {
        'is-active': autoRefreshEnabled,
        'is-low-ram': lowRamBackoff,
        'is-idle': idleBackoff,
      });
      patchAttr(autoRefreshBtn, 'aria-pressed', autoRefreshEnabled ? 'true' : 'false');
    }

    const recordCheckboxEl = h('input', {
      type: 'checkbox',
      checked: true,
      className: 'host-perf-record-chk',
      onChange: () => {
        recordEnabled = Boolean(recordCheckboxEl.checked);
      },
    });
    const recordLabelText = h('span', { text: t('hostPerf.recordLedger') });
    const recordToggleEl = h('label', { className: 'host-perf-record-toggle' }, [
      recordCheckboxEl,
      recordLabelText,
    ]);

    const sampleBtn = h(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        'aria-label': t('hostPerf.ariaSample'),
        title: t('hostPerf.ariaSample'),
        onClick: () => {
          markUserInteraction();
          void runLiveSample({ silent: false, isAuto: false });
        },
      },
      [createSvgIcon('refresh', { size: 13 })]
    );

    function makeKpiCell(labelKey, iconName) {
      const labelEl = h('span', { text: t(labelKey) });
      const numEl = h('span', { className: 'cell-num', text: '--' });
      const unitEl = h('span', { className: 'cell-unit is-spaced', text: '', hidden: true });
      const valueEl = h('strong', { className: 'cell-value' }, [numEl, unitEl]);
      const subEl = h('span', { className: 'host-perf-cell-sub text-mono', text: t('hostPerf.kpiWait') });
      const cellEl = h('div', { className: 'matrix-cell host-perf-kpi-cell' }, [
        h('div', { className: 'cell-label' }, [labelEl, createSvgIcon(iconName, { size: 11 })]),
        valueEl,
        subEl,
      ]);
      return { el: cellEl, labelEl, numEl, unitEl, valueEl, subEl };
    }

    const kpiRam = makeKpiCell('hostPerf.kpiRam', 'layers');
    const kpiRender = makeKpiCell('hostPerf.kpiRender', 'pulse');
    const kpiHook = makeKpiCell('hostPerf.kpiHook', 'bolt');
    const kpiHost = makeKpiCell('hostPerf.kpiHost', 'lock');

    const matrixEl = h(
      'div',
      {
        className: 'telemetry-matrix is-flat-summary host-perf-matrix',
        'data-cols': '4',
      },
      [kpiRam.el, kpiRender.el, kpiHook.el, kpiHost.el]
    );
    patchStyleVar(matrixEl, '--matrix-cols', '4');

    const overviewInfoBadge = createInfoBadge('overview');
    const overviewCard = h('section', { className: 'panel session-summary-panel host-perf-summary-panel' }, [
      h('div', { className: 'panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('shield', { size: 13 }),
          overviewTitleText,
          overviewInfoBadge.el,
          statusTagEl,
        ]),
        h('div', { className: 'panel-meta host-perf-header-actions' }, [
          metaTimeEl,
          autoRefreshBtn,
          recordToggleEl,
          sampleBtn,
        ]),
      ]),
      matrixEl,
    ]);

    // -----------------------------------------------------------------------
    // Card 2: Memory & Render VRAM (native proportional segment bar)
    // -----------------------------------------------------------------------
    const memoryTitleText = h('span', { text: t('hostPerf.memoryTitle') });
    const memoryMetaEl = h('span', { className: 'panel-meta text-mono', text: '--' });

    const segRenderer = h('div', { className: 'progress-seg seg-assistant' });
    const segGpuProc = h('div', { className: 'progress-seg seg-subagent-msg' });
    const segOther = h('div', { className: 'progress-seg seg-checkpoint' });
    const memBarEl = h('div', { className: 'progress-track ctx-segment-meter' }, [
      segRenderer,
      segGpuProc,
      segOther,
    ]);

    function makeLegendRow(swatchClass, labelKey) {
      const nameEl = h('span', { className: 'host-perf-legend-name', text: t(labelKey) });
      const valEl = h('span', { className: 'host-perf-legend-val text-mono', text: '--' });
      const rowEl = h('div', { className: 'host-perf-legend-item' }, [
        h('span', { className: `swatch ${swatchClass}` }),
        nameEl,
        valEl,
      ]);
      return { el: rowEl, nameEl, valEl };
    }

    const legRenderer = makeLegendRow('seg-assistant', 'hostPerf.memRenderer');
    const legGpuProc = makeLegendRow('seg-subagent-msg', 'hostPerf.memGpuProc');
    const legOther = makeLegendRow('seg-checkpoint', 'hostPerf.memOther');
    const legFree = makeLegendRow('host-perf-swatch-free', 'hostPerf.memFree');

    const memLegendGrid = h('div', { className: 'host-perf-legend-grid' }, [
      legRenderer.el,
      legGpuProc.el,
      legOther.el,
      legFree.el,
    ]);

    const gpuVramLineEl = h('span', { className: 'host-perf-foot-chip text-mono', text: '--' });
    const diskCacheLineEl = h('span', { className: 'host-perf-foot-chip text-mono', text: '--' });
    const swapCompLineEl = h('span', { className: 'host-perf-foot-chip text-mono', hidden: true });
    const ssdWriteInfoBadge = createInfoBadge('ssdWriteBurn');
    const ssdWriteLineEl = h('span', { className: 'host-perf-foot-chip text-mono', hidden: true });
    const ssdWriteGroupEl = h('span', { className: 'host-perf-ssd-chip-group', hidden: true }, [
      ssdWriteLineEl,
      ssdWriteInfoBadge.el,
    ]);
    const taskLogsLineEl = h('span', { className: 'host-perf-foot-chip text-mono', hidden: true });
    const memFooterEl = h('div', { className: 'host-perf-mem-footer' }, [
      gpuVramLineEl,
      diskCacheLineEl,
      swapCompLineEl,
      ssdWriteGroupEl,
      taskLogsLineEl,
    ]);
    const topRamLineEl = h('div', { className: 'host-perf-top-ram-line text-mono', hidden: true });

    const memoryInfoBadge = createInfoBadge('memory');
    const memoryCard = h('section', { className: 'panel host-perf-memory-panel' }, [
      h('div', { className: 'panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('layers', { size: 13 }),
          memoryTitleText,
          memoryInfoBadge.el,
        ]),
        memoryMetaEl,
      ]),
      memBarEl,
      memLegendGrid,
      memFooterEl,
      topRamLineEl,
    ]);

    // -----------------------------------------------------------------------
    // Card 3: Segmented Detail Card (实时体检 / 开支归因 / 守卫设置)
    // -----------------------------------------------------------------------
    const subTabControl = SegmentedControl({
      modelValue: activeSubTab,
      options: getSubTabOptions(),
      ariaLabel: t('hostPerf.subAria'),
      onUpdateModelValue: (nextTab) => {
        markUserInteraction();
        activeSubTab = nextTab;
        syncSubTabVisibility();
      },
    });

    // --- Sub-pane 1: Health (Quick Release Strip + Actionable Findings + Inline Maintenance) ---
    const quickReleaseBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary host-perf-btn',
        onClick: () => {
          void runNamedAction('quick_release', {}, t('hostPerf.quickReleaseDone'));
        },
      },
      [t('hostPerf.btnQuickRelease')]
    );
    const quickNewSessionBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary host-perf-btn',
        onClick: () => {
          void runHandoffNewSession();
        },
      },
      [t('hostPerf.btnHandoffSession')]
    );
    const quickCompactBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary host-perf-btn',
        title: t('hostPerf.copiedCompact'),
        onClick: () => copyTextToClipboard('/compact', t('hostPerf.copiedCompact')),
      },
      [t('hostPerf.btnCopyCompact')]
    );
    const guardDefenseChipBtn = h(
      'button',
      {
        type: 'button',
        className: 'host-perf-defense-chip text-mono',
        onClick: () => {
          markUserInteraction();
          openGuardSubTab();
        },
      },
      [t('hostPerf.guardActiveChip', { total: 0, guarded: 0 })]
    );
    const quickActionsInfoBadge = createInfoBadge('quickActions');
    const quickBarEl = h('div', { className: 'host-perf-quick-bar' }, [
      h('div', { className: 'host-perf-quick-top' }, [
        h('div', { className: 'host-perf-action-row' }, [
          quickReleaseBtn,
          quickNewSessionBtn,
          quickCompactBtn,
        ]),
        quickActionsInfoBadge.el,
      ]),
      guardDefenseChipBtn,
    ]);

    const busyDotEl = h('span', { className: 'host-perf-busy-dot', 'aria-hidden': 'true' });
    const busyBannerTextEl = h('span', { className: 'host-perf-busy-text', text: '' });
    const busyBannerEl = h(
      'div',
      {
        className: 'host-perf-busy-banner',
        role: 'status',
        'aria-live': 'polite',
        hidden: true,
      },
      [busyDotEl, busyBannerTextEl]
    );

    const purgeProgressDotEl = h('span', { className: 'host-perf-busy-dot', 'aria-hidden': 'true' });
    const purgeProgressTitleEl = h('span', {
      className: 'host-perf-progress-title',
      text: t('hostPerf.purgeProgressTitle'),
    });
    const purgeStopBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary host-perf-inline-btn',
        onClick: () => {
          if (!purgeJob?.active || purgeJob.cancelRequested) return;
          purgeJob.cancelRequested = true;
          renderActivityFeedbackUi();
        },
      },
      [t('hostPerf.btnStopPurge')]
    );
    const purgeProgressFillEl = h('div', { className: 'host-perf-progress-fill is-indeterminate' });
    const purgeProgressMetaEl = h('div', {
      className: 'host-perf-progress-meta text-mono',
      text: '',
    });
    const purgeProgressCardEl = h(
      'div',
      {
        className: 'host-perf-progress-card',
        role: 'region',
        'aria-live': 'polite',
        hidden: true,
      },
      [
        h('div', { className: 'host-perf-progress-head' }, [
          h('span', { className: 'host-perf-heading-group' }, [purgeProgressDotEl, purgeProgressTitleEl]),
          purgeStopBtn,
        ]),
        h('div', { className: 'host-perf-progress-track' }, [purgeProgressFillEl]),
        purgeProgressMetaEl,
      ]
    );

    const findingsInfoBadge = createInfoBadge('findings');
    const findingsTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.findingsTitle') });
    const findingsCountEl = h('span', { className: 'host-perf-count-pill text-mono', text: '0' });
    const findingsListEl = h('div', { className: 'host-perf-stack' });

    const maintInfoBadge = createInfoBadge('maintenance');
    const workersInfoBadge = createInfoBadge('workers');
    const maintTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.maintTitle') });
    const maintControl = SegmentedControl({
      modelValue: activeMaintTab,
      options: getMaintOptions(),
      ariaLabel: t('hostPerf.maintAria'),
      onUpdateModelValue: (nextMaint) => {
        markUserInteraction();
        activeMaintTab = nextMaint;
        disarmKillBrowsers();
        disarmPurgeKilled();
        disarmArchiveStale();
        syncMaintVisibility();
      },
    });

    const workersHeadingEl = h('span', {
      className: 'host-perf-field-label',
      text: t('hostPerf.info.workers.title'),
    });
    const workersBodyEl = h('div', { className: 'host-perf-maint-body' });
    const maintWorkersPane = h('div', { className: 'host-perf-maint-pane' }, [
      h('div', { className: 'host-perf-workers-head' }, [
        workersHeadingEl,
        workersInfoBadge.el,
      ]),
      workersBodyEl,
    ]);

    const fixPreviewBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary host-perf-btn',
        onClick: () => {
          void runFixPreview();
        },
      },
      [t('hostPerf.btnFixPreview')]
    );
    const fixBodyEl = h('div', { className: 'host-perf-maint-body' });
    const maintFixPane = h('div', { className: 'host-perf-maint-pane', hidden: true }, [
      h('div', { className: 'host-perf-action-row' }, [fixPreviewBtn]),
      fixBodyEl,
    ]);

    const cacheCheckBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary host-perf-btn',
        onClick: () => {
          void runCachePreview();
        },
      },
      [t('hostPerf.btnCacheCheck')]
    );
    const cacheBodyEl = h('div', { className: 'host-perf-maint-body' });
    const maintCachePane = h('div', { className: 'host-perf-maint-pane', hidden: true }, [
      h('div', { className: 'host-perf-action-row' }, [cacheCheckBtn]),
      cacheBodyEl,
    ]);

    const locksPurgeBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary host-perf-btn',
        onClick: () => {
          void runLocksPurge();
        },
      },
      [t('hostPerf.btnLocksPurge')]
    );
    const locksBodyEl = h('div', { className: 'host-perf-maint-body' });
    const maintLocksPane = h('div', { className: 'host-perf-maint-pane', hidden: true }, [
      h('div', { className: 'host-perf-action-row' }, [locksPurgeBtn]),
      locksBodyEl,
    ]);

    const subPaneHealth = h('div', { className: 'host-perf-subpane' }, [
      quickBarEl,
      busyBannerEl,
      purgeProgressCardEl,
      h('div', { className: 'host-perf-sub-header' }, [
        h('span', { className: 'host-perf-heading-group' }, [findingsTitleEl, findingsInfoBadge.el]),
        findingsCountEl,
      ]),
      findingsListEl,
      h('div', { className: 'host-perf-divider' }),
      h('div', { className: 'host-perf-sub-header host-perf-maint-header' }, [
        h('span', { className: 'host-perf-heading-group' }, [maintTitleEl, maintInfoBadge.el]),
        maintControl.el,
      ]),
      maintWorkersPane,
      maintFixPane,
      maintCachePane,
      maintLocksPane,
    ]);

    // --- Sub-pane 2: Spend Attribution (Hooks + Curves + Process Deltas) ---
    const spendInfoBadge = createInfoBadge('spend');
    const spendHooksTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.spendHooksTitle') });
    const refreshLedgerBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary host-perf-btn',
        onClick: () => {
          void refreshStateOnly(true);
        },
      },
      [t('hostPerf.spendRefresh')]
    );
    const hooksSummaryEl = h('div', { className: 'host-perf-summary-strip text-mono', text: t('hostPerf.spendNoHooks') });
    const curvesTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.spendCurvesTitle') });
    const curvesListEl = h('div', { className: 'host-perf-stack' });
    const spendTableTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.spendTableTitle') });
    const spendSpanEl = h('span', { className: 'panel-meta text-mono', text: '--' });
    const spendSortControl = SegmentedControl({
      modelValue: spendSortMode,
      options: getSpendSortOptions(),
      ariaLabel: t('hostPerf.spendSortAria'),
      onUpdateModelValue: (nextMode) => {
        markUserInteraction();
        spendSortMode = nextMode;
        patchText(thIo, nextMode === 'write' ? t('hostPerf.spendColWrite') : t('hostPerf.spendColIo'));
        renderSpendTab(latestState);
      },
    });

    const thProc = h('th', { scope: 'col', text: t('hostPerf.spendColProc') });
    const thCpu = h('th', { scope: 'col', className: 'num', text: t('hostPerf.spendColCpu') });
    const thRam = h('th', { scope: 'col', className: 'num', text: t('hostPerf.spendColRam') });
    const thIo = h('th', { scope: 'col', className: 'num', text: t('hostPerf.spendColIo') });
    const spendTbody = h('tbody');

    const spendTableWrap = h('div', { className: 'host-perf-table-wrap' }, [
      h('table', { className: 'data-table host-perf-table' }, [
        h('thead', {}, [h('tr', {}, [thProc, thCpu, thRam, thIo])]),
        spendTbody,
      ]),
    ]);

    const subPaneSpend = h('div', { className: 'host-perf-subpane', hidden: true }, [
      h('div', { className: 'host-perf-sub-header' }, [
        h('span', { className: 'host-perf-heading-group' }, [spendHooksTitleEl, spendInfoBadge.el]),
        refreshLedgerBtn,
      ]),
      hooksSummaryEl,
      h('div', { className: 'host-perf-sub-header' }, [curvesTitleEl]),
      curvesListEl,
      h('div', { className: 'host-perf-sub-header' }, [
        spendTableTitleEl,
        h('div', { className: 'host-perf-spend-controls' }, [spendSortControl.el, spendSpanEl]),
      ]),
      spendTableWrap,
    ]);

    // --- Sub-pane 3: Guard Settings & Proactive Prevention Presets ---
    const guardInfoBadge = createInfoBadge('guard');
    const presetTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.presetTitle') });
    const presetControl = SegmentedControl({
      modelValue: activePreset,
      options: getPresetOptions(),
      ariaLabel: t('hostPerf.presetAria'),
      onUpdateModelValue: (nextPreset) => {
        markUserInteraction();
        activePreset = nextPreset;
        void applyPreventionPreset(nextPreset);
      },
    });
    const activeDefensesTitleEl = h('span', {
      className: 'host-perf-field-label',
      text: t('hostPerf.activeDefensesTitle'),
    });
    const activeDefensesListEl = h('div', { className: 'host-perf-defense-grid' });

    const guardTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.guardTitle') });
    const configPathEl = h('span', { className: 'panel-meta text-mono host-perf-path-trunc', text: 'config.json' });

    function makeNumField(name, labelKey, attrs = {}) {
      const labelEl = h('span', { className: 'host-perf-field-label', text: t(labelKey) });
      const inputEl = h('input', {
        name,
        type: 'number',
        className: 'host-perf-input text-mono',
        required: true,
        ...attrs,
      });
      const wrapEl = h('label', { className: 'host-perf-field' }, [labelEl, inputEl]);
      return { el: wrapEl, labelEl, inputEl };
    }

    const cfgFields = {
      testConcurrency: makeNumField('testConcurrency', 'hostPerf.cfgConcurrency', { min: 1, max: 16, step: 1 }),
      playwrightWorkers: makeNumField('playwrightWorkers', 'hostPerf.cfgPlaywrightWorkers', { min: 1, max: 8, step: 1 }),
      sessionLowRamGb: makeNumField('sessionLowRamGb', 'hostPerf.cfgSessionRam', { min: 0.5, max: 512, step: 0.5 }),
      criticalLowRamGb: makeNumField('criticalLowRamGb', 'hostPerf.cfgCriticalRam', { min: 0.5, max: 512, step: 0.5 }),
      sessionStepsWarn: makeNumField('sessionStepsWarn', 'hostPerf.cfgStepsWarn', { min: 50, max: 20000, step: 50 }),
      sessionStepsCritical: makeNumField('sessionStepsCritical', 'hostPerf.cfgStepsCrit', { min: 100, max: 50000, step: 100 }),
      conversationDbWarnMb: makeNumField('conversationDbWarnMb', 'hostPerf.cfgDbWarnMb', { min: 5, max: 4096, step: 5 }),
      magpieUsageWarnMb: makeNumField('magpieUsageWarnMb', 'hostPerf.cfgMagpieMb', { min: 1, max: 10240, step: 1 }),
      transcriptWarn5Mb: makeNumField('transcriptWarn5Mb', 'hostPerf.cfgWarn5Mb', { min: 1, max: 1024, step: 1 }),
      transcriptWarn10Mb: makeNumField('transcriptWarn10Mb', 'hostPerf.cfgWarn10Mb', { min: 2, max: 2048, step: 1 }),
      subagentCountAskThreshold: makeNumField('subagentCountAskThreshold', 'hostPerf.cfgSubagentCount', { min: 1, max: 1000, step: 1 }),
      transcriptSubagentAskMb: makeNumField('transcriptSubagentAskMb', 'hostPerf.cfgSubagentMb', { min: 1, max: 1024, step: 1 }),
    };

    const allowCmdsLabelEl = h('span', { className: 'host-perf-field-label', text: t('hostPerf.cfgAllowCmds') });
    const allowCmdsInputEl = h('textarea', {
      name: 'allowCommands',
      rows: 3,
      className: 'host-perf-textarea text-mono',
      placeholder: t('hostPerf.cfgAllowPlaceholder'),
    });
    const checkLocksInputEl = h('input', {
      name: 'checkCrossHostLocks',
      type: 'checkbox',
      checked: true,
    });
    const checkLocksLabelEl = h('span', { text: t('hostPerf.cfgCheckLocks') });
    const disableMetricsInputEl = h('input', {
      name: 'disableSelfMetrics',
      type: 'checkbox',
    });
    const disableMetricsLabelEl = h('span', { text: t('hostPerf.cfgDisableMetrics') });

    const saveConfigBtn = h(
      'button',
      { type: 'submit', className: 'btn-primary host-perf-btn' },
      [t('hostPerf.btnSaveConfig')]
    );
    const resetConfigBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary host-perf-btn',
        onClick: () => {
          void handleResetConfigClick();
        },
      },
      [t('hostPerf.btnResetConfig')]
    );

    const configFormEl = h(
      'form',
      {
        className: 'host-perf-config-form',
        onInput: () => {
          isConfigDirty = true;
        },
        onChange: () => {
          isConfigDirty = true;
        },
        onSubmit: (e) => {
          e.preventDefault();
          void handleSaveConfigSubmit();
        },
      },
      [
        h('div', { className: 'host-perf-form-grid' }, Object.values(cfgFields).map((f) => f.el)),
        h('label', { className: 'host-perf-field host-perf-field-full' }, [
          allowCmdsLabelEl,
          allowCmdsInputEl,
        ]),
        h('label', { className: 'host-perf-check-row' }, [
          checkLocksInputEl,
          checkLocksLabelEl,
        ]),
        h('label', { className: 'host-perf-check-row' }, [
          disableMetricsInputEl,
          disableMetricsLabelEl,
        ]),
        h('div', { className: 'host-perf-action-row' }, [saveConfigBtn, resetConfigBtn]),
      ]
    );

    const subPaneGuard = h('div', { className: 'host-perf-subpane', hidden: true }, [
      h('div', { className: 'host-perf-sub-header' }, [
        h('span', { className: 'host-perf-heading-group' }, [presetTitleEl, guardInfoBadge.el]),
        presetControl.el,
      ]),
      h('div', { className: 'host-perf-defense-box' }, [
        activeDefensesTitleEl,
        activeDefensesListEl,
      ]),
      h('div', { className: 'host-perf-divider' }),
      h('div', { className: 'host-perf-sub-header' }, [guardTitleEl, configPathEl]),
      configFormEl,
    ]);

    const detailCard = h('section', { className: 'panel host-perf-detail-panel' }, [
      h('div', { className: 'host-perf-subtab-bar' }, [subTabControl.el]),
      subPaneHealth,
      subPaneSpend,
      subPaneGuard,
    ]);

    const contentStackEl = h('div', { className: 'host-perf-stack-root' }, [
      overviewCard,
      memoryCard,
      detailCard,
    ]);

    viewScrollbar = CustomScrollbar({
      contentEl: contentStackEl,
      className: 'view-pane',
    });

    const rootEl = h('div', { className: 'host-perf-view-root', hidden: true }, [viewScrollbar.el]);

    // -----------------------------------------------------------------------
    // Rendering Helpers
    // -----------------------------------------------------------------------
    function openGuardSubTab() {
      activeSubTab = 'guard';
      subTabControl.setProps({ modelValue: 'guard', options: getSubTabOptions() });
      syncSubTabVisibility();
    }

    function syncSubTabVisibility() {
      closeAllInfoBadges();
      patchAttr(subPaneHealth, 'hidden', activeSubTab !== 'health');
      patchAttr(subPaneSpend, 'hidden', activeSubTab !== 'spend');
      patchAttr(subPaneGuard, 'hidden', activeSubTab !== 'guard');
      if (activeSubTab !== 'guard') disarmResetConfig();
      if (activeSubTab !== 'health') {
        disarmKillBrowsers();
        disarmPurgeKilled();
        disarmArchiveStale();
      }
      subTabControl.refs?.refreshGlider?.();
      if (activeSubTab === 'health') {
        maintControl.refs?.refreshGlider?.();
      } else if (activeSubTab === 'guard') {
        presetControl.refs?.refreshGlider?.();
      }
      refreshScroll();
    }

    function syncMaintVisibility() {
      closeAllInfoBadges();
      patchAttr(maintWorkersPane, 'hidden', activeMaintTab !== 'workers');
      patchAttr(maintFixPane, 'hidden', activeMaintTab !== 'fix');
      patchAttr(maintCachePane, 'hidden', activeMaintTab !== 'cache');
      patchAttr(maintLocksPane, 'hidden', activeMaintTab !== 'locks');
      maintControl.refs?.refreshGlider?.();
      refreshScroll();
    }

    function setKpiValue(cell, main, unit = '', tone = '') {
      patchText(cell.numEl, main);
      patchText(cell.unitEl, unit);
      patchAttr(cell.unitEl, 'hidden', !unit);
      patchClasses(cell.valueEl, {
        'tone-good': tone === 'good',
        'tone-warn': tone === 'warn',
        'tone-danger': tone === 'danger',
        'tone-info': tone === 'info',
      });
    }

    function renderActiveDefenses(cfg) {
      const locale = i18nStore.getState().locale || 'zh-CN';
      const c = cfg || PREVENTION_PRESETS.standard;
      const sig = [
        locale,
        c.testConcurrency ?? 4,
        c.playwrightWorkers ?? 2,
        c.sessionStepsWarn ?? 800,
        c.sessionStepsCritical ?? 1500,
        c.conversationDbWarnMb ?? 50,
        c.criticalLowRamGb ?? 3.5,
        c.checkCrossHostLocks !== false ? 1 : 0,
        c.guardSsdWriteAmp !== false ? 1 : 0,
        c.rgMaxColumns ?? 500,
        c.taskLogWarnMb ?? 2,
      ].join('|');
      if (sig === lastDefensesSig) return;
      lastDefensesSig = sig;
      clearElement(activeDefensesListEl);
      const lockState = c.checkCrossHostLocks === false ? t('hostPerf.lockStateOff') : t('hostPerf.lockStateOn');
      const items = [
        t('hostPerf.defTestCap', { n: c.testConcurrency ?? 4, pw: c.playwrightWorkers ?? 2 }),
        t('hostPerf.defBlockGpu'),
        t('hostPerf.defCompactWarn', {
          s1: c.sessionStepsWarn ?? 800,
          s2: c.sessionStepsCritical ?? 1500,
          db1: c.conversationDbWarnMb ?? 50,
        }),
        t('hostPerf.defRamGate', { ram: c.criticalLowRamGb ?? 3.5, lockState }),
      ];
      if (c.guardSsdWriteAmp !== false) {
        items.push(
          t('hostPerf.defSsdGuard', {
            cols: c.rgMaxColumns ?? 500,
            warnMb: c.taskLogWarnMb ?? 2,
          })
        );
      }
      for (const text of items) {
        activeDefensesListEl.appendChild(
          h('div', { className: 'host-perf-defense-item' }, [
            createSvgIcon('check', { size: 11 }),
            h('span', { text }),
          ])
        );
      }
    }

    function renderOverviewAndMemory(state) {
      const snap = state?.snapshot || null;
      const analysis = state?.analysis || null;
      const hooks = state?.hooks || null;
      const locks = state?.locks || { active: [], stale: [] };

      if (isSampling) {
        patchText(statusTagEl, t('hostPerf.statusSampling'));
        patchClasses(statusTagEl, { 'state-running': true, 'state-danger': false, 'state-warn': false, 'state-synced': false });
      } else if (!analysis) {
        patchText(statusTagEl, t('hostPerf.statusIdle'));
        patchClasses(statusTagEl, { 'state-running': false, 'state-danger': false, 'state-warn': false, 'state-synced': false });
      } else if (analysis.status === 'critical') {
        patchText(statusTagEl, t('hostPerf.statusCritical'));
        patchClasses(statusTagEl, { 'state-running': false, 'state-danger': true, 'state-warn': false, 'state-synced': false });
      } else if (analysis.status === 'warning') {
        patchText(statusTagEl, t('hostPerf.statusWarning'));
        patchClasses(statusTagEl, { 'state-running': false, 'state-danger': false, 'state-warn': true, 'state-synced': false });
      } else {
        patchText(statusTagEl, t('hostPerf.statusHealthy'));
        patchClasses(statusTagEl, { 'state-running': false, 'state-danger': false, 'state-warn': false, 'state-synced': false });
      }

      if (snap?.capturedAt) {
        const srcTag =
          state.snapshotSource === 'live' ? t('hostPerf.sourceLive') : t('hostPerf.sourceLedger');
        patchText(metaTimeEl, `${srcTag} · ${fmtTimeShort(snap.capturedAt)}`);
      } else {
        patchText(metaTimeEl, t('hostPerf.notSampled'));
      }

      // Live guard chip
      const totalCalls = Number(hooks?.totalCalls || 0);
      const dec = hooks?.byDecision || {};
      const guardedCount =
        Number(dec.deny || 0) +
        Number(dec.ask || 0) +
        Number(dec.rewrite || 0) +
        Number(dec.warn || 0);
      patchText(
        guardDefenseChipBtn,
        t('hostPerf.guardActiveChip', { total: totalCalls, guarded: guardedCount })
      );

      // KPI 1: Free RAM
      const mem = snap?.memory || null;
      if (mem && Number.isFinite(mem.freeRamMb)) {
        const freeGb = mem.freeRamMb / 1024;
        const critGb = Number(activeConfig?.criticalLowRamGb ?? 3.5);
        const warnGb = Number(activeConfig?.sessionLowRamGb ?? 4.5);
        const tone = freeGb < critGb ? 'danger' : freeGb < warnGb ? 'warn' : 'good';
        setKpiValue(kpiRam, freeGb.toFixed(1), 'GiB', tone);
        patchText(kpiRam.subEl, t('hostPerf.kpiUsedPct', { pct: Number(mem.usedPct || 0).toFixed(1) }));
      } else {
        setKpiValue(kpiRam, '--', '', '');
        patchText(kpiRam.subEl, t('hostPerf.kpiWait'));
      }

      // KPI 2: Antigravity Render & VRAM
      const agy = snap?.antigravityRender || null;
      if (agy) {
        const renderMb = Number(agy.rendererTotalRamMb || 0);
        const vramMb = Number(agy.totalDedicatedVramMb || 0);
        const cacheMb = Number(agy.diskCacheMb || 0);
        const tone = renderMb >= 2048 || vramMb >= 2048 ? 'warn' : '';
        setKpiValue(kpiRender, String(Math.round(renderMb)), 'MB', tone);
        patchText(
          kpiRender.subEl,
          t('hostPerf.kpiRenderSub', { vram: fmtMbShort(vramMb), cache: fmtMbShort(cacheMb) })
        );
      } else {
        setKpiValue(kpiRender, '--', '', '');
        patchText(kpiRender.subEl, t('hostPerf.kpiWait'));
      }

      // KPI 3: Hook p95
      if (hooks && totalCalls > 0) {
        const p95 = Number(hooks.p95Ms || 0);
        const tone = p95 >= 25 ? 'danger' : p95 >= 15 ? 'warn' : 'good';
        setKpiValue(kpiHook, p95.toFixed(2), 'ms', tone);
        patchText(kpiHook.subEl, t('hostPerf.kpiHookCalls', { count: totalCalls }));
      } else {
        setKpiValue(kpiHook, '--', '', '');
        patchText(kpiHook.subEl, t('hostPerf.kpiHookBudget'));
      }

      // KPI 4: Cross-Host & Locks
      const findingCount = analysis?.findings?.length || 0;
      const activeLockCount = locks.active?.length || 0;
      const staleLockCount = locks.stale?.length || 0;
      const hostTone =
        analysis?.status === 'critical'
          ? 'danger'
          : analysis?.status === 'warning' || staleLockCount > 0
            ? 'warn'
            : analysis
              ? 'good'
              : '';
      setKpiValue(kpiHost, analysis ? String(findingCount) : '--', '', hostTone);
      patchText(
        kpiHost.subEl,
        t('hostPerf.kpiHostLocks', { active: activeLockCount, stale: staleLockCount })
      );

      // Card 2: Memory & VRAM Bar
      if (mem && Number(mem.totalRamMb || 0) > 0) {
        const totalMb = Number(mem.totalRamMb);
        const freeMb = Math.max(0, Number(mem.freeRamMb || 0));
        const usedMb = Math.max(0, totalMb - freeMb);
        const rendererMb = Math.max(0, Number(agy?.rendererTotalRamMb || 0));
        const gpuProcMb = Math.max(0, Number(agy?.gpuProcessRamMb || 0));
        const otherUsedMb = Math.max(0, usedMb - rendererMb - gpuProcMb);

        const pctRenderer = Math.min(100, (rendererMb / totalMb) * 100);
        const pctGpu = Math.min(100 - pctRenderer, (gpuProcMb / totalMb) * 100);
        const pctOther = Math.min(100 - pctRenderer - pctGpu, (otherUsedMb / totalMb) * 100);

        patchText(
          memoryMetaEl,
          `${fmtGiB(usedMb)} / ${fmtGiB(totalMb)} GiB · ${Number(mem.usedPct || 0).toFixed(1)}%`
        );
        patchStyleVar(segRenderer, '--seg-w', `${pctRenderer.toFixed(2)}%`);
        patchStyleVar(segGpuProc, '--seg-w', `${pctGpu.toFixed(2)}%`);
        patchStyleVar(segOther, '--seg-w', `${pctOther.toFixed(2)}%`);
        patchClasses(segRenderer, { 'is-active': pctRenderer > 0.1 });
        patchClasses(segGpuProc, { 'is-active': pctGpu > 0.1, 'has-sep': pctRenderer > 0.1 && pctGpu > 0.1 });
        patchClasses(segOther, {
          'is-active': pctOther > 0.1,
          'has-sep': (pctRenderer > 0.1 || pctGpu > 0.1) && pctOther > 0.1,
        });

        patchText(legRenderer.valEl, fmtMbShort(rendererMb));
        patchText(legGpuProc.valEl, fmtMbShort(gpuProcMb));
        patchText(legOther.valEl, `${fmtGiB(otherUsedMb)}G`);
        patchText(legFree.valEl, `${fmtGiB(freeMb)}G`);
      } else {
        patchText(memoryMetaEl, '--');
        patchStyleVar(segRenderer, '--seg-w', '0%');
        patchStyleVar(segGpuProc, '--seg-w', '0%');
        patchStyleVar(segOther, '--seg-w', '0%');
        patchClasses(segRenderer, { 'is-active': false });
        patchClasses(segGpuProc, { 'is-active': false, 'has-sep': false });
        patchClasses(segOther, { 'is-active': false, 'has-sep': false });
        patchText(legRenderer.valEl, '--');
        patchText(legGpuProc.valEl, '--');
        patchText(legOther.valEl, '--');
        patchText(legFree.valEl, '--');
      }

      const gpu = snap?.gpu || null;
      if (gpu && Number.isFinite(gpu.totalVramMb)) {
        patchText(
          gpuVramLineEl,
          t('hostPerf.gpuVramLine', {
            used: fmtMbShort(gpu.usedVramMb),
            total: fmtMbShort(gpu.totalVramMb),
            agy: fmtMbShort(agy?.totalDedicatedVramMb || 0),
          })
        );
      } else {
        patchText(gpuVramLineEl, t('hostPerf.vramUnavailable'));
      }

      if (agy && Number.isFinite(agy.diskCacheMb)) {
        patchText(diskCacheLineEl, t('hostPerf.diskCacheLine', { mb: Math.round(agy.diskCacheMb) }));
      } else {
        patchText(diskCacheLineEl, t('hostPerf.diskCacheLine', { mb: '--' }));
      }

      const pagefiles = Array.isArray(snap?.pagefiles) ? snap.pagefiles : [];
      const pagefileUsedMb = pagefiles.reduce(
        (sum, pf) => sum + Math.max(0, Number(pf?.CurrentUsage) || 0),
        0
      );
      let compressionRamMb = 0;
      for (const p of [
        ...(Array.isArray(snap?.watched) ? snap.watched : []),
        ...(Array.isArray(snap?.topRam) ? snap.topRam : []),
      ]) {
        if (String(p?.name || '').toLowerCase() === 'memory compression') {
          compressionRamMb = Math.max(compressionRamMb, Number(p?.ramMb || 0) || 0);
        }
      }
      if (pagefileUsedMb >= 512 || compressionRamMb >= 256) {
        patchText(
          swapCompLineEl,
          t('hostPerf.swapCompLine', {
            swap: fmtMbShort(pagefileUsedMb),
            comp: fmtMbShort(compressionRamMb),
          })
        );
        patchAttr(swapCompLineEl, 'hidden', false);
      } else {
        patchAttr(swapCompLineEl, 'hidden', true);
      }

      const lsProcs = [
        ...(Array.isArray(snap?.watched) ? snap.watched : []),
        ...(Array.isArray(snap?.topWrite) ? snap.topWrite : []),
      ].filter((p) => {
        const lower = String(p?.name || '').toLowerCase();
        return lower === 'language_server' || lower.startsWith('language_server_');
      });
      const lsSeenPids = new Set();
      let lsWriteRate = 0;
      let lsWriteTotalMb = 0;
      for (const lp of lsProcs) {
        const lpid = Number(lp?.pid || 0);
        if (lpid > 0 && lsSeenPids.has(lpid)) continue;
        if (lpid > 0) lsSeenPids.add(lpid);
        lsWriteRate += Math.max(0, Number(lp?.writeMbPerSec) || 0);
        lsWriteTotalMb += Math.max(0, Number(lp?.writeMb) || 0);
      }
      const diskWriteRate =
        snap?.disk && Number.isFinite(Number(snap.disk.physicalWriteMbPerSec))
          ? Number(snap.disk.physicalWriteMbPerSec)
          : null;
      if (lsSeenPids.size > 0 || diskWriteRate !== null) {
        const lsTotalLabel = fmtMbShort(lsWriteTotalMb);
        const ssdText =
          diskWriteRate !== null
            ? t('hostPerf.ssdWriteLineWithDisk', {
                lsRate: lsWriteRate.toFixed(1),
                lsTotal: lsTotalLabel,
                diskRate: diskWriteRate.toFixed(1),
              })
            : t('hostPerf.ssdWriteLine', {
                lsRate: lsWriteRate.toFixed(1),
                lsTotal: lsTotalLabel,
              });
        const ssdDanger =
          lsWriteRate >= 20 || (diskWriteRate !== null && diskWriteRate >= 80);
        const ssdWarn =
          !ssdDanger && (lsWriteRate >= 5 || (diskWriteRate !== null && diskWriteRate >= 25));
        patchText(ssdWriteLineEl, ssdText);
        patchClasses(ssdWriteLineEl, { 'is-danger': ssdDanger, 'is-warn': ssdWarn });
        patchAttr(ssdWriteLineEl, 'hidden', false);
        patchAttr(ssdWriteGroupEl, 'hidden', false);
      } else {
        patchAttr(ssdWriteLineEl, 'hidden', true);
        patchAttr(ssdWriteGroupEl, 'hidden', true);
      }

      const taskLogs = snap?.filesystem?.brain?.taskLogs || null;
      if (
        taskLogs &&
        (Number(taskLogs.oversizedCount || 0) > 0 || Number(taskLogs.totalMb || 0) >= 50)
      ) {
        const tlDanger = Number(taskLogs.activeOversizedCount || 0) > 0;
        patchText(
          taskLogsLineEl,
          t('hostPerf.taskLogsLine', {
            count: Number(taskLogs.oversizedCount || 0),
            maxMb: Number(taskLogs.largest?.sizeMb || 0).toFixed(1),
            staleMb: Number(taskLogs.reclaimableStaleMb || 0).toFixed(1),
          })
        );
        patchClasses(taskLogsLineEl, { 'is-danger': tlDanger, 'is-warn': !tlDanger });
        patchAttr(taskLogsLineEl, 'hidden', false);
      } else {
        patchAttr(taskLogsLineEl, 'hidden', true);
      }

      const topRamRows = (Array.isArray(snap?.topRam) ? snap.topRam : [])
        .filter((p) => p && p.name && Number(p.ramMb) >= 256)
        .slice(0, 3);
      if (topRamRows.length > 0) {
        const items = topRamRows.map((p) => `${p.name} ${fmtMbShort(p.ramMb)}`).join(' · ');
        patchText(topRamLineEl, t('hostPerf.topRamLine', { items }));
        patchAttr(topRamLineEl, 'hidden', false);
      } else {
        patchAttr(topRamLineEl, 'hidden', true);
      }

      syncAutoPillUi();
    }

    function isAnyMutationBusy() {
      return Boolean(isRunningAction || purgeJob?.active);
    }

    function syncMutationControlsDisabled() {
      const busy = isAnyMutationBusy();
      patchAttr(quickReleaseBtn, 'disabled', busy);
      patchAttr(quickNewSessionBtn, 'disabled', busy);
      patchAttr(fixPreviewBtn, 'disabled', busy);
      patchAttr(cacheCheckBtn, 'disabled', busy);
      patchAttr(locksPurgeBtn, 'disabled', busy);
    }

    function renderActivityFeedbackUi() {
      syncMutationControlsDisabled();
      if (purgeJob?.active) {
        patchAttr(busyBannerEl, 'hidden', true);
        patchAttr(purgeProgressCardEl, 'hidden', false);
        patchText(purgeProgressTitleEl, t('hostPerf.purgeProgressTitle'));
        patchText(
          purgeStopBtn,
          purgeJob.cancelRequested ? t('hostPerf.btnStoppingPurge') : t('hostPerf.btnStopPurge')
        );
        patchAttr(purgeStopBtn, 'disabled', Boolean(purgeJob.cancelRequested));
        const processed = purgeJob.deleted + purgeJob.failed;
        const denom = Math.max(1, purgeJob.initialTotal, processed + purgeJob.remaining);
        const pct = Math.min(100, Math.max(0, Math.round((processed / denom) * 100)));
        patchClasses(purgeProgressFillEl, { 'is-indeterminate': processed === 0 });
        patchStyleVar(purgeProgressFillEl, '--hp-progress-pct', `${pct}%`);
        if (purgeJob.cancelRequested) {
          patchText(purgeProgressMetaEl, t('hostPerf.purgeProgressStopping'));
        } else if (purgeJob.failed > 0) {
          patchText(
            purgeProgressMetaEl,
            t('hostPerf.purgeProgressMetaFailed', {
              deleted: purgeJob.deleted,
              total: denom,
              pct,
              remaining: purgeJob.remaining,
              failed: purgeJob.failed,
              freedMb: purgeJob.freedMb,
            })
          );
        } else {
          patchText(
            purgeProgressMetaEl,
            t('hostPerf.purgeProgressMeta', {
              deleted: purgeJob.deleted,
              total: denom,
              pct,
              remaining: purgeJob.remaining,
              freedMb: purgeJob.freedMb,
            })
          );
        }
        return;
      }

      patchAttr(purgeProgressCardEl, 'hidden', true);
      if (activeAction) {
        const label = activeAction.labelKey ? t(activeAction.labelKey) : activeAction.label || '';
        patchText(busyBannerTextEl, t('hostPerf.busyRunning', { action: label }));
        patchAttr(busyBannerEl, 'hidden', false);
      } else {
        patchAttr(busyBannerEl, 'hidden', true);
      }
    }

    function refreshActionUiState() {
      renderActivityFeedbackUi();
      if (latestState) {
        renderFindings(latestState);
        renderWorkersBody(latestState);
        renderFixPreviewBody();
      }
      refreshScroll();
    }

    function applyActionStatePatch(statePatch) {
      if (!statePatch || typeof statePatch !== 'object') return false;
      latestState = {
        ...(latestState || {}),
        ...statePatch,
      };
      renderAll(latestState);
      return true;
    }

    function buildFindingInlineActions(f) {
      const id = String(f?.id || '');
      const ev = f?.evidence || {};
      const buttons = [];
      const busy = isAnyMutationBusy();

      const mkBtn = (label, primary, onClick, disabled = false) =>
        h(
          'button',
          {
            type: 'button',
            className: primary ? 'btn-primary host-perf-inline-btn' : 'btn-secondary host-perf-inline-btn',
            disabled,
            onClick,
          },
          [label]
        );

      const formatInspectProcCmd = (pid) =>
        `Get-Process -Id ${Number(pid || 0)} | Select-Object Id,Name,CPU,WorkingSet64`;

      if (id === 'killed-orphan-subagents-bloat') {
        const kCount = Number(ev.killedCount || 0);
        const sCount = Number(ev.staleIdleCount || 0);
        if (kCount > 0) {
          if (purgeJob?.active) {
            const purgeTotal = Math.max(1, purgeJob.initialTotal || kCount);
            buttons.push(
              mkBtn(
                t('hostPerf.btnPurgeKilledSubsRunning', {
                  deleted: purgeJob.deleted,
                  total: purgeTotal,
                }),
                true,
                () => {},
                true
              )
            );
          } else {
            let armed = false;
            let armTimer = null;
            const purgeBtn = mkBtn(
              t('hostPerf.btnPurgeKilledSubs', { count: kCount }),
              true,
              () => {
                if (!armed) {
                  armed = true;
                  patchText(purgeBtn, t('hostPerf.btnPurgeKilledSubsConfirm', { count: kCount }));
                  patchClasses(purgeBtn, { 'is-armed': true });
                  armTimer = setTimeout(() => {
                    inlineArmTimers.delete(armTimer);
                    armTimer = null;
                    armed = false;
                    patchText(purgeBtn, t('hostPerf.btnPurgeKilledSubs', { count: kCount }));
                    patchClasses(purgeBtn, { 'is-armed': false });
                  }, 4000);
                  inlineArmTimers.add(armTimer);
                  return;
                }
                if (armTimer) {
                  clearTimeout(armTimer);
                  inlineArmTimers.delete(armTimer);
                  armTimer = null;
                }
                armed = false;
                patchText(purgeBtn, t('hostPerf.btnPurgeKilledSubs', { count: kCount }));
                patchClasses(purgeBtn, { 'is-armed': false });
                void runPurgeKilledSubagents();
              },
              busy
            );
            buttons.push(purgeBtn);
          }
        }
        if (sCount > 0) {
          let staleArmed = false;
          let staleTimer = null;
          const staleBtn = mkBtn(
            t('hostPerf.btnArchiveStaleSubs', { count: sCount }),
            false,
            () => {
              if (!staleArmed) {
                staleArmed = true;
                patchText(staleBtn, t('hostPerf.btnArchiveStaleSubsConfirm'));
                patchClasses(staleBtn, { 'is-armed': true });
                staleTimer = setTimeout(() => {
                  inlineArmTimers.delete(staleTimer);
                  staleTimer = null;
                  staleArmed = false;
                  patchText(staleBtn, t('hostPerf.btnArchiveStaleSubs', { count: sCount }));
                  patchClasses(staleBtn, { 'is-armed': false });
                }, 4000);
                inlineArmTimers.add(staleTimer);
                return;
              }
              if (staleTimer) {
                clearTimeout(staleTimer);
                inlineArmTimers.delete(staleTimer);
                staleTimer = null;
              }
              staleArmed = false;
              patchText(staleBtn, t('hostPerf.btnArchiveStaleSubs', { count: sCount }));
              patchClasses(staleBtn, { 'is-armed': false });
              void runArchiveStaleSubagents();
            },
            busy
          );
          buttons.push(staleBtn);
        }
      } else if (id === 'orca-unreleased-workers') {
        const uCount = Number(ev.unreleasedCount || 0);
        buttons.push(
          mkBtn(
            t('hostPerf.btnReleaseOrcaWorkers', { count: uCount }),
            true,
            () => {
              void runReleaseOrcaWorkers();
            },
            busy
          )
        );
      } else if (id === 'missing-workspace-watcher-excludes') {
        buttons.push(
          mkBtn(
            t('hostPerf.btnFixVscode'),
            true,
            () => {
              void runNamedAction('fix_vscode', {}, t('hostPerf.actVscodeDone'), false);
            },
            busy
          )
        );
      } else if (id === 'magpie-background-io-burn') {
        const isGuiCpu = ev.mode === 'gui-cpu';
        if (isGuiCpu && Number(ev.pid || 0) > 0) {
          buttons.push(
            mkBtn(t('hostPerf.btnCopyInspectProc'), true, () => {
              copyTextToClipboard(formatInspectProcCmd(ev.pid));
            })
          );
        }
        if (!isGuiCpu || Number(ev.usageJsonlMb || 0) >= 20) {
          buttons.push(
            mkBtn(
              t('hostPerf.btnArchiveMagpie'),
              !isGuiCpu,
              () => {
                void runNamedAction('archive_magpie_log', {}, t('hostPerf.actMagpieLogDone'), false);
              },
              busy
            )
          );
        }
        if (ev.preset && ev.preset !== 'essentials') {
          buttons.push(
            mkBtn(
              t('hostPerf.btnSetMagpieEssentials'),
              false,
              () => {
                void runNamedAction('set_magpie_essentials', {}, t('hostPerf.actMagpiePresetDone'), false);
              },
              busy
            )
          );
        }
      } else if (id === 'antigravity-brain-conversation-bloat') {
        buttons.push(
          mkBtn(
            t('hostPerf.btnHandoffSession'),
            true,
            () => {
              void runHandoffNewSession();
            },
            busy
          )
        );
        if (ev.conversationId) {
          let archiveArmed = false;
          let archiveTimer = null;
          const archiveBtn = mkBtn(
            t('hostPerf.btnArchiveConv'),
            false,
            () => {
              if (!archiveArmed) {
                archiveArmed = true;
                patchText(archiveBtn, t('hostPerf.btnArchiveConvConfirm'));
                patchClasses(archiveBtn, { 'is-armed': true });
                archiveTimer = setTimeout(() => {
                  inlineArmTimers.delete(archiveTimer);
                  archiveTimer = null;
                  archiveArmed = false;
                  patchText(archiveBtn, t('hostPerf.btnArchiveConv'));
                  patchClasses(archiveBtn, { 'is-armed': false });
                }, 4000);
                inlineArmTimers.add(archiveTimer);
                return;
              }
              if (archiveTimer) {
                clearTimeout(archiveTimer);
                inlineArmTimers.delete(archiveTimer);
                archiveTimer = null;
              }
              archiveArmed = false;
              patchText(archiveBtn, t('hostPerf.btnArchiveConv'));
              patchClasses(archiveBtn, { 'is-armed': false });
              void runNamedAction(
                'archive_conversation',
                { conversationId: ev.conversationId },
                t('hostPerf.actArchiveConvDone'),
                false
              );
            },
            busy
          );
          buttons.push(archiveBtn);
        }
      } else if (id === 'headless-chromium-leak') {
        const count = Number(ev.count || 0);
        let armed = false;
        let armTimer = null;
        const killBtn = mkBtn(
          t('hostPerf.btnKillBrowsers', { count }),
          true,
          () => {
            if (!armed) {
              armed = true;
              patchText(killBtn, t('hostPerf.btnKillBrowsersConfirm', { count }));
              patchClasses(killBtn, { 'is-armed': true });
              armTimer = setTimeout(() => {
                inlineArmTimers.delete(armTimer);
                armTimer = null;
                armed = false;
                patchText(killBtn, t('hostPerf.btnKillBrowsers', { count }));
                patchClasses(killBtn, { 'is-armed': false });
              }, 4000);
              inlineArmTimers.add(armTimer);
              return;
            }
            if (armTimer) {
              clearTimeout(armTimer);
              inlineArmTimers.delete(armTimer);
              armTimer = null;
            }
            armed = false;
            patchText(killBtn, t('hostPerf.btnKillBrowsers', { count }));
            patchClasses(killBtn, { 'is-armed': false });
            void runNamedAction('kill_orphan_browsers', { confirm: true }, t('hostPerf.fixBrowsersKilled'));
          },
          busy
        );
        buttons.push(killBtn);
      } else if (id === 'external-memory-pressure-spike') {
        buttons.push(
          mkBtn(t('hostPerf.btnTuneGuard'), false, () => {
            markUserInteraction();
            openGuardSubTab();
          })
        );
        buttons.push(
          mkBtn(
            t('hostPerf.btnQuickRelease'),
            false,
            () => {
              void runNamedAction('quick_release', {}, t('hostPerf.quickReleaseDone'), false);
            },
            busy
          )
        );
      } else if (id === 'antigravity-sidecar-io-storm') {
        buttons.push(
          mkBtn(
            t('hostPerf.btnHandoffSession'),
            true,
            () => {
              void runHandoffNewSession();
            },
            busy
          )
        );
        buttons.push(
          mkBtn(t('hostPerf.btnTuneGuard'), false, () => {
            markUserInteraction();
            openGuardSubTab();
          })
        );
      } else if (id === 'memory-compression-swap-thrash') {
        buttons.push(
          mkBtn(
            t('hostPerf.btnQuickRelease'),
            true,
            () => {
              void runNamedAction('quick_release', {}, t('hostPerf.quickReleaseDone'), false);
            },
            busy
          )
        );
        buttons.push(
          mkBtn(
            t('hostPerf.btnHandoffSession'),
            false,
            () => {
              void runHandoffNewSession();
            },
            busy
          )
        );
      } else if (
        id === 'antigravity-gpu-dwm-repaint-storm' ||
        id === 'antigravity-renderer-ram-bloat' ||
        id === 'antigravity-gpu-vram-bloat' ||
        id === 'low-free-ram'
      ) {
        buttons.push(
          mkBtn(
            t('hostPerf.btnHandoffSession'),
            true,
            () => {
              void runHandoffNewSession();
            },
            busy
          )
        );
        buttons.push(
          mkBtn(
            t('hostPerf.btnQuickRelease'),
            false,
            () => {
              void runNamedAction('quick_release', {}, t('hostPerf.quickReleaseDone'), false);
            },
            busy
          )
        );
      } else if (id === 'codex-storage-wal-contention' || id === 'orca-main-thread-stall') {
        buttons.push(
          mkBtn(
            t('hostPerf.btnLocksPurge'),
            false,
            () => {
              void runLocksPurge();
            },
            busy
          )
        );
        buttons.push(
          mkBtn(t('hostPerf.btnTuneGuard'), false, () => {
            markUserInteraction();
            openGuardSubTab();
          })
        );
      } else if (id === 'antigravity-disk-cache-bloat') {
        buttons.push(
          mkBtn(
            t('hostPerf.btnCheckCache'),
            false,
            () => {
              activeMaintTab = 'cache';
              maintControl.setProps({ modelValue: 'cache', options: getMaintOptions() });
              syncMaintVisibility();
              void runCachePreview();
            },
            busy
          )
        );
        buttons.push(
          mkBtn(t('hostPerf.btnCopyCleanCache'), false, () => {
            copyTextToClipboard('agy-perf clean-cache');
          })
        );
      } else if (id === 'multi-virtual-display-compositor-amplification') {
        buttons.push(
          mkBtn(t('hostPerf.btnCopyDisableDisplays'), false, () => {
            copyTextToClipboard(DISABLE_VIRTUAL_DISPLAY_CMD);
          })
        );
      } else if (id === 'host-network-inspector-amplification') {
        buttons.push(
          mkBtn(t('hostPerf.btnCopyPauseGlasswire'), false, () => {
            copyTextToClipboard(PAUSE_GLASSWIRE_CMD);
          })
        );
      } else if (id === 'runaway-background-cpu-burn') {
        buttons.push(
          mkBtn(t('hostPerf.btnCopyInspectProc'), false, () => {
            copyTextToClipboard(formatInspectProcCmd(ev.pid));
          })
        );
      } else if (id === 'antigravity-task-log-write-amplification') {
        buttons.push(
          mkBtn(
            t('hostPerf.btnAuditTaskLogs'),
            true,
            () => {
              void runAuditTaskLogs();
            },
            busy
          )
        );
        const staleCount = Number(ev.staleOversizedCount || 0);
        const staleMb = Number(ev.reclaimableStaleMb || 0).toFixed(1);
        if (staleCount > 0) {
          let cleanArmed = false;
          let cleanTimer = null;
          const cleanBtn = mkBtn(
            t('hostPerf.btnCleanTaskLogs', { count: staleCount }),
            false,
            () => {
              if (!cleanArmed) {
                cleanArmed = true;
                patchText(
                  cleanBtn,
                  t('hostPerf.btnCleanTaskLogsConfirm', { count: staleCount, mb: staleMb })
                );
                patchClasses(cleanBtn, { 'is-armed': true });
                cleanTimer = setTimeout(() => {
                  inlineArmTimers.delete(cleanTimer);
                  cleanTimer = null;
                  cleanArmed = false;
                  patchText(cleanBtn, t('hostPerf.btnCleanTaskLogs', { count: staleCount }));
                  patchClasses(cleanBtn, { 'is-armed': false });
                }, 4000);
                inlineArmTimers.add(cleanTimer);
                return;
              }
              if (cleanTimer) {
                clearTimeout(cleanTimer);
                inlineArmTimers.delete(cleanTimer);
                cleanTimer = null;
              }
              cleanArmed = false;
              patchText(cleanBtn, t('hostPerf.btnCleanTaskLogs', { count: staleCount }));
              patchClasses(cleanBtn, { 'is-armed': false });
              void runCleanStaleTaskLogs();
            },
            busy
          );
          buttons.push(cleanBtn);
        }
      } else if (id === 'language-server-ssd-write-burn') {
        buttons.push(
          mkBtn(t('hostPerf.btnCopyInspectProc'), true, () => {
            copyTextToClipboard(formatInspectProcCmd(ev.pid));
          })
        );
        if (!ev.ipcLikely) {
          buttons.push(
            mkBtn(
              t('hostPerf.btnHandoffSession'),
              false,
              () => {
                void runHandoffNewSession();
              },
              busy
            )
          );
        }
      } else if (id === 'host-ssd-write-storm') {
        buttons.push(
          mkBtn(t('hostPerf.btnCopyInspectProc'), false, () => {
            copyTextToClipboard(formatInspectProcCmd(ev.topPid || ev.pid));
          })
        );
      }

      if (buttons.length === 0) return null;
      return h('div', { className: 'host-perf-finding-actions' }, buttons);
    }

    function renderFindings(state) {
      const locale = i18nStore.getState().locale || 'zh-CN';
      const busy = isAnyMutationBusy();
      const purgeSig = purgeJob?.active ? `1:${purgeJob.deleted}:${purgeJob.initialTotal}` : '0';
      const analysis = state?.analysis || null;
      const findings = sortFindingsByActionability(analysis?.findings || []);
      let sig;
      if (!analysis) {
        sig = `idle|${locale}|${busy ? 1 : 0}|${purgeSig}`;
      } else if (findings.length === 0) {
        sig = `empty|${locale}|${busy ? 1 : 0}|${purgeSig}`;
      } else {
        sig = `${locale}|${busy ? 1 : 0}|${purgeSig}|${findings
          .map((f) => {
            const evSig = f?.evidence ? JSON.stringify(f.evidence) : '';
            return `${f?.id || ''}:${f?.severity || ''}:${f?.summary || ''}:${f?.title || ''}:${f?.action || ''}:${f?.recommendation || ''}:${evSig}`;
          })
          .join('||')}`;
      }
      if (sig === lastFindingsSig) return;
      lastFindingsSig = sig;

      clearInlineArmTimers();
      clearElement(findingsListEl);
      patchText(findingsCountEl, String(findings.length));

      if (!analysis) {
        findingsListEl.appendChild(
          h('div', { className: 'host-perf-empty-box' }, [
            h('p', { className: 'host-perf-empty-text', text: t('hostPerf.findingsEmptyIdle') }),
            h(
              'button',
              {
                type: 'button',
                className: 'btn-primary host-perf-btn',
                onClick: () => {
                  void runLiveSample({ silent: false, isAuto: false });
                },
              },
              [t('hostPerf.btnSampleNow')]
            ),
          ])
        );
        return;
      }

      if (findings.length === 0) {
        findingsListEl.appendChild(
          h('p', { className: 'host-perf-empty-text', text: t('hostPerf.findingsEmptyHealthy') })
        );
        return;
      }

      for (const f of findings) {
        const sevClass =
          f.severity === 'critical'
            ? 'sev-critical'
            : f.severity === 'warning'
              ? 'sev-warning'
              : 'sev-info';
        const sevLabel =
          f.severity === 'critical'
            ? t('hostPerf.sevCritical')
            : f.severity === 'warning'
              ? t('hostPerf.sevWarning')
              : t('hostPerf.sevInfo');
        const localized = localizeFinding(f);

        const children = [
          h('div', { className: 'host-perf-finding-top' }, [
            h('span', { className: `host-perf-sev-pill ${sevClass}`, text: sevLabel }),
            h('span', { className: 'host-perf-finding-title', text: localized.title }),
          ]),
        ];
        if (localized.action) {
          children.push(h('div', { className: 'host-perf-finding-rec', text: localized.action }));
        }
        const actionsRow = buildFindingInlineActions(f);
        if (actionsRow) {
          children.push(actionsRow);
        }
        findingsListEl.appendChild(h('div', { className: 'host-perf-row-card' }, children));
      }
    }

    function renderFixPreviewBody() {
      const locale = i18nStore.getState().locale || 'zh-CN';
      const busy = isAnyMutationBusy();
      const sig = `${locale}|${busy ? 1 : 0}|${killBrowsersArmed ? 1 : 0}|${lastFixPreview ? 1 : 0}`;
      if (sig === lastFixPreviewSig && lastFixPreviewRef === lastFixPreview) {
        return;
      }
      lastFixPreviewSig = sig;
      lastFixPreviewRef = lastFixPreview;
      activeKillBrowsersBtn = null;
      activeKillBrowsersCount = 0;
      clearElement(fixBodyEl);
      if (!lastFixPreview) {
        fixBodyEl.appendChild(h('p', { className: 'host-perf-empty-text', text: t('hostPerf.fixNoPreview') }));
        return;
      }

      const data = lastFixPreview;
      const actions = Array.isArray(data.actions) ? data.actions : [];
      const findStep = (stepName) => actions.find((a) => a && a.step === stepName) || null;
      const vscodeStep = findStep('ensure-vscode-settings');
      const magpieStep = findStep('rotate-magpie-usage');
      const lockStep = findStep('purge-stale-locks');
      const browserStep = findStep('reap-headless-chromium');

      const items = [];
      if (vscodeStep) {
        const stateText = vscodeStep.changed
          ? vscodeStep.dryRun
            ? t('hostPerf.fixStateWillUpdate')
            : t('hostPerf.fixStateUpdated')
          : t('hostPerf.fixStateCurrent');
        items.push(
          t('hostPerf.fixLineVscode', { state: stateText, path: vscodeStep.path || '' })
        );
      }
      if (magpieStep) {
        const extra = magpieStep.backupPath ? ` -> ${magpieStep.backupPath}` : '';
        items.push(
          t('hostPerf.fixLineMagpie', {
            action: magpieStep.action || 'noop',
            mb: magpieStep.sizeMb ?? 0,
            extra,
          })
        );
      }
      if (lockStep) {
        const removedCount = Array.isArray(lockStep.removed) ? lockStep.removed.length : 0;
        items.push(
          t('hostPerf.fixLineLocks', { removed: removedCount, active: lockStep.activeCount ?? 0 })
        );
      }
      const orphanCount = Array.isArray(browserStep?.found) ? browserStep.found.length : 0;
      const killedCount = Array.isArray(browserStep?.terminated) ? browserStep.terminated.length : 0;
      items.push(
        t('hostPerf.fixLineBrowsers', {
          found: orphanCount,
          killed: killedCount > 0 ? t('hostPerf.fixKilledSuffix', { count: killedCount }) : '',
        })
      );

      fixBodyEl.appendChild(
        h(
          'ul',
          { className: 'host-perf-bullet-list text-mono' },
          items.map((line) => h('li', { text: line }))
        )
      );

      const busyState = isAnyMutationBusy();
      const btnRow = h('div', { className: 'host-perf-action-row' }, [
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary host-perf-btn',
            disabled: busyState,
            onClick: () => {
              void runFixApply(false);
            },
          },
          [t('hostPerf.btnFixApply')]
        ),
      ]);

      if (orphanCount > 0) {
        const killBtn = h(
          'button',
          {
            type: 'button',
            className: killBrowsersArmed ? 'btn-secondary host-perf-btn is-armed' : 'btn-secondary host-perf-btn',
            disabled: busyState,
            onClick: () => {
              if (!killBrowsersArmed) {
                killBrowsersArmed = true;
                patchText(killBtn, t('hostPerf.btnKillBrowsersConfirm', { count: orphanCount }));
                patchClasses(killBtn, { 'is-armed': true });
                killBrowsersTimer = setTimeout(() => {
                  disarmKillBrowsers();
                }, 4000);
                return;
              }
              disarmKillBrowsers();
              void runFixApply(true);
            },
          },
          [
            killBrowsersArmed
              ? t('hostPerf.btnKillBrowsersConfirm', { count: orphanCount })
              : t('hostPerf.btnKillBrowsers', { count: orphanCount }),
          ]
        );
        activeKillBrowsersBtn = killBtn;
        activeKillBrowsersCount = orphanCount;
        btnRow.appendChild(killBtn);
      }
      fixBodyEl.appendChild(btnRow);

      const diag = data.diagnostics || null;
      if (diag) {
        fixBodyEl.appendChild(
          h('div', { className: 'host-perf-manual-heading', text: t('hostPerf.fixManualTitle') })
        );
        const gw = diag.glasswire || {};
        const vds = Array.isArray(diag.virtualDisplays) ? diag.virtualDisplays : [];
        const cmds = Array.isArray(diag.reversibleCommands) ? diag.reversibleCommands : [];
        const blockChildren = [
          h('div', {
            className: 'host-perf-finding-detail text-mono',
            text: t('hostPerf.diagSummary', {
              gwStatus: gw.status || 'unknown',
              gwStart: gw.startType || 'n/a',
              vdCount: vds.length,
            }),
          }),
        ];
        if (vds.length > 0) {
          blockChildren.push(
            h('div', {
              className: 'host-perf-finding-rec text-mono',
              text: vds
                .map((vd) => `${vd.name}${vd.refreshRateHz ? ` @${vd.refreshRateHz}Hz` : ''}`)
                .join(' | '),
            })
          );
        }
        for (const cmd of cmds) {
          blockChildren.push(
            h('div', { className: 'host-perf-cmd-row' }, [
              h('code', { className: 'host-perf-cmd-code text-mono', text: cmd }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'icon-btn',
                  title: t('hostPerf.btnCopyCmd'),
                  'aria-label': t('hostPerf.btnCopyCmd'),
                  onClick: () => copyTextToClipboard(cmd),
                },
                [createSvgIcon('copy', { size: 12 })]
              ),
            ])
          );
        }
        fixBodyEl.appendChild(h('div', { className: 'host-perf-row-card' }, blockChildren));
      }
    }

    function renderCachePreviewBody() {
      const locale = i18nStore.getState().locale || 'zh-CN';
      const sig = `${locale}|${lastCachePreview ? 1 : 0}`;
      if (sig === lastCachePreviewSig && lastCachePreviewRef === lastCachePreview) {
        return;
      }
      lastCachePreviewSig = sig;
      lastCachePreviewRef = lastCachePreview;
      clearElement(cacheBodyEl);
      if (!lastCachePreview) {
        cacheBodyEl.appendChild(h('p', { className: 'host-perf-empty-text', text: t('hostPerf.cacheNoPreview') }));
        return;
      }
      const d = lastCachePreview;
      const totalMb = Math.round(Number(d.totalMb || 0));
      const blocked =
        d.status === 'blocked-running' ||
        d.status === 'blocked-locked' ||
        (Array.isArray(d.runningPids) && d.runningPids.length > 0);
      const cliCmd = 'agy-perf clean-cache';

      const cardChildren = [
        h('div', {
          className: 'host-perf-finding-detail',
          text: blocked
            ? t('hostPerf.cacheRunningBlocked')
            : t('hostPerf.cacheOfflineReady', { mb: totalMb }),
        }),
        h('div', { className: 'host-perf-cmd-row' }, [
          h('code', { className: 'host-perf-cmd-code text-mono', text: cliCmd }),
          h(
            'button',
            {
              type: 'button',
              className: 'icon-btn',
              title: t('hostPerf.btnCopyCmd'),
              'aria-label': t('hostPerf.btnCopyCmd'),
              onClick: () => copyTextToClipboard(cliCmd),
            },
            [createSvgIcon('copy', { size: 12 })]
          ),
        ]),
      ];
      if (d.preservedNote) {
        cardChildren.push(h('div', { className: 'host-perf-finding-rec', text: d.preservedNote }));
      }
      cacheBodyEl.appendChild(h('div', { className: 'host-perf-row-card' }, cardChildren));

      const advice = Array.isArray(d.liveMitigationSteps) ? d.liveMitigationSteps : [];
      if (advice.length > 0) {
        cacheBodyEl.appendChild(
          h(
            'ul',
            { className: 'host-perf-bullet-list' },
            advice.map((line) => h('li', { text: line }))
          )
        );
      }
    }

    function renderLocksBody(state) {
      const locale = i18nStore.getState().locale || 'zh-CN';
      const locks = state?.locks || { active: [], stale: [] };
      const active = Array.isArray(locks.active) ? locks.active : [];
      const stale = Array.isArray(locks.stale) ? locks.stale : [];
      const sig = [
        locale,
        active.map((l) => `${l?.class || ''}:${l?.file || ''}:${l?.pid ?? ''}:${l?.host || ''}:${l?.reason || ''}`).join(','),
        stale.map((l) => `${l?.class || ''}:${l?.file || ''}:${l?.pid ?? ''}:${l?.host || ''}:${l?.reason || ''}`).join(','),
      ].join('|');
      if (sig === lastLocksSig) return;
      lastLocksSig = sig;

      clearElement(locksBodyEl);
      locksBodyEl.appendChild(
        h('div', {
          className: 'host-perf-summary-strip text-mono',
          text: t('hostPerf.locksSummary', { active: active.length, stale: stale.length }),
        })
      );

      if (active.length === 0 && stale.length === 0) {
        locksBodyEl.appendChild(h('p', { className: 'host-perf-empty-text', text: t('hostPerf.locksEmpty') }));
        return;
      }

      const rows = [...active.map((l) => ({ ...l, _stale: false })), ...stale.map((l) => ({ ...l, _stale: true }))];
      for (const item of rows) {
        const metaParts = [];
        if (item.host) metaParts.push(`${t('hostPerf.lockHostPrefix')}=${item.host}`);
        if (item.reason) metaParts.push(`${t('hostPerf.lockReasonPrefix')}=${item.reason}`);
        locksBodyEl.appendChild(
          h('div', { className: 'host-perf-row-card' }, [
            h('div', { className: 'host-perf-finding-top' }, [
              h('span', {
                className: `host-perf-sev-pill ${item._stale ? 'sev-warning' : 'sev-info'}`,
                text: item._stale ? t('hostPerf.lockBadgeStale') : t('hostPerf.lockBadgeActive'),
              }),
              h('span', {
                className: 'host-perf-finding-title text-mono',
                text: `${item.class || item.file || 'lock'} (PID ${item.pid ?? '?'})`,
              }),
            ]),
            metaParts.length > 0
              ? h('div', { className: 'host-perf-finding-detail text-mono', text: metaParts.join(' · ') })
              : null,
          ])
        );
      }
    }

    function renderSpendTab(state) {
      const locale = i18nStore.getState().locale || 'zh-CN';
      const hooks = state?.hooks || null;
      const curves = state?.report?.hookOverhead?.sessionCurves?.conversations || [];
      const spanSec = state?.report?.window?.spanSec;
      const topSpenders = state?.report?.topSpenders || {};
      const latestSpenders = state?.report?.latestSpenders || {};
      let procs = [];
      let isLiveWriteFallback = false;
      if (spendSortMode === 'write') {
        if (Array.isArray(topSpenders.byWriteDelta) && topSpenders.byWriteDelta.length > 0) {
          procs = topSpenders.byWriteDelta;
        } else {
          isLiveWriteFallback = true;
          const liveCandidates =
            Array.isArray(latestSpenders.byWriteRate) && latestSpenders.byWriteRate.length > 0
              ? latestSpenders.byWriteRate
              : Array.isArray(state?.snapshot?.topWrite) && state.snapshot.topWrite.length > 0
                ? state.snapshot.topWrite
                : Array.isArray(state?.snapshot?.watched)
                  ? state.snapshot.watched
                  : [];
          procs = liveCandidates
            .filter(
              (p) =>
                p &&
                (Number(p.writeMbPerSec || 0) > 0 || Number(p.writeMb || 0) > 0)
            )
            .slice()
            .sort(
              (a, b) =>
                (Number(b.writeMbPerSec) || 0) - (Number(a.writeMbPerSec) || 0) ||
                (Number(b.writeMb) || 0) - (Number(a.writeMb) || 0)
            );
        }
      } else if (spendSortMode === 'ram') {
        procs =
          Array.isArray(topSpenders.byRamDelta) && topSpenders.byRamDelta.length > 0
            ? topSpenders.byRamDelta
            : Array.isArray(topSpenders.byCpuDelta)
              ? topSpenders.byCpuDelta
              : [];
      } else {
        procs =
          Array.isArray(topSpenders.byCpuDelta) && topSpenders.byCpuDelta.length > 0
            ? topSpenders.byCpuDelta
            : Array.isArray(topSpenders.byRamDelta) && topSpenders.byRamDelta.length > 0
              ? topSpenders.byRamDelta
              : Array.isArray(topSpenders.byIoDelta)
                ? topSpenders.byIoDelta
                : [];
      }

      const hookSig =
        hooks && Number(hooks.totalCalls || 0) > 0
          ? `${hooks.totalCalls}:${Number(hooks.p50Ms || 0).toFixed(2)}:${Number(hooks.p95Ms || 0).toFixed(2)}:${Number(hooks.p99Ms || 0).toFixed(2)}`
          : 'none';
      const curvesSig = curves
        .slice(0, 5)
        .map(
          (c) =>
            `${String(c?.conversationId || '').slice(0, 12)}:${Number(c?.latestTranscriptBytes || 0)}:${Number(c?.transcriptKbPerTurn || 0).toFixed(1)}:${c?.maxSubagentCount ?? 0}`
        )
        .join(',');
      const spanSig =
        Number.isFinite(Number(spanSec)) && Number(spanSec) > 0
          ? String(Math.round(Number(spanSec)))
          : '--';
      const procsSig = procs
        .slice(0, 8)
        .map((p) =>
          isLiveWriteFallback
            ? `${p?.name || 'proc'}:${p?.pid ?? '?'}:${Number(p?.oneCorePct || 0).toFixed(1)}:${Number(p?.ramMb || 0).toFixed(0)}:${Number(p?.writeMbPerSec || 0).toFixed(2)}:${Number(p?.writeMb || 0).toFixed(0)}`
            : `${p?.name || 'proc'}:${p?.pid ?? '?'}:${fmtSigned(p?.deltaCpuSec, 's', 1)}:${fmtSigned(p?.deltaRamMb, 'M', 0)}:${fmtSigned(spendSortMode === 'write' ? p?.deltaWriteMb : p?.deltaIoMb, 'M', 1)}`
        )
        .join(',');
      const sig = `${locale}|${spendSortMode}|${isLiveWriteFallback ? 1 : 0}|${hookSig}|${curvesSig}|${spanSig}|${procsSig}`;
      if (sig === lastSpendSig) return;
      lastSpendSig = sig;
      patchText(thIo, spendSortMode === 'write' ? t('hostPerf.spendColWrite') : t('hostPerf.spendColIo'));

      if (hooks && Number(hooks.totalCalls || 0) > 0) {
        const budget =
          Number(hooks.p95Ms || 0) < 25 ? t('hostPerf.spendBudgetPass') : t('hostPerf.spendBudgetOver');
        patchText(
          hooksSummaryEl,
          t('hostPerf.spendHooksSummary', {
            calls: hooks.totalCalls,
            p50: Number(hooks.p50Ms || 0).toFixed(2),
            p95: Number(hooks.p95Ms || 0).toFixed(2),
            p99: Number(hooks.p99Ms || 0).toFixed(2),
            budget,
          })
        );
      } else {
        patchText(hooksSummaryEl, t('hostPerf.spendNoHooks'));
      }

      clearElement(curvesListEl);
      if (curves.length === 0) {
        curvesListEl.appendChild(h('p', { className: 'host-perf-empty-text', text: t('hostPerf.spendNoCurves') }));
      } else {
        for (const c of curves.slice(0, 5)) {
          const cid = String(c.conversationId || '').slice(0, 12);
          const latestMb = Number(c.latestTranscriptBytes || 0) / (1024 * 1024);
          curvesListEl.appendChild(
            h('div', { className: 'host-perf-row-card host-perf-curve-row text-mono' }, [
              h('span', { className: 'host-perf-finding-title', text: cid || 'session' }),
              h('span', {
                className: 'host-perf-finding-detail',
                text: t('hostPerf.spendCurveMeta', {
                  kbPerTurn: Number(c.transcriptKbPerTurn || 0).toFixed(1),
                  mib: latestMb.toFixed(2),
                  subs: c.maxSubagentCount ?? 0,
                }),
              }),
            ])
          );
        }
      }

      if (Number.isFinite(Number(spanSec)) && Number(spanSec) > 0) {
        patchText(
          spendSpanEl,
          isLiveWriteFallback
            ? `${t('hostPerf.spendLiveWriteTag')} · ${Math.round(Number(spanSec))}s`
            : `${Math.round(Number(spanSec))}s`
        );
      } else {
        patchText(spendSpanEl, isLiveWriteFallback && procs.length > 0 ? t('hostPerf.spendLiveWriteTag') : '--');
      }

      clearElement(spendTbody);
      if (procs.length === 0) {
        spendTbody.appendChild(
          h('tr', {}, [h('td', { colSpan: 4, className: 'host-perf-empty-cell', text: t('hostPerf.spendNoDelta') })])
        );
      } else {
        for (const p of procs.slice(0, 8)) {
          const cpuCell = isLiveWriteFallback
            ? `${Number(p.oneCorePct || 0).toFixed(1)}%`
            : fmtSigned(p.deltaCpuSec, 's', 1);
          const ramCell = isLiveWriteFallback
            ? fmtMbShort(Number(p.ramMb || 0))
            : fmtSigned(p.deltaRamMb, 'M', 0);
          const ioCell = isLiveWriteFallback
            ? `${Number(p.writeMbPerSec || 0).toFixed(1)} MB/s (${fmtMbShort(Number(p.writeMb || 0))})`
            : spendSortMode === 'write'
              ? fmtSigned(p.deltaWriteMb, 'M', 1)
              : fmtSigned(p.deltaIoMb, 'M', 1);
          spendTbody.appendChild(
            h('tr', {}, [
              h('td', { className: 'text-mono', text: `${p.name || 'proc'} (${p.pid ?? '?'})` }),
              h('td', { className: 'num text-mono', text: cpuCell }),
              h('td', { className: 'num text-mono', text: ramCell }),
              h('td', { className: 'num text-mono', text: ioCell }),
            ])
          );
        }
      }
    }

    function renderConfigForm(cfgPayload, { force = false } = {}) {
      if (!cfgPayload?.config) return;
      const cfg = cfgPayload.config;
      activeConfig = { ...cfg };
      patchText(configPathEl, cfgPayload.configPath || 'config.json');
      patchAttr(configPathEl, 'title', cfgPayload.configPath || 'config.json');
      activePreset = detectMatchingPreset(cfg);
      presetControl.setProps({ modelValue: activePreset, options: getPresetOptions() });
      renderActiveDefenses(cfg);
      if (isConfigDirty && !force) return;
      for (const [key, field] of Object.entries(cfgFields)) {
        if (cfg[key] !== undefined && cfg[key] !== null) {
          field.inputEl.value = String(cfg[key]);
        }
      }
      allowCmdsInputEl.value = Array.isArray(cfg.allowCommands) ? cfg.allowCommands.join('\n') : '';
      checkLocksInputEl.checked = cfg.checkCrossHostLocks !== false;
      disableMetricsInputEl.checked = Boolean(cfg.disableSelfMetrics);
    }

    function renderWorkersBody(state) {
      const locale = i18nStore.getState().locale || 'zh-CN';
      const workers = state?.workers || state?.snapshot?.filesystem?.workers || null;
      const aw = workers?.antigravity || null;
      const ow = workers?.orca || null;
      const busy = isAnyMutationBusy();
      const purgeSig = purgeJob?.active ? `1:${purgeJob.deleted}:${purgeJob.initialTotal}` : '0';
      const samples = Array.isArray(aw?.samples) ? aw.samples.slice(0, 6) : [];
      const awSig = aw?.sqliteAvailable
        ? `1:${aw.killedCount ?? 0}:${aw.killedDiskMb ?? 0}:${aw.staleIdleCount ?? 0}:${aw.staleIdleDiskMb ?? 0}:${aw.activeSubagents ?? 0}:${aw.swarmEventFiles ?? 0}`
        : '0';
      const owSig = ow?.available
        ? `1:${ow.liveCount ?? 0}:${ow.unreleasedCount ?? 0}:${ow.releasedCount ?? 0}`
        : '0';
      const samplesSig = samples
        .map(
          (s) =>
            `${s?.kind || ''}:${s?.shortId || ''}:${s?.agentName || ''}:${s?.diskMb ?? ''}:${s?.steps ?? ''}:${Math.round(s?.ageHours ?? 0)}`
        )
        .join(',');
      const sig = `${locale}|${busy ? 1 : 0}|${purgeSig}|${purgeKilledArmed ? 1 : 0}|${archiveStaleArmed ? 1 : 0}|${awSig}|${owSig}|${samplesSig}`;
      if (sig === lastWorkersSig) return;
      lastWorkersSig = sig;

      activePurgeKilledBtn = null;
      activePurgeKilledCount = 0;
      activeArchiveStaleBtn = null;
      activeArchiveStaleCount = 0;
      clearElement(workersBodyEl);

      if (!aw?.sqliteAvailable && !ow?.available) {
        workersBodyEl.appendChild(
          h('p', { className: 'host-perf-empty-text', text: t('hostPerf.workersEmpty') })
        );
        return;
      }

      if (aw?.sqliteAvailable) {
        workersBodyEl.appendChild(
          h('div', {
            className: 'host-perf-summary-strip text-mono',
            text: t('hostPerf.workersAgySummary', {
              killed: aw.killedCount ?? 0,
              killedMb: aw.killedDiskMb ?? 0,
              stale: aw.staleIdleCount ?? 0,
              staleMb: aw.staleIdleDiskMb ?? 0,
              active: aw.activeSubagents ?? 0,
              swarm: aw.swarmEventFiles ?? 0,
            }),
          })
        );
      }

      workersBodyEl.appendChild(
        h('div', {
          className: 'host-perf-summary-strip text-mono',
          text: ow?.available
            ? t('hostPerf.workersOrcaSummary', {
                live: ow.liveCount ?? 0,
                unreleased: ow.unreleasedCount ?? 0,
                released: ow.releasedCount ?? 0,
              })
            : t('hostPerf.workersOrcaOffline'),
        })
      );

      const actionBtns = [];
      const kCount = Number(aw?.killedCount || 0);
      const sCount = Number(aw?.staleIdleCount || 0);
      const uCount = Number(ow?.unreleasedCount || 0);

      if (kCount > 0) {
        if (purgeJob?.active) {
          const purgeTotal = Math.max(1, purgeJob.initialTotal || kCount);
          actionBtns.push(
            h(
              'button',
              {
                type: 'button',
                className: 'btn-primary host-perf-btn',
                disabled: true,
              },
              [
                t('hostPerf.btnPurgeKilledSubsRunning', {
                  deleted: purgeJob.deleted,
                  total: purgeTotal,
                }),
              ]
            )
          );
        } else {
          const purgeBtn = h(
            'button',
            {
              type: 'button',
              className: purgeKilledArmed ? 'btn-primary host-perf-btn is-armed' : 'btn-primary host-perf-btn',
              disabled: busy,
              onClick: () => {
                if (!purgeKilledArmed) {
                  purgeKilledArmed = true;
                  patchText(purgeBtn, t('hostPerf.btnPurgeKilledSubsConfirm', { count: kCount }));
                  patchClasses(purgeBtn, { 'is-armed': true });
                  purgeKilledTimer = setTimeout(() => {
                    disarmPurgeKilled();
                  }, 4000);
                  return;
                }
                disarmPurgeKilled();
                void runPurgeKilledSubagents();
              },
            },
            [
              purgeKilledArmed
                ? t('hostPerf.btnPurgeKilledSubsConfirm', { count: kCount })
                : t('hostPerf.btnPurgeKilledSubs', { count: kCount }),
            ]
          );
          activePurgeKilledBtn = purgeBtn;
          activePurgeKilledCount = kCount;
          actionBtns.push(purgeBtn);
        }
      }

      if (sCount > 0) {
        const archiveStaleBtn = h(
          'button',
          {
            type: 'button',
            className: archiveStaleArmed ? 'btn-secondary host-perf-btn is-armed' : 'btn-secondary host-perf-btn',
            disabled: busy,
            onClick: () => {
              if (!archiveStaleArmed) {
                archiveStaleArmed = true;
                patchText(archiveStaleBtn, t('hostPerf.btnArchiveStaleSubsConfirm'));
                patchClasses(archiveStaleBtn, { 'is-armed': true });
                archiveStaleTimer = setTimeout(() => {
                  disarmArchiveStale();
                }, 4000);
                return;
              }
              disarmArchiveStale();
              void runArchiveStaleSubagents();
            },
          },
          [
            archiveStaleArmed
              ? t('hostPerf.btnArchiveStaleSubsConfirm')
              : t('hostPerf.btnArchiveStaleSubs', { count: sCount }),
          ]
        );
        activeArchiveStaleBtn = archiveStaleBtn;
        activeArchiveStaleCount = sCount;
        actionBtns.push(archiveStaleBtn);
      }

      if (uCount > 0) {
        actionBtns.push(
          h(
            'button',
            {
              type: 'button',
              className: 'btn-secondary host-perf-btn',
              disabled: busy,
              onClick: () => {
                void runReleaseOrcaWorkers();
              },
            },
            [t('hostPerf.btnReleaseOrcaWorkers', { count: uCount })]
          )
        );
      }

      if (actionBtns.length > 0) {
        workersBodyEl.appendChild(h('div', { className: 'host-perf-action-row' }, actionBtns));
      }

      if (samples.length === 0 && uCount === 0) {
        workersBodyEl.appendChild(
          h('p', { className: 'host-perf-empty-text', text: t('hostPerf.workersEmpty') })
        );
        return;
      }

      for (const s of samples) {
        const badgeText =
          s.kind === 'killed'
            ? t('hostPerf.workerBadgeKilled')
            : s.kind === 'orphan-parent'
              ? t('hostPerf.workerBadgeOrphan')
              : t('hostPerf.workerBadgeIdle');
        const badgeCls = s.kind === 'killed' ? 'sev-critical' : 'sev-warning';
        workersBodyEl.appendChild(
          h('div', { className: 'host-perf-row-card host-perf-curve-row text-mono' }, [
            h('span', { className: 'host-perf-finding-top' }, [
              h('span', { className: `host-perf-sev-pill ${badgeCls}`, text: badgeText }),
              h('span', { className: 'host-perf-finding-title', text: `${s.shortId} · ${s.agentName}` }),
            ]),
            h('span', {
              className: 'host-perf-finding-detail',
              text: t('hostPerf.workerSampleMeta', {
                mb: s.diskMb,
                steps: s.steps,
                hours: Math.round(s.ageHours),
              }),
            }),
          ])
        );
      }
    }

    function syncAlertDotFromState(state) {
      const summary = state?.alertSummary || null;
      if (!summary) return;
      const tone = summary.tone === 'critical' || summary.tone === 'warning' ? summary.tone : 'none';
      const count = Number(summary.count || 0);
      const reason = String(summary.reason || '');
      const stepsWarn = Number(summary.stepsWarn || state?.config?.config?.sessionStepsWarn || 800);
      const stepsCritical = Number(summary.stepsCritical || state?.config?.config?.sessionStepsCritical || 1500);
      const prev = uiStore.getState().hostStateAlert || {};
      if (
        prev.tone !== tone ||
        prev.count !== count ||
        prev.reason !== reason ||
        prev.stepsWarn !== stepsWarn ||
        prev.stepsCritical !== stepsCritical
      ) {
        uiStore.setState({
          hostStateAlert: { tone, count, reason, stepsWarn, stepsCritical },
        });
      }
    }

    function renderAll(state) {
      latestState = state;
      if (state?.config?.config) {
        activeConfig = { ...state.config.config };
      }
      if (state?.analysis?.status) {
        lastKnownStatus = state.analysis.status;
      }
      syncAlertDotFromState(state);
      renderOverviewAndMemory(state);
      renderFindings(state);
      renderWorkersBody(state);
      renderFixPreviewBody();
      renderCachePreviewBody();
      renderLocksBody(state);
      renderSpendTab(state);
      renderConfigForm(state?.config);
      refreshScroll();
    }

    function refreshAllLabels() {
      patchText(overviewTitleText, t('hostPerf.overviewTitle'));
      patchText(memoryTitleText, t('hostPerf.memoryTitle'));
      syncAutoPillUi();
      patchAttr(autoRefreshBtn, 'aria-label', t('hostPerf.autoRefreshAria'));
      patchAttr(autoRefreshBtn, 'title', t('hostPerf.autoRefreshAria'));
      patchText(recordLabelText, t('hostPerf.recordLedger'));
      patchAttr(sampleBtn, 'aria-label', t('hostPerf.ariaSample'));
      patchAttr(sampleBtn, 'title', t('hostPerf.ariaSample'));
      patchText(kpiRam.labelEl, t('hostPerf.kpiRam'));
      patchText(kpiRender.labelEl, t('hostPerf.kpiRender'));
      patchText(kpiHook.labelEl, t('hostPerf.kpiHook'));
      patchText(kpiHost.labelEl, t('hostPerf.kpiHost'));
      patchText(legRenderer.nameEl, t('hostPerf.memRenderer'));
      patchText(legGpuProc.nameEl, t('hostPerf.memGpuProc'));
      patchText(legOther.nameEl, t('hostPerf.memOther'));
      patchText(legFree.nameEl, t('hostPerf.memFree'));
      patchText(quickReleaseBtn, t('hostPerf.btnQuickRelease'));
      patchText(quickCompactBtn, t('hostPerf.btnCopyCompact'));
      patchAttr(quickCompactBtn, 'title', t('hostPerf.copiedCompact'));
      patchText(quickNewSessionBtn, t('hostPerf.btnHandoffSession'));
      patchText(findingsTitleEl, t('hostPerf.findingsTitle'));
      patchText(maintTitleEl, t('hostPerf.maintTitle'));
      patchText(workersHeadingEl, t('hostPerf.info.workers.title'));
      patchText(fixPreviewBtn, t('hostPerf.btnFixPreview'));
      patchText(cacheCheckBtn, t('hostPerf.btnCacheCheck'));
      patchText(locksPurgeBtn, t('hostPerf.btnLocksPurge'));
      patchText(spendHooksTitleEl, t('hostPerf.spendHooksTitle'));
      patchText(refreshLedgerBtn, t('hostPerf.spendRefresh'));
      patchText(curvesTitleEl, t('hostPerf.spendCurvesTitle'));
      patchText(spendTableTitleEl, t('hostPerf.spendTableTitle'));
      patchText(thProc, t('hostPerf.spendColProc'));
      patchText(thCpu, t('hostPerf.spendColCpu'));
      patchText(thRam, t('hostPerf.spendColRam'));
      patchText(thIo, spendSortMode === 'write' ? t('hostPerf.spendColWrite') : t('hostPerf.spendColIo'));
      spendSortControl.setProps({
        modelValue: spendSortMode,
        options: getSpendSortOptions(),
        ariaLabel: t('hostPerf.spendSortAria'),
      });
      patchText(presetTitleEl, t('hostPerf.presetTitle'));
      patchText(activeDefensesTitleEl, t('hostPerf.activeDefensesTitle'));
      patchText(guardTitleEl, t('hostPerf.guardTitle'));
      patchText(cfgFields.testConcurrency.labelEl, t('hostPerf.cfgConcurrency'));
      patchText(cfgFields.playwrightWorkers.labelEl, t('hostPerf.cfgPlaywrightWorkers'));
      patchText(cfgFields.sessionLowRamGb.labelEl, t('hostPerf.cfgSessionRam'));
      patchText(cfgFields.criticalLowRamGb.labelEl, t('hostPerf.cfgCriticalRam'));
      patchText(cfgFields.sessionStepsWarn.labelEl, t('hostPerf.cfgStepsWarn'));
      patchText(cfgFields.sessionStepsCritical.labelEl, t('hostPerf.cfgStepsCrit'));
      patchText(cfgFields.conversationDbWarnMb.labelEl, t('hostPerf.cfgDbWarnMb'));
      patchText(cfgFields.magpieUsageWarnMb.labelEl, t('hostPerf.cfgMagpieMb'));
      patchText(cfgFields.transcriptWarn5Mb.labelEl, t('hostPerf.cfgWarn5Mb'));
      patchText(cfgFields.transcriptWarn10Mb.labelEl, t('hostPerf.cfgWarn10Mb'));
      patchText(cfgFields.subagentCountAskThreshold.labelEl, t('hostPerf.cfgSubagentCount'));
      patchText(cfgFields.transcriptSubagentAskMb.labelEl, t('hostPerf.cfgSubagentMb'));
      patchText(allowCmdsLabelEl, t('hostPerf.cfgAllowCmds'));
      patchAttr(allowCmdsInputEl, 'placeholder', t('hostPerf.cfgAllowPlaceholder'));
      patchText(checkLocksLabelEl, t('hostPerf.cfgCheckLocks'));
      patchText(disableMetricsLabelEl, t('hostPerf.cfgDisableMetrics'));
      patchText(saveConfigBtn, t('hostPerf.btnSaveConfig'));
      patchText(resetConfigBtn, resetConfigArmed ? t('hostPerf.btnResetConfirm') : t('hostPerf.btnResetConfig'));
      subTabControl.setProps({ modelValue: activeSubTab, options: getSubTabOptions(), ariaLabel: t('hostPerf.subAria') });
      maintControl.setProps({ modelValue: activeMaintTab, options: getMaintOptions(), ariaLabel: t('hostPerf.maintAria') });
      presetControl.setProps({ modelValue: activePreset, options: getPresetOptions(), ariaLabel: t('hostPerf.presetAria') });
      for (const badge of infoBadges) {
        badge.refreshLabels();
      }
      renderActivityFeedbackUi();
      if (latestState) {
        renderAll(latestState);
      } else {
        renderOverviewAndMemory(null);
        renderFindings(null);
        renderActiveDefenses(activeConfig);
        renderWorkersBody(null);
        renderFixPreviewBody();
        renderCachePreviewBody();
        renderLocksBody(null);
        renderSpendTab(null);
      }
    }

    // -----------------------------------------------------------------------
    // API Actions (visible-only auto-refresh + direct inline actions)
    // -----------------------------------------------------------------------
    function buildRepoQuery(extra = {}) {
      const params = new URLSearchParams();
      if (workspaceRepo) params.set('repo', workspaceRepo);
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null && v !== '') {
          params.set(k, String(v));
        }
      }
      const qs = params.toString();
      return qs ? `?${qs}` : '';
    }

    async function refreshStateOnly(showFeedback = false) {
      try {
        const data = await callSidecarApi(`/api/host-perf/state${buildRepoQuery({ window: 20 })}`, {
          method: 'GET',
          abortKey: 'host-perf-state',
          cdpTimeoutMs: 25000,
        });
        if (isDestroyed) return null;
        hasLoadedOnce = true;
        renderAll(data);
        if (showFeedback) {
          showUiToast({ message: t('hostPerf.spendRefresh'), tone: 'ok', durationMs: 2200 });
        }
        return data;
      } catch (err) {
        if (isDestroyed || err?.name === 'AbortError') return null;
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        return null;
      }
    }

    async function runLiveSample({ silent = false, isAuto = false, force = false } = {}) {
      if (isDestroyed) return;
      if (isSampling) {
        if (force) pendingForcedResample = true;
        return;
      }
      isSampling = true;
      clearAutoRefreshTimer();
      patchClasses(sampleBtn, { 'is-spinning': true });
      patchAttr(sampleBtn, 'disabled', true);
      renderOverviewAndMemory(latestState);
      try {
        const nowMs = Date.now();
        const shouldRecord =
          recordEnabled &&
          (!isAuto || lastAutoRecordMs === 0 || nowMs - lastAutoRecordMs >= AUTO_LEDGER_CADENCE_MS);
        const res = await callSidecarApi(
          `/api/host-perf/snapshot${buildRepoQuery({
            sampleSec: 1,
            record: shouldRecord ? 1 : 0,
            force: force ? 1 : 0,
          })}`,
          { method: 'GET', cdpTimeoutMs: 25000 }
        );
        if (isDestroyed) return;
        if (shouldRecord && !res?.cached) {
          lastAutoRecordMs = Date.now();
        }
        const nextStatus = res?.analysis?.status || null;
        const statusChanged = Boolean(lastKnownStatus && nextStatus && nextStatus !== lastKnownStatus);
        if (statusChanged && recordEnabled && !shouldRecord) {
          lastAutoRecordMs = 0;
        }
        await refreshStateOnly(false);
        if (isDestroyed) return;
        if (!silent) {
          showUiToast({
            message: res?.cached ? t('hostPerf.sampleCooldown') : t('hostPerf.sampleDone'),
            tone: res?.cached ? 'info' : 'ok',
            durationMs: 2600,
          });
        }
      } catch (err) {
        if (!isDestroyed && !silent) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        isSampling = false;
        if (!isDestroyed) {
          patchClasses(sampleBtn, { 'is-spinning': false });
          patchAttr(sampleBtn, 'disabled', false);
          renderOverviewAndMemory(latestState);
          if (pendingForcedResample) {
            pendingForcedResample = false;
            void runLiveSample({ silent: true, isAuto: false, force: true });
          } else {
            scheduleNextAutoRefresh();
          }
        }
      }
    }

    const ACTION_BUSY_LABELS = Object.freeze({
      quick_release: 'hostPerf.busyQuickRelease',
      fix_vscode: 'hostPerf.busyFixVscode',
      archive_magpie_log: 'hostPerf.busyRotateMagpie',
      set_magpie_essentials: 'hostPerf.busyMagpiePreset',
      purge_locks: 'hostPerf.busyPurgeLocks',
      kill_orphan_browsers: 'hostPerf.busyKillBrowsers',
      archive_conversation: 'hostPerf.busyArchiveConv',
    });

    async function runHandoffNewSession() {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind: 'create_fresh_conversation', labelKey: 'hostPerf.busyHandoff' };
      clearAutoRefreshTimer();
      refreshActionUiState();
      try {
        const { activeId, curConv } = getActiveConversationInfo();
        const res = await callSidecarApi('/api/host-perf/action', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: {
            kind: 'create_fresh_conversation',
            repo: workspaceRepo || undefined,
            workspace: workspaceRepo || undefined,
            sourceConversationId: activeId || undefined,
            sourceTitle: curConv?.title || undefined,
            sourceSteps: Number(curConv?.stepCount ?? curConv?.step_count ?? 0) || undefined,
          },
        });
        if (isDestroyed) return;
        if (res?.handoffPrompt) {
          copyTextToClipboard(res.handoffPrompt, t('hostPerf.handoffSessionDone'));
        } else {
          showUiToast({ message: t('hostPerf.handoffSessionFallback'), tone: 'ok' });
        }
        if (res?.statePatch) {
          applyActionStatePatch(res.statePatch);
        }
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) {
          refreshActionUiState();
          scheduleNextAutoRefresh();
        }
      }
    }

    async function runNamedAction(kind, extraBody = {}, successMsg = '', resampleAfter = true) {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind, labelKey: ACTION_BUSY_LABELS[kind] || 'hostPerf.busyQuickRelease' };
      clearAutoRefreshTimer();
      refreshActionUiState();
      let scheduleBgResample = false;
      try {
        const res = await callSidecarApi('/api/host-perf/action', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: {
            kind,
            repo: workspaceRepo || undefined,
            ...extraBody,
          },
        });
        if (isDestroyed) return;
        showUiToast({ message: successMsg || t('hostPerf.quickReleaseDone'), tone: 'ok' });
        const patched = applyActionStatePatch(res?.statePatch);
        if (!patched) {
          await refreshStateOnly(false);
        }
        if (resampleAfter && kind === 'kill_orphan_browsers') {
          scheduleBgResample = true;
        }
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) {
          refreshActionUiState();
          if (scheduleBgResample) {
            void runLiveSample({ silent: true, isAuto: true, force: true });
          } else {
            scheduleNextAutoRefresh();
          }
        }
      }
    }

    async function runPurgeKilledSubagents() {
      if (isDestroyed || isAnyMutationBusy()) return;
      const aw = latestState?.workers?.antigravity || latestState?.snapshot?.filesystem?.workers?.antigravity;
      const initialTotal = Math.max(0, Number(aw?.killedCount || 0));
      isRunningAction = true;
      activeAction = null;
      purgeJob = {
        active: true,
        cancelRequested: false,
        initialTotal,
        deleted: 0,
        failed: 0,
        freedMb: 0,
        remaining: initialTotal,
      };
      clearAutoRefreshTimer();
      refreshActionUiState();

      const attemptedIds = new Set();
      let anyPatched = false;
      let consecutiveNoProgress = 0;
      const MAX_BATCHES = 100;

      try {
        const { activeId } = getActiveConversationInfo();
        for (let batchIdx = 0; batchIdx < MAX_BATCHES; batchIdx += 1) {
          if (isDestroyed || !purgeJob || purgeJob.cancelRequested) break;
          const res = await callSidecarApi('/api/host-perf/action', {
            method: 'POST',
            cdpTimeoutMs: 30000,
            body: {
              kind: 'purge_killed_subagents',
              confirm: true,
              limit: 15,
              fastMode: true,
              currentConversationId: activeId || undefined,
              excludeIds: [...attemptedIds],
            },
          });
          if (isDestroyed || !purgeJob) return;

          if (Array.isArray(res?.deletedIds)) {
            for (const id of res.deletedIds) attemptedIds.add(String(id));
          }
          if (Array.isArray(res?.failedIds)) {
            for (const id of res.failedIds) attemptedIds.add(String(id));
          }

          const batchDeleted = Number(res?.deletedCount || 0);
          const batchFailed = Number(res?.failedCount || 0);
          const batchFreedMb = Number(res?.freedMb || 0);
          const reportedTotal = Number(res?.totalBeforeBatch || 0);
          if (purgeJob.initialTotal === 0 && reportedTotal > 0) {
            purgeJob.initialTotal = reportedTotal;
          }

          purgeJob.deleted += batchDeleted;
          purgeJob.failed += batchFailed;
          purgeJob.freedMb = Number((purgeJob.freedMb + batchFreedMb).toFixed(1));
          if (Number.isFinite(Number(res?.remainingKilledCount))) {
            purgeJob.remaining = Math.max(0, Number(res.remainingKilledCount));
          } else {
            purgeJob.remaining = Math.max(0, purgeJob.initialTotal - purgeJob.deleted);
          }

          if (res?.statePatch) {
            anyPatched = true;
            applyActionStatePatch(res.statePatch);
          }
          renderActivityFeedbackUi();

          const remainingEligible = Number.isFinite(Number(res?.remainingEligibleCount))
            ? Number(res.remainingEligibleCount)
            : purgeJob.remaining;
          if (remainingEligible <= 0 || purgeJob.remaining <= 0) {
            break;
          }
          if (batchDeleted === 0) {
            consecutiveNoProgress += 1;
            if (batchFailed === 0 || consecutiveNoProgress >= 2) {
              break;
            }
          } else {
            consecutiveNoProgress = 0;
          }
        }

        if (isDestroyed || !purgeJob) return;
        if (!anyPatched) {
          await refreshStateOnly(false);
        }
        if (purgeJob.cancelRequested) {
          showUiToast({
            message: t('hostPerf.actPurgeKilledStopped', {
              deleted: purgeJob.deleted,
              freedMb: purgeJob.freedMb,
              remaining: purgeJob.remaining,
            }),
            tone: 'info',
          });
        } else if (purgeJob.failed > 0 && purgeJob.remaining > 0) {
          showUiToast({
            message: t('hostPerf.actPurgeKilledPartial', {
              deleted: purgeJob.deleted,
              failed: purgeJob.failed,
              freedMb: purgeJob.freedMb,
              remaining: purgeJob.remaining,
            }),
            tone: 'warn',
          });
        } else if (purgeJob.remaining === 0 && purgeJob.deleted > 0) {
          showUiToast({
            message: t('hostPerf.actPurgeKilledAllDone', {
              deleted: purgeJob.deleted,
              freedMb: purgeJob.freedMb,
            }),
            tone: 'ok',
          });
        } else {
          showUiToast({
            message: t('hostPerf.actPurgeKilledDone', {
              deleted: purgeJob.deleted,
              freedMb: purgeJob.freedMb,
              remaining: purgeJob.remaining,
            }),
            tone: 'ok',
          });
        }
      } catch (err) {
        if (!isDestroyed) {
          const detail =
            purgeJob?.deleted > 0
              ? t('hostPerf.actPurgeKilledStopped', {
                  deleted: purgeJob.deleted,
                  freedMb: purgeJob.freedMb,
                  remaining: purgeJob.remaining,
                })
              : undefined;
          showUiToast({
            message: `${t('hostPerf.errPrefix')}: ${err.message}`,
            detail,
            tone: 'warn',
          });
        }
      } finally {
        purgeJob = null;
        isRunningAction = false;
        if (!isDestroyed) {
          refreshActionUiState();
          scheduleNextAutoRefresh();
        }
      }
    }

    async function runArchiveStaleSubagents() {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind: 'archive_stale_subagents', labelKey: 'hostPerf.busyArchiveStale' };
      clearAutoRefreshTimer();
      refreshActionUiState();
      try {
        const { activeId } = getActiveConversationInfo();
        const res = await callSidecarApi('/api/host-perf/action', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: {
            kind: 'archive_stale_subagents',
            limit: 30,
            currentConversationId: activeId || undefined,
          },
        });
        if (isDestroyed) return;
        showUiToast({
          message: t('hostPerf.actArchiveStaleDone', { archived: res?.archivedCount ?? 0 }),
          tone: 'ok',
        });
        if (!applyActionStatePatch(res?.statePatch)) {
          await refreshStateOnly(false);
        }
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) {
          refreshActionUiState();
          scheduleNextAutoRefresh();
        }
      }
    }

    async function runReleaseOrcaWorkers() {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind: 'release_orca_workers', labelKey: 'hostPerf.busyReleaseOrca' };
      clearAutoRefreshTimer();
      refreshActionUiState();
      let scheduleBgResample = false;
      try {
        const res = await callSidecarApi('/api/host-perf/action', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: { kind: 'release_orca_workers' },
        });
        if (isDestroyed) return;
        showUiToast({
          message: t('hostPerf.actReleaseOrcaDone', { released: res?.releasedCount ?? 0 }),
          tone: 'ok',
        });
        if (!applyActionStatePatch(res?.statePatch)) {
          await refreshStateOnly(false);
        }
        if (Number(res?.releasedCount || 0) > 0) {
          scheduleBgResample = true;
        }
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) {
          refreshActionUiState();
          if (scheduleBgResample) {
            void runLiveSample({ silent: true, isAuto: true, force: true });
          } else {
            scheduleNextAutoRefresh();
          }
        }
      }
    }

    async function runAuditTaskLogs() {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind: 'audit_task_logs', labelKey: 'hostPerf.busyAuditTaskLogs' };
      clearAutoRefreshTimer();
      refreshActionUiState();
      try {
        const { activeId } = getActiveConversationInfo();
        const res = await callSidecarApi('/api/host-perf/action', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: {
            kind: 'audit_task_logs',
            currentConversationId: activeId || undefined,
          },
        });
        if (isDestroyed) return;
        const r = res?.result || {};
        const count = Number(r.eligibleCount ?? r.candidateCount ?? 0);
        const mb = Number(r.reclaimableMb || 0).toFixed(1);
        const skipped = Number(r.skippedActiveCount || 0);
        showUiToast({
          message:
            count > 0
              ? t('hostPerf.actAuditTaskLogsDone', { count, mb, skipped })
              : t('hostPerf.actAuditTaskLogsEmpty'),
          tone: count > 0 ? 'info' : 'ok',
        });
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) {
          refreshActionUiState();
          scheduleNextAutoRefresh();
        }
      }
    }

    async function runCleanStaleTaskLogs() {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind: 'clean_stale_task_logs', labelKey: 'hostPerf.busyCleanTaskLogs' };
      clearAutoRefreshTimer();
      refreshActionUiState();
      try {
        const { activeId } = getActiveConversationInfo();
        const res = await callSidecarApi('/api/host-perf/action', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: {
            kind: 'clean_stale_task_logs',
            confirm: true,
            currentConversationId: activeId || undefined,
          },
        });
        if (isDestroyed) return;
        const r = res?.result || {};
        const deleted = Array.isArray(r.removed)
          ? r.removed.length
          : Number(r.deletedCount || 0);
        showUiToast({
          message: t('hostPerf.actCleanTaskLogsDone', {
            deleted,
            mb: Number(r.freedMb || 0).toFixed(1),
          }),
          tone: 'ok',
        });
        if (!applyActionStatePatch(res?.statePatch)) {
          await refreshStateOnly(false);
        }
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) {
          refreshActionUiState();
          scheduleNextAutoRefresh();
        }
      }
    }

    function setConfigSavingUi(saving) {
      patchAttr(saveConfigBtn, 'disabled', saving);
      patchAttr(resetConfigBtn, 'disabled', saving);
    }

    async function applyPreventionPreset(presetKey) {
      const preset = PREVENTION_PRESETS[presetKey];
      if (!preset || isDestroyed || isSavingConfig) return;
      const prevPreset = detectMatchingPreset(activeConfig);
      isSavingConfig = true;
      setConfigSavingUi(true);
      const allowCommands = allowCmdsInputEl.value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      try {
        const res = await callSidecarApi('/api/host-perf/config', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: {
            config: {
              ...(activeConfig || {}),
              ...preset,
              allowCommands,
              disableSelfMetrics: Boolean(disableMetricsInputEl.checked),
            },
          },
        });
        if (isDestroyed) return;
        isConfigDirty = false;
        renderConfigForm(res, { force: true });
        if (latestState) {
          latestState = { ...latestState, config: res };
          renderOverviewAndMemory(latestState);
        }
        const labelKey =
          presetKey === 'proactive'
            ? 'hostPerf.presetProactive'
            : presetKey === 'relaxed'
              ? 'hostPerf.presetRelaxed'
              : 'hostPerf.presetStandard';
        showUiToast({
          message: t('hostPerf.presetApplied', { name: t(labelKey) }),
          tone: 'ok',
        });
      } catch (err) {
        if (!isDestroyed) {
          activePreset = prevPreset;
          presetControl.setProps({ modelValue: activePreset, options: getPresetOptions() });
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        isSavingConfig = false;
        if (!isDestroyed) setConfigSavingUi(false);
      }
    }

    async function runFixPreview() {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind: 'fix_preview', labelKey: 'hostPerf.busyFixPreview' };
      refreshActionUiState();
      try {
        lastFixPreview = await callSidecarApi(`/api/host-perf/fix-preview${buildRepoQuery()}`, {
          method: 'GET',
          cdpTimeoutMs: 25000,
        });
        if (isDestroyed) return;
        disarmKillBrowsers();
        renderFixPreviewBody();
        refreshScroll();
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) refreshActionUiState();
      }
    }

    async function runFixApply(confirmKillBrowsers) {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = {
        kind: 'fix_apply',
        labelKey: confirmKillBrowsers ? 'hostPerf.busyKillBrowsers' : 'hostPerf.busyFixApply',
      };
      clearAutoRefreshTimer();
      refreshActionUiState();
      let scheduleBgResample = false;
      try {
        const res = await callSidecarApi('/api/host-perf/fix-apply', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: {
            repo: workspaceRepo || undefined,
            confirmKillBrowsers: confirmKillBrowsers === true,
          },
        });
        if (isDestroyed) return;
        lastFixPreview = res;
        renderFixPreviewBody();
        if (!applyActionStatePatch(res?.statePatch)) {
          await refreshStateOnly(false);
        }
        if (confirmKillBrowsers) {
          scheduleBgResample = true;
        }
        if (isDestroyed) return;
        showUiToast({
          message: confirmKillBrowsers ? t('hostPerf.fixBrowsersKilled') : t('hostPerf.fixApplied'),
          tone: 'ok',
        });
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) {
          refreshActionUiState();
          if (scheduleBgResample) {
            void runLiveSample({ silent: true, isAuto: true, force: true });
          } else {
            scheduleNextAutoRefresh();
          }
        }
      }
    }

    async function runCachePreview() {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind: 'cache_preview', labelKey: 'hostPerf.busyCachePreview' };
      refreshActionUiState();
      try {
        lastCachePreview = await callSidecarApi('/api/host-perf/cache-preview', {
          method: 'GET',
          cdpTimeoutMs: 25000,
        });
        if (isDestroyed) return;
        renderCachePreviewBody();
        refreshScroll();
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) refreshActionUiState();
      }
    }

    async function runLocksPurge() {
      if (isDestroyed || isAnyMutationBusy()) return;
      isRunningAction = true;
      activeAction = { kind: 'locks_purge', labelKey: 'hostPerf.busyPurgeLocks' };
      refreshActionUiState();
      try {
        const res = await callSidecarApi('/api/host-perf/locks-purge', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: {},
        });
        if (isDestroyed) return;
        if (!applyActionStatePatch(res?.statePatch)) {
          await refreshStateOnly(false);
        }
        if (isDestroyed) return;
        showUiToast({
          message: t('hostPerf.locksPurged', { count: res?.removed?.length || 0 }),
          tone: 'ok',
        });
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        activeAction = null;
        isRunningAction = false;
        if (!isDestroyed) refreshActionUiState();
      }
    }

    async function handleSaveConfigSubmit() {
      if (isDestroyed || isSavingConfig) return;
      isSavingConfig = true;
      setConfigSavingUi(true);
      try {
        const allowCommands = allowCmdsInputEl.value
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const stepsWarn = Number(cfgFields.sessionStepsWarn.inputEl.value);
        const stepsCrit = Number(cfgFields.sessionStepsCritical.inputEl.value);
        const dbWarn = Number(cfgFields.conversationDbWarnMb.inputEl.value);
        const baseCfg = activeConfig || {};
        const prevStepsAsk = Number(baseCfg.sessionStepsSubagentAsk);
        const prevDbCrit = Number(baseCfg.conversationDbCriticalMb);
        const patch = {
          ...baseCfg,
          testConcurrency: Number(cfgFields.testConcurrency.inputEl.value),
          playwrightWorkers: Number(cfgFields.playwrightWorkers.inputEl.value),
          sessionLowRamGb: Number(cfgFields.sessionLowRamGb.inputEl.value),
          criticalLowRamGb: Number(cfgFields.criticalLowRamGb.inputEl.value),
          sessionStepsWarn: stepsWarn,
          sessionStepsCritical: stepsCrit,
          sessionStepsSubagentAsk: Number.isFinite(prevStepsAsk) && prevStepsAsk > 0
            ? Math.max(stepsCrit, prevStepsAsk)
            : Math.max(stepsCrit, 2000),
          conversationDbWarnMb: dbWarn,
          conversationDbCriticalMb: Number.isFinite(prevDbCrit) && prevDbCrit > 0
            ? Math.max(dbWarn, prevDbCrit)
            : Math.max(dbWarn * 2, 100),
          magpieUsageWarnMb: Number(cfgFields.magpieUsageWarnMb.inputEl.value),
          transcriptWarn5Mb: Number(cfgFields.transcriptWarn5Mb.inputEl.value),
          transcriptWarn10Mb: Number(cfgFields.transcriptWarn10Mb.inputEl.value),
          subagentCountAskThreshold: Number(cfgFields.subagentCountAskThreshold.inputEl.value),
          transcriptSubagentAskMb: Number(cfgFields.transcriptSubagentAskMb.inputEl.value),
          checkCrossHostLocks: Boolean(checkLocksInputEl.checked),
          allowCommands,
          disableSelfMetrics: Boolean(disableMetricsInputEl.checked),
        };
        const res = await callSidecarApi('/api/host-perf/config', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: { config: patch },
        });
        if (isDestroyed) return;
        isConfigDirty = false;
        renderConfigForm(res, { force: true });
        if (latestState) {
          latestState = { ...latestState, config: res };
          renderOverviewAndMemory(latestState);
        }
        showUiToast({ message: t('hostPerf.configSaved'), tone: 'ok' });
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        isSavingConfig = false;
        if (!isDestroyed) setConfigSavingUi(false);
      }
    }

    async function handleResetConfigClick() {
      if (isDestroyed || isSavingConfig) return;
      if (!resetConfigArmed) {
        resetConfigArmed = true;
        patchText(resetConfigBtn, t('hostPerf.btnResetConfirm'));
        patchClasses(resetConfigBtn, { 'is-armed': true });
        resetConfigTimer = setTimeout(disarmResetConfig, 4000);
        return;
      }
      disarmResetConfig();
      isSavingConfig = true;
      setConfigSavingUi(true);
      try {
        const res = await callSidecarApi('/api/host-perf/config', {
          method: 'POST',
          cdpTimeoutMs: 25000,
          body: { reset: true },
        });
        if (isDestroyed) return;
        isConfigDirty = false;
        renderConfigForm(res, { force: true });
        if (latestState) {
          latestState = { ...latestState, config: res };
          renderOverviewAndMemory(latestState);
        }
        showUiToast({ message: t('hostPerf.configReset'), tone: 'ok' });
      } catch (err) {
        if (!isDestroyed) {
          showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
        }
      } finally {
        isSavingConfig = false;
        if (!isDestroyed) setConfigSavingUi(false);
      }
    }

    // -----------------------------------------------------------------------
    // Lifecycle & Visibility-Gated Auto-Refresh
    // -----------------------------------------------------------------------
    let workspaceReadyPromise = Promise.resolve();
    if (typeof window !== 'undefined' && window.sidecar?.getWorkspaceUris) {
      workspaceReadyPromise = Promise.resolve(window.sidecar.getWorkspaceUris())
        .then((uris) => {
          if (!isDestroyed && Array.isArray(uris) && uris.length > 0) {
            workspaceRepo = String(uris[0] || '');
          }
        })
        .catch(() => {});
      const maybeUnsub = window.sidecar.onWorkspaceChange?.((next) => {
        if (isDestroyed) return;
        if (Array.isArray(next) && next.length > 0) {
          workspaceRepo = String(next[0] || '');
          lastFixPreview = null;
          renderFixPreviewBody();
        }
      });
      if (typeof maybeUnsub === 'function') {
        unsubWorkspaceChange = maybeUnsub;
      }
    }

    async function syncAutoRefreshLifecycle() {
      if (isDestroyed || !isTabActivelyVisible()) {
        clearAutoRefreshTimer();
        return;
      }
      subTabControl.refs?.refreshGlider?.();
      maintControl.refs?.refreshGlider?.();
      presetControl.refs?.refreshGlider?.();
      refreshScroll();

      if (!hasLoadedOnce) {
        await workspaceReadyPromise;
        if (isDestroyed || !isTabActivelyVisible()) return;
      }

      const data = hasLoadedOnce ? latestState : await refreshStateOnly(false);
      if (isDestroyed || !isTabActivelyVisible()) return;

      const capturedAtMs = data?.snapshot?.capturedAt ? Date.parse(data.snapshot.capturedAt) : 0;
      const isStaleOrMissing = !capturedAtMs || Date.now() - capturedAtMs >= AUTO_REFRESH_INTERVAL_MS;
      if (autoRefreshEnabled && isStaleOrMissing) {
        void runLiveSample({ silent: true, isAuto: true });
      } else {
        scheduleNextAutoRefresh();
      }
    }

    const onVisibilityChange = () => {
      void syncAutoRefreshLifecycle();
    };
    const onDocClickCloseInfo = (e) => {
      if (!openInfoBadge) return;
      const path = typeof e?.composedPath === 'function' ? e.composedPath() : null;
      if (Array.isArray(path) && path.includes(openInfoBadge.el)) return;
      closeAllInfoBadges();
    };
    const onDocKeydownCloseInfo = (e) => {
      if (e?.key === 'Escape' && openInfoBadge) {
        const triggerBtn = openInfoBadge.btnEl;
        closeAllInfoBadges();
        triggerBtn?.focus?.();
      }
    };
    const onRootInteraction = () => {
      markUserInteraction();
    };
    rootEl.addEventListener('pointerdown', onRootInteraction);
    rootEl.addEventListener('keydown', onRootInteraction);
    rootEl.addEventListener('click', onRootInteraction);

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      document.addEventListener('click', onDocClickCloseInfo);
      document.addEventListener('keydown', onDocKeydownCloseInfo);
    }

    const unsubUi = uiStore.subscribe(
      (st) => getVisibleMonitorView(st),
      (visibleView) => {
        closeAllInfoBadges();
        if (visibleView === 'host_perf') {
          markUserInteraction();
        }
        void syncAutoRefreshLifecycle();
      },
      { immediate: false }
    );

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        refreshAllLabels();
        refreshScroll();
      }
    );

    renderActiveDefenses(null);
    renderFindings(null);
    renderWorkersBody(null);
    renderFixPreviewBody();
    renderCachePreviewBody();
    renderLocksBody(null);
    renderSpendTab(null);
    syncSubTabVisibility();
    syncMaintVisibility();
    void syncAutoRefreshLifecycle();

    onCleanup(() => {
      isDestroyed = true;
      if (purgeJob) {
        purgeJob.cancelRequested = true;
      }
      closeAllInfoBadges();
      clearAutoRefreshTimer();
      clearInlineArmTimers();
      disarmKillBrowsers();
      disarmPurgeKilled();
      disarmArchiveStale();
      disarmResetConfig();
      if (typeof unsubWorkspaceChange === 'function') {
        try {
          unsubWorkspaceChange();
        } catch {
          // ignore
        }
        unsubWorkspaceChange = null;
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        document.removeEventListener('click', onDocClickCloseInfo);
        document.removeEventListener('keydown', onDocKeydownCloseInfo);
      }
      rootEl.removeEventListener('pointerdown', onRootInteraction);
      rootEl.removeEventListener('keydown', onRootInteraction);
      rootEl.removeEventListener('click', onRootInteraction);
      unsubUi();
      unsubI18n();
      subTabControl.destroy();
      maintControl.destroy();
      presetControl.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: rootEl,
      refs: {
        viewScrollbar,
        subTabControl,
        maintControl,
        presetControl,
        sampleBtn,
        autoRefreshBtn,
        busyBannerEl,
        purgeProgressCardEl,
        purgeStopBtn,
        refreshStateOnly,
        runLiveSample,
      },
    };
  },
});
