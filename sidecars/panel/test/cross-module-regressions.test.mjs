import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { backendHarness } from './backend-harness.mjs';
import {
  extractContextBreakdown,
  extractLiveActivity,
  extractModelSteps,
  normalizeCachedStep,
} from '../trajectory-metrics.mjs';
import {
  formatUsd,
  speedReasonText,
} from '../src/core/formatters.js';
import { createReactiveStore } from '../src/core/reactive.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { buildBundle, stripModuleSyntax } from '../scripts/build-bundle.mjs';

const nowMs = Date.now();
const nowIso = new Date(nowMs - 5_000).toISOString();
const doneIso = new Date(nowMs - 3_000).toISOString();
const promoMs = Date.parse('2026-11-17T12:00:00Z');
const promoNowIso = new Date(promoMs - 5_000).toISOString();
const promoDoneIso = new Date(promoMs - 3_000).toISOString();

test('BUG-01 & INCON-01: Google-proxied Claude/GPT/o-series never misclassify as Gemini, and M429/M322/M149/M20 resolve accurately', () => {
  const h = backendHarness({
    clock: () => promoMs,
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            modelOrAlias: { model: 'MODEL_CLAUDE_PROXY' },
            label: 'Claude Opus 4.6 (Google Vertex)',
            quotaInfo: { remainingFraction: 0.75, resetTime: new Date(nowMs + 3600_000).toISOString() },
          },
        ],
      },
    },
  });

  const infoClaude = h.resolveModelInfo('claude-opus-4-6', new Map(), 'API_PROVIDER_GOOGLE_GEMINI');
  assert.equal(infoClaude.family, 'Claude');
  const infoO3 = h.resolveModelInfo('o3-mini', new Map(), 'API_PROVIDER_GOOGLE_GEMINI');
  assert.equal(infoO3.family, 'GPT');

  // Calling resolveModelInfo with omitted dynamicModelMap must not throw (BUG-03)
  const infoDefaultMap = h.resolveModelInfo('MODEL_PLACEHOLDER_M320');
  assert.equal(infoDefaultMap.modelId, 'gemini-3.8-flash-low');
  assert.equal(infoDefaultMap.pricing?.input, 0.3);

  const m429 = h.resolveModelInfo('MODEL_PLACEHOLDER_M429', new Map(), 'API_PROVIDER_GOOGLE_GEMINI');
  assert.equal(m429.modelId, 'gemini-4-carbon-high');
  assert.equal(m429.shortName, 'carbon-4-high');

  const m322 = h.resolveModelInfo('MODEL_PLACEHOLDER_M322', new Map(), 'API_PROVIDER_GOOGLE_GEMINI');
  assert.equal(m322.modelId, 'gemini-3.8-flash-tiered');
  assert.equal(
    h.computeStepCost(
      {
        modelKey: 'MODEL_PLACEHOLDER_M322',
        inputTokens: 1_000_000,
        cacheReadTokens: 0,
        outputTokens: 0,
      },
      m322.pricing
    ),
    0.75
  );

  const m149 = h.resolveModelInfo('MODEL_PLACEHOLDER_M149', new Map(), 'API_PROVIDER_GOOGLE_GEMINI');
  assert.equal(m149.modelId, 'gemini-3.5-flash-high');

  const m20 = h.resolveModelInfo('MODEL_PLACEHOLDER_M20', new Map(), 'API_PROVIDER_GOOGLE_GEMINI');
  assert.equal(m20.modelId, 'gemini-3.5-flash');

  // Gemini Hydrogen ($1.50/$0.075/$7.50) & Helix ($0.30/$0.015/$2.50), shared Gemini pool
  const dynHydrogenMap = new Map([
    ['MODEL_PLACEHOLDER_M480', { modelId: '', label: 'Gemini 4 Hydrogen (High)' }],
    ['MODEL_PLACEHOLDER_M481', { modelId: '', label: 'Gemini 4 Hydrogen (Low)' }],
    ['MODEL_PLACEHOLDER_M482', { modelId: '', label: 'Gemini 4 Helix' }],
  ]);
  const hydroHigh = h.resolveModelInfo('MODEL_PLACEHOLDER_M480', dynHydrogenMap);
  assert.equal(hydroHigh.family, 'Gemini');
  assert.equal(hydroHigh.shortName, 'hydrogen-4-high');
  assert.deepEqual(
    { i: hydroHigh.pricing?.input, c: hydroHigh.pricing?.cache, o: hydroHigh.pricing?.output },
    { i: 1.5, c: 0.075, o: 7.5 }
  );
  const hydroLow = h.resolveModelInfo('MODEL_PLACEHOLDER_M481', dynHydrogenMap);
  assert.equal(hydroLow.shortName, 'hydrogen-4-low');
  assert.deepEqual(
    { i: hydroLow.pricing?.input, c: hydroLow.pricing?.cache, o: hydroLow.pricing?.output },
    { i: 1.5, c: 0.075, o: 7.5 }
  );
  const hydroCodename = h.resolveModelInfo('gemini-hydrogen');
  assert.equal(hydroCodename.family, 'Gemini');
  assert.equal(hydroCodename.label, 'Gemini Hydrogen');
  assert.equal(hydroCodename.pricing?.input, 1.5);
  assert.equal(hydroCodename.pricing?.output, 7.5);

  const helixInfo = h.resolveModelInfo('MODEL_PLACEHOLDER_M482', dynHydrogenMap);
  assert.equal(helixInfo.family, 'Gemini');
  assert.equal(helixInfo.shortName, 'helix-4');
  assert.deepEqual(
    { i: helixInfo.pricing?.input, c: helixInfo.pricing?.cache, o: helixInfo.pricing?.output },
    { i: 0.3, c: 0.015, o: 2.5 }
  );
  const helixCodename = h.resolveModelInfo('gemini-helix');
  assert.equal(helixCodename.family, 'Gemini');
  assert.equal(helixCodename.label, 'Gemini Helix');
  assert.equal(helixCodename.pricing?.output, 2.5);

  const dynMap = h.buildDynamicModelMap([
    {
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M480' },
      label: 'Gemini 4 Hydrogen (High)',
      quotaInfo: { remainingFraction: 0.8, resetTime: new Date(nowMs + 3600_000).toISOString() },
    },
    {
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M482' },
      label: 'Gemini 4 Helix',
      quotaInfo: { remainingFraction: 0.8, resetTime: new Date(nowMs + 3600_000).toISOString() },
    },
  ]);
  assert.equal(dynMap.get('MODEL_PLACEHOLDER_M480')?.label, 'Gemini 4 Hydrogen (High)');
  assert.equal(dynMap.get('MODEL_PLACEHOLDER_M480')?.quotaInfo, undefined);
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M480', dynMap).family, 'Gemini');
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M482', dynMap).family, 'Gemini');
});

test('BUG-02 & BUG-11: ide:<uuid> external sessions do not double-count live conversations, only quota pools isolate cross-account entries, and orphan subagents never leak to top-level list', async () => {
  const reset5hIso = new Date(Date.now() + 4 * 3600_000).toISOString();
  const resetWkIso = new Date(Date.now() + 6 * 24 * 3600_000).toISOString();
  const stepObj = {
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 1 },
      createdAt: nowIso,
      completedAt: doneIso,
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M318',
        inputTokens: '10000',
        cacheReadTokens: '20000',
        outputTokens: '5000',
      },
    },
  };
  const h = backendHarness({
    userStatus: { email: 'alice@example.com' },
    quotaSummary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: reset5hIso },
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.95, resetTime: resetWkIso },
          ],
        },
      ],
    },
    deepStats: {
      accountName: 'alice@example.com',
      perConvo: {
        // Same conversation ID as live 'abcd-1234' (case-insensitive, prefixed with 'ide:') -> must deduplicate!
        'ide:AbCd-1234': {
          accountName: 'alice@example.com',
          appSource: 'ide',
          entries: [
            { ts: nowIso, model: 'MODEL_PLACEHOLDER_M318', inp: 10000, cache: 20000, out: 5000, reasoning: 0 },
            { ts: doneIso, model: 'MODEL_PLACEHOLDER_M318', inp: 10000, cache: 20000, out: 5000, reasoning: 0 },
          ],
        },
        // Different account -> retained in global consumption, isolated out of Alice's quota pools!
        'ide:bob-conv': {
          accountName: 'bob@example.com',
          appSource: 'ide',
          entries: [
            { ts: nowIso, model: 'MODEL_PLACEHOLDER_M318', inp: 99000, cache: 0, out: 1000, reasoning: 0 },
          ],
        },
      },
    },
    cache: {
      'orphan-sub': {
        accountName: 'bob@example.com',
        isSubagent: true,
        parentCascadeId: 'deleted-parent',
        signature: 'v10-model-identity:sub',
        steps: extractModelSteps([stepObj]),
      },
    },
    summaries: {
      'abcd-1234': { stepCount: 1, lastModifiedTime: doneIso, status: 'IDLE' },
    },
    trajectories: {
      'abcd-1234': { trajectory: { steps: [stepObj] } },
    },
  });

  const p = await h.buildTelemetryPayloadInternal('abcd-1234', false, { range: 'all' });
  // Live abcd-1234 (35k) takes precedence over the stale IDE copy. External Bob (100k) and orphan-sub (35k) still count.
  assert.equal(p.consumption.account.conversationsCount, 3);
  assert.equal(p.consumption.account.calls, 3);
  assert.equal(p.consumption.account.totalTokens, 170_000);
  assert.equal(p.quotas, undefined);
  assert.equal(p.account, undefined);
  assert.equal(
    p.conversations.some((c) => c.cascadeId === 'orphan-sub'),
    false,
    'orphan subagent must not appear in top-level conversation dropdown'
  );
});

