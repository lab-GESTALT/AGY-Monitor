import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createMockDom } from './mock-dom.mjs';

test('overlay and dashboard scaling fixes handle CSS zoom, transform scale, Shadow DOM scroll, and short floating containers', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevRo = globalThis.ResizeObserver;

  const { document } = createMockDom();
  const roObservers = [];
  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      roObservers.push(this);
    }
    observe(el) {
      this.targets.add(el);
    }
    disconnect() {
      this.targets.clear();
    }
    trigger() {
      this.cb(Array.from(this.targets, (target) => ({ target, contentRect: { width: 400, height: 300 } })));
    }
  }

  let currentFontScaleFactor = '1';
  const frames = [];
  const winListeners = new Map();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1000,
    innerHeight: 700,
    devicePixelRatio: 1,
    getComputedStyle: (el) => ({
      overflowX: el?.style?.overflowX || 'visible',
      overflowY: el?.style?.overflowY || 'visible',
      maxWidth: el?.style?.maxWidth || 'none',
      getPropertyValue(prop) {
        return prop === '--ui-font-scale' ? currentFontScaleFactor : '';
      },
    }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  globalThis.getComputedStyle = globalThis.window.getComputedStyle;
  globalThis.requestAnimationFrame = (cb) => {
    frames.push(cb);
    return frames.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.ResizeObserver = MockResizeObserver;

  const teardowns = [];
  t.after(() => {
    while (teardowns.length > 0) teardowns.pop()();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.ResizeObserver = prevRo;
  });

  const { attachLiquidGlassSheen, readElementAxisScale } = await import('../src/core/appearance.js');
  const { positionAnchoredPopup } = await import('../src/core/domPatch.js');
  const { CustomSelect } = await import('../src/components/ui/CustomSelect.js');
  const { CustomDateTimePicker } = await import('../src/components/ui/CustomDateTimePicker.js');
  const { ActionMenu } = await import('../src/components/ui/ActionMenu.js');
  const { CustomScrollbar } = await import('../src/components/ui/CustomScrollbar.js');
  const { createFloatingChartTooltipController } = await import('../src/components/charts/chartMotion.js');
  const { StepTrendChart } = await import('../src/components/charts/StepTrendChart.js');
  const { StepTableWidget } = await import('../src/components/widgets/StepTableWidget.js');

  // 1. positionAnchoredPopup scales viewport bounds back to local CSS coordinates under 1.25x zoom
  const panelClip = document.createElement('div');
  panelClip.style.overflowX = 'hidden';
  panelClip.style.overflowY = 'auto';
  panelClip.getBoundingClientRect = () => ({ left: 25, top: 25, right: 650, bottom: 525, width: 625, height: 500 });
  document.body.appendChild(panelClip);

  const root = document.createElement('div');
  root.offsetWidth = 80;
  root.offsetHeight = 24;
  root.getBoundingClientRect = () => ({ left: 450, top: 100, right: 550, bottom: 130, width: 100, height: 30 });
  const trigger = document.createElement('button');
  trigger.offsetWidth = 80;
  trigger.offsetHeight = 24;
  trigger.getBoundingClientRect = () => ({ left: 450, top: 100, right: 550, bottom: 130, width: 100, height: 30 });
  const popup = document.createElement('div');
  popup.offsetWidth = 220;
  popup.offsetHeight = 200;
  popup.scrollHeight = 200;
  popup.getBoundingClientRect = () => ({ left: 450, top: 135, right: 725, bottom: 385, width: 275, height: 250 });
  root.appendChild(trigger);
  root.appendChild(popup);
  panelClip.appendChild(root);

  assert.equal(readElementAxisScale(root, 'x'), 1.25);
  positionAnchoredPopup(root, trigger, popup, { margin: 6, gap: 4, maxHeight: 220, minFlipSpace: 140 });
  assert.equal(popup.style.left, '-140px', 'local right alignment equals triggerRight(80) - popupW(220) in unzoomed coordinates');
  assert.equal(popup.style.maxHeight, '220px');

  // 2. Shadow-DOM scroll + ResizeObserver reposition open CustomSelect & CustomDateTimePicker, and short panel caps dt-popover
  const shadowScroll = document.createElement('div');
  shadowScroll.className = 'custom-scroll-content';
  shadowScroll.style.overflowY = 'auto';
  let clipBottom = 460;
  shadowScroll.getBoundingClientRect = () => ({ left: 20, top: 40, right: 420, bottom: clipBottom, width: 400, height: clipBottom - 40 });
  const fakeShadowHost = document.createElement('div');
  fakeShadowHost.appendChild(shadowScroll);
  document.body.appendChild(fakeShadowHost);

  const dt = CustomDateTimePicker({ modelValue: Date.UTC(2026, 10, 22, 12, 30) });
  teardowns.push(() => dt.destroy());
  shadowScroll.appendChild(dt.el);
  dt.el.getBoundingClientRect = () => ({ left: 40, top: 200, right: 180, bottom: 224, width: 140, height: 24 });
  dt.refs.triggerBtn.getBoundingClientRect = () => ({ left: 40, top: 200, right: 180, bottom: 224, width: 140, height: 24 });
  dt.refs.popoverEl.offsetWidth = 248;
  dt.refs.popoverEl.offsetHeight = 250;
  dt.refs.popoverEl.scrollHeight = 250;
  dt.refs.popoverEl.getBoundingClientRect = () => ({ left: 40, top: 228, right: 288, bottom: 478, width: 248, height: 250 });

  dt.refs.triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(dt.refs.popoverEl.classList.contains('is-above'), false);
  assert.equal(dt.refs.popoverEl.style.maxHeight, '226px', 'CustomDateTimePicker caps maxHeight cleanly when maxHeight:0 is passed');

  // Simulate container shrinking via ResizeObserver without window.resize AND verify internal scrollTop is preserved
  dt.refs.popoverEl.scrollTop = 167;
  clipBottom = 340;
  for (const ro of roObservers) {
    if (ro.targets.has(shadowScroll)) ro.trigger();
  }
  assert.equal(dt.refs.popoverEl.classList.contains('is-above'), true, 'ResizeObserver flips dt-popover above when panel shrinks');
  assert.equal(dt.refs.popoverEl.style.maxHeight, '150px');
  assert.equal(dt.refs.popoverEl.scrollTop, 167, 'dt-popover preserves scrollTop when reposition clears/reapplies maxHeight');

  // Verify CustomSelect binds direct scroll listener on clipping ancestor inside detached/shadow subtree
  const sel = CustomSelect({ modelValue: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] });
  teardowns.push(() => sel.destroy());
  shadowScroll.appendChild(sel.el);
  let selBottom = 200;
  sel.el.getBoundingClientRect = () => ({ left: 40, top: selBottom - 24, right: 180, bottom: selBottom, width: 140, height: 24 });
  sel.refs.triggerBtn.getBoundingClientRect = () => ({ left: 40, top: selBottom - 24, right: 180, bottom: selBottom, width: 140, height: 24 });
  sel.refs.menuEl.offsetWidth = 180;
  sel.refs.menuEl.offsetHeight = 160;
  sel.refs.menuEl.scrollHeight = 160;
  sel.refs.menuEl.getBoundingClientRect = () => ({ left: 40, top: selBottom + 4, right: 220, bottom: selBottom + 164, width: 180, height: 160 });
  clipBottom = 460;
  sel.refs.triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(sel.refs.menuEl.classList.contains('is-above'), false);
  selBottom = 420;
  shadowScroll.dispatchEvent({ type: 'scroll', target: shadowScroll });
  assert.equal(sel.refs.menuEl.classList.contains('is-above'), true, 'Inner clip scroll event updates CustomSelect direction');

  // Narrow 110px panel clamps ActionMenu maxWidth without the old 120px floor overflowing
  const narrowMenuHost = document.createElement('div');
  narrowMenuHost.style.overflowX = 'hidden';
  narrowMenuHost.style.overflowY = 'auto';
  narrowMenuHost.getBoundingClientRect = () => ({ left: 0, top: 0, right: 110, bottom: 240, width: 110, height: 240 });
  document.body.appendChild(narrowMenuHost);
  const narrowMenu = ActionMenu({
    align: 'right',
    items: [{ key: 'a', label: 'Export CSV', onSelect() {} }],
  });
  teardowns.push(() => narrowMenu.destroy());
  narrowMenuHost.appendChild(narrowMenu.el);
  narrowMenu.el.getBoundingClientRect = () => ({ left: 82, top: 20, right: 106, bottom: 44, width: 24, height: 24 });
  narrowMenu.refs.triggerBtn.getBoundingClientRect = () => ({ left: 82, top: 20, right: 106, bottom: 44, width: 24, height: 24 });
  narrowMenu.refs.menuEl.offsetWidth = 152;
  narrowMenu.refs.menuEl.offsetHeight = 40;
  narrowMenu.refs.menuEl.getBoundingClientRect = () => ({ left: -46, top: 48, right: 106, bottom: 88, width: 152, height: 40 });
  narrowMenu.refs.open();
  assert.equal(narrowMenu.refs.menuEl.style.maxWidth, '98px', 'Right-aligned ActionMenu clamps within 110px container');
  assert.equal(narrowMenu.refs.menuEl.style.minWidth, '0px');

  // 3. ActionMenu uses bounded collision detection and flips upward in short panels
  const menu = ActionMenu({
    align: 'right',
    items: [
      { key: 'a', label: 'CSV', onSelect() {} },
      { key: 'b', label: 'Markdown', onSelect() {} },
    ],
  });
  teardowns.push(() => menu.destroy());
  shadowScroll.appendChild(menu.el);
  menu.el.getBoundingClientRect = () => ({ left: 370, top: 410, right: 394, bottom: 434, width: 24, height: 24 });
  menu.refs.triggerBtn.getBoundingClientRect = () => ({ left: 370, top: 410, right: 394, bottom: 434, width: 24, height: 24 });
  menu.refs.menuEl.offsetWidth = 152;
  menu.refs.menuEl.offsetHeight = 120;
  menu.refs.menuEl.scrollHeight = 120;
  menu.refs.menuEl.getBoundingClientRect = () => ({ left: 242, top: 438, right: 394, bottom: 558, width: 152, height: 120 });
  menu.refs.open();
  assert.equal(menu.refs.menuEl.classList.contains('is-above'), true, 'ActionMenu flips upward near panel bottom');
  assert.ok(Number.parseInt(menu.refs.menuEl.style.maxHeight, 10) <= 240);

  // 4. CustomScrollbar divides pointer delta by axis scale during thumb drag
  const sbContent = document.createElement('div');
  Object.assign(sbContent, { clientHeight: 200, scrollHeight: 1000, scrollTop: 0 });
  const sb = CustomScrollbar({ contentEl: sbContent });
  teardowns.push(() => sb.destroy());
  sb.refs.railEl.offsetHeight = 196;
  sb.refs.railEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 4, height: 245 }); // 1.25x scale
  sb.refs.thumbEl.dispatchEvent({ type: 'mousedown', clientY: 0, preventDefault() {}, stopPropagation() {} });
  // maxThumbTop = 196 - 39 = 157; 157 * 1.25 = 196.25 visual px should scroll ~full 800 overflow (not overshoot or clamp early)
  document.dispatchEvent({ type: 'mousemove', clientY: 78.5 * 1.25 });
  assert.equal(Math.round(sbContent.scrollTop), Math.round((78.5 / 157) * 800));
  document.dispatchEvent({ type: 'mouseup' });

  // 5. chartMotion keeps tooltips visible & aligned under 0.8x scaling
  const chartWrap = document.createElement('div');
  chartWrap.offsetWidth = 300;
  chartWrap.offsetHeight = 160;
  chartWrap.getBoundingClientRect = () => ({ left: 50, top: 50, right: 290, bottom: 178, width: 240, height: 128 }); // 0.8x
  const chartClip = document.createElement('div');
  chartClip.style.overflowX = 'hidden';
  chartClip.style.overflowY = 'auto';
  chartClip.getBoundingClientRect = () => ({ left: 40, top: 40, right: 320, bottom: 260, width: 280, height: 220 });
  chartClip.appendChild(chartWrap);
  document.body.appendChild(chartClip);
  const tipEl = document.createElement('div');
  tipEl.offsetWidth = 220;
  tipEl.offsetHeight = 90;
  tipEl.hidden = true;
  chartWrap.appendChild(tipEl);
  const tipCtrl = createFloatingChartTooltipController({ containerEl: chartWrap, tooltipEl: tipEl });
  teardowns.push(() => tipCtrl.destroy());
  tipCtrl.show({ fallbackX: 150, fallbackY: 80, pointer: { clientX: 50 + 120, clientY: 50 + 100 } });
  assert.equal(tipEl.hasAttribute('hidden'), false, 'Scaled tooltip must not disappear when viewport width < unscaled tipW');
  const tipX = Number.parseInt(tipEl.style.getPropertyValue('--tip-x'), 10);
  assert.ok(tipX >= 4 && tipX <= 76, `tip-x ${tipX} stays in local chart coordinates`);

  // 6. StepTrendChart redraws cleanly when devicePixelRatio changes during browser zoom
  let paintCalls = 0;
  const origCreateElement = document.createElement.bind(document);
  document.createElement = (tag, ...rest) => {
    const el = origCreateElement(tag, ...rest);
    if (tag === 'canvas') {
      el.getContext = () => ({
        setTransform() {},
        clearRect() { paintCalls += 1; },
        beginPath() {}, arc() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {},
        bezierCurveTo() {}, closePath() {}, createLinearGradient: () => ({ addColorStop() {} }),
      });
    }
    return el;
  };
  const stepChart = StepTrendChart({
    steps: [
      { stepIndex: 1, selectedTokPerSec: 80, ttftSec: 1.2, cacheHitRatio: 80, costUsd: 0.01 },
      { stepIndex: 2, selectedTokPerSec: 90, ttftSec: 1.1, cacheHitRatio: 85, costUsd: 0.02 },
    ],
  });
  teardowns.push(() => {
    stepChart.destroy();
    document.createElement = origCreateElement;
  });
  for (const box of stepChart.el.querySelectorAll('.step-quad-canvas-box')) {
    box.clientWidth = 200;
    box.clientHeight = 62;
    box.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 62 });
  }
  stepChart.refs.update({
    steps: [
      { stepIndex: 1, selectedTokPerSec: 80, ttftSec: 1.2, cacheHitRatio: 80, costUsd: 0.01 },
      { stepIndex: 2, selectedTokPerSec: 90, ttftSec: 1.1, cacheHitRatio: 85, costUsd: 0.02 },
    ],
    immediate: true,
  });
  const initialPaints = paintCalls;
  globalThis.window.devicePixelRatio = 1.5;
  for (const fn of winListeners.get('resize') || []) fn();
  assert.ok(paintCalls > initialPaints, 'DPR change on Ctrl +/- zoom redraws StepTrendChart canvases');

  // 7. Liquid Glass sheen divides pointer delta by card axis scale
  const lgRoot = document.createElement('div');
  lgRoot.setAttribute('data-ui-theme', 'liquid-glass');
  const card = document.createElement('div');
  card.className = 'panel';
  card.offsetWidth = 200;
  card.offsetHeight = 100;
  card.getBoundingClientRect = () => ({ left: 100, top: 50, right: 350, bottom: 175, width: 250, height: 125 }); // 1.25x
  lgRoot.appendChild(card);
  document.body.appendChild(lgRoot);
  const stopSheen = attachLiquidGlassSheen(lgRoot);
  teardowns.push(stopSheen);
  lgRoot.dispatchEvent({ type: 'pointermove', target: card, clientX: 200, clientY: 100 });
  frames.shift()();
  assert.equal(card.style.getPropertyValue('--lg-mx'), '80px', '100 visual px at 1.25x maps to 80 local px');
  assert.equal(card.style.getPropertyValue('--lg-my'), '40px');

  // 8. StepTableWidget keeps visible step anchor on md -> xl fontScale change even when content above table grows
  const stepViewport = document.createElement('div');
  let bodyOffset = 200;
  Object.assign(stepViewport, { scrollTop: bodyOffset + 484 * 28, clientHeight: 320, offsetHeight: 320 });
  stepViewport.getBoundingClientRect = () => ({ left: 0, top: 50, right: 480, bottom: 370, width: 480, height: 320 });
  const stepWidget = StepTableWidget({ scrollViewport: stepViewport });
  teardowns.push(() => stepWidget.destroy());
  const { stepsTablePane, stepsTbody, anomalyTipEl, renderStepTable, refreshViewport } = stepWidget.refs;
  Object.assign(stepsTablePane, { scrollTop: 0, clientHeight: 20000, clientWidth: 460 });
  stepsTbody.getBoundingClientRect = () => ({ top: 50 + bodyOffset - stepViewport.scrollTop });
  const longSteps = Array.from({ length: 600 }, (_, i) => ({
    stepIndex: i + 1,
    turnIndex: i + 1,
    isTurnStart: true,
    turnPromptClean: `Prompt ${i + 1}`,
    selectedTokPerSec: 100,
  }));
  renderStepTable(longSteps, 'cid-fontscale', ['step'], 'en-US', { showStepTurnRail: true });
  const beforeMounted = stepsTbody.children
    .filter((r) => !r.classList.contains('step-vsizer') && !r.classList.contains('step-vspacer'))
    .map((r) => r.children[0].textContent);
  assert.ok(beforeMounted.includes('#485'));
  // Calibrate initial md at 28px first so no pending calibration interferes
  for (const [i, r] of stepsTbody.children.slice(2, -1).entries()) {
    r.setRect({ top: i * 28, bottom: (i + 1) * 28, height: 28 });
  }
  frames.shift()();

  // Switch font scale md -> xl, verify initial step anchor #485, then simulate above-table cards growing (200 -> 285px) before calibration
  currentFontScaleFactor = '1.28';
  refreshViewport();
  const afterEstimateMounted = stepsTbody.children
    .filter((r) => !r.classList.contains('step-vsizer') && !r.classList.contains('step-vspacer'))
    .map((r) => r.children[0].textContent);
  assert.ok(afterEstimateMounted.includes('#485'), 'step #485 stays mounted right after font-scale change');
  // Simulate sibling cards above table growing before calibration measures actual 37px rows
  bodyOffset = 285;
  for (const [i, r] of stepsTbody.children.slice(2, -1).entries()) {
    r.setRect({ top: i * 37, bottom: (i + 1) * 37, height: 37 });
  }
  frames.shift()();
  const afterCalibMounted = stepsTbody.children
    .filter((r) => !r.classList.contains('step-vsizer') && !r.classList.contains('step-vspacer'))
    .map((r) => r.children[0].textContent);
  assert.ok(afterCalibMounted.includes('#485'), 'step #485 remains anchored even after above-table growth + post-scale calibration');
  assert.equal(stepViewport.scrollTop, 285 + 484 * 37);

  // Reduced browser zoom (Ctrl -: devicePixelRatio drops from 1.5 -> 0.75) re-calibrates row height without losing #485
  globalThis.window.devicePixelRatio = 0.75;
  for (const fn of winListeners.get('resize') || []) fn();
  for (const [i, r] of stepsTbody.children.slice(2, -1).entries()) {
    r.setRect({ top: i * 35, bottom: (i + 1) * 35, height: 35 });
  }
  frames.shift()();
  const afterReducedZoomMounted = stepsTbody.children
    .filter((r) => !r.classList.contains('step-vsizer') && !r.classList.contains('step-vspacer'))
    .map((r) => r.children[0].textContent);
  assert.ok(afterReducedZoomMounted.includes('#485'), 'step #485 stays anchored after reduced browser zoom DPR recalibration');

  // Turn-rail hover divides relX by scaleX (20 visual px at 1.25x === 16 local px <= 18)
  const scaledStandalone = StepTableWidget({ standalone: true });
  teardowns.push(() => scaledStandalone.destroy());
  scaledStandalone.refs.stepsTablePane.clientWidth = 400;
  scaledStandalone.refs.stepsTablePane.clientHeight = 90;
  scaledStandalone.refs.stepsTablePane.offsetWidth = 400;
  scaledStandalone.refs.stepsTablePane.offsetHeight = 90;
  scaledStandalone.refs.stepsTablePane.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 112.5, width: 500, height: 112.5 });
  scaledStandalone.refs.renderStepTable(
    [{ stepIndex: 1, turnIndex: 1, isTurnStart: true, turnPromptClean: 'Rail prompt', ttftSec: 2, durationSec: 5 }],
    'cid-rail',
    ['ttft'],
    'en-US',
    { showStepTurnRail: true }
  );
  const firstTd = scaledStandalone.refs.stepsTbody.children[0].children[0];
  firstTd.offsetWidth = 100;
  firstTd.getBoundingClientRect = () => ({ left: 100, top: 20, right: 225, bottom: 48, width: 125, height: 28 }); // 1.25x
  firstTd.onmousemove({ clientX: 120, target: firstTd });
  assert.equal(scaledStandalone.refs.turnTipEl.hasAttribute('hidden'), false, 'Scaled 20 visual px (16 local px) still hits turn rail');

  // Shallow panel clamps anomalyTipEl maxHeight, marks it scrollable, and keeps it open when moving pointer onto it
  scaledStandalone.el.offsetWidth = 400;
  scaledStandalone.el.offsetHeight = 90;
  scaledStandalone.el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 112.5, width: 500, height: 112.5 });
  scaledStandalone.refs.anomalyTipEl.offsetWidth = 220;
  scaledStandalone.refs.anomalyTipEl.offsetHeight = 160;
  scaledStandalone.refs.anomalyTipEl.scrollHeight = 160;
  const timingTd = scaledStandalone.refs.stepsTbody.children[0].children[0];
  scaledStandalone.refs.showAnomalyTip(timingTd, { title: 'Slow', sub: 'Details' });
  assert.equal(scaledStandalone.refs.anomalyTipEl.style.maxHeight, '82px');
  assert.equal(scaledStandalone.refs.anomalyTipEl.classList.contains('is-scrollable'), true);
  timingTd.onmouseleave({ relatedTarget: scaledStandalone.refs.anomalyTipEl });
  assert.equal(scaledStandalone.refs.anomalyTipEl.hasAttribute('hidden'), false, 'Moving pointer into scrollable diagnostic tip keeps it open');
  scaledStandalone.refs.anomalyTipEl.dispatchEvent({ type: 'mouseleave', relatedTarget: document.body });
  assert.equal(scaledStandalone.refs.anomalyTipEl.hasAttribute('hidden'), true);

  // 9. Built stylesheet pairs floating summary scaling tokens, date-picker narrow grid layout, scrollable anomaly tip & container queries
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(stylesCss, /\.wm-floating-summary \.wm-cap-slot\s*\{[^}]*height:\s*calc\(18px \* var\(--ui-font-scale, 1\)\)/);
  assert.match(stylesCss, /\.wm-floating-summary \.wm-ctx-seg\s*\{[^}]*min-width:\s*calc\(58px \* var\(--ui-font-scale, 1\)\)/);
  assert.match(stylesCss, /\.dt-days\s*\{[^}]*grid-template-columns:\s*repeat\(7,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(stylesCss, /\.dt-day\s*\{[^}]*min-width:\s*0;[^}]*padding:\s*0;/);
  assert.match(stylesCss, /\.dt-time-controls\s*\{[^}]*flex-wrap:\s*wrap;[^}]*max-width:\s*100%;/);
  assert.match(stylesCss, /\.dt-nav > span\s*\{[^}]*min-width:\s*0;[^}]*text-overflow:\s*ellipsis;/);
  assert.match(stylesCss, /\.step-anomaly-tip\.is-scrollable\s*\{[^}]*pointer-events:\s*auto;[^}]*overscroll-behavior:\s*contain;/);
  assert.match(stylesCss, /@container agy-panel \(max-width:\s*520px\)/);
  assert.match(stylesCss, /@container agy-panel \(max-width:\s*420px\)/);
});

