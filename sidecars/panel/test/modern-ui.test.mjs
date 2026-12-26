import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMockDom } from './mock-dom.mjs';
import {
  DEFAULT_SETTINGS_SCHEMA,
  normalizeExperimentalModernUi,
  normalizeFullSettings,
  normalizeModernUi,
} from '../backend/settings-schema.mjs';
import {
  applyAppearanceToRoot,
  attachLiquidGlassSheen,
  detectHostColorScheme,
  normalizeClientModernUi,
  parseCssColorLuminance,
} from '../src/core/appearance.js';
import { createTrendAreaChart } from '../src/components/charts/TrendAreaChart.js';
import { createFloatingChartTooltipController } from '../src/components/charts/chartMotion.js';
import { resolvePopupBoundaryRect } from '../src/core/domPatch.js';
import { CustomSelect } from '../src/components/ui/CustomSelect.js';
import { SegmentedControl } from '../src/components/ui/SegmentedControl.js';
import {
  buildCapsuleSlotContext,
  createCapsuleSlotNode,
  patchCapsuleOdometerText,
  syncCapsuleSlotNodes,
  tokenizeCapsuleOdometerText,
} from '../src/components/widgets/CapsuleBarWidget.js';
import { ContextWindowWidget } from '../src/components/widgets/ContextWindowWidget.js';
import { LiveActivityWidget } from '../src/components/widgets/LiveActivityWidget.js';
import { StepTableWidget } from '../src/components/widgets/StepTableWidget.js';
import {
  fetchTelemetry,
  isEquivalentTelemetry,
  resetTelemetryForEndpointSwitch,
  saveSettingsPatch,
  stopAsyncTelemetryLoop,
  telemetryStore,
} from '../src/store/telemetryStore.js';
import { uiStore } from '../src/store/uiStore.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { ConsumptionView } from '../src/views/ConsumptionView.js';
import { LiveOverviewView } from '../src/views/LiveOverviewView.js';
import { StepsDetailView } from '../src/views/StepsDetailView.js';

test('capsule metrics stay within the selected agent, including TTFT history and zero costs', () => {
  const activeConversation = { latestTtftSec: 8, avgTokPerSec: 50, latestStepCostUsd: 1, sessionCostUsd: 2 };
  const aggregated = { latestTtftSec: 9, avgTokPerSec: 75, latestStepCostUsd: 3, sessionCostUsd: 4 };
  const readings = (scopedConv) => {
    const ctx = buildCapsuleSlotContext({ activeConversation }, { scopedConv, aggregated });
    return [ctx.ttft, ctx.avgTps, ctx.stepCost, ctx.sessionCost];
  };
  assert.deepEqual(readings({ agentId: 'child' }), [null, null, null, null]);
  const child = { agentId: 'child', recentSteps: [{ ttftSec: 5 }], avgTokPerSec: 12, latestStepCostUsd: 0, sessionCostUsd: 1 };
  assert.deepEqual(readings(child), [5, 12, 0, 1]);
  assert.deepEqual(readings({ ...child, lastKnownTtftSec: 0 }), [0, 12, 0, 1]);
  assert.deepEqual(readings(aggregated), [9, 75, 3, 4]);
  delete aggregated.avgTokPerSec;
  assert.deepEqual(readings(aggregated), [9, 50, 3, 4]);
});

test('overview clears endpoint metrics, context and live timers until the next snapshot', async (t) => {
  const previousDocument = globalThis.document;
  const previousTelemetry = telemetryStore.getState();
  const previousUi = uiStore.getState();
  const previousLanguage = i18nStore.getState().language;
  globalThis.document = createMockDom().document;
  setI18nLanguage('en-US');
  uiStore.setState({ activeView: 'overview', monitorVisible: true }, { sync: true });
  const intervals = t.mock.method(globalThis, 'setInterval');
  const clears = t.mock.method(globalThis, 'clearInterval');
  const activeConversation = {
    cascadeId: 'first', title: 'First endpoint', isRunning: true, stepCount: 2, sessionCostUsd: 12,
    context: { totalTokens: 90, limitTokens: 100, assistantTokens: 90 },
  };
  telemetryStore.setState({ telemetry: { activeConversation } }, { sync: true });
  const view = LiveOverviewView();
  t.after(() => {
    view.destroy();
    telemetryStore.setState(previousTelemetry, { sync: true });
    uiStore.setState(previousUi, { sync: true });
    setI18nLanguage(previousLanguage);
    globalThis.document = previousDocument;
  });
  const pct = view.el.querySelector('.ctx-summary-pct');
  const meter = view.el.querySelector('.ctx-segment-meter');
  const matrix = view.el.querySelector('.telemetry-matrix');
  assert.equal(pct.textContent, '90%');
  assert.match(matrix.textContent, /\$12\.00/);
  assert.ok(view.el.querySelector('.live-task-title'));
  const ticker = intervals.mock.calls.find((call) => call.arguments[1] === 1000).result;

  resetTelemetryForEndpointSwitch();
  await Promise.resolve();
  assert.equal(pct.textContent, '—');
  assert.equal(meter.getAttribute('aria-valuenow'), '0');
  assert.equal(meter.classList.contains('is-shimmer'), false);
  assert.doesNotMatch(matrix.textContent, /12\.00/);
  assert.equal(view.el.querySelector('.live-task-title'), null);
  assert.ok(clears.mock.calls.some((call) => call.arguments[0] === ticker));

  telemetryStore.setState({ telemetry: { activeConversation: {
    cascadeId: 'second', context: { totalTokens: 25, limitTokens: 100 },
  } } }, { sync: true });
  assert.equal(pct.textContent, '25%');
  uiStore.setState({ activeView: 'settings' }, { sync: true });
  resetTelemetryForEndpointSwitch();
  await Promise.resolve();
  uiStore.setState({ activeView: 'overview' }, { sync: true });
  assert.equal(pct.textContent, '—');
});

test('modernUi schema normalization defaults to true, upgrades 1.5.2 settings without modernUi key to true, and respects explicit false', () => {
  assert.equal(DEFAULT_SETTINGS_SCHEMA.language, 'auto');
  assert.equal(DEFAULT_SETTINGS_SCHEMA.modernUi, true);
  assert.equal(DEFAULT_SETTINGS_SCHEMA.experimentalModernUi, true);
  assert.equal(normalizeModernUi(undefined), true);
  assert.equal(normalizeModernUi(false), false);
  assert.equal(normalizeModernUi('off'), false);
  assert.equal(normalizeModernUi(true), true);
  assert.equal(normalizeModernUi('true'), true);
  assert.equal(normalizeModernUi('on'), true);
  assert.equal(normalizeExperimentalModernUi(undefined), false);
  assert.equal(normalizeClientModernUi(undefined), true);
  assert.equal(normalizeClientModernUi('on'), true);
  assert.equal(normalizeClientModernUi(false), false);
  assert.equal(normalizeClientModernUi('off'), false);

  // Fresh 1.5.3 install -> language='auto', modernUi=true
  assert.equal(normalizeFullSettings({}).language, 'auto');
  assert.equal(normalizeFullSettings({}).modernUi, true);
  assert.equal(normalizeFullSettings({}).experimentalModernUi, true);

  // 1.5.2 persisted settings.json (where experimentalModernUi: false was written by default, no modernUi key) -> upgrades to true!
  const upgradedFrom152 = normalizeFullSettings({ experimentalModernUi: false });
  assert.equal(upgradedFrom152.modernUi, true);
  assert.equal(upgradedFrom152.experimentalModernUi, true);

  // Explicit 1.5.3 user opt-out (`modernUi: false`) -> stays false!
  const explicitOff153 = normalizeFullSettings({ modernUi: false, experimentalModernUi: true });
  assert.equal(explicitOff153.modernUi, false);
  assert.equal(explicitOff153.experimentalModernUi, false);

  assert.equal(
    isEquivalentTelemetry(
      { settings: { modernUi: false } },
      { settings: { modernUi: true } }
    ),
    false,
    'isEquivalentTelemetry must detect modernUi changes'
  );
});

test('detectHostColorScheme accurately distinguishes light vs dark host polarity across classes, CSS colors, and media queries', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    getComputedStyle: () => null,
    matchMedia: () => ({ matches: false }),
  };

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  assert.ok(parseCssColorLuminance('#ffffff') > 0.99);
  assert.ok(parseCssColorLuminance('#18181b') < 0.15);
  assert.ok(parseCssColorLuminance('rgb(255, 255, 255)') > 0.99);
  assert.ok(parseCssColorLuminance('rgb(21, 24, 30)') < 0.15);
  assert.equal(parseCssColorLuminance('rgba(0, 0, 0, 0)'), null);

  // 1. Light webview on a Dark OS: explicit vscode-light class wins over prefers-color-scheme: dark
  globalThis.window.matchMedia = () => ({ matches: true });
  document.body.className = 'vscode-light';
  assert.equal(detectHostColorScheme(document.documentElement), 'light');

  // 2. Dark class wins cleanly
  document.body.className = 'vscode-dark';
  assert.equal(detectHostColorScheme(document.documentElement), 'dark');

  // 3. Computed surface luminance when no explicit theme class is present
  document.body.className = '';
  globalThis.window.getComputedStyle = (el) => {
    if (el === document.body) {
      return {
        backgroundColor: 'rgb(255, 255, 255)',
        color: 'rgb(24, 24, 27)',
        getPropertyValue: () => '',
      };
    }
    return null;
  };
  assert.equal(detectHostColorScheme(document.documentElement), 'light');

  globalThis.window.getComputedStyle = (el) => {
    if (el === document.body) {
      return {
        backgroundColor: 'rgb(24, 24, 27)',
        color: 'rgb(244, 244, 245)',
        getPropertyValue: () => '',
      };
    }
    return null;
  };
  assert.equal(detectHostColorScheme(document.documentElement), 'dark');
});

test('Default and Liquid Glass follow OS changes on webview roots and Shadow DOM hosts', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const root = document.documentElement;
  const shadowHost = document.createElement('div');
  shadowHost.attachShadow({ mode: 'open' });
  document.body.appendChild(shadowHost);
  let target = root;
  let osDark = false;
  let hostBodyBg = 'transparent';
  globalThis.window = {
    matchMedia: (query) => ({ matches: query === '(prefers-color-scheme: dark)' && osDark }),
    getComputedStyle(el) {
      if (el === document.body && hostBodyBg !== 'transparent') {
        return {
          backgroundColor: hostBodyBg,
          color: 'rgb(0, 0, 0)',
          getPropertyValue: () => '',
        };
      }
      if (el !== target) {
        return { backgroundColor: 'transparent', color: 'rgb(0, 0, 0)', getPropertyValue: () => '' };
      }
      const dark = (target.getAttribute('data-color-scheme') || (osDark ? 'dark' : 'light')) === 'dark';
      const fallbackBg = dark ? 'hsl(222 18% 10%)' : 'hsl(0 0% 100%)';
      return {
        backgroundColor: target === shadowHost
          ? (dark ? 'rgb(40, 42, 46)' : 'rgb(240, 240, 240)')
          : (dark ? 'rgb(21, 24, 30)' : 'rgb(255, 255, 255)'),
        color: target.getAttribute('data-ui-theme') === 'liquid-glass' && dark
          ? 'rgba(255, 255, 255, 0.93)'
          : 'rgb(0, 0, 0)',
        getPropertyValue: (name) => name === '--fallback-bg' ? fallbackBg : '',
      };
    },
  };

  for (target of [root, shadowHost]) {
    for (const uiTheme of ['default', 'liquid_glass']) {
      for (const scheme of ['dark', 'light', 'dark']) {
        osDark = scheme === 'dark';
        applyAppearanceToRoot(target, { modernUi: true, uiTheme });
        assert.equal(target.getAttribute('data-color-scheme'), scheme, uiTheme);
      }
      assert.equal(target.getAttribute('data-ui-theme'), uiTheme.replace('_', '-'));
    }
  }

  osDark = false;
  document.body.setAttribute('data-color-mode', 'dark');
  assert.equal(detectHostColorScheme(shadowHost), 'dark');
  document.body.removeAttribute('data-color-mode');
  shadowHost.style.backgroundColor = '#18181b';
  assert.equal(detectHostColorScheme(shadowHost), 'dark', 'An explicit inline background still wins');
  shadowHost.style.backgroundColor = '';
  shadowHost.style.color = '#eff0f1';
  assert.equal(detectHostColorScheme(shadowHost), 'dark', 'An explicit inline foreground still wins');
  shadowHost.style.color = '';

  target = root;
  osDark = true;
  hostBodyBg = 'rgb(255, 255, 255)';
  for (let i = 0; i < 4; i++) {
    applyAppearanceToRoot(root, { modernUi: true, uiTheme: 'default' });
    assert.equal(
      root.getAttribute('data-color-scheme'),
      'light',
      `Fixed light host body on dark OS must stay light on sync #${i + 1}`
    );
  }

  osDark = false;
  hostBodyBg = 'rgb(24, 24, 27)';
  document.body.style.backgroundColor = 'var(--body-fill)';
  assert.equal(
    detectHostColorScheme(root),
    'dark',
    'Inline var(--body-fill) must resolve computed dark background rather than null'
  );
  document.body.style.backgroundColor = '';
  hostBodyBg = 'transparent';

  const overlayHost = document.createElement('div');
  document.body.appendChild(overlayHost);
  const prevGetCS = globalThis.window.getComputedStyle;
  globalThis.window.getComputedStyle = (el) => {
    if (el === overlayHost) {
      return { backgroundColor: 'transparent', color: 'rgb(239, 240, 241)', getPropertyValue: () => '' };
    }
    return prevGetCS(el);
  };
  osDark = false;
  assert.equal(
    detectHostColorScheme(overlayHost),
    'dark',
    'Stylesheet-defined light foreground on transparent overlay host resolves to dark on light OS'
  );
  globalThis.window.getComputedStyle = (el) => {
    if (el === shadowHost) {
      return { backgroundColor: 'transparent', color: 'rgb(255, 255, 255)', getPropertyValue: () => '' };
    }
    return prevGetCS(el);
  };
  for (let i = 0; i < 3; i++) {
    applyAppearanceToRoot(shadowHost, { modernUi: true, uiTheme: 'liquid_glass' });
    assert.equal(
      shadowHost.getAttribute('data-color-scheme'),
      'dark',
      `Opaque stylesheet white foreground under Liquid Glass must stay dark on sync #${i + 1}`
    );
  }
  globalThis.window.getComputedStyle = (el) => {
    if (el === shadowHost) {
      return {
        backgroundColor: 'transparent',
        color: '#e6edf3',
        getPropertyValue: (name) => (name === '--fallback-fg' ? 'hsl(214 24% 92%)' : ''),
      };
    }
    return prevGetCS(el);
  };
  shadowHost.removeAttribute('data-color-scheme');
  for (let i = 0; i < 4; i++) {
    applyAppearanceToRoot(shadowHost, { modernUi: true, uiTheme: 'default' });
    assert.equal(
      shadowHost.getAttribute('data-color-scheme'),
      'dark',
      `Stylesheet #e6edf3 foreground on Shadow DOM host must not collide with --fallback-fg on sync #${i + 1}`
    );
  }
  globalThis.window.getComputedStyle = prevGetCS;
});

