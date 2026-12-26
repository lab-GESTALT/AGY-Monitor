// Run from sidecars/panel. An optional argument selects a different panel checkout.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(process.argv[2] || '.');
const load = (file) => import(pathToFileURL(resolve(root, file)));
const { backendHarness } = await load('test/backend-harness.mjs');
const { createMockDom } = await load('test/mock-dom.mjs');
const { telemetryStore, fetchTelemetry } = await load('src/store/telemetryStore.js');
const { uiStore } = await load('src/store/uiStore.js');
const { App } = await load('src/App.js');
const { setI18nLanguage } = await load('src/i18n/index.js');
setI18nLanguage('zh-CN');
const now = Date.parse('2026-12-16T08:00:00Z');
const median = (list) => +list.sort((a,b) => a-b)[Math.floor(list.length / 2)].toFixed(3);
const bytes = (text) => Buffer.byteLength(text, 'utf8');
const results = { node: process.version, bundleBytes: ['app.js','styles.css'].reduce(
  (n, file) => n + readFileSync(resolve(root, file)).length, 0), sessions: [] };

function step(i) {
  const start = now - 21_000_000 + i * 4000;
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: i },
      createdAt: new Date(start).toISOString(), completedAt: new Date(start + 3000).toISOString(),
      modelUsage: { model: 'MODEL_PLACEHOLDER_M318', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '1000', cacheReadTokens: '9000', outputTokens: '1000' },
    },
  };
}

for (const count of [100, 1000, 5000]) {
  const steps = Array.from({ length: count }, (_, i) => step(i));
  let clock = now;
  const h = backendHarness({
    clock: () => clock, summaries: { test: { stepCount: count, lastModifiedTime: new Date(now).toISOString() } },
    trajectories: { test: { trajectory: { steps } } },
  });
  const get = async (args) => (await h.executeTelemetryAction({
    conversationId: 'test', range: 'today', stepDetails: 'display', stepRevision: '', ...args,
  })).body;
  const first = await get({});
  const data = JSON.parse(first);
  assert.equal(data.activeConversation.recentSteps.length, count);
  const same = await get({ stepRevision: data.stepRevision });
  const capsule = await get({ scope: 'capsule' });
  assert.equal(JSON.parse(capsule).activeConversation.stepCount, count);
  const warm = [];
  h.state.calls.length = 0;
  for (let i = 0; i < 21; i++) {
    clock += 2000;
    const start = performance.now();
    await get({ scope: 'capsule', stepRevision: data.stepRevision });
    warm.push(performance.now() - start);
  }
  const modelCalls = h.state.calls.filter(c => c.method === 'GetUserStatus').length;
  steps.push(step(count));
  h.state.summaries.test = { stepCount: count + 1, lastModifiedTime: new Date(clock).toISOString() };
  const changed = await get({ stepRevision: data.stepRevision, stepDelta: '1' });
  assert.equal(JSON.parse(changed).activeConversation.stepCount, count + 1);
  const entry = { count, firstBytes: bytes(first), unchangedBytes: bytes(same),
    capsuleBytes: bytes(capsule), appendBytes: bytes(changed), modelCalls, warmMedianMs: median(warm) };
  results.sessions.push(entry);
  if (count === 1000) {
    let elements = 0;
    globalThis.document = createMockDom({ onCreateElement(_, tag) {
      if (tag !== '#text') elements++;
    }}).document;
    telemetryStore.setState({ telemetry: data }, { sync: true });
    for (const mode of ['table', 'curve']) {
      uiStore.setState({ stepsViewMode: mode }, { sync: true });
      elements = 0;
      const view = App();
      results[mode] = { elements, cells: view.el.querySelector('.is-step-table').querySelectorAll('td').length };
      view.destroy();
    }
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => data });
    const times = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      assert.ok(await fetchTelemetry({ force: true }));
      times.push(performance.now() - start);
    }
    results.mockForceMedianMs = median(times);
  }
}
console.log(JSON.stringify(results, null, 2));
