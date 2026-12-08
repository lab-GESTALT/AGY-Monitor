/**
 * @fileoverview View 3: Native Host Performance & Guard View (`HostPerfView.js`).
 *
 * Integrates `antigravity-perf-guard` host telemetry, render/VRAM breakdown,
 * overhead attribution, controlled remediation, and shared guard threshold config
 * using AGY Monitor's exact native design system, cards, metric matrix, progress
 * segments, and sliding SegmentedControl sub-tabs.
 *
 * Strictly zero background polling: data loads lazily when the tab is visible
 * and refreshes only on explicit operator action.
 */

import { defineComponent } from '../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../core/domPatch.js';
import { callSidecarApi } from '../core/httpClient.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { i18nStore, t } from '../i18n/index.js';
import { getVisibleMonitorView, showUiToast, uiStore } from '../store/uiStore.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';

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
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function copyTextToClipboard(text) {
  const str = String(text || '');
  if (!str) return;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(str)
      .then(() => showUiToast({ message: t('hostPerf.copiedCmd'), tone: 'ok' }))
      .catch(() => {
        showUiToast({ message: t('hostPerf.copiedCmd'), detail: str, tone: 'info' });
      });
    return;
  }
  showUiToast({ message: t('hostPerf.copiedCmd'), detail: str, tone: 'info' });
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
    { value: 'fix', label: t('hostPerf.maintFix') },
    { value: 'cache', label: t('hostPerf.maintCache') },
    { value: 'locks', label: t('hostPerf.maintLocks') },
  ];
}

