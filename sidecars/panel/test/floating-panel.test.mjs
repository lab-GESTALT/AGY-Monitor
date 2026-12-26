import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createFloatingPanelController,
  FLOATING_PANEL_STORAGE_KEY,
} from '../src/components/layout/floatingPanelController.js';
import {
  getLeftSidebarRightEdge,
  resolveActiveDockTarget,
} from '../src/components/layout/overlayHostAnchors.js';
import { mountWindowOverlay } from '../src/components/layout/WindowOverlayShell.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import {
  fetchTelemetry,
  isEquivalentTelemetry,
  resetAllSettings,
  telemetryStore,
} from '../src/store/telemetryStore.js';
import { uiStore } from '../src/store/uiStore.js';
import { WINDOW_BRIDGE_KEY } from '../shared/window-bridge-protocol.mjs';
import { DEFAULT_SETTINGS_SCHEMA, normalizeFullSettings } from '../backend/settings-schema.mjs';
import { createMockDom, MockDomNode } from './mock-dom.mjs';

const DEFAULT_LAYOUT = { x: 850, y: 170, width: 418, height: 618, collapsed: false, locked: false };

function makeStorage(initialValue = null) {
  let value = initialValue;
  const writes = [];
  return {
    writes,
    getItem(key) {
      assert.equal(key, FLOATING_PANEL_STORAGE_KEY);
      return value;
    },
    setItem(key, nextValue) {
      assert.equal(key, FLOATING_PANEL_STORAGE_KEY);
      writes.push(JSON.parse(nextValue));
      value = nextValue;
    },
    removeItem(key) {
      assert.equal(key, FLOATING_PANEL_STORAGE_KEY);
      value = null;
    },
  };
}

function trackPointerCapture(node) {
  let pointer = null;
  node.setPointerCapture = (id) => { pointer = id; };
  node.hasPointerCapture = (id) => pointer === id;
  node.releasePointerCapture = (id) => {
    assert.equal(pointer, id);
    pointer = null;
  };
  return node;
}

function pointer(target, type, clientX, clientY, props = {}) {
  target.dispatchEvent({ type, target, button: 0, pointerId: 1, clientX, clientY, ...props });
}

function drag(target, dx, dy) {
  pointer(target, 'pointerdown', 0, 0);
  pointer(target, 'pointermove', dx, dy);
  pointer(target, 'pointerup', dx, dy);
}

function makeController(t, { storage = makeStorage(), ...options } = {}) {
  const viewport = { width: 1280, height: 800 };
  const bar = trackPointerCapture(new MockDomNode());
  const pill = trackPointerCapture(new MockDomNode('button'));
  const handles = ['top', 'left', 'right', 'bottom', 'top-left', 'bottom-left', 'bottom-right'].map((edge) => [
    trackPointerCapture(new MockDomNode()), edge,
  ]);
  const [top, left, right, bottom, topLeft, bottomLeft, corner] = handles.map(([node]) => node);
  const layouts = [];
  const controller = createFloatingPanelController({
    bar,
    pill,
    handles,
    getViewport: () => viewport,
    getStorage: () => storage,
    onLayout: (layout, refreshContent) => layouts.push({ layout, refreshContent }),
    ...options,
  });
  t.after(() => controller.dispose());
  controller.reflow();
  return {
    bar, pill, top, left, right, bottom, topLeft, bottomLeft, corner, controller, viewport, storage, layouts,
    layout: () => layouts.at(-1).layout,
  };
}

test('floating default anchors bottom-right with compact width, clears the left sidebar and fits small viewports', (t) => {
  const normal = makeController(t);
  assert.deepEqual(normal.layout(), DEFAULT_LAYOUT);
  // Default position is already flush with the bottom-right viewport limit, so blocked outward gestures
  // must stay no-ops without writing storage or freezing dynamic bottom-right reanchoring.
  drag(normal.bar, 120, 120);
  drag(normal.right, 120, 0);
  drag(normal.bottom, 0, 120);
  drag(normal.corner, 120, 120);
  // Dragging away and returning to the exact starting point before release also does not persist.
  pointer(normal.bar, 'pointerdown', 850, 170);
  pointer(normal.bar, 'pointermove', 800, 120);
  pointer(normal.bar, 'pointermove', 850, 170);
  pointer(normal.bar, 'pointerup', 850, 170);
  assert.deepEqual(normal.layout(), DEFAULT_LAYOUT);
  assert.equal(normal.storage.writes.length, 0);
  normal.viewport.width = 1440;
  normal.viewport.height = 900;
  normal.controller.reflow();
  assert.deepEqual(normal.layout(), { ...DEFAULT_LAYOUT, x: 1010, y: 270 });
  normal.viewport.width = 1280;
  normal.viewport.height = 800;
  normal.controller.reflow();
  assert.deepEqual(normal.layout(), DEFAULT_LAYOUT);

  // External state arriving during a blocked drag is still applied after pointerup.
  const externalRect = { x: 200, y: 120, width: 460, height: 500 };
  pointer(normal.bar, 'pointerdown', 850, 170);
  pointer(normal.bar, 'pointermove', 920, 220);
  normal.controller.applyExternalState({ rect: externalRect, collapsed: false, locked: false });
  pointer(normal.bar, 'pointerup', 920, 220);
  assert.deepEqual(normal.layout(), { ...externalRect, collapsed: false, locked: false });

  const scaled = makeController(t, { getScale: () => 1.25, getSidebarRight: () => 490 });
  assert.deepEqual(scaled.layout(), { ...DEFAULT_LAYOUT, x: 771, y: 52, width: 497, height: 736 });
  scaled.viewport.height = 960;
  scaled.controller.reflow();
  assert.deepEqual(scaled.layout(), { ...DEFAULT_LAYOUT, x: 746, y: 176, width: 522, height: 772 });
  scaled.viewport.width = 920;
  scaled.controller.reflow();
  const narrow = scaled.layout();
  assert.ok(narrow.x >= 502);
  assert.equal(narrow.x + narrow.width, 908);
  assert.equal(narrow.y + narrow.height, 948);
  assert.ok(Math.abs(narrow.width / narrow.height - 418 / 618) < 0.005);
  scaled.viewport.width = 800;
  scaled.controller.reflow();
  assert.ok(scaled.layout().x >= 502);
  assert.equal(scaled.layout().x + scaled.layout().width, 788);
  scaled.viewport.width = 214;
  scaled.viewport.height = 176;
  scaled.controller.reflow();
  const small = scaled.layout();
  assert.ok(small.x >= 12 && small.x + small.width <= 202);
  assert.ok(small.y >= 12 && small.y + small.height <= 164);
});