test('Bundled fallback tokens support explicitly dark hosts and respect explicit light on a dark OS', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const explicitDark = stylesCss.match(/:root\[data-color-scheme="dark"\],\s*:host\(\[data-color-scheme="dark"\]\),\s*\[data-color-scheme="dark"\]\s*\{([^}]+)\}/)?.[1] || '';
  const mediaDark = stylesCss.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-color-scheme="light"\]\),\s*:host\(:not\(\[data-color-scheme="light"\]\)\)\s*\{([^}]+)\}/)?.[1] || '';
  for (const block of [explicitDark, mediaDark]) {
    assert.match(block, /color-scheme: dark;/);
    for (const [token, isLight] of [['bg', false], ['panel', false], ['fg', true], ['muted', true]]) {
      const color = block.match(new RegExp('--fallback-' + token + ':\\s*([^;]+);'))?.[1];
      const lum = parseCssColorLuminance(color);
      assert.ok(lum !== null && (lum > 0.5) === isLight, token);
    }
  }
  assert.match(stylesCss, /--surface-bg:\s*var\(--background,\s*var\(--vscode-sideBar-background,\s*var\(--vscode-editor-background,\s*var\(--fallback-bg\)/);
});

test('applyAppearanceToRoot toggles data-modern-ui + data-color-scheme and bundle includes crisp light-mode rules', async (t) => {
  const prevLocale = i18nStore.getState().locale;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevTelState = { ...telemetryStore.getState() };

  const { document } = createMockDom();
  globalThis.document = document;
  document.body.className = 'vscode-light';
  globalThis.window = {
    location: { pathname: '/' },
    addEventListener() {},
    removeEventListener() {},
  };

  t.after(() => {
    setI18nLanguage(prevLocale);
    telemetryStore.setState(prevTelState, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  setI18nLanguage('zh-CN');

  // 1. Default off -> no data-modern-ui attribute, stamps data-color-scheme="light"
  applyAppearanceToRoot(document.documentElement, { experimentalModernUi: false });
  assert.equal(document.documentElement.hasAttribute('data-modern-ui'), false);
  assert.equal(document.documentElement.getAttribute('data-color-scheme'), 'light');

  applyAppearanceToRoot(document.documentElement, { experimentalModernUi: true });
  assert.equal(document.documentElement.getAttribute('data-modern-ui'), 'true');
  assert.equal(document.documentElement.getAttribute('data-color-scheme'), 'light');

  document.body.className = 'vscode-dark';
  applyAppearanceToRoot(document.documentElement, { experimentalModernUi: true });
  assert.equal(document.documentElement.getAttribute('data-color-scheme'), 'dark');

  document.body.className = 'vscode-light';
  applyAppearanceToRoot(document.documentElement, { experimentalModernUi: false });
  assert.equal(document.documentElement.hasAttribute('data-modern-ui'), false);
  assert.equal(document.documentElement.getAttribute('data-color-scheme'), 'light');

  // 2. Built styles.css contains modern-ui borderless, sliding glider, and crisp pure-white light-mode rules
  const builtStyles = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(builtStyles, /\[data-modern-ui="true"\]\s+\.panel/);
  assert.match(builtStyles, /\[data-modern-ui="true"\]\[data-color-scheme="light"\]/);
  assert.match(builtStyles, /--modern-surface-card:\s*#ffffff;/);
  assert.match(builtStyles, /--modern-glider-bg:\s*#ffffff;/);
  assert.match(
    builtStyles,
    /--text-secondary:\s*color-mix\(in srgb,\s*var\(--text-primary\)\s*80%,\s*transparent\);/
  );
  assert.match(
    builtStyles,
    /--text-muted:\s*color-mix\(in srgb,\s*var\(--text-primary\)\s*62%,\s*transparent\);/
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.ctx-agent-pill\.is-more-toggle\s*\{[^}]*color:\s*var\(--text-secondary\);/
  );
  assert.match(builtStyles, /\.seg-glider\.is-ready/);
  assert.match(builtStyles, /\.segmented\s*\{[^}]*width:\s*fit-content;[^}]*\}/);
  assert.doesNotMatch(builtStyles, /#000000/);
  assert.match(
    builtStyles,
    /\.cons-custom-range-bar\s*\{[^}]*background:\s*transparent;/
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.steps-data-table\s+tbody\s+tr\.is-step-entering/
  );
  assert.doesNotMatch(
    builtStyles,
    /(?:^|\n)\.steps-data-table\s+tbody\s+tr\.is-step-entering/,
    'Step row enter animation must ONLY exist under [data-modern-ui="true"]'
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.trend-tooltip\.is-tracking\s*\{[^}]*150ms/
  );
  assert.match(
    builtStyles,
    /\.trend-tip-cost\s*\{[^}]*background:\s*transparent;/
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.trend-tip-cost\s*\{[^}]*background:\s*transparent;/
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\.wm-multi-panel\s+\.live-task-card[\s\S]*?background:\s*transparent;/
  );
  assert.match(
    builtStyles,
    /:host\(\.wm-portal-host\)\s*\{[^}]*font-stretch:\s*100%;[^}]*font-variation-settings:\s*normal;[^}]*letter-spacing:\s*normal;/s,
    'Portal Shadow host must reset inherited host font-stretch/variation/letter-spacing to match sidebar typography'
  );
  assert.match(
    builtStyles,
    /\.wm-multi-panel\s+\.live-task-card\s*\{[^}]*gap:\s*7px;[^}]*padding:\s*10px\s+0;/s,
    'Floating multi-session task cards must match sidebar 7px row gap and 0px horizontal inset alignment'
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\.wm-multi-panel\s+\.live-task-card:last-child[\s\S]*?padding-bottom:\s*0;/,
    'Modern UI multi-session panel must preserve symmetric bottom padding on last task card'
  );
  assert.match(
    builtStyles,
    /\.ctx-inspector-bar\s*\{[^}]*align-items:\s*flex-start;/,
    'ctx-inspector-bar must top-align pills so height clip never hides row 1 during expand/collapse'
  );
  assert.match(
    builtStyles,
    /@keyframes\s+anim-modern-step-row-in\s*\{\s*0%\s*\{[^}]*opacity:\s*0;[^}]*background-color:\s*transparent;[\s\S]*?100%\s*\{[^}]*opacity:\s*1;[^}]*background-color:\s*transparent;/,
    'Step row fade-in must start and end with transparent background to avoid abrupt flashes'
  );
  assert.doesNotMatch(
    builtStyles,
    /scrollbar-width:\s*thin/,
    'No element may opt into Chromium native scrollbar-width: thin'
  );
});

test('SegmentedControl variable-width glider snaps cleanly on reveal and glides across variable-width buttons', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevUiState = { ...uiStore.getState() };

  const { document } = createMockDom();
  globalThis.document = document;
  let queuedRaf = null;
  globalThis.window = {
    requestAnimationFrame: (cb) => {
      queuedRaf = cb;
      return 1;
    },
    cancelAnimationFrame: () => {
      queuedRaf = null;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  let seg = null;
  t.after(() => {
    seg?.destroy();
    uiStore.setState(prevUiState, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  // 1. Hidden / 0x0 fallback -> no .has-glider, button fallback active
  const picked = [];
  seg = SegmentedControl({
    ariaLabel: '视图切换',
    modelValue: 'steps',
    options: [
      { value: 'steps', label: '按步查看 (1520)' },
      { value: 'models', label: '总汇总' },
    ],
    onUpdateModelValue: (v) => picked.push(v),
  });

  const glider = seg.refs.gliderEl;
  const btns = seg.el.querySelectorAll('.seg-btn');
  assert.equal(seg.el.children[0], glider, '.seg-glider stays at child index 0');
  assert.equal(seg.el.classList.contains('has-glider'), false);
  assert.equal(glider.classList.contains('is-ready'), false);

  // 2. Simulate layout reveal with variable widths: btn0 = 114px @ x=3, btn1 = 56px @ x=119
  Object.assign(btns[0], { offsetLeft: 3, offsetTop: 3, offsetWidth: 114, offsetHeight: 22 });
  Object.assign(btns[1], { offsetLeft: 119, offsetTop: 3, offsetWidth: 56, offsetHeight: 22 });

  seg.refs.refreshGlider();
  assert.equal(seg.el.classList.contains('has-glider'), true);
  assert.equal(glider.style.getPropertyValue('--glider-x'), '3px');
  assert.equal(glider.style.getPropertyValue('--glider-w'), '114px');
  assert.equal(
    glider.classList.contains('is-ready'),
    false,
    'Initial visible snap must not animate from 0px'
  );

  assert.equal(typeof queuedRaf, 'function');
  queuedRaf();
  assert.equal(glider.classList.contains('is-ready'), true, 'Transition armed on next frame');

  // 3. Click second segment ('总汇总') -> glider slides to x=119px, w=56px with .is-ready intact
  btns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.deepEqual(picked, ['models']);
  assert.equal(glider.style.getPropertyValue('--glider-x'), '119px');
  assert.equal(glider.style.getPropertyValue('--glider-w'), '56px');
  assert.equal(glider.classList.contains('is-ready'), true);

  // 4. ArrowLeft cycles back to 'steps'
  btns[1].dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault() {} });
  assert.deepEqual(picked, ['models', 'steps']);
  assert.equal(glider.style.getPropertyValue('--glider-x'), '3px');
  assert.equal(glider.style.getPropertyValue('--glider-w'), '114px');

  // 6. LiveActivityWidget wraps .live-sub-list inside CustomScrollbar (.live-sub-scroll-host) with zero native scrollbars
  const liveWidget = LiveActivityWidget({ defaultExpandRunningSubs: true });
  liveWidget.refs.update({
    items: [
      {
        cascadeId: 'conv-swarm-1',
        title: 'Swarm Run',
        isMainRunning: true,
        subagentCount: 2,
        runningSubagentCount: 1,
        subagents: [
          { cascadeId: 'sub-1', index: 1, role: '@entry-runtime', isRunning: true, stepCount: 17 },
          { cascadeId: 'sub-2', index: 2, role: '@config-state', isRunning: false, stepCount: 7 },
        ],
      },
    ],
  });
  const scrollHost = liveWidget.el.querySelector('.live-sub-scroll-host');
  assert.ok(scrollHost, 'Subagent list is wrapped in CustomScrollbar .live-sub-scroll-host');
  assert.equal(scrollHost.hasAttribute('hidden'), false);
  assert.ok(scrollHost.querySelector('.scrollbar-rail'), 'CustomScrollbar rail is mounted');
  assert.equal(liveWidget.el.querySelector('.live-sub-list').hasAttribute('hidden'), false);
  liveWidget.destroy();

  // 7. ConsumptionView places '今天' ('today') first and defaults active selection to 'today'
  assert.equal(telemetryStore.getState().selectedTimeRange, 'today');
  setI18nLanguage('zh-CN');
  const consView = ConsumptionView({});
  const rangeBtns = consView.el.querySelector('.cons-overview-head').querySelectorAll('.seg-btn');
  assert.equal(rangeBtns[0].getAttribute('data-seg-value'), 'today');
  assert.equal(rangeBtns[0].textContent, '今天');
  assert.equal(rangeBtns[0].classList.contains('is-active'), true, 'Default active range remains today');
  consView.destroy();

  // 8. StepsDetailView inlineScopeSelect ('全部汇总') omits unnecessary leading SVG icon
  const stepsView = StepsDetailView({});
  const scopeTriggerChildren = stepsView.refs.inlineScopeSelect.refs.triggerBtn.children;
  assert.equal(
    scopeTriggerChildren[0].hasAttribute('hidden'),
    true,
    'inlineScopeSelect leading SVG icon is hidden'
  );
  stepsView.destroy();

  // 9. StepTableWidget animates ONLY genuinely newly added steps in Modern UI, never on initial load, filter change, classic UI, or conversation switch
  const stepTable = StepTableWidget({});
  const cols = ['step', 'model', 'tokens_combo'];
  const s1 = { stepIndex: 1, agentCascadeId: 'conv-a', modelShort: '4-carbon', inputTokens: 100 };
  const s2Sub = {
    stepIndex: 1,
    agentCascadeId: 'sub-1',
    isSubagent: true,
    agentId: 'sub-1',
    modelShort: '4-carbon',
    inputTokens: 80,
  };
  const s2Main = { stepIndex: 2, agentCascadeId: 'conv-a', modelShort: '4-carbon', inputTokens: 200 };

  // Initial load (conv-a, filtered to main only, while allConversationSteps has s2Sub too) -> 0 entering rows
  stepTable.refs.renderStepTable([s2Main, s1], 'conv-a', cols, 'zh-CN', {
    allConversationSteps: [s2Main, s2Sub, s1],
    allowNewRowFade: true,
  });
  assert.equal(
    stepTable.refs.stepsTbody.children.some((tr) => tr.classList.contains('is-step-entering')),
    false,
    'Initial render must never animate existing rows'
  );

  // Filter change reveals existing s2Sub -> 0 entering rows ("而且不是查看其他记录")
  stepTable.refs.renderStepTable([s2Main, s2Sub, s1], 'conv-a', cols, 'zh-CN', {
    allConversationSteps: [s2Main, s2Sub, s1],
    allowNewRowFade: false,
  });
  assert.equal(
    stepTable.refs.stepsTbody.children.some((tr) => tr.classList.contains('is-step-entering')),
    false,
    'Revealing existing subagent steps via filter must not animate'
  );

  // Classic UI (allowNewRowFade: false) when step #3 arrives -> 0 entering rows ("只有新ui才有这个动画")
  const s3Classic = { stepIndex: 3, agentCascadeId: 'conv-a', modelShort: '4-carbon', inputTokens: 300 };
  stepTable.refs.renderStepTable([s3Classic, s2Main, s2Sub, s1], 'conv-a', cols, 'zh-CN', {
    allConversationSteps: [s3Classic, s2Main, s2Sub, s1],
    allowNewRowFade: false,
  });
  assert.equal(
    stepTable.refs.stepsTbody.children.some((tr) => tr.classList.contains('is-step-entering')),
    false,
    'Classic UI must not animate newly added step rows'
  );

  // Modern UI live update (allowNewRowFade: true) when step #4 arrives -> ONLY row 0 (#4) gets is-step-entering
  const s4New = { stepIndex: 4, agentCascadeId: 'conv-a', modelShort: '4-carbon', inputTokens: 400 };
  stepTable.refs.renderStepTable([s4New, s3Classic, s2Main, s2Sub, s1], 'conv-a', cols, 'zh-CN', {
    allConversationSteps: [s4New, s3Classic, s2Main, s2Sub, s1],
    allowNewRowFade: true,
  });
  assert.equal(stepTable.refs.stepsTbody.children[0].classList.contains('is-step-entering'), true);
  assert.equal(stepTable.refs.stepsTbody.children[1].classList.contains('is-step-entering'), false);

  // Bubbled animationend from a child <td> must NOT cut off the <tr> highlight fade prematurely
  const enteringRow = stepTable.refs.stepsTbody.children[0];
  enteringRow.onanimationend?.({ target: enteringRow.children[0] });
  assert.equal(
    enteringRow.classList.contains('is-step-entering'),
    true,
    'Child td animationend must not prematurely strip is-step-entering from tr'
  );

  // Clear animationend on row 0 itself, then streaming update to step #4 arrives -> must NOT re-trigger fade-in
  enteringRow.onanimationend?.({ target: enteringRow });
  assert.equal(enteringRow.classList.contains('is-step-entering'), false);
  const s4Updated = { ...s4New, outputTokens: 520 };
  stepTable.refs.renderStepTable([s4Updated, s3Classic, s2Main, s2Sub, s1], 'conv-a', cols, 'zh-CN', {
    allConversationSteps: [s4Updated, s3Classic, s2Main, s2Sub, s1],
    allowNewRowFade: true,
  });
  assert.equal(
    stepTable.refs.stepsTbody.children[0].classList.contains('is-step-entering'),
    false,
    'In-place streaming update of an already seen step must not re-animate'
  );

  // Switching to another conversation ('conv-b') -> 0 entering rows
  const otherConvStep = { stepIndex: 99, agentCascadeId: 'conv-b', modelShort: '4-carbon', inputTokens: 50 };
  stepTable.refs.renderStepTable([otherConvStep], 'conv-b', cols, 'zh-CN', {
    allConversationSteps: [otherConvStep],
    allowNewRowFade: true,
  });
  assert.equal(
    stepTable.refs.stepsTbody.children.some((tr) => tr.classList.contains('is-step-entering')),
    false,
    'Switching conversation must not trigger row fade-in'
  );
  stepTable.destroy();

  // 10. TrendAreaChart tooltip arms 0.15s .is-tracking transition after initial snap and follows pointer steadily without top/bottom jumps
  const trendChart = createTrendAreaChart();
  Object.assign(trendChart.el, {
    clientWidth: 460,
    offsetHeight: 210,
    getBoundingClientRect: () => ({ left: 0, top: 240, width: 460, height: 210, right: 460, bottom: 450 }),
  });
  const tipEl = trendChart.el.querySelector('.trend-tooltip');
  Object.assign(tipEl, { offsetWidth: 216, offsetHeight: 82 });
  const plotStage = trendChart.el.querySelector('.trend-plot-stage');
  const trendPeakPill = trendChart.el.querySelector('.trend-peak-pill');
  const svgEl = trendChart.el.querySelector('.trend-svg');
  svgEl.getBoundingClientRect = () => ({ left: 0, top: 246, width: 460, height: 184, right: 460, bottom: 430 });
  // Zero-data slots must keep peak pill hidden even after hover + mouseleave
  trendChart.update([{ index: 0, label: '00:53', fullLabel: '11月25日 00:53 - 00:54', tokens: 0, calls: 0, costUsd: 0 }]);
  assert.equal(trendPeakPill.hasAttribute('hidden'), true, 'Zero-data chart must hide peak pill');
  plotStage.dispatchEvent({ type: 'mousemove', clientX: 200, clientY: 340 });
  plotStage.dispatchEvent({ type: 'mouseleave' });
  assert.equal(trendPeakPill.hasAttribute('hidden'), true, 'Peak pill stays hidden after mouseleave on zero-data chart');

  const trendSlots = [
    { index: 0, label: '00:00', fullLabel: '11月19日 00:00 - 01:00', tokens: 1000, calls: 2, costUsd: 0.1 },
    { index: 1, label: '10:00', fullLabel: '11月19日 10:00 - 11:00', tokens: 25_000_000, calls: 80, costUsd: 6.37 },
  ];
  trendChart.update(trendSlots);
  assert.equal(trendPeakPill.hasAttribute('hidden'), false, 'Non-zero chart shows peak pill');
  queuedRaf = null;
  plotStage.dispatchEvent({ type: 'mousemove', clientX: 80, clientY: 360 });
  const firstY = tipEl.style.getPropertyValue('--tip-y');
  assert.equal(firstY, '24px');
  assert.equal(tipEl.classList.contains('is-tracking'), false);
  queuedRaf?.();
  assert.equal(tipEl.classList.contains('is-tracking'), true);

  // Sweeping horizontally from valley to peak at steady cursor Y keeps --tip-y rock steady (no top/bottom ping-pong)
  plotStage.dispatchEvent({ type: 'mousemove', clientX: 400, clientY: 360 });
  assert.equal(tipEl.style.getPropertyValue('--tip-y'), firstY);
  assert.equal(tipEl.classList.contains('is-tracking'), true);
  // Moving cursor vertically shifts --tip-y smoothly with cursor
  plotStage.dispatchEvent({ type: 'mousemove', clientX: 400, clientY: 390 });
  assert.equal(tipEl.style.getPropertyValue('--tip-y'), '54px');

  tipEl.offsetHeight = 106;
  trendChart.update([
    trendSlots[0],
    { ...trendSlots[1], modelSegments: [{ key: 'model', label: 'Model', pctText: '100%' }] },
  ]);
  assert.equal(tipEl.querySelectorAll('.cons-pop-model-row').length, 1);
  assert.equal(tipEl.style.getPropertyValue('--tip-y'), '30px');

  plotStage.dispatchEvent({ type: 'mousemove', clientX: 430, clientY: 390 });
  assert.equal(tipEl.style.getPropertyValue('--tip-x'), '240px');
  tipEl.offsetWidth = 244;
  trendChart.update([
    trendSlots[0],
    {
      ...trendSlots[1],
      tokens: 99_000_000,
      calls: 999,
      costUsd: 99.99,
      modelSegments: [{ key: 'model', label: 'Model', pctText: '100%' }],
    },
  ]);
  assert.equal(
    tipEl.style.getPropertyValue('--tip-x'),
    '212px',
    'Live metric changes on the same slot must invalidate tooltip sizeKey and re-clamp X'
  );

  tipEl.offsetWidth = 260;
  setI18nLanguage('en-US');
  trendChart.update([
    trendSlots[0],
    {
      ...trendSlots[1],
      customTitle: 'Fixed Window',
      tokens: 99_000_000,
      calls: 999,
      costUsd: 99.99,
      modelSegments: [{ key: 'model', label: 'Model', pctText: '100%' }],
    },
  ]);
  assert.equal(tipEl.style.getPropertyValue('--tip-x'), '196px');
  tipEl.offsetWidth = 280;
  setI18nLanguage('zh-CN');
  trendChart.update([
    trendSlots[0],
    {
      ...trendSlots[1],
      customTitle: 'Fixed Window',
      tokens: 99_000_000,
      calls: 999,
      costUsd: 99.99,
      modelSegments: [{ key: 'model', label: 'Model', pctText: '100%' }],
    },
  ]);
  assert.equal(
    tipEl.style.getPropertyValue('--tip-x'),
    '176px',
    'Switching locale on an open fixed-title tooltip must invalidate sizeKey for localized calls text'
  );
  trendChart.destroy();

  // 11. ContextWindowWidget + LiveActivityWidget use pure SVG chevrons and animate expand/collapse under [data-modern-ui="true"]
  document.documentElement.setAttribute('data-modern-ui', 'true');
  const ctxWidget = ContextWindowWidget({});
  document.body.appendChild(ctxWidget.el);
  const subAgents = Array.from({ length: 8 }, (_, idx) => ({
    agentId: `sub-${idx + 1}`,
    cascadeId: `sub-${idx + 1}`,
    index: idx + 1,
    agentKind: 'swarm_worker',
    agentOrdinal: idx + 1,
    isMain: false,
    stepCount: 5,
    context: { usedPct: 15 + idx },
  }));
  ctxWidget.refs.update({
    data: {
      settings: { language: 'zh-CN' },
      activeConversation: {
        cascadeId: 'conv-ctx-anim',
        hasSubagents: true,
        agents: [
          { agentId: 'main', cascadeId: 'conv-ctx-anim', isMain: true, stepCount: 10, context: { usedPct: 40 } },
          ...subAgents,
        ],
        aggregated: { activeAgentId: 'main', activeAgentKind: 'main' },
      },
    },
  });

  const moreBtn = ctxWidget.el.querySelector('.ctx-agent-pill.is-more-toggle');
  assert.ok(moreBtn, 'Overflowing agent pills render .is-more-toggle pill');
  assert.doesNotMatch(moreBtn.textContent, /[▾▴▸]/, 'Zero Unicode arrow characters in toggle text');
  assert.equal(moreBtn.querySelector('.ctx-toggle-chevron')?.hasAttribute('hidden'), false);
  assert.equal(moreBtn.classList.contains('is-expanded'), false);

  const inspectorBar = ctxWidget.el.querySelector('.ctx-inspector-bar');
  const pillGroup = ctxWidget.el.querySelector('.ctx-pill-group');
  Object.assign(inspectorBar, { offsetHeight: 22 });
  Object.assign(pillGroup, { offsetHeight: 74 });

  moreBtn.onclick(); // Expand
  assert.equal(inspectorBar.style.height, '74px');
  const collapseBtn = ctxWidget.el.querySelector('.ctx-agent-pill.is-more-toggle');
  assert.equal(collapseBtn.textContent, '收起');
  assert.equal(collapseBtn.classList.contains('is-expanded'), true);
  inspectorBar.ontransitionend?.({ target: inspectorBar });
  assert.equal(inspectorBar.style.height, '');

  // Collapse back smoothly
  Object.assign(inspectorBar, { offsetHeight: 74 });
  Object.assign(pillGroup.children[0], { offsetHeight: 22, offsetTop: 0 });
  collapseBtn.onclick();
  assert.equal(collapseBtn.classList.contains('is-expanded'), false);
  assert.equal(inspectorBar.style.height, '22px');
  inspectorBar.ontransitionend?.({ target: inspectorBar });
  assert.equal(inspectorBar.style.height, '');
  ctxWidget.destroy();

  // LiveActivityWidget SVG chevron + smooth collapse/expand under [data-modern-ui="true"]
  const animLive = LiveActivityWidget({ defaultExpandRunningSubs: true });
  document.body.appendChild(animLive.el);
  animLive.refs.update({
    items: [
      {
        cascadeId: 'conv-live-anim',
        title: 'Swarm Session',
        isMainRunning: true,
        subagentCount: 2,
        swarmCount: 2,
        runningSubagentCount: 0,
        subagents: [
          { cascadeId: 'sw-1', index: 1, agentKind: 'swarm_worker', role: '@w1', isRunning: false, stepCount: 4 },
          { cascadeId: 'sw-2', index: 2, agentKind: 'swarm_worker', role: '@w2', isRunning: false, stepCount: 6 },
        ],
      },
    ],
  });
  const liveToggleBtn = animLive.el.querySelector('.live-sub-toggle');
  const liveScrollHost = animLive.el.querySelector('.live-sub-scroll-host');
  assert.equal(liveToggleBtn.textContent, '蜂群 (2)');
  assert.ok(liveToggleBtn.querySelector('.live-sub-toggle-chevron'));
  assert.equal(liveToggleBtn.classList.contains('is-expanded'), false);

  Object.assign(liveScrollHost, { offsetHeight: 64, scrollHeight: 64 });
  liveToggleBtn.onclick({ stopPropagation() {} }); // Expand
  assert.equal(liveToggleBtn.classList.contains('is-expanded'), true);
  assert.equal(liveScrollHost.hasAttribute('hidden'), false);
  assert.equal(liveScrollHost.classList.contains('is-sub-animating'), true);
  assert.equal(liveScrollHost.style.height, '64px');
  // Opacity finishes earlier than height -> must NOT cut off height transition early
  liveScrollHost.ontransitionend?.({ target: liveScrollHost, propertyName: 'opacity' });
  assert.equal(liveScrollHost.style.height, '64px');
  assert.equal(liveScrollHost.classList.contains('is-sub-animating'), true);
  liveScrollHost.ontransitionend?.({ target: liveScrollHost, propertyName: 'height' });
  assert.equal(liveScrollHost.style.height, '');
  assert.equal(liveScrollHost.classList.contains('is-sub-animating'), false);

  liveToggleBtn.onclick({ stopPropagation() {} }); // Collapse
  assert.equal(liveToggleBtn.classList.contains('is-expanded'), false);
  assert.equal(liveScrollHost.style.height, '0px');
  assert.equal(liveScrollHost.classList.contains('is-sub-animating'), true);
  liveScrollHost.ontransitionend?.({ target: liveScrollHost, propertyName: 'opacity' });
  assert.equal(liveScrollHost.hasAttribute('hidden'), false);
  liveScrollHost.ontransitionend?.({ target: liveScrollHost, propertyName: 'height' });
  assert.equal(liveScrollHost.hasAttribute('hidden'), true);
  assert.equal(liveScrollHost.classList.contains('is-sub-animating'), false);
  animLive.destroy();
  document.documentElement.removeAttribute('data-modern-ui');
});

test('saveSettingsPatch prevents stale in-flight telemetry polls from snapping settings back and commits UI preferences without blocking on forced telemetry', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevTelState = { ...telemetryStore.getState() };

  const { document } = createMockDom();
  globalThis.document = document;

  const baseSettings = {
    language: 'zh-CN',
    themeAccent: 'host',
    fontScale: 'md',
    experimentalModernUi: false,
    windowMountMode: 'dual',
    enableWindowOverlay: true,
  };
  const diskSettings = { ...baseSettings };
  telemetryStore.setState(
    { telemetry: { settings: { ...baseSettings }, activeConversation: { stepCount: 1 } } },
    { sync: true }
  );

  let resolveStalePoll = null;
  let resolveSlowPost = null;
  let telemetryGetCalls = 0;
  const postOrder = [];

  globalThis.window = {
    location: { pathname: '/' },
    sidecar: {
      fetch: async (url, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        if (method === 'GET' && String(url).startsWith('/api/telemetry')) {
          telemetryGetCalls += 1;
          if (telemetryGetCalls === 1) {
            // Simulate a slow poll that started BEFORE the user changed any setting
            return new Promise((resolve) => {
              resolveStalePoll = () =>
                resolve({
                  ok: true,
                  status: 200,
                  json: async () => ({
                    settings: { ...baseSettings },
                    activeConversation: { stepCount: 2 },
                  }),
                });
            });
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              settings: { ...diskSettings },
              activeConversation: { stepCount: 3 },
            }),
          };
        }
        if (method === 'POST' && url === '/api/settings') {
          const body = JSON.parse(opts.body);
          postOrder.push(body);
          if (postOrder.length === 1) {
            return new Promise((resolve) => {
              resolveSlowPost = () => {
                Object.assign(diskSettings, body);
                resolve({ ok: true, status: 200, json: async () => ({ ...diskSettings }) });
              };
            });
          }
          Object.assign(diskSettings, body);
          return { ok: true, status: 200, json: async () => ({ ...diskSettings }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };

  t.after(() => {
    stopAsyncTelemetryLoop();
    telemetryStore.setState(prevTelState, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  // 1. Start background telemetry poll (capturing stale settings: experimentalModernUi=false, fontScale='md')
  const stalePollPromise = fetchTelemetry({ force: false });
  assert.equal(telemetryGetCalls, 1);

  // 2. While poll is in flight, user toggles experimentalModernUi -> true AND rapidly switches fontScale -> 'lg'
  const save1 = saveSettingsPatch({ experimentalModernUi: true });
  const save2 = saveSettingsPatch({ fontScale: 'lg' });
  assert.equal(telemetryStore.getState().telemetry.settings.experimentalModernUi, true);
  assert.equal(telemetryStore.getState().telemetry.settings.fontScale, 'lg');

  // 3. Stale poll returns BEFORE POST finishes -> live stepCount updates to 2, yet settings NEVER snap back!
  resolveStalePoll();
  await stalePollPromise;
  assert.equal(telemetryStore.getState().telemetry.activeConversation.stepCount, 2);
  assert.equal(
    telemetryStore.getState().telemetry.settings.experimentalModernUi,
    true,
    'Stale in-flight poll must not revert pending experimentalModernUi'
  );
  assert.equal(
    telemetryStore.getState().telemetry.settings.fontScale,
    'lg',
    'Stale in-flight poll must not revert pending fontScale'
  );

  // 4. First POST completes; second serialized POST executes right after -> both settle WITHOUT forcing extra telemetry GET
  resolveSlowPost();
  await Promise.all([save1, save2]);
  assert.deepEqual(postOrder, [{ experimentalModernUi: true }, { fontScale: 'lg' }]);
  assert.equal(
    telemetryGetCalls,
    1,
    'Pure UI setting patches must not block on an unnecessary forced /api/telemetry reload'
  );
  assert.equal(telemetryStore.getState().telemetry.settings.experimentalModernUi, true);
  assert.equal(telemetryStore.getState().telemetry.settings.fontScale, 'lg');

  // 5. Subsequent fresh poll started after commit observes authoritative diskSettings and retires local overlay cleanly
  await fetchTelemetry({ force: false });
  assert.equal(telemetryGetCalls, 2);
  assert.equal(telemetryStore.getState().telemetry.activeConversation.stepCount, 3);
  assert.equal(telemetryStore.getState().telemetry.settings.experimentalModernUi, true);
  assert.equal(telemetryStore.getState().telemetry.settings.fontScale, 'lg');
});

test('StepTableWidget virtualizes large sessions (>80 rows) with exact turn-rail boundaries, stable zebra parity, live fade-in, and zero blank top gap on tab return', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document: mockDoc } = createMockDom();
  globalThis.document = mockDoc;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const stepTable = StepTableWidget({});
  const { stepsTablePane, stepsTableEl, stepsTbody, renderStepTable } = stepTable.refs;
  stepsTablePane.clientHeight = 500;
  stepsTablePane.clientWidth = 520;
  stepsTablePane.scrollTop = 0;

  const cols = ['step', 'model', 'tps', 'ttft', 'tokens_combo', 'cache', 'cost'];
  const makeStep = (idx, extra = {}) => ({
    stepIndex: idx,
    modelShort: idx % 5 === 0 ? '4-neon' : '4-carbon',
    tokPerSec: idx % 17 === 0 ? null : 62.5,
    selectedSpeedReason: idx % 17 === 0 ? 'below_min_output' : null,
    ttftSec: 1.2,
    inputTokens: 1200,
    cacheReadTokens: 80000,
    outputTokens: 600,
    thinkingTokens: 200,
    responseTokens: 400,
    contextTokens: 81800,
    cacheHitPct: 98.5,
    costUsd: 0.021,
    turnIndex: Math.floor((idx - 1) / 4) + 1,
    isTurnStart: (idx - 1) % 4 === 0,
    isLatestTurn: idx > 1718,
    turnPromptClean: `Turn ${Math.floor((idx - 1) / 4) + 1}`,
    ...extra,
  });

  // 1. Small dataset (<=80 rows) stays direct without virtualization or spacers
  const smallSteps = Array.from({ length: 12 }, (_, i) => makeStep(12 - i));
  renderStepTable(smallSteps, 'conv-small', cols, 'zh-CN', {
    showStepTurnRail: true,
    allConversationSteps: smallSteps,
    allowNewRowFade: false,
  });
  assert.equal(stepsTableEl.classList.contains('is-virtualized'), false);
  assert.equal(stepsTbody.children.length, 12);
  assert.equal(
    stepsTbody.children.some((tr) => tr.classList.contains('step-vspacer')),
    false
  );

  // 2. Large 1,722-step session activates transparent virtual windowing
  const isRealRow = (tr) =>
    !tr.classList.contains('step-vspacer') && !tr.classList.contains('step-vsizer');
  const totalSteps = 1722;
  const bigSteps = Array.from({ length: totalSteps }, (_, i) =>
    makeStep(
      totalSteps - i,
      i === 900
        ? { modelShort: '4-hydrogen', modelLabel: 'Gemini 4 Hydrogen', isCompactionStep: true }
        : {}
    )
  );
  const t0 = performance.now();
  renderStepTable(bigSteps, 'conv-big', cols, 'zh-CN', {
    showStepTurnRail: true,
    allConversationSteps: bigSteps,
    allowNewRowFade: false,
  });
  const initialRenderMs = performance.now() - t0;
  assert.equal(stepsTableEl.classList.contains('is-virtualized'), true);
  assert.equal(stepsTableEl.classList.contains('has-turn-rail'), true);

  const initialRealRows = stepsTbody.children.filter(isRealRow);
  const initialSpacers = stepsTbody.children.filter((tr) => tr.classList.contains('step-vspacer'));
  const initialSizers = stepsTbody.children.filter((tr) => tr.classList.contains('step-vsizer'));
  assert.equal(initialSizers.length, 1, 'Virtualized table mounts one zero-height global width sizer row');
  assert.match(
    initialSizers[0].children[1].textContent,
    /^hydrogen$/,
    'Sizer row pre-measures global widest model from off-screen row #900 on frame 1'
  );
  assert.ok(
    initialRealRows.length >= 25 && initialRealRows.length < 75,
    `Expected bounded mounted row window, got ${initialRealRows.length}`
  );
  assert.equal(initialSpacers.length, 1, 'At scrollTop=0 only bottom spacer should be mounted');
  assert.equal(initialRealRows[0].children[0].textContent, '#1722');
  assert.equal(initialRealRows[0].classList.contains('is-stripe-even'), false, 'Logical row 0 is odd');
  assert.equal(initialRealRows[1].classList.contains('is-stripe-even'), true, 'Logical row 1 is even');

  // 2.5 Hysteresis: small wheel scroll inside overscan margin skips DOM updates completely
  const initialSnapshot = [...initialRealRows];
  stepsTablePane.scrollTop = 56;
  stepsTablePane.dispatchEvent({ type: 'scroll' });
  const afterSmallScroll = stepsTbody.children.filter(isRealRow);
  assert.equal(afterSmallScroll.length, initialSnapshot.length);
  assert.equal(
    afterSmallScroll[0],
    initialSnapshot[0],
    'Small scroll within hysteresis margin must keep mounted rows untouched'
  );

  // 3. Scrolling mid-table shifts window, mounts both spacers, keeps logical parity & seamless turn-rail boundary
  const initialRowSet = new Set(initialSnapshot);
  stepsTablePane.scrollTop = 24000;
  stepsTablePane.dispatchEvent({ type: 'scroll' });
  const midRealRows = stepsTbody.children.filter(isRealRow);
  const midSpacers = stepsTbody.children.filter((tr) => tr.classList.contains('step-vspacer'));
  assert.equal(midSpacers.length, 2, 'Mid-scroll must mount both top and bottom spacers');
  assert.ok(midRealRows.length >= 25 && midRealRows.length < 75);
  assert.equal(
    midRealRows.some((tr) => tr.classList.contains('is-step-entering')),
    false,
    'Scrolling into historical rows must never trigger new-row fade-in animation'
  );

  // 3.5 Second distant jump recycles pooled <tr> nodes from the first jump (zero fresh allocations)
  stepsTablePane.scrollTop = 36000;
  stepsTablePane.dispatchEvent({ type: 'scroll' });
  const farRealRows = stepsTbody.children.filter(isRealRow);
  assert.ok(
    farRealRows.some((tr) => initialRowSet.has(tr)),
    'Distant jump must recycle previously unmounted <tr> nodes from rowPool'
  );
  assert.equal(
    stepTable.refs.stepsTheadRow.children.every((th) => !th.style.minWidth),
    true,
    'Scrolling must never ratchet th.style.minWidth and clip trailing columns'
  );
  // Return to mid-table to continue boundary checks
  stepsTablePane.scrollTop = 24000;
  stepsTablePane.dispatchEvent({ type: 'scroll' });
  const midCheckRows = stepsTbody.children.filter(isRealRow);

  // Verify logical zebra parity & turn-rail boundary continuity on first & last mounted mid rows
  for (const tr of midCheckRows) {
    const stepNum = Number(tr.children[0].textContent.replace(/^#/, ''));
    const logicalIdx = totalSteps - stepNum;
    assert.equal(
      tr.classList.contains('is-stripe-even'),
      logicalIdx % 2 === 1,
      `Row #${stepNum} (logicalIdx=${logicalIdx}) must preserve exact logical zebra parity`
    );
  }
  const firstMidRow = midCheckRows[0];
  const firstMidStepNum = Number(firstMidRow.children[0].textContent.replace(/^#/, ''));
  const firstMidIdx = totalSteps - firstMidStepNum;
  const expectedHasUp = bigSteps[firstMidIdx - 1]?.turnIndex === bigSteps[firstMidIdx]?.turnIndex;
  const firstMidRail = firstMidRow.querySelector('.turn-rail');
  assert.ok(firstMidRail, 'Mid-table virtualized row must preserve turn-rail element');
  assert.equal(
    firstMidRail.classList.contains('has-up'),
    expectedHasUp,
    'First mounted row in virtual window must compute has-up from real adjacent step outside window'
  );

  // 4. Simulating tab switch away & back (display:none resets scrollTop to 0 with unchanged bigSteps reference)
  stepsTablePane.scrollTop = 0;
  renderStepTable(bigSteps, 'conv-big', cols, 'zh-CN', {
    showStepTurnRail: true,
    allConversationSteps: bigSteps,
    allowNewRowFade: false,
  });
  const returnedRealRows = stepsTbody.children.filter(isRealRow);
  const returnedSpacers = stepsTbody.children.filter((tr) => tr.classList.contains('step-vspacer'));
  assert.equal(returnedSpacers.length, 1, 'Returning to scrollTop=0 must drop top spacer immediately');
  assert.equal(returnedRealRows[0].children[0].textContent, '#1722');
  assert.equal(stepsTablePane.classList.contains('is-scrolled'), false);
  assert.equal(stepsTbody.style.getPropertyValue('--step-scroll-top') || '', '');

  // 5. Live new step prepended at top animates ONLY the new row even when virtualized
  const nextBigSteps = [makeStep(1723, { isLatestTurn: true }), ...bigSteps];
  renderStepTable(nextBigSteps, 'conv-big', cols, 'zh-CN', {
    showStepTurnRail: true,
    allConversationSteps: nextBigSteps,
    allowNewRowFade: true,
  });
  const liveRealRows = stepsTbody.children.filter(isRealRow);
  assert.equal(liveRealRows[0].children[0].textContent, '#1723');
  assert.equal(liveRealRows[0].classList.contains('is-step-entering'), true);
  assert.equal(liveRealRows[1].classList.contains('is-step-entering'), false);

  // 6. Narrowing filter below threshold cleanly exits virtualization
  const filteredSteps = nextBigSteps.slice(0, 20);
  renderStepTable(filteredSteps, 'conv-big', cols, 'zh-CN', {
    showStepTurnRail: true,
    allConversationSteps: nextBigSteps,
    allowNewRowFade: false,
  });
  assert.equal(stepsTableEl.classList.contains('is-virtualized'), false);
  assert.equal(stepsTbody.children.length, 20);
  assert.equal(
    stepsTbody.children.some((tr) => !isRealRow(tr)),
    false
  );

  // Verify compiled CSS ships virtualized zebra striping, sizer, spacer, and overflow-anchor rules
  const builtStyles = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(builtStyles, /\.data-table\.is-virtualized\s+tbody\s+tr\.is-stripe-even/);
  assert.match(builtStyles, /tr\.step-vspacer td\.step-vspacer-cell\s*\{[^}]*border:\s*none !important;/);
  assert.match(builtStyles, /tr\.step-vsizer td\s*\{[^}]*border:\s*none !important;/);
  assert.match(builtStyles, /\.step-vsizer-inner/);
  assert.match(builtStyles, /overflow-anchor:\s*none;/);
  assert.ok(initialRenderMs < 150, `Virtualized 1722-row initial render should stay fast (was ${initialRenderMs.toFixed(1)}ms)`);

  stepTable.destroy();
});

test('CustomSelect collision detection clamps left/right overflow and flips upward near bottom boundary', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    getComputedStyle: () => ({ overflow: 'visible', overflowX: 'visible', overflowY: 'visible' }),
    addEventListener() {},
    removeEventListener() {},
  };

  let selectComp = null;
  t.after(() => {
    selectComp?.destroy?.();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const shell = document.createElement('div');
  shell.className = 'wm-popover-panel';
  shell.getBoundingClientRect = () => ({ left: 20, top: 40, right: 560, bottom: 620, width: 540, height: 580 });
  document.body.appendChild(shell);

  selectComp = CustomSelect({
    className: 'steps-inline-scope-select',
    modelValue: 'all',
    options: [
      { value: 'all', label: '全部汇总', meta: '1994步' },
      { value: 'main', label: '主代理', meta: '1759步' },
      { value: 'w1', label: '蜂群 #1 · @entry-runtime', meta: '17步' },
    ],
  });
  shell.appendChild(selectComp.el);

  const menuEl = selectComp.refs.menuEl;
  const triggerBtn = selectComp.refs.triggerBtn;

  // 1. Trigger near left edge with a wide 260px menu whose raw layout overflows left (-50 < 26)
  selectComp.el.getBoundingClientRect = () => ({ left: 90, top: 100, right: 190, bottom: 124, width: 100, height: 24 });
  triggerBtn.getBoundingClientRect = () => ({ left: 90, top: 100, right: 190, bottom: 124, width: 100, height: 24 });
  menuEl.offsetWidth = 260;
  menuEl.offsetHeight = 180;
  menuEl.scrollHeight = 180;
  menuEl.getBoundingClientRect = () => ({ left: -50, top: 128, right: 210, bottom: 308, width: 260, height: 180 });

  triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(menuEl.style.left, '0px');
  assert.equal(menuEl.style.right, 'auto');
  assert.equal(menuEl.classList.contains('is-above'), false);

  // 2. Trigger near right edge (460..540) overflows right (460+260 > 554) -> right-aligns cleanly inside shell
  triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} }); // close
  selectComp.el.getBoundingClientRect = () => ({ left: 460, top: 100, right: 540, bottom: 124, width: 80, height: 24 });
  triggerBtn.getBoundingClientRect = () => ({ left: 460, top: 100, right: 540, bottom: 124, width: 80, height: 24 });
  menuEl.getBoundingClientRect = () => ({ left: 460, top: 128, right: 720, bottom: 308, width: 260, height: 180 });

  triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} }); // reopen
  assert.equal(menuEl.style.left, '-180px', 'Right-edge menu shifts left to align with trigger right edge (540-260=280, offset=-180)');
  assert.equal(menuEl.style.right, 'auto');

  // 3. Trigger near bottom edge (580..604) flips upward (.is-above)
  triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} }); // close
  selectComp.el.getBoundingClientRect = () => ({ left: 90, top: 580, right: 190, bottom: 604, width: 100, height: 24 });
  triggerBtn.getBoundingClientRect = () => ({ left: 90, top: 580, right: 190, bottom: 604, width: 100, height: 24 });
  menuEl.getBoundingClientRect = () => ({ left: 90, top: 608, right: 350, bottom: 788, width: 260, height: 180 });

  triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} }); // reopen
  assert.equal(menuEl.classList.contains('is-above'), true);
  assert.equal(menuEl.style.bottom, 'calc(100% + 4px)');
  assert.equal(menuEl.style.top, 'auto');
});