test('account switch preserves conversation list, locked session steps, and consumption history while isolating quota pools per step across mid-conversation switches', async () => {
  const baseMs = Date.now() - 60_000;
  const reset5hIso = new Date(baseMs + 4 * 3600_000).toISOString();
  const resetWkIso = new Date(baseMs + 6 * 24 * 3600_000).toISOString();
  const makeStepAt = (idx, inTok, outTok, offsetMs) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: idx },
      createdAt: new Date(baseMs + offsetMs).toISOString(),
      completedAt: new Date(baseMs + offsetMs + 1000).toISOString(),
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M318',
        inputTokens: String(inTok),
        cacheReadTokens: '0',
        outputTokens: String(outTok),
      },
    },
  });
  const makeQuota = (rem5h, remWk) => ({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: rem5h, resetTime: reset5hIso },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: remWk, resetTime: resetWkIso },
        ],
      },
    ],
  });

  const sharedStep1 = makeStepAt(1, 25_000, 5_000, 1_000); // 30,000
  const sharedStep2 = makeStepAt(2, 25_000, 5_000, 3_000); // 30,000
  const aliceOldStep = makeStepAt(1, 35_000, 5_000, 5_000); // 40,000

  const h = backendHarness({
    userStatus: { email: 'alice@example.com', userTier: { name: 'Google AI Ultra' } },
    quotaSummary: makeQuota(0.8, 0.9),
    summaries: {
      'conv-shared': {
        stepCount: 2,
        lastModifiedTime: new Date(baseMs + 4_000).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Greeting and Hello' },
      },
      'conv-alice-old': {
        stepCount: 1,
        lastModifiedTime: new Date(baseMs + 6_000).toISOString(),
        status: 'IDLE',
        annotations: { title: 'Earlier Alice Session' },
      },
    },
    trajectories: {
      'conv-shared': { trajectory: { steps: [sharedStep1, sharedStep2] } },
      'conv-alice-old': { trajectory: { steps: [aliceOldStep] } },
    },
  });

  // 1. Initial state: 3 calls = 100,000 tokens in local consumption (zero quotas or account telemetry)
  const pAlice = await h.buildTelemetryPayloadInternal('conv-shared', false, { range: 'all' });
  assert.equal(pAlice.conversations.length, 2);
  assert.equal(pAlice.activeConversation.cascadeId, 'conv-shared');
  assert.equal(pAlice.activeConversation.stepCount, 2);
  assert.equal(pAlice.consumption.account.calls, 3);
  assert.equal(pAlice.consumption.account.totalTokens, 100_000);
  assert.equal(pAlice.quotas, undefined);
  assert.equal(pAlice.account, undefined);

  // 2. Add conv-bob while keeping conv-shared locked
  const bobStep1 = makeStepAt(1, 15_552, 348, 10_000); // 15,900
  h.state.userStatus = { email: 'bob@example.com', userTier: { name: 'Google AI Ultra' } };
  h.state.summaries['conv-bob'] = {
    stepCount: 1,
    lastModifiedTime: new Date(baseMs + 11_000).toISOString(),
    status: 'IDLE',
    annotations: { title: 'New Bob Session' },
  };
  h.state.trajectories['conv-bob'] = { trajectory: { steps: [bobStep1] } };

  const pBob = await h.buildTelemetryPayloadInternal('conv-shared', false, { range: 'all' });
  assert.equal(pBob.conversations.length, 3, 'All historical conversations remain visible');
  assert.equal(pBob.activeConversation.cascadeId, 'conv-shared', 'Locked conversation stays selected');
  assert.equal(pBob.activeConversation.stepCount, 2, 'Step details of locked conversation are preserved');
  assert.equal(pBob.consumption.account.calls, 4, 'Global consumption retains all 4 calls');
  assert.equal(pBob.consumption.account.totalTokens, 115_900);
  assert.equal(pBob.quotas, undefined);
  assert.equal(pBob.account, undefined);

  // 3. Continue chatting inside conv-shared (step #3 = 25,000 tokens)
  const sharedStep3ByBob = makeStepAt(3, 24_000, 1_000, 20_000); // 25,000
  h.state.summaries['conv-shared'] = {
    ...h.state.summaries['conv-shared'],
    stepCount: 3,
    lastModifiedTime: new Date(baseMs + 21_000).toISOString(),
  };
  h.state.trajectories['conv-shared'] = {
    trajectory: { steps: [sharedStep1, sharedStep2, sharedStep3ByBob] },
  };

  const pBobContinued = await h.buildTelemetryPayloadInternal('conv-shared', false, { range: 'all' });
  assert.equal(pBobContinued.activeConversation.stepCount, 3);
  assert.equal(pBobContinued.consumption.account.calls, 5);
  assert.equal(pBobContinued.consumption.account.totalTokens, 140_900);
  assert.equal(pBobContinued.quotas, undefined);
  assert.equal(pBobContinued.account, undefined);

  // 4. Subsequent check keeps all conversations and consumption totals intact without quota pools
  h.state.userStatus = { email: 'alice@example.com', userTier: { name: 'Google AI Ultra' } };
  const pAliceBack = await h.buildTelemetryPayloadInternal('conv-shared', false, { range: 'all' });
  assert.equal(pAliceBack.consumption.account.calls, 5);
  assert.equal(pAliceBack.consumption.account.totalTokens, 140_900);
  assert.equal(pAliceBack.quotas, undefined);
  assert.equal(pAliceBack.account, undefined);
});

test('BUG-03, BUG-12 & BUG-16: negative/NaN token sanitization, deferred costUsd rounding, and dynamicModelMap default', async () => {
  const badStep = {
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 1 },
      createdAt: nowIso,
      completedAt: doneIso,
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M318',
        inputTokens: '-5000',
        cacheReadTokens: 'NaN',
        outputTokens: '1000',
        thinkingOutputTokens: '2500',
      },
    },
  };
  const extracted = extractModelSteps([badStep]);
  assert.equal(extracted[0].inputTokens, 0);
  assert.equal(extracted[0].cacheReadTokens, 0);
  assert.equal(extracted[0].outputTokens, 1000);
  assert.equal(extracted[0].thinkingTokens, 1000);
  assert.equal(extracted[0].responseTokens, 0);
  assert.equal(normalizeCachedStep({ ...extracted[0], inputTokens: -99 }).inputTokens, 0);
  assert.equal(normalizeCachedStep(null), null);

  // Micro-steps: 100 steps * (1067 output * $3.75 / 1M = $0.00400125) = $0.40 (previously rounded per-step to $0.00 -> $0.00!)
  const microSteps = Array.from({ length: 100 }, (_, idx) => ({
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: idx + 1 },
      createdAt: promoNowIso,
      completedAt: promoDoneIso,
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M318', // gemini-3.8-flash-high: $0.75/1M input, $3.75/1M output
        inputTokens: '0',
        cacheReadTokens: '0',
        outputTokens: '1067',
      },
    },
  }));
  const h = backendHarness({
    clock: () => promoMs,
    summaries: { micro: { stepCount: 100, lastModifiedTime: promoDoneIso, status: 'IDLE' } },
    trajectories: { micro: { trajectory: { steps: microSteps } } },
  });
  const p = await h.buildTelemetryPayloadInternal('micro', false, { range: 'today' });
  assert.equal(p.consumption.account.costUsd, 0.4);
});

test('BUG-04 & BUG-10: failed RUNNING trajectory fetch enters cooldown instead of hammering RPC every poll, cleared by forceRefresh', async () => {
  const h = backendHarness({
    summaries: { run1: { stepCount: 2, lastModifiedTime: doneIso, status: 'CASCADE_RUN_STATUS_RUNNING' } },
    trajectories: { run1: new Error('LS timeout') },
  });

  await h.buildTelemetryPayloadInternal('run1', false);
  const callsAfterFirst = h.state.calls.filter((c) => c.method === 'GetCascadeTrajectory').length;
  assert.equal(callsAfterFirst, 1);
  assert.equal(h.state.calls.filter((c) => c.method === 'RetrieveUserQuotaSummary').length, 0);

  // Immediate second background poll must respect cooldown for trajectory RPC
  await h.buildTelemetryPayloadInternal('run1', false);
  assert.equal(h.state.calls.filter((c) => c.method === 'GetCascadeTrajectory').length, 1);
  assert.equal(h.state.calls.filter((c) => c.method === 'RetrieveUserQuotaSummary').length, 0);

  // Manual forceRefresh=true bypasses cooldown immediately without calling RetrieveUserQuotaSummary
  await h.buildTelemetryPayloadInternal('run1', true);
  assert.equal(h.state.calls.filter((c) => c.method === 'GetCascadeTrajectory').length, 2);
  assert.equal(h.state.calls.filter((c) => c.method === 'RetrieveUserQuotaSummary').length, 0);
});