test('measureNaturalStepTableWidth suspends virtual-table column locks and removes CSS zoom inflation', async () => {
  const { document } = createMockDom();
  const { measureNaturalStepTableWidth } = await import('../src/components/layout/WindowOverlayShell.js');

  const popoverEl = document.createElement('div');
  popoverEl.className = 'wm-popover-panel';
  popoverEl.offsetWidth = 540;
  let cssScale = 1;
  popoverEl.getBoundingClientRect = () => ({ width: 540 * cssScale, height: 600 * cssScale });

  const pane = document.createElement('div');
  pane.className = 'table-viewport is-step-table';
  pane.clientWidth = 482;
  pane.offsetWidth = 482;
  pane.getBoundingClientRect = () => ({ width: 482 * cssScale, height: 320 * cssScale });

  const tableEl = document.createElement('table');
  tableEl.className = 'data-table steps-data-table is-cols-locked';
  tableEl.style.width = '100%';
  tableEl.style.minWidth = '482px';

  const thead = document.createElement('thead');
  const tr = document.createElement('tr');
  const lockedThWidths = ['46px', '149.59px', '67.47px', '67.47px', '84px', '67.47px'];
  const ths = lockedThWidths.map((w) => {
    const th = document.createElement('th');
    th.style.width = w;
    tr.appendChild(th);
    return th;
  });
  thead.appendChild(tr);
  tableEl.appendChild(thead);
  pane.appendChild(tableEl);
  popoverEl.appendChild(pane);

  // Simulate Chromium layout: while locked or any th has an inline pixel width or minWidth,
  // `width: max-content` cannot shrink below the sum of locked th widths (causing +4px runaway growth).
  const intrinsicWidth = 456;
  tableEl.getBoundingClientRect = () => {
    const anyLockedTh = ths.some((th) => Boolean(th.style.width));
    const hasFixedLayout =
      tableEl.classList.contains('is-cols-locked') && tableEl.style.tableLayout !== 'auto';
    const minW = Number.parseFloat(tableEl.style.minWidth) || 0;
    const lockedSum = ths.reduce((sum, th) => sum + (Number.parseFloat(th.style.width) || 0), 0);
    const cssW =
      hasFixedLayout || anyLockedTh
        ? Math.max(intrinsicWidth, lockedSum, minW)
        : Math.max(intrinsicWidth, minW);
    return { width: cssW * cssScale, height: 240 * cssScale };
  };

  // At 1.0x scale: measures unlocked intrinsic width (456) instead of locked pane width (482), and restores all locks
  assert.equal(measureNaturalStepTableWidth(tableEl, pane, popoverEl), intrinsicWidth);
  assert.equal(tableEl.classList.contains('is-cols-locked'), true, 'restores is-cols-locked class');
  assert.equal(tableEl.style.width, '100%', 'restores table width');
  assert.equal(tableEl.style.minWidth, '482px', 'restores table minWidth');
  assert.equal(tableEl.style.tableLayout, '', 'restores tableLayout');
  assert.deepEqual(
    ths.map((th) => th.style.width),
    lockedThWidths,
    'restores every locked th inline width'
  );

  // At 1.25x CSS zoom/scale: divides viewport rect width by scaleX so popover does not inflate by 1.25x
  cssScale = 1.25;
  assert.equal(measureNaturalStepTableWidth(tableEl, pane, popoverEl), intrinsicWidth);
  assert.equal(tableEl.classList.contains('is-cols-locked'), true);
  assert.deepEqual(
    ths.map((th) => th.style.width),
    lockedThWidths
  );

  // Also restores locks cleanly even if layout measurement throws
  tableEl.getBoundingClientRect = () => {
    throw new Error('forced measurement failure');
  };
  assert.throws(() => measureNaturalStepTableWidth(tableEl, pane, popoverEl), /forced measurement failure/);
  assert.equal(tableEl.classList.contains('is-cols-locked'), true);
  assert.equal(tableEl.style.width, '100%');
  assert.equal(tableEl.style.minWidth, '482px');
  assert.deepEqual(
    ths.map((th) => th.style.width),
    lockedThWidths
  );
});

