import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { backendHarness } from './backend-harness.mjs';
import { createMockDom } from './mock-dom.mjs';
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';
import { App } from '../src/App.js';
import { uiStore } from '../src/store/uiStore.js';
import { mountWindowOverlay } from '../src/components/layout/WindowOverlayShell.js';
import { WINDOW_BRIDGE_KEY } from '../shared/window-bridge-protocol.mjs';
import {
  fetchTelemetry, resetTelemetryForEndpointSwitch, selectConversation, telemetryStore,
} from '../src/store/telemetryStore.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';

const plain = value => JSON.parse(JSON.stringify(value));
test('compact production bundle preserves literals, token boundaries and line terminators', () => {
  const code = [
    '/*! keep */',
    '  const/**/a = `a // b',
    '    indented`;',
    '  const b = /https?:\\/\\//.test("https://host"); // remove',
    '  function f() { return /* remove',
    '     */ 123; }',
    '  return [a, b, f(), 3 + /* remove */ +4];',
  ].join('\n');
  const compact = stripModuleSyntax(code, null, null, true);
  assert.ok(compact.includes('/*! keep */'));
  assert.ok(!compact.includes('remove'));
  assert.deepEqual(Function(compact)(), Function(code)());
  const whitespace = 'a(); \t\nb();\u2028 \t\nc();\u00a0 \t\n';
  assert.equal(stripModuleSyntax(whitespace, null, null, true), 'a();\nb();\u2028\nc();\u00a0\n');
});

function fixture(count = 100) {
  const now = Date.parse('2026-12-16T08:00:00Z');
  const steps = Array.from({ length: count }, (_, i) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { sourceTrajectoryStepInfo: { stepIndex: i },
      createdAt: new Date(now - (count - i) * 4000).toISOString(),
      completedAt: new Date(now - (count - i) * 4000 + 3000).toISOString(),
      modelUsage: { model: 'MODEL_PLACEHOLDER_M318', inputTokens: '1000',
        cacheReadTokens: '9000', outputTokens: '1000' } },
  }));
  return { summaries: { test: { stepCount: count, lastModifiedTime: new Date(now).toISOString() } },
    trajectories: { test: { trajectory: { steps } } } };
}

function setupUi(t) {
  const original = { window: globalThis.window, document: globalThis.document };
  const ui = uiStore.getState();
  const state = telemetryStore.getState();
  const lang = i18nStore.getState().language;
  globalThis.document = createMockDom().document;
  resetTelemetryForEndpointSwitch();
  const cleanup = [];
  t.after(() => {
    for (const fn of cleanup) fn();
    resetTelemetryForEndpointSwitch();
    Object.assign(globalThis, original);
    uiStore.setState(ui, { sync: true });
    telemetryStore.setState(state, { sync: true });
    setI18nLanguage(lang);
  });
  return cleanup;
}

test('compact polling isolates full snapshots, preserves live metrics, respects model TTL and force', async () => {
  let clock = Date.parse('2026-12-16T08:00:00Z');
  const h = backendHarness({ ...fixture(), clock: () => clock });
  const args = { range: 'today', conversationId: 'test', stepDetails: 'display', stepRevision: '' };
  const get = async options => JSON.parse((await h.executeTelemetryAction({ ...args, ...options })).body);
  const [compact, full] = await Promise.all([get({ scope: 'capsule' }), get({})]);
  const modelCalls = () => h.state.calls.filter(c => c.method === 'GetUserStatus').length;
  assert.equal(modelCalls(), 1);
  assert.equal(compact.scope, 'capsule');
  assert.ok(full.consumption && full.activeConversation.recentSteps.length === 100);
  for (const key of ['conversations', 'consumption', 'stepRevision']) assert.ok(!(key in compact));
  assert.ok(!JSON.stringify(compact).includes('recentSteps'));
  assert.ok(JSON.stringify(compact).length < 15000);
  for (const key of ['context','sessionCostUsd','totalTokens','latestTtftSec','lastKnownTtftSec',
    'latestTokPerSec','lastKnownTokPerSec','stepCount','liveActivity','latestCacheHitPct']) {
    assert.deepEqual(compact.activeConversation[key], full.activeConversation[key]);
  }
  assert.deepEqual(compact.runningConversations, full.runningConversations);
  await get({ scope: 'capsule' });
  assert.equal((await get({ scope: 'consumption' })).scope, 'consumption');
  assert.equal(modelCalls(), 1);
  clock += 10_000;
  await get({ scope: 'capsule' });
  clock -= 500;
  await get({ scope: 'capsule' });
  await get({ force: '1' });
  assert.equal(modelCalls(), 4);
});