test('BUG-09, BUG-14 & BUG-15: SemVer 2.0 prerelease/build ordering and zero quota telemetry', async (t) => {
  const prevLocale = i18nStore.getState().locale;
  setI18nLanguage('zh-CN');
  t.after(() => setI18nLanguage(prevLocale));
  const h = backendHarness();

  assert.equal(h.compareSemver('1.4.2+20261110', '1.4.2'), 0);
  assert.equal(h.compareSemver('1.5.0-beta.2', '1.5.0-alpha.10'), 1);
  assert.equal(h.compareSemver('1.5.0-alpha.1', '1.5.0-alpha.beta'), -1);

  const p = await h.buildTelemetryPayloadInternal('');
  assert.equal(p.quotas, undefined);
  assert.equal(p.account, undefined);

  assert.equal(formatUsd(0.0004, { precise: true }), '<$0.001');
  assert.equal(formatUsd(12.34, { unpricedCalls: 1, compactPending: true }), '$12.34');
  assert.equal(speedReasonText('short_timing'), '耗时过短 (<0.5s)');
});

test('decode speed exclusions have Chinese and English labels', (t) => {
  const prevLocale = i18nStore.getState().locale;
  t.after(() => setI18nLanguage(prevLocale));
  const reasons = ['missing_ttft', 'short_decode', 'held_burst', 'speed_outlier'];
  setI18nLanguage('zh-CN');
  assert.deepEqual(reasons.map(speedReasonText), ['缺少首字耗时', '解码过短 (<0.1s)', '缓冲突发', '速率异常 (>10k)']);
  setI18nLanguage('en-US');
  assert.deepEqual(reasons.map(speedReasonText), ['Missing TTFT', 'Decode too brief (<0.1s)', 'Buffered burst', 'Speed outlier (>10k)']);
});

test('BUG-17 & CANCEL-06: extractContextBreakdown classifies messagePrompts when children are empty and blocks post-compaction carryover', () => {
  const ctx = extractContextBreakdown({
    chatStartMetadata: {
      contextWindowMetadata: {
        estimatedTokensUsed: 10000,
        tokenBreakdown: {
          groups: [
            { type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 2000 },
            { type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 8000, children: [] },
          ],
        },
      },
    },
    messagePrompts: [
      { source: 'CHAT_MESSAGE_SOURCE_USER', prompt: '<USER_REQUEST>hello world</USER_REQUEST>' },
      { source: 'CHAT_MESSAGE_SOURCE_MODEL', prompt: 'Assistant reply content here!' },
    ],
  });
  assert.ok(ctx);
  assert.equal(ctx.systemPromptTokens, 2000);
  assert.ok(ctx.userInputTokens > 0);
  assert.ok(ctx.assistantTokens > 0);
  assert.equal(ctx.userInputTokens + ctx.assistantTokens, 8000);

  const stepsWithTrailingCheckpoint = extractModelSteps(
    [
      {
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: {
          sourceTrajectoryStepInfo: { stepIndex: 1 },
          createdAt: nowIso,
          completedAt: doneIso,
          modelUsage: { model: 'MODEL_PLACEHOLDER_M318', inputTokens: '180000', outputTokens: '500' },
        },
      },
      {
        type: 'CORTEX_STEP_TYPE_CHECKPOINT',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: {
          sourceTrajectoryStepInfo: { stepIndex: 2 },
          createdAt: nowIso,
          completedAt: doneIso,
          modelUsage: { model: 'MODEL_PLACEHOLDER_M318', inputTokens: '180000', outputTokens: '1200' },
        },
      },
    ],
    [
      {
        stepIndices: [1],
        chatModel: {
          chatStartMetadata: {
            contextWindowMetadata: {
              estimatedTokensUsed: 180_000,
              tokenBreakdown: {
                groups: [{ type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 180_000 }],
              },
            },
          },
        },
      },
    ]
  );
  assert.equal(stepsWithTrailingCheckpoint.length, 2);
  assert.equal(stepsWithTrailingCheckpoint[1].isCompactionStep, true);
  assert.equal(
    stepsWithTrailingCheckpoint[1].contextBreakdown,
    null,
    'compaction checkpoint must not inherit pre-compaction 180k contextBreakdown'
  );
});

test('BUG-20 & BUG-24: reactive store microtask deduplication, stripModuleSyntax safety, and IIFE bundle isolation', async () => {
  const store = createReactiveStore({ a: 1, b: 2 });
  let calls = 0;
  store.subscribe((s) => s.a + s.b, () => {
    calls += 1;
  }, { immediate: false });

  store.setState({ a: 10 });
  store.setState({ b: 20 });
  await new Promise((r) => queueMicrotask(r));
  assert.equal(calls, 1, 'multiple setState calls in same microtask must batch into 1 subscriber flush');

  const trickyModule = [
    "import './side-effect.js';",
    "import { foo,\n  bar } from './multi.js';",
    'const tpl = `\nimport { keepMe } from "tpl";\nexport const KEEP_ME = 42;\n`;',
    'export async function runTask() { return tpl; }',
    'export { runTask };',
  ].join('\n');

  const stripped = stripModuleSyntax(trickyModule);
  assert.ok(stripped.includes('import { keepMe } from "tpl"'));
  assert.ok(stripped.includes('export const KEEP_ME = 42'));
  assert.equal(/^\s*import\s/m.test(stripped.replace(/`[\s\S]*?`/g, '')), false);
  assert.doesNotThrow(() => new vm.Script(stripped));

  const appBundle = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.ok(appBundle.startsWith('(() => {\n\'use strict\';'));
  assert.ok(appBundle.trimEnd().endsWith('})();'));
});

test('bundle validation rejects incompatible imports and duplicate bindings before touching output', (t) => {
  const tempDir = fs.mkdtempSync(fileURLToPath(new URL('./.bundle-test-', import.meta.url)));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const dir of ['src', 'shared']) {
    fs.cpSync(new URL(`../${dir}/`, import.meta.url), join(tempDir, dir), { recursive: true });
  }
  const outputs = ['app.js', 'styles.css', 'index.html'];
  for (const file of outputs) fs.writeFileSync(join(tempDir, file), file);

  const iconSource = join(tempDir, 'src', 'icons', 'svgRegistry.js');
  const original = fs.readFileSync(iconSource, 'utf8');
  for (const [prefix, error] of [
    [
      "import * as ns from '../../shared/settings-normalization.mjs';",
      /svgRegistry\.js.*only named imports/,
    ],
    ["import { SVG_NS } from './SvgIcon.js';", /svgRegistry\.js.*SvgIcon\.js.*earlier in jsOrder/],
    ["import './missing.js';", /svgRegistry\.js.*missing\.js.*earlier in jsOrder/],
    ['export const SVG_NS = "duplicate";', /Identifier 'SVG_NS' has already been declared/],
  ]) {
    fs.writeFileSync(iconSource, `${prefix}\n${original}`);
    assert.throws(() => buildBundle(tempDir), error);
    for (const file of outputs) {
      assert.equal(fs.readFileSync(join(tempDir, file), 'utf8'), file);
    }
  }

  // Named import aliases (`import { a as b }`) from earlier modules in jsOrder are supported inside the module IIFE
  fs.writeFileSync(
    iconSource,
    `import { normalizeStandalonePort /* comment */ as normPort } from '../../shared/settings-normalization.mjs';\nvoid normPort;\n${original}`
  );
  assert.doesNotThrow(() => buildBundle(tempDir));

  // Per-module closure isolation: unexported private identifiers never collide across modules
  fs.writeFileSync(iconSource, `const SVG_NS = "private_local";\n${original}`);
  assert.doesNotThrow(() => buildBundle(tempDir));
});

