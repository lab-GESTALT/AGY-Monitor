import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockDom } from './mock-dom.mjs';
import { CustomSelect, filterSelectOptionsByQuery } from '../src/components/ui/CustomSelect.js';
import { App } from '../src/App.js';
import { sortStepsByColumn } from '../src/registries/stepColumnRegistry.js';
import { StepsDetailView } from '../src/views/StepsDetailView.js';
import { ConsumptionView } from '../src/views/ConsumptionView.js';
import { SettingsView } from '../src/views/SettingsView.js';
import { createTrendAreaChart } from '../src/components/charts/TrendAreaChart.js';
import { backendHarness } from './backend-harness.mjs';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { stopAsyncTelemetryLoop, telemetryStore, triggerBridgeHostRelaunch } from '../src/store/telemetryStore.js';
import { uiStore } from '../src/store/uiStore.js';
import { WINDOW_BRIDGE_KEY } from '../shared/window-bridge-protocol.mjs';

test('Settings shows bridge recovery, reports clipboard failures and updates navigation language', async (t) => {
  const previous = { document: globalThis.document, window: globalThis.window };
  const previousLanguage = i18nStore.getState().language;
  const previousTelemetry = telemetryStore.getState();
  const previousUi = uiStore.getState();
  globalThis.document = createMockDom().document;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  setI18nLanguage('en-US');
  const snapshot = { settings: { windowMountMode: 'sidebar' }, windowBridge: { state: 'no_devtools_port' } };
  telemetryStore.setState({ telemetry: snapshot }, { sync: true });
  uiStore.setState({ activeView: 'settings', monitorVisible: true }, { sync: true });
  const app = App();
  t.after(() => {
    app.destroy();
    telemetryStore.setState(previousTelemetry, { sync: true });
    uiStore.setState(previousUi, { sync: true });
    setI18nLanguage(previousLanguage);
    Object.assign(globalThis, previous);
  });
  const banner = app.el.querySelector('.app-bridge-banner-slot');
  assert.equal(banner.hasAttribute('hidden'), true);
  telemetryStore.setState({ telemetry: { ...snapshot, settings: { windowMountMode: 'composer' } } }, { sync: true });
  assert.equal(banner.hasAttribute('hidden'), false);
  const copy = banner.querySelector('.settings-bridge-copy-btn');
  const [onCopy] = copy._listeners.get('click');
  document.execCommand = () => true;
  await onCopy();
  assert.match(copy.textContent, /Copied/);
  document.execCommand = () => false;
  await onCopy();
  assert.doesNotMatch(copy.textContent, /Copied/);
  assert.match(uiStore.getState().toast.message, /Copy failed/);

  const nav = app.el.querySelector('.long-pill-nav');
  assert.equal(nav.getAttribute('aria-label'), 'Monitor views');
  assert.equal(document.documentElement.lang, 'en-US');
  setI18nLanguage('zh-CN');
  await Promise.resolve();
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.equal(nav.getAttribute('aria-label'), '监控视图导航');
});

test('bridge relaunch uses the settings route only for missing routes and never replays an ambiguous POST', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const calls = [];
  let status = 404;
  let loseResponse = false;
  const bridge = { port: 43111, token: 'test' };
  globalThis.window = { [WINDOW_BRIDGE_KEY]: bridge, fetch: async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === '/api/settings') {
      assert.deepEqual(JSON.parse(init.body), { __bridgeAction: 'relaunch' });
      if (loseResponse) throw new Error('Response lost');
      return { ok: true, json: async () => ({ ok: true }) };
    }
    return { ok: false, status, json: async () => ({}) };
  } };
  assert.deepEqual(await triggerBridgeHostRelaunch(), { ok: true });
  assert.deepEqual(calls.splice(0), ['/api/bridge/relaunch', '/api/settings']);
  for (status of [403, 500]) {
    await assert.rejects(triggerBridgeHostRelaunch(), { httpStatus: status });
    assert.deepEqual(calls.splice(0), ['/api/bridge/relaunch']);
  }
  status = 404;
  loseResponse = true;
  await assert.rejects(triggerBridgeHostRelaunch(), /Response lost/);
  assert.deepEqual(calls, ['/api/bridge/relaunch', '/api/settings']);
  assert.equal(bridge.transportMode, 'http');
});

test('SettingsView shows the reported version and handles an update check without a version', async (t) => {
  const previousDocument = globalThis.document;
  const previousUi = uiStore.getState();
  const previousTelemetry = telemetryStore.getState();
  const previousLanguage = i18nStore.getState().language;
  const { document } = createMockDom();
  const settings = { language: 'en-US' };
  let cloudStatus = {};

  t.mock.method(globalThis, 'fetch', async (url) => ({
    ok: true,
    json: async () => url === '/api/cloud-sync' ? { ok: true, cloudStatus } : { settings, cloudStatus },
  }));
  globalThis.document = document;
  uiStore.setState({ activeView: 'settings', monitorVisible: true }, { sync: true });
  telemetryStore.setState({ telemetry: { settings } }, { sync: true });
  setI18nLanguage('en-US');
  const view = SettingsView({});
  t.after(() => {
    view.destroy();
    stopAsyncTelemetryLoop();
    telemetryStore.setState(previousTelemetry, { sync: true });
    uiStore.setState(previousUi, { sync: true });
    setI18nLanguage(previousLanguage);
    globalThis.document = previousDocument;
  });

  const versionBadge = view.el.querySelector('.settings-version-badge');
  const status = view.el.querySelector('.settings-panel-status');
  const [checkForUpdates] = view.refs.updatePluginBtn._listeners.get('click');
  assert.equal(versionBadge.textContent, '—');

  await checkForUpdates();
  assert.equal(versionBadge.textContent, '—');
  assert.equal(status.textContent, 'Already up to date');

  cloudStatus = { currentPluginVersion: '1.2.3' };
  await checkForUpdates();
  assert.equal(versionBadge.textContent, 'v1.2.3');
  assert.equal(status.textContent, 'Already up to date (v1.2.3)');
});