test('Capsule odometer digit rolling (0.15s) and color transition (0.1s) stay strictly isolated to Modern UI', (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  let reducedMotion = false;
  globalThis.document = document;
  globalThis.window = {
    document,
    matchMedia: (query) => ({
      get matches() {
        return query === '(prefers-reduced-motion: reduce)' && reducedMotion;
      },
    }),
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  // Attach a lightweight WAAPI spy on mock nodes supporting timing progress for early vs late retargeting
  const animLog = [];
  const origCreateElement = document.createElement.bind(document);
  document.createElement = (tag) => {
    const node = origCreateElement(tag);
    node.animate = (keyframes, options) => {
      const entry = {
        node,
        keyframes,
        options,
        progress: 0,
        cancelled: false,
        finished: false,
        onfinish: null,
        oncancel: null,
        effect: {
          getComputedTiming() {
            return { progress: entry.progress };
          },
        },
        finish() {
          if (this.cancelled || this.finished) return;
          this.progress = 1;
          this.finished = true;
          this.onfinish?.();
        },
        cancel() {
          if (this.cancelled) return;
          this.cancelled = true;
          this.oncancel?.();
        },
      };
      animLog.push(entry);
      return entry;
    };
    return node;
  };

  // Tokenizer keys integer digits right-to-left by place value and fraction digits left-to-right
  const toks = tokenizeCapsuleOdometerText('37.2 t/s');
  assert.deepEqual(
    toks.map((x) => `${x.key}=${x.kind === 'digit' ? x.digit : x.text}`),
    ['n:0:i:1=3', 'n:0:i:0=7', 'n:0:dot=.', 'n:0:f:0=2', 's:0= t/s']
  );

  const host = document.createElement('div');
  const slotText = document.createElement('span');
  slotText.className = 'wm-slot-text wm-speed-text';
  host.appendChild(slotText);
  document.body.appendChild(host);

  // 1. Classic UI (no data-modern-ui): strictly plain text, zero odometer reels
  patchCapsuleOdometerText(slotText, '37.2 t/s', { resetKey: 'tps' });
  assert.equal(slotText.textContent, '37.2 t/s');
  assert.equal(slotText.querySelectorAll('.wm-od-digit').length, 0);
  assert.equal(slotText.hasAttribute('data-od-active'), false);
  assert.equal(animLog.length, 0);

  // 2. Enable Modern UI: builds 3 zero-offset single-glyph digit reels with no initial spin animation
  host.setAttribute('data-modern-ui', 'true');
  patchCapsuleOdometerText(slotText, '37.2 t/s', { resetKey: 'tps' });
  assert.equal(slotText.getAttribute('data-od-active'), '1');
  assert.equal(slotText.getAttribute('data-od-value'), '37.2 t/s');
  assert.equal(slotText.getAttribute('aria-label'), '37.2 t/s');
  assert.equal(animLog.length, 0, 'Initial mount settles directly at y=0 without spinning from 0');
  const reels1 = slotText.querySelectorAll('.wm-od-digit');
  assert.equal(reels1.length, 3);
  const tensTrack = reels1[0].querySelector('.wm-od-track');
  const onesTrack = reels1[1].querySelector('.wm-od-track');
  const fracTrack = reels1[2].querySelector('.wm-od-track');
  assert.equal(tensTrack.querySelector('.wm-od-current').textContent, '3');
  assert.equal(onesTrack.querySelector('.wm-od-current').textContent, '7');
  assert.equal(fracTrack.querySelector('.wm-od-current').textContent, '2');
  assert.equal(slotText.querySelectorAll('.wm-od-cell').length, 0, 'No 10-cell vertical strips mounted');
  assert.equal(slotText.querySelectorAll('.wm-od-old').length, 0, 'No outgoing glyph mounted at rest');
  assert.equal(tensTrack.style.getPropertyValue('--od-val'), '');

  // Update 37.2 -> 38.5 (same shape, increase): same DOM reels reused, only changed digits roll UP 100% -> 0
  patchCapsuleOdometerText(slotText, '38.5 t/s', { resetKey: 'tps' });
  const reels2 = slotText.querySelectorAll('.wm-od-digit');
  assert.equal(reels2[0], reels1[0]);
  assert.equal(reels2[1], reels1[1]);
  assert.equal(reels2[2], reels1[2]);
  assert.equal(tensTrack.querySelector('.wm-od-current').textContent, '3');
  assert.equal(onesTrack.querySelector('.wm-od-current').textContent, '8');
  assert.equal(fracTrack.querySelector('.wm-od-current').textContent, '5');
  assert.equal(tensTrack.querySelector('.wm-od-old'), null, 'Unchanged digit stays idle');
  assert.equal(onesTrack.querySelector('.wm-od-old').textContent, '7');
  assert.equal(onesTrack.querySelector('.wm-od-old').getAttribute('data-od-dir'), 'up');
  assert.equal(fracTrack.querySelector('.wm-od-old').textContent, '2');
  assert.equal(animLog.length, 2);
  assert.equal(animLog[0].node, onesTrack);
  assert.deepEqual(animLog[0].keyframes, [
    { transform: 'translate3d(0, 100%, 0)' },
    { transform: 'translate3d(0, 0, 0)' },
  ]);
  assert.equal(animLog[0].options.duration, 150);
  assert.equal(animLog[0].options.easing, 'cubic-bezier(0.22, 1, 0.36, 1)');
  assert.equal(animLog[1].node, fracTrack);

  // Finishing animations detaches transient .wm-od-old and leaves tracks cleanly at rest
  animLog[0].finish();
  animLog[1].finish();
  assert.equal(slotText.querySelectorAll('.wm-od-old').length, 0);

  // Early in-flight retarget (progress < 0.18, same direction): coalesces without teleporting intermediate digit
  patchCapsuleOdometerText(slotText, '39.6 t/s', { resetKey: 'tps' });
  assert.equal(animLog.length, 4);
  const earlyOnes = animLog[2];
  const earlyFrac = animLog[3];
  earlyFrac.progress = 0.08;
  patchCapsuleOdometerText(slotText, '39.7 t/s', { resetKey: 'tps' });
  assert.equal(earlyFrac.cancelled, false, 'Early retarget continues running animation smoothly');
  assert.equal(animLog.length, 4, 'Early retarget does not allocate a duplicate WAAPI animation');
  assert.equal(fracTrack.querySelector('.wm-od-old').textContent, '5', 'Original dominant outgoing digit stays on screen');
  assert.equal(fracTrack.querySelector('.wm-od-current').textContent, '7');

  // Late interruption (progress >= 0.18): cancels previous animation and starts fresh roll from visible digit
  earlyFrac.progress = 0.55;
  patchCapsuleOdometerText(slotText, '39.8 t/s', { resetKey: 'tps' });
  assert.equal(earlyOnes.cancelled, false, 'Unchanged ones digit continues cleanly');
  assert.equal(earlyFrac.cancelled, true, 'Late interruption cancels prior roll');
  assert.equal(animLog.length, 5);
  assert.equal(fracTrack.querySelectorAll('.wm-od-old').length, 1);
  assert.equal(fracTrack.querySelector('.wm-od-old').textContent, '7');
  assert.equal(fracTrack.querySelector('.wm-od-current').textContent, '8');
  earlyOnes.finish();
  animLog[4].finish();
  assert.equal(slotText.querySelectorAll('.wm-od-old').length, 0);

  // Same-frame bounce-back (39.8 -> 39.9 -> 39.8 at progress=0) cancels cleanly with no spurious reverse roll
  patchCapsuleOdometerText(slotText, '39.9 t/s', { resetKey: 'tps' });
  const bounceAnim = animLog[5];
  assert.equal(bounceAnim.progress, 0);
  patchCapsuleOdometerText(slotText, '39.8 t/s', { resetKey: 'tps' });
  assert.equal(bounceAnim.cancelled, true, 'Same-frame bounce back cancels unpainted animation');
  assert.equal(animLog.length, 6, 'Same-frame bounce back does not start a reverse animation');
  assert.equal(fracTrack.querySelector('.wm-od-old'), null);
  assert.equal(fracTrack.querySelector('.wm-od-current').textContent, '8');

  // Structural digit-count changes roll the whole numeric group cleanly (no fake frame-0 values like 3.3s / 199 / 00.4 / 19%)
  // while STILL preserving surviving .wm-od-digit DOM node identity inside .wm-od-group
  const speedGroup = slotText.querySelector('.wm-od-group');
  patchCapsuleOdometerText(slotText, '9.4 t/s', { resetKey: 'tps' });
  const reels3 = slotText.querySelectorAll('.wm-od-digit');
  assert.equal(reels3.length, 2);
  assert.equal(reels3[0], reels1[1], 'Ones-place reel stays mounted across 2-digit -> 1-digit shrink');
  assert.equal(reels3[1], reels1[2], 'Tenths-place reel stays mounted');
  assert.equal(onesTrack.querySelector('.wm-od-current').textContent, '9');
  assert.equal(fracTrack.querySelector('.wm-od-current').textContent, '4');
  assert.equal(onesTrack.querySelector('.wm-od-old'), null, 'Per-digit old glyph suppressed during whole-group shape roll');
  assert.equal(fracTrack.querySelector('.wm-od-old'), null);
  assert.equal(animLog.length, 7);
  assert.equal(animLog[6].node, speedGroup);
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').textContent, '39.8');
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').getAttribute('data-od-dir'), 'down');
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').getAttribute('data-od-align'), 'right');
  assert.deepEqual(animLog[6].keyframes, [
    { transform: 'translate3d(0, -100%, 0)' },
    { transform: 'translate3d(0, 0, 0)' },
  ]);
  animLog[6].finish();
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old'), null);

  // 9.4 -> 12.6 (1-digit -> 2-digit grow) rolls whole group UP cleanly without flashing 19.4
  patchCapsuleOdometerText(slotText, '12.6 t/s', { resetKey: 'tps' });
  const reels4 = slotText.querySelectorAll('.wm-od-digit');
  assert.equal(reels4.length, 3);
  assert.equal(reels4[1], reels1[1], 'Ones-place reel stays mounted across 1-digit -> 2-digit grow');
  assert.equal(reels4[2], reels1[2], 'Tenths-place reel stays mounted');
  assert.equal(reels4[0].querySelector('.wm-od-current').textContent, '1');
  assert.equal(onesTrack.querySelector('.wm-od-current').textContent, '2');
  assert.equal(fracTrack.querySelector('.wm-od-current').textContent, '6');
  assert.equal(animLog.length, 8);
  assert.equal(animLog[7].node, speedGroup);
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').textContent, '9.4');
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').getAttribute('data-od-dir'), 'up');
  animLog[7].finish();

  // 99.9 t/s -> 100 t/s -> 99.4 t/s: whole-group rolls show real old values (99.9, 100) on frame 0
  patchCapsuleOdometerText(slotText, '99.9 t/s', { resetKey: 'tps' });
  for (const a of animLog) a.finish();
  const beforeCross100 = animLog.length;
  patchCapsuleOdometerText(slotText, '100 t/s', { resetKey: 'tps' });
  assert.equal(animLog.length, beforeCross100 + 1);
  assert.equal(animLog[beforeCross100].node, speedGroup);
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').textContent, '99.9');
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').getAttribute('data-od-dir'), 'up');
  animLog[beforeCross100].finish();

  patchCapsuleOdometerText(slotText, '99.4 t/s', { resetKey: 'tps' });
  assert.equal(animLog.length, beforeCross100 + 2);
  assert.equal(animLog[beforeCross100 + 1].node, speedGroup);
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').textContent, '100');
  assert.equal(speedGroup.querySelector(':scope > .wm-od-old').getAttribute('data-od-dir'), 'down');
  animLog[beforeCross100 + 1].finish();

  // Interrupted animation during unit/prefix change (989 -> 991 -> 1.0k, $0.009 -> $0.001 -> <$0.001)
  // MUST cancel ALL in-flight animations in that group, including digits whose value stayed identical (1 === 1)
  const tokText = document.createElement('span');
  tokText.className = 'wm-slot-text wm-tokens-text';
  host.appendChild(tokText);
  patchCapsuleOdometerText(tokText, '989', { resetKey: 'session_tokens' });
  const beforeTokRoll = animLog.length;
  patchCapsuleOdometerText(tokText, '991', { resetKey: 'session_tokens' });
  const inFlightTokAnims = animLog.slice(beforeTokRoll);
  assert.equal(inFlightTokAnims.length, 2, '989 -> 991 animates tens and ones');
  patchCapsuleOdometerText(tokText, '1.0k', { resetKey: 'session_tokens' });
  assert.ok(
    inFlightTokAnims.every((entry) => entry.cancelled),
    'Unit change cancels every active digit roll including unchanged ones digit (1 === 1)'
  );
  assert.equal(tokText.querySelectorAll('.wm-od-old').length, 0, 'No stale outgoing 9 survives into 1.0k');
  assert.equal(tokText.getAttribute('data-od-value'), '1.0k');

  const costText = document.createElement('span');
  costText.className = 'wm-slot-text wm-cost-text';
  host.appendChild(costText);
  patchCapsuleOdometerText(costText, '$0.009', { resetKey: 'cost' });
  const beforeCostRoll = animLog.length;
  patchCapsuleOdometerText(costText, '$0.001', { resetKey: 'cost' });
  const inFlightCostAnims = animLog.slice(beforeCostRoll);
  assert.equal(inFlightCostAnims.length, 1);
  patchCapsuleOdometerText(costText, '<$0.001', { resetKey: 'cost' });
  assert.equal(inFlightCostAnims[0].cancelled, true, 'Prefix change ($ -> <$) cancels active digit roll');
  assert.equal(costText.querySelectorAll('.wm-od-old').length, 0);

  // Prefix-only currency shape shrink ($10.00 -> $9.99) left-aligns outgoing group text so it never overlaps $
  patchCapsuleOdometerText(costText, '$10.00', { resetKey: 'cost' });
  for (const a of animLog) a.finish();
  patchCapsuleOdometerText(costText, '$9.99', { resetKey: 'cost' });
  const costGroupOld = costText.querySelector('.wm-od-group > .wm-od-old');
  assert.equal(costGroupOld.textContent, '10.00');
  assert.equal(costGroupOld.getAttribute('data-od-align'), 'left');
  for (const a of animLog) a.finish();

  // Multi-session semantic groupKeys preserve rolling on primary count when secondary count appears/disappears
  const multiText = document.createElement('span');
  multiText.className = 'wm-multi-label';
  host.appendChild(multiText);
  patchCapsuleOdometerText(multiText, '1 运行中', { resetKey: 'multi', groupKeys: ['running'] });
  const beforeMultiGrow = animLog.length;
  patchCapsuleOdometerText(multiText, '2 运行 · 1 子', {
    resetKey: 'multi',
    groupKeys: ['running', 'subs'],
  });
  assert.equal(
    animLog.length,
    beforeMultiGrow + 1,
    'Primary running count rolls smoothly even when secondary subagent count appears'
  );
  assert.equal(multiText.querySelectorAll('.wm-od-digit')[0].querySelector('.wm-od-old').textContent, '1');
  assert.equal(multiText.querySelectorAll('.wm-od-digit')[1].querySelector('.wm-od-old'), null);
  for (const a of animLog) a.finish();

  // prefers-reduced-motion skips WAAPI animations while updating digits cleanly in place
  const beforeReducedCount = animLog.length;
  reducedMotion = true;
  patchCapsuleOdometerText(slotText, '99.5 t/s', { resetKey: 'tps' });
  assert.equal(animLog.length, beforeReducedCount, 'Reduced motion suppresses WAAPI roll');
  assert.equal(slotText.getAttribute('data-od-value'), '99.5 t/s');
  reducedMotion = false;

  // document.hidden skips WAAPI animations while keeping final text up to date
  document.hidden = true;
  patchCapsuleOdometerText(slotText, '99.6 t/s', { resetKey: 'tps' });
  assert.equal(animLog.length, beforeReducedCount, 'Hidden document suppresses WAAPI roll');
  assert.equal(slotText.getAttribute('data-od-value'), '99.6 t/s');
  document.hidden = false;

  // 3. Disable Modern UI: cancels active animations and restores clean plain text with zero leftover odometer DOM
  patchCapsuleOdometerText(slotText, '99.8 t/s', { resetKey: 'tps' });
  const activeBeforeClassic = animLog[animLog.length - 1];
  host.removeAttribute('data-modern-ui');
  patchCapsuleOdometerText(slotText, '99.8 t/s', { resetKey: 'tps' });
  assert.equal(activeBeforeClassic.cancelled, true, 'Disabling Modern UI cancels in-flight roll');
  assert.equal(slotText.textContent, '99.8 t/s');
  assert.equal(slotText.querySelectorAll('.wm-od-digit').length, 0);
  assert.equal(slotText.hasAttribute('data-od-active'), false);

  // 4. Compiled CSS strictly scopes zero-transform odometer styles & 100ms color transition under [data-modern-ui="true"]
  const builtStyles = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(builtStyles, /\.steps-inline-scope-select\s+\.select-menu[\s\S]*?left:\s*auto;\s*right:\s*0;/);
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.select-menu,[\s\S]*?animation:\s*anim-modern-tip-fade\s+120ms/
  );
  assert.match(builtStyles, /\[data-modern-ui="true"\]\s+\.select-menu\.is-above/);
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.wm-od-track\s*\{[^}]*height:\s*18px;[^}]*line-height:\s*18px;/
  );
  assert.doesNotMatch(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.wm-od-track\s*\{[^}]*(?:transform:|--od-val)/,
    'Resting .wm-od-track must have no permanent transform or --od-val offset'
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.wm-od-old\[data-od-dir="up"\]\s*\{\s*top:\s*-100%;\s*\}/
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.wm-od-old\[data-od-dir="down"\]\s*\{\s*top:\s*100%;\s*\}/
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.wm-multi-label\s*\{[^}]*transition:\s*color\s+100ms/
  );
  assert.doesNotMatch(
    builtStyles,
    /(?:^|\n)\.wm-od-track\s*\{/,
    'Odometer CSS must ONLY exist under [data-modern-ui="true"]'
  );
  assert.doesNotMatch(
    builtStyles,
    /@starting-style\s*\{(?:[^{}]|\{[^{}]*\})*\.wm-od-track/,
    'Odometer must not use @starting-style spin from 0'
  );
  // 5. Floating chart tooltips animate with transforms.
  assert.match(
    builtStyles,
    /\.trend-tooltip\.is-rich-breakdown\s*\{[^}]*left:\s*0;[^}]*transform:\s*translate3d\(var\(--tip-x,\s*0px\),\s*var\(--tip-y,\s*0px\),\s*0\)/
  );
  assert.match(
    builtStyles,
    /\[data-modern-ui="true"\]\s+\.trend-tooltip\.is-rich-breakdown\.is-tracking\s*\{\s*transition:\s*transform\s+150ms\s+var\(--ease-modern\);\s*\}/
  );
  assert.match(
    builtStyles,
    /\.trend-tooltip\.is-floating-tip\s*\{[^}]*left:\s*0;[^}]*transform:\s*translate3d\(var\(--tip-x,\s*0px\),\s*var\(--tip-y,\s*0px\),\s*0\)/
  );

  // 6. Pending TTFT during a new step must NOT flash --s or destroy odometer reels before TTFT is calculated
  const capHost = document.createElement('div');
  capHost.setAttribute('data-modern-ui', 'true');
  const capSlots = [
    createCapsuleSlotNode(0, 'tps'),
    createCapsuleSlotNode(1, 'ttft'),
    createCapsuleSlotNode(2, 'context'),
    createCapsuleSlotNode(3, 'none'),
    createCapsuleSlotNode(4, 'none'),
  ];
  const capSeps = Array.from({ length: 4 }, () => document.createElement('span'));
  for (const s of capSlots) capHost.appendChild(s.el);
  document.body.appendChild(capHost);

  const slotKeys = ['tps', 'ttft', 'context'];

  // Poll 1: Step #10075 finished with ttft = 13.3s
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    slotKeys,
    buildCapsuleSlotContext({
      activeConversation: {
        cascadeId: 'df95cefc-791c-4ece-b433-d6ac4ad10316',
        isRunning: false,
        stepCount: 2131,
        latestTokPerSec: 7.4,
        latestTtftSec: 13.3,
        lastKnownTtftSec: 13.3,
        context: { totalTokens: 130000, compactionLimitTokens: 256000 },
      },
    })
  );
  assert.equal(capSlots[1].textSpan.getAttribute('data-od-value'), '13.3s');
  const ttftReelsStep1 = capSlots[1].textSpan.querySelectorAll('.wm-od-digit');
  assert.equal(ttftReelsStep1.length, 3);
  const savedOnesReel = ttftReelsStep1[1];
  const savedTenthsReel = ttftReelsStep1[2];

  // Poll 2: Step #10077 streaming (10.5 t/s, latestTtftSec = null while TTFT is not calculated yet, even without lastKnownTtftSec)
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    slotKeys,
    buildCapsuleSlotContext({
      activeConversation: {
        cascadeId: 'df95cefc-791c-4ece-b433-d6ac4ad10316',
        isRunning: true,
        stepCount: 2132,
        latestTokPerSec: 10.5,
        latestTtftSec: null,
        context: { totalTokens: 131000, compactionLimitTokens: 256000 },
      },
    })
  );
  assert.equal(
    capSlots[1].textSpan.getAttribute('data-od-value'),
    '13.3s',
    'TTFT slot keeps previous valid TTFT while new step TTFT is still pending'
  );
  const ttftReelsPending = capSlots[1].textSpan.querySelectorAll('.wm-od-digit');
  assert.equal(ttftReelsPending.length, 3);
  assert.equal(ttftReelsPending[1], savedOnesReel);
  assert.equal(ttftReelsPending[2], savedTenthsReel);

  // Poll 2b: Cold-mounted slot mid-generation resolves lastKnownTtftSec / recentSteps fallback instead of --s
  const coldSlotCtx = buildCapsuleSlotContext({
    activeConversation: {
      cascadeId: 'df95cefc-791c-4ece-b433-d6ac4ad10316',
      isRunning: true,
      stepCount: 2132,
      latestTokPerSec: 10.5,
      latestTtftSec: null,
      lastKnownTtftSec: 13.3,
      context: { totalTokens: 131000, compactionLimitTokens: 256000 },
    },
  });
  assert.equal(coldSlotCtx.ttft, 13.3);

  // Poll 3: Step #10077 TTFT calculated (8.4s) -> rolls whole group 13.3 -> 8.4 DOWN while preserving reel DOM nodes
  const beforeTtftResolve = animLog.length;
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    slotKeys,
    buildCapsuleSlotContext({
      activeConversation: {
        cascadeId: 'df95cefc-791c-4ece-b433-d6ac4ad10316',
        isRunning: true,
        stepCount: 2132,
        latestTokPerSec: 10.5,
        latestTtftSec: 8.4,
        lastKnownTtftSec: 8.4,
        context: { totalTokens: 131000, compactionLimitTokens: 256000 },
      },
    })
  );
  assert.equal(capSlots[1].textSpan.getAttribute('data-od-value'), '8.4s');
  const ttftReelsResolved = capSlots[1].textSpan.querySelectorAll('.wm-od-digit');
  assert.equal(ttftReelsResolved.length, 2);
  assert.equal(ttftReelsResolved[0], savedOnesReel, 'Ones reel stays mounted for 150ms roll');
  assert.equal(ttftReelsResolved[1], savedTenthsReel, 'Tenths reel stays mounted for 150ms roll');
  assert.equal(savedOnesReel.querySelector('.wm-od-current').textContent, '8');
  assert.equal(savedTenthsReel.querySelector('.wm-od-current').textContent, '4');
  const ttftAnims = animLog.slice(beforeTtftResolve);
  assert.equal(ttftAnims.length, 1, 'Digit-count shrink rolls as a single group animation so frame 0 shows 13.3s instead of 3.3s');
  const ttftGroupOld = capSlots[1].textSpan.querySelector('.wm-od-group > .wm-od-old');
  assert.equal(ttftGroupOld.textContent, '13.3');
  assert.equal(ttftGroupOld.getAttribute('data-od-dir'), 'down');

  // Poll 3b: Switching ctxAgent (main 51% -> subagent 12%) under unchanged all-agents scope resets context without rolling
  const beforeCtxAgentSwitch = animLog.length;
  const subCtxTelemetry = {
    activeConversation: {
      cascadeId: 'df95cefc-791c-4ece-b433-d6ac4ad10316',
      agentId: 'main',
      isRunning: true,
      stepCount: 2132,
      latestTokPerSec: 10.5,
      latestTtftSec: 8.4,
      lastKnownTtftSec: 8.4,
      context: { totalTokens: 131000, compactionLimitTokens: 256000 },
    },
  };
  const aggScope = {
    cascadeId: 'df95cefc-791c-4ece-b433-d6ac4ad10316',
    agentId: 'all',
    isRunning: true,
    stepCount: 2132,
    latestTokPerSec: 10.5,
    latestTtftSec: 8.4,
    lastKnownTtftSec: 8.4,
  };
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    slotKeys,
    buildCapsuleSlotContext(subCtxTelemetry, {
      scopedConv: aggScope,
      aggregated: aggScope,
      ctxAgent: { agentId: 'main', context: { totalTokens: 212480, compactionLimitTokens: 256000 } },
    })
  );
  assert.equal(capSlots[2].textSpan.getAttribute('data-od-value'), '83%');
  const afterMainCtx = animLog.length;
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    slotKeys,
    buildCapsuleSlotContext(subCtxTelemetry, {
      scopedConv: aggScope,
      aggregated: aggScope,
      ctxAgent: { agentId: 'sub-1', context: { totalTokens: 30720, compactionLimitTokens: 256000 } },
    })
  );
  assert.equal(capSlots[2].textSpan.getAttribute('data-od-value'), '12%');
  assert.equal(animLog.length, afterMainCtx, 'Context agent switch (main -> sub-1) resets without cross-agent roll');
  assert.ok(afterMainCtx >= beforeCtxAgentSwitch);

  // Poll 4: Switching to a different conversation with valid TTFT resets cleanly without cross-session roll
  const beforeSwitchAnimCount = animLog.length;
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    slotKeys,
    buildCapsuleSlotContext({
      activeConversation: {
        cascadeId: 'bbbbbbbb-1111-2222-3333-cccccccccccc',
        isRunning: false,
        stepCount: 4,
        latestTokPerSec: 95.0,
        latestTtftSec: 2.1,
        lastKnownTtftSec: 2.1,
        context: { totalTokens: 64000, compactionLimitTokens: 256000 },
      },
    })
  );
  assert.equal(animLog.length, beforeSwitchAnimCount, 'Conversation switch resets reels without cross-session rolling');
  assert.equal(capSlots[1].textSpan.getAttribute('data-od-value'), '2.1s');
  assert.equal(ttftAnims[0].cancelled, true, 'Conversation switch cancels previous slot animations');

  // Poll 5: Switching to a conversation with no TTFT resets cleanly to --s without leaking
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    slotKeys,
    buildCapsuleSlotContext({
      activeConversation: {
        cascadeId: 'dddddddd-7777-8888-9999-eeeeeeeeeeee',
        isRunning: false,
        stepCount: 8,
        latestTokPerSec: 120.5,
        latestTtftSec: null,
        recentSteps: [],
        context: { totalTokens: 64000, compactionLimitTokens: 256000 },
      },
    })
  );
  assert.equal(capSlots[1].textSpan.textContent, '--s');
  assert.equal(capSlots[1].textSpan.hasAttribute('data-od-active'), false);

  // Poll 5b: CSS-hidden slots under compact / ring-only layout skip WAAPI allocation without forced style reads
  const beforeCompactCount = animLog.length;
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    ['tps', 'ttft', 'context'],
    buildCapsuleSlotContext({
      activeConversation: {
        cascadeId: 'dddddddd-7777-8888-9999-eeeeeeeeeeee',
        isRunning: false,
        stepCount: 9,
        latestTokPerSec: 125.0,
        latestTtftSec: null,
        recentSteps: [],
        context: { totalTokens: 70000, compactionLimitTokens: 256000 },
      },
    }),
    { layoutMode: 'compact' }
  );
  const compactCtxAnims = animLog
    .slice(beforeCompactCount)
    .filter((entry) => capSlots[2].textSpan.contains(entry.node));
  assert.equal(compactCtxAnims.length, 0, 'Rank-3 slot hidden by compact layout skips WAAPI animations');
  assert.equal(capSlots[2].textSpan.getAttribute('data-od-value'), '27%');
  for (const a of animLog) a.finish();

  // Poll 6: Hiding a slot cancels active animations and clears stale odometer state
  const beforeHideCount = animLog.length;
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    ['tps', 'none', 'context'],
    buildCapsuleSlotContext({
      activeConversation: {
        cascadeId: 'dddddddd-7777-8888-9999-eeeeeeeeeeee',
        isRunning: false,
        stepCount: 10,
        latestTokPerSec: 132.0,
        latestTtftSec: null,
        recentSteps: [],
        context: { totalTokens: 76000, compactionLimitTokens: 256000 },
      },
    })
  );
  const tpsAnimsBeforeHide = animLog
    .slice(beforeHideCount)
    .filter((entry) => capSlots[0].textSpan.contains(entry.node));
  const ctxAnimsBeforeHide = animLog
    .slice(beforeHideCount)
    .filter((entry) => capSlots[2].textSpan.contains(entry.node));
  assert.ok(tpsAnimsBeforeHide.length > 0, 'Visible TPS slot rolls normally');
  assert.ok(ctxAnimsBeforeHide.length > 0, 'Visible context slot rolls normally');
  syncCapsuleSlotNodes(
    capSlots,
    capSeps,
    ['none', 'none', 'context'],
    buildCapsuleSlotContext({
      activeConversation: {
        cascadeId: 'dddddddd-7777-8888-9999-eeeeeeeeeeee',
        isRunning: false,
        stepCount: 10,
        latestTokPerSec: 132.0,
        latestTtftSec: null,
        recentSteps: [],
        context: { totalTokens: 76000, compactionLimitTokens: 256000 },
      },
    })
  );
  assert.ok(
    tpsAnimsBeforeHide.every((entry) => entry.cancelled),
    'Hiding a slot cancels its active digit animations'
  );
  assert.ok(
    ctxAnimsBeforeHide.every((entry) => !entry.cancelled),
    'Hiding another slot does not disturb visible slot animations'
  );
  assert.equal(capSlots[0].textSpan.hasAttribute('data-od-active'), false);
});