test('Compaction liveActivity: detects in-progress & completed CHECKPOINT over pre-compaction tool operations across RPC and transcript.jsonl', async () => {
  const convId = '4432b724-3e1e-4421-a375-c6855a7b7b37';

  // Pre-compaction steps (matching real-world step 0..2: planner edit_file x2 + 2 completed tool results)
  const rpcPreCompactionSteps = [
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-11-11T02:18:21Z',
        finishedGeneratingAt: '2026-11-11T02:18:35Z',
        modelUsage: {
          model: 'MODEL_PLACEHOLDER_M318',
          inputTokens: '2918',
          cacheReadTokens: '252465',
          outputTokens: '814',
        },
      },
      plannerResponse: {
        toolCalls: [
          { name: 'edit_file', argumentsJson: JSON.stringify({ Path: 'f:/repo/backend-harness.mjs' }) },
          { name: 'edit_file', argumentsJson: JSON.stringify({ Path: 'f:/repo/04-post-fix-verify.mjs' }) },
        ],
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-11T02:18:35Z', completedAt: '2026-11-11T02:18:38Z' },
    },
    {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: '2026-11-11T02:18:35Z', completedAt: '2026-11-11T02:18:40Z' },
    },
  ];

  // transcript.jsonl still ends at step_index 2 (since CHECKPOINT only flushes to transcript.jsonl when DONE)
  const transcriptPreFlush = [
    {
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-11T02:18:21Z',
      tool_calls: [
        { name: 'edit_file', args: { Path: '"f:\\\\repo\\\\backend-harness.mjs"' } },
        { name: 'edit_file', args: { Path: '"f:\\\\repo\\\\04-post-fix-verify.mjs"' } },
      ],
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-11T02:18:35Z',
      content: 'Created At: 2026-11-11T11:18:35+09:00\nCompleted At: 2026-11-11T11:18:38+09:00\nMade 1 replacement',
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-11-11T02:18:35Z',
      content: 'Created At: 2026-11-11T11:18:35+09:00\nCompleted At: 2026-11-11T11:18:40+09:00\nMade 1 replacement',
    },
  ];

  // Phase 1: In-progress CORTEX_STEP_TYPE_CHECKPOINT in RPC WITHOUT metadata.createdAt yet + trailing MEMENTO
  const h = backendHarness({
    summaries: {
      [convId]: {
        stepCount: 4,
        lastModifiedTime: '2026-11-11T02:18:35Z',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        annotations: { title: 'Audit & Fix Session' },
      },
    },
    trajectories: {
      [convId]: {
        trajectory: {
          steps: [
            ...rpcPreCompactionSteps,
            {
              type: 'CORTEX_STEP_TYPE_CHECKPOINT',
              status: 'CORTEX_STEP_STATUS_RUNNING',
              metadata: {},
            },
            {
              type: 'CORTEX_STEP_TYPE_MEMENTO',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: '2026-11-11T02:18:40Z' },
            },
          ],
        },
      },
    },
    transcripts: {
      [convId]: transcriptPreFlush,
    },
  });

  const pCompacting = await h.buildTelemetryPayloadInternal(convId);
  assert.equal(pCompacting.activeConversation.liveActivity.phase, 'compacting');
  assert.equal(pCompacting.activeConversation.liveActivity.label, '上下文压缩');
  assert.equal(
    pCompacting.activeConversation.liveActivity.startedAtMs,
    Date.parse('2026-11-11T02:18:40Z'),
    'uses previous tool completion timestamp when in-progress CHECKPOINT lacks createdAt'
  );
  assert.equal(pCompacting.runningConversations[0].mainActivity.phase, 'compacting');
  assert.equal(pCompacting.runningConversations[0].mainActivity.label, '上下文压缩');

  // Phase 2: CHECKPOINT finishes (status=DONE in both RPC & transcript.jsonl) while resuming before next PLANNER_RESPONSE
  h.state.trajectories[convId] = {
    trajectory: {
      steps: [
        ...rpcPreCompactionSteps,
        {
          type: 'CORTEX_STEP_TYPE_CHECKPOINT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            createdAt: '2026-11-11T02:18:40Z',
            finishedGeneratingAt: '2026-11-11T02:19:33Z',
            modelUsage: {
              model: 'MODEL_PLACEHOLDER_M318',
              inputTokens: '3082',
              cacheReadTokens: '254224',
              outputTokens: '4627',
            },
          },
        },
      ],
    },
  };
  h.state.transcripts[convId] = [
    ...transcriptPreFlush,
    {
      step_index: 3,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-11-11T02:18:40Z',
      content: '# Resuming from a compaction\n...',
    },
  ];
  h.state.transcriptMtimeMs = 2;

  const pResuming = await h.buildTelemetryPayloadInternal(convId);
  assert.equal(pResuming.activeConversation.liveActivity.phase, 'compacting');
  assert.equal(pResuming.activeConversation.liveActivity.label, '上下文压缩');
  assert.equal(pResuming.activeConversation.liveActivity.detail, '已完成压缩，正在恢复推理');
  assert.equal(
    pResuming.activeConversation.liveActivity.startedAtMs,
    Date.parse('2026-11-11T02:19:33Z')
  );

  // Phase 3: Even when RPC fails/cools down and ONLY transcript.jsonl (with status="DONE" CHECKPOINT) is available,
  // it STILL detects compaction instead of regressing to pre-compaction "修改文件"
  h.state.trajectories[convId] = new Error('temporary RPC timeout');
  const pTranscriptOnly = await h.buildTelemetryPayloadInternal(convId, true);
  assert.equal(pTranscriptOnly.activeConversation.liveActivity.phase, 'compacting');
  assert.equal(pTranscriptOnly.activeConversation.liveActivity.label, '上下文压缩');
});