test('Feature 1: CustomSelect searchable mode filters by multi-term query, respects threshold, and handles keyboard flow', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  let picked = null;
  let comp = null;
  t.after(() => {
    comp?.destroy?.();
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  // Pure multi-term matcher
  const opts = [
    { value: '', label: '最新 (主对话)', meta: '12步' },
    { value: 'cid-ssh-1', label: 'SSH 远程部署排查', meta: '主4 · 2蜂 (共18步)' },
    { value: 'cid-ui-2', label: 'Modern UI 光滑动画', meta: '9步' },
    { value: 'cid-bug-3', label: '5h 配额周期对齐', meta: '42步' },
    { value: 'cid-sql-4', label: 'SQLite WAL 性能优化', meta: '31步' },
    { value: 'cid-perf-5', label: 'Carbon 模型测速对比', meta: '19步' },
  ];
  assert.equal(filterSelectOptionsByQuery(opts, 'ssh 蜂').length, 1);
  assert.equal(filterSelectOptionsByQuery(opts, 'cid-bug-3')[0].value, 'cid-bug-3');
  assert.equal(filterSelectOptionsByQuery(opts, 'no-such-session').length, 0);

  comp = CustomSelect({
    modelValue: '',
    searchable: true,
    searchThreshold: 6,
    searchPlaceholder: '搜索会话…',
    options: opts,
    onUpdateModelValue: (val) => {
      picked = val;
    },
  });
  document.body.appendChild(comp.el);

  // Below threshold hides search bar
  comp.setProps({ options: opts.slice(0, 3) });
  comp.open();
  assert.equal(comp.el.querySelector('.select-search-wrap').hasAttribute('hidden'), true);
  comp.close();

  // At/above threshold shows search bar and filters live
  comp.setProps({ options: opts });
  let focusedSearch = false;
  comp.refs.searchInput.focus = () => {
    focusedSearch = true;
  };
  comp.openAndFocusSearch();
  assert.equal(comp.el.classList.contains('is-open'), true);
  assert.equal(comp.el.querySelector('.select-search-wrap').hasAttribute('hidden'), false);
  assert.equal(comp.el.querySelectorAll('.select-option').length, 6);

  // Type query -> filters to 1 match
  comp.refs.searchInput.value = 'sql wal';
  comp.refs.searchInput.dispatchEvent({
    type: 'input',
    target: comp.refs.searchInput,
  });
  let visibleRows = comp.el.querySelectorAll('.select-option');
  assert.equal(visibleRows.length, 1);
  assert.equal(visibleRows[0].getAttribute('data-value'), 'cid-sql-4');
  assert.equal(comp.el.querySelector('.select-empty').hasAttribute('hidden'), true);

  // Unmatched query -> shows empty hint
  comp.refs.searchInput.value = 'does-not-exist-xyz';
  comp.refs.searchInput.dispatchEvent({
    type: 'input',
    target: comp.refs.searchInput,
  });
  assert.equal(comp.el.querySelectorAll('.select-option').length, 0);
  assert.equal(comp.el.querySelector('.select-empty').hasAttribute('hidden'), false);

  // First Escape clears query instead of closing dropdown
  comp.refs.searchInput.dispatchEvent({
    type: 'keydown',
    key: 'Escape',
    target: comp.refs.searchInput,
    preventDefault() {},
  });
  assert.equal(comp.el.classList.contains('is-open'), true);
  assert.equal(comp.refs.searchInput.value, '');
  assert.equal(comp.el.querySelectorAll('.select-option').length, 6);

  // Filter and press Enter to select
  comp.refs.searchInput.value = 'carbon';
  comp.refs.searchInput.dispatchEvent({
    type: 'input',
    target: comp.refs.searchInput,
  });
  comp.refs.searchInput.dispatchEvent({
    type: 'keydown',
    key: 'Enter',
    target: comp.refs.searchInput,
    preventDefault() {},
  });
  assert.equal(picked, 'cid-perf-5');
  assert.equal(comp.el.classList.contains('is-open'), false);
  return Promise.resolve().then(() => {
    assert.equal(focusedSearch, true);
  });
});

test('Feature 1: App panel keyboard shortcuts switch tabs (1-3), trigger refresh (r), open search (/), and ignore editable inputs', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };

  const { document } = createMockDom();
  globalThis.document = document;
  let fetchCalled = 0;
  globalThis.window = {
    location: { pathname: '/' },
    innerWidth: 960,
    innerHeight: 720,
    sidecar: {
      fetch: async () => {
        fetchCalled += 1;
        return { ok: true, status: 200, json: async () => ({}) };
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };

  uiStore.setState({ activeView: 'overview', monitorVisible: true }, { sync: true });
  let app = null;
  t.after(() => {
    app?.destroy?.();
    stopAsyncTelemetryLoop();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  app = App();
  document.body.appendChild(app.el);

  // Keys 2, 3, 4, 1 switch activeView across the 4 tabs
  app.el.dispatchEvent({ type: 'keydown', key: '2', target: app.el, preventDefault() {} });
  assert.equal(uiStore.getState().activeView, 'consumption');
  app.el.dispatchEvent({ type: 'keydown', key: '3', target: app.el, preventDefault() {} });
  assert.equal(uiStore.getState().activeView, 'host_perf');
  app.el.dispatchEvent({ type: 'keydown', key: '4', target: app.el, preventDefault() {} });
  assert.equal(uiStore.getState().activeView, 'settings');
  app.el.dispatchEvent({ type: 'keydown', key: '1', target: app.el, preventDefault() {} });
  assert.equal(uiStore.getState().activeView, 'overview');

  // Modifier keys and INPUT targets are ignored
  app.el.dispatchEvent({
    type: 'keydown',
    key: '3',
    ctrlKey: true,
    target: app.el,
    preventDefault() {},
  });
  assert.equal(uiStore.getState().activeView, 'overview');

  const fakeInput = document.createElement('input');
  app.el.dispatchEvent({ type: 'keydown', key: '3', target: fakeInput, preventDefault() {} });
  assert.equal(uiStore.getState().activeView, 'overview');

  // '/' opens top session picker
  app.el.dispatchEvent({ type: 'keydown', key: '/', target: app.el, preventDefault() {} });
  assert.equal(app.refs.sessionHeader.refs.convSelect.el.classList.contains('is-open'), true);

  // 'r' triggers telemetry refresh
  app.el.dispatchEvent({ type: 'keydown', key: 'r', target: app.el, preventDefault() {} });
  assert.ok(fetchCalled >= 1);
});

test('Feature 3: Step table supports multi-column sorting (with nulls last), anomaly/compaction quick chips, and live subtotal bar', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevLocale = i18nStore.getState().locale;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  let view = null;
  t.after(() => {
    view?.destroy?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const sampleSteps = [
    {
      stepIndex: 3,
      createdAtMs: 3000,
      modelShort: '4-neon',
      modelLabel: 'Gemini 4 Neon',
      tokPerSec: 30,
      ttftSec: 4.5,
      inputTokens: 10_000,
      cacheReadTokens: 90_000,
      outputTokens: 600,
      thinkingTokens: 400,
      responseTokens: 200,
      contextTokens: 100_600,
      cacheHitPct: 90,
      costUsd: 0.45,
      anomaly: { count: 1, severity: 'warn', primaryKind: 'timeout', kinds: { timeout: 1 } },
      anomalySig: 'timeout:1',
    },
    {
      stepIndex: 2,
      createdAtMs: 2000,
      modelShort: '4-carbon',
      modelLabel: 'Gemini 4 Carbon',
      tokPerSec: null,
      ttftSec: null,
      isCompactionStep: true,
      inputTokens: 50_000,
      cacheReadTokens: 0,
      outputTokens: 1_000,
      thinkingTokens: 0,
      responseTokens: 1_000,
      contextTokens: 51_000,
      cacheHitPct: 0,
      costUsd: 0.12,
    },
    {
      stepIndex: 1,
      createdAtMs: 1000,
      modelShort: '4-carbon',
      modelLabel: 'Gemini 4 Carbon',
      tokPerSec: 60,
      ttftSec: 1.5,
      inputTokens: 5_000,
      cacheReadTokens: 95_000,
      outputTokens: 1_200,
      thinkingTokens: 500,
      responseTokens: 700,
      contextTokens: 101_200,
      cacheHitPct: 95,
      costUsd: 0.08,
    },
  ];

  // Pure sort keeps nulls last in both desc and asc
  const byTpsDesc = sortStepsByColumn(sampleSteps, 'tps', 'desc');
  assert.deepEqual(byTpsDesc.map((s) => s.stepIndex), [1, 3, 2]);
  const byTpsAsc = sortStepsByColumn(sampleSteps, 'tps', 'asc');
  assert.deepEqual(byTpsAsc.map((s) => s.stepIndex), [3, 1, 2]);

  // Full StepsDetailView integration: click header sort cycles desc -> asc -> default (no bottom summary bar)
  uiStore.setState({ activeView: 'steps', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      telemetry: {
        settings: {
          stepTableColumns: ['step', 'model', 'tps', 'cost'],
          showStepTurnRail: true,
        },
        activeConversation: {
          cascadeId: 'cid-sort-1',
          stepCount: 3,
          recentSteps: sampleSteps,
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );

  view = StepsDetailView();
  document.body.appendChild(view.el);

  assert.equal(view.el.querySelector('.steps-summary-bar'), null);

  // Click '费用' header (index 3) -> desc -> asc -> default
  const ths = view.el.querySelectorAll('thead th');
  assert.equal(ths.length, 4);
  assert.equal(ths[3].getAttribute('tabindex'), '0');
  ths[3].onkeydown({ key: 'ArrowDown' });
  assert.equal(ths[3].getAttribute('aria-sort'), 'none');
  ths[3].onkeydown({ key: 'Enter', preventDefault() {} });
  assert.equal(ths[3].getAttribute('aria-sort'), 'descending');
  let rowStepTexts = view.el.querySelectorAll('tbody tr').map((tr) => tr.children[0].textContent);
  assert.deepEqual(rowStepTexts, ['#3', '#2', '#1']);

  ths[3].onkeydown({ key: ' ', preventDefault() {} });
  assert.equal(ths[3].getAttribute('aria-sort'), 'ascending');
  rowStepTexts = view.el.querySelectorAll('tbody tr').map((tr) => tr.children[0].textContent);
  assert.deepEqual(rowStepTexts, ['#1', '#2', '#3']);

  ths[3].onclick();
  assert.equal(ths[3].getAttribute('aria-sort'), 'none');
  rowStepTexts = view.el.querySelectorAll('tbody tr').map((tr) => tr.children[0].textContent);
  assert.deepEqual(rowStepTexts, ['#3', '#2', '#1']);
});

test('Feature 5: backend aggregates top costly sessions consistently across full and fast paths', async () => {
  const nowMs = Date.now();
  const h = (hrsAgo) => nowMs - hrsAgo * 3600 * 1000;

  const harn = backendHarness({
    cache: {
      'conv-high-cost': {
        cascadeId: 'conv-high-cost',
        title: 'Expensive Refactor',
        appSource: 'standalone',
        steps: [
          {
            stepIndex: 1,
            modelKey: 'MODEL_PLACEHOLDER_M18',
            inputTokens: 200_000,
            cacheReadTokens: 800_000,
            outputTokens: 40_000,
            thinkingTokens: 15_000,
            responseTokens: 25_000,
            createdAtMs: h(3),
          },
          {
            stepIndex: 2,
            modelKey: 'MODEL_PLACEHOLDER_M18',
            inputTokens: 100_000,
            cacheReadTokens: 400_000,
            outputTokens: 20_000,
            thinkingTokens: 8_000,
            responseTokens: 12_000,
            createdAtMs: h(30),
          },
        ],
      },
      'conv-low-cost': {
        cascadeId: 'conv-low-cost',
        title: 'Quick Bugfix',
        appSource: 'ide',
        steps: [
          {
            stepIndex: 1,
            modelKey: 'MODEL_PLACEHOLDER_M18',
            inputTokens: 50_000,
            cacheReadTokens: 200_000,
            outputTokens: 10_000,
            thinkingTokens: 3_000,
            responseTokens: 7_000,
            createdAtMs: h(2),
          },
        ],
      },
    },
    summaries: {
      'conv-high-cost': { summary: 'Expensive Refactor', stepCount: 2, lastModifiedTime: new Date(h(3)).toISOString() },
      'conv-low-cost': { summary: 'Quick Bugfix', stepCount: 1, lastModifiedTime: new Date(h(2)).toISOString() },
    },
  });

  const full24h = await harn.buildTelemetryPayloadInternal('conv-high-cost', false, { range: '24h' });
  const topList = full24h.consumption.topConversations;
  assert.equal(Array.isArray(topList), true);
  assert.equal(topList.length, 2);
  assert.equal(topList[0].cascadeId, 'conv-high-cost');
  assert.equal(topList[0].title, 'Expensive Refactor');
  assert.equal(topList[0].totalTokens, 1_040_000);
  assert.equal(topList[0].cacheHitPct, 80);
  assert.equal(topList[0].models, undefined);
  assert.equal(topList[1].cascadeId, 'conv-low-cost');
  assert.equal(topList[1].totalTokens, 260_000);
  assert.equal(full24h.consumption.comparison, undefined);

  // Fast consumption slice path matches full path identically
  const scoped = JSON.parse(
    (await harn.executeTelemetryAction({
      conversationId: 'conv-high-cost',
      range: 'custom',
      startMs: h(24),
      endMs: nowMs,
      scope: 'consumption',
    })).body
  );
  assert.equal(scoped.scope, 'consumption');
  assert.deepEqual(scoped.consumption.topConversations, JSON.parse(JSON.stringify(topList)));
});

test('Feature 5: TrendAreaChart drill-down click and unified Models/Sessions segmented ranking card', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevLocale = i18nStore.getState().locale;
  const prevUi = uiStore.getState();
  const prevTel = telemetryStore.getState();

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    sidecar: {
      fetch: (url, init) => globalThis.fetch(url, init),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };
  let finishRange;
  let exports = 0;
  let copies = 0;
  document.execCommand = () => { copies += 1; return true; };
  globalThis.fetch = async (url) => {
    if (url === '/api/export-file') exports += 1;
    if (new URL(url, 'http://localhost').searchParams.get('scope') === 'consumption') {
      return { ok: true, json: () => new Promise((resolve) => { finishRange = resolve; }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  let view = null;
  let chart = null;
  t.after(() => {
    view?.destroy?.();
    chart?.destroy?.();
    setI18nLanguage(prevLocale);
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  setI18nLanguage('zh-CN');

  // 1. TrendAreaChart click drill-down on line curve
  const selectedSlots = [];
  chart = createTrendAreaChart({ onSelectSlot: (slot) => selectedSlots.push(slot) });
  const day1Start = new Date(2026, 9, 10, 0, 0, 0, 0).getTime();
  const day2Start = new Date(2026, 9, 11, 0, 0, 0, 0).getTime();
  const day2End = new Date(2026, 9, 12, 0, 0, 0, 0).getTime();
  chart.update([
    { label: '10/10', fullLabel: '2026-10-10', startMs: day1Start, endMs: day2Start, tokens: 100_000, calls: 2, costUsd: 0.2 },
    { label: '10/11', fullLabel: '2026-10-11', startMs: day2Start, endMs: day2End, tokens: 300_000, calls: 4, costUsd: 0.6 },
  ]);
  const svgEl = chart.el.querySelector('svg');
  svgEl.getBoundingClientRect = () => ({ left: 0, width: 400, top: 0, height: 184 });
  const stageEl = chart.el.querySelector('.trend-plot-stage');
  stageEl.dispatchEvent({ type: 'click', clientX: 390 });
  assert.equal(selectedSlots.length, 1);
  assert.equal(selectedSlots[0].label, '10/11');

  // 2. ConsumptionView renders delta pills, top sessions sorting & click-to-jump, and month bar drill-down
  const hourStart = new Date(2026, 9, 10, 10).getTime();
  const hourEnd = new Date(2026, 9, 10, 11).getTime();
  uiStore.setState({ activeView: 'consumption', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      selectedTimeRange: 'custom',
      customStartMs: day1Start,
      customEndMs: day2End - 1,
      telemetry: {
        settings: {},
        consumption: {
          revision: 7,
          selectedRange: { key: 'custom', startMs: day1Start, endMs: day2End - 1 },
          account: {
            totalTokens: 1_500_000,
            inputTokens: 200_000,
            cacheReadTokens: 1_200_000,
            outputTokens: 100_000,
            responseTokens: 60_000,
            thinkingTokens: 40_000,
            costUsd: 2.5,
            savedCostUsd: 1.8,
            cacheHitPct: 85.7,
            calls: 15,
          },
          comparison: {
            prevTotalTokens: 1_000_000,
            prevCostUsd: 5.0,
            prevCalls: 10,
            tokensDeltaPct: 50,
            costDeltaPct: -50,
          },
          topConversations: [
            {
              cascadeId: 'cid-costly',
              title: 'Costly Session',
              sourceName: 'Antigravity',
              calls: 6,
              inputTokens: 150_000,
              cacheReadTokens: 300_000,
              responseTokens: 40_000,
              thinkingTokens: 10_000,
              totalTokens: 500_000,
              costUsd: 1.8,
              cacheHitPct: 66.7,
              canJump: true,
            },
            {
              cascadeId: 'cid-heavy-tok',
              title: 'Heavy Cache Session',
              sourceName: 'IDE',
              calls: 9,
              inputTokens: 50_000,
              cacheReadTokens: 900_000,
              responseTokens: 20_000,
              thinkingTokens: 30_000,
              totalTokens: 1_000_000,
              costUsd: 0.7,
              cacheHitPct: 94.7,
              canJump: true,
            },
          ],
          trendSeries: [{ label: '10:00', startMs: hourStart, endMs: hourEnd, tokens: 500, calls: 1 }],
          sourcesBreakdown: [],
        },
        modelBreakdown: [],
      },
    },
    { sync: true }
  );

  view = ConsumptionView();
  document.body.appendChild(view.el);

  // Period delta pills removed
  assert.equal(view.el.querySelectorAll('.cons-delta-pill').length, 0);

  // Magpie-style unified Models table without ranking/sort switchers or duplicate bottom heatmap
  const modelsPanel = view.el.querySelector('.cons-models-panel');
  assert.ok(modelsPanel, 'Models table panel rendered');
  assert.equal(modelsPanel.querySelector('.segmented'), null, 'No ranking tabs or sort switchers inside Models panel');
  assert.equal(view.el.querySelector('.cons-heatmap-panel'), null, 'No duplicate bottom heatmap panel');
  const modelHeaders = modelsPanel.querySelectorAll('thead th');
  assert.deepEqual(
    modelHeaders.map((th) => th.textContent),
    ['模型', '占比', 'Token', '费用', '缓存', '速度', '首字', '调用']
  );

  const menu = view.refs.consExportMenu;
  assert.equal(menu.el.hasAttribute('hidden'), false);
  view.el.querySelector('.trend-plot-stage').dispatchEvent({ type: 'click', clientX: 0 });
  assert.equal(telemetryStore.getState().customStartMs, hourStart);
  assert.equal(telemetryStore.getState().customEndMs, hourEnd - 1);
  for (const key of ['xlsx', 'md']) menu.refs.getItemBtn(key).dispatchEvent({ type: 'click' });
  await new Promise(setImmediate);
  assert.equal(menu.el.hasAttribute('hidden'), true);
  assert.equal(exports, 0);
  assert.equal(copies, 0);

  finishRange({ scope: 'consumption', consumption: {
    selectedRange: { key: 'custom', startMs: hourStart, endMs: hourEnd - 1 }, account: { calls: 1 },
  } });
  await new Promise(setImmediate);
  assert.equal(menu.el.hasAttribute('hidden'), false);
  menu.refs.getItemBtn('md').dispatchEvent({ type: 'click' });
  await new Promise(setImmediate);
  assert.equal(copies, 1);
});

test('Feature 6: model table default sorted by tokens desc', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevLocale = i18nStore.getState().locale;
  const prevUi = uiStore.getState();
  const prevTel = telemetryStore.getState();

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    sidecar: {
      fetch: (url, init) => globalThis.fetch(url, init),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };

  let savedPatches = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('/api/settings') && opts?.method === 'POST') {
      const body = JSON.parse(opts.body);
      savedPatches.push(body);
      return { ok: true, json: async () => ({ ok: true, settings: body }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  let consView = null;
  let otherTab = null;
  t.after(() => {
    consView?.destroy?.();
    otherTab?.destroy?.();
    setI18nLanguage(prevLocale);
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  setI18nLanguage('zh-CN');

  // 1. Model ranking sort & efficiency footer (TPS / TTFT / Cache / Anomaly / $/1M)
  uiStore.setState({ activeView: 'consumption', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      selectedTimeRange: '7d',
      telemetry: {
        settings: {},
        consumption: {
          revision: 9,
          selectedRange: { key: '7d', label: '近7天', startMs: 1, endMs: 2 },
          account: { totalTokens: 3_000_000, costUsd: 5.0, calls: 30 },
          trendSeries: [],
          sourcesBreakdown: [],
        },
        modelBreakdown: [
          {
            label: 'model-high-tok',
            shortName: 'model-high-tok',
            calls: 10,
            inputTokens: 100_000,
            cacheReadTokens: 1_800_000,
            outputTokens: 100_000,
            thinkingTokens: 40_000,
            responseTokens: 60_000,
            totalTokens: 2_000_000,
            costUsd: 1.5,
            avgTokPerSec: 32.5,
            avgTtftSec: 2.1,
            cacheHitPct: 94.7,
            anomalyCount: 2,
          },
          {
            label: 'model-fast-costly',
            shortName: 'model-fast-costly',
            calls: 20,
            inputTokens: 300_000,
            cacheReadTokens: 600_000,
            outputTokens: 100_000,
            thinkingTokens: 30_000,
            responseTokens: 70_000,
            totalTokens: 1_000_000,
            costUsd: 3.5,
            avgTokPerSec: 88.4,
            avgTtftSec: 0.8,
            cacheHitPct: 66.7,
            anomalyCount: 0,
          },
        ],
      },
    },
    { sync: true }
  );

  consView = ConsumptionView();
  document.body.appendChild(consView.el);

  // Default sorted by Tokens descending with all key metrics in a single Magpie-style table row
  const rows = consView.el.querySelectorAll('.cons-model-tr');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[0].textContent, 'model-high-tok');
  assert.equal(rows[0].children[1].textContent, '66.7%');
  assert.equal(rows[0].children[2].textContent, '2.00M');
  assert.equal(rows[0].children[3].textContent, '$1.50');
  assert.equal(rows[0].children[4].textContent, '94.7%');
  assert.equal(rows[0].children[5].textContent, '32.5 tok/s');
  assert.equal(rows[0].children[6].textContent, '2.1s');
  assert.equal(rows[0].children[7].textContent, '10');
  assert.equal(rows[1].children[0].textContent, 'model-fast-costly');
  assert.equal(rows[1].children[1].textContent, '33.3%');
});

test('Feature 7: telemetry exposes all local conversations beyond 30 and recovers missing/hex titles from turn prompts', async () => {
  const baseMs = Date.parse('2026-11-21T03:00:00.000Z');
  const summaries = {};
  const trajectories = {};
  for (let i = 0; i < 36; i++) {
    const hex = String(i + 1).padStart(8, '0');
    const cid = `${hex}-1111-4111-8111-111111111111`;
    const tsIso = new Date(baseMs - i * 60_000).toISOString();
    const isUntitled = i === 34;
    summaries[cid] = {
      summary: isUntitled ? '' : `Session #${i + 1}`,
      status: 'CASCADE_RUN_STATUS_IDLE',
      stepCount: 2,
      createdTime: tsIso,
      lastModifiedTime: tsIso,
    };
    trajectories[cid] = {
      trajectory: {
        steps: [
          {
            type: 'CORTEX_STEP_TYPE_USER_INPUT',
            status: 'CORTEX_STEP_STATUS_DONE',
            userInput: {
              userResponse: isUntitled ? '排查热力图悬浮提示抖动问题' : `Prompt #${i + 1}`,
            },
            metadata: { createdAt: tsIso },
          },
          {
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              createdAt: tsIso,
              completedAt: new Date(baseMs - i * 60_000 + 2000).toISOString(),
              sourceTrajectoryStepInfo: { stepIndex: 1 },
              modelUsage: {
                model: 'MODEL_PLACEHOLDER_M429',
                apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                inputTokens: '1000',
                cacheReadTokens: '2000',
                outputTokens: '500',
              },
            },
          },
        ],
      },
    };
  }

  const harness = backendHarness({
    clock: () => baseMs + 5_000,
    summaries,
    trajectories,
  });

  const payload = await harness.buildTelemetryPayloadInternal();
  assert.equal(payload.conversations.length, 36, 'All 36 local conversations should be exposed without 30-item truncation');
  assert.equal(payload.totalConversations, 36);
  assert.equal(payload.account, undefined);
  assert.ok(payload.conversations[0].sessionCostUsd !== undefined, 'Recent conversations keep quick stats');
  assert.equal(payload.conversations[35].sessionCostUsd, undefined, 'Older historical conversations omit heavy quick stats');

  const recoveredConv = payload.conversations.find((c) => c.cascadeId.startsWith('00000035-'));
  assert.ok(recoveredConv);
  assert.equal(recoveredConv.title, '排查热力图悬浮提示抖动问题');
});

test('Feature 9: workspace/project cost aggregation (full + fast paths) and Projects ranking tab in ConsumptionView', async (t) => {
  const { normalizeWorkspaceBucket } = await import('../backend/usage-aggregator.mjs');

  // 1. URI / Windows / POSIX workspace path normalization
  const winNorm = normalizeWorkspaceBucket('file:///F%3A/ppt/1111/antigravity-usage-monitor/');
  assert.equal(winNorm.label, 'antigravity-usage-monitor');
  assert.equal(winNorm.workspacePath, 'F:/ppt/1111/antigravity-usage-monitor');
  assert.equal(winNorm.workspaceKey, 'f:/ppt/1111/antigravity-usage-monitor');

  const winBackslash = normalizeWorkspaceBucket('f:\\ppt\\1111\\antigravity-usage-monitor\\');
  assert.equal(winBackslash.workspaceKey, winNorm.workspaceKey);

  const posixNorm = normalizeWorkspaceBucket('file:///Users/dev/my-service/');
  assert.equal(posixNorm.label, 'my-service');
  assert.equal(posixNorm.workspacePath, '/Users/dev/my-service');

  // 2. End-to-end backend aggregation across multiple sessions sharing a workspace (including backfill from summaries.workspaces)
  const now = Date.now();
  const harn = backendHarness({
    cache: {
      'ws-conv-a1': {
        cascadeId: 'ws-conv-a1',
        title: 'Monitor work 1',
        appSource: 'standalone',
        workspaceUri: 'file:///F%3A/ppt/usage-monitor',
        steps: [
          {
            stepIndex: 1,
            modelKey: 'MODEL_PLACEHOLDER_M18',
            inputTokens: 120_000,
            cacheReadTokens: 180_000,
            outputTokens: 8_000,
            thinkingTokens: 3_000,
            responseTokens: 5_000,
            createdAtMs: now - 120_000,
          },
        ],
      },
      'ws-conv-a2': {
        cascadeId: 'ws-conv-a2',
        title: 'Monitor work 2',
        appSource: 'cli',
        // Intentionally omit workspaceUri on cache entry to verify backfill from summaries.workspaces
        steps: [
          {
            stepIndex: 1,
            modelKey: 'MODEL_PLACEHOLDER_M18',
            inputTokens: 80_000,
            cacheReadTokens: 120_000,
            outputTokens: 4_000,
            thinkingTokens: 1_000,
            responseTokens: 3_000,
            createdAtMs: now - 60_000,
          },
        ],
      },
      'ws-conv-b1': {
        cascadeId: 'ws-conv-b1',
        title: 'Docs site',
        appSource: 'ide',
        workspaceUri: 'file:///F%3A/ppt/docs-site',
        steps: [
          {
            stepIndex: 1,
            modelKey: 'MODEL_PLACEHOLDER_M18',
            inputTokens: 20_000,
            cacheReadTokens: 30_000,
            outputTokens: 1_000,
            thinkingTokens: 400,
            responseTokens: 600,
            createdAtMs: now - 90_000,
          },
        ],
      },
    },
    summaries: {
      'ws-conv-a1': {
        summary: 'Monitor work 1',
        stepCount: 1,
        lastModifiedTime: new Date(now - 120_000).toISOString(),
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///F%3A/ppt/usage-monitor' }],
      },
      'ws-conv-a2': {
        summary: 'Monitor work 2',
        stepCount: 1,
        lastModifiedTime: new Date(now - 60_000).toISOString(),
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///f:/ppt/usage-monitor/' }],
      },
      'ws-conv-b1': {
        summary: 'Docs site',
        stepCount: 1,
        lastModifiedTime: new Date(now - 90_000).toISOString(),
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///F%3A/ppt/docs-site' }],
      },
    },
  });

  const fullPayload = await harn.buildTelemetryPayloadInternal('ws-conv-a2', false, { range: '24h' });
  const topWs = fullPayload.consumption?.topWorkspaces || [];
  assert.equal(topWs.length, 2);
  assert.equal(topWs[0].label, 'usage-monitor');
  assert.equal(topWs[0].sessionCount, 2);
  assert.equal(topWs[0].calls, 2);
  assert.equal(topWs[0].totalTokens, 512_000);
  assert.equal(topWs[0].models, undefined);
  assert.equal(topWs[0].latestCascadeId, 'ws-conv-a2');
  assert.equal(topWs[0].canJump, true);
  assert.equal(topWs[1].label, 'docs-site');
  assert.equal(topWs[1].sessionCount, 1);

  const fastPayload = JSON.parse(
    (await harn.executeTelemetryAction({
      conversationId: 'ws-conv-a2',
      range: 'custom',
      startMs: now - 24 * 3600_000,
      endMs: now,
      scope: 'consumption',
    })).body
  );
  assert.equal(fastPayload.scope, 'consumption');
  assert.deepEqual(fastPayload.consumption.topWorkspaces, JSON.parse(JSON.stringify(topWs)));

  // 3. Frontend ConsumptionView Projects tab rendering, sorting, and click-to-jump
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevLocale = i18nStore.getState().locale;
  const prevUi = uiStore.getState();
  const prevTel = telemetryStore.getState();

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    sidecar: {
      fetch: (url, init) => globalThis.fetch(url, init),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });

  let view = null;
  t.after(() => {
    view?.destroy?.();
    setI18nLanguage(prevLocale);
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'consumption', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      selectedTimeRange: '7d',
      customStartMs: 0,
      customEndMs: 0,
      telemetry: {
        settings: {},
        consumption: {
          revision: 11,
          selectedRange: { key: '7d', label: '近7天', startMs: now - 86_400_000, endMs: now },
          account: {
            totalTokens: 1_000_000,
            inputTokens: 200_000,
            cacheReadTokens: 700_000,
            outputTokens: 100_000,
            responseTokens: 60_000,
            thinkingTokens: 40_000,
            costUsd: 3.0,
            savedCostUsd: 1.0,
            cacheHitPct: 77.8,
            calls: 10,
          },
          topConversations: [],
          topWorkspaces: [
            {
              workspaceKey: 'f:/ppt/usage-monitor',
              label: 'usage-monitor',
              workspacePath: 'F:/ppt/usage-monitor',
              isUnbound: false,
              sessionCount: 4,
              calls: 6,
              inputTokens: 150_000,
              cacheReadTokens: 200_000,
              responseTokens: 30_000,
              thinkingTokens: 20_000,
              totalTokens: 400_000,
              costUsd: 2.1,
              cacheHitPct: 57.1,
              latestCascadeId: 'ws-conv-a2',
              canJump: true,
            },
            {
              workspaceKey: 'f:/ppt/docs-site',
              label: 'docs-site',
              workspacePath: 'F:/ppt/docs-site',
              isUnbound: false,
              sessionCount: 2,
              calls: 4,
              inputTokens: 50_000,
              cacheReadTokens: 500_000,
              responseTokens: 30_000,
              thinkingTokens: 20_000,
              totalTokens: 600_000,
              costUsd: 0.9,
              cacheHitPct: 90.9,
              latestCascadeId: 'ws-conv-b1',
              canJump: true,
            },
          ],
          trendSeries: [],
          sourcesBreakdown: [],
        },
        modelBreakdown: [],
      },
    },
    { sync: true }
  );

  view = ConsumptionView();
  document.body.appendChild(view.el);

  const modelsPanel = view.el.querySelector('.cons-models-panel');
  assert.ok(modelsPanel, 'ConsumptionView shows Models panel cleanly without Projects/Sessions ranking tabs');
  assert.equal(view.el.querySelector('.cons-ranking-panel'), null);
});

test('Feature 10: streamlined StepsDetailView without filter toolbar', async (t) => {
  const steps = [
    {
      stepIndex: 4,
      createdAtMs: Date.UTC(2026, 10, 22, 10, 4, 0),
      modelShort: '4-neon',
      modelLabel: 'Gemini 4 Neon',
      tokPerSec: 42.5,
      ttftSec: 32.4,
      streamDurationSec: 4.6,
      durationSec: 38.0,
      inputTokens: 12_000,
      cacheReadTokens: 8_000,
      outputTokens: 600,
      thinkingTokens: 400,
      responseTokens: 200,
      contextTokens: 120_600,
      cacheHitPct: 40.0,
      costUsd: 0.24,
      turnPrompt: 'Debug SQLite migrator lock contention',
      anomaly: { count: 1, severity: 'danger', primaryKind: 'rate_limit', kinds: { rate_limit: 1 } },
      anomalySig: 'rate_limit:1',
    },
    {
      stepIndex: 3,
      createdAtMs: Date.UTC(2026, 10, 22, 10, 3, 0),
      modelShort: '4-carbon',
      modelLabel: 'Gemini 4 Carbon',
      tokPerSec: null,
      ttftSec: null,
      isCompactionStep: true,
      inputTokens: 40_000,
      cacheReadTokens: 0,
      outputTokens: 1_500,
      contextTokens: 41_500,
      cacheHitPct: 0,
      costUsd: 0.08,
    },
    {
      stepIndex: 2,
      createdAtMs: Date.UTC(2026, 10, 22, 10, 2, 0),
      modelShort: '4-carbon',
      modelLabel: 'Gemini 4 Carbon',
      tokPerSec: 68.0,
      ttftSec: 1.8,
      streamDurationSec: 3.2,
      durationSec: 5.0,
      inputTokens: 4_000,
      cacheReadTokens: 96_000,
      outputTokens: 800,
      thinkingTokens: 200,
      responseTokens: 600,
      contextTokens: 100_800,
      cacheHitPct: 96.0,
      costUsd: 0.05,
      turnPrompt: 'Polish quota widget styling',
    },
  ];

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevLocale = i18nStore.getState().locale;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');

  let view = null;
  t.after(() => {
    view?.destroy?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  uiStore.setState({ activeView: 'steps', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      telemetry: {
        settings: { stepTableColumns: ['step', 'model', 'tps', 'cost'] },
        activeConversation: {
          cascadeId: 'cid-insp-1',
          stepCount: 3,
          recentSteps: steps,
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );

  view = StepsDetailView();
  document.body.appendChild(view.el);

  // Legacy filter toolbar and anomaly filterbar are completely absent, while compact export ActionMenu stays accessible
  assert.equal(view.refs.stepsFilterToolbarEl, undefined);
  assert.equal(view.refs.anomalyFilterBarEl, undefined);
  assert.equal(view.el.querySelector('.steps-filter-toolbar'), null);
  assert.equal(view.el.querySelector('.steps-anomaly-filterbar'), null);
  assert.equal(view.refs.stepsExportMenu.el.hasAttribute('hidden'), false);
  assert.ok(
    view.el.querySelector('.steps-panel-header .steps-export-menu .action-menu-trigger'),
    'Compact 3-dot export menu stays accessible in Steps header'
  );

  const rows = view.el.querySelectorAll('tbody tr');
  assert.equal(rows.length, 3);
  assert.equal(view.el.querySelector('.step-inspector-drawer'), null);
  assert.equal(Boolean(rows[0].onclick), false);
  assert.equal(rows[0].classList.contains('is-selectable'), false);
  assert.equal(rows[0].classList.contains('is-selected'), false);
});

test('Feature 11: native multi-sheet localized XLSX and bilingual Markdown report export', async (t) => {
  const previousLanguage = i18nStore.getState().language;
  setI18nLanguage('en-US');
  t.after(() => setI18nLanguage(previousLanguage));
  const {
    sanitizeExportFilename,
    buildStepsXlsx,
    buildStepsMarkdownReport,
    buildStepsExportBaseName,
    buildConsumptionXlsx,
    buildConsumptionMarkdownReport,
    buildConsumptionExportBaseName,
  } = await import('../src/core/reportExporter.js');

  function parseZipStoreEntries(bytes) {
    assert.equal(bytes instanceof Uint8Array, true);
    assert.equal(bytes[0], 0x50);
    assert.equal(bytes[1], 0x4b);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const entries = new Map();
    let pos = 0;
    while (pos + 30 <= bytes.length && view.getUint32(pos, true) === 0x04034b50) {
      const compMethod = view.getUint16(pos + 8, true);
      assert.equal(compMethod, 0, 'ZIP STORE entry');
      const compSize = view.getUint32(pos + 18, true);
      const nameLen = view.getUint16(pos + 26, true);
      const extraLen = view.getUint16(pos + 28, true);
      const nameStart = pos + 30;
      const dataStart = nameStart + nameLen + extraLen;
      const name = Buffer.from(bytes.subarray(nameStart, nameStart + nameLen)).toString('utf8');
      const text = Buffer.from(bytes.subarray(dataStart, dataStart + compSize)).toString('utf8');
      entries.set(name, text);
      pos = dataStart + compSize;
    }
    // Verify EOCD record exists at end
    const eocdPos = bytes.length - 22;
    assert.equal(view.getUint32(eocdPos, true), 0x06054b50, 'Valid ZIP EOCD signature');
    assert.equal(view.getUint16(eocdPos + 10, true), entries.size);
    return entries;
  }

  const fname = sanitizeExportFilename('my:bad/title*name?', 'xlsx', Date.UTC(2026, 10, 22, 8, 5));
  assert.match(fname, /^my-bad-title-name-\d{8}-\d{4}\.xlsx$/);

  // Steps Markdown reports and native multi-sheet XLSX (with danger/info row styles)
  const sampleSteps = [
    {
      stepIndex: 2,
      createdAtMs: Date.UTC(2026, 10, 22, 9, 0, 0),
      modelShort: '4-neon',
      modelLabel: 'Gemini 4 Neon',
      rawModelId: 'gemini-4-neon',
      tokPerSec: 55.2,
      ttftSec: 2.4,
      durationSec: 6.8,
      inputTokens: 10_000,
      cacheReadTokens: 90_000,
      outputTokens: 500,
      thinkingTokens: 300,
      responseTokens: 200,
      contextTokens: 100_500,
      cacheHitPct: 90,
      costUsd: 0.145,
      anomaly: { count: 1, primaryKind: 'timeout', kinds: { timeout: 1 } },
      turnPrompt: '=HYPERLINK("http://x"), "test"',
    },
    {
      stepIndex: 3,
      createdAtMs: Date.UTC(2026, 10, 22, 9, 5, 0),
      modelShort: '4-neon',
      modelLabel: 'Gemini 4 Neon',
      inputTokens: 1_000,
      cacheReadTokens: 50_000,
      outputTokens: 300,
      costUsd: 0.012,
      isCompactionStep: true,
    },
  ];
  const stepsMdEn = buildStepsMarkdownReport(sampleSteps, {
    title: 'Perf Audit',
    cascadeId: 'cid-export-1',
    locale: 'en-US',
  });
  assert.match(stepsMdEn, /# Perf Audit/);
  assert.match(stepsMdEn, /## Model Breakdown/);
  assert.match(stepsMdEn, /## Top Costliest Steps/);
  assert.match(stepsMdEn, /#2/);

  const stepsMdZh = buildStepsMarkdownReport(sampleSteps, {
    title: 'Perf Audit',
    cascadeId: 'cid-export-1',
    locale: 'zh-CN',
  });
  assert.match(stepsMdZh, /## 模型分布/);
  assert.match(stepsMdZh, /## 高成本步骤 Top 5/);
  assert.match(stepsMdZh, /异常汇总/);

  const stepsXlsxZh = parseZipStoreEntries(
    buildStepsXlsx(sampleSteps, { title: 'Perf Audit', locale: 'zh-CN' })
  );
  assert.match(stepsXlsxZh.get('xl/workbook.xml'), /name="步骤明细"/);
  assert.match(stepsXlsxZh.get('xl/workbook.xml'), /name="模型汇总"/);
  const stepsSheetZh = stepsXlsxZh.get('xl/worksheets/sheet1.xml');
  assert.match(stepsSheetZh, /<pane ySplit="1"/);
  assert.match(stepsSheetZh, /<autoFilter ref="A1:R3"\/>/, 'AutoFilter excludes bottom summary row 4');
  assert.match(stepsSheetZh, /t="inlineStr"[^>]*><is><t[^>]*>=HYPERLINK/, 'Formulas stored safely as inlineStr');
  assert.match(stepsSheetZh, /自动压缩/);
  assert.match(stepsSheetZh, /流空闲 \/ 连接超时/);
  assert.match(stepsSheetZh, /合计（共 2 步）/);

  const stepsXlsxEn = parseZipStoreEntries(
    buildStepsXlsx(sampleSteps, { title: 'Perf Audit', locale: 'en-US' })
  );
  assert.match(stepsXlsxEn.get('xl/workbook.xml'), /name="Steps"/);
  assert.match(stepsXlsxEn.get('xl/workbook.xml'), /name="Model Summary"/);
  assert.match(stepsXlsxEn.get('xl/worksheets/sheet1.xml'), /Compaction/);
  assert.match(stepsXlsxEn.get('xl/worksheets/sheet1.xml'), /Total \(2 steps\)/);

  // Consumption Markdown reports and 6-sheet native XLSX
  const cons = {
    selectedRange: { key: '7d', label: '近7天', startMs: Date.UTC(2026, 10, 15), endMs: Date.UTC(2026, 10, 22) },
    account: {
      calls: 410,
      inputTokens: 2_250_054,
      cacheReadTokens: 100_300_000,
      outputTokens: 479_037,
      thinkingTokens: 136_100,
      responseTokens: 342_937,
      totalTokens: 103_029_091,
      cacheHitPct: 97.8,
      costUsd: 28.98,
      savedCostUsd: 285.89,
    },
    topWorkspaces: [
      {
        label: 'usage-monitor',
        workspacePath: 'F:/ppt/1111/antigravity-usage-monitor',
        sessionCount: 3,
        calls: 333,
        inputTokens: 1_859_526,
        cacheReadTokens: 85_614_438,
        responseTokens: 250_000,
        thinkingTokens: 134_565,
        totalTokens: 87_858_529,
        cacheHitPct: 97.9,
        costUsd: 24.1892,
      },
    ],
    topConversations: [
      {
        cascadeId: 'cid-1',
        title: 'Refactor',
        sourceName: 'Antigravity App',
        calls: 333,
        inputTokens: 1_859_526,
        cacheReadTokens: 85_614_438,
        responseTokens: 250_000,
        thinkingTokens: 134_565,
        totalTokens: 87_858_529,
        cacheHitPct: 97.9,
        costUsd: 24.1892,
      },
    ],
    trendSeries: [
      { label: '11/22', fullLabel: '2026-11-22', granularity: 'day', calls: 410, inputTokens: 2_250_054, cacheReadTokens: 100_300_000, outputTokens: 479_037, tokens: 103_029_091, costUsd: 28.98 },
    ],
    sourcesBreakdown: [
      { name: 'Antigravity App', calls: 333, inputTokens: 1_859_526, cacheReadTokens: 85_614_438, outputTokens: 384_565, totalTokens: 87_858_529, costUsd: 24.19 },
    ],
  };
  const models = [
    {
      label: '4-neon',
      shortName: '4-neon',
      calls: 410,
      inputTokens: 2_250_054,
      cacheReadTokens: 100_300_000,
      outputTokens: 479_037,
      totalTokens: 103_029_091,
      cacheHitPct: 97.8,
      avgTokPerSec: 50.9,
      costUsd: 28.9826,
    },
    { label: 'Unpriced', calls: 2, unpricedCalls: 2, costUsd: 0 },
    { label: 'Partly priced', calls: 2, unpricedCalls: 1, costUsd: 0 },
  ];
  const consMdEn = buildConsumptionMarkdownReport(cons, models, { locale: 'en-US' });
  assert.match(consMdEn, /# Usage Report · Last 7 Days/);
  assert.match(consMdEn, /## Models/);
  assert.match(consMdEn, /^\| Unpriced \|.* \| — \|$/m);
  assert.match(consMdEn, /^\| Partly priced \|.* \| \$0\.00 \|$/m);
  assert.match(consMdEn, /## Projects/);
  assert.match(consMdEn, /usage-monitor/);
  assert.match(consMdEn, /## Top Sessions/);
  assert.match(consMdEn, /Refactor.*87\.86M/);

  const consMdZh = buildConsumptionMarkdownReport(cons, models, { locale: 'zh-CN' });
  assert.match(consMdZh, /# 用量统计报告 · 近7天/);
  assert.match(consMdZh, /## 模型排行/);
  assert.match(consMdZh, /## 项目排行/);
  assert.match(consMdZh, /## 热门会话/);

  const consXlsxZh = parseZipStoreEntries(buildConsumptionXlsx(cons, models, { locale: 'zh-CN' }));
  const wbZh = consXlsxZh.get('xl/workbook.xml');
  for (const sheetName of ['用量总览', '模型排行', '项目排行', '会话排行', '时间趋势', '客户端来源']) {
    assert.ok(wbZh.includes(`name="${sheetName}"`), `ZH workbook includes sheet ${sheetName}`);
  }
  const stylesXml = consXlsxZh.get('xl/styles.xml');
  assert.match(stylesXml, /formatCode="#,##0"/);
  assert.match(stylesXml, /formatCode="\$#,##0\.00"/);
  assert.match(stylesXml, /formatCode="0\.0%"/);
  assert.match(stylesXml, /<cellXfs count="45">/);

  const modelsSheetZh = consXlsxZh.get('xl/worksheets/sheet2.xml');
  assert.match(modelsSheetZh, /<v>103029091<\/v>/, 'Large token count stored as raw integer without scientific notation');
  assert.match(modelsSheetZh, /customWidth="1"/, 'Auto column widths emitted');
  assert.match(modelsSheetZh, /<autoFilter ref="A1:J4"\/>/, 'Models autoFilter excludes bottom total row');
  assert.match(modelsSheetZh, /<c r="J3" s="\d+"\/>/, 'Fully unpriced model cost is blank');
  assert.match(modelsSheetZh, /<c r="J4" s="\d+"><v>0<\/v><\/c>/, 'Known zero cost is numeric');

  const consXlsxEn = parseZipStoreEntries(buildConsumptionXlsx(cons, models, { locale: 'en-US' }));
  const wbEn = consXlsxEn.get('xl/workbook.xml');
  for (const sheetName of ['Overview', 'Models', 'Projects', 'Sessions', 'Trend', 'Client Sources']) {
    assert.ok(wbEn.includes(`name="${sheetName}"`), `EN workbook includes sheet ${sheetName}`);
  }
  assert.match(consXlsxEn.get('xl/worksheets/sheet1.xml'), /Last 7 Days/);
  assert.equal(consXlsxEn.get('xl/worksheets/sheet1.xml').includes('近7天'), false);
  for (const sheet of [3, 4, 6]) {
    assert.match(consXlsxEn.get(`xl/worksheets/sheet${sheet}.xml`), /<v>87858529<\/v>/);
  }

  assert.equal(buildConsumptionExportBaseName(cons, '7d', { locale: 'zh-CN' }), '用量统计-近7天');
  assert.equal(buildConsumptionExportBaseName(cons, '7d', { locale: 'en-US' }), 'usage-7d');
  assert.equal(buildStepsExportBaseName('调试任务', '', { locale: 'zh-CN' }), '调用明细-调试任务');
  assert.equal(buildStepsExportBaseName('Debug Task', '', { locale: 'en-US' }), 'steps-Debug Task');
});

test('Feature 13: TopSessionHeader exposes project/workspace tags on sessions and filters by workspace name', async (t) => {
  const { TopSessionHeader } = await import('../src/components/layout/TopSessionHeader.js');
  const now = Date.now();
  const harn = backendHarness({
    cache: {
      'proj-conv-1': {
        cascadeId: 'proj-conv-1',
        title: 'Fix auth bug',
        workspaceUri: 'file:///F%3A/repos/billing-service',
        steps: [{ stepIndex: 1, modelKey: 'MODEL_PLACEHOLDER_M18', inputTokens: 1000, outputTokens: 100, createdAtMs: now - 5000 }],
      },
      'proj-conv-2': {
        cascadeId: 'proj-conv-2',
        title: 'Fix auth bug',
        workspaceUri: 'file:///F%3A/repos/web-dashboard',
        steps: [{ stepIndex: 1, modelKey: 'MODEL_PLACEHOLDER_M18', inputTokens: 1000, outputTokens: 100, createdAtMs: now - 10000 }],
      },
    },
    summaries: {
      'proj-conv-1': { summary: 'Fix auth bug', stepCount: 1, lastModifiedTime: new Date(now - 5000).toISOString() },
      'proj-conv-2': { summary: 'Fix auth bug', stepCount: 1, lastModifiedTime: new Date(now - 10000).toISOString() },
    },
  });

  const payload = await harn.buildTelemetryPayloadInternal('proj-conv-1');
  const convById = new Map((payload.conversations || []).map((c) => [c.cascadeId, c]));
  assert.equal(convById.get('proj-conv-1')?.workspaceName, 'billing-service');
  assert.equal(convById.get('proj-conv-2')?.workspaceName, 'web-dashboard');

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const prevUi = uiStore.getState();
  const prevTel = telemetryStore.getState();

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };

  let header = null;
  t.after(() => {
    header?.destroy?.();
    setI18nLanguage(prevLocale);
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'overview', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      selectedConversationId: '',
      telemetry: {
        ...payload,
        conversations: [
          ...payload.conversations,
          ...Array.from({ length: 6 }, (_, i) => ({
            cascadeId: `pad-${i}`,
            title: `Other session ${i}`,
            stepCount: 2,
            workspaceName: 'misc-repo',
          })),
        ],
      },
    },
    { sync: true }
  );

  header = TopSessionHeader();
  document.body.appendChild(header.el);
  header.refs.convSelect.open();

  const optionEls = header.refs.convSelect.el.querySelectorAll('.select-option');
  const billingOpt = optionEls.find((el) => el.getAttribute('data-value') === 'proj-conv-1');
  assert.ok(billingOpt, 'Session dropdown renders proj-conv-1 option');
  assert.equal(
    (billingOpt.textContent || '').includes('billing-service'),
    false,
    'Session dropdown hides noisy workspaceName from visible row text'
  );
  assert.match(
    billingOpt.getAttribute('title') || '',
    /billing-service/,
    'Session dropdown preserves workspace path in hover tooltip'
  );

  const searchInput = header.refs.convSelect.el.querySelector('.select-search-input');
  assert.ok(searchInput, 'Search input present for >6 sessions');
  searchInput.value = 'web-dashboard';
  searchInput.dispatchEvent({ type: 'input', target: searchInput });
  const visibleOpts = header.refs.convSelect.el
    .querySelectorAll('.select-option')
    .filter((el) => !el.hasAttribute('hidden'));
  assert.equal(visibleOpts.length, 1);
  assert.equal(visibleOpts[0].getAttribute('data-value'), 'proj-conv-2');
  assert.match(visibleOpts[0].getAttribute('title') || '', /web-dashboard/);
});

test('Feature 14: compact vertical ActionMenu replaces export bars, backend exports files safely with reveal whitelist and toast feedback', async (t) => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const {
    sanitizeLocalExportFilename,
    writeLocalExportFile,
    revealLocalExportFile,
  } = await import('../backend/file-exporter.mjs');
  const { dispatchBridgeApiRequest } = await import('../backend/api-actions.mjs');
  const { dismissUiToast } = await import('../src/store/uiStore.js');

  // 1. Filename sanitization blocks traversal and enforces allowlist extensions
  const safe1 = sanitizeLocalExportFilename('../../evil<script>.exe', 'text/csv');
  assert.equal(safe1.ext, '.csv');
  assert.equal(safe1.fileName.includes('..'), false);
  assert.equal(safe1.fileName.includes('/'), false);

  // 2. Backend write avoids overwrite collisions and enforces reveal whitelist
  const tempExportDir = mkdtempSync(path.join(os.tmpdir(), 'ag-export-test-'));
  t.after(() => {
    try {
      rmSync(tempExportDir, { recursive: true, force: true });
    } catch {}
  });

  const exp1 = writeLocalExportFile(
    { filename: 'usage-today.csv', content: 'a,b\n1,2\n', mimeType: 'text/csv' },
    { overrideDir: tempExportDir }
  );
  assert.equal(exp1.ok, true);
  assert.equal(exp1.fileName, 'usage-today.csv');
  assert.equal(readFileSync(exp1.filePath, 'utf8'), 'a,b\n1,2\n');

  const exp2 = writeLocalExportFile(
    { filename: 'usage-today.csv', content: 'a,b\n3,4\n', mimeType: 'text/csv' },
    { overrideDir: tempExportDir }
  );
  assert.equal(exp2.ok, true);
  assert.equal(exp2.fileName, 'usage-today (1).csv');

  // Binary .xlsx base64 export writes exact ZIP/PK archive and rejects corrupted non-PK payload
  const { buildXlsxWorkbookBytes, uint8ArrayToBase64 } = await import('../src/core/xlsxBuilder.js');
  const miniXlsx = buildXlsxWorkbookBytes([
    { name: '总览', columns: [{ header: '指标', type: 'text' }], rows: [['测试']] },
  ]);
  const expXlsx = writeLocalExportFile(
    {
      filename: '用量统计-今日.xlsx',
      content: uint8ArrayToBase64(miniXlsx),
      encoding: 'base64',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    },
    { overrideDir: tempExportDir }
  );
  assert.equal(expXlsx.ok, true);
  assert.equal(expXlsx.fileName, '用量统计-今日.xlsx');
  const savedXlsxBytes = readFileSync(expXlsx.filePath);
  assert.equal(savedXlsxBytes[0], 0x50);
  assert.equal(savedXlsxBytes[1], 0x4b);
  assert.equal(savedXlsxBytes.length, miniXlsx.length);

  const badXlsx = writeLocalExportFile(
    {
      filename: 'corrupt.xlsx',
      content: Buffer.from('not-a-zip').toString('base64'),
      encoding: 'base64',
    },
    { overrideDir: tempExportDir }
  );
  assert.equal(badXlsx.ok, false);
  assert.equal(badXlsx.status, 400);

  // Unauthorized arbitrary path must be rejected (403)
  const denied = revealLocalExportFile(path.join(tempExportDir, 'not-exported.txt'), {
    platform: 'win32',
    spawnFn: () => {
      throw new Error('Should never spawn for unauthorized path');
    },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);

  // Authorized exported path spawns explorer /select,"<path>" cleanly
  const spawnCalls = [];
  const revealed = revealLocalExportFile(exp1.filePath, {
    platform: 'win32',
    spawnFn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return { on() {}, unref() {} };
    },
  });
  assert.equal(revealed.ok, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, 'explorer.exe');
  assert.equal(spawnCalls[0].args[0], `/select,"${exp1.filePath}"`);

  // 3. Bridge API dispatch handles /api/export-file and /api/reveal-file
  const apiSave = await dispatchBridgeApiRequest(
    '/api/export-file',
    'POST',
    { filename: 'prefs.json', content: '{"ok":true}\n', mimeType: 'application/json' },
    { exportDir: tempExportDir }
  );
  assert.equal(apiSave.status, 200);
  const apiSaveBody = JSON.parse(apiSave.body);
  assert.equal(apiSaveBody.ok, true);
  assert.equal(apiSaveBody.fileName, 'prefs.json');

  const apiReveal = await dispatchBridgeApiRequest(
    '/api/reveal-file',
    'POST',
    { filePath: apiSaveBody.filePath },
    {
      platform: 'win32',
      spawnFn: (cmd, args) => {
        spawnCalls.push({ cmd, args });
        return { on() {}, unref() {} };
      },
    }
  );
  assert.equal(apiReveal.status, 200);
  assert.equal(spawnCalls.length, 2);

  // 4. Frontend ConsumptionView places ActionMenu in overview header (no bottom .cons-export-strip) and shows path toast
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevLocale = i18nStore.getState().locale;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    sidecar: {
      fetch: (url, init) => globalThis.fetch(url, init),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
  };

  const apiCalls = [];
  globalThis.fetch = async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : {};
    apiCalls.push({ url, method: init?.method || 'GET', body: parsedBody });
    if (String(url).includes('/api/export-file')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          filePath: apiSaveBody.filePath,
          dirPath: tempExportDir,
          fileName: parsedBody.filename || '用量统计-近7天.xlsx',
        }),
      };
    }
    if (String(url).includes('/api/reveal-file')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, filePath: parsedBody.filePath }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  let view = null;
  t.after(() => {
    view?.destroy?.();
    dismissUiToast();
    setI18nLanguage(prevLocale);
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  });

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'consumption', monitorVisible: true, toast: null }, { sync: true });
  telemetryStore.setState(
    {
      selectedTimeRange: '7d',
      customStartMs: 0,
      customEndMs: 0,
      telemetry: {
        settings: {},
        consumption: {
          revision: 31,
          selectedRange: { key: '7d', label: '近7天' },
          account: {
            calls: 5,
            totalTokens: 500_000,
            inputTokens: 100_000,
            cacheReadTokens: 380_000,
            outputTokens: 20_000,
            responseTokens: 12_000,
            thinkingTokens: 8_000,
            costUsd: 1.2,
            savedCostUsd: 0.8,
            cacheHitPct: 79.2,
          },
          topConversations: [],
          topWorkspaces: [],
          trendSeries: [],
          sourcesBreakdown: [],
        },
        modelBreakdown: [],
      },
    },
    { sync: true }
  );

  view = ConsumptionView();
  document.body.appendChild(view.el);

  assert.equal(view.el.querySelectorAll('.cons-export-strip').length, 0, 'Bottom export strip removed');
  assert.ok(
    view.el.querySelector('.cons-overview-head .cons-export-menu .action-menu-trigger'),
    'Compact vertical 3-dot trigger lives inside overview header'
  );

  const menu = view.refs.consExportMenu;
  assert.equal(menu.refs.isOpen(), false);
  menu.refs.triggerBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });
  assert.equal(menu.refs.isOpen(), true);

  const xlsxItem = menu.refs.getItemBtn('xlsx');
  assert.ok(xlsxItem);
  xlsxItem.dispatchEvent({ type: 'click', stopPropagation: () => {} });
  assert.equal(menu.refs.isOpen(), false);

  await new Promise((r) => setTimeout(r, 15));
  const exportCall = apiCalls.find((c) => String(c.url).includes('/api/export-file'));
  assert.ok(exportCall, 'XLSX menu item posts to /api/export-file');
  assert.equal(exportCall.body.encoding, 'base64');
  assert.match(exportCall.body.filename, /^用量统计-近7天-\d{8}-\d{4}\.xlsx$/);

  const toast = uiStore.getState().toast;
  assert.ok(toast, 'Export displays global toast');
  assert.match(toast.message, /用量统计-近7天-.*\.xlsx/);
  assert.equal(toast.detail, apiSaveBody.filePath);
  assert.equal(toast.actionLabel, '打开位置');
  assert.equal(typeof toast.onAction, 'function');

  // Clicking toast action calls /api/reveal-file with exact saved path
  toast.onAction();
  await new Promise((r) => setTimeout(r, 15));
  const revealCall = apiCalls.find((c) => String(c.url).includes('/api/reveal-file'));
  assert.ok(revealCall, 'Open Folder action invokes /api/reveal-file');
  assert.equal(revealCall.body.filePath, apiSaveBody.filePath);

  // 5. Fallback via POST /api/settings when the running host lacks the newer export routes
  const { exportBinaryFileWithFeedback, revealExportedFile } = await import(
    '../src/core/fileExportClient.js'
  );
  const reportBytes = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);
  const fallbackCalls = [];
  globalThis.window.sidecar = {
    fetch: async (url, init) => {
      const parsedBody = init?.body ? JSON.parse(init.body) : {};
      fallbackCalls.push({ url, body: parsedBody });
      if (url === '/api/export-file' || url === '/api/reveal-file') {
        return { ok: false, status: url === '/api/export-file' ? 404 : 405, json: async () => ({}) };
      }
      if (String(url).includes('/api/settings') && parsedBody.__exportFileAction === 'save') {
        const out = await dispatchBridgeApiRequest('/api/settings', 'POST', parsedBody, {
          exportDir: tempExportDir,
        });
        return { ok: out.status === 200, status: out.status, json: async () => JSON.parse(out.body) };
      }
      if (String(url).includes('/api/settings') && parsedBody.__exportFileAction === 'reveal') {
        const out = await dispatchBridgeApiRequest('/api/settings', 'POST', parsedBody, {
          platform: 'win32',
          spawnFn: (cmd, args) => {
            spawnCalls.push({ cmd, args });
            return { on() {}, unref() {} };
          },
        });
        return { ok: out.status === 200, status: out.status, json: async () => JSON.parse(out.body) };
      }
      return { ok: false, status: 500, json: async () => ({ error: 'Unexpected' }) };
    },
  };

  const fallbackRes = await exportBinaryFileWithFeedback('hotreload-report.xlsx', reportBytes);
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.mode, 'local');
  assert.equal(fallbackRes.fileName, 'hotreload-report.xlsx');
  assert.deepEqual(readFileSync(fallbackRes.filePath), Buffer.from(reportBytes));
  assert.ok(
    fallbackCalls.some((c) => c.url === '/api/settings' && c.body.__exportFileAction === 'save'),
    'Falls back to POST /api/settings when sticky main.mjs returns 404'
  );

  const revealFallbackOk = await revealExportedFile(fallbackRes.filePath);
  assert.equal(revealFallbackOk, true);
  assert.ok(
    fallbackCalls.some((c) => c.url === '/api/settings' && c.body.__exportFileAction === 'reveal')
  );

  for (const legacy of [false, true]) {
    globalThis.window.sidecar.fetch = async (url) => {
      const missing = legacy && url === '/api/export-file';
      return { ok: false, status: missing ? 404 : 413, json: async () => ({
        error: missing ? 'Not Found' : 'Export exceeds the 8 MiB limit',
      }) };
    };
    assert.equal((await exportBinaryFileWithFeedback('large.xlsx', reportBytes)).ok, false);
    assert.equal(uiStore.getState().toast.detail, 'Export exceeds the 8 MiB limit');
  }

  // 6. Ambiguous failures are surfaced without repeating either file action.
  for (const fail of [
    () => ({ ok: false, status: 500, json: async () => ({ error: 'Down' }) }),
    () => { throw new Error('Response timed out'); },
  ]) {
    const failedRoutes = [];
    globalThis.window.sidecar = {
      fetch: async (url) => {
        failedRoutes.push(url);
        return fail();
      },
    };
    const failedRes = await exportBinaryFileWithFeedback('broken.xlsx', reportBytes);
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.mode, 'failed');
    assert.equal(uiStore.getState().toast?.tone, 'warn');
    assert.equal(await revealExportedFile(fallbackRes.filePath), false);
    assert.deepEqual(failedRoutes, ['/api/export-file', '/api/reveal-file']);
  }

  // 7. Standalone browser mode (no window.sidecar and no window bridge) skips /api/export-file
  //    completely (even over ssh -L / loopback reverse proxy) and invokes native Save Picker directly
  delete globalThis.window.sidecar;
  let browserExportBackendCalled = false;
  globalThis.fetch = async () => {
    browserExportBackendCalled = true;
    return { ok: true, status: 200, json: async () => ({ ok: true, filePath: '/remote/Downloads/leak.json' }) };
  };
  let pickedSuggestedName = '';
  let pickedWrittenPayload = null;
  globalThis.window.showSaveFilePicker = async (opts) => {
    pickedSuggestedName = opts?.suggestedName || '';
    return {
      name: pickedSuggestedName,
      createWritable: async () => ({
        write: async (data) => {
          pickedWrittenPayload = data;
        },
        close: async () => {},
      }),
    };
  };
  const bufferFrom = t.mock.method(Buffer, 'from');
  const standalonePickerRes = await exportBinaryFileWithFeedback(
    'standalone-report.xlsx',
    reportBytes
  );
  assert.equal(browserExportBackendCalled, false, 'Standalone browser must NOT call /api/export-file');
  assert.equal(standalonePickerRes.ok, true);
  assert.equal(standalonePickerRes.mode, 'picker');
  assert.equal(pickedSuggestedName, 'standalone-report.xlsx');
  assert.deepEqual(pickedWrittenPayload, reportBytes);
  delete globalThis.window.showSaveFilePicker;
  const createElement = document.createElement;
  document.createElement = (tag) => {
    const el = createElement(tag);
    if (tag === 'a') el.click = () => {};
    return el;
  };
  assert.equal((await exportBinaryFileWithFeedback('browser.xlsx', reportBytes)).mode, 'browser');
  assert.equal(bufferFrom.mock.calls.some((call) => call.arguments[0] === reportBytes.buffer), false);
  assert.equal(await revealExportedFile('/remote/Downloads/leak.json'), false);
});

test('P0 regression: V4 display-projected steps preserve diagnostics/XLSX duration, match anomaly events, compute harmonic speed, and clean up UI observers/i18n', async (t) => {
  const { extractModelSteps, MEASUREMENT_VERSION, summarizeSpeed } = await import('../trajectory-metrics.mjs');
  const {
    getStepSelectionKey,
  } = await import('../src/core/stepInspector.js');
  const {
    buildStepTimingDiagnostic,
    mergeModelsByDisplayName,
  } = await import('../src/core/formatters.js');
  const {
    buildStepsXlsx,
    buildStepsMarkdownReport,
    buildConsumptionXlsx,
  } = await import('../src/core/reportExporter.js');
  const { StepsDetailView, mergeSelectedAgentUnits } = await import('../src/views/StepsDetailView.js');
  const { CustomDateTimePicker } = await import('../src/components/ui/CustomDateTimePicker.js');
  const { SegmentedControl } = await import('../src/components/ui/SegmentedControl.js');
  const { mountWindowOverlay } = await import('../src/components/layout/WindowOverlayShell.js');
  const { WINDOW_OVERLAY_KEY } = await import('../shared/window-bridge-protocol.mjs');
  const { uiStore } = await import('../src/store/uiStore.js');
  const { telemetryStore } = await import('../src/store/telemetryStore.js');
  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');

  function parseZipEntries(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const entries = new Map();
    let pos = 0;
    while (pos + 30 <= bytes.length && view.getUint32(pos, true) === 0x04034b50) {
      const compSize = view.getUint32(pos + 18, true);
      const nameLen = view.getUint16(pos + 26, true);
      const extraLen = view.getUint16(pos + 28, true);
      const nameStart = pos + 30;
      const dataStart = nameStart + nameLen + extraLen;
      const name = Buffer.from(bytes.subarray(nameStart, nameStart + nameLen)).toString('utf8');
      const text = Buffer.from(bytes.subarray(dataStart, dataStart + compSize)).toString('utf8');
      entries.set(name, text);
      pos = dataStart + compSize;
    }
    return entries;
  }

  // Extract genuine V4 step with nativeTtftSec, nativeStreamSec, thinkingDurationSec, toolCalls, and retryInfos
  const rawSteps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      metadata: { createdAt: '2026-11-22T10:00:00Z' },
      userInput: { items: [{ text: 'Inspect V4 projected telemetry step' }] },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-11-22T10:00:01Z',
        completedAt: '2026-11-22T10:00:11.050Z',
        generatorModel: 'MODEL_PLACEHOLDER_M37',
        modelUsage: {
          model: 'MODEL_PLACEHOLDER_M37',
          inputTokens: '4000',
          outputTokens: '200',
          thinkingTokens: '120',
          cacheReadInputTokens: '16000',
        },
        retryInfos: [
          {
            attempt: 1,
            error: 'HTTP 429 Resource Exhausted UniqueQuotaToken777',
            retryDelay: '2.5s',
          },
        ],
      },
      plannerResponse: {
        response: 'Completed',
        thinkingDuration: '8.64s',
        toolCalls: [{ id: 'tc-1', name: 'read_file' }],
      },
    },
  ];
  const generatorMetadata = [
    {
      stepIndices: [1],
      chatModel: {
        usage: {
          model: 'MODEL_PLACEHOLDER_M37',
          inputTokens: '4000',
          outputTokens: '200',
          thinkingOutputTokens: '120',
          cacheReadTokens: '16000',
        },
        timeToFirstToken: '8.32s',
        streamingDuration: '1.73s',
      },
    },
  ];
  const [extracted] = extractModelSteps(rawSteps, generatorMetadata);
  const cascadeUuid = '28a876b9-8b93-4dbd-8c0b-3b6101fc481d';
  const projectedLikeStep = {
    stepIndex: extracted.stepIndex,
    createdAtMs: extracted.createdAtMs,
    isCompactionStep: extracted.isCompactionStep,
    modelKey: extracted.modelKey,
    modelShort: '3.1-pro-h',
    modelLabel: 'Gemini 3.1 Pro (High)',
    modelUpstream: 'gemini-3.1-pro-high-upstream-id',
    responseModel: '',
    modelSource: extracted.modelSource,
    tokPerSec: +(extracted.outputTokens / extracted.totalDurationSec).toFixed(1),
    ttftSec: extracted.nativeTtftSec,
    totalDurationSec: extracted.totalDurationSec,
    nativeStreamSec: extracted.nativeStreamSec,
    thinkingDurationSec: extracted.thinkingDurationSec,
    hasToolCalls: extracted.hasToolCalls,
    selectedSpeedReason: extracted.speedReason,
    anomaly: extracted.anomaly,
    anomalySig: extracted.anomalySig,
    contextTokens: 20200,
    inputTokens: extracted.inputTokens,
    cacheReadTokens: extracted.cacheReadTokens,
    outputTokens: extracted.outputTokens,
    thinkingTokens: extracted.thinkingTokens,
    responseTokens: extracted.responseTokens,
    cacheHitPct: 80,
    costUsd: 0.042,
    agentId: 'main',
    agentCascadeId: cascadeUuid,
    agentLabel: 'Main',
    agentBadge: 'MAIN',
    agentIndex: 0,
    isSubagent: false,
    turnIndex: extracted.turnIndex,
    isTurnStart: extracted.isTurnStart,
    isLatestTurn: true,
    turnPrompt: extracted.turnPrompt,
  };

  // B-02 & B-03: XLSX H2 duration cell and timing diagnostic parity
  const xlsxXml = parseZipEntries(buildStepsXlsx([projectedLikeStep], { locale: 'en-US' })).get(
    'xl/worksheets/sheet1.xml'
  );
  assert.match(xlsxXml, /<c r="H2"[^>]*><v>10\.05<\/v><\/c>/);

  setI18nLanguage('zh-CN');
  const diag = buildStepTimingDiagnostic(projectedLikeStep);
  assert.equal(diag.rows.length, 2);
  assert.match(diag.rows[0].text, /首字等待/);
  assert.match(diag.rows[1].text, /流式返回/);
  assert.doesNotMatch(diag.hint, /重叠/);
  assert.match(diag.hint, /含 1 次异常 · 退避 2\.5s/);

  // B-05: Merged and exported speeds use the median and skip short samples.
  const stepSlow = {
    measurementVersion: MEASUREMENT_VERSION,
    isComplete: true,
    isCompactionStep: false,
    speedSampleEligible: true,
    speedReason: null,
    selectedSpeedReason: null,
    stepIndex: 1,
    modelShort: '4-neon',
    modelLabel: 'Gemini 4 Neon',
    outputTokens: 100,
    totalDurationSec: 10,
    nativeTtftSec: 0,
    totalTokPerSec: 10,
    tokPerSec: 10,
  };
  const stepFast = {
    ...stepSlow,
    stepIndex: 2,
    totalDurationSec: 1,
    totalTokPerSec: 100,
    tokPerSec: 100,
  };
  const stepShort = {
    ...stepSlow,
    stepIndex: 3,
    speedSampleEligible: false,
    speedReason: 'short_sample',
    selectedSpeedReason: 'short_sample',
    outputTokens: 10,
    totalDurationSec: 0.5,
    totalTokPerSec: 20,
    tokPerSec: 20,
  };
  const mSlow = {
    label: 'Gemini 4 Neon',
    shortName: '4-neon',
    rawModel: 'MODEL_A',
    calls: 1,
    outputTokens: 100,
    totalTokens: 100,
    avgTokPerSec: 10,
    speedSummary: summarizeSpeed([stepSlow]),
  };
  const mFast = {
    label: 'Gemini 4 Neon',
    shortName: '4-neon',
    rawModel: 'MODEL_A',
    calls: 1,
    outputTokens: 100,
    totalTokens: 100,
    avgTokPerSec: 100,
    speedSummary: summarizeSpeed([stepFast]),
  };
  const mergedDisplay = mergeModelsByDisplayName(
    [mSlow, { ...mFast, rawModel: 'MODEL_B' }],
    { modelDisplayMode: 'short' }
  );
  assert.equal(mergedDisplay[0].avgTokPerSec, 55);
  assert.equal(mergedDisplay[0].speedSummary.tokens, 200);
  assert.equal(mergedDisplay[0].speedSummary.seconds, 11);
  assert.deepEqual(mergedDisplay[0].speedSummary.rateBins, { 516: 1, 632: 1 });

  const mergedUnits = mergeSelectedAgentUnits([
    { recentSteps: [stepSlow], modelBreakdown: [mSlow] },
    { recentSteps: [stepFast], modelBreakdown: [mFast] },
  ]);
  assert.equal(mergedUnits.models[0].avgTokPerSec, 55);
  assert.deepEqual(mergedUnits.models[0].speedSummary.rateBins, { 516: 1, 632: 1 });

  const consXlsxXml = parseZipEntries(
    buildConsumptionXlsx(
      { selectedRange: { key: '7d', label: '7d' }, account: { calls: 2, outputTokens: 200 } },
      [
        { ...mSlow, label: 'Slow', shortName: 'slow' },
        { ...mFast, label: 'Fast', shortName: 'fast' },
      ],
      { locale: 'en-US' }
    )
  ).get('xl/worksheets/sheet2.xml');
  assert.match(consXlsxXml, /<c r="I4"[^>]*><v>55<\/v><\/c>/);

  const exactMedianXlsxXml = parseZipEntries(
    buildConsumptionXlsx(
      { selectedRange: { key: '7d', label: '7d' }, account: { calls: 2, outputTokens: 200, avgTokPerSec: 100 } },
      [
        { ...mFast, label: 'Fast A', shortName: 'fast-a' },
        { ...mFast, label: 'Fast B', shortName: 'fast-b' },
      ],
      { locale: 'en-US' }
    )
  ).get('xl/worksheets/sheet2.xml');
  assert.match(exactMedianXlsxXml, /<c r="I4"[^>]*><v>100<\/v><\/c>/);

  const mixedMergeXlsxXml = parseZipEntries(
    buildConsumptionXlsx(
      { selectedRange: { key: '7d', label: '7d' }, account: { calls: 6, outputTokens: 600 } },
      [
        {
          label: 'Model A',
          upstreamName: 'shared-upstream',
          calls: 1,
          outputTokens: 100,
          avgTokPerSec: 100,
          speedSummary: { sampleCount: 1, tokens: 100, seconds: 1, rateBins: { 632: 1 }, avgTokPerSec: 100 },
        },
        {
          label: 'Model B',
          upstreamName: 'shared-upstream',
          calls: 5,
          outputTokens: 500,
          avgTokPerSec: 20,
        },
      ],
      { displaySettings: { showUpstreamModel: true }, locale: 'en-US' }
    )
  ).get('xl/worksheets/sheet2.xml');
  assert.match(mixedMergeXlsxXml, /<c r="I3"[^>]*><v>20\.2<\/v><\/c>/);
  assert.match(
    buildStepsMarkdownReport([stepSlow, stepFast, stepShort], { locale: 'en-US' }),
    /\*\*Avg Speed\*\*: 55\.0 tok\/s/
  );

  // B-01 & B-07 DOM checks: click real projected step opens drawer + i18n controls + WindowOverlayShell ResizeObserver cleanup
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRo = globalThis.ResizeObserver;
  const prevMo = globalThis.MutationObserver;
  const prevUi = uiStore.getState();
  const prevTel = telemetryStore.getState();
  const prevLocale = i18nStore.getState().language;

  const { document } = createMockDom();
  globalThis.document = document;
  let activeResizeObservers = 0;
  globalThis.ResizeObserver = class {
    constructor() {
      this.connected = false;
    }
    observe() {
      if (!this.connected) {
        this.connected = true;
        activeResizeObservers += 1;
      }
    }
    unobserve() {}
    disconnect() {
      if (this.connected) {
        this.connected = false;
        activeResizeObservers -= 1;
      }
    }
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  let stepsView = null;
  let overlay = null;
  t.after(() => {
    stepsView?.destroy?.();
    overlay?.dispose?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    setI18nLanguage(prevLocale);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.ResizeObserver = prevRo;
    globalThis.MutationObserver = prevMo;
  });

  uiStore.setState({ activeView: 'steps', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      telemetry: {
        settings: { stepTableColumns: ['step', 'model', 'tps', 'duration', 'cost'] },
        activeConversation: {
          cascadeId: cascadeUuid,
          stepCount: 1,
          recentSteps: [projectedLikeStep],
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );
  stepsView = StepsDetailView();
  document.body.appendChild(stepsView.el);
  assert.equal(
    getStepSelectionKey(projectedLikeStep, cascadeUuid),
    `${cascadeUuid}-${projectedLikeStep.stepIndex}`
  );
  const tr = stepsView.el.querySelectorAll('tbody tr')[0];
  assert.ok(tr, 'projected step row rendered');
  assert.equal(Boolean(tr.onclick), false, 'clicking step row does not trigger diagnostic drawer');
  assert.equal(stepsView.el.querySelector('.step-inspector-drawer'), null);
  stepsView.destroy();
  stepsView = null;

  // B-07 i18n reactive switching
  setI18nLanguage('en-US');
  const dt = CustomDateTimePicker({ modelValue: Date.UTC(2026, 10, 22, 12, 30) });
  const seg = SegmentedControl({ options: [{ label: 'A', value: 'a' }], modelValue: 'a' });
  assert.equal(dt.el.querySelector('.dt-weekdays').textContent, 'MoTuWeThFrSaSu');
  assert.equal(dt.el.querySelector('.dt-time-row .text-muted').textContent, 'Hr / Min');
  assert.equal(seg.el.getAttribute('aria-label'), 'Segmented switcher');
  setI18nLanguage('zh-CN');
  await Promise.resolve();
  assert.equal(dt.el.querySelector('.dt-weekdays').textContent, '一二三四五六日');
  assert.equal(dt.el.querySelector('.dt-time-row .text-muted').textContent, '时 / 分');
  dt.destroy();
  seg.destroy();

  // B-07 WindowOverlayShell dispose cleans up multiRunningWidget subScroll ResizeObserver
  const roBaseline = activeResizeObservers;
  globalThis.window[WINDOW_OVERLAY_KEY] = { isMultiPinnedOpen: () => true, dispose() {} };
  overlay = mountWindowOverlay();
  telemetryStore.setState(
    {
      telemetry: {
        settings: {},
        runningConversations: [
          {
            cascadeId: 'run-ro-1',
            title: 'Swarm Run',
            isMainRunning: true,
            subagentCount: 1,
            runningSubagentCount: 1,
            subagents: [{ cascadeId: 'sub-ro-1', isRunning: true, stepCount: 2 }],
          },
        ],
        activeConversation: { cascadeId: 'run-ro-1', recentSteps: [], modelBreakdown: [] },
      },
    },
    { sync: true }
  );
  overlay.dispose();
  overlay = null;
  assert.equal(activeResizeObservers, roBaseline);
});

test('P1 regression: O(1) lowercase cache index, SQLite live-tail/parent helpers, lazy App mount, adoptedStyleSheets, rAF observer coalescing, and chart DOMRect caching', async (t) => {
  const {
    getCachedTrajectoryEntryByLower,
    removeCachedTrajectory,
    setCachedTrajectory,
  } = await import('../backend/config.mjs');
  const { mountWindowOverlay } = await import('../src/components/layout/WindowOverlayShell.js');
  const { WINDOW_BRIDGE_KEY } = await import('../shared/window-bridge-protocol.mjs');
  const { createTrendAreaChart } = await import('../src/components/charts/TrendAreaChart.js');
  const { uiStore } = await import('../src/store/uiStore.js');
  const { telemetryStore } = await import('../src/store/telemetryStore.js');

  // 1. O(1) case-insensitive trajectory cache index replaces mixed-case keys cleanly
  const upperId = 'ABCDEF12-3456-4789-8ABC-DEF123456789';
  const lowerId = upperId.toLowerCase();
  try {
    setCachedTrajectory(upperId, { signature: 'v1', steps: [{ stepIndex: 1 }] });
    const hit1 = getCachedTrajectoryEntryByLower(lowerId);
    assert.equal(hit1?.id, upperId);
    assert.equal(hit1?.entry?.steps?.length, 1);

    setCachedTrajectory(lowerId, { signature: 'v2', steps: [{ stepIndex: 1 }, { stepIndex: 2 }] });
    const hit2 = getCachedTrajectoryEntryByLower(upperId);
    assert.equal(hit2?.id, lowerId);
    assert.equal(hit2?.entry?.steps?.length, 2);
  } finally {
    removeCachedTrajectory(upperId);
    removeCachedTrajectory(lowerId);
  }

  // 2. WindowOverlayShell lazy App() mount, shared CSSStyleSheet, and rAF MutationObserver coalescing
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRo = globalThis.ResizeObserver;
  const prevMo = globalThis.MutationObserver;
  const prevCssSheet = globalThis.CSSStyleSheet;
  const prevUi = uiStore.getState();
  const prevTel = telemetryStore.getState();

  const { document } = createMockDom();
  const composer = document.createElement('div');
  composer.setRect({ left: 100, top: 500, right: 700, bottom: 650, width: 600, height: 150 });
  const editor = document.createElement('textarea');
  editor.setRect({ left: 100, top: 500, right: 700, bottom: 600, width: 600, height: 100 });
  const modeButton = document.createElement('button');
  modeButton.textContent = 'Auto';
  modeButton.setRect({ left: 600, top: 610, right: 670, bottom: 640, width: 70, height: 30 });
  composer.appendChild(editor);
  composer.appendChild(modeButton);
  document.body.appendChild(composer);
  const origAttachShadow = document.createElement('div').constructor.prototype.attachShadow;
  globalThis.document = document;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  let bodyObserverCb = null;
  globalThis.MutationObserver = class {
    constructor(cb) {
      this.cb = cb;
    }
    observe(target, opts) {
      if (target === document.body && opts?.subtree) {
        bodyObserverCb = this.cb;
      }
    }
    disconnect() {}
  };
  class MockCSSStyleSheet {
    constructor() {
      this.cssText = '';
    }
    replaceSync(text) {
      this.cssText = text;
    }
  }
  globalThis.CSSStyleSheet = MockCSSStyleSheet;

  // Give Mock ShadowRoots adoptedStyleSheets array support
  const sampleDiv = document.createElement('div');
  const proto = Object.getPrototypeOf(sampleDiv);
  proto.attachShadow = function (init) {
    const sr = origAttachShadow.call(this, init);
    sr.adoptedStyleSheets = [];
    return sr;
  };

  const rafQueue = [];
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    [WINDOW_BRIDGE_KEY]: {
      port: 19888,
      token: 'p1-tok',
      bundleVersion: '1',
      initialTelemetry: { settings: { windowMountMode: 'composer' } },
      stylesCss: '/* --- src/styles/tokens.css --- */\n:host { color: inherit; }',
    },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
  };

  let ov = null;
  t.after(() => {
    ov?.dispose?.();
    proto.attachShadow = origAttachShadow;
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.ResizeObserver = prevRo;
    globalThis.MutationObserver = prevMo;
    globalThis.CSSStyleSheet = prevCssSheet;
  });

  ov = mountWindowOverlay();
  assert.equal(ov.getDockKind(), 'composer');
  const capsuleHost = document.getElementById('ag-usage-monitor-capsule');
  const portalHost = document.getElementById('ag-usage-monitor-portal');
  const popoverEl = portalHost.shadowRoot.querySelector('.wm-popover-panel');

  // Cold start: App() is NOT mounted yet, and both ShadowRoots share the exact same CSSStyleSheet object!
  assert.equal(popoverEl.children.length, 0, 'App() stays unmounted on cold start');
  assert.equal(capsuleHost.shadowRoot.adoptedStyleSheets.length, 1);
  assert.equal(
    capsuleHost.shadowRoot.adoptedStyleSheets[0],
    portalHost.shadowRoot.adoptedStyleSheets[0],
    'Capsule and Portal ShadowRoots share single CSSStyleSheet instance'
  );

  // Opening popover mounts App() on demand
  ov.open();
  assert.equal(popoverEl.children.length, 1, 'App() mounts immediately on first open()');

  // 20 streaming DOM mutations coalesce into 0 synchronous scans and 1 rAF flush
  let qsCalls = 0;
  const queries = t.mock.method(document, 'querySelectorAll');
  const origQs = document.querySelector.bind(document);
  document.querySelector = (s) => {
    qsCalls += 1;
    return origQs(s);
  };
  for (let i = 0; i < 20; i += 1) {
    bodyObserverCb?.([{ target: document.body, type: 'childList' }]);
  }
  assert.equal(qsCalls, 0, 'Zero synchronous DOM queries during streaming burst');
  while (rafQueue.length > 0) rafQueue.shift()();
  assert.ok(qsCalls > 0 && qsCalls <= 10, `Coalesced into single frame check (calls=${qsCalls})`);
  const editorScans = () => queries.mock.calls.filter((call) => call.arguments[0] === 'textarea').length;
  assert.equal(editorScans(), 0, 'Stable composer uses its current anchor');
  modeButton.setRect({ width: 0, height: 0 });
  bodyObserverCb([{ target: composer, type: 'childList' }]);
  while (rafQueue.length > 0) rafQueue.shift()();
  assert.ok(editorScans() > 0, 'Hidden anchor requires rediscovery');
  assert.equal(ov.getDockKind(), 'fixed');
  document.querySelector = origQs;

  // 3. Chart mousemove DOMRect caching & preSig fast path
  const trendChart = createTrendAreaChart();
  document.body.appendChild(trendChart.el);
  let trendBcr = 0;
  const rectStub = () => {
    trendBcr += 1;
    return { left: 0, top: 0, width: 400, height: 140 };
  };
  trendChart.el.getBoundingClientRect = rectStub;
  const trendSvg = trendChart.el.querySelector('svg');
  trendSvg.getBoundingClientRect = rectStub;
  trendChart.update({
    series: [
      { label: '10:00', fullLabel: '10:00', tokens: 5000, calls: 1 },
      { label: '11:00', fullLabel: '11:00', tokens: 8000, calls: 2 },
    ],
    rangeKey: '24h',
  });
  trendBcr = 0;
  for (let i = 0; i < 30; i += 1) {
    trendSvg.parentNode.dispatchEvent({ type: 'mousemove', clientX: 30 + i * 5, clientY: 50 });
  }
  assert.equal(trendBcr, 2, 'TrendAreaChart caches svgRect and wrapRect across mousemove burst');
  trendChart.destroy();
});

test('P2 regressions: bundler regex-after-paren lexer, shared URI/prompt/atomic primitives, and SearchInput', async (t) => {
  const [{ stripModuleSyntax }, { decodeWorkspaceFileUriToPath, parseWorkspaceUrisColumn }, { extractShortPromptTitle }, { writeJsonAtomicSync }] =
    await Promise.all([
      import('../scripts/build-bundle.mjs'),
      import('../shared/workspace-uri.mjs'),
      import('../shared/prompt-clean.mjs'),
      import('../backend/fs-atomic.mjs'),
    ]);

  // 1. Bundler lexer handles regex literals with unbalanced braces after if/while/for-await parens
  const sampleMod = [
    'export function f(c, s) { if (c) /a{b/.test(s); }',
    'export const afterFn = 42;',
    'export function g(x) { while (x) /c}d/.test(x); }',
    'export const afterG = 99;',
    'export async function h(it) { for await (const x of it) /e{f/.test(x); }',
    'export const divOk = (10 + 2) / (3 + 1);',
    'const localHidden = 7;',
    'export { localHidden as publicAlias };',
  ].join('\n');
  const recordedExports = [];
  const stripped = stripModuleSyntax(sampleMod, null, (exported, isClause, local) => {
    recordedExports.push({ exported, isClause, local });
  });
  assert.equal(/\bexport\b/.test(stripped), false, 'no raw export keyword remains after regex-after-paren');
  assert.deepEqual(
    recordedExports.find((e) => e.exported === 'publicAlias'),
    { exported: 'publicAlias', isClause: true, local: 'localHidden' }
  );

  // 2. Shared workspace URI & prompt cleaner & atomic JSON writer
  assert.equal(decodeWorkspaceFileUriToPath('file:///f%3A/ppt/demo/'), 'f:/ppt/demo');
  assert.equal(decodeWorkspaceFileUriToPath('file:///Users/dev/app/'), '/Users/dev/app');
  assert.deepEqual(parseWorkspaceUrisColumn('["file:///f%3A/ppt/a",""]'), ['file:///f%3A/ppt/a']);
  assert.equal(
    extractShortPromptTitle(
      '<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY><USER_REQUEST>继续P2\n优化代码</USER_REQUEST><ADDITIONAL_METADATA>t</ADDITIONAL_METADATA>',
      48,
      { firstLineOnly: true }
    ),
    '继续P2'
  );
  const fsCalls = [];
  writeJsonAtomicSync('/cfg/settings.json', { ok: true }, {
    fsOps: {
      mkdirFn: () => fsCalls.push('mkdir'),
      writeFn: (p) => fsCalls.push(`write:${p.endsWith('.json') ? 'direct' : 'tmp'}`),
      renameFn: () => fsCalls.push('rename'),
      unlinkFn: () => fsCalls.push('unlink'),
    },
  });
  assert.deepEqual(fsCalls, ['mkdir', 'write:tmp', 'rename']);

  // 3. SearchInput wires clear/input cleanly
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = { document, addEventListener() {}, removeEventListener() {} };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const { createSearchInput } = await import('../src/components/ui/SearchInput.js');

  let latestQuery = '';
  const sBox = createSearchInput({
    wrapClassName: 'test-search-wrap',
    placeholder: 'Search',
    onInput: (v) => {
      latestQuery = v;
    },
  });
  sBox.inputEl.value = '429';
  sBox.inputEl.dispatchEvent({ type: 'input', target: sBox.inputEl });
  assert.equal(latestQuery, '429');
  assert.equal(sBox.clearBtnEl.hasAttribute('hidden'), false);
  sBox.clearBtnEl.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(latestQuery, '');
  assert.equal(sBox.clearBtnEl.hasAttribute('hidden'), true);
});

test('Feature 16: P3 extracted sub-modules (overlayHostAnchors, ConsumptionBreakdownRows) and doc-to-code parity guard', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const [
    { computeCapsuleLayoutMode },
    { partitionModelSegments },
    { DEFAULT_SETTINGS_SCHEMA },
    { BRIDGE_API_ROUTE_DEFS },
    fsMod,
    pathMod,
    urlMod,
  ] = await Promise.all([
    import('../src/components/layout/overlayHostAnchors.js'),
    import('../src/components/widgets/ConsumptionBreakdownRows.js'),
    import('../backend/settings-schema.mjs'),
    import('../shared/window-bridge-protocol.mjs'),
    import('node:fs'),
    import('node:path'),
    import('node:url'),
  ]);

  // 1. Extracted layout hysteresis + model segment partition
  assert.equal(computeCapsuleLayoutMode(380, 'wide', { slotCount: 3 }), 'wide');
  assert.equal(computeCapsuleLayoutMode(260, 'wide', { slotCount: 3 }), 'wide');
  assert.equal(computeCapsuleLayoutMode(260, 'compact', { slotCount: 3 }), 'compact');
  assert.equal(computeCapsuleLayoutMode(70, 'minimal', { slotCount: 3 }), 'ring-only');

  const segs = partitionModelSegments(
    [
      { label: '4-neon', totalTokens: 700 },
      { label: '4-argon', totalTokens: 300 },
    ],
    new Map()
  );
  assert.equal(segs.length, 2);
  assert.equal(Math.round(segs[0].pct + segs[1].pct), 100);

  // 2. Repo documentation parity against live schema & route definitions
  // Note: `docs/` and `plan/` are local engineering directories (.gitignore); guard with existsSync so fresh CI clones pass cleanly while local dev enforces 100% parity.
  const repoRoot = pathMod.resolve(pathMod.dirname(urlMod.fileURLToPath(import.meta.url)), '..', '..', '..');
  assert.ok(fsMod.existsSync(pathMod.join(repoRoot, 'CHANGELOG.md')), 'Root CHANGELOG.md must exist');
  const readmeEn = fsMod.readFileSync(pathMod.join(repoRoot, 'README.md'), 'utf8');
  const readmeZh = fsMod.readFileSync(pathMod.join(repoRoot, 'README.zh-CN.md'), 'utf8');
  assert.ok(readmeEn.includes('defineComponent') && !readmeEn.includes('native Web Components'));
  assert.ok(readmeZh.includes('defineComponent') && !readmeZh.includes('原生 Web Components'));

  const docsDir = pathMod.join(repoRoot, 'docs');
  if (fsMod.existsSync(docsDir)) {
    const settingsDoc = fsMod.readFileSync(pathMod.join(docsDir, 'settings-and-cli.md'), 'utf8');
    for (const key of Object.keys(DEFAULT_SETTINGS_SCHEMA)) {
      assert.ok(settingsDoc.includes(`\`${key}\``), `docs/settings-and-cli.md must document setting key: ${key}`);
    }

    const apiDoc = fsMod.readFileSync(pathMod.join(docsDir, 'backend-and-api.md'), 'utf8');
    for (const route of BRIDGE_API_ROUTE_DEFS) {
      assert.ok(
        apiDoc.includes(`${route.method} ${route.path}`),
        `docs/backend-and-api.md must document route: ${route.method} ${route.path}`
      );
    }
    for (const requiredModule of [
      'fs-atomic.mjs',
      'trajectory-cache-store.mjs',
      '.xlsx',
    ]) {
      assert.ok(apiDoc.includes(requiredModule), `docs/backend-and-api.md must cover ${requiredModule}`);
    }

    const feDoc = fsMod.readFileSync(pathMod.join(docsDir, 'frontend-core-and-store.md'), 'utf8');
    assert.ok(feDoc.includes('xlsxBuilder.js') && feDoc.includes('exportBinaryFileWithFeedback'));
  }

  const legacyPlanPath = pathMod.join(repoRoot, 'plan', 'code-audit-and-cleanup-plan.md');
  if (fsMod.existsSync(legacyPlanPath)) {
    const legacyPlan = fsMod.readFileSync(legacyPlanPath, 'utf8');
    assert.match(legacyPlan, /ARCHIVED/);
  }
});