export const HostPerfView = defineComponent({
  name: 'HostPerfView',
  setup({ onCleanup }) {
    let viewScrollbar = null;
    let activeSubTab = 'health';
    let activeMaintTab = 'fix';
    let recordEnabled = true;
    let workspaceRepo = '';
    let hasLoadedOnce = false;
    let isSampling = false;
    let isSavingConfig = false;
    let latestState = null;
    let lastFixPreview = null;
    let lastCachePreview = null;
    let killBrowsersArmed = false;
    let killBrowsersTimer = null;
    let resetConfigArmed = false;
    let resetConfigTimer = null;

    const refreshScroll = () => {
      if (viewScrollbar) {
        viewScrollbar.refresh();
      }
    };

    function disarmKillBrowsers() {
      killBrowsersArmed = false;
      if (killBrowsersTimer) {
        clearTimeout(killBrowsersTimer);
        killBrowsersTimer = null;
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
    // Card 1: Host Overview (4-cell flat telemetry matrix)
    // -----------------------------------------------------------------------
    const overviewTitleText = h('span', { text: t('hostPerf.overviewTitle') });
    const statusTagEl = h('span', { className: 'status-tag', text: t('hostPerf.statusIdle') });
    const metaTimeEl = h('span', { className: 'host-perf-meta-time text-mono', text: t('hostPerf.notSampled') });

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
          void runLiveSample();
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

    const overviewCard = h('section', { className: 'panel session-summary-panel host-perf-summary-panel' }, [
      h('div', { className: 'panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('shield', { size: 13 }),
          overviewTitleText,
          statusTagEl,
        ]),
        h('div', { className: 'panel-meta host-perf-header-actions' }, [
          metaTimeEl,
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
    const memFooterEl = h('div', { className: 'host-perf-mem-footer' }, [
      gpuVramLineEl,
      diskCacheLineEl,
    ]);

    const memoryCard = h('section', { className: 'panel host-perf-memory-panel' }, [
      h('div', { className: 'panel-header' }, [
        h('span', { className: 'panel-title' }, [
          createSvgIcon('layers', { size: 13 }),
          memoryTitleText,
        ]),
        memoryMetaEl,
      ]),
      memBarEl,
      memLegendGrid,
      memFooterEl,
    ]);

    // -----------------------------------------------------------------------
    // Card 3: Segmented Detail Card (实时体检 / 开支归因 / 守卫设置)
    // -----------------------------------------------------------------------
    const subTabControl = SegmentedControl({
      modelValue: activeSubTab,
      options: getSubTabOptions(),
      ariaLabel: t('hostPerf.subAria'),
      onUpdateModelValue: (nextTab) => {
        activeSubTab = nextTab;
        syncSubTabVisibility();
      },
    });

    // --- Sub-pane 1: Health (Findings + Inline Maintenance Switcher) ---
    const findingsTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.findingsTitle') });
    const findingsCountEl = h('span', { className: 'host-perf-count-pill text-mono', text: '0' });
    const findingsListEl = h('div', { className: 'host-perf-stack' });

    const maintTitleEl = h('span', { className: 'host-perf-sub-heading', text: t('hostPerf.maintTitle') });
    const maintControl = SegmentedControl({
      modelValue: activeMaintTab,
      options: getMaintOptions(),
      ariaLabel: t('hostPerf.maintAria'),
      onUpdateModelValue: (nextMaint) => {
        activeMaintTab = nextMaint;
        disarmKillBrowsers();
        syncMaintVisibility();
      },
    });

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
    const maintFixPane = h('div', { className: 'host-perf-maint-pane' }, [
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
      h('div', { className: 'host-perf-sub-header' }, [findingsTitleEl, findingsCountEl]),
      findingsListEl,
      h('div', { className: 'host-perf-divider' }),
      h('div', { className: 'host-perf-sub-header host-perf-maint-header' }, [
        maintTitleEl,
        maintControl.el,
      ]),
      maintFixPane,
      maintCachePane,
      maintLocksPane,
    ]);

    // --- Sub-pane 2: Spend Attribution (Hooks + Curves + Process Deltas) ---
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
      h('div', { className: 'host-perf-sub-header' }, [spendHooksTitleEl, refreshLedgerBtn]),
      hooksSummaryEl,
      h('div', { className: 'host-perf-sub-header' }, [curvesTitleEl]),
      curvesListEl,
      h('div', { className: 'host-perf-sub-header' }, [spendTableTitleEl, spendSpanEl]),
      spendTableWrap,
    ]);

    // --- Sub-pane 3: Guard Settings (shared PLUGIN_DATA/config.json) ---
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
      sessionLowRamGb: makeNumField('sessionLowRamGb', 'hostPerf.cfgSessionRam', { min: 0.5, max: 512, step: 0.5 }),
      criticalLowRamGb: makeNumField('criticalLowRamGb', 'hostPerf.cfgCriticalRam', { min: 0.5, max: 512, step: 0.5 }),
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
          disableMetricsInputEl,
          disableMetricsLabelEl,
        ]),
        h('div', { className: 'host-perf-action-row' }, [saveConfigBtn, resetConfigBtn]),
      ]
    );

    const subPaneGuard = h('div', { className: 'host-perf-subpane', hidden: true }, [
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
    function syncSubTabVisibility() {
      patchAttr(subPaneHealth, 'hidden', activeSubTab !== 'health');
      patchAttr(subPaneSpend, 'hidden', activeSubTab !== 'spend');
      patchAttr(subPaneGuard, 'hidden', activeSubTab !== 'guard');
      if (activeSubTab !== 'guard') disarmResetConfig();
      if (activeSubTab !== 'health') disarmKillBrowsers();
      subTabControl.refs?.refreshGlider?.();
      if (activeSubTab === 'health') {
        maintControl.refs?.refreshGlider?.();
      }
      refreshScroll();
    }

    function syncMaintVisibility() {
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

      // KPI 1: Free RAM
      const mem = snap?.memory || null;
      if (mem && Number.isFinite(mem.freeRamMb)) {
        const freeGb = mem.freeRamMb / 1024;
        const tone = freeGb < 3.5 ? 'danger' : freeGb < 6 ? 'warn' : 'good';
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
      if (hooks && Number(hooks.totalCalls || 0) > 0) {
        const p95 = Number(hooks.p95Ms || 0);
        const tone = p95 >= 25 ? 'danger' : p95 >= 15 ? 'warn' : 'good';
        setKpiValue(kpiHook, p95.toFixed(2), 'ms', tone);
        patchText(kpiHook.subEl, t('hostPerf.kpiHookCalls', { count: hooks.totalCalls }));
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
      setKpiValue(
        kpiHost,
        analysis ? String(findingCount) : '--',
        analysis ? '' : '',
        hostTone
      );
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
        patchText(gpuVramLineEl, 'VRAM --');
      }

      if (agy && Number.isFinite(agy.diskCacheMb)) {
        patchText(diskCacheLineEl, t('hostPerf.diskCacheLine', { mb: Math.round(agy.diskCacheMb) }));
      } else {
        patchText(diskCacheLineEl, t('hostPerf.diskCacheLine', { mb: '--' }));
      }
    }

    function renderFindings(state) {
      clearElement(findingsListEl);
      const analysis = state?.analysis || null;
      const findings = analysis?.findings || [];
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
                  void runLiveSample();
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

        const children = [
          h('div', { className: 'host-perf-finding-top' }, [
            h('span', { className: `host-perf-sev-pill ${sevClass}`, text: sevLabel }),
            h('span', { className: 'host-perf-finding-title', text: f.summary || f.title || f.id }),
          ]),
        ];
        if (f.detail) {
          children.push(h('div', { className: 'host-perf-finding-detail', text: f.detail }));
        }
        const adviceText = f.action || f.recommendation;
        if (adviceText) {
          children.push(h('div', { className: 'host-perf-finding-rec', text: adviceText }));
        }
        findingsListEl.appendChild(h('div', { className: 'host-perf-row-card' }, children));
      }
    }

    function renderFixPreviewBody() {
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
            ? 'will update'
            : 'updated'
          : 'up to date';
        items.push(`Workspace Watcher: ${stateText} (${vscodeStep.path || ''})`);
      }
      if (magpieStep) {
        const extra = magpieStep.backupPath ? ` -> ${magpieStep.backupPath}` : '';
        items.push(`Magpie Log: ${magpieStep.action || 'noop'} (${magpieStep.sizeMb ?? 0} MiB)${extra}`);
      }
      if (lockStep) {
        const removedCount = Array.isArray(lockStep.removed) ? lockStep.removed.length : 0;
        items.push(`Stale Locks: ${removedCount} (active ${lockStep.activeCount ?? 0})`);
      }
      const orphanCount = Array.isArray(browserStep?.found) ? browserStep.found.length : 0;
      const killedCount = Array.isArray(browserStep?.terminated) ? browserStep.terminated.length : 0;
      items.push(
        `Orphan Headless Browsers: ${orphanCount} found` +
          (killedCount > 0 ? ` (${killedCount} terminated)` : '')
      );

      const listEl = h(
        'ul',
        { className: 'host-perf-bullet-list text-mono' },
        items.map((line) => h('li', { text: line }))
      );
      fixBodyEl.appendChild(listEl);

      const btnRow = h('div', { className: 'host-perf-action-row' }, [
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary host-perf-btn',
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
            onClick: () => {
              if (!killBrowsersArmed) {
                killBrowsersArmed = true;
                patchText(killBtn, t('hostPerf.btnKillBrowsersConfirm', { count: orphanCount }));
                patchClasses(killBtn, { 'is-armed': true });
                killBrowsersTimer = setTimeout(() => {
                  disarmKillBrowsers();
                  renderFixPreviewBody();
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
            text: `GlassWire: ${gw.status || 'unknown'} (${gw.startType || 'n/a'}) | Virtual Displays: ${vds.length}`,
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
      clearElement(locksBodyEl);
      const locks = state?.locks || { active: [], stale: [] };
      const active = locks.active || [];
      const stale = locks.stale || [];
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
        if (item.host) metaParts.push(`host=${item.host}`);
        if (item.reason) metaParts.push(`reason=${item.reason}`);
        locksBodyEl.appendChild(
          h('div', { className: 'host-perf-row-card' }, [
            h('div', { className: 'host-perf-finding-top' }, [
              h('span', {
                className: `host-perf-sev-pill ${item._stale ? 'sev-warning' : 'sev-info'}`,
                text: item._stale ? 'STALE' : 'ACTIVE',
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
      const hooks = state?.hooks || null;
      if (hooks && Number(hooks.totalCalls || 0) > 0) {
        const budget = Number(hooks.p95Ms || 0) < 25 ? 'PASS' : 'OVER';
        patchText(
          hooksSummaryEl,
          `calls=${hooks.totalCalls} | p50=${Number(hooks.p50Ms || 0).toFixed(2)}ms | p95=${Number(hooks.p95Ms || 0).toFixed(2)}ms | p99=${Number(hooks.p99Ms || 0).toFixed(2)}ms | budget=${budget}`
        );
      } else {
        patchText(hooksSummaryEl, t('hostPerf.spendNoHooks'));
      }

      clearElement(curvesListEl);
      const curves = state?.report?.hookOverhead?.sessionCurves?.conversations || [];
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
                text: `${Number(c.transcriptKbPerTurn || 0).toFixed(1)} KB/turn · ${latestMb.toFixed(2)} MiB · sub=${c.maxSubagentCount ?? 0}`,
              }),
            ])
          );
        }
      }

      const spanSec = state?.report?.window?.spanSec;
      if (Number.isFinite(Number(spanSec)) && Number(spanSec) > 0) {
        patchText(spendSpanEl, `${Math.round(Number(spanSec))}s`);
      } else {
        patchText(spendSpanEl, '--');
      }

      clearElement(spendTbody);
      const topSpenders = state?.report?.topSpenders || {};
      const procs =
        (Array.isArray(topSpenders.byCpuDelta) && topSpenders.byCpuDelta.length > 0
          ? topSpenders.byCpuDelta
          : Array.isArray(topSpenders.byRamDelta) && topSpenders.byRamDelta.length > 0
            ? topSpenders.byRamDelta
            : Array.isArray(topSpenders.byIoDelta)
              ? topSpenders.byIoDelta
              : []);
      if (procs.length === 0) {
        spendTbody.appendChild(
          h('tr', {}, [h('td', { colSpan: 4, className: 'host-perf-empty-cell', text: t('hostPerf.spendNoDelta') })])
        );
      } else {
        for (const p of procs.slice(0, 8)) {
          spendTbody.appendChild(
            h('tr', {}, [
              h('td', { className: 'text-mono', text: `${p.name || 'proc'} (${p.pid ?? '?'})` }),
              h('td', { className: 'num text-mono', text: fmtSigned(p.deltaCpuSec, 's', 1) }),
              h('td', { className: 'num text-mono', text: fmtSigned(p.deltaRamMb, 'M', 0) }),
              h('td', { className: 'num text-mono', text: fmtSigned(p.deltaIoMb, 'M', 1) }),
            ])
          );
        }
      }
    }

    function renderConfigForm(cfgPayload) {
      if (!cfgPayload?.config) return;
      const cfg = cfgPayload.config;
      patchText(configPathEl, cfgPayload.configPath || 'config.json');
      patchAttr(configPathEl, 'title', cfgPayload.configPath || 'config.json');
      for (const [key, field] of Object.entries(cfgFields)) {
        if (cfg[key] !== undefined && cfg[key] !== null) {
          field.inputEl.value = String(cfg[key]);
        }
      }
      allowCmdsInputEl.value = Array.isArray(cfg.allowCommands) ? cfg.allowCommands.join('\n') : '';
      disableMetricsInputEl.checked = Boolean(cfg.disableSelfMetrics);
    }

    function renderAll(state) {
      latestState = state;
      renderOverviewAndMemory(state);
      renderFindings(state);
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
      patchText(findingsTitleEl, t('hostPerf.findingsTitle'));
      patchText(maintTitleEl, t('hostPerf.maintTitle'));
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
      patchText(thIo, t('hostPerf.spendColIo'));
      patchText(guardTitleEl, t('hostPerf.guardTitle'));
      patchText(cfgFields.testConcurrency.labelEl, t('hostPerf.cfgConcurrency'));
      patchText(cfgFields.sessionLowRamGb.labelEl, t('hostPerf.cfgSessionRam'));
      patchText(cfgFields.criticalLowRamGb.labelEl, t('hostPerf.cfgCriticalRam'));
      patchText(cfgFields.magpieUsageWarnMb.labelEl, t('hostPerf.cfgMagpieMb'));
      patchText(cfgFields.transcriptWarn5Mb.labelEl, t('hostPerf.cfgWarn5Mb'));
      patchText(cfgFields.transcriptWarn10Mb.labelEl, t('hostPerf.cfgWarn10Mb'));
      patchText(cfgFields.subagentCountAskThreshold.labelEl, t('hostPerf.cfgSubagentCount'));
      patchText(cfgFields.transcriptSubagentAskMb.labelEl, t('hostPerf.cfgSubagentMb'));
      patchText(allowCmdsLabelEl, t('hostPerf.cfgAllowCmds'));
      patchAttr(allowCmdsInputEl, 'placeholder', t('hostPerf.cfgAllowPlaceholder'));
      patchText(disableMetricsLabelEl, t('hostPerf.cfgDisableMetrics'));
      patchText(saveConfigBtn, t('hostPerf.btnSaveConfig'));
      patchText(resetConfigBtn, resetConfigArmed ? t('hostPerf.btnResetConfirm') : t('hostPerf.btnResetConfig'));
      subTabControl.setProps({ modelValue: activeSubTab, options: getSubTabOptions(), ariaLabel: t('hostPerf.subAria') });
      maintControl.setProps({ modelValue: activeMaintTab, options: getMaintOptions(), ariaLabel: t('hostPerf.maintAria') });
      if (latestState) {
        renderAll(latestState);
      } else {
        renderFixPreviewBody();
        renderCachePreviewBody();
      }
    }

    // -----------------------------------------------------------------------
    // API Actions (strictly on-demand)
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
        });
        hasLoadedOnce = true;
        renderAll(data);
        if (showFeedback) {
          showUiToast({ message: t('hostPerf.spendRefresh'), tone: 'ok', durationMs: 2200 });
        }
      } catch (err) {
        if (err?.name === 'AbortError') return;
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
      }
    }

    async function runLiveSample() {
      if (isSampling) return;
      isSampling = true;
      patchClasses(sampleBtn, { 'is-spinning': true });
      patchAttr(sampleBtn, 'disabled', true);
      if (latestState) renderOverviewAndMemory(latestState);
      try {
        const res = await callSidecarApi(
          `/api/host-perf/snapshot${buildRepoQuery({ sampleSec: 1, record: recordEnabled ? 1 : 0 })}`,
          { method: 'GET', cdpTimeoutMs: 12000 }
        );
        await refreshStateOnly(false);
        showUiToast({
          message: res?.cached ? t('hostPerf.sampleCooldown') : t('hostPerf.sampleDone'),
          tone: res?.cached ? 'info' : 'ok',
          durationMs: 2600,
        });
      } catch (err) {
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
      } finally {
        isSampling = false;
        patchClasses(sampleBtn, { 'is-spinning': false });
        patchAttr(sampleBtn, 'disabled', false);
        if (latestState) renderOverviewAndMemory(latestState);
      }
    }

    async function runFixPreview() {
      try {
        lastFixPreview = await callSidecarApi(`/api/host-perf/fix-preview${buildRepoQuery()}`, {
          method: 'GET',
        });
        disarmKillBrowsers();
        renderFixPreviewBody();
        refreshScroll();
      } catch (err) {
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
      }
    }

    async function runFixApply(confirmKillBrowsers) {
      try {
        lastFixPreview = await callSidecarApi('/api/host-perf/fix-apply', {
          method: 'POST',
          body: {
            repo: workspaceRepo || undefined,
            confirmKillBrowsers: confirmKillBrowsers === true,
          },
        });
        renderFixPreviewBody();
        await refreshStateOnly(false);
        showUiToast({
          message: confirmKillBrowsers ? t('hostPerf.fixBrowsersKilled') : t('hostPerf.fixApplied'),
          tone: 'ok',
        });
      } catch (err) {
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
      }
    }

    async function runCachePreview() {
      try {
        lastCachePreview = await callSidecarApi('/api/host-perf/cache-preview', { method: 'GET' });
        renderCachePreviewBody();
        refreshScroll();
      } catch (err) {
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
      }
    }

    async function runLocksPurge() {
      try {
        const res = await callSidecarApi('/api/host-perf/locks-purge', { method: 'POST', body: {} });
        await refreshStateOnly(false);
        showUiToast({
          message: t('hostPerf.locksPurged', { count: res?.removed?.length || 0 }),
          tone: 'ok',
        });
      } catch (err) {
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
      }
    }

    async function handleSaveConfigSubmit() {
      if (isSavingConfig) return;
      isSavingConfig = true;
      patchAttr(saveConfigBtn, 'disabled', true);
      try {
        const allowCommands = allowCmdsInputEl.value
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const patch = {
          testConcurrency: Number(cfgFields.testConcurrency.inputEl.value),
          sessionLowRamGb: Number(cfgFields.sessionLowRamGb.inputEl.value),
          criticalLowRamGb: Number(cfgFields.criticalLowRamGb.inputEl.value),
          magpieUsageWarnMb: Number(cfgFields.magpieUsageWarnMb.inputEl.value),
          transcriptWarn5Mb: Number(cfgFields.transcriptWarn5Mb.inputEl.value),
          transcriptWarn10Mb: Number(cfgFields.transcriptWarn10Mb.inputEl.value),
          subagentCountAskThreshold: Number(cfgFields.subagentCountAskThreshold.inputEl.value),
          transcriptSubagentAskMb: Number(cfgFields.transcriptSubagentAskMb.inputEl.value),
          allowCommands,
          disableSelfMetrics: Boolean(disableMetricsInputEl.checked),
        };
        const res = await callSidecarApi('/api/host-perf/config', {
          method: 'POST',
          body: { config: patch },
        });
        renderConfigForm(res);
        showUiToast({ message: t('hostPerf.configSaved'), tone: 'ok' });
      } catch (err) {
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
      } finally {
        isSavingConfig = false;
        patchAttr(saveConfigBtn, 'disabled', false);
      }
    }

    async function handleResetConfigClick() {
      if (!resetConfigArmed) {
        resetConfigArmed = true;
        patchText(resetConfigBtn, t('hostPerf.btnResetConfirm'));
        patchClasses(resetConfigBtn, { 'is-armed': true });
        resetConfigTimer = setTimeout(disarmResetConfig, 4000);
        return;
      }
      disarmResetConfig();
      try {
        const res = await callSidecarApi('/api/host-perf/config', {
          method: 'POST',
          body: { reset: true },
        });
        renderConfigForm(res);
        showUiToast({ message: t('hostPerf.configReset'), tone: 'ok' });
      } catch (err) {
        showUiToast({ message: `${t('hostPerf.errPrefix')}: ${err.message}`, tone: 'warn' });
      }
    }

    // -----------------------------------------------------------------------
    // Lifecycle & Subscriptions
    // -----------------------------------------------------------------------
    if (typeof window !== 'undefined' && window.sidecar?.getWorkspaceUris) {
      Promise.resolve(window.sidecar.getWorkspaceUris())
        .then((uris) => {
          if (Array.isArray(uris) && uris.length > 0) {
            workspaceRepo = String(uris[0] || '');
          }
        })
        .catch(() => {});
      window.sidecar.onWorkspaceChange?.((next) => {
        if (Array.isArray(next) && next.length > 0) {
          workspaceRepo = String(next[0] || '');
        }
      });
    }

    function handleVisibilityChange() {
      const visibleView = getVisibleMonitorView(uiStore.getState());
      if (visibleView !== 'host_perf') return;
      subTabControl.refs?.refreshGlider?.();
      maintControl.refs?.refreshGlider?.();
      refreshScroll();
      if (!hasLoadedOnce) {
        void refreshStateOnly(false);
      }
    }

    const unsubUi = uiStore.subscribe(
      (st) => getVisibleMonitorView(st),
      handleVisibilityChange
    );

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        refreshAllLabels();
        refreshScroll();
      }
    );

    renderFindings(null);
    renderFixPreviewBody();
    renderCachePreviewBody();
    renderLocksBody(null);
    renderSpendTab(null);
    syncSubTabVisibility();
    syncMaintVisibility();
    handleVisibilityChange();

    onCleanup(() => {
      disarmKillBrowsers();
      disarmResetConfig();
      unsubUi();
      unsubI18n();
      subTabControl.destroy();
      maintControl.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: rootEl,
      refs: {
        viewScrollbar,
        subTabControl,
        maintControl,
        sampleBtn,
        refreshStateOnly,
        runLiveSample,
      },
    };
  },
});