test('panel typography scales all view/table/chart CSS rules via --fs-* tokens without hardcoded px sizes', () => {
  const stylesDir = fileURLToPath(new URL('../src/styles', import.meta.url));
  const viewCssFiles = [
    'controls.css',
    'views-overview.css',
    'views-tables.css',
    'views-consumption.css',
    'views-settings.css',
  ];
  for (const file of viewCssFiles) {
    const css = fs.readFileSync(join(stylesDir, file), 'utf8');
    const rawFontLines = css
      .split(/\r?\n/)
      .filter((line) => /font-size\s*:/.test(line) && !/var\(--fs-/.test(line));
    assert.deepEqual(
      rawFontLines,
      [],
      `${file} must route every font-size declaration through scalable --fs-* tokens`
    );
  }
  const tokensCss = fs.readFileSync(join(stylesDir, 'tokens.css'), 'utf8');
  assert.match(tokensCss, /--font-sans\s*:[^;]+"SF Pro Text"/);
  assert.match(tokensCss, /--font-mono\s*:\s*ui-monospace,\s*SFMono-Regular,\s*"SF Mono"/);
  assert.match(tokensCss, /:host\(\[data-font-scale="xl"\]\)/);
  assert.match(tokensCss, /\[data-font-scale\]\s*\{[\s\S]*?--fs-base-sm:/);
  assert.doesNotMatch(tokensCss, /:root,\s*:host\s*\{[^}]*--ui-font-scale\s*:\s*1\s*;/);

  const panelRoot = fileURLToPath(new URL('..', import.meta.url));
  for (const artifact of ['styles.css', 'app.js', 'index.html']) {
    const rawArtifact = fs.readFileSync(join(panelRoot, artifact), 'utf8');
    assert.equal(rawArtifact.includes('\r\n'), false, `${artifact} must normalize line endings to LF`);
  }
});

test('post-compaction context preserves static channels + checkpoint summary, capsule fits 100% without ellipsis, and .step-model-compact follows --accent-primary', async () => {
  const convId = '99999999-8888-4777-8666-555555555555';
  const preStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-11-18T03:00:00Z',
      finishedGeneratingAt: '2026-11-18T03:00:05Z',
      sourceTrajectoryStepInfo: { stepIndex: 10 },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M429',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '5400',
        cacheReadTokens: '270000',
        outputTokens: '1200',
      },
    },
  };
  const checkpointStep = {
    type: 'CORTEX_STEP_TYPE_CHECKPOINT',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-11-18T03:01:00Z',
      finishedGeneratingAt: '2026-11-18T03:01:06Z',
      sourceTrajectoryStepInfo: { stepIndex: 12 },
      modelUsage: {
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '5400',
        cacheReadTokens: '270000',
        outputTokens: '3800',
        thinkingOutputTokens: '800',
        responseOutputTokens: '3000',
      },
    },
  };
  const preGeneratorMetadata = [
    {
      stepIndices: [10],
      chatModel: {
        responseModel: 'gemini-4-carbon-high',
        modelDisplayName: 'Gemini 4 Carbon (High)',
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 275_400,
            maxContextTokens: 384_000,
            tokenBreakdown: {
              groups: [
                {
                  type: 'TOKEN_TYPE_SYSTEM_PROMPT',
                  numTokens: 16_000,
                  children: [
                    { name: 'identity', numTokens: 10_000 },
                    { name: 'skills', numTokens: 4_000 },
                    { name: 'user_rules', numTokens: 2_000 },
                  ],
                },
                {
                  type: 'TOKEN_TYPE_TOOLS',
                  numTokens: 10_000,
                  children: [
                    { name: 'run_command', numTokens: 8_000 },
                    { name: 'mcp_gradio_predict', numTokens: 2_000 },
                  ],
                },
                {
                  type: 'TOKEN_TYPE_CHAT_MESSAGES',
                  numTokens: 249_400,
                  children: [
                    { name: '1: USER_INPUT', numTokens: 49_400 },
                    { name: '2: PLANNER_RESPONSE', numTokens: 80_000 },
                    { name: '3: GENERIC', numTokens: 120_000 },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  ];

  const h = backendHarness({
    clock: () => Date.parse('2026-11-18T03:02:00Z'),
    summaries: {
      [convId]: {
        summary: 'Compaction test',
        stepCount: 2,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: '2026-11-18T03:01:06Z',
      },
    },
    trajectories: {
      [convId]: {
        numTotalSteps: 2,
        trajectory: {
          steps: [preStep, checkpointStep],
          generatorMetadata: preGeneratorMetadata,
        },
      },
    },
  });

  const payload = await h.buildTelemetryPayloadInternal(convId);
  const ctx = payload.activeConversation.context;

  // Static channels must survive compaction while old chat history resets and checkpoint summary is recorded
  assert.equal(ctx.systemPromptTokens, 10_000);
  assert.equal(ctx.skillsTokens, 4_000);
  assert.equal(ctx.userRulesTokens, 2_000);
  assert.equal(ctx.systemToolsTokens, 8_000);
  assert.equal(ctx.mcpToolsTokens, 2_000);
  assert.equal(ctx.checkpointTokens, 3_000, 'checkpoint summary uses responseTokens excluding thinkingTokens');
  assert.equal(ctx.userInputTokens, 0);
  assert.equal(ctx.assistantTokens, 0);
  assert.equal(ctx.toolResultsTokens, 0);
  assert.equal(ctx.subagentTokens, 0);
  assert.equal(ctx.totalTokens, 29_000, 'must not leak 275.4k pre-compaction input into post-compaction total');
  assert.equal(ctx.compactionLimitTokens, 384_000, 'inherits 384k custom context budget across compaction step');
  assert.equal(ctx.usedPct, 7.6);
  assert.equal(payload.conversations[0].contextUsedPct, 7.6, 'Multi-Session quick stats must also reflect post-compaction %');

  // Subsequent lightweight step without its own tokenBreakdown rolls forward cleanly on top of compacted baseline
  h.state.summaries[convId].stepCount = 3;
  h.state.summaries[convId].lastModifiedTime = '2026-11-18T03:02:10Z';
  h.state.trajectories[convId] = {
    numTotalSteps: 3,
    trajectory: {
      steps: [
        preStep,
        checkpointStep,
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            createdAt: '2026-11-18T03:02:05Z',
            finishedGeneratingAt: '2026-11-18T03:02:10Z',
            sourceTrajectoryStepInfo: { stepIndex: 14 },
            modelUsage: {
              model: 'MODEL_PLACEHOLDER_M429',
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              inputTokens: '1500',
              cacheReadTokens: '29000',
              outputTokens: '600',
            },
          },
        },
      ],
      generatorMetadata: preGeneratorMetadata,
    },
  };
  const payloadFollowup = await h.buildTelemetryPayloadInternal(convId, true);
  const ctx2 = payloadFollowup.activeConversation.context;
  assert.equal(ctx2.systemPromptTokens, 10_000);
  assert.equal(ctx2.checkpointTokens, 3_000);
  assert.equal(ctx2.userInputTokens, 1_500);
  assert.equal(ctx2.assistantTokens, 600);
  assert.equal(ctx2.totalTokens, 31_100);

  // Verify capsule 100% slot CSS, non-hardcoded compaction suffix color, and narrow-width top pill nav containment
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(stylesCss, /\.wm-ctx-seg\s*\{[^}]*width:\s*58px;/);
  assert.match(stylesCss, /\.wm-ctx-pct\s*\{[^}]*max-width:\s*none;[^}]*overflow:\s*visible;[^}]*text-overflow:\s*clip;/s);
  assert.match(stylesCss, /\.data-table\s+tbody\s+tr\.is-compaction\s*\{[^}]*var\(--accent-primary\)/);
  assert.doesNotMatch(stylesCss, /\.data-table\s+tbody\s+tr\.is-compaction\s*\{[^}]*--metric-info/);
  assert.match(stylesCss, /\.long-pill-nav\s*\{[^}]*container-type:\s*inline-size;[^}]*minmax\(0,\s*1fr\)[^}]*overflow:\s*hidden;/s);
  assert.match(stylesCss, /\.pill-tab\s*\{[^}]*min-width:\s*0;/s);
  assert.match(stylesCss, /@container\s*\(max-width:\s*30em\)\s*\{[\s\S]*?\.pill-tab-badge\s*\{\s*display:\s*none\s*!important;/);
});

test('P0 audit fixes: import isolation, dual-window stepRevision LRU, CORTEX_STEP_TYPE_FIND, SQLite helper, and header render purity', async () => {
  // 1. Static import isolation on main.mjs and bridge-daemon.mjs
  const mainSrc = fs.readFileSync(new URL('../main.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(
    mainSrc,
    /^import\s+[\s\S]*?from\s+['"]\.\/backend\/(?:api-actions|config)\.mjs['"]/m,
    'main.mjs must not statically import api-actions.mjs or config.mjs in the host parent process'
  );
  const daemonSrc = fs.readFileSync(new URL('../bridge-daemon.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(
    daemonSrc,
    /^import\s+[\s\S]*?from\s+['"]\.\/backend\/config\.mjs['"]/m,
    'bridge-daemon.mjs must not statically import config.mjs before --standalone env overrides'
  );

  // 2. Dual-window alternating stepDetails='display' stepRevision cache hit + rebuild invalidation
  const makeConv = (prompt) => ({
    trajectory: {
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          userInput: { userResponse: prompt },
          metadata: { createdAt: '2026-11-18T05:00:00Z' },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          plannerResponse: { response: 'done' },
          metadata: {
            createdAt: '2026-11-18T05:00:01Z',
            completedAt: '2026-11-18T05:00:02Z',
            modelUsage: {
              model: 'MODEL_PLACEHOLDER_M65',
              inputTokens: '1200',
              outputTokens: '60',
            },
          },
        },
      ],
    },
  });
  const cidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const cidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const h = backendHarness({
    summaries: {
      [cidA]: { summary: 'A', stepCount: 2, lastModifiedTime: '2026-11-18T05:00:02Z' },
      [cidB]: { summary: 'B', stepCount: 2, lastModifiedTime: '2026-11-18T05:00:03Z' },
    },
    trajectories: {
      [cidA]: makeConv('Prompt A'),
      [cidB]: makeConv('Prompt B'),
    },
  });

  const firstA = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: cidA, stepDetails: 'display', stepRevision: '' })).body
  );
  const firstB = JSON.parse(
    (await h.executeTelemetryAction({ conversationId: cidB, stepDetails: 'display', stepRevision: '' })).body
  );
  const secondA = JSON.parse(
    (await h.executeTelemetryAction({
      conversationId: cidA,
      stepDetails: 'display',
      stepRevision: firstA.stepRevision,
    })).body
  );
  const secondB = JSON.parse(
    (await h.executeTelemetryAction({
      conversationId: cidB,
      stepDetails: 'display',
      stepRevision: firstB.stepRevision,
    })).body
  );
  assert.equal(secondA.stepsUnchanged, true);
  assert.equal(secondB.stepsUnchanged, true);
  assert.equal(secondA.activeConversation.recentSteps, undefined);
  assert.equal(secondB.activeConversation.recentSteps, undefined);

  h.executeRebuildCacheAction();
  const afterRebuildA = JSON.parse(
    (await h.executeTelemetryAction({
      conversationId: cidA,
      stepDetails: 'display',
      stepRevision: firstA.stepRevision,
    })).body
  );
  assert.equal(afterRebuildA.stepsUnchanged, false);
  assert.equal(Array.isArray(afterRebuildA.activeConversation.recentSteps), true);

  // 3. CORTEX_STEP_TYPE_FIND live activity resolution
  const findAct = extractLiveActivity(
    [
      {
        type: 'CORTEX_STEP_TYPE_FIND',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        metadata: { createdAt: '2026-11-18T05:00:00Z' },
      },
    ],
    true
  );
  assert.equal(findAct?.label, '查找文件');

  // 4. SQLite busy helper reuse and pure header render
  const { setI18nLanguage } = await import('../src/i18n/index.js');
  setI18nLanguage('zh-CN');

  const cliStatusSrc = fs.readFileSync(new URL('../cli-statusline.mjs', import.meta.url), 'utf8');
  assert.match(cliStatusSrc, /\bwithReadOnlySqliteDb\b/);
  assert.doesNotMatch(cliStatusSrc, /\bnew\s+DatabaseSync\s*\(/);

  const headerSrc = fs.readFileSync(
    new URL('../src/components/layout/TopSessionHeader.js', import.meta.url),
    'utf8'
  );
  const renderBody = headerSrc.slice(
    headerSrc.indexOf('function renderHeaderState()'),
    headerSrc.indexOf('const unsubTelemetry =')
  );
  assert.doesNotMatch(renderBody, /\buiStore\.setState\b/);
});