test('pending worker and subagent spawns use the same live counters in both scopes', async () => {
  for (const name of ['swarm', 'invoke_subagent']) {
    const now = Date.now();
    const time = new Date(now).toISOString();
    const step = {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: time },
      plannerResponse: { toolCalls: [{ name, argumentsJson: JSON.stringify({
        action: 'add', name: 'agent', role: 'agent',
      }) }] },
    };
    const h = backendHarness({
      clock: () => now,
      summaries: { test: { status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 1, lastModifiedTime: time } },
      trajectories: { test: { trajectory: { steps: [step] } } },
    });
    const cap = await h.buildTelemetryPayloadInternal('test', false, { scope: 'capsule' });
    const full = await h.buildTelemetryPayloadInternal('test');
    assert.deepEqual(cap.runningConversations, full.runningConversations);
    const current = cap.runningConversations[0];
    assert.equal(current.runningSubagentCount, 1);
    assert.equal(current.runningSwarmCount, name === 'swarm' ? 1 : 0);
    assert.equal(current.subagents[0].agentOrdinal, 1);
  }
});

test('runtime watchers invalidate replacements and fall back to polling after failure', () => {
  let now = 10_000, modified = 100, closed = 0;
  const h = backendHarness({
    clock: () => now, fsOps: { statSync: () => ({ mtimeMs: modified }) },
  });
  const watchers = [];
  const stop = h.watchRuntimeCodeChanges((_path, _options, notify) => {
    const w = new EventEmitter();
    w.close = () => { closed++; };
    w.on('change', notify);
    watchers.push(w);
    return w;
  });
  const first = h.computeRuntimeCodeVersion();
  modified++;
  now += 3000;
  assert.equal(h.computeRuntimeCodeVersion(), first);
  watchers[1].emit('change', 'rename', 'app.js');
  assert.notEqual(h.computeRuntimeCodeVersion(), first);
  modified++;
  assert.match(h.computeRuntimeCodeVersion({ force: true }), /102$/);
  watchers[0].emit('error', new Error('watch lost'));
  assert.equal(closed, 4);
  h.computeRuntimeCodeVersion();
  now += 2001;
  modified++;
  assert.match(h.computeRuntimeCodeVersion(), /103$/);
  stop();
  assert.equal(closed, 4);
});

test('CLI snapshot skips identical writes but preserves liveness, replacement and clock rollback', () => {
  let now = 100000, stamp = 1;
  const h = backendHarness({ clock: () => now, fsOps: { statSync: () => ({ mtimeMs: stamp }) } });
  const payload = { runningConversations: [], activeConversation: { cascadeId: 'test' } };
  const write = () => h.persistCliSnapshot(payload, false);
  const writes = () => h.state.saves.filter(s => s.path.endsWith('cli-status-snapshot.json')).length;
  write();
  now += 9000;
  write();
  assert.equal(writes(), 1);
  now += 1000;
  write();
  payload.runningConversations = [{ cascadeId: 'test', mainActivity: { phase: 'waiting' } }];
  write();
  assert.ok(h.state.saves.at(-1).data.hasWaiting);
  stamp++;
  write();
  now -= 1000;
  write();
  assert.equal(writes(), 5);
});