test('CSS zoom helpers, floating pointer scaling, and anchored popup scroll-out closing/dedup work cleanly', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRo = globalThis.ResizeObserver;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 720,
    innerHeight: 560,
    getComputedStyle: (el) => ({
      overflowX: el?.style?.overflowX || 'visible',
      overflowY: el?.style?.overflowY || 'visible',
      maxWidth: el?.style?.maxWidth || 'none',
      zoom: el?.style?.zoom || '',
      transform: el?.style?.transform || 'none',
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.getComputedStyle = globalThis.window.getComputedStyle;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  const cleanups = [];
  t.after(() => {
    while (cleanups.length > 0) {
      cleanups.pop()();
    }
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.ResizeObserver = prevRo;
  });

  const { readElementCssZoom } = await import('../src/core/appearance.js');
  const { bindAnchoredPopupPositioning } = await import('../src/core/domPatch.js');
  const { CustomSelect } = await import('../src/components/ui/CustomSelect.js');
  const { createFloatingPanelController } = await import('../src/components/layout/floatingPanelController.js');

  // 1. readElementCssZoom prefers native currentCSSZoom and falls back to computed CSS zoom chain
  const zoomHost = document.createElement('div');
  zoomHost.currentCSSZoom = 1.25;
  assert.equal(readElementCssZoom(zoomHost), 1.25);

  const fallbackParent = document.createElement('div');
  fallbackParent.style.zoom = '1.25';
  const fallbackChild = document.createElement('div');
  fallbackParent.appendChild(fallbackChild);
  assert.equal(readElementCssZoom(fallbackChild), 1.25);

  // 2. Floating panel drag & resize divide pointer deltas by getPointerScale (1.25x zoom)
  const bar = document.createElement('div');
  const pill = document.createElement('button');
  const rightHandle = document.createElement('div');
  let latestLayout = null;
  const ctrl = createFloatingPanelController({
    bar,
    pill,
    handles: [[rightHandle, 'right']],
    getViewport: () => ({ width: 576, height: 448 }),
    getPointerScale: () => 1.25,
    getStorage: () => null,
    onLayout: (layout) => {
      latestLayout = layout;
    },
  });
  cleanups.push(() => ctrl.dispose());
  ctrl.reflow(true);
  const startX = latestLayout.x;
  const startW = latestLayout.width;
  bar.dispatchEvent({ type: 'pointerdown', button: 0, isPrimary: true, pointerId: 1, clientX: 200, clientY: 100 });
  bar.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 150, clientY: 100 }); // -50 visual px = -40 local px
  bar.dispatchEvent({ type: 'pointerup', pointerId: 1, clientX: 150, clientY: 100 });
  assert.equal(latestLayout.x, Math.max(12, startX - 40), 'drag delta divides by 1.25x pointer scale');
  assert.equal(latestLayout.width, startW);

  // 3. bindAnchoredPopupPositioning deduplicates the same scroll Event across ShadowRoot capture & clip ancestor
  const fakeShadowRoot = document.createElement('div');
  const scrollClip = document.createElement('div');
  scrollClip.style.overflowX = 'hidden';
  scrollClip.style.overflowY = 'auto';
  scrollClip.getBoundingClientRect = () => ({ left: 20, top: 60, right: 420, bottom: 460, width: 400, height: 400 });
  fakeShadowRoot.appendChild(scrollClip);
  const anchorRoot = document.createElement('div');
  anchorRoot.getRootNode = () => fakeShadowRoot;
  scrollClip.appendChild(anchorRoot);

  let updateCalls = 0;
  const disposeBind = bindAnchoredPopupPositioning(anchorRoot, () => {
    updateCalls += 1;
  });
  const sharedScrollEvt = { type: 'scroll', target: scrollClip };
  fakeShadowRoot.dispatchEvent(sharedScrollEvt);
  scrollClip.dispatchEvent(sharedScrollEvt);
  assert.equal(updateCalls, 1, 'same scroll event firing on ShadowRoot and clip ancestor triggers update once');
  disposeBind();

  // 4. CustomSelect automatically closes when scrolling moves its trigger completely outside the clip viewport
  const sel = CustomSelect({
    modelValue: 'a',
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ],
  });
  cleanups.push(() => sel.destroy());
  scrollClip.appendChild(sel.el);
  let trigTop = 120;
  sel.el.getBoundingClientRect = () => ({ left: 40, top: trigTop, right: 180, bottom: trigTop + 24, width: 140, height: 24 });
  sel.refs.triggerBtn.getBoundingClientRect = () => ({
    left: 40,
    top: trigTop,
    right: 180,
    bottom: trigTop + 24,
    width: 140,
    height: 24,
  });
  sel.refs.menuEl.offsetWidth = 180;
  sel.refs.menuEl.offsetHeight = 120;
  sel.refs.menuEl.getBoundingClientRect = () => ({ left: 40, top: trigTop + 28, right: 220, bottom: trigTop + 148, width: 180, height: 120 });

  sel.refs.triggerBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(sel.refs.menuEl.hasAttribute('hidden'), false, 'menu opens while trigger is inside clip bounds');

  // Scroll trigger completely above scrollClip top (60): bottom 58 <= 61 -> auto-closes menu
  trigTop = 34;
  scrollClip.dispatchEvent({ type: 'scroll', target: scrollClip });
  assert.equal(sel.refs.menuEl.hasAttribute('hidden'), true, 'menu closes when trigger scrolls out of viewport');

  // 5. readUntransformedAnchorRect removes ONLY the element's own transient press scale,
  //    preserving ancestor `transform: scale(...)` at rest and during press
  const { readUntransformedAnchorRect } = await import('../src/components/layout/WindowOverlayShell.js');
  const pressedCapsule = document.createElement('button');
  pressedCapsule.offsetWidth = 240;
  pressedCapsule.offsetHeight = 28;
  pressedCapsule.currentCSSZoom = 1;
  pressedCapsule.style.transform = 'matrix(0.965, 0, 0, 0.965, 0, 0)';
  // Pressed scale(0.965) around center (1000, 20): width shrinks by 8.4px -> right edge pulled left by 4.2px
  const scaledRight = 1000 + (240 * 0.965) / 2;
  const scaledLeft = 1000 - (240 * 0.965) / 2;
  const restored = readUntransformedAnchorRect(pressedCapsule, {
    left: scaledLeft,
    right: scaledRight,
    top: 20 - (28 * 0.965) / 2,
    bottom: 20 + (28 * 0.965) / 2,
    width: 240 * 0.965,
    height: 28 * 0.965,
  });
  assert.ok(Math.abs(restored.left - 880) < 1e-6);
  assert.ok(
    Math.abs(restored.right - 1120) < 1e-6,
    'reconstructs exact resting right edge so popover does not jump right after click'
  );
  assert.ok(Math.abs(restored.top - 6) < 1e-6);
  assert.ok(Math.abs(restored.bottom - 34) < 1e-6);

  // Under ancestor `transform: scale(0.8)`, a 240px button renders 192px wide (right=292) at rest.
  // readUntransformedAnchorRect must preserve right=292 both at rest and during own scale(0.965) press.
  const scaledHostCapsule = document.createElement('button');
  scaledHostCapsule.offsetWidth = 240;
  scaledHostCapsule.offsetHeight = 28;
  scaledHostCapsule.style.transform = 'none';
  const restingUnderAncestor = readUntransformedAnchorRect(scaledHostCapsule, {
    left: 100,
    right: 292,
    top: 10,
    bottom: 32.4,
    width: 192,
    height: 22.4,
  });
  assert.equal(restingUnderAncestor.right, 292, 'preserves ancestor scale at rest without inflating to 316');

  scaledHostCapsule.style.transform = 'matrix(0.965, 0, 0, 0.965, 0, 0)';
  const pressedUnderAncestor = readUntransformedAnchorRect(scaledHostCapsule, {
    left: 196 - (192 * 0.965) / 2,
    right: 196 + (192 * 0.965) / 2,
    top: 21.2 - (22.4 * 0.965) / 2,
    bottom: 21.2 + (22.4 * 0.965) / 2,
    width: 192 * 0.965,
    height: 22.4 * 0.965,
  });
  assert.ok(
    Math.abs(pressedUnderAncestor.right - 292) < 1e-6,
    'removes only own press scale while preserving ancestor transform scale'
  );
});