test('uiTheme setting defaults to liquid_glass, switches cleanly to classic (default), and scopes liquid-glass.css strictly', () => {
  const prevDoc = globalThis.document;
  const { document } = createMockDom();
  globalThis.document = document;
  try {
    applyAppearanceToRoot(document.documentElement, {});
    assert.equal(document.documentElement.getAttribute('data-ui-theme'), 'liquid-glass');
    assert.equal(document.documentElement.getAttribute('data-modern-ui'), 'true');

    applyAppearanceToRoot(document.documentElement, { uiTheme: 'default' });
    assert.equal(document.documentElement.getAttribute('data-ui-theme'), 'default');

    applyAppearanceToRoot(document.documentElement, { uiTheme: 'liquid_glass', modernUi: false });
    assert.equal(document.documentElement.getAttribute('data-ui-theme'), 'default');

    // Legacy persisted { modernUi: false } without uiTheme stays classic instead of claiming Liquid Glass
    assert.equal(normalizeFullSettings({ modernUi: false }).uiTheme, 'default');
    assert.equal(normalizeFullSettings({}).uiTheme, 'liquid_glass');

    const builtStyles = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    assert.match(builtStyles, /\[data-ui-theme="liquid-glass"\]\s+\.panel/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('SettingsView displays Classic when legacy modernUi is false and upgrades modernUi to true when selecting Liquid Glass', async () => {
  const { SettingsView } = await import('../src/views/SettingsView.js');
  const { telemetryStore } = await import('../src/store/telemetryStore.js');
  const { uiStore } = await import('../src/store/uiStore.js');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevTelemetry = telemetryStore.getState().telemetry;
  const prevUi = {
    activeView: uiStore.getState().activeView,
    monitorVisible: uiStore.getState().monitorVisible,
  };
  const { document, body } = createMockDom();
  const sentPatches = [];
  globalThis.document = document;
  globalThis.window = {
    document,
    sidecar: {
      fetch: async (url, init = {}) => {
        if (String(url).includes('/api/settings') && String(init.method || '').toUpperCase() === 'POST') {
          const patch = JSON.parse(init.body || '{}');
          sentPatches.push(patch);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              settings: normalizeFullSettings({ modernUi: false, ...patch }),
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };
  let view = null;
  try {
    uiStore.setState({ activeView: 'settings', monitorVisible: true });
    telemetryStore.setState({
      telemetry: {
        settings: { modernUi: false, uiTheme: 'liquid_glass', language: 'zh-CN' },
      },
    });
    view = SettingsView();
    body.appendChild(view.el);
    const uiThemeBtns = view.el.querySelectorAll('.segmented')[1].querySelectorAll('.seg-btn');
    assert.equal(uiThemeBtns[0].classList.contains('is-active'), false, 'Liquid Glass is not active while modernUi is false');
    assert.equal(uiThemeBtns[1].classList.contains('is-active'), true, 'Classic matches the rendered fallback');
    uiThemeBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sentPatches.at(-1), {
      uiTheme: 'liquid_glass',
      modernUi: true,
      experimentalModernUi: true,
    });
  } finally {
    view?.destroy?.();
    uiStore.setState(prevUi);
    telemetryStore.setState({ telemetry: prevTelemetry });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('StepTableWidget syncs the sticky header on scroll, viewport refresh, and row replacement', (t) => {
  const prevDoc = globalThis.document;
  globalThis.document = createMockDom().document;
  t.after(() => {
    globalThis.document = prevDoc;
  });

  for (const standalone of [false, true]) {
    const widget = StepTableWidget({ standalone });
    const { stepsTablePane: pane, stepsTbody: body, renderStepTable, refreshViewport } = widget.refs;
    const rows = [{ stepIndex: 2 }, { stepIndex: 1 }];
    const cols = ['step'];
    const isScrolled = () => pane.classList.contains('is-scrolled');
    const clipOffset = () => body.style.getPropertyValue('--step-scroll-top') || '';

    renderStepTable(rows, 'cid-header', cols, 'en-US');

    assert.equal(isScrolled(), false);
    pane.scrollTop = 0;
    pane.scrollLeft = 32;
    pane.dispatchEvent({ type: 'scroll' });
    assert.equal(isScrolled(), false, 'horizontal scroll keeps the header clear');

    pane.scrollTop = 0.5;
    pane.dispatchEvent({ type: 'scroll' });
    assert.equal(isScrolled(), true, 'the sticky surface appears as soon as rows move');
    assert.equal(clipOffset(), '0.5px');

    pane.scrollTop = 0;
    pane.dispatchEvent({ type: 'scroll' });
    assert.equal(isScrolled(), false, 'returning to the top clears the sticky surface');
    assert.equal(clipOffset(), '');

    pane.scrollTop = 18;
    refreshViewport();
    assert.equal(isScrolled(), true, 'refresh reads the scroll position without a scroll event');
    assert.equal(clipOffset(), '18px');

    pane.scrollTop = 0;
    renderStepTable(rows, 'cid-header', cols, 'en-US');
    assert.equal(isScrolled(), false, 'rendering identical rows refreshes the header');
    assert.equal(clipOffset(), '');

    pane.scrollTop = 18;
    pane.dispatchEvent({ type: 'scroll' });
    const removeRow = body.removeChild.bind(body);
    body.removeChild = (row) => {
      // Model the browser clamping scrollTop when the shortened table fits.
      pane.scrollTop = 0;
      return removeRow(row);
    };
    renderStepTable(rows.slice(0, 1), 'cid-header', cols, 'en-US');
    assert.equal(isScrolled(), false, 'the header reflects clamping during row replacement');
    assert.equal(clipOffset(), '');

    widget.destroy();
    pane.scrollTop = 12;
    pane.dispatchEvent({ type: 'scroll' });
    assert.equal(isScrolled(), false, 'destroy removes the scroll listener');
  }
});

test('StepTableWidget syncs the clip offset after row height calibration adjusts scrollTop', (t) => {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = createMockDom().document;
  const frames = [];
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
  });

  const widget = StepTableWidget({});
  t.after(() => widget.destroy());
  const { stepsTablePane: pane, stepsTbody: body, renderStepTable } = widget.refs;
  pane.clientHeight = 300;
  pane.clientWidth = 520;
  pane.scrollTop = 1800;
  pane.dispatchEvent({ type: 'scroll' });
  const rows = Array.from({ length: 120 }, (_, i) => ({ stepIndex: i + 1 }));
  renderStepTable(rows, 'cid-calibration', ['step'], 'en-US');

  const renderedRows = body.children.filter((tr) =>
    !tr.classList.contains('step-vspacer') && !tr.classList.contains('step-vsizer')
  );
  for (const [index, row] of renderedRows.entries()) {
    row.setRect({ top: index * 40, bottom: (index + 1) * 40, height: 40 });
  }
  assert.equal(frames.length, 1, 'the initial virtual render schedules calibration');
  assert.equal(body.style.getPropertyValue('--step-scroll-top'), '1800px');

  frames.shift()();
  assert.ok(pane.scrollTop > 1800, 'larger measured rows shift the scroll anchor down');
  assert.equal(pane.classList.contains('is-scrolled'), true);
  assert.equal(body.style.getPropertyValue('--step-scroll-top'), `${pane.scrollTop}px`);
});

test('LiveOverviewView owns vertical scrolling and windows rows past its overview cards', async (t) => {
  const { document } = createMockDom();
  const originalUi = { ...uiStore.getState() };
  const originalTelemetry = { ...telemetryStore.getState() };
  const originalGlobals = {
    document: globalThis.document,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
  };
  const frames = new Map();
  let frameId = 0;
  const observers = [];
  Object.assign(globalThis, {
    document,
    requestAnimationFrame(fn) {
      frames.set(++frameId, fn);
      return frameId;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
    ResizeObserver: class {
      observed = new Set();
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe(el) { this.observed.add(el); }
      disconnect() { this.observed.clear(); }
    },
  });
  const flushFrame = () => {
    for (const [id, fn] of [...frames]) {
      if (frames.delete(id)) fn();
    }
  };
  let overview;
  t.after(() => {
    overview?.destroy();
    telemetryStore.setState(originalTelemetry, { sync: true });
    uiStore.setState(originalUi, { sync: true });
    Object.assign(globalThis, originalGlobals);
  });

  uiStore.setState({ activeView: 'overview', monitorVisible: true, stepsViewMode: 'table' }, { sync: true });
  telemetryStore.setState({ telemetry: null }, { sync: true });
  overview = LiveOverviewView();
  document.body.appendChild(overview.el);
  const { viewScrollbar, stepsView } = overview.refs;
  const { contentEl: viewport, thumbEl } = viewScrollbar.refs;
  const { stepsTableEl: table, stepsTbody: body, anomalyTipEl: tip, stepTrendChart } = stepsView.refs;
  const pane = table.parentNode;
  const modules = overview.el.querySelector('.overview-modules-host');
  const modulesObserver = observers.find(({ observed }) => observed.has(modules));
  const tableObserver = observers.find(({ observed }) => observed.has(pane));
  assert.ok(tableObserver.observed.has(viewport));
  assert.equal(stepsView.el.parentNode, viewport);
  assert.equal(pane.parentNode, stepsView.el);
  assert.equal(overview.el.querySelectorAll('.scrollbar-rail').length, 1);
  assert.equal(stepsView.el.querySelector('.table-scroll-host'), null);
  assert.equal(pane.classList.contains('custom-scroll-content'), false);

  const builtCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(builtCss, /\.steps-embedded-panel\s*>\s*\.table-scroll-host/);
  const embeddedPaneCss = builtCss.match(/\.steps-embedded-panel\s*>\s*\.table-viewport\s*\{([^}]+)\}/)[1];
  assert.match(embeddedPaneCss, /flex:\s*0 0 auto/);
  assert.match(embeddedPaneCss, /overflow-y:\s*hidden/);
  assert.doesNotMatch(embeddedPaneCss, /max-height|margin-right/);
  assert.match(builtCss, /\.table-viewport\.is-step-table\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(builtCss, /\.steps-embedded-panel\s+\.data-table th\s*\{[^}]*position:\s*static/);
  assert.match(builtCss, /\[data-ui-theme="liquid-glass"\] \.steps-embedded-panel \.data-table thead\s*\{[^}]*position:\s*relative/);

  let bodyOffset = 840;
  Object.assign(viewport, { scrollTop: 0, clientHeight: 280, scrollHeight: 12040 });
  viewport.setRect({ top: 100, bottom: 380, left: 0, right: 500, width: 500, height: 280 });
  Object.assign(pane, { scrollTop: 0, clientHeight: 11200, clientWidth: 480 });
  body.getBoundingClientRect = () => ({ top: 100 + bodyOffset - viewport.scrollTop });
  stepsView.el.getBoundingClientRect = () => {
    const top = 900 - viewport.scrollTop;
    return { top, bottom: top + 11300, left: 0, right: 500, width: 500, height: 11300 };
  };
  const rows = Array.from({ length: 400 }, (_, i) => ({
    stepIndex: i + 1, modelShort: 'gemini', tokPerSec: 80, ttftSec: 3,
    isCompactionStep: i === 40,
  }));
  telemetryStore.setState({
    telemetry: {
      settings: { stepTableColumns: ['step', 'model'] },
      activeConversation: { cascadeId: 'embedded-scroll', recentSteps: rows, modelBreakdown: [] },
    },
  }, { sync: true });

  const realRows = () => body.children.filter((row) =>
    !row.classList.contains('step-vsizer') && !row.classList.contains('step-vspacer'));
  const renderedSteps = () => realRows().map((row) => row.children[0].textContent);
  const scrollTo = (top) => {
    viewport.scrollTop = top;
    viewport.dispatchEvent({ type: 'scroll' });
  };
  assert.equal(table.classList.contains('is-virtualized'), true);
  assert.deepEqual(renderedSteps(), Array.from({ length: 17 }, (_, i) => `#${i + 1}`));
  for (const [i, row] of realRows().entries()) {
    row.setRect({ top: i * 28, bottom: (i + 1) * 28, height: 28 });
  }
  flushFrame();

  scrollTo(840 + 50 * 28);
  scrollTo(840 + 60 * 28);
  assert.equal(renderedSteps()[0], '#1', 'scroll events wait for an animation frame');
  flushFrame();
  assert.equal(renderedSteps()[0], '#45');
  assert.equal(renderedSteps().at(-1), '#87');
  assert.equal(pane.scrollTop, 0);
  assert.equal(pane.classList.contains('is-scrolled'), false);
  assert.equal(body.style.getPropertyValue('--step-scroll-top') || '', '');

  bodyOffset += 20 * 28;
  viewport.scrollHeight += 20 * 28;
  modulesObserver.callback();
  assert.equal(renderedSteps()[0], '#25', 'resizing the overview cards recalculates the table offset');
  assert.equal(renderedSteps().at(-1), '#67');

  viewport.clientHeight = 840;
  tableObserver.callback();
  await Promise.resolve();
  assert.equal(renderedSteps().at(-1), '#87', 'resizing the viewport updates the visible range');
  assert.ok(Number.parseInt(thumbEl.style.getPropertyValue('--thumb-h'), 10) > 24);

  // The table fills a tall card, but only its intersection with the viewport is visible.
  Object.assign(tip, { offsetHeight: 60, offsetWidth: 240 });
  viewport.clientHeight = 280;
  const hoverRow = realRows().find((row) => row.children[0].textContent === '#41');
  const setHoverRect = (rect) => {
    hoverRow.setRect(rect);
    hoverRow.children[0].setRect(rect);
  };
  const panelTop = stepsView.el.getBoundingClientRect().top;
  const tipTop = () => panelTop + Number.parseFloat(tip.style.top);
  setHoverRect({ top: 350, bottom: 374, left: 60 });
  hoverRow.onmouseenter();
  assert.equal(tip.hasAttribute('hidden'), false);
  assert.equal(tipTop() + tip.offsetHeight, 345, 'tip flips above a row near the viewport bottom');
  pane.dispatchEvent({ type: 'scroll' });
  assert.equal(tip.hasAttribute('hidden'), true, 'horizontal table scrolling clears the tip');
  setHoverRect({ top: 106, bottom: 130, left: 60 });
  hoverRow.onmouseenter();
  assert.equal(tipTop(), 135, 'tip stays below a row near the viewport top');

  // Returning from either chart mode refreshes the slice at the current outer position.
  scrollTo(bodyOffset + 90 * 28);
  assert.equal(tip.hasAttribute('hidden'), true, 'outer scrolling clears the tip');
  uiStore.setState({ stepsViewMode: 'dots' }, { sync: true });
  assert.equal(pane.hasAttribute('hidden'), true);
  assert.equal(stepTrendChart.el.hasAttribute('hidden'), false);
  flushFrame();
  assert.equal(renderedSteps()[0], '#25', 'queued scrolling leaves the hidden table alone');
  uiStore.setState({ stepsViewMode: 'curve' }, { sync: true });
  assert.equal(pane.hasAttribute('hidden'), true);
  uiStore.setState({ stepsViewMode: 'table' }, { sync: true });
  assert.equal(pane.hasAttribute('hidden'), false);
  assert.equal(stepTrendChart.el.hasAttribute('hidden'), true);
  assert.equal(renderedSteps()[0], '#75');

  // Collapsing to 0x0 or queuing a scroll frame before an ancestor tab hides leaves the slice intact.
  const rowsBeforeHide = renderedSteps();
  const savedClientH = viewport.clientHeight;
  const savedBodyRectFn = body.getBoundingClientRect;
  scrollTo(bodyOffset + 100 * 28);
  overview.el.setAttribute('hidden', '');
  viewport.clientHeight = 0;
  viewport.setRect({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 });
  body.getBoundingClientRect = () => ({ top: 0 });
  flushFrame();
  tableObserver.callback([{ contentRect: { width: 0, height: 0 } }]);
  modulesObserver.callback([{ contentRect: { width: 0, height: 0 } }]);
  assert.deepEqual(
    renderedSteps(),
    rowsBeforeHide,
    'queued scroll and 0x0 collapse while overview ancestor is hidden do not reset virtual slice'
  );
  overview.el.removeAttribute('hidden');
  viewport.clientHeight = savedClientH;
  viewport.setRect({ top: 100, bottom: 380, left: 0, right: 500, width: 500, height: 280 });
  body.getBoundingClientRect = savedBodyRectFn;

  // Shrinking a deeply scrolled virtualized list clamps viewTop to the new end immediately.
  viewport.clientHeight = 600;
  scrollTo(bodyOffset + 350 * 28);
  flushFrame();
  telemetryStore.setState({
    telemetry: {
      settings: { stepTableColumns: ['step', 'model'] },
      activeConversation: {
        cascadeId: 'embedded-scroll',
        recentSteps: rows.slice(0, 100),
        modelBreakdown: [],
      },
    },
  }, { sync: true });
  assert.equal(renderedSteps().at(-1), '#100');
  assert.ok(
    Number.parseInt(renderedSteps()[0].slice(1), 10) <= 79,
    'clamping viewTop covers the full bottom viewport after dataset shrink without a blank top gap'
  );
  viewport.clientHeight = 280;

  scrollTo(bodyOffset + 120 * 28);
  const lastRows = renderedSteps();
  overview.destroy();
  overview = null;
  flushFrame();
  scrollTo(bodyOffset + 150 * 28);
  pane.dispatchEvent({ type: 'scroll' });
  flushFrame();
  assert.deepEqual(renderedSteps(), lastRows);
  assert.equal(modulesObserver.observed.size, 0);
  assert.equal(tableObserver.observed.size, 0);
});

test('Embedded row calibration adjusts the outer scroll only while its viewport starts in the rendered rows', (t) => {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const { document } = createMockDom();
  const frames = [];
  globalThis.document = document;
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
  });

  const rows = Array.from({ length: 300 }, (_, i) => ({ stepIndex: i + 1 }));
  const bodyOffset = 840;
  const startingTop = bodyOffset + 50 * 28;
  // Include a fast scroll (bodyOffset + 2400) that moves past the estimated slice end (77*28=2156)
  // while still landing inside the taller actual 40px mounted rows (34*28 + 43*40 = 2672).
  for (const scrollBeforeCalibration of [startingTop, bodyOffset + 2400, 400]) {
    const viewport = document.createElement('div');
    Object.assign(viewport, { scrollTop: startingTop, clientHeight: 280 });
    viewport.setRect({ top: 100 });
    const onVirtualHeightChange = t.mock.fn();
    const widget = StepTableWidget({ scrollViewport: viewport, onVirtualHeightChange });
    t.after(() => widget.destroy());
    const { stepsTablePane: pane, stepsTbody: body, renderStepTable } = widget.refs;
    Object.assign(pane, { scrollTop: 0, clientHeight: 9000, clientWidth: 480 });
    body.getBoundingClientRect = () => ({ top: 100 + bodyOffset - viewport.scrollTop });
    renderStepTable(rows, 'embedded-calibration', ['step'], 'en-US');
    assert.equal(body.children[2].children[0].textContent, '#35');
    for (const [i, row] of body.children.slice(2, -1).entries()) {
      row.setRect({ top: i * 40, bottom: (i + 1) * 40, height: 40 });
    }
    viewport.scrollTop = scrollBeforeCalibration;
    frames.shift()();
    const expectedTop = scrollBeforeCalibration === 400
      ? 400
      : scrollBeforeCalibration + 34 * (40 - 28);
    assert.equal(viewport.scrollTop, expectedTop);
    assert.equal(pane.scrollTop, 0);
    assert.equal(onVirtualHeightChange.mock.callCount(), 1);
    assert.equal(body.style.getPropertyValue('--step-scroll-top') || '', '');
  }

  // Scaled transform (e.g. Liquid Glass popover opening at scale 0.965) must not drift deep slices or calibration.
  const scale = 0.965;
  const deepRows = Array.from({ length: 3000 }, (_, i) => ({ stepIndex: i + 1 }));
  const scaledViewport = document.createElement('div');
  const deepScrollTop = bodyOffset + 2500 * 28;
  Object.assign(scaledViewport, { scrollTop: deepScrollTop, clientHeight: 420, offsetHeight: 420 });
  scaledViewport.setRect({ top: 100, bottom: 100 + 420 * scale, height: 420 * scale, width: 500 * scale });
  const scaledWidget = StepTableWidget({ scrollViewport: scaledViewport });
  t.after(() => scaledWidget.destroy());
  const { stepsTablePane: scaledPane, stepsTbody: scaledBody, renderStepTable: renderScaled } = scaledWidget.refs;
  Object.assign(scaledPane, { scrollTop: 0, clientHeight: 84000, clientWidth: 480, offsetWidth: 480 });
  scaledBody.getBoundingClientRect = () => ({
    top: 100 + (bodyOffset - scaledViewport.scrollTop) * scale,
  });
  renderScaled(deepRows, 'embedded-scaled', ['step'], 'en-US');
  const scaledRendered = scaledBody.children
    .filter((r) => !r.classList.contains('step-vsizer') && !r.classList.contains('step-vspacer'))
    .map((r) => r.children[0].textContent);
  assert.ok(scaledRendered.includes('#2501'), 'deep slice under scale(0.965) still covers row #2501');
  assert.ok(scaledRendered.includes('#2515'), 'deep slice under scale(0.965) still covers row #2515');
  for (const [i, row] of scaledBody.children.slice(2, -1).entries()) {
    row.setRect({ top: i * 40 * scale, bottom: (i + 1) * 40 * scale, height: 40 * scale });
  }
  frames.shift()();
  const topSpacerH = Number.parseFloat(scaledBody.children[1].children[0].style.height);
  const firstMountedIdx = Number.parseInt(scaledBody.children[2].children[0].textContent.slice(1), 10) - 1;
  assert.equal(
    Math.round(topSpacerH),
    firstMountedIdx * 40,
    'calibration divides transformed row heights by scaleY so unscaled 40px stride is preserved'
  );
});

test('StepTrendChart computes robust 4-metric scales and StepsDetailView switches dots/curve/table cleanly', async (t) => {
  const { computeStepTrendScales } = await import('../src/components/charts/StepTrendChart.js');
  const { setStepsViewMode } = await import('../src/store/uiStore.js');

  const scales = computeStepTrendScales([
    { tps: 132, ttft: 6.2, cache: 97.4, cost: 0.045 },
    { tps: 148, ttft: 7.1, cache: 98.1, cost: 0.052 },
    { tps: 162, ttft: 8.4, cache: 96.5, cost: 0.058 },
    { tps: 155, ttft: 7.9, cache: 98.4, cost: 0.051 },
    { tps: 174, ttft: 9.0, cache: 97.9, cost: 0.062 },
    { tps: 141, ttft: 8.2, cache: 92.4, cost: 0.049 },
    { tps: 168, ttft: 9.1, cache: 98.8, cost: 0.056 },
    { tps: 1860, ttft: 10.4, cache: 99.1, cost: 0.064 },
    { tps: 1938, ttft: 11.1, cache: 99.3, cost: 0.072 },
    { tps: 1283, ttft: 9.9, cache: 99.2, cost: 0.068 },
    { tps: 156, ttft: 7.7, cache: 97.3, cost: 0.046 },
  ]);
  assert.equal(scales.hasOutlier, true);
  assert.ok(scales.tpsCap < 320 && scales.tpsCap > 160, `Expected robust cap in (160, 320), got ${scales.tpsCap}`);
  assert.equal(scales.maxTpsRaw, 1938);
  assert.equal(scales.cacheMin, 85, 'Dynamic cache floor zooms into high-hit range');
  assert.equal(scales.cacheMax, 100);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevLocale = i18nStore.getState().locale;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };

  let view = null;
  t.after(() => {
    view?.destroy?.();
    setI18nLanguage(prevLocale);
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  setI18nLanguage('zh-CN');
  setStepsViewMode(undefined);
  assert.equal(uiStore.getState().stepsViewMode, 'table', 'Default stepsViewMode resolves to table');
  uiStore.setState({ activeView: 'steps', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      telemetry: {
        settings: {},
        activeConversation: {
          cascadeId: 'cid-trend-1',
          stepCount: 3,
          recentSteps: [
            { stepIndex: 652, createdAtMs: 3000, modelShort: '4-neon-high', tokPerSec: 131, ttftSec: 9.1, cacheHitPct: 99.2, costUsd: 0.078, outputTokens: 690 },
            { stepIndex: 650, createdAtMs: 2000, modelShort: '4-neon-high', tokPerSec: 1283, ttftSec: 13.1, cacheHitPct: 99.3, costUsd: 0.076, outputTokens: 64 },
            { stepIndex: 646, createdAtMs: 1000, modelShort: '4-neon-high', tokPerSec: 149, ttftSec: 14.9, cacheHitPct: 99.1, costUsd: 0.099, outputTokens: 1180 },
          ],
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );

  view = StepsDetailView();
  document.body.appendChild(view.el);
  assert.ok(view.refs.stepsScroll.el.querySelector('.scrollbar-rail'), 'Non-embedded table retains its own rail');

  const modeBtns = view.refs.viewModeSwitchEl.querySelectorAll('.steps-view-mode-btn');
  assert.deepEqual(
    modeBtns.map((b) => b.getAttribute('data-mode')),
    ['table', 'curve', 'dots'],
    'View mode switch places table leftmost followed by curve and dots'
  );
  const [tableBtn, curveBtn, dotsBtn] = modeBtns;

  assert.equal(view.refs.stepTrendChart.el.hasAttribute('hidden'), true, 'Chart hidden by default in table mode');
  assert.equal(view.refs.stepsScroll.el.hasAttribute('hidden'), false, 'Table visible by default in table mode');

  dotsBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await Promise.resolve();
  assert.equal(uiStore.getState().stepsViewMode, 'dots');
  assert.equal(view.refs.stepTrendChart.el.hasAttribute('hidden'), false, 'Chart visible when switched to dots mode');
  assert.equal(view.refs.stepsScroll.el.hasAttribute('hidden'), true, 'Table hidden in dots mode');
  assert.equal(view.refs.stepTrendChart.refs.getPointCount(), 3);
  assert.equal(view.el.querySelectorAll('.step-quad-cell').length, 4, 'Renders 2x2 four-metric quad cells');
  assert.deepEqual(
    ['tps', 'ttft', 'cache', 'cost'].map((k) => view.refs.stepTrendChart.refs.cellMap[k].labelTextEl.textContent),
    ['速度', '首字', '缓存', '费用'],
    'Quad metric headers resolve localized labels rather than raw i18n keys'
  );
  assert.equal(view.refs.stepTrendChart.refs.cellMap.tps.numEl.textContent, '131');
  assert.equal(view.refs.stepTrendChart.refs.cellMap.cost.numEl.textContent, '$0.078');

  assert.equal(view.el.querySelector('.steps-header-scrub-pill'), null);
  view.refs.stepTrendChart.refs.setHoverIndexForTest(1);
  assert.equal(view.el.querySelector('.steps-header-scrub-pill'), null);
  assert.equal(view.refs.stepTrendChart.refs.cellMap.tps.numEl.textContent, '1283');
  assert.equal(view.refs.stepTrendChart.refs.cellMap.ttft.numEl.textContent, '13.1');
  assert.equal(view.refs.stepTrendChart.refs.cellMap.cache.numEl.textContent, '99.3');
  assert.equal(view.refs.stepTrendChart.refs.cellMap.cost.numEl.textContent, '$0.076');

  curveBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await Promise.resolve();
  assert.equal(uiStore.getState().stepsViewMode, 'curve');
  assert.equal(view.refs.stepTrendChart.el.hasAttribute('hidden'), false);
  assert.equal(view.refs.stepsScroll.el.hasAttribute('hidden'), true);

  tableBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await Promise.resolve();
  assert.equal(uiStore.getState().stepsViewMode, 'table');
  assert.equal(view.refs.stepTrendChart.el.hasAttribute('hidden'), true);
  assert.equal(view.refs.stepsScroll.el.hasAttribute('hidden'), false);
  assert.equal(view.el.querySelector('.steps-header-scrub-pill'), null);
});

test('Floating chart tooltip clamps to intersecting scroll and view bounds and hides on an empty intersection', (t) => {
  const prevWin = globalThis.window;
  globalThis.window = { innerWidth: 540, innerHeight: 400 };
  t.after(() => { globalThis.window = prevWin; });

  const { makeElement } = createMockDom();
  const pane = makeElement('div', { left: 80, top: 50, right: 330, bottom: 260, width: 250, height: 210 });
  const scroll = makeElement('div', { left: 120, top: 90, right: 390, bottom: 240, width: 270, height: 150 });
  const chart = makeElement('div', { left: 60, top: 60, right: 460, bottom: 260, width: 400, height: 200 });
  const tip = makeElement('div');
  Object.assign(tip, { offsetWidth: 100, offsetHeight: 60 });
  tip.setAttribute('hidden', '');
  pane.className = 'view-pane';
  scroll.className = 'custom-scroll-content';
  pane.appendChild(scroll);
  scroll.appendChild(chart);
  chart.appendChild(tip);

  const controller = createFloatingChartTooltipController({ containerEl: chart, tooltipEl: tip });
  t.after(() => { controller.destroy(); });

  const showAt = (clientX, clientY) => controller.show({ pointer: { clientX, clientY } });
  showAt(70, 94);
  assert.equal(tip.hasAttribute('hidden'), false);
  assert.equal(tip.style.getPropertyValue('--tip-x'), '66px');
  assert.equal(tip.style.getPropertyValue('--tip-y'), '36px');
  showAt(440, 94);
  assert.equal(tip.style.getPropertyValue('--tip-x'), '164px');
  assert.equal(tip.style.getPropertyValue('--tip-y'), '36px');
  showAt(250, 285);
  assert.equal(tip.style.getPropertyValue('--tip-y'), '114px');

  scroll.setRect({ left: 120, top: 270, right: 390, bottom: 340, width: 270, height: 70 });
  const clipOptions = { extraClipSelector: '.view-pane' };
  assert.equal(resolvePopupBoundaryRect(chart, clipOptions), null);
  assert.deepEqual(resolvePopupBoundaryRect(chart, { ...clipOptions, allowEmpty: true }), {
    left: 120, top: 270, right: 330, bottom: 260, width: 0, height: 0, isEmpty: true,
  });
  controller.invalidateRects();
  showAt(250, 285);
  assert.equal(tip.hasAttribute('hidden'), true);
  assert.equal(tip.classList.contains('is-tracking'), false);

  scroll.setRect({ left: 120, top: 90, right: 270, bottom: 140, width: 150, height: 50 });
  Object.assign(tip, { offsetWidth: 172, offsetHeight: 78 });
  controller.invalidateRects();
  showAt(200, 120);
  assert.equal(tip.hasAttribute('hidden'), true, 'Oversized tooltip must hide when clip box cannot fit it');
});

test('TrendAreaChart window resize invalidates cached viewport clip bounds even when ResizeObserver exists', (t) => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const resizeListeners = new Set();
  const winMock = {
    innerWidth: 600,
    innerHeight: 420,
    addEventListener(evt, fn) {
      if (evt === 'resize') resizeListeners.add(fn);
    },
    removeEventListener(evt, fn) {
      if (evt === 'resize') resizeListeners.delete(fn);
    },
  };
  const { document } = createMockDom();
  globalThis.window = winMock;
  globalThis.document = document;
  const observedNodes = [];
  let roCallback = null;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCallback = cb;
    }
    observe(el) {
      observedNodes.push(el);
    }
    disconnect() {}
  };
  let chart = null;
  t.after(() => {
    chart?.destroy?.();
    globalThis.ResizeObserver = prevRO;
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  });

  chart = createTrendAreaChart();
  const popoverPanel = document.createElement('div');
  popoverPanel.className = 'wm-popover-panel';
  popoverPanel.setRect({ left: 0, top: 0, right: 600, bottom: 420, width: 600, height: 420 });
  document.body.appendChild(popoverPanel);
  popoverPanel.appendChild(chart.el);
  Object.assign(chart.el, {
    clientWidth: 460,
    offsetHeight: 210,
    getBoundingClientRect: () => ({ left: 0, top: 200, width: 460, height: 210, right: 460, bottom: 410 }),
  });
  const tipEl = chart.el.querySelector('.trend-tooltip');
  Object.assign(tipEl, { offsetWidth: 180, offsetHeight: 80 });
  const plotStage = chart.el.querySelector('.trend-plot-stage');
  const svgEl = chart.el.querySelector('.trend-svg');
  svgEl.getBoundingClientRect = () => ({ left: 0, top: 200, width: 460, height: 184, right: 460, bottom: 384 });
  chart.update([
    { index: 0, label: '00:00', fullLabel: '11月19日 00:00 - 01:00', tokens: 1000, calls: 2, costUsd: 0.1 },
    { index: 1, label: '10:00', fullLabel: '11月19日 10:00 - 11:00', tokens: 2000, calls: 4, costUsd: 0.2 },
  ]);

  assert.equal(observedNodes.includes(chart.el), true, 'ResizeObserver observes always-visible chartWrap');
  assert.equal(observedNodes.includes(popoverPanel), true, 'ResizeObserver observes clipping popover ancestor');
  assert.equal(resizeListeners.size, 1);
  plotStage.dispatchEvent({ type: 'mousemove', clientX: 200, clientY: 380 });
  const tipBottomBefore = 200 + Number.parseInt(tipEl.style.getPropertyValue('--tip-y'), 10) + 80;
  assert.ok(tipBottomBefore > 350 && tipBottomBefore <= 414, `unexpected initial bottom: ${tipBottomBefore}`);

  popoverPanel.setRect({ left: 0, top: 0, right: 600, bottom: 350, width: 600, height: 350 });
  roCallback?.();
  const tipBottomPanelShrink = 200 + Number.parseInt(tipEl.style.getPropertyValue('--tip-y'), 10) + 80;
  assert.ok(tipBottomPanelShrink <= 344, `Tooltip bottom ${tipBottomPanelShrink} must clamp immediately when floating panel shrinks without chart resize`);

  popoverPanel.setRect({ left: 0, top: 0, right: 600, bottom: 420, width: 600, height: 420 });
  winMock.innerHeight = 350;
  for (const fn of resizeListeners) fn();
  const tipBottomImmediate = 200 + Number.parseInt(tipEl.style.getPropertyValue('--tip-y'), 10) + 80;
  assert.ok(tipBottomImmediate <= 344, `Tooltip bottom ${tipBottomImmediate} must clamp immediately on resize without mousemove`);

  winMock.innerHeight = 218;
  for (const fn of resizeListeners) fn();
  const tipBottomAt218 = 200 + Number.parseInt(tipEl.style.getPropertyValue('--tip-y'), 10) + 80;
  assert.ok(tipBottomAt218 <= 212, `Tooltip bottom ${tipBottomAt218} must clamp immediately inside 218px viewport without mousemove`);

  winMock.innerHeight = 70;
  for (const fn of resizeListeners) fn();
  assert.equal(tipEl.hasAttribute('hidden'), true, 'Open tooltip must hide immediately when viewport shrinks below fit');

  // Heatmap mode: panel ResizeObserver on chartWrap also refreshes open heatmap tooltip bounds
  winMock.innerHeight = 420;
  const hmSlots = Array.from({ length: 100 }, (_, index) => ({
    index,
    label: `11/${String((index % 30) + 1).padStart(2, '0')}`,
    fullLabel: `Day ${index + 1}`,
    dateKey: `2026-08-${String(index + 1).padStart(3, '0')}`,
    tokens: 1000 + index,
    calls: 2,
    costUsd: 0.1,
  }));
  chart.update(hmSlots);
  const hmGrid = chart.el.querySelector('.trend-hm-grid');
  const firstHmCell = hmGrid.children.find((c) => !c.classList.contains('is-pad'));
  firstHmCell.getBoundingClientRect = () => ({ left: 100, top: 370, width: 10, height: 10, right: 110, bottom: 380 });
  hmGrid.dispatchEvent({ type: 'mouseover', target: firstHmCell, clientX: 200, clientY: 380 });
  assert.equal(tipEl.hasAttribute('hidden'), false);
  winMock.innerHeight = 340;
  roCallback?.();
  const hmBottomAfter = 200 + Number.parseInt(tipEl.style.getPropertyValue('--tip-y'), 10) + 80;
  assert.ok(hmBottomAfter <= 334, `Heatmap tooltip bottom ${hmBottomAfter} must re-clamp on ResizeObserver without mousemove`);

  chart.destroy();
  assert.equal(resizeListeners.size, 0);
  chart = null;
});

test('Default theme hides .ctx-hover-readout unless .is-visible is active and shares core visual parity rules', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const baseRuleMatch = stylesCss.match(/(?:^|\n)\.ctx-hover-readout\s*\{([\s\S]*?)\}/);
  assert.ok(baseRuleMatch, 'Unscoped .ctx-hover-readout rule must exist for default theme');
  assert.match(baseRuleMatch[1], /opacity:\s*0\s*;/);
  assert.match(baseRuleMatch[1], /visibility:\s*hidden\s*;/);

  const visibleRuleMatch = stylesCss.match(/(?:^|\n)\.ctx-hover-readout\.is-visible\s*\{([\s\S]*?)\}/);
  assert.ok(visibleRuleMatch, 'Unscoped .ctx-hover-readout.is-visible rule must exist for default theme');
  assert.match(visibleRuleMatch[1], /opacity:\s*1\s*;/);
  assert.match(visibleRuleMatch[1], /visibility:\s*visible\s*;/);

  // Unscoped base parity rules for default theme (unit split, context hover focus, popover z-index lifting)
  assert.match(
    stylesCss,
    /(?:^|\n)\.telemetry-matrix \.cell-value \.cell-unit\s*\{[\s\S]*?font-size:\s*var\(--fs-sm\)/
  );
  assert.match(
    stylesCss,
    /(?:^|\n)\.progress-track\.ctx-segment-meter\.has-seg-hover \.progress-seg\.is-active\s*\{[\s\S]*?opacity:\s*0\.38/
  );
  assert.match(
    stylesCss,
    /(?:^|\n)\.legend-item:hover,\s*\n\.legend-item\.is-seg-hovered\s*\{[\s\S]*?background:\s*var\(--surface-hover\)/
  );
  assert.match(
    stylesCss,
    /(?:^|\n)\.panel:has\(\.select-menu:not\(\[hidden\]\)\)[\s\S]*?z-index:\s*60/
  );
});

test('StepTrendChart readPalette branches between Default (--accent-primary) and Liquid Glass (--lg-accent) tokens', async (t) => {
  const { StepTrendChart } = await import('../src/components/charts/StepTrendChart.js');
  const { document } = createMockDom();
  const prevDoc = globalThis.document;
  const prevGcs = globalThis.getComputedStyle;
  globalThis.document = document;
  globalThis.getComputedStyle = () => ({
    getPropertyValue: (prop) => {
      const vars = {
        '--lg-accent': '#007aff',
        '--lg-amber': '#ff9500',
        '--lg-green': '#34c759',
        '--lg-purple': '#af52de',
        '--lg-ink-3': '#999999',
        '--lg-dot-idle': '#eeeeee',
        '--lg-divider': '#dddddd',
        '--accent-primary': '#7c3aed',
        '--metric-warn': '#d97706',
        '--metric-ok': '#059669',
        '--ctx-subagent-msg': '#8b5cf6',
        '--text-muted': '#64748b',
        '--surface-track': '#e2e8f0',
        '--border-hairline': '#cbd5e1',
      };
      return vars[prop] || '';
    },
  });
  let chart = null;
  t.after(() => {
    chart?.destroy?.();
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGcs;
  });

  const host = document.createElement('div');
  host.setAttribute('data-ui-theme', 'default');
  chart = StepTrendChart();
  host.appendChild(chart.el);
  document.body.appendChild(host);

  const defaultPal = chart.refs.readPalette();
  assert.equal(defaultPal.tps, '#7c3aed');
  assert.equal(defaultPal.ttft, '#d97706');
  assert.equal(defaultPal.cache, '#059669');
  assert.equal(defaultPal.dotIdle, '#e2e8f0');

  host.setAttribute('data-ui-theme', 'liquid-glass');
  const glassPal = chart.refs.readPalette();
  assert.equal(glassPal.tps, '#007aff');
  assert.equal(glassPal.ttft, '#ff9500');
  assert.equal(glassPal.cache, '#34c759');
  assert.equal(glassPal.dotIdle, '#eeeeee');
});

test('Liquid Glass theme preserves semantic green/teal/amber tiers across capsule, KPIs, and tables', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(stylesCss, /--lg-green-text:\s*#22a046\s*;/);
  assert.match(stylesCss, /--lg-teal-text:\s*#0e8ec7\s*;/);
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.telemetry-matrix \.cell-value\.tone-good[\s\S]*?color:\s*var\(--lg-green-text\)/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.telemetry-matrix \.cell-value\.tone-info[\s\S]*?color:\s*var\(--lg-teal-text\)/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.data-table td\.tone-good[\s\S]*?color:\s*var\(--lg-green-text\)/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.data-table td\.tone-info[\s\S]*?color:\s*var\(--lg-teal-text\)/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.wm-cap-slot\.tone-good[\s\S]*?color:\s*var\(--lg-green-text\)/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.wm-cap-slot\.tone-info[\s\S]*?color:\s*var\(--lg-teal-text\)/
  );
});

test('Liquid Glass uses a stronger fill for hovered controls and keeps the subtle row hover', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(stylesCss, /--lg-control-hover:\s*color-mix\(in srgb, var\(--lg-ink-2\) 18%, transparent\);/);
  assert.match(stylesCss, /--modern-surface-subtle:\s*var\(--lg-seg-bg\);\s*--modern-surface-hover:\s*var\(--lg-row-hover\);/);
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.btn-ghost-sm:hover:not\(:disabled\),\s*\[data-ui-theme="liquid-glass"\] \.theme-host-chip:not\(\.is-active\):hover\s*\{\s*background: var\(--lg-control-hover\);/
  );
  assert.doesNotMatch(stylesCss, /\.steps-filter-toolbar|\.steps-chip-btn|\.steps-anomaly-filterbar|\.steps-search-wrap/);
});

test('Liquid Glass table headers share readable ink and the sticky divider appears only at rest', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(stylesCss, /\[data-ui-theme="liquid-glass"\] .*\.data-table thead::before/);
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.data-table thead::after\s*\{[^}]*box-shadow: inset 0 -1px 0 var\(--lg-divider\);/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.table-viewport\.is-scrolled \.data-table thead::after\s*\{[^}]*border-radius: 9px;\s*box-shadow: none;/
  );
  assert.match(stylesCss, /\[data-ui-theme="liquid-glass"\] \.data-table th\s*\{[^}]*color: var\(--lg-ink-2\);/);
  assert.match(stylesCss, /\[data-ui-theme="liquid-glass"\] \.cons-models-table thead th\s*\{[^}]*color: var\(--lg-ink-2\);/);
  assert.match(stylesCss, /\[data-ui-theme="liquid-glass"\] \.data-table th\.is-sorted\s*\{\s*color: var\(--lg-accent\);/);
});

test('Modern UI table draws row dividers and scopes the cell shadow to the default theme', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(stylesCss, /\[data-modern-ui="true"\] \.data-table th\s*\{[^}]*border-bottom:\s*none;/);
  assert.doesNotMatch(stylesCss, /\[data-modern-ui="true"\] \.data-table th\s*\{[^}]*box-shadow:/);
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]:not\(\[data-ui-theme="liquid-glass"\]\) \.data-table th\s*\{\s*box-shadow:\s*inset 0 -1px 0 var\(--modern-divider\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.data-table td\s*\{\s*border-bottom:\s*1px solid var\(--modern-divider\);/
  );
  assert.match(stylesCss, /\[data-modern-ui="true"\] \.data-table tbody tr:last-child td\s*\{\s*border-bottom:\s*none;/);
});

test('Liquid Glass floating overlay tokens balance optical translucency, readability, and restrained dark rims', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const cardGradient = /^linear-gradient\(\s*160deg,\s*rgba\(255, 255, 255, ([\d.]+)\) 0%,\s*rgba\(255, 255, 255, ([\d.]+)\) 52%,\s*rgba\(255, 255, 255, ([\d.]+)\) 100%\s*\)$/;
  const schemes = [
    {
      name: 'light',
      block: /^:root,\s*:host\s*\{([^}]+)\}/m,
      ink1: 'rgba(12, 14, 18, 0.94)',
      ink2: 'rgba(15, 18, 24, 0.74)',
      ink3: 'rgba(17, 17, 19, 0.62)',
      wash: 'rgba(250, 252, 255, 0.16)',
      backdrop: 'blur(14px) saturate(195%) brightness(1.03)',
      fresnelOpacity: '1',
      shellBorder: 'rgba(255, 255, 255, 0.56)',
      cardBorder: 'rgba(255, 255, 255, 0.62)',
      tileBorder: 'rgba(17, 17, 19, 0.065)',
      cardOpacity: [0.34, 0.22, 0.28],
      tableCardOpacity: [0.39, 0.27, 0.33],
      sheen: 'rgba(255, 255, 255, 0.18)',
      sheenRim: 'rgba(255, 255, 255, 0.98)',
    },
    {
      name: 'dark',
      block: /^:root\[data-color-scheme="dark"\],\s*:host\(\[data-color-scheme="dark"\]\),\s*\[data-color-scheme="dark"\]\s*\{([^}]+)\}/m,
      ink1: 'rgba(255, 255, 255, 0.96)',
      ink2: 'rgba(255, 255, 255, 0.76)',
      ink3: 'rgba(255, 255, 255, 0.62)',
      wash: 'rgba(18, 20, 28, 0.24)',
      backdrop: 'blur(16px) saturate(190%) brightness(0.95) contrast(1.05)',
      fresnelOpacity: '0',
      shellBorder: 'rgba(255, 255, 255, 0.11)',
      cardBorder: 'rgba(255, 255, 255, 0.085)',
      tileBorder: 'rgba(255, 255, 255, 0.06)',
      cardOpacity: [0.09, 0.04, 0.06],
      tableCardOpacity: [0.115, 0.06, 0.08],
      sheen: 'rgba(255, 255, 255, 0.10)',
      sheenRim: 'rgba(255, 255, 255, 0.72)',
    },
  ];
  for (const {
    name,
    block,
    ink1,
    ink2,
    ink3,
    wash,
    backdrop,
    fresnelOpacity,
    shellBorder,
    cardBorder,
    tileBorder,
    cardOpacity,
    tableCardOpacity,
    sheen,
    sheenRim,
  } of schemes) {
    const match = stylesCss.match(block);
    assert.ok(match, `${name} token block ships in the bundle`);
    const tokens = Object.fromEntries(
      [...match[1].matchAll(/(--lg-[\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value])
    );
    assert.equal(tokens['--lg-ink-1'], ink1, `${name} primary ink`);
    assert.equal(tokens['--lg-ink-2'], ink2, `${name} secondary ink`);
    assert.equal(tokens['--lg-ink-3'], ink3, `${name} tertiary ink`);
    assert.equal(tokens['--lg-wash-overlay'], wash, `${name} overlay wash`);
    assert.equal(tokens['--lg-overlay-backdrop'], backdrop, `${name} overlay optical backdrop`);
    assert.equal(tokens['--lg-overlay-fresnel-opacity'], fresnelOpacity, `${name} overlay fresnel rim opacity`);
    assert.equal(tokens['--lg-overlay-shell-border'], shellBorder, `${name} overlay shell border`);
    assert.equal(tokens['--lg-overlay-card-border'], cardBorder, `${name} overlay card border`);
    assert.equal(tokens['--lg-overlay-tile-border'], tileBorder, `${name} overlay KPI tile border`);
    assert.ok(tokens['--lg-overlay-text-halo'], `${name} overlay legibility halo`);
    assert.equal(tokens['--lg-sheen'], sheen, `${name} whisper-thin top sheen`);
    assert.equal(tokens['--lg-sheen-rim'], sheenRim, `${name} specular rim core`);
    assert.match(tokens['--lg-sheen-rim-tint'] || '', /^color-mix\(in srgb, var\(--lg-accent\) \d+%, transparent\)$/, `${name} rim tint`);
    const resting = tokens['--lg-overlay-card-bg']?.match(cardGradient);
    const hovered = tokens['--lg-overlay-card-hover']?.match(cardGradient);
    const tableResting = tokens['--lg-overlay-table-card-bg']?.match(cardGradient);
    const tableHovered = tokens['--lg-overlay-table-card-hover']?.match(cardGradient);
    assert.ok(resting && hovered && tableResting && tableHovered, `${name} overlay card gradients share angle and stops`);
    assert.deepEqual(resting.slice(1).map(Number), cardOpacity, `${name} resting card opacity`);
    assert.deepEqual(tableResting.slice(1).map(Number), tableCardOpacity, `${name} resting table card opacity`);
    for (const [index, alpha] of hovered.slice(1).map(Number).entries()) {
      assert.ok(alpha > cardOpacity[index] && alpha < 1, `${name} hover raises card opacity at stop ${index + 1}`);
    }
    for (const [index, alpha] of tableHovered.slice(1).map(Number).entries()) {
      assert.ok(alpha > tableCardOpacity[index] && alpha < 1, `${name} hover raises table card opacity at stop ${index + 1}`);
    }
  }
  const aliasRule = stylesCss.match(
    /(\[data-ui-theme="liquid-glass"\]\.wm-popover-panel,[^{}]+)\{\s*--lg-card-bg:\s*var\(--lg-overlay-card-bg\);\s*--lg-card-hover:\s*var\(--lg-overlay-card-hover\);\s*--lg-rim-edge:\s*var\(--lg-overlay-card-border\);\s*--lg-rim-top:\s*var\(--lg-overlay-rim-top\);\s*--lg-rim-side:\s*var\(--lg-overlay-rim-side\);\s*--lg-rim-bottom:\s*var\(--lg-overlay-rim-bottom\);\s*--lg-rim-outer:\s*var\(--lg-overlay-tile-border\);\s*--lg-tile-rim-top:\s*var\(--lg-overlay-tile-rim-top\);\s*\}/
  );
  assert.ok(aliasRule, 'floating overlay shells alias card fills and restrained overlay rim tokens');
  const aliasSelectors = aliasRule[1].trim().split(/,\s*/);
  for (const selector of [
    '[data-ui-theme="liquid-glass"].wm-popover-panel',
    '[data-ui-theme="liquid-glass"].wm-hover-tip',
    ':host([data-ui-theme="liquid-glass"]) .wm-popover-panel',
    ':host([data-ui-theme="liquid-glass"]) .wm-hover-tip',
  ]) {
    assert.ok(aliasSelectors.includes(selector), `${selector} binds overlay card fill & rim tokens`);
  }
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\.wm-popover-panel \.steps-embedded-panel,\s*:host\(\[data-ui-theme="liquid-glass"\]\) \.wm-popover-panel \.steps-embedded-panel\s*\{\s*--lg-card-bg:\s*var\(--lg-overlay-table-card-bg\);\s*--lg-card-hover:\s*var\(--lg-overlay-table-card-hover\);\s*\}/
  );
});

test('Liquid Glass floating overlays use tokenized optical backdrop, light-only Fresnel rim, and avoid double-blurring nested cards', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const theme = '[data-ui-theme="liquid-glass"]';
  const sharedSurface = stylesCss.match(
    /(\[data-ui-theme="liquid-glass"\]\.wm-popover-panel,[^{}]+)\{\s*background-color:\s*var\(--lg-wash-overlay\);([^}]*)\}/
  );
  assert.ok(sharedSurface, 'floating overlays share the base material');
  const selectors = sharedSurface[1].trim().split(/,\s*/);
  for (const selector of [
    `${theme}.wm-popover-panel`,
    `${theme}.wm-hover-tip`,
    `:host(${theme}) .wm-popover-panel`,
    `:host(${theme}) .wm-hover-tip`,
    `:host(${theme}) .wm-floating-pill`,
  ]) {
    assert.ok(selectors.includes(selector), `${selector} uses the shared floating overlay material`);
  }
  assert.match(sharedSurface[2], /^\s*backdrop-filter: var\(--lg-overlay-backdrop\);/m);
  assert.match(sharedSurface[2], /^\s*-webkit-backdrop-filter: var\(--lg-overlay-backdrop\);/m);
  assert.doesNotMatch(
    stylesCss,
    /(?:data-color-scheme="dark"[^}]*data-ui-theme="liquid-glass"|data-ui-theme="liquid-glass"[^}]*data-color-scheme="dark")[^{]*\.wm-(?:popover-panel|hover-tip|floating-pill)[^{]*\{[^}]*backdrop-filter:/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\.wm-popover-panel::before,[\s\S]*?background:\s*var\(--lg-overlay-fresnel-rim\);\s*opacity:\s*var\(--lg-overlay-fresnel-opacity\);[\s\S]*?mask-composite:\s*exclude;/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\.wm-popover-panel \.data-table td,[\s\S]*?text-shadow:\s*var\(--lg-overlay-text-halo\);/
  );
  const nestedReset = stylesCss.match(
    /(\[data-ui-theme="liquid-glass"\]\.wm-popover-panel \.panel,[^{}]+)\{\s*backdrop-filter:\s*none;\s*-webkit-backdrop-filter:\s*none;\s*\}/
  );
  assert.ok(nestedReset, 'nested cards inside floating overlays disable backdrop blur');
  const nestedSelectors = nestedReset[1].trim().split(/,\s*/);
  for (const selector of [
    `${theme}.wm-popover-panel .panel`,
    `${theme}.wm-popover-panel .session-header`,
    `${theme}.wm-popover-panel .live-task-card`,
    `${theme}.wm-popover-panel .matrix-cell`,
    `${theme}.wm-hover-tip .panel`,
    `${theme}.wm-hover-tip .matrix-cell`,
    `:host(${theme}) .wm-popover-panel .panel`,
    `:host(${theme}) .wm-popover-panel .session-header`,
    `:host(${theme}) .wm-popover-panel .live-task-card`,
    `:host(${theme}) .wm-popover-panel .matrix-cell`,
    `:host(${theme}) .wm-hover-tip .panel`,
    `:host(${theme}) .wm-hover-tip .matrix-cell`,
  ]) {
    assert.ok(nestedSelectors.includes(selector), `${selector} disables nested backdrop blur`);
  }
});

test('Liquid Glass pairs 1px masked specular rim glow with whisper-thin top glaze and matches Default typography weights', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  // 1px masked specular rim on ::before
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.panel::before,[\s\S]*?mask-composite:\s*exclude;/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.panel:hover::before,[\s\S]*?opacity:\s*0\.95;/
  );
  // Whisper-thin top glaze on ::after
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.panel::after,[\s\S]*?var\(--lg-sheen\) 0%/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.panel:hover::after,[\s\S]*?opacity:\s*1;/
  );
  // Nested sub-panels and summary tiles disable both ::before and ::after
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.panel \.panel::before,\s*\[data-ui-theme="liquid-glass"\] \.panel \.panel::after\s*\{\s*display:\s*none;/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.session-summary-panel \.telemetry-matrix \.matrix-cell::before,\s*\[data-ui-theme="liquid-glass"\] \.session-summary-panel \.telemetry-matrix \.matrix-cell::after\s*\{\s*display:\s*none;/
  );
  // Typography parity with Default: no thinner font-weight overrides on table metrics, ctx pct, running status, or legend strong
  assert.doesNotMatch(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.data-table td(?:(?:\[data-col="tps"\])?\.tone-(?:good|info)|\s+\.tone-(?:good|info))[^{]*\{[^}]*font-weight:/
  );
  assert.doesNotMatch(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.ctx-summary-pct\s*\{[^}]*font-weight:/
  );
  assert.doesNotMatch(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.status-tag\.state-running\s*\{[^}]*font-weight:/
  );
  assert.doesNotMatch(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.legend-item strong\s*\{[^}]*font-weight:/
  );
  assert.doesNotMatch(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.telemetry-matrix \.cell-value\s*\{[^}]*font-weight:/
  );
  // Reduced motion disables sheen transitions on ::before / ::after
  assert.match(
    stylesCss,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\[data-ui-theme="liquid-glass"\] \.panel::before,[\s\S]*?transition:\s*none !important;/
  );
});

test('attachLiquidGlassSheen forwards pointer coordinates from session summary tiles to the enclosing panel', () => {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const { document, body, makeElement } = createMockDom({
    defaultRect: { left: 100, top: 200, right: 500, bottom: 360, width: 400, height: 160 },
  });
  globalThis.document = document;
  globalThis.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {};
  try {
    const root = makeElement('div');
    root.setAttribute('data-ui-theme', 'liquid-glass');
    const summaryPanel = makeElement('div');
    summaryPanel.className = 'panel session-summary-panel';
    const tile = makeElement('div');
    tile.className = 'matrix-cell';
    const label = makeElement('span');
    tile.appendChild(label);
    summaryPanel.appendChild(tile);
    root.appendChild(summaryPanel);
    body.appendChild(root);

    const detach = attachLiquidGlassSheen(root);
    root.dispatchEvent({ type: 'pointermove', target: label, clientX: 250, clientY: 260 });
    assert.equal(summaryPanel.style.getPropertyValue('--lg-mx'), '150px');
    assert.equal(summaryPanel.style.getPropertyValue('--lg-my'), '60px');
    assert.equal(tile.style.getPropertyValue('--lg-mx'), '');
    detach();
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test('Liquid Glass gives the multi-session overlay a stronger tint and flat rows in both mount paths', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\.wm-multi-panel,\s*:host\(\[data-ui-theme="liquid-glass"\]\) \.wm-multi-panel\s*\{\s*--text-muted: var\(--lg-ink-2\);[^}]*background-color: color-mix\(in srgb, var\(--lg-popover-bg\) 90%, transparent\);/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\.wm-multi-panel \.live-task-card::before,\s*\[data-ui-theme="liquid-glass"\]\.wm-multi-panel \.live-task-card::after,\s*:host\(\[data-ui-theme="liquid-glass"\]\) \.wm-multi-panel \.live-task-card::before,\s*:host\(\[data-ui-theme="liquid-glass"\]\) \.wm-multi-panel \.live-task-card::after\s*\{\s*display: none;/
  );
});

test('Liquid Glass root, host, and container get theme tokens with or without modern UI', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const theme = '[data-ui-theme="liquid-glass"]';
  const modern = '[data-modern-ui="true"]';
  const tokenBlock = stylesCss.match(/([^{}]+)\{\s*--text-primary: var\(--lg-ink-1\);([^}]*)\}/);
  assert.ok(tokenBlock, 'the Liquid Glass token block ships in the bundle');
  const selectors = tokenBlock[1].replace(/\/\*[\s\S]*?\*\//g, '').trim().split(/,\s*/);
  for (const attrs of [theme, modern + theme]) {
    for (const selector of [`:root${attrs}`, `:host(${attrs})`, attrs]) {
      assert.ok(selectors.includes(selector), `${selector} selects the Liquid Glass tokens`);
    }
  }
  assert.match(tokenBlock[2], /--cons-other-seg:\s*color-mix\(in srgb, var\(--lg-ink-2\) 42%, transparent\);/);
});

test('Step time column formats local system time and multiple timezones accurately, and migrates legacy default step column', async (t) => {
  const { formatStepClockTime, resolveStepTimestampMs } = await import('../src/registries/stepColumnRegistry.js');
  const { setStepsViewMode } = await import('../src/store/uiStore.js');

  // Invalid / missing timestamps
  assert.deepEqual(formatStepClockTime(0), { text: '—', title: '' });
  assert.deepEqual(formatStepClockTime(NaN), { text: '—', title: '' });
  assert.equal(resolveStepTimestampMs({ createdAt: '2026-01-15T16:00:05.000Z' }), Date.parse('2026-01-15T16:00:05.000Z'));

  // Winter standard time: 2026-01-15T16:00:05Z => 2026-01-16 00:00:05 in Shanghai (+08:00), 2026-01-15 08:00:05 in LA (-08:00)
  const winterMs = Date.parse('2026-01-15T16:00:05.000Z');
  assert.deepEqual(formatStepClockTime(winterMs, { timeZone: 'UTC', stepIndex: 42 }), {
    text: '16:00:05',
    title: '2026-01-15 16:00:05 (UTC+00:00) · #42',
  });
  assert.deepEqual(formatStepClockTime(winterMs, { timeZone: 'Asia/Shanghai', stepIndex: 42 }), {
    text: '00:00:05',
    title: '2026-01-16 00:00:05 (UTC+08:00) · #42',
  });
  assert.deepEqual(formatStepClockTime(winterMs, { timeZone: 'America/Los_Angeles' }), {
    text: '08:00:05',
    title: '2026-01-15 08:00:05 (UTC-08:00)',
  });
  assert.deepEqual(formatStepClockTime(winterMs, { timeZone: 'Asia/Kolkata' }), {
    text: '21:30:05',
    title: '2026-01-15 21:30:05 (UTC+05:30)',
  });

  // Summer DST: 2026-07-15T07:00:09Z => midnight 00:00:09 in LA (UTC-07:00) — never '24:00:09'
  const summerMs = Date.parse('2026-07-15T07:00:09.000Z');
  assert.deepEqual(formatStepClockTime(summerMs, { timeZone: 'America/Los_Angeles', stepIndex: 7 }), {
    text: '00:00:09',
    title: '2026-07-15 00:00:09 (UTC-07:00) · #7',
  });

  // Default system timezone path matches Date local getters
  const sysRes = formatStepClockTime(winterMs, { stepIndex: 10 });
  const expectedDate = new Date(winterMs);
  const pad = (n) => String(n).padStart(2, '0');
  const expectedClock = `${pad(expectedDate.getHours())}:${pad(expectedDate.getMinutes())}:${pad(expectedDate.getSeconds())}`;
  assert.equal(sysRes.text, expectedClock);
  assert.match(sysRes.title, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\) · #10$/);

  // Embedded StepsDetailView migrates persisted legacy default ['step','model','tps','ttft','cache','cost'] to time-first
  const prevDoc = globalThis.document;
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const { document } = createMockDom();
  globalThis.document = document;
  let view = null;
  t.after(() => {
    view?.destroy?.();
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
    globalThis.document = prevDoc;
  });

  setStepsViewMode('table');
  uiStore.setState({ activeView: 'overview', monitorVisible: true }, { sync: true });
  telemetryStore.setState(
    {
      telemetry: {
        settings: { stepTableColumns: ['step', 'model', 'tps', 'ttft', 'cache', 'cost'] },
        activeConversation: {
          cascadeId: 'cid-time-col-1',
          stepCount: 1,
          recentSteps: [
            { stepIndex: 446, createdAtMs: winterMs, modelShort: '4-hydrogen-high', tokPerSec: 219, ttftSec: 8.1, cacheHitPct: 97.6, costUsd: 0.019 },
          ],
          modelBreakdown: [],
        },
      },
    },
    { sync: true }
  );

  view = StepsDetailView({ embedded: true });
  document.body.appendChild(view.el);
  const thCols = Array.from(view.refs.stepsTheadRow.children, (th) => th.getAttribute('data-col'));
  assert.deepEqual(thCols, ['time', 'model', 'tps', 'ttft', 'cache', 'cost']);
  const firstRowTimeCell = view.refs.stepsTbody.querySelector('tr')?.children?.[0];
  assert.equal(firstRowTimeCell?.getAttribute('data-col'), 'time');
  assert.equal(firstRowTimeCell?.textContent, expectedClock);
  assert.equal(firstRowTimeCell?.getAttribute('title'), formatStepClockTime(winterMs, { stepIndex: 446 }).title);
});

test('Default Modern UI aligns structural geometry (radii, spacing, settings rows, view switch) with Liquid Glass', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  assert.match(stylesCss, /\[data-modern-ui="true"\]\s+\.top-deck\s*\{[^}]*gap:\s*8px;/);
  assert.match(stylesCss, /\[data-modern-ui="true"\]\s+\.viewport-stage\s*\{[^}]*margin-right:\s*-8px;/);
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.panel\s*\{[^}]*padding:\s*13px\s+15px;[^}]*gap:\s*10px;[^}]*border-radius:\s*20px;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.session-header\s*\{[^}]*border-radius:\s*15px;[^}]*padding:\s*5px\s+8px\s+5px\s+10px;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.panel,\s*\[data-modern-ui="true"\] \.session-header\s*\{\s*border:\s*1px solid var\(--modern-divider\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.session-header \.select-label\s*\{\s*font-weight:\s*600;\s*letter-spacing:\s*-0\.01em;/
  );
  assert.match(stylesCss, /\[data-modern-ui="true"\] \.panel \.panel\s*\{\s*border:\s*none;/);
  assert.match(stylesCss, /\[data-modern-ui="true"\] \.live-task-card\s*\{\s*border:\s*1px solid var\(--modern-divider\);/);
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.segmented\s*\{[^}]*--seg-pad:\s*3px;[^}]*padding:\s*3px;[^}]*border-radius:\s*var\(--radius-pill\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.settings-tab-stack\s+\.form-row\s*\{[^}]*padding:\s*8px\s+0;[^}]*border-bottom:\s*1px\s+solid\s+var\(--modern-divider\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.settings-tab-stack\s+\.panel\s*>\s*\.panel-header\s*\+\s*\.form-row\s*\{[^}]*padding-top:\s*2px;/
  );
  assert.match(
    stylesCss,
    /@media\s*\(min-width:\s*521px\)\s*\{\s*\[data-modern-ui="true"\]\s+\.cons-split-4\s*\{\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.btn-secondary\s*\{[^}]*border-radius:\s*var\(--radius-pill\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.steps-view-mode-switch\s*\{[^}]*background:\s*var\(--modern-inline-track-bg\);[^}]*border:\s*0\.5px solid var\(--modern-divider\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.progress-track\.ctx-segment-meter\s*\{[^}]*height:\s*9px;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\.wm-popover-panel,[^{]*:host\(\[data-modern-ui="true"\]\) \.wm-multi-panel\s*\{\s*border:\s*1px solid var\(--modern-divider\);\s*border-radius:\s*24px;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\.wm-multi-panel,[^}]*border-radius:\s*22px;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\.wm-multi-panel \.live-task-card,\s*:host\(\[data-modern-ui="true"\]\) \.wm-multi-panel \.live-task-card\s*\{[^}]*border:\s*none;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\.wm-multi-panel \.live-task-card \+ \.live-task-card,\s*:host\(\[data-modern-ui="true"\]\) \.wm-multi-panel \.live-task-card \+ \.live-task-card\s*\{\s*border:\s*none;/
  );
});

test('Default Modern UI aligns Consumption typography and model-table dividers with Liquid Glass', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  assert.match(stylesCss, /\[data-modern-ui="true"\] \.cons-badge\s*\{[^}]*font-weight:\s*600;/);
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.cons-hero-num,\s*\[data-modern-ui="true"\] \.cons-hero-cost,\s*\[data-modern-ui="true"\] \.cons-hero-cache,\s*\[data-modern-ui="true"\] \.cons-hero-speed\s*\{[^}]*font-weight:\s*600;\s*letter-spacing:\s*-0\.03em;/
  );
  assert.match(stylesCss, /\[data-modern-ui="true"\] \.trend-peak-pill\s*\{[^}]*font-weight:\s*500;/);
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.cons-models-table thead th\s*\{[^}]*border-bottom-color:\s*var\(--modern-divider\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.cons-models-table tbody td\s*\{[^}]*border-bottom-color:\s*var\(--modern-divider\);/
  );
  assert.match(stylesCss, /\[data-modern-ui="true"\] \.cons-models-table tbody td\.col-model\s*\{[^}]*font-weight:\s*500;/);
});

test('Default Modern UI outlines secondary and icon buttons, with borderless calendar arrows', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  assert.match(stylesCss, /\[data-modern-ui="true"\] \.btn-secondary\s*\{[^}]*border:\s*1px solid var\(--modern-divider\);/);
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.icon-btn,\s*\[data-modern-ui="true"\] \.session-header \.icon-btn\s*\{[^}]*border:\s*1px solid var\(--modern-divider\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.icon-btn:hover,\s*\[data-modern-ui="true"\] \.session-header \.icon-btn:hover,\s*\[data-modern-ui="true"\] \.btn-secondary:hover:not\(:disabled\)\s*\{[^}]*border:\s*1px solid var\(--modern-divider\);/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]:not\(\[data-ui-theme="liquid-glass"\]\) \.dt-popover \.icon-btn,\s*\[data-modern-ui="true"\]:not\(\[data-ui-theme="liquid-glass"\]\) \.dt-popover \.icon-btn:hover\s*\{[^}]*border:\s*none;/
  );
});

test('Menus, toasts, and floating tooltips use the border token for each theme', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const modernStart = stylesCss.indexOf('/* --- src/styles/modern-ui.css --- */');
  const glassStart = stylesCss.indexOf('/* --- src/styles/liquid-glass.css --- */');
  assert.ok(modernStart >= 0 && glassStart > modernStart, 'Liquid Glass must override Modern UI in the bundle');

  const modernCss = stylesCss.slice(modernStart, glassStart);
  assert.match(
    modernCss,
    /\[data-modern-ui="true"\] \.select-menu,\s*\[data-modern-ui="true"\] \.action-menu-popover,\s*\[data-modern-ui="true"\] \.app-toast,\s*\[data-modern-ui="true"\] \.dt-popover\s*\{[^}]*border:\s*1px solid var\(--modern-divider\);/
  );
  assert.match(
    modernCss,
    /\[data-modern-ui="true"\] \.trend-tooltip,\s*\[data-modern-ui="true"\] \.turn-prompt-tip,\s*\[data-modern-ui="true"\] \.step-anomaly-tip\s*\{[^}]*border:\s*1px solid var\(--modern-divider\);/
  );
  assert.match(
    stylesCss.slice(glassStart),
    /\[data-ui-theme="liquid-glass"\] \.select-menu,\s*\[data-ui-theme="liquid-glass"\] \.action-menu-popover,\s*\[data-ui-theme="liquid-glass"\] \.app-toast,\s*\[data-ui-theme="liquid-glass"\] \.dt-popover,\s*\[data-ui-theme="liquid-glass"\] \.trend-tooltip,\s*\[data-ui-theme="liquid-glass"\] \.step-anomaly-tip,\s*\[data-ui-theme="liquid-glass"\] \.turn-prompt-tip\s*\{[^}]*border:\s*1px solid var\(--lg-rim-edge\);/
  );
});

test('Consumption overview hero values use monochrome primary ink and omit header dot swatch in both themes', async (t) => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.cons-hero-cost,\s*\n\[data-modern-ui="true"\]\s+\.cons-hero-cache,\s*\n\[data-modern-ui="true"\]\s+\.cons-hero-speed\s*\{[^}]*color:\s*var\(--text-primary\);/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\s+\.cons-hero-num,\s*\n\[data-ui-theme="liquid-glass"\]\s+\.cons-hero-cost,\s*\n\[data-ui-theme="liquid-glass"\]\s+\.cons-hero-cache,\s*\n\[data-ui-theme="liquid-glass"\]\s+\.cons-hero-speed\s*\{[^}]*color:\s*var\(--lg-ink-1\);/
  );
  assert.doesNotMatch(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\s+\.cons-hero-cache\s*\{[^}]*color:\s*var\(--lg-green-text\)/
  );

  const prevDoc = globalThis.document;
  const prevTel = { ...telemetryStore.getState() };
  const prevUi = { ...uiStore.getState() };
  const { document } = createMockDom();
  globalThis.document = document;
  let view = null;
  t.after(() => {
    view?.destroy?.();
    telemetryStore.setState(prevTel, { sync: true });
    uiStore.setState(prevUi, { sync: true });
    globalThis.document = prevDoc;
  });

  uiStore.setState({ activeView: 'consumption', monitorVisible: true }, { sync: true });
  view = ConsumptionView({});
  document.body.appendChild(view.el);
  await Promise.resolve();

  const headerDots = view.el.querySelectorAll('.cons-split-4 .dot-swatch');
  assert.equal(headerDots.length, 0, 'Cache hit rate header in .cons-split-4 must not render a dot-swatch');
  const legendDots = view.el.querySelectorAll('.cons-hero-sub .dot-swatch');
  assert.equal(legendDots.length, 3, 'Bottom token breakdown legend must retain its 3 segment dots');
});