test('floating drag and resize clamp the rect and persist only completed gestures', (t) => {
  const { bar, right, bottom, corner, storage, layout, layouts, controller, viewport } = makeController(t);
  pointer(bar, 'pointerdown', 850, 170);
  assert.equal(bar.hasPointerCapture(1), true);
  pointer(bar, 'pointermove', 852, 171);
  assert.deepEqual(layout(), DEFAULT_LAYOUT);
  pointer(bar, 'pointermove', 100, 100, { pointerId: 2 });
  assert.deepEqual(layout(), DEFAULT_LAYOUT);
  pointer(bar, 'pointermove', 100, 100);
  assert.deepEqual(layout(), { ...DEFAULT_LAYOUT, x: 100, y: 100 });
  assert.equal(layouts.at(-1).refreshContent, false);
  assert.equal(storage.writes.length, 0);
  pointer(bar, 'pointerup', 100, 100);
  assert.equal(bar.hasPointerCapture(1), false);
  assert.deepEqual(storage.writes, [
    { rect: { x: 100, y: 100, width: 418, height: 618 }, collapsed: false, locked: false },
  ]);

  drag(right, -900, 400);
  assert.deepEqual(layout(), { ...DEFAULT_LAYOUT, x: 100, y: 100, width: 400 });
  assert.equal(layouts.at(-1).refreshContent, true);
  drag(bottom, 400, -900);
  assert.deepEqual(layout(), { ...DEFAULT_LAYOUT, x: 100, y: 100, width: 400, height: 340 });
  drag(corner, 9000, 9000);
  assert.deepEqual(layout(), { ...DEFAULT_LAYOUT, x: 100, y: 100, width: 1168, height: 688 });
  drag(bar, -500, -500);
  assert.equal(layout().x, 12);
  assert.equal(layout().y, 12);
  drag(bar, 500, 500);
  assert.equal(layout().x, 100);
  assert.equal(layout().y, 100);
  const saved = layout();
  const savedRecord = {
    rect: { x: saved.x, y: saved.y, width: saved.width, height: saved.height },
    collapsed: false,
    locked: false,
  };

  pointer(bar, 'pointerdown', 0, 0);
  pointer(bar, 'pointermove', -30, -20);
  pointer(bar, 'pointercancel', -30, -20);
  assert.deepEqual(layout(), saved);
  assert.equal(bar.hasPointerCapture(1), false);
  assert.deepEqual(storage.writes.at(-1), savedRecord);

  viewport.width = 600;
  viewport.height = 430;
  controller.reflow();
  assert.deepEqual(layout(), { ...DEFAULT_LAYOUT, x: 12, y: 12, width: 576, height: 406 });
  viewport.width = 1280;
  viewport.height = 800;
  controller.reflow();
  assert.deepEqual(layout(), saved);

  // Bottom-only resize while viewport is temporarily narrowed preserves preferred x
  drag(right, -600, 0);
  drag(bar, 400, 0);
  const preNarrow = layout();
  assert.equal(preNarrow.x, 500);
  viewport.width = 480;
  controller.reflow();
  assert.equal(layout().x, 12);
  drag(bottom, 0, -100);
  viewport.width = 1280;
  controller.reflow();
  assert.equal(layout().x, 500);
  assert.equal(layout().height, preNarrow.height - 100);
});

test('floating lock blocks pointer changes, reset keeps default dynamic after reload, and the badge distinguishes drag from click', (t) => {
  const { bar, pill, corner, layout, layouts, storage, controller } = makeController(t);
  const innerButton = new MockDomNode('button');
  pointer(bar, 'pointerdown', 0, 0, { target: innerButton });
  assert.equal(bar.hasPointerCapture(1), false);

  drag(bar, -160, -40);
  controller.toggleLocked();
  const locked = { ...DEFAULT_LAYOUT, x: 690, y: 130, locked: true };
  assert.deepEqual(layout(), locked);
  drag(bar, -120, -30);
  drag(corner, -120, -30);
  assert.deepEqual(layout(), locked);
  controller.reset();
  assert.deepEqual(layout(), { ...DEFAULT_LAYOUT, locked: true });
  assert.deepEqual(storage.writes.at(-1), { rect: null, collapsed: false, locked: true });
  assert.equal(layouts.at(-1).refreshContent, true);

  // Reloading after reset at a wider viewport computes the fresh default instead of freezing 1280px geometry
  const wideReload = makeController(t, {
    storage,
    getViewport: () => ({ width: 1600, height: 900 }),
  });
  assert.deepEqual(wideReload.layout(), {
    x: 1170, y: 270, width: 418, height: 618, collapsed: false, locked: true,
  });

  controller.setCollapsed(true);
  drag(pill, 300, 300);
  assert.equal(layout().x, 850);
  pill.dispatchEvent({ type: 'click', detail: 1 });
  assert.equal(layout().collapsed, false);
  controller.toggleLocked();
  controller.setCollapsed(true);
  drag(pill, 400, 900);
  assert.deepEqual(layout(), { x: 1052, y: 752, width: 216, height: 36, collapsed: true, locked: false });
  assert.deepEqual(storage.writes.at(-1), {
    rect: { x: 1052, y: 752, width: 418, height: 618 },
    collapsed: true,
    locked: false,
  });
  pill.dispatchEvent({ type: 'click', detail: 1 });
  assert.equal(layout().collapsed, true);
  pointer(pill, 'pointerdown', 20, 20);
  pointer(pill, 'pointerup', 22, 21);
  pill.dispatchEvent({ type: 'click', detail: 1 });
  assert.deepEqual(layout(), DEFAULT_LAYOUT);
});