test('delta round trips across two agents, historical corrections, deletion, repair and scope changes', async t => {
  setupUi(t);
  const h = backendHarness();
  const row = stepIndex => ({ stepIndex, inputTokens: 100, outputTokens: stepIndex, modelKey: 'm' });
  let rows = Array.from({length: 100}, (_, i) => row(100 - i));
  let sub = rows.slice(0, 10);
  let agentId = 'sub';
  let endpoint = 'local';
  let damaged = false;
  const responses = [];
  const payload = () => ({ endpoint: { id: endpoint }, activeConversation: {
    cascadeId: 'root', recentSteps: rows, stepCount: rows.length, hasSubagents: true,
    agents: [{ agentId: 'main', isMain: true }, { agentId, recentSteps: sub }],
  } });
  t.mock.method(globalThis, 'fetch', async url => {
    const p = new URL(url, 'http://localhost').searchParams;
    const data = plain(h.projectDisplayTelemetry(payload(), p.get('stepRevision'), p.get('stepDelta') === '1'));
    if (damaged && data.stepDelta) data.stepDelta.patches[0].before++;
    responses.push(plain(data));
    return { ok: true, status: 200, json: async () => data };
  });
  async function check() {
    const result = await fetchTelemetry();
    const full = plain(h.projectDisplayTelemetry(payload(), '', false));
    assert.deepEqual(result.activeConversation, full.activeConversation);
    assert.deepEqual(telemetryStore.getState().telemetry.activeConversation, full.activeConversation);
    return responses.at(-1);
  }
  const first = await check();
  assert.equal(first.stepDelta, undefined);
  assert.ok((await check()).stepsUnchanged);
  rows = [row(101), ...rows];
  assert.equal((await check()).stepDelta.patches[0].insert.length, 1);
  assert.equal(h.projectDisplayTelemetry(payload(), first.stepRevision, true).stepDelta, undefined);
  rows = rows.with(21, { ...rows[21], anomaly: { count: 1 }, anomalySig: '1', costUsd: 0.007 });
  sub = sub.toSpliced(4, 1);
  assert.ok((await check()).stepDelta);
  rows = rows.toSpliced(80, 3);
  assert.ok((await check()).stepDelta);
  rows = rows.with(5, { ...rows[5], nativeStreamSec: 1.5 });
  damaged = true;
  const before = responses.length;
  assert.ok((await check()).activeConversation.recentSteps);
  assert.equal(responses.length, before + 2);
  damaged = false;
  agentId = 'replacement';
  assert.equal((await check()).stepDelta, undefined);
  endpoint = 'ssh-1';
  assert.equal((await check()).stepDelta, undefined);
  rows = rows.map(step => ({ ...step, costUsd: 1 }));
  assert.equal((await check()).stepDelta, undefined);
});

test('lazy views and hidden step tables catch up on first show without losing rows', async t => {
  const cleanup = setupUi(t);
  const h = backendHarness(fixture());
  const data = JSON.parse((await h.executeTelemetryAction({ stepDetails: 'display', stepRevision: '' })).body);
  telemetryStore.setState({ telemetry: data }, { sync: true });
  uiStore.setState({ monitorVisible: true, activeView: 'overview', stepsViewMode: 'curve' }, { sync: true });
  const app = App();
  cleanup.push(() => app.destroy());
  const table = app.el.querySelector('.is-step-table');
  assert.equal(table.querySelectorAll('td').length, 0);
  assert.equal(app.refs.stepsView.refs.stepTrendChart.refs.getPointCount(), 24);
  assert.equal(app.refs.consumptionView, null);
  assert.equal(app.refs.settingsView, null);
  uiStore.setState({ stepsViewMode: 'table' }, { sync: true });
  assert.ok(table.querySelectorAll('td').length > 0);
  uiStore.setState({ activeView: 'settings' }, { sync: true });
  const first = app.refs.settingsView;
  assert.ok(first);
  uiStore.setState({ activeView: 'overview' }, { sync: true });
  uiStore.setState({ activeView: 'settings' }, { sync: true });
  assert.equal(app.refs.settingsView, first);
});

async function mountTestOverlay(t, { beforeResponse, data = fixture() } = {}) {
  const cleanup = setupUi(t);
  const h = backendHarness(data);
  const get = async args => JSON.parse((await h.executeTelemetryAction(args)).body);
  const initialTelemetry = await get({ scope: 'capsule' });
  const queries = [];
  globalThis.window = {
    location: { pathname: '/' },
    innerWidth: 1400, innerHeight: 900, addEventListener() {}, removeEventListener() {},
    [WINDOW_BRIDGE_KEY]: { mountMode: 'dual', port: 43111, token: 'test', initialTelemetry },
    fetch: async (url, { signal }) => {
      const args = Object.fromEntries(new URL(url).searchParams);
      queries.push(args);
      if (beforeResponse) await beforeResponse(args, signal);
      return { ok: true, status: 200, json: () => get(args) };
    },
  };
  const ov = mountWindowOverlay();
  cleanup.push(() => ov.dispose());
  assert.equal(queries.length, 0);
  const btn = document.getElementById('ag-usage-monitor-capsule').shadowRoot.querySelector('.wm-capsule-btn');
  return { ov, btn, queries };
}