test('Live session summary renders outer panel header + 4 rounded tiles consistently in Default Modern UI and Liquid Glass', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  // Liquid Glass restores outer .session-summary-panel card & "会话总览" header
  assert.doesNotMatch(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\s+\.session-summary-panel\s*>\s*\.panel-header\s*\{[^}]*display:\s*none;/
  );
  assert.doesNotMatch(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\s+\.session-summary-panel\s*\{[^}]*padding:\s*0;/
  );

  // Default Modern UI renders 4 rounded sub-cards with centered label text, hidden per-cell icons, and centered compact hero values
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.session-summary-panel\s+\.telemetry-matrix\s+\.matrix-cell\s*\{[^}]*border:\s*1px\s+solid\s+color-mix\(in srgb,\s*var\(--text-primary\)\s*5\.5%,\s*transparent\);[^}]*background:\s*color-mix\(in srgb,\s*var\(--modern-surface-card\)\s*98\.5%,\s*var\(--text-primary\)\s*1\.5%\);[^}]*border-radius:\s*16px;[^}]*padding:\s*10px\s+12px\s+11px;[^}]*gap:\s*6px;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.session-summary-panel\s+\.telemetry-matrix\s+\.cell-label\s*\{[^}]*justify-content:\s*center;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.session-summary-panel\s+\.telemetry-matrix\s+\.cell-label\s+\.svg-icon\s*\{[^}]*display:\s*none;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\]\s+\.session-summary-panel\s+\.telemetry-matrix\s+\.cell-value\s*\{[^}]*justify-content:\s*center;[^}]*font-size:\s*calc\(var\(--fs-lg\)\s*\*\s*1\.12\);[^}]*font-weight:\s*600;/
  );

  // Liquid Glass keeps 4 nested glass tiles with centered labels, hidden per-cell icons, matching geometry, and disables double backdrop-filter
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\s+\.session-summary-panel\s+\.telemetry-matrix\s+\.matrix-cell\s*\{[^}]*background:\s*var\(--lg-card-bg\);[^}]*backdrop-filter:\s*none;[^}]*border:\s*1px\s+solid\s+var\(--lg-rim-outer\);[^}]*border-radius:\s*16px;[^}]*padding:\s*10px\s+12px\s+11px;[^}]*gap:\s*6px;/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\s+\.session-summary-panel\s+\.telemetry-matrix\s+\.cell-label\s*\{[^}]*justify-content:\s*center;/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\s+\.session-summary-panel\s+\.telemetry-matrix\s+\.cell-label\s+\.svg-icon\s*\{[^}]*display:\s*none;/
  );
  assert.match(
    stylesCss,
    /@media\s*\(max-width:\s*420px\)\s*\{\s*\[data-modern-ui="true"\]\s+\.session-summary-panel\s+\.telemetry-matrix:not\(\[data-cols="1"\]\):not\(\[data-cols="2"\]\)\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/
  );
});