test('floating merges cross-window storage updates, tolerates corrupt or unavailable storage, and discards mid-drag on dispose', (t) => {
  const storage = makeStorage();
  const winA = makeController(t, { storage });
  const winB = makeController(t, { storage });
  drag(winA.bar, -380, -20);
  assert.equal(winA.layout().x, 470);
  // Window B toggles lock without clobbering Window A's saved rect
  winB.controller.toggleLocked();
  assert.deepEqual(storage.writes.at(-1), {
    rect: { x: 470, y: 150, width: 418, height: 618 },
    collapsed: false,
    locked: true,
  });

  const original = makeController(t, { storage: makeStorage() });
  drag(original.bar, -120, -20);
  original.controller.setCollapsed(true);
  original.controller.toggleLocked();
  const reopened = makeController(t, { storage: original.storage });
  assert.deepEqual(reopened.layout(), original.layout());
  reopened.pill.dispatchEvent({ type: 'click', detail: 0 });
  assert.deepEqual(reopened.layout(), { ...DEFAULT_LAYOUT, x: 730, y: 150, locked: true });

  for (const invalid of ['not JSON', '{"rect":{"x":10,"y":10,"width":-1,"height":20}}']) {
    assert.deepEqual(makeController(t, { storage: makeStorage(invalid) }).layout(), DEFAULT_LAYOUT);
  }
  const denied = makeController(t, { getStorage: () => { throw new Error('Access denied'); } });
  assert.deepEqual(denied.layout(), DEFAULT_LAYOUT);
  const disposalStorage = makeStorage();
  const midDrag = makeController(t, { storage: disposalStorage });
  pointer(midDrag.bar, 'pointerdown', 0, 0);
  pointer(midDrag.bar, 'pointermove', -100, -35);
  assert.equal(midDrag.layout().x, 750);
  midDrag.controller.dispose();
  assert.equal(midDrag.bar.hasPointerCapture(1), false);
  assert.equal(disposalStorage.writes.length, 0);
  assert.deepEqual(midDrag.layout(), DEFAULT_LAYOUT);
  drag(midDrag.bar, -300, -200);
  assert.deepEqual(midDrag.layout(), DEFAULT_LAYOUT);
});

test('floating dock resolution bypasses titlebar and composer queries and excludes IDE chat frames', (t) => {
  const previous = { window: globalThis.window, document: globalThis.document };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.window = { [WINDOW_BRIDGE_KEY]: { mountMode: 'floating' } };
  globalThis.document = { querySelector: () => assert.fail('unexpected dock query') };
  assert.deepEqual(resolveActiveDockTarget(), {
    kind: 'floating', workbench: null, titlebar: null, targetContainer: null, actionToolbar: null,
  });
  window[WINDOW_BRIDGE_KEY].isIdeChatFrame = true;
  assert.equal(resolveActiveDockTarget(), null);
});

test('floating shell stays visible until minimized and cleans up on live mount mode switches', (t) => {
  const previous = { window: globalThis.window, document: globalThis.document };
  const previousTelemetry = telemetryStore.getState();
  const previousUi = uiStore.getState();
  const previousLanguage = i18nStore.getState().language;
  setI18nLanguage('en-US');
  const { document, docListeners } = createMockDom();
  document.documentElement.lang = 'fr';
  const windowEvents = new EventTarget();
  const storage = makeStorage();
  let telemetry = {
    settings: { language: 'en-US', windowMountMode: 'floating', enableWindowOverlay: true },
    activeConversation: { stepCount: 1, isRunning: true, latestTokPerSec: 42 },
  };
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, status: 200, json: async () => telemetry,
  }));
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: storage,
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    [WINDOW_BRIDGE_KEY]: { mountMode: 'floating', port: 43111, token: 'test', initialTelemetry: telemetry },
  };
  let overlay;
  t.after(() => {
    overlay?.dispose();
    Object.assign(globalThis, previous);
    telemetryStore.setState(previousTelemetry, { sync: true });
    uiStore.setState(previousUi, { sync: true });
    setI18nLanguage(previousLanguage);
  });

  overlay = mountWindowOverlay();
  const capsule = document.getElementById('ag-usage-monitor-capsule');
  const portal = document.getElementById('ag-usage-monitor-portal');
  assert.equal(capsule.lang, 'en-US');
  assert.equal(portal.lang, 'en-US');
  assert.equal(document.documentElement.lang, 'fr');
  const popover = portal.shadowRoot.querySelector('.wm-popover-panel');
  const app = popover.querySelector('.app-shell');
  const pill = portal.shadowRoot.querySelector('.wm-floating-pill');
  const bar = trackPointerCapture(popover.querySelector('.wm-floating-bar'));
  const [lock, reset, collapse] = bar.querySelectorAll('button');
  assert.ok(app);
  assert.ok(bar.querySelector('.wm-floating-logo'));
  assert.ok(pill.querySelector('.wm-floating-pill-logo'));
  assert.equal(app.querySelector('.settings-version-logo'), null);
  uiStore.setState({ activeView: 'settings' }, { sync: true });
  assert.ok(app.querySelector('.settings-version-logo'));
  uiStore.setState({ activeView: 'overview' }, { sync: true });
  assert.equal(overlay.getDockKind(), 'floating');
  assert.equal(capsule.style.display, 'none');
  assert.equal(overlay.isOpen(), true);
  assert.equal(uiStore.getState().monitorVisible, true);
  assert.equal(popover.style.width, '418px');
  assert.equal(popover.style.height, '618px');
  assert.equal(pill.hasAttribute('hidden'), true);

  document.dispatchEvent({ type: 'mousedown', target: document.body });
  document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(overlay.isOpen(), true);
  assert.equal(uiStore.getState().monitorVisible, true);

  document.hidden = true;
  document.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(uiStore.getState().monitorVisible, false);
  document.hidden = false;
  document.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(uiStore.getState().monitorVisible, true);

  lock.dispatchEvent({ type: 'click' });
  assert.equal(lock.getAttribute('aria-pressed'), 'true');
  assert.equal(lock.getAttribute('aria-label'), 'Unlock position and size');
  reset.dispatchEvent({ type: 'click' });
  collapse.dispatchEvent({ type: 'click' });
  assert.equal(popover.hasAttribute('hidden'), true);
  assert.equal(pill.hasAttribute('hidden'), false);
  assert.equal(uiStore.getState().monitorVisible, false);
  assert.equal(pill.getAttribute('aria-label'), 'Expand floating monitor');
  const tps = pill.querySelector('[data-metric="tps"] .wm-slot-text');
  assert.equal(tps.hasAttribute('data-od-active'), false);
  assert.equal(tps.querySelectorAll('.wm-od-digit').length, 0);
  assert.match(tps.textContent, /42/);
  telemetry = { ...telemetry, activeConversation: { ...telemetry.activeConversation, latestTokPerSec: 91 } };
  telemetryStore.setState({ telemetry }, { sync: true });
  assert.match(tps.textContent, /91/);
  pill.dispatchEvent({ type: 'click', detail: 1 });
  assert.equal(popover.querySelector('.app-shell'), app);
  assert.equal(uiStore.getState().monitorVisible, true);

  window.innerWidth = 480;
  window.innerHeight = 420;
  windowEvents.dispatchEvent(new Event('resize'));
  assert.ok(parseInt(popover.style.left, 10) + parseInt(popover.style.width, 10) <= 468);
  assert.ok(parseInt(popover.style.top, 10) + parseInt(popover.style.height, 10) <= 408);

  lock.dispatchEvent({ type: 'click' });
  pointer(bar, 'pointerdown', 0, 0);
  assert.equal(bar.hasPointerCapture(1), true);
  assert.equal(overlay.applyMountMode('dual'), true);
  assert.equal(bar.hasPointerCapture(1), false);
  assert.equal(popover.classList.contains('is-floating'), false);
  assert.equal(popover.classList.contains('is-locked'), false);
  assert.equal(popover.style.width, '');
  assert.equal(popover.style.height, '');
  assert.equal(portal.shadowRoot.querySelector('.wm-floating-pill'), null);
  assert.equal(capsule.style.display, '');
  assert.equal(uiStore.getState().monitorVisible, false);
  overlay.open();
  assert.equal(overlay.isOpen(), true);
  document.dispatchEvent({ type: 'mousedown', target: document.body });
  assert.equal(overlay.isOpen(), false);

  overlay.openMulti();
  assert.equal(overlay.isMultiOpen(), true);
  assert.equal(overlay.applyMountMode('float'), true);
  assert.equal(overlay.isMultiOpen(), false);
  assert.equal(overlay.getMountMode(), 'floating');
  assert.equal(uiStore.getState().monitorVisible, true);
  assert.equal(overlay.applyMountMode('sidebar'), true);
  assert.equal(capsule.style.display, 'none');
  assert.equal(popover.classList.contains('is-floating'), false);
  assert.equal(uiStore.getState().monitorVisible, false);
  assert.equal(overlay.applyMountMode('floating'), true);
  assert.equal(overlay.isOpen(), true);
  assert.equal(popover.querySelector('.app-shell'), app);

  // Live switch from an open dual panel into floating keeps the panel expanded even if collapsed was saved
  popover.querySelectorAll('.wm-floating-bar button')[2].dispatchEvent({ type: 'click' });
  assert.equal(popover.hasAttribute('hidden'), true);
  assert.equal(overlay.applyMountMode('dual'), true);
  overlay.open();
  assert.equal(overlay.isOpen(), true);
  assert.equal(overlay.applyMountMode('floating'), true);
  assert.equal(overlay.isOpen(), true);
  assert.equal(popover.hasAttribute('hidden'), false);

  // Unrelated waiting session does not mark the displayed generating session as waiting
  const summaryEl = popover.querySelector('.wm-floating-bar .wm-floating-summary');
  telemetry = {
    ...telemetry,
    activeConversation: {
      cascadeId: 'conv-generating',
      stepCount: 1,
      isRunning: true,
      latestTokPerSec: 42,
      mainActivity: { phase: 'generating' },
    },
    runningConversations: [
      { cascadeId: 'conv-generating', isRunning: true, mainActivity: { phase: 'generating' } },
      { cascadeId: 'conv-other-waiting', isRunning: true, mainActivity: { phase: 'waiting' } },
    ],
  };
  telemetryStore.setState({ telemetry }, { sync: true });
  assert.equal(summaryEl.classList.contains('is-running'), true);
  assert.equal(summaryEl.classList.contains('is-waiting'), false);

  // Default floating panel geometry refreshes when host sidebar disappears and ensureAlive() runs
  window.innerWidth = 920;
  window.innerHeight = 800;
  const nav = document.createElement('div');
  nav.setAttribute('role', 'navigation');
  nav.getBoundingClientRect = () => ({ left: 0, right: 520, top: 0, bottom: 800, width: 520, height: 800 });
  document.body.appendChild(nav);
  popover.querySelectorAll('.wm-floating-bar button')[1].dispatchEvent({ type: 'click' });
  const narrowedWidth = parseInt(popover.style.width, 10);
  assert.ok(narrowedWidth < 400);
  nav.remove();
  overlay.ensureAlive();
  assert.equal(parseInt(popover.style.width, 10), 418);

  // Clamped floating panel resizes anchor on the rendered edge without shifting the opposite wall
  nav.remove();
  overlay.dispose();
  assert.equal(uiStore.getState().monitorVisible, false);
  assert.equal(document.getElementById('ag-usage-monitor-portal'), null);
  assert.equal(docListeners.get('mousedown').length, 0);
});