test('step and model tables center every column header and cell with strictly symmetric horizontal padding', () => {
  const builtStyles = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  assert.match(
    builtStyles,
    /\.data-table th,\s*\.data-table td\s*\{[^}]*text-align:\s*center;/,
    'default .data-table headers and cells should be centered'
  );
  assert.match(
    builtStyles,
    /\.data-table th\.is-right,\s*\.data-table td\.is-right\s*\{[^}]*text-align:\s*center;/,
    '.is-right step columns should also be centered'
  );
  assert.match(
    builtStyles,
    /\.data-table th:last-child,\s*\.data-table td:last-child\s*\{[^}]*text-align:\s*center;/,
    'last column header and cell (e.g. cost) should be centered'
  );
  assert.match(
    builtStyles,
    /\.step-th-inner\s*\{[^}]*justify-content:\s*center;/,
    'sortable step header inner wrapper should center label and sort icon'
  );
  assert.match(
    builtStyles,
    /\.data-table th:last-child \.step-th-inner,\s*\.data-table th\.is-right \.step-th-inner\s*\{[^}]*justify-content:\s*center;/
  );

  // Edge columns and turn-rail first column must use strictly symmetric horizontal padding so content sits at cell center
  assert.match(
    builtStyles,
    /\.data-table th:first-child,\s*\.data-table td:first-child\s*\{[^}]*padding-left:\s*calc\(8px \* var\(--ui-font-scale, 1\)\);\s*padding-right:\s*calc\(8px \* var\(--ui-font-scale, 1\)\);/
  );
  assert.match(
    builtStyles,
    /\.data-table th:last-child,\s*\.data-table td:last-child\s*\{[^}]*padding-left:\s*calc\(8px \* var\(--ui-font-scale, 1\)\);\s*padding-right:\s*calc\(8px \* var\(--ui-font-scale, 1\)\);/
  );
  assert.doesNotMatch(
    builtStyles,
    /\.steps-data-table th:(?:first|last)-child,\s*\.steps-data-table td:(?:first|last)-child\s*\{/,
    'no asymmetric edge padding override on .steps-data-table first/last columns'
  );
  assert.match(
    builtStyles,
    /\.steps-data-table\.has-turn-rail th:first-child,\s*\.steps-data-table\.has-turn-rail td:first-child\s*\{[^}]*padding-left:\s*17px;\s*padding-right:\s*17px;/,
    'turn-rail first column uses symmetric 17px horizontal padding'
  );

  // Consumption model breakdown table also centers every column symmetrically including model and last column
  assert.match(
    builtStyles,
    /\.cons-models-table thead th\s*\{[^}]*text-align:\s*center;/,
    'consumption model table headers should be centered'
  );
  assert.match(
    builtStyles,
    /\.cons-models-table thead th\.col-model,\s*\.cons-models-table tbody td\.col-model\s*\{[^}]*text-align:\s*center;\s*padding-left:\s*4px;\s*padding-right:\s*4px;/,
    'consumption model column header and cells should be centered symmetrically'
  );
  assert.match(
    builtStyles,
    /\.cons-models-table thead th:last-child,\s*\.cons-models-table tbody td:last-child\s*\{[^}]*padding-left:\s*4px;\s*padding-right:\s*4px;/,
    'consumption last column should use symmetric horizontal padding'
  );
});

test('one-time settingsSchemaVersion v2 migration auto-adopts liquid_glass without startup writes and preserves later user choices & v3+ fields', async () => {
  const { backendHarness } = await import('./backend-harness.mjs');
  const { CURRENT_SETTINGS_SCHEMA_VERSION, migratePersistedSettings } = await import(
    '../backend/settings-schema.mjs'
  );
  assert.equal(CURRENT_SETTINGS_SCHEMA_VERSION, 2);

  // 1. Legacy persisted config with uiTheme: 'default' and no settingsSchemaVersion migrates cleanly in memory
  //    with ZERO startup disk writes (eliminating concurrent save overwrite & rename truncation hazards)
  const hLegacy = backendHarness({
    settings: { language: 'zh-CN', uiTheme: 'default', modernUi: true },
  });
  const firstLoaded = hLegacy.loadSettings();
  assert.equal(firstLoaded.uiTheme, 'liquid_glass');
  assert.equal(firstLoaded.modernUi, true);
  assert.equal(firstLoaded.settingsSchemaVersion, 2);
  assert.equal(hLegacy.state.saves.length, 0, 'pure read-only loadSettings never writes or races on startup');

  // 2. Saving any unrelated setting persists the migrated liquid_glass + settingsSchemaVersion: 2
  const fontRes = hLegacy.executeSettingsAction({ fontScale: 'lg' });
  assert.equal(fontRes.ok, true);
  assert.equal(fontRes.updated.uiTheme, 'liquid_glass');
  assert.equal(fontRes.updated.fontScale, 'lg');
  assert.equal(fontRes.updated.settingsSchemaVersion, 2);

  // 3. User switches back to Classic ('default') -> respected permanently (even if payload tries to downgrade version)
  const switchRes = hLegacy.executeSettingsAction({ uiTheme: 'default', settingsSchemaVersion: 1 });
  assert.equal(switchRes.ok, true);
  assert.equal(switchRes.updated.uiTheme, 'default');
  assert.equal(switchRes.updated.settingsSchemaVersion, 2);
  const savesAfterSwitch = hLegacy.state.saves.length;
  const reloadedClassic = hLegacy.loadSettings();
  assert.equal(reloadedClassic.uiTheme, 'default', 'user choice to switch back to Classic is permanently preserved');
  assert.equal(reloadedClassic.settingsSchemaVersion, 2);
  assert.equal(hLegacy.state.saves.length, savesAfterSwitch);

  // 4. Legacy persisted { modernUi: false } without settingsSchemaVersion also upgrades to liquid_glass
  const legacyModernOff = migratePersistedSettings({ language: 'en-US', modernUi: false });
  assert.equal(legacyModernOff.migrated, true);
  assert.equal(legacyModernOff.settings.uiTheme, 'liquid_glass');
  assert.equal(legacyModernOff.settings.modernUi, true);
  assert.equal(legacyModernOff.settings.settingsSchemaVersion, 2);

  // 5. Already-migrated { uiTheme: 'default', settingsSchemaVersion: 2 } and empty {} do not trigger migration
  assert.equal(migratePersistedSettings({ uiTheme: 'default', settingsSchemaVersion: 2 }).migrated, false);
  assert.equal(migratePersistedSettings({}).migrated, false);

  // 6. Editing a future v3+ settings file (both normal save AND CLI force_install) preserves
  //    all unrecognized v3+ JSON keys including a literal top-level "__proto__" own property
  const futureSeed = JSON.parse(
    JSON.stringify({
      settingsSchemaVersion: 3,
      language: 'zh-CN',
      uiTheme: 'default',
      fontScale: 'md',
      enableCliStatusLine: false,
      futureExperimentalToggle: { mode: 'adaptive', threshold: 42 },
    }).replace('{', '{"__proto__":{"customProtoFlag":true},')
  );
  const hFuture = backendHarness({ settings: futureSeed });

  const futureEditRes = hFuture.executeSettingsAction({ fontScale: 'lg', settingsSchemaVersion: 3.5 });
  assert.equal(futureEditRes.ok, true);
  assert.equal(hFuture.state.settings.settingsSchemaVersion, 3, 'ignores malformed client schema version and preserves on-disk v3');
  assert.equal(hFuture.state.settings.fontScale, 'lg', 'applies requested edit');
  assert.equal(hFuture.state.settings.uiTheme, 'default', 'preserves existing theme');
  assert.deepEqual(
    hFuture.state.settings.futureExperimentalToggle,
    { mode: 'adaptive', threshold: 42 },
    'preserves unrecognized v3+ preference keys on save'
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(hFuture.state.settings, '__proto__'),
    true,
    'preserves literal "__proto__" own JSON property on normal save'
  );
  assert.deepEqual(hFuture.state.settings['__proto__'], { customProtoFlag: true });

  // Also verify CLI statusLine force_install preserves v3+ unknown fields including "__proto__"
  const cliForceRes = await hFuture.dispatchBridgeApiRequest('/api/settings', 'POST', {
    __cliStatusLineAction: 'force_install',
  });
  assert.ok(cliForceRes.status === 200 || cliForceRes.status === 500);
  assert.equal(hFuture.state.settings.enableCliStatusLine, true, 'force_install enables CLI statusLine');
  assert.equal(hFuture.state.settings.settingsSchemaVersion, 3, 'force_install preserves schema version 3');
  assert.deepEqual(
    hFuture.state.settings.futureExperimentalToggle,
    { mode: 'adaptive', threshold: 42 },
    'force_install preserves unrecognized v3+ preference keys'
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(hFuture.state.settings, '__proto__'),
    true,
    'force_install preserves literal "__proto__" own JSON property'
  );
  assert.deepEqual(hFuture.state.settings['__proto__'], { customProtoFlag: true });
});

test('ConsumptionView models table supports 3-state column sorting and preserves sort UI across locale switches', async (t) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevRo = globalThis.ResizeObserver;

  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    devicePixelRatio: 1,
    getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'visible', zoom: '', transform: 'none' }),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.getComputedStyle = globalThis.window.getComputedStyle;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };

  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const prevLang = i18nStore.getState().language;
  const { uiStore } = await import('../src/store/uiStore.js');
  const prevUiState = { ...uiStore.getState() };
  const { telemetryStore } = await import('../src/store/telemetryStore.js');
  const prevTelState = { ...telemetryStore.getState() };

  const cleanups = [];
  t.after(() => {
    while (cleanups.length > 0) {
      cleanups.pop()();
    }
    setI18nLanguage(prevLang);
    uiStore.setState(prevUiState);
    telemetryStore.setState(prevTelState);
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.ResizeObserver = prevRo;
  });

  const { ConsumptionView, sortConsumptionModels } = await import('../src/views/ConsumptionView.js');

  // 1. Pure sortConsumptionModels checks: desc/asc, string model sort, and null/unpriced sinking
  const sampleModels = [
    { displayText: '4-neon-high', totalTokens: 3000, costUsd: 1.2, unpricedCalls: 0, calls: 5, cacheHitPct: 90, avgTokPerSec: 120, avgTtftSec: 4.5 },
    { displayText: '4-argon-fast', totalTokens: 2000, costUsd: 0, unpricedCalls: 3, calls: 3, cacheHitPct: 99, avgTokPerSec: 0, avgTtftSec: null },
    { displayText: '4-hydrogen-high', totalTokens: 1000, costUsd: 2.5, unpricedCalls: 0, calls: 8, cacheHitPct: 95, avgTokPerSec: 220, avgTtftSec: 3.1 },
  ];
  assert.deepEqual(
    sortConsumptionModels(sampleModels, 'cost', 'desc', 6000).map((m) => m.displayText),
    ['4-hydrogen-high', '4-neon-high', '4-argon-fast'],
    'unpriced model sinks to bottom on cost desc'
  );
  assert.deepEqual(
    sortConsumptionModels(sampleModels, 'cost', 'asc', 6000).map((m) => m.displayText),
    ['4-neon-high', '4-hydrogen-high', '4-argon-fast'],
    'unpriced model still sinks to bottom on cost asc'
  );
  assert.deepEqual(
    sortConsumptionModels(sampleModels, 'speed', 'desc', 6000).map((m) => m.displayText),
    ['4-hydrogen-high', '4-neon-high', '4-argon-fast'],
    'zero/missing TPS sinks to bottom'
  );
  assert.deepEqual(
    sortConsumptionModels(sampleModels, 'model', 'asc', 6000).map((m) => m.displayText),
    ['4-argon-fast', '4-hydrogen-high', '4-neon-high']
  );

  // 2. DOM header click interaction: cost desc -> cost asc -> reset (tokens desc) + locale switch safety
  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'consumption', monitorVisible: true }, { sync: true });
  const view = ConsumptionView();
  cleanups.push(() => view.destroy());
  document.body.appendChild(view.el);

  telemetryStore.setState(
    {
      selectedTimeRange: 'today',
      telemetry: {
        settings: { modelDisplayMode: 'short', showUpstreamModel: false, orchestratorIdMode: 'compact' },
        consumption: {
          revision: 1,
          selectedRange: { key: 'today', label: 'Today', startMs: 1700000000000, endMs: 1700003600000 },
          account: { totalTokens: 6000, inputTokens: 1000, cacheReadTokens: 4500, outputTokens: 500, costUsd: 3.7, cacheHitPct: 95, calls: 16 },
          trendSeries: [],
        },
        modelBreakdown: [
          { shortName: '4-neon-high', label: '4-neon-high', totalTokens: 3000, costUsd: 1.2, unpricedCalls: 0, calls: 5, cacheHitPct: 90, avgTokPerSec: 120, avgTtftSec: 4.5 },
          { shortName: '4-argon-fast', label: '4-argon-fast', totalTokens: 2000, costUsd: 0, unpricedCalls: 3, calls: 3, cacheHitPct: 99, avgTokPerSec: 0, avgTtftSec: null },
          { shortName: '4-hydrogen-high', label: '4-hydrogen-high', totalTokens: 1000, costUsd: 2.5, unpricedCalls: 0, calls: 8, cacheHitPct: 95, avgTokPerSec: 220, avgTtftSec: 3.1 },
        ],
      },
    },
    { sync: true }
  );

  const table = view.el.querySelector('.cons-models-table');
  const ths = table.querySelectorAll('thead th');
  const readRowNames = () =>
    table.querySelectorAll('tbody tr').map((tr) => tr.querySelector('td.col-model').textContent);

  assert.equal(ths.length, 8);
  assert.deepEqual(readRowNames(), ['neon high', 'argon-fast', 'hydrogen high'], 'default order is tokens desc');

  const costTh = ths[3];
  const costBtn = costTh.querySelector('button.cons-th-sort-btn');
  assert.ok(costBtn, 'sortable th renders a natively keyboard-focusable <button type="button">');
  assert.equal(costBtn.getAttribute('type'), 'button');
  assert.ok(costBtn.getAttribute('aria-label'));

  // Clicking the inner button toggles sort once (stopPropagation prevents double toggle via th.onclick)
  costBtn.onclick({ stopPropagation() {} });
  assert.equal(costTh.getAttribute('aria-sort'), 'descending');
  assert.equal(costTh.classList.contains('is-sorted'), true);
  assert.deepEqual(readRowNames(), ['hydrogen high', 'neon high', 'argon-fast']);

  // Clicking via th directly also works cleanly
  costTh.onclick();
  assert.equal(costTh.getAttribute('aria-sort'), 'ascending');
  assert.deepEqual(readRowNames(), ['neon high', 'hydrogen high', 'argon-fast']);

  // Locale switch updates header label span without clobbering .step-sort-icon or button
  setI18nLanguage('en-US');
  await Promise.resolve();
  assert.equal(costTh.querySelector('.step-th-label').textContent, 'Cost');
  assert.ok(costTh.querySelector('.step-sort-icon'), 'sort icon survives locale change');
  assert.equal(costTh.querySelector('.step-sort-icon').hasAttribute('hidden'), false);

  costBtn.onclick({ stopPropagation() {} });
  assert.equal(costTh.getAttribute('aria-sort'), 'none');
  assert.equal(costTh.classList.contains('is-sorted'), false);
  assert.deepEqual(readRowNames(), ['neon high', 'argon-fast', 'hydrogen high'], '3rd click restores default order');
});

test('overlay.css uses scalable --fs-* font tokens with zero hardcoded pixel font sizes', () => {
  const overlayCss = fs.readFileSync(new URL('../src/styles/overlay.css', import.meta.url), 'utf8');
  const builtStyles = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  assert.doesNotMatch(overlayCss, /font-size:\s*\d+(?:\.\d+)?px/, 'overlay.css must not hardcode pixel font sizes');
  assert.match(builtStyles, /:host\(\.wm-capsule-host\)\s*\{[^}]*font-size:\s*var\(--fs-md\);/);
  assert.match(builtStyles, /\.wm-multi-btn\s*\{[^}]*font-size:\s*var\(--fs-md\);/);
  assert.match(builtStyles, /\.wm-capsule-btn\s*\{[^}]*font-size:\s*var\(--fs-md\);/);
  assert.match(builtStyles, /\.wm-update-btn\s*\{[^}]*font-size:\s*var\(--fs-xs\);/);
});