test('StepTrendChart parseColorWithAlpha converts hsl/rgb/hex colors cleanly and Liquid Glass ink tokens strengthen contrast', async () => {
  const { parseColorWithAlpha } = await import('../src/components/charts/StepTrendChart.js');
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  assert.equal(parseColorWithAlpha('#2563eb', 0.24), 'rgba(37, 99, 235, 0.24)');
  assert.equal(parseColorWithAlpha('rgb(37 99 235)', 0.14), 'rgba(37, 99, 235, 0.14)');
  assert.match(parseColorWithAlpha('hsl(35 88% 47%)', 0.24), /^rgba\(\d+, \d+, \d+, 0\.24\)$/);
  assert.match(parseColorWithAlpha('hsl(145, 64%, 41%)', 0), /^rgba\(\d+, \d+, \d+, 0\)$/);
  assert.match(parseColorWithAlpha('hsl(217 82% 51%)', 0.14), /^rgba\(\d+, \d+, \d+, 0\.14\)$/);
  assert.equal(
    parseColorWithAlpha('oklch(0.62 0.2 250)', 0.24),
    'color-mix(in srgb, oklch(0.62 0.2 250) 24%, transparent)'
  );
  assert.equal(parseColorWithAlpha('oklch(0.62 0.2 250)', 0), 'rgba(0, 0, 0, 0)');

  // Canvas fillStyle probe resolves opaque non-rgb CSS tokens when a 2D context is passed
  const probeCtx = {
    _fill: '#000000',
    get fillStyle() {
      return this._fill;
    },
    set fillStyle(val) {
      this._fill = val === 'oklch(0.62 0.2 250)' ? '#2563eb' : val;
    },
  };
  assert.equal(parseColorWithAlpha('oklch(0.62 0.2 250)', 0.24, probeCtx), 'rgba(37, 99, 235, 0.24)');

  // Unit grad must not collide with rad, srgb supports % and scientific notation, and rejected tokens fall back safely
  assert.equal(parseColorWithAlpha('hsl(100grad 100% 50%)', 0.5), 'rgba(128, 255, 0, 0.5)');
  assert.equal(parseColorWithAlpha('color(srgb 50% 1e-1 0.2 / 0.5)', 0.5), 'rgba(128, 26, 51, 0.25)');
  assert.equal(parseColorWithAlpha('rgba(37, 99, 235, 0.5)', 0.5), 'rgba(37, 99, 235, 0.25)');
  const rejectingCtx = {
    _fill: '#000000',
    get fillStyle() {
      return this._fill;
    },
    set fillStyle(val) {
      if (/^#[0-9a-f]{6}$/i.test(String(val))) this._fill = val;
    },
  };
  assert.equal(
    parseColorWithAlpha('not-a-color', 0.24, rejectingCtx, '#ff9500'),
    'rgba(255, 149, 0, 0.24)'
  );

  assert.match(stylesCss, /--lg-ink-2:\s*rgba\(15,\s*18,\s*24,\s*0\.74\);/);
  assert.match(stylesCss, /--lg-ink-2:\s*rgba\(255,\s*255,\s*255,\s*0\.76\);/);
});

test('StepTrendChart pointer hit-testing aligns with padded curve/dot positions and out-of-range timestamps fall back safely', async (t) => {
  const { StepTrendChart } = await import('../src/components/charts/StepTrendChart.js');
  const { formatStepClockTime, resolveStepTimestampMs } = await import('../src/registries/stepColumnRegistry.js');

  assert.equal(resolveStepTimestampMs({ createdAtMs: 1e20 }), 0);
  assert.deepEqual(formatStepClockTime(1e20, { timeZone: 'UTC', stepIndex: 1 }), { text: '—', title: '' });

  const prevDoc = globalThis.document;
  const { document } = createMockDom();
  globalThis.document = document;
  let chart = null;
  t.after(() => {
    chart?.destroy?.();
    globalThis.document = prevDoc;
  });

  chart = StepTrendChart();
  const steps = Array.from({ length: 24 }, (_, idx) => ({
    stepIndex: idx + 1,
    createdAtMs: 1_700_000_000_000 + idx * 1000,
    tokPerSec: 100 + idx,
    ttftSec: 1.5,
    cacheHitPct: 95,
    costUsd: 0.01,
  }));
  chart.refs.update({ steps, mode: 'curve', immediate: true });

  const cell = chart.refs.cellMap.tps;
  cell.canvasBoxEl.getBoundingClientRect = () => ({ left: 0, width: 160, height: 64 });
  const renderedX1 = 4 + (1 / 23) * (160 - 8);
  cell.cellEl.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: renderedX1 }));
  assert.equal(cell.numEl.textContent, '101');

  chart.refs.update({ steps, mode: 'dots', immediate: true });
  const renderedCol2Center = 1 + (2 + 0.5) * ((160 - 2) / 24);
  cell.cellEl.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: renderedCol2Center }));
  assert.equal(cell.numEl.textContent, '102');

  cell.cellEl.dispatchEvent(new Event('pointerleave'));
  assert.equal(cell.numEl.textContent, '123');
});