test('clamped floating resize anchors on rendered edge, narrow sidebars do not crush height, and docked overlays stay within zoomed bounds', async (t) => {
  // 1. Right/bottom resize on a viewport-clamped floating rect moves the dragged edge instead of shifting left/top inward
  const clampedStorage = makeStorage(
    JSON.stringify({ rect: { x: 800, y: 300, width: 560, height: 460 }, collapsed: false, locked: false })
  );
  const ctrlCtx = makeController(t, { storage: clampedStorage });
  ctrlCtx.viewport.width = 800;
  ctrlCtx.viewport.height = 500;
  ctrlCtx.controller.reflow();
  assert.equal(ctrlCtx.layout().x, 228);
  assert.equal(ctrlCtx.layout().y, 28);

  drag(ctrlCtx.right, -100, 0);
  assert.equal(ctrlCtx.layout().x, 228);
  assert.equal(ctrlCtx.layout().width, 460);

  drag(ctrlCtx.bottom, 0, -80);
  assert.equal(ctrlCtx.layout().y, 28);
  assert.equal(ctrlCtx.layout().height, 380);

  // 2. Cramped sidebar clearance preserves full vertical height on the uncramped axis and allows overlap below 380px
  const tightCtrl = makeController(t, { getScale: () => 1.25, getSidebarRight: () => 470 });
  tightCtrl.viewport.width = 720;
  tightCtrl.viewport.height = 800;
  tightCtrl.controller.reflow();
  assert.equal(tightCtrl.layout().height, 736);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevTelemetry = telemetryStore.getState();
  const prevUi = uiStore.getState();
  const prevLanguage = i18nStore.getState().language;
  setI18nLanguage('en-US');
  const { document } = createMockDom();
  const storage = makeStorage();
  const telemetry = {
    settings: { language: 'en-US', windowMountMode: 'composer', enableWindowOverlay: true, fontScale: 'xl' },
    activeConversation: { stepCount: 1, isRunning: true, latestTokPerSec: 128 },
    runningConversations: [{ cascadeId: 'run-1', title: 'Run 1', isRunning: true }],
  };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, json: async () => telemetry }));
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 760,
    innerHeight: 240,
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    [WINDOW_BRIDGE_KEY]: { mountMode: 'composer', port: 43111, token: 't', initialTelemetry: telemetry },
  };
  let overlay;
  t.after(() => {
    overlay?.dispose();
    Object.assign(globalThis, { document: prevDoc, window: prevWin });
    telemetryStore.setState(prevTelemetry, { sync: true });
    uiStore.setState(prevUi, { sync: true });
    setI18nLanguage(prevLanguage);
  });

  // Left sidebar leaving < 380px is ignored so floating/composer overlays are not crushed
  const wideNav = document.createElement('div');
  wideNav.setAttribute('role', 'navigation');
  wideNav.getBoundingClientRect = () => ({ left: 0, right: 470, top: 0, bottom: 240, width: 470, height: 240 });
  document.body.appendChild(wideNav);
  assert.equal(getLeftSidebarRightEdge(760), 0);
  assert.equal(getLeftSidebarRightEdge(1000), 470);
  wideNav.remove();

  overlay = mountWindowOverlay();
  const capsuleHost = document.getElementById('ag-usage-monitor-capsule');
  const portal = document.getElementById('ag-usage-monitor-portal');
  const capsuleBtn = capsuleHost.shadowRoot.querySelector('.wm-capsule-btn');
  const multiBtn = capsuleHost.shadowRoot.querySelector('.wm-multi-btn');
  const popover = portal.shadowRoot.querySelector('.wm-popover-panel');
  const multiPanel = portal.shadowRoot.querySelector('.wm-multi-panel');
  const hoverTip = portal.shadowRoot.querySelector('.wm-hover-tip');

  capsuleBtn.getBoundingClientRect = () => ({ left: 620, top: 4, right: 748, bottom: 32, width: 128, height: 28 });
  multiBtn.getBoundingClientRect = () => ({ left: 580, top: 4, right: 616, bottom: 32, width: 36, height: 28 });
  multiPanel.offsetWidth = 522;
  multiPanel.offsetHeight = 320;
  hoverTip.offsetWidth = 522;
  hoverTip.offsetHeight = 360;

  capsuleBtn.dispatchEvent({ type: 'mouseenter' });
  const tipMaxW = Number.parseInt(hoverTip.style.maxWidth, 10);
  const tipMaxH = Number.parseInt(hoverTip.style.maxHeight, 10);
  assert.ok(tipMaxW <= 736 && tipMaxH <= 190, 'hoverTip respects zoomed viewport bounds');

  overlay.open();
  assert.ok(Number.parseInt(popover.style.maxHeight, 10) <= 190, 'Short zoomed popover maxHeight fits vh - top - 12');
  assert.ok(Number.parseInt(popover.style.width, 10) <= 736);

  // Switching between sm and md (both panelScale === 1) must still trigger active view/scrollbar refresh
  const scrollContent = popover.querySelector('.custom-scroll-content');
  assert.ok(scrollContent, 'Overview scroll content mounted');
  let scrollContentReads = 0;
  Object.defineProperty(scrollContent, 'clientHeight', {
    configurable: true,
    get() {
      scrollContentReads += 1;
      return 160;
    },
  });
  Object.defineProperty(scrollContent, 'scrollHeight', {
    configurable: true,
    get() {
      return 640;
    },
  });
  telemetryStore.setState(
    {
      telemetry: {
        ...telemetry,
        settings: { ...telemetry.settings, fontScale: 'sm' },
      },
    },
    { sync: true }
  );
  await Promise.resolve();
  const afterSmReads = scrollContentReads;
  telemetryStore.setState(
    {
      telemetry: {
        ...telemetry,
        settings: { ...telemetry.settings, fontScale: 'md' },
      },
    },
    { sync: true }
  );
  await Promise.resolve();
  assert.ok(
    scrollContentReads > afterSmReads,
    'sm -> md fontScale transition refreshes active CustomScrollbar even when panelScale stays 1'
  );
  assert.equal(popover.getAttribute('data-font-scale'), 'md');
  overlay.close();

  multiPanel.hidden = false;
  overlay.openMulti();
  const multiMaxW = Number.parseInt(multiPanel.style.maxWidth, 10);
  const multiMaxH = Number.parseInt(multiPanel.style.maxHeight, 10);
  assert.ok(multiMaxW <= 736 && multiMaxH <= 190, 'multiPanel respects zoomed viewport bounds');
  overlay.closeMulti();
});

