// Run from sidecars/panel with a pre-change panel directory. Uses only generated sessions.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { backendHarness as after } from '../test/backend-harness.mjs';

if (!process.argv[2]) throw new Error('Usage: node scripts/compare-telemetry.mjs <previous-panel>');
const { backendHarness: before } = await import(
  pathToFileURL(resolve(process.argv[2], 'test/backend-harness.mjs'))
);
const epoch = Date.parse('2026-12-16T08:00:00Z');
let clock = epoch;

function step(i) {
  const started = clock - (5100 - i) * 4000;
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: i },
      createdAt: new Date(started).toISOString(),
      completedAt: new Date(started + 3000).toISOString(),
      modelUsage: {
        model: i % 2 ? 'MODEL_PLACEHOLDER_M318' : 'MODEL_PLACEHOLDER_M418',
        inputTokens: String(1500 + i), cacheReadTokens: '9000', outputTokens: String(1000 + i % 7 * 80),
      },
    },
  };
}

function make(factory, count) {
  const steps = Array.from({ length: count }, (_, i) => step(i));
  return factory({
    clock: () => clock,
    summaries: { test: { stepCount: count, lastModifiedTime: new Date(clock).toISOString() } },
    trajectories: { test: { trajectory: { steps } } },
  });
}

async function read(h, options) {
  const res = await h.executeTelemetryAction({
    conversationId: 'test', range: 'today', stepDetails: 'display', stepRevision: '', ...options,
  });
  const payload = JSON.parse(res.body);
  assert.ok(payload.activeConversation);
  return payload;
}

const ranges = ['today', '24h', '7d', '14d', '30d', 'all', 'custom'];
for (const n of [100, 1000, 5000]) {
  const pair = [make(before, n), make(after, n)];
  for (const [ix, range] of ranges.entries()) {
    clock += 2000;
    for (const h of pair) {
      const steps = h.state.trajectories.test.trajectory.steps;
      if (ix === 2) steps.push(step(n));
      if (ix === 3) steps[19].metadata.modelUsage.inputTokens = '123456';
      if (ix === 4) steps.splice(79, 4);
      h.state.summaries.test = {
        stepCount: steps.length, lastModifiedTime: new Date(clock).toISOString(),
        status: ix % 2 ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
      };
    }
    const [a, b] = await Promise.all(pair.map(h => read(h, {
      range, startMs: clock - 345600000, endMs: clock,
    })));
    delete a.stepRevision;
    delete b.stepRevision;
    assert.deepEqual(a, b, `Full payload mismatch at ${n} steps / ${range}`);
  }
  console.log(`Matched ${ranges.length} full snapshots at ${n} steps, excluding random revision IDs.`);
}

for (const factory of [before, after]) {
  clock = epoch;
  const h = make(factory, 1000);
  let revision = '';
  let bytes = 0;
  let calls = 0;
  const start = performance.now();
  const cpu = process.cpuUsage();
  for (let i = 0; i < 900; i++) {
    clock += 2000;
    const out = await read(h, { scope: 'capsule', stepRevision: revision });
    revision = out.stepRevision || '';
    bytes += Buffer.byteLength(JSON.stringify(out));
    calls += h.state.calls.filter(c => c.method === 'GetUserStatus').length;
    h.state.calls.length = 0;
    h.state.saves.length = 0;
    assert.equal(out.activeConversation.stepCount, 1000);
  }
  const used = process.cpuUsage(cpu);
  console.log(factory === before ? 'before' : 'after', {
    polls: 900, bytes, calls, elapsedMs: performance.now() - start,
    processCpuMs: (used.user + used.system) / 1000,
  });
}