test('fresh compact seed defers first tick, opening promotes to full and closing resumes compact', async t => {
  const { ov, btn, queries } = await mountTestOverlay(t);
  ov.open();
  assert.equal(queries.length, 1);
  assert.equal(queries[0].scope, undefined);
  await fetchTelemetry();
  assert.equal(telemetryStore.getState().telemetry.activeConversation.recentSteps.length, 100);
  ov.close();
  assert.equal((await fetchTelemetry()).scope, 'capsule');

  const previous = queries.length;
  btn.dispatchEvent({ type: 'pointerdown', button: 2 });
  assert.equal(queries.length, previous);
  btn.dispatchEvent({ type: 'pointerdown', button: 0 });
  await fetchTelemetry();
  assert.equal(queries.length, previous + 1);
  assert.equal(queries[previous].scope, undefined);
  ov.open();
  assert.equal(queries.length, previous + 1, 'the click reuses the primed response');
  assert.equal(telemetryStore.getState().telemetry.activeConversation.recentSteps.length, 100);
});

test('click before a slow pointerdown prefetch resolves shares the live request without aborting it', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const signals = [];
  const { btn, queries } = await mountTestOverlay(t, {
    beforeResponse: (_args, signal) => {
      signals.push(signal);
      return gate.promise;
    },
  });
  btn.dispatchEvent({ type: 'pointerdown', button: 0 });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].scope, undefined);
  btn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(telemetryStore.getState().telemetry.scope, 'capsule');
  assert.equal(queries.length, 1);
  assert.equal(signals[0].aborted, false);
  gate.resolve();
  await new Promise(setImmediate);
  assert.equal(queries.length, 1);
  assert.equal(telemetryStore.getState().telemetry.activeConversation.recentSteps.length, 100);
});

for (const expanded of [true, false]) {
  test(`resuming a changed host route sends one fresh ${expanded ? 'full' : 'capsule'} request`, async t => {
    const next = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const data = fixture();
    const other = fixture(17);
    data.summaries[next] = { ...other.summaries.test, lastModifiedTime: '2026-12-16T07:00:00Z' };
    data.trajectories[next] = other.trajectories.test;
    const { ov, queries } = await mountTestOverlay(t, { data });
    if (expanded) {
      ov.open();
      await new Promise(setImmediate);
    }
    assert.equal(telemetryStore.getState().telemetry.activeConversation.cascadeId, 'test');
    queries.length = 0;
    document.hidden = true;
    document.dispatchEvent({ type: 'visibilitychange' });
    window.location.pathname = '/c/' + next;
    document.hidden = false;
    document.dispatchEvent({ type: 'visibilitychange' });
    await new Promise(setImmediate);
    assert.deepEqual(queries.map(q => [q.conversationId, q.scope]), [[next, expanded ? undefined : 'capsule']]);
    const payload = telemetryStore.getState().telemetry;
    assert.equal(payload.activeConversation.cascadeId, next);
    assert.equal(payload.activeConversation.stepCount, 17);
    if (expanded) {
      assert.equal(payload.activeConversation.recentSteps.length, 17);
      assert.ok(payload.consumption?.account && payload.consumption?.session);
    } else assert.equal(payload.scope, 'capsule');

    // Resuming again without a route change still refreshes immediately.
    document.hidden = true;
    document.dispatchEvent({ type: 'visibilitychange' });
    document.hidden = false;
    document.dispatchEvent({ type: 'visibilitychange' });
    await new Promise(setImmediate);
    assert.equal(queries.length, 2);
    assert.equal(queries[1].conversationId, next);
  });
}

test('switching while a manual refresh is pending requests the new route immediately', async t => {
  setupUi(t);
  const { promise, resolve } = Promise.withResolvers();
  const calls = [];
  telemetryStore.setState({ telemetry: { scope: 'capsule' } }, { sync: true });
  t.mock.method(globalThis, 'fetch', async url => {
    const query = new URL(url, 'http://localhost').searchParams;
    calls.push(query.get('conversationId'));
    if (query.has('force')) await promise;
    return { ok: true, status: 200, json: async () => ({
      scope: 'capsule', activeConversation: { cascadeId: query.get('conversationId') || 'old' },
    }) };
  });
  const old = fetchTelemetry({ force: true });
  const next = selectConversation('new');
  resolve();
  await Promise.all([old, next]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], 'new');
  assert.equal(telemetryStore.getState().telemetry.activeConversation.cascadeId, 'new');
});