test('floating panel persists geometry and lock state via backend settings across host restarts even without localStorage', async (t) => {
  // 1. Schema normalization validates rect & rejects malformed inputs
  assert.equal(DEFAULT_SETTINGS_SCHEMA.floatingPanelState, null);
  assert.deepEqual(
    normalizeFullSettings({
      floatingPanelState: {
        rect: { x: 120.4, y: 88.6, width: 430.2, height: 590.8 },
        collapsed: false,
        locked: true,
      },
    }).floatingPanelState,
    { rect: { x: 120, y: 89, width: 430, height: 591 }, collapsed: false, locked: true }
  );
  assert.equal(
    normalizeFullSettings({
      floatingPanelState: { rect: { x: 10, y: 10, width: 0, height: 500 }, collapsed: false, locked: false },
    }).floatingPanelState,
    null
  );

  // 2. End-to-end mount -> drag/resize/lock -> restart with blocked/empty localStorage -> exact restore
  const previous = { window: globalThis.window, document: globalThis.document };
  const previousTelemetry = telemetryStore.getState();
  const previousUi = uiStore.getState();
  const previousLanguage = i18nStore.getState().language;
  setI18nLanguage('en-US');

  let persistedSettings = normalizeFullSettings({
    language: 'en-US',
    windowMountMode: 'floating',
    enableWindowOverlay: true,
  });
  const savedPayloads = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const method = String(init?.method || 'GET').toUpperCase();
    if (String(url).includes('/api/settings') && method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      savedPayloads.push(body);
      persistedSettings = normalizeFullSettings({ ...persistedSettings, ...body });
      return { ok: true, status: 200, json: async () => persistedSettings };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        settings: persistedSettings,
        activeConversation: { stepCount: 1, isRunning: false },
      }),
    };
  });

  const brokenStorage = {
    getItem() {
      throw new Error('SecurityError: storage unavailable');
    },
    setItem() {
      throw new Error('SecurityError: storage unavailable');
    },
    removeItem() {
      throw new Error('SecurityError: storage unavailable');
    },
  };

  let overlay = null;
  t.after(() => {
    overlay?.dispose();
    Object.assign(globalThis, previous);
    telemetryStore.setState(previousTelemetry, { sync: true });
    uiStore.setState(previousUi, { sync: true });
    setI18nLanguage(previousLanguage);
  });

  const mountWithFreshHost = (initialTelemetry) => {
    const { document } = createMockDom();
    const windowEvents = new EventTarget();
    globalThis.document = document;
    globalThis.window = {
      innerWidth: 1440,
      innerHeight: 900,
      localStorage: brokenStorage,
      addEventListener: windowEvents.addEventListener.bind(windowEvents),
      removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
      [WINDOW_BRIDGE_KEY]: {
        mountMode: 'floating',
        port: 43112,
        token: 'test-token',
        initialTelemetry,
      },
    };
    telemetryStore.setState({ telemetry: initialTelemetry }, { sync: true });
    return { document, overlay: mountWindowOverlay() };
  };

  // Session 1: drag & resize & lock with broken localStorage
  const session1 = mountWithFreshHost({
    settings: persistedSettings,
    activeConversation: { stepCount: 1, isRunning: false },
  });
  overlay = session1.overlay;
  const portal1 = session1.document.getElementById('ag-usage-monitor-portal');
  const popover1 = portal1.shadowRoot.querySelector('.wm-popover-panel');
  const bar1 = trackPointerCapture(popover1.querySelector('.wm-floating-bar'));
  const right1 = trackPointerCapture(popover1.querySelector('.wm-floating-resize[data-edge="right"]'));
  const bottom1 = trackPointerCapture(popover1.querySelector('.wm-floating-resize[data-edge="bottom"]'));
  const [lock1] = bar1.querySelectorAll('button');

  drag(bar1, -300, -100);
  drag(right1, 40, 0);
  drag(bottom1, 0, -50);
  lock1.dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 20));

  const expectedLeft = popover1.style.left;
  const expectedTop = popover1.style.top;
  const expectedWidth = popover1.style.width;
  const expectedHeight = popover1.style.height;
  assert.ok(savedPayloads.length >= 1, 'drag, resize, and lock persist via /api/settings');
  assert.deepEqual(persistedSettings.floatingPanelState, {
    rect: {
      x: parseInt(expectedLeft, 10),
      y: parseInt(expectedTop, 10),
      width: parseInt(expectedWidth, 10),
      height: parseInt(expectedHeight, 10),
    },
    collapsed: false,
    locked: true,
  });

  // Dispose Session 1 (simulate Antigravity restart)
  overlay.dispose();
  overlay = null;

  // Session 2: fresh host window + blocked localStorage restores exact persisted geometry & lock state
  const session2 = mountWithFreshHost({
    settings: persistedSettings,
    activeConversation: { stepCount: 1, isRunning: false },
  });
  overlay = session2.overlay;
  const portal2 = session2.document.getElementById('ag-usage-monitor-portal');
  const popover2 = portal2.shadowRoot.querySelector('.wm-popover-panel');
  assert.equal(popover2.style.left, expectedLeft);
  assert.equal(popover2.style.top, expectedTop);
  assert.equal(popover2.style.width, expectedWidth);
  assert.equal(popover2.style.height, expectedHeight);
  assert.equal(popover2.classList.contains('is-locked'), true);

  // External settings reset (floatingPanelState: null) restores default bottom-right compact geometry
  telemetryStore.setState(
    {
      telemetry: {
        settings: { ...persistedSettings, floatingPanelState: null },
        activeConversation: { stepCount: 1, isRunning: false },
      },
    },
    { sync: true }
  );
  assert.equal(popover2.style.width, '418px');
  assert.equal(popover2.style.height, '618px');
  assert.equal(popover2.style.left, '1010px');
  assert.equal(popover2.style.top, '270px');
  assert.equal(popover2.classList.contains('is-locked'), false);

  // Dispose Session 2 and verify cold-boot late hydration (mounted before settings arrive)
  overlay.dispose();
  overlay = null;
  const session3 = mountWithFreshHost(null);
  overlay = session3.overlay;
  const portal3 = session3.document.getElementById('ag-usage-monitor-portal');
  const popover3 = portal3.shadowRoot.querySelector('.wm-popover-panel');
  assert.equal(popover3.style.width, '418px');
  telemetryStore.setState(
    {
      telemetry: {
        settings: persistedSettings,
        activeConversation: { stepCount: 1, isRunning: false },
      },
    },
    { sync: true }
  );
  assert.equal(popover3.style.left, expectedLeft);
  assert.equal(popover3.style.top, expectedTop);
  assert.equal(popover3.style.width, expectedWidth);
  assert.equal(popover3.style.height, expectedHeight);
  assert.equal(popover3.classList.contains('is-locked'), true);
});