test('P1 audit fixes: route single-source and pure frozen resolveScopedConversation', async () => {
  const { normalizeI18nLanguage } = await import('../src/i18n/index.js');
  const { resolveScopedConversation, isEquivalentTelemetry } = await import(
    '../src/store/telemetryStore.js'
  );
  const { BRIDGE_API_ROUTE_DEFS } = await import('../shared/window-bridge-protocol.mjs');

  assert.equal(normalizeI18nLanguage('system'), 'auto');
  assert.equal(typeof isEquivalentTelemetry, 'function');
  assert.equal(BRIDGE_API_ROUTE_DEFS.length, 17);
  assert.ok(BRIDGE_API_ROUTE_DEFS.some((r) => r.path === '/api/bridge/relaunch'));
  assert.ok(BRIDGE_API_ROUTE_DEFS.some((r) => r.path === '/api/export-file'));
  assert.ok(BRIDGE_API_ROUTE_DEFS.some((r) => r.path === '/api/reveal-file'));
  assert.ok(BRIDGE_API_ROUTE_DEFS.some((r) => r.path === '/api/host-perf/state'));
  assert.ok(BRIDGE_API_ROUTE_DEFS.some((r) => r.path === '/api/host-perf/snapshot'));
  assert.ok(BRIDGE_API_ROUTE_DEFS.some((r) => r.path === '/api/host-perf/config'));
  assert.equal(BRIDGE_API_ROUTE_DEFS.some((r) => r.path === '/api/host-i18n'), false);
  assert.equal(BRIDGE_API_ROUTE_DEFS.some((r) => r.path === '/api/accounts'), false);

  // 1. Pure resolveScopedConversation never mutates deeply frozen telemetry
  const deepFreeze = (obj) => {
    if (!obj || typeof obj !== 'object') return obj;
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
    return obj;
  };
  const frozenTelemetry = deepFreeze({
    activeConversation: {
      cascadeId: 'frozen-conv',
      hasSubagents: true,
      recentSteps: [{ stepIndex: 1, createdAtMs: 100 }],
      agents: [
        { agentId: 'main', isMain: true, index: 0 },
        { agentId: 'sub-1', isMain: false, index: 1, recentSteps: [{ stepIndex: 2, createdAtMs: 200 }] },
      ],
      aggregated: { activeAgentId: 'main' },
    },
  });
  const scoped = resolveScopedConversation(frozenTelemetry, 'all', 'auto', true);
  assert.equal(scoped.aggregated.recentSteps.length, 2);
  assert.equal(scoped.mainAgent.recentSteps.length, 1);

  const appJs = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.equal(appJs.includes('SettingsAccountTab.js'), false);
  assert.equal(appJs.includes('function renderQuotaRows('), false);
});

test('P2 audit fixes: standalone sqlite/proto-wire primitives, structured liveActivity/agent/media i18n, full en-US SVG charts, controlled LiveActivityWidget reuse, and shared Mock DOM', async () => {
  // 1. Standalone sqlite-client & proto-wire primitives (zero config/metrics imports)
  const sqliteClientSrc = fs.readFileSync(
    new URL('../backend/sqlite-client.mjs', import.meta.url),
    'utf8'
  );
  const protoWireSrc = fs.readFileSync(
    new URL('../backend/proto-wire.mjs', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(sqliteClientSrc, /config\.mjs|trajectory-metrics\.mjs/);
  assert.doesNotMatch(protoWireSrc, /config\.mjs|trajectory-metrics\.mjs/);

  const protoWire = await import('../backend/proto-wire.mjs');
  assert.equal(protoWire.unescapePbtxtString('\\344\\275\\240\\345\\245\\275'), '你好');
  const varState = { off: 0 };
  assert.equal(protoWire.readProtoVarint(new Uint8Array([0xac, 0x02]), varState), 300n);

  // 2. Bilingual dictionary 100% key parity
  const { I18N_MESSAGES_ZH_CN } = await import('../src/i18n/zh-CN.js');
  const { I18N_MESSAGES_EN_US } = await import('../src/i18n/en-US.js');
  const zhKeys = Object.keys(I18N_MESSAGES_ZH_CN).sort();
  const enKeys = Object.keys(I18N_MESSAGES_EN_US).sort();
  assert.deepEqual(enKeys, zhKeys);

  // 3. Structured liveActivity, agent badges/labels, turn media, and en-US SVG charts (zero Chinese leakage)
  const { createMockDom } = await import('./mock-dom.mjs');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document: mockDoc } = createMockDom();
  globalThis.document = mockDoc;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    document: mockDoc,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };

  try {
    const { setI18nLanguage } = await import('../src/i18n/index.js');
    const {
      formatAgentBadgeText,
      formatAgentLabel,
      formatLiveActivityDetail,
      formatLiveActivityLabel,
    } = await import('../src/core/formatters.js');
    const { formatTurnPromptText } = await import('../src/components/widgets/StepTableWidget.js');
    const { LiveActivityWidget } = await import('../src/components/widgets/LiveActivityWidget.js');
    const { buildCapsuleSlotContext } = await import('../src/components/widgets/CapsuleBarWidget.js');
    const { createTrendAreaChart } = await import('../src/components/charts/TrendAreaChart.js');

    const waitCmdAct = extractLiveActivity(
      [
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          plannerResponse: {
            toolCalls: [{ name: 'run_command', argumentsJson: '{"CommandLine":"npm test"}' }],
          },
        },
        { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING' },
      ],
      true
    );
    assert.equal(waitCmdAct?.actionKey, 'run_command');
    assert.equal(waitCmdAct?.waitingApproval, true);

    setI18nLanguage('en-US');
    assert.equal(formatLiveActivityLabel(waitCmdAct), 'Awaiting Approval · Run Command');
    assert.equal(
      formatLiveActivityDetail({ detailKey: 'compaction_resuming' }),
      'Compaction finished, resuming reasoning'
    );
    assert.equal(
      formatAgentBadgeText({ agentKind: 'side_question', agentOrdinal: 2 }),
      'Q2'
    );
    assert.equal(
      formatAgentLabel({ agentKind: 'subagent', agentOrdinal: 1, customRole: 'Auditor' }),
      'Subagent #1 · Auditor'
    );
    assert.equal(
      formatTurnPromptText('Check image', { hasMedia: true, mediaOnly: false }),
      'Check image [Media]'
    );
    assert.equal(formatTurnPromptText('', { hasMedia: true, mediaOnly: true }), '[Media Attachment]');

    // Controlled LiveActivityWidget auto-expands running subagents and renders session extras
    let selectedCid = '';
    const controlledLive = LiveActivityWidget({
      defaultExpandRunningSubs: true,
      showSessionExtras: true,
      onSelectSession: (cid) => {
        selectedCid = cid;
      },
    });
    controlledLive.refs.update({
      hostRouteConversationId: 'conv-en-ctrl',
      items: [
        {
          cascadeId: 'conv-en-ctrl',
          title: 'Controlled Multi Panel',
          isMainRunning: true,
          isRunning: true,
          latestTokPerSec: 82.4,
          contextUsedPct: 44,
          mainActivity: waitCmdAct,
          subagentCount: 1,
          runningSubagentCount: 1,
          subagents: [
            {
              cascadeId: 'sub-ctrl-1',
              index: 1,
              agentKind: 'subagent',
              agentOrdinal: 1,
              customRole: 'Verifier',
              isRunning: true,
              stepCount: 2,
              liveActivity: {
                phase: 'compacting',
                actionKey: 'compacting',
                detailKey: 'compaction_resuming',
                signature: 'cp:1',
              },
            },
          ],
        },
      ],
    });
    assert.equal(controlledLive.el.querySelector('.live-sub-list').hasAttribute('hidden'), false);
    assert.equal(controlledLive.el.querySelector('.wm-session-tag.is-here').hasAttribute('hidden'), false);
    assert.equal(controlledLive.el.querySelector('.wm-task-metrics').textContent, '82.4 t/s · 44%');
    assert.equal(/[\u4e00-\u9fff]/.test(controlledLive.el.textContent), false);
    controlledLive.el.querySelector('.live-task-title').onclick({});
    assert.equal(selectedCid, 'conv-en-ctrl');
    controlledLive.refs.stopLiveTicker();

    const trendChart = createTrendAreaChart();
    const hmSlots = Array.from({ length: 95 }, (_, i) => {
      const iso = new Date(Date.UTC(2026, 6, 1 + i)).toISOString().slice(0, 10);
      return { dateKey: iso, label: iso.slice(5), fullLabel: iso, tokens: (i + 1) * 500, calls: 2, costUsd: 0.02 };
    });
    trendChart.update(hmSlots);
    assert.equal(/[\u4e00-\u9fff]/.test(trendChart.el.textContent), false);
    trendChart.destroy();

    const slotCtx = buildCapsuleSlotContext(
      { activeConversation: { isRunning: true, stepCount: 2, latestTokPerSec: 64.5, context: { totalTokens: 64000, limitTokens: 256000 } } },
      {}
    );
    assert.equal(slotCtx.usedPct, 25);
    assert.equal(slotCtx.tps, 64.5);

    setI18nLanguage('zh-CN');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('5h quota cycle includes cycle-opening compaction CHECKPOINT and cross-boundary steps plus unattributed cold-boot cache entries', async () => {
  const nowMs = Date.now();
  const start5hMs = nowMs - 2 * 3600_000;
  const reset5hIso = new Date(start5hMs + 5 * 3600_000).toISOString();
  const resetWkIso = new Date(nowMs + 5 * 24 * 3600_000).toISOString();

  // 1. Old step from expired previous cycle (2.5h before start5hMs) -> must be excluded from 5h
  const oldCycleStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 1 },
      createdAt: new Date(start5hMs - 2.5 * 3600_000).toISOString(),
      completedAt: new Date(start5hMs - 2.5 * 3600_000 + 8_000).toISOString(),
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M429',
        inputTokens: '100000',
        cacheReadTokens: '0',
        outputTokens: '5000',
      },
    },
  };

  // 2. Untimed /compact CHECKPOINT started 70s BEFORE start5hMs that settled & opened the 5h bucket -> must be included!
  const compactOpeningStep = {
    type: 'CORTEX_STEP_TYPE_CHECKPOINT',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 2 },
      createdAt: new Date(start5hMs - 70_000).toISOString(),
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M429',
        inputTokens: '300000',
        cacheReadTokens: '0',
        outputTokens: '4000',
      },
    },
  };

  // 3. Normal step after compaction inside 5h window
  const postCompactStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 3 },
      createdAt: new Date(start5hMs + 120_000).toISOString(),
      completedAt: new Date(start5hMs + 135_000).toISOString(),
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M429',
        inputTokens: '6000',
        cacheReadTokens: '80000',
        outputTokens: '2000',
      },
    },
  };

  // 4. Cold-boot cached conversation initially saved with accountName: '' before email loaded -> included for Alice, while Bob stays excluded
  const coldBootStep = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: 1 },
      createdAt: new Date(start5hMs - 40_000).toISOString(),
      completedAt: new Date(start5hMs + 10_000).toISOString(),
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M429',
        inputTokens: '10000',
        cacheReadTokens: '0',
        outputTokens: '1000',
      },
    },
  };

  const h = backendHarness({
    cache: {
      'cold-boot-conv': {
        accountName: '',
        signature: 'v10-model-identity:cold',
        steps: extractModelSteps([coldBootStep]),
      },
      'bob-conv': {
        accountName: 'bob@example.com',
        signature: 'v10-model-identity:bob',
        steps: extractModelSteps([postCompactStep]),
      },
    },
    summaries: {
      'main-conv': { stepCount: 3, lastModifiedTime: new Date(nowMs - 10_000).toISOString(), status: 'IDLE' },
    },
    trajectories: {
      'main-conv': { trajectory: { steps: [oldCycleStep, compactOpeningStep, postCompactStep] } },
    },
  });

  const payload = await h.buildTelemetryPayloadInternal('main-conv', false, {
    range: 'custom',
    startMs: start5hMs - 100_000,
    endMs: nowMs + 60_000,
  });
  assert.equal(payload.quotas, undefined);
  assert.equal(payload.account, undefined);
  // Includes compactOpeningStep (304,000) + postCompactStep (88,000) + coldBootStep (11,000) + bob-conv (88,000) = 491,000 tokens (4 calls), excluding oldCycleStep
  assert.equal(payload.consumption.account.calls, 4);
  assert.equal(payload.consumption.account.totalTokens, 491_000);
});