test('Inline steps filter dropdowns use concentric radii, sans tabular meta numerals, and anti-ghosting Liquid Glass surfaces', () => {
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  assert.match(
    stylesCss,
    /\.steps-inline-scope-select \.select-menu,\s*\.steps-inline-model-select \.select-menu\s*\{[^}]*min-width:\s*204px;[^}]*padding:\s*5px;/
  );
  assert.match(
    stylesCss,
    /\.steps-inline-scope-select \.select-option\.has-divider-after,\s*\.steps-inline-model-select \.select-option\.has-divider-after\s*\{\s*margin-bottom:\s*7px;\s*\}/
  );
  assert.match(
    stylesCss,
    /\.steps-inline-scope-select \.select-option\.has-divider-after::after,\s*\.steps-inline-model-select \.select-option\.has-divider-after::after\s*\{[^}]*bottom:\s*-5px;/
  );
  assert.match(
    stylesCss,
    /\.select-option-meta\s*\{[^}]*font-family:\s*var\(--font-sans\);\s*font-variant-numeric:\s*tabular-nums;/
  );
  assert.match(
    stylesCss,
    /\[data-modern-ui="true"\] \.steps-inline-scope-select \.select-menu,\s*\[data-modern-ui="true"\] \.steps-inline-model-select \.select-menu\s*\{\s*border-radius:\s*14px;\s*\}/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.steps-inline-scope-select \.select-menu,\s*\[data-ui-theme="liquid-glass"\] \.steps-inline-model-select \.select-menu\s*\{\s*border-radius:\s*14px;\s*\}/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.steps-inline-scope-select\.is-open \.select-trigger,\s*\[data-ui-theme="liquid-glass"\] \.steps-inline-model-select\.is-open \.select-trigger\s*\{\s*background:\s*var\(--lg-seg-pill\);\s*box-shadow:\s*var\(--lg-shadow-pill\);\s*\}/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\]\.wm-popover-panel \.select-menu,[\s\S]*?background:\s*var\(--lg-overlay-popover-bg\);\s*backdrop-filter:\s*none;\s*-webkit-backdrop-filter:\s*none;/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.select-option\.is-selected:hover,\s*\[data-ui-theme="liquid-glass"\] \.select-option\.is-selected\.is-focused\s*\{\s*background:\s*var\(--lg-accent-soft-hover\);\s*\}/
  );
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.select-checkbox\.is-checked\s*\{[^}]*background:\s*var\(--lg-accent\);\s*border-color:\s*var\(--lg-accent\);/
  );
  // Dedicated Liquid Glass heatmap month-edge token remains visible in dark overlays even when --lg-overlay-rim-side is transparent
  assert.match(stylesCss, /--lg-hm-month-edge:\s*rgba\(255,\s*255,\s*255,\s*0\.56\);/);
  assert.match(stylesCss, /--lg-hm-month-edge:\s*rgba\(255,\s*255,\s*255,\s*0\.14\);/);
  assert.match(
    stylesCss,
    /\[data-ui-theme="liquid-glass"\] \.trend-heatmap-stage\s*\{[^}]*--hm-month-edge:\s*var\(--lg-hm-month-edge\);/
  );
});