test('floating panel supports inward left/top/top-left resize from default bottom-right anchor', (t) => {
  const ctx = makeController(t);
  assert.deepEqual(ctx.layout(), DEFAULT_LAYOUT);

  // Drag left handle outward to the left: right edge stays pinned at 850 + 418 = 1268
  drag(ctx.left, -120, 0);
  assert.deepEqual(ctx.layout(), { ...DEFAULT_LAYOUT, x: 730, width: 538 });

  // Drag top handle upward: bottom edge stays pinned at 170 + 618 = 788
  drag(ctx.top, 0, -80);
  assert.deepEqual(ctx.layout(), { ...DEFAULT_LAYOUT, x: 730, y: 90, width: 538, height: 698 });

  // Drag top-left corner inward on both axes
  drag(ctx.topLeft, -60, -40);
  assert.deepEqual(ctx.layout(), { ...DEFAULT_LAYOUT, x: 670, y: 50, width: 598, height: 738 });

  // Shrinking past min width clamps at 400 while keeping right edge pinned at 1268
  drag(ctx.left, 400, 0);
  assert.deepEqual(ctx.layout(), { ...DEFAULT_LAYOUT, x: 868, y: 50, width: 400, height: 738 });
});

test('floating panel preserves unchanged preferred axis during shrunken-viewport corner resize, sub-min sidebar default, and blocked pill drags', (t) => {
  // 1. Shrunken-viewport corner vertical-only resize preserves saved horizontal rect
  const wideSaved = {
    rect: { x: 420, y: 100, width: 800, height: 500 },
    collapsed: false,
    locked: false,
  };
  const cornerCtx = makeController(t, {
    storage: makeStorage(JSON.stringify(wideSaved)),
  });
  cornerCtx.viewport.width = 620;
  cornerCtx.controller.reflow();
  assert.deepEqual(cornerCtx.layout(), {
    x: 12, y: 100, width: 596, height: 500, collapsed: false, locked: false,
  });
  drag(cornerCtx.corner, 0, -30);
  cornerCtx.viewport.width = 1280;
  cornerCtx.controller.reflow();
  assert.deepEqual(cornerCtx.layout(), {
    x: 420, y: 100, width: 800, height: 470, collapsed: false, locked: false,
  });
  assert.deepEqual(cornerCtx.storage.writes.at(-1), {
    rect: { x: 420, y: 100, width: 800, height: 470 },
    collapsed: false,
    locked: false,
  });

  // 2. Narrow sidebar-constrained default (< 400px) dragging left handle away and back stays unpersisted
  const narrowCtx = makeController(t, {
    getViewport: () => ({ width: 860, height: 800 }),
    getSidebarRight: () => 500,
  });
  const narrowDefault = narrowCtx.layout();
  assert.equal(narrowDefault.width, 336);
  pointer(narrowCtx.left, 'pointerdown', narrowDefault.x, 200);
  pointer(narrowCtx.left, 'pointermove', narrowDefault.x - 40, 200);
  assert.equal(narrowCtx.layout().width, 376);
  pointer(narrowCtx.left, 'pointermove', narrowDefault.x, 200);
  pointer(narrowCtx.left, 'pointerup', narrowDefault.x, 200);
  assert.deepEqual(narrowCtx.layout(), narrowDefault);
  assert.equal(narrowCtx.storage.writes.length, 0);

  // 3. Collapsed pill: return-to-origin drag keeps dynamic default and suppresses click; blocked outward drag writes nothing
  const pillCtx = makeController(t);
  pillCtx.controller.setCollapsed(true);
  const writesBefore = pillCtx.storage.writes.length;
  pointer(pillCtx.pill, 'pointerdown', 850, 170);
  pointer(pillCtx.pill, 'pointermove', 780, 140);
  pointer(pillCtx.pill, 'pointermove', 850, 170);
  pointer(pillCtx.pill, 'pointerup', 850, 170);
  assert.equal(pillCtx.storage.writes.length, writesBefore);
  pillCtx.pill.dispatchEvent({ type: 'click', detail: 1 });
  assert.equal(pillCtx.layout().collapsed, true);
  pillCtx.viewport.width = 1440;
  pillCtx.viewport.height = 900;
  pillCtx.controller.reflow();
  assert.equal(pillCtx.layout().x, 1010);
  assert.equal(pillCtx.layout().y, 270);

  // Move pill to bottom-right limit, then a blocked outward drag produces no extra write
  drag(pillCtx.pill, 900, 900);
  const writesAtCorner = pillCtx.storage.writes.length;
  drag(pillCtx.pill, 200, 200);
  assert.equal(pillCtx.storage.writes.length, writesAtCorner);
});