test('i18n static t(...) key completeness guard, scopeAll formatters, and localized en-US trend/CSV date labels', async () => {
  const { I18N_MESSAGES_ZH_CN } = await import('../src/i18n/zh-CN.js');
  const { I18N_MESSAGES_EN_US } = await import('../src/i18n/en-US.js');
  const { setI18nLanguage } = await import('../src/i18n/index.js');
  const {
    formatAgentBadgeText,
    formatAgentLabel,
    formatTrendSlotFullLabel,
  } = await import('../src/core/formatters.js');
  const { createTrendAreaChart } = await import('../src/components/charts/TrendAreaChart.js');
  const { createMockDom } = await import('./mock-dom.mjs');

  // 1. Every static t('...') call across sidecars/panel/src/** resolves in both zh-CN and en-US
  const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
  const walkJs = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walkJs(p));
      else if (ent.name.endsWith('.js') || ent.name.endsWith('.mjs')) out.push(p);
    }
    return out;
  };
  const zhKeys = new Set(Object.keys(I18N_MESSAGES_ZH_CN));
  const enKeys = new Set(Object.keys(I18N_MESSAGES_EN_US));
  assert.deepEqual([...zhKeys].filter((k) => !enKeys.has(k)), []);
  assert.deepEqual([...enKeys].filter((k) => !zhKeys.has(k)), []);

  const missingKeys = [];
  for (const filePath of walkJs(srcRoot)) {
    const srcText = fs.readFileSync(filePath, 'utf8');
    const re = /(?<![.\w])t\(\s*(['"])([^'"]+)\1/g;
    let m;
    while ((m = re.exec(srcText)) !== null) {
      const k = m[2];
      if (!zhKeys.has(k) || !enKeys.has(k)) {
        missingKeys.push(`${filePath}:${k}`);
      }
    }
  }
  assert.deepEqual(missingKeys, []);

  // 2. agentKind === 'all' never leaks raw key strings
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    setI18nLanguage('zh-CN');
    assert.equal(formatAgentBadgeText({ agentKind: 'all' }), '全');
    assert.equal(formatAgentLabel({ agentKind: 'all' }), '全部代理');

    setI18nLanguage('en-US');
    assert.equal(formatAgentBadgeText({ agentKind: 'all' }), 'All');
    assert.equal(formatAgentLabel({ agentKind: 'all' }), 'All Agents');

    // 3. TrendAreaChart tooltip + X-axis tick title & CSV export localize dates in en-US without hardcoded Chinese
    const localStart = new Date(new Date().getFullYear(), 10, 24, 10, 0, 0, 0).getTime();
    const localEnd = localStart + 3600_000;
    const hourlySlot = {
      index: 0,
      startMs: localStart,
      endMs: localEnd,
      granularity: 'hour',
      label: '10:00',
      fullLabel: '11月24日 10:00 - 11:00',
      tokens: 12_000,
      inputTokens: 8_000,
      cacheReadTokens: 3_000,
      outputTokens: 1_000,
      costUsd: 0.05,
      calls: 2,
    };
    const dailySlot = {
      index: 0,
      startMs: new Date(2025, 10, 24, 0, 0, 0, 0).getTime(),
      endMs: new Date(2025, 10, 25, 0, 0, 0, 0).getTime(),
      granularity: 'day',
      label: '11/24',
      fullLabel: '2025年11月24日 (周一)',
      tokens: 25_000,
      calls: 4,
      costUsd: 0.12,
    };

    assert.equal(formatTrendSlotFullLabel(hourlySlot, { locale: 'en-US' }), 'Nov 24, 10:00 - 11:00');
    assert.equal(formatTrendSlotFullLabel(hourlySlot, { locale: 'zh-CN' }), '11月24日 10:00 - 11:00');
    assert.equal(formatTrendSlotFullLabel(dailySlot, { locale: 'en-US' }), 'Nov 24, 2025 (Mon)');
    assert.equal(formatTrendSlotFullLabel(dailySlot, { locale: 'zh-CN' }), '2025年11月24日 (周一)');

    const chart = createTrendAreaChart();
    setI18nLanguage('en-US');
    chart.update([hourlySlot, { ...hourlySlot, index: 1, startMs: localEnd, endMs: localEnd + 3600_000, label: '11:00', fullLabel: '11月24日 11:00 - 12:00' }]);
    const enTicks = chart.el.querySelectorAll('.trend-x-tick');
    assert.equal(enTicks[0].getAttribute('title'), 'Nov 24, 10:00 - 11:00');
    enTicks[0].onclick?.();
    assert.match(chart.el.textContent, /Nov 24, 10:00 - 11:00/);
    assert.doesNotMatch(chart.el.textContent, /11月24日/);

    setI18nLanguage('zh-CN');
    chart.update([hourlySlot, { ...hourlySlot, index: 1, startMs: localEnd, endMs: localEnd + 3600_000, label: '11:00', fullLabel: '11月24日 11:00 - 12:00' }]);
    const zhTicks = chart.el.querySelectorAll('.trend-x-tick');
    assert.equal(zhTicks[0].getAttribute('title'), '11月24日 10:00 - 11:00');
    chart.destroy();

  } finally {
    setI18nLanguage('zh-CN');
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('xlsxBuilder enforces 32,767 UTF-16 cell limit without splitting surrogate pairs or emitting lone surrogates', async () => {
  const { buildXlsxWorkbookBytes, MAX_EXCEL_CELL_CHARS } = await import('../src/core/xlsxBuilder.js');
  assert.equal(MAX_EXCEL_CELL_CHARS, 32767);

  // Place an emoji ('😀' = \uD83D\uDE00, 2 UTF-16 code units) straddling index 32765..32766
  const boundaryEmojiText = `${'A'.repeat(32765)}😀${'B'.repeat(500)}`;
  const loneSurrogateText = `ok\uD800mid\uDC00end`;
  const bytes = buildXlsxWorkbookBytes([
    {
      name: 'OverflowGuard',
      columns: [{ header: 'TextCol', type: 'text' }],
      rows: [[boundaryEmojiText], [loneSurrogateText]],
    },
  ]);

  const rawArchiveStr = Buffer.from(bytes).toString('utf8');
  const cellMatches = [...rawArchiveStr.matchAll(/<c r="A[23]"[^>]*><is><t[^>]*>([\s\S]*?)<\/t><\/is><\/c>/g)];
  assert.equal(cellMatches.length, 2);

  const cellA2 = cellMatches[0][1];
  assert.ok(
    cellA2.length <= MAX_EXCEL_CELL_CHARS,
    `Expected <= 32767 UTF-16 code units, got ${cellA2.length}`
  );
  assert.equal(cellA2.length, 32766, 'Backs off by 1 code unit before emoji high surrogate + ellipsis');
  assert.ok(cellA2.endsWith('…'));
  assert.equal(/[\uD800-\uDFFF]/.test(cellA2), false, 'No split surrogate code unit remains');

  const cellA3 = cellMatches[1][1];
  assert.equal(cellA3, 'ok\uFFFDmid\uFFFDend');
});

test('ConsumptionView and TrendAreaChart patch text DOM nodes in-place without opacity flicker classes on date range switches', async () => {
  const consCss = fs.readFileSync(
    fileURLToPath(new URL('../src/styles/views-consumption.css', import.meta.url)),
    'utf8'
  );
  for (const bannedToken of [
    'is-range-switching',
    'is-tab-entering',
    'is-switching',
    'is-stage-entering',
    'anim-cons-content-switch',
    'anim-cons-axis-fade',
    'anim-cons-stage-in',
  ]) {
    assert.equal(
      consCss.includes(bannedToken),
      false,
      `Expected views-consumption.css not to contain text-opacity flicker rule "${bannedToken}"`
    );
  }

  const { createMockDom } = await import('./mock-dom.mjs');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
    getComputedStyle: () => ({ overflow: 'visible', overflowX: 'visible', overflowY: 'visible' }),
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (cb) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
  };

  try {
    const { ConsumptionView } = await import('../src/views/ConsumptionView.js');
    const { telemetryStore } = await import('../src/store/telemetryStore.js');
    const { uiStore } = await import('../src/store/uiStore.js');
    const prevTelState = { ...telemetryStore.getState() };
    const prevUiState = { ...uiStore.getState() };

    uiStore.setState(
      { activeView: 'consumption', monitorVisible: true, settingsOpen: false },
      { sync: true }
    );
    const view = ConsumptionView();
    document.body.appendChild(view.el);

    const makeRangePayload = (rangeKey, tokBase, labels) => ({
      settings: { modelDisplayMode: 'short', showUpstreamModel: false, orchestratorIdMode: 'label' },
      consumption: {
        revision: 0,
        selectedRange: {
          key: rangeKey,
          label: rangeKey,
          startMs: 1_760_000_000_000,
          endMs: 1_760_086_400_000,
        },
        account: {
          totalTokens: tokBase,
          inputTokens: Math.round(tokBase * 0.2),
          cacheReadTokens: Math.round(tokBase * 0.7),
          outputTokens: Math.round(tokBase * 0.1),
          responseTokens: Math.round(tokBase * 0.07),
          thinkingTokens: Math.round(tokBase * 0.03),
          calls: 12,
          costUsd: 1.25,
          savedCostUsd: 0.85,
          cacheHitPct: 77.8,
        },
        trendSeries: labels.map((lbl, idx) => ({
          index: idx,
          startMs: 1_760_000_000_000 + idx * 3_600_000,
          endMs: 1_760_000_000_000 + (idx + 1) * 3_600_000,
          granularity: labels.length > 90 ? 'day' : 'hour',
          label: lbl,
          fullLabel: lbl,
          tokens: 1_000 * (idx + 1),
          calls: 1,
          costUsd: 0.05,
        })),
        sourcesBreakdown: [
          {
            name: 'antigravity',
            label: 'Antigravity IDE',
            totalTokens: tokBase,
            calls: 12,
            costUsd: 1.25,
          },
        ],
        topConversations: [],
        topWorkspaces: [],
      },
      modelBreakdown: [
        {
          label: 'Claude Opus 4.6',
          shortName: 'Claude Opus 4.6',
          totalTokens: tokBase,
          inputTokens: Math.round(tokBase * 0.2),
          cacheReadTokens: Math.round(tokBase * 0.7),
          responseTokens: Math.round(tokBase * 0.07),
          thinkingTokens: Math.round(tokBase * 0.03),
          outputTokens: Math.round(tokBase * 0.1),
          calls: 12,
          costUsd: 1.25,
        },
      ],
    });

    telemetryStore.setState(
      {
        selectedTimeRange: 'today',
        telemetry: makeRangePayload('today', 100_000, ['00:00', '06:00', '12:00', '18:00']),
      },
      { sync: true }
    );

    const matrixEl = view.el.querySelector('.cons-unified-matrix');
    const heroNumEl = view.el.querySelector('.cons-hero-num');
    const modelRowEl = view.el.querySelector('.cons-model-tr');
    const modelTitleEl = modelRowEl.querySelector('.col-model');
    assert.equal(view.el.querySelector('.cons-source-row'), null);
    const xAxisEl = view.el.querySelector('.trend-x-axis');
    const initialTicks = xAxisEl.querySelectorAll('.trend-x-tick');
    assert.equal(initialTicks.length, 4);

    // Switch to 7d: same model, updated numbers & tick labels -> all DOM nodes reused in-place, zero opacity flicker classes
    telemetryStore.setState(
      {
        selectedTimeRange: '7d',
        telemetry: makeRangePayload('7d', 450_000, ['11/18', '11/20', '11/22', '11/24']),
      },
      { sync: true }
    );

    assert.equal(view.el.querySelector('.cons-hero-num'), heroNumEl, 'Hero token element persists');
    assert.equal(view.el.querySelector('.cons-model-tr'), modelRowEl, 'Model row element persists');
    assert.equal(
      view.el.querySelector('.cons-model-tr .col-model'),
      modelTitleEl,
      'Model title cell persists'
    );

    const nextTicks = xAxisEl.querySelectorAll('.trend-x-tick');
    assert.equal(nextTicks.length, 4);
    for (let i = 0; i < 4; i++) {
      assert.equal(nextTicks[i], initialTicks[i], `Trend X-axis tick #${i} reused in-place`);
    }
    assert.equal(nextTicks[0].textContent, '11/18');

    for (const cls of ['is-range-switching', 'is-tab-entering', 'is-switching', 'is-stage-entering']) {
      assert.equal(matrixEl.classList.contains(cls), false);
      assert.equal(modelRowEl.parentNode.classList.contains(cls), false);
      assert.equal(xAxisEl.classList.contains(cls), false);
    }

    // Switch to >90d heatmap and update counts -> month labels and grid cells reuse pooled nodes in-place
    const hmLabelsA = Array.from({ length: 95 }, (_, idx) => `08/${String((idx % 28) + 1).padStart(2, '0')}`);
    telemetryStore.setState(
      {
        selectedTimeRange: 'all',
        telemetry: makeRangePayload('all', 900_000, hmLabelsA),
      },
      { sync: true }
    );
    const hmGridEl = view.el.querySelector('.trend-hm-grid');
    const firstGridCells = [...hmGridEl.children];
    assert.ok(firstGridCells.length >= 95);

    telemetryStore.setState(
      {
        selectedTimeRange: 'all',
        telemetry: makeRangePayload('all', 950_000, hmLabelsA),
      },
      { sync: true }
    );
    const secondGridCells = [...hmGridEl.children];
    assert.equal(secondGridCells.length, firstGridCells.length);
    assert.equal(secondGridCells[10], firstGridCells[10], 'Heatmap cell DOM node reused in-place');

    telemetryStore.setState(
      {
        selectedTimeRange: 'today',
        telemetry: makeRangePayload('today', 100_000, ['00:00', '06:00', '12:00', '18:00']),
      },
      { sync: true }
    );
    assert.equal(view.refs.cyclePoolSelect, undefined);

    view.destroy();
    telemetryStore.setState(prevTelState, { sync: true });
    uiStore.setState(prevUiState, { sync: true });
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