test('StepTableWidget sizer deduplication distinguishes modelUpstream in Full mode and StepsDetailView merges legacy/new Gemini element names', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    devicePixelRatio: 1,
    getComputedStyle: () => ({}),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  });

  const { StepTableWidget } = await import('../src/components/widgets/StepTableWidget.js');
  const { mergeSelectedAgentUnits } = await import('../src/views/StepsDetailView.js');

  // 1) StepTableWidget Full-mode sizer measures the wider legacy `gemini-4-neon-xhigh` off-screen row
  // even though earlier rows share identical unified `modelShort` / `modelLabel` (`neon-xhigh` / `Gemini Neon (XHigh)`).
  const widget = StepTableWidget({});
  t.after(() => widget.destroy());
  const { renderStepTable, stepsTbody } = widget.refs;
  const cols = ['step', 'model', 'tps'];
  const rows = Array.from({ length: 120 }, (_, i) => ({
    stepIndex: 120 - i,
    createdAtMs: 1_798_000_000_000 - i * 5000,
    modelShort: 'neon-xhigh',
    modelLabel: 'Gemini Neon (XHigh)',
    modelUpstream: i === 100 ? 'gemini-4-neon-xhigh' : 'gemini-neon-xhigh',
    tokPerSec: 120,
    ttftSec: 1.5,
  }));
  renderStepTable(rows, 'conv-upstream-sizer', cols, 'zh-CN', {
    displaySettings: { modelDisplayMode: 'upstream', showUpstreamModel: true, orchestratorIdMode: 'compact' },
    allConversationSteps: rows,
    allowNewRowFade: false,
  });
  const sizerRow = stepsTbody.children.find((tr) => tr.classList.contains('step-vsizer'));
  assert.ok(sizerRow, 'Virtualized table mounts a global sizer row');
  assert.equal(
    sizerRow.children[1].textContent,
    'gemini-4-neon-xhigh',
    'Sizer row distinguishes upstream IDs so longer gemini-4-neon-xhigh is measured'
  );

  // 2) StepsDetailView mergeSelectedAgentUnits unifies Gemini 4 Neon / Gemini Neon Extra High / Gemini Neon (High)
  // into one Gemini Neon group with tierless base shortName (`neon`).
  const merged = mergeSelectedAgentUnits([
    {
      recentSteps: [{ stepIndex: 1, modelLabel: 'Gemini 4 Neon (XHigh)', modelShort: 'neon-4-xhigh' }],
      modelBreakdown: [
        { label: 'Gemini 4 Neon (XHigh)', shortName: 'neon-4-xhigh', calls: 1, totalTokens: 1000, costUsd: 0.01 },
      ],
    },
    {
      recentSteps: [{ stepIndex: 2, modelLabel: 'Gemini Neon Extra High', modelShort: 'neon-xhigh' }],
      modelBreakdown: [
        { label: 'Gemini Neon Extra High', shortName: 'neon-xhigh', calls: 2, totalTokens: 2000, costUsd: 0.02 },
      ],
    },
    {
      recentSteps: [{ stepIndex: 3, modelLabel: 'Gemini Neon (High)', modelShort: 'neon-high' }],
      modelBreakdown: [
        { label: 'Gemini Neon (High)', shortName: 'neon-high', calls: 3, totalTokens: 3000, costUsd: 0.03 },
      ],
    },
  ]);
  assert.equal(merged.models.length, 1);
  assert.equal(merged.models[0].label, 'Gemini Neon');
  assert.equal(merged.models[0].shortName, 'neon');
  assert.equal(merged.models[0].calls, 6);
  assert.equal(merged.models[0].totalTokens, 6000);
});