test('failed floating settings write preserves local fallback, retries on recovery, and isEquivalentTelemetry detects cross-window floatingPanelState updates', async (t) => {
  const baseTel = {
    settings: normalizeFullSettings({
      language: 'en-US',
      windowMountMode: 'floating',
      enableWindowOverlay: true,
      floatingPanelState: {
        rect: { x: 200, y: 120, width: 420, height: 620 },
        collapsed: false,
        locked: false,
      },
    }),
    activeConversation: { stepCount: 1, isRunning: false },
  };
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      ...baseTel,
      settings: {
        ...baseTel.settings,
        floatingPanelState: {
          rect: { x: 200, y: 120, width: 420, height: 620 },
          collapsed: false,
          locked: false,
        },
      },
    }),
    true
  );
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      ...baseTel,
      settings: {
        ...baseTel.settings,
        floatingPanelState: {
          rect: { x: 320, y: 120, width: 480, height: 620 },
          collapsed: false,
          locked: false,
        },
      },
    }),
    false,
    'idle windows must detect cross-window floatingPanelState rect changes'
  );
  assert.equal(
    isEquivalentTelemetry(baseTel, {
      ...baseTel,
      settings: { ...baseTel.settings, floatingPanelState: null },
    }),
    false,
    'idle windows must detect floatingPanelState reset to null'
  );

  const previous = { window: globalThis.window, document: globalThis.document };
  const previousTelemetry = telemetryStore.getState();
  const previousUi = uiStore.getState();
  const previousLanguage = i18nStore.getState().language;
  setI18nLanguage('en-US');

  let persistedSettings = { ...baseTel.settings };
  let failSettingsPost = true;
  let postAttempts = 0;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const method = String(init?.method || 'GET').toUpperCase();
    if (String(url).includes('/api/settings') && method === 'POST') {
      postAttempts += 1;
      if (failSettingsPost) {
        return { ok: false, status: 503, json: async () => ({ error: 'offline' }) };
      }
      const body = JSON.parse(String(init.body || '{}'));
      persistedSettings = normalizeFullSettings({ ...persistedSettings, ...body });
      return { ok: true, status: 200, json: async () => persistedSettings };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        settings: persistedSettings,
        activeConversation: { stepCount: 1, isRunning: false },
      }),
    };
  });

  const storage = makeStorage();
  const { document } = createMockDom();
  const windowEvents = new EventTarget();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: storage,
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    [WINDOW_BRIDGE_KEY]: {
      mountMode: 'floating',
      port: 43113,
      token: 'test-token',
      initialTelemetry: baseTel,
    },
  };
  telemetryStore.setState({ telemetry: baseTel }, { sync: true });

  let overlay = null;
  t.after(() => {
    overlay?.dispose();
    Object.assign(globalThis, previous);
    telemetryStore.setState(previousTelemetry, { sync: true });
    uiStore.setState(previousUi, { sync: true });
    setI18nLanguage(previousLanguage);
  });

  overlay = mountWindowOverlay();
  const portal = document.getElementById('ag-usage-monitor-portal');
  const popover = portal.shadowRoot.querySelector('.wm-popover-panel');
  const bar = trackPointerCapture(popover.querySelector('.wm-floating-bar'));
  assert.equal(popover.style.left, '200px');

  // Drag while backend POST /api/settings fails -> local UI and localStorage must NOT roll back to x:200
  drag(bar, 150, 40);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(postAttempts, 1);
  assert.equal(popover.style.left, '350px', 'UI keeps dragged position after failed settings write');
  assert.equal(popover.style.top, '160px');
  assert.deepEqual(JSON.parse(storage.getItem(FLOATING_PANEL_STORAGE_KEY)).rect, {
    x: 350,
    y: 160,
    width: 420,
    height: 620,
  });

  // Backend recovers and a fresh telemetry snapshot arrives -> pending local floating state retries & commits
  failSettingsPost = false;
  telemetryStore.setState(
    {
      telemetry: {
        settings: persistedSettings,
        activeConversation: { stepCount: 2, isRunning: false },
      },
    },
    { sync: true }
  );
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(postAttempts, 2);
  assert.deepEqual(persistedSettings.floatingPanelState.rect, {
    x: 350,
    y: 160,
    width: 420,
    height: 620,
  });

  // Subsequent external update from another window back to x:200 applies cleanly once synced
  const externalState = {
    rect: { x: 200, y: 120, width: 420, height: 620 },
    collapsed: false,
    locked: false,
  };
  telemetryStore.setState(
    {
      telemetry: {
        settings: { ...persistedSettings, floatingPanelState: externalState },
        activeConversation: { stepCount: 3, isRunning: false },
      },
    },
    { sync: true }
  );
  assert.equal(popover.style.left, '200px');
  assert.equal(popover.style.top, '120px');
});

test('floating panel retries failed saves on idle equivalent polls, drains queued saves across mode switches, clears localStorage on Reset All Settings, and buffers external updates during cancelled gestures', async (t) => {
  // 1. Cross-window external update arriving during a click (no move) or cancelled drag is buffered & applied on release
  const gestureCtrl = makeController(t);
  pointer(gestureCtrl.bar, 'pointerdown', 10, 10);
  gestureCtrl.controller.applyExternalState({
    rect: { x: 180, y: 90, width: 460, height: 540 },
    collapsed: false,
    locked: false,
  });
  assert.deepEqual(gestureCtrl.layout(), DEFAULT_LAYOUT, 'active gesture defers external update until release');
  pointer(gestureCtrl.bar, 'pointerup', 10, 10);
  assert.deepEqual(gestureCtrl.layout(), {
    x: 180,
    y: 90,
    width: 460,
    height: 540,
    collapsed: false,
    locked: false,
  });

  pointer(gestureCtrl.bar, 'pointerdown', 10, 10);
  pointer(gestureCtrl.bar, 'pointermove', 60, 40);
  gestureCtrl.controller.applyExternalState({
    rect: { x: 240, y: 110, width: 500, height: 560 },
    collapsed: false,
    locked: true,
  });
  pointer(gestureCtrl.bar, 'pointercancel', 60, 40);
  assert.deepEqual(gestureCtrl.layout(), {
    x: 240,
    y: 110,
    width: 500,
    height: 560,
    collapsed: false,
    locked: true,
  });

  // 2. Idle equivalent poll recovery, mode-switch write queue persistence, and Reset All Settings localStorage cleanup
  const previous = { window: globalThis.window, document: globalThis.document };
  const previousTelemetry = telemetryStore.getState();
  const previousUi = uiStore.getState();
  const previousLanguage = i18nStore.getState().language;
  setI18nLanguage('en-US');

  let persistedSettings = normalizeFullSettings({
    language: 'en-US',
    windowMountMode: 'floating',
    enableWindowOverlay: true,
    floatingPanelState: {
      rect: { x: 200, y: 120, width: 420, height: 620 },
      collapsed: false,
      locked: false,
    },
  });
  let failSettingsPost = true;
  let holdFirstPost = false;
  let releaseHeldPost = null;
  let postCount = 0;

  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const method = String(init?.method || 'GET').toUpperCase();
    if (String(url).includes('/api/settings/reset') && method === 'POST') {
      persistedSettings = normalizeFullSettings({ language: 'en-US' });
      return { ok: true, status: 200, json: async () => persistedSettings };
    }
    if (String(url).includes('/api/settings') && method === 'POST') {
      postCount += 1;
      if (failSettingsPost) {
        return { ok: false, status: 503, json: async () => ({ error: 'offline' }) };
      }
      if (holdFirstPost) {
        holdFirstPost = false;
        await new Promise((resolve) => {
          releaseHeldPost = resolve;
        });
      }
      const body = JSON.parse(String(init.body || '{}'));
      persistedSettings = normalizeFullSettings({ ...persistedSettings, ...body });
      return { ok: true, status: 200, json: async () => persistedSettings };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        settings: persistedSettings,
        activeConversation: { stepCount: 1, isRunning: false },
      }),
    };
  });

  const storage = makeStorage();
  const { document } = createMockDom();
  const windowEvents = new EventTarget();
  const initialTel = {
    settings: persistedSettings,
    activeConversation: { stepCount: 1, isRunning: false },
  };
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 1440,
    innerHeight: 900,
    localStorage: storage,
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    [WINDOW_BRIDGE_KEY]: {
      mountMode: 'floating',
      port: 43114,
      token: 'test-token',
      initialTelemetry: initialTel,
    },
  };
  telemetryStore.setState({ telemetry: initialTel, pollSuccessSeq: 0, settingsResetSeq: 0 }, { sync: true });

  let overlay = null;
  t.after(() => {
    overlay?.dispose();
    Object.assign(globalThis, previous);
    telemetryStore.setState(previousTelemetry, { sync: true });
    uiStore.setState(previousUi, { sync: true });
    setI18nLanguage(previousLanguage);
  });

  overlay = mountWindowOverlay();
  const portal = document.getElementById('ag-usage-monitor-portal');
  const popover = portal.shadowRoot.querySelector('.wm-popover-panel');
  const bar = trackPointerCapture(popover.querySelector('.wm-floating-bar'));

  // 2a. Fail POST on drag -> idle equivalent poll (same telemetry payload) must retry and commit x:350
  drag(bar, 150, 0);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(postCount, 1);
  assert.equal(popover.style.left, '350px');
  assert.equal(persistedSettings.floatingPanelState.rect.x, 200);

  failSettingsPost = false;
  await fetchTelemetry({ force: false });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(postCount, 2, 'idle equivalent poll retried pending floating save');
  assert.equal(persistedSettings.floatingPanelState.rect.x, 350);

  // 2b. Delay drag POST, click Lock while in flight, switch to Dual -> queued Lock save must still reach backend
  holdFirstPost = true;
  const [lockBtn] = bar.querySelectorAll('button');
  drag(bar, 30, 0);
  lockBtn.dispatchEvent({ type: 'click' });
  overlay.applyMountMode('dual');
  assert.equal(overlay.getMountMode(), 'dual');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof releaseHeldPost, 'function', 'first drag save is in flight while switching modes');
  releaseHeldPost();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(persistedSettings.floatingPanelState.rect.x, 380);
  assert.equal(persistedSettings.floatingPanelState.locked, true, 'queued lock change survived mode switch');

  overlay.applyMountMode('floating');
  assert.equal(popover.classList.contains('is-locked'), true);
  assert.equal(popover.style.left, '380px');

  // 2c. Reset All Settings switches to Composer & clears localStorage before teardown -> re-entering Floating uses default rect
  await resetAllSettings();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(overlay.getMountMode(), 'composer');
  assert.equal(storage.getItem(FLOATING_PANEL_STORAGE_KEY), null, 'Reset All Settings cleared floating localStorage');

  overlay.applyMountMode('floating');
  assert.equal(popover.style.width, '418px');
  assert.equal(popover.style.height, '618px');
  assert.equal(popover.style.left, '1010px');
  assert.equal(popover.style.top, '270px');
  assert.equal(popover.classList.contains('is-locked'), false);
});
