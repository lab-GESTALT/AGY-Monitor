import test from 'node:test';
import assert from 'node:assert/strict';
import { isEquivalentTelemetry } from '../src/store/telemetryStore.js';
import {
  estimateImageGenStepUsage,
  extractModelSteps,
  normalizeCachedStep,
  MODEL_IDENTITY_VERSION,
} from '../trajectory-metrics.mjs';
import {
  formatLiveActivityLabel,
  formatUsd,
  mergeModelsByDisplayName,
  resolveModelDisplayInfo,
} from '../src/core/formatters.js';
import { buildStepsMarkdownReport } from '../src/core/reportExporter.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';
import { backendHarness } from './backend-harness.mjs';

const FLASH = 'MODEL_PLACEHOLDER_M318', ARGON = 'MODEL_PLACEHOLDER_M418';
const PROMO_CLOCK_MS = Date.parse('2026-11-17T12:00:20Z');
const createdAtMs = PROMO_CLOCK_MS - 20_000;
function step(index, model, checkpoint = false) {
  return { type: checkpoint ? 'CORTEX_STEP_TYPE_CHECKPOINT' : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE', metadata: {
      sourceTrajectoryStepInfo: { stepIndex: index },
      createdAt: new Date(createdAtMs).toISOString(), completedAt: new Date(createdAtMs + 10_000).toISOString(),
      modelUsage: { ...(model === undefined ? {} : { model }), apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '1000', cacheReadTokens: '9000', outputTokens: '1000' },
    } };
}
async function payload(steps, options = {}) {
  return backendHarness({ clock: () => PROMO_CLOCK_MS, summaries: { test: { stepCount: steps.length } },
    trajectories: { test: { trajectory: { steps } } }, ...options }).buildTelemetryPayloadInternal('test');
}

test('missing checkpoint identity infers model and pricing from neighbouring steps', async () => {
  const rows = [step(209, FLASH), step(211, undefined, true), step(212, FLASH)];
  const raw = {
    trajectory: {
      steps: rows,
      generatorMetadata: [
        { stepIndices: [209], chatModel: { model: FLASH, responseModel: 'gemini-3.8-flash-n', timeToFirstToken: '0s' } },
        { stepIndices: [211], chatModel: { timeToFirstToken: '0s' } },
        { stepIndices: [212], chatModel: { model: FLASH, responseModel: 'gemini-3.8-flash-n', timeToFirstToken: '0s' } },
      ],
    },
  };
  const p = await payload(rows, { trajectories: { test: raw } });
  const cp = p.activeConversation.recentSteps.find(s => s.stepIndex === 211);
  assert.equal(cp.modelKey, FLASH);
  assert.equal(cp.modelSource, 'inferred_compaction');
  assert.equal(cp.modelShort, 'flash-3.8-high·压缩');
  assert.equal(cp.responseModel, 'gemini-3.8-flash-n');
  assert.equal(cp.modelUpstream, 'gemini-3.8-flash-n·压缩');
  assert.equal(cp.costUsd, 0.0052);
  assert.equal(cp.inCostUsd, 0.0008);
  assert.equal(cp.contextTokens, 11000);
  assert.equal(cp.tokPerSec, 100);
  assert.equal(p.activeConversation.speedSummary.sampleCount, 2);
  assert.equal(p.consumption.account.totalTokens, 33000);
  assert.equal(p.consumption.account.unpricedCalls, 0);
  assert.equal(p.modelBreakdown.find(m => m.shortName === 'flash-3.8-high').calls, 3);
  assert(!p.modelBreakdown.some(m => /argon/i.test(m.label)));
});

test('isolated checkpoint without known neighbours stays unknown; its token totals survive', async () => {
  const rows = [step(211, undefined, true)];
  const p = await payload(rows);
  const cp = p.activeConversation.recentSteps.find(s => s.stepIndex === 211);
  assert.equal(cp.modelKey, 'unknown'); assert.equal(cp.modelShort, '模型未知·压缩');
  assert.equal(cp.costUsd, null); assert.equal(cp.inCostUsd, null);
  assert.equal(cp.contextTokens, 11000); assert.equal(cp.tokPerSec, null);
  assert.equal(cp.selectedSpeedReason, 'missing_ttft');
  assert.equal(p.activeConversation.speedSummary.sampleCount, 0);
  assert.equal(p.consumption.account.totalTokens, 11000);
  assert.equal(p.consumption.account.unpricedCalls, 1);
  assert.equal(p.modelBreakdown.find(m => m.label === '模型未知').unpricedCalls, 1);
  assert.equal(p.consumption.trendSeries.reduce((n,s) => n+(s.unpricedCalls || 0),0), 1);
  assert.equal(p.consumption.sourcesBreakdown[0].unpricedCalls, 1);
});

test('checkpoint can explicitly use a different model; no neighbour-based overwrite', async () => {
  const p = await payload([step(209, FLASH), step(211, ARGON, true), step(212, FLASH)]);
  const cp = p.activeConversation.recentSteps.find(s => s.stepIndex === 211);
  assert.equal(cp.modelShort, 'argon·压缩'); assert.equal(cp.modelSource, 'usage.model');
  assert.equal(cp.costUsd, 0.0129); assert.equal(p.consumption.account.unpricedCalls, 0);
});

test('ordinary calls with missing model are unknown too', () => {
  const [s] = extractModelSteps([step(1)]);
  assert.equal(s.modelKey, 'unknown'); assert.equal(s.modelSource, 'unavailable');
  assert.equal(s.totalTokPerSec, null);
});

test('retry usage preserves its own model and counters', () => {
  const row = step(211, FLASH, true);
  row.metadata.retryInfos = [{ usage: row.metadata.modelUsage }]; delete row.metadata.modelUsage;
  const [s] = extractModelSteps([row]);
  assert.equal(s.modelKey, FLASH); assert.equal(s.inputTokens, 1000);
});

test('matching generator usage supplies model and wins over requested generator model', () => {
  const [s] = extractModelSteps([step(211)], [{stepIndices: [211], chatModel: {
    usage: { model: FLASH }, model: ARGON,
  }}]);
  assert.equal(s.modelKey, FLASH); assert.equal(s.modelSource, 'chat.usage.model');
});

test('unrelated generator metadata never supplies the missing model', () => {
  const [s] = extractModelSteps([step(211)], [{stepIndices: [0], chatModel: {model: FLASH}}]);
  assert.equal(s.modelKey, 'unknown');
});

test('unspecified enum values fall through to actual step model evidence', () => {
  for (const missing of ['', ' ', 'unknown', 'MODEL_UNSPECIFIED', 'MODEL_UNKNOWN', '0', 0, null]) {
    const row = step(211, missing); row.metadata.generatorModel = FLASH;
    const [s] = extractModelSteps([row]); assert.equal(s.modelKey, FLASH);
  }
});

test('response model and display name are preserved when enum model is absent', async () => {
  const row = step(211);
  const raw = {trajectory: { steps: [row], generatorMetadata: [{stepIndices:[211],chatModel:{
    responseModel:'gemini-3.8-flash-high',modelDisplayName:'Gemini 3.8 Flash (High)',
  }}]}};
  const p = await payload([], {trajectories: {test:raw}});
  assert.equal(p.activeConversation.activeModelShort,'flash-3.8-high');
});

test('upstream responseModel is preserved alongside placeholder modelKey for StepsDetailView', async () => {
  const row = step(211, FLASH);
  const raw = {trajectory: { steps: [row], generatorMetadata: [{stepIndices:[211],chatModel:{
    model: FLASH,
    responseModel: 'gemini-3.8-flash-n',
  }}]}};
  const p = await payload([], {trajectories: {test:raw}});
  const st = p.activeConversation.recentSteps[0];
  assert.equal(st.modelKey, FLASH);
  assert.equal(st.modelShort, 'flash-3.8-high');
  assert.equal(st.responseModel, 'gemini-3.8-flash-n');
  assert.equal(st.modelUpstream, 'gemini-3.8-flash-n');
  assert.equal(p.modelBreakdown[0].upstreamName, 'gemini-3.8-flash-n');
});

test('server model catalog overrides static placeholder mapping', () => {
  const {resolveModelInfo} = backendHarness({ clock: () => PROMO_CLOCK_MS });
  const result = resolveModelInfo(ARGON, new Map([[ARGON, {modelId:'gemini-3.8-flash-high', label:'Gemini 3.8 Flash (High)'}]]));
  assert.equal(result.shortName,'flash-3.8-high'); assert.equal(result.pricing.input,0.75);
});

test('uncatalogued model keeps identity and does not borrow another model price', async () => {
  const p = await payload([step(211, 'MODEL_PLACEHOLDER_M999')]);
  assert.equal(p.activeConversation.activeModelShort,'MODEL_PLACEHOLDER_M999');
  assert.equal(p.activeConversation.latestStepCostUsd,null);
  assert.equal(p.consumption.account.unpricedCalls,1);
});

test('old ambiguous Argon cache is persisted as unresolved while retaining modern measurements', async () => {
  const original = extractModelSteps(
    [step(211, ARGON, true)],
    [{ stepIndices: [211], chatModel: { timeToFirstToken: '0s' } }]
  )[0];
  delete original.modelIdentityVersion; delete original.modelSource;
  const old = {signature:'v9-unified-throughput:old',steps:[original]};
  const h = backendHarness({cache:{test:old},trajectories:{test:new Error('offline')}});
  const p = await h.buildTelemetryPayloadInternal('test');
  const s = p.activeConversation.recentSteps[0];
  assert.equal(s.modelKey,'unknown'); assert.equal(s.legacyModelKey,ARGON);
  assert.equal(s.modelSource,'legacy_unverified'); assert.equal(s.totalTokPerSec,100);
  assert.equal(p.consumption.account.totalTokens,11000);
  assert.equal(p.consumption.account.unpricedCalls,1);
  assert.equal(h.state.saves.length,1);
  await h.buildTelemetryPayloadInternal('test');
  assert.equal(h.state.saves.length,1,'do not rewrite identical migrated cache every poll');
  h.state.trajectories.test = {trajectory:{steps:[step(211,FLASH,true)]}};
  const restored = await h.buildTelemetryPayloadInternal('test', true);
  assert.equal(restored.activeConversation.activeModelShort,'flash-3.8-high·压缩');
  assert.equal(restored.consumption.account.unpricedCalls,0);
});

test('explicit historical models and verified real Argon identities survive cache load', () => {
  const known = extractModelSteps([step(211, ARGON)])[0];
  assert.equal(normalizeCachedStep(known).modelKey,ARGON);
  const flash = {...known,modelKey:FLASH}; delete flash.modelIdentityVersion;
  assert.equal(normalizeCachedStep(flash).modelKey,FLASH);
  assert.equal(normalizeCachedStep(flash).modelIdentityVersion, MODEL_IDENTITY_VERSION);
});

test('empty session does not invent an Argon model or expose quota telemetry', async () => {
  const p = await backendHarness().buildTelemetryPayloadInternal('test');
  assert.equal(p.activeConversation.activeModelShort,'模型未知');
  assert.equal(p.quotas,undefined); assert.equal(p.account,undefined);
});

test('unknown single-step cost renders as pending while aggregate subtotals omit pending suffix', (t) => {
  const prevLocale = i18nStore.getState().locale;
  setI18nLanguage('zh-CN');
  t.after(() => setI18nLanguage(prevLocale));
  assert.equal(formatUsd(null),'待定'); assert.equal(formatUsd(0),'$0.00');
  assert.equal(formatUsd(0.1,{unpricedCalls:1}),'$0.10');
});

test('unpriced steps remain tracked in local consumption without quota fields', async () => {
  const p = await payload([step(211)]);
  assert.equal(p.consumption.account.unpricedCalls, 1);
  assert.equal(p.quotas, undefined); assert.equal(p.account, undefined);
});

test('frontend considers a model-only correction a real telemetry update', () => {
  const a={activeConversation:{recentSteps:[{modelKey:'unknown',modelShort:'模型未知',costUsd:null}]}};
  const b=structuredClone(a); b.activeConversation.recentSteps[0].modelShort='new-model';
  assert.equal(isEquivalentTelemetry(a,b),false); assert.equal(isEquivalentTelemetry(a,structuredClone(a)),true);
});

const ORCH_CARBON = 'MODEL_PLACEHOLDER_M667';
const ORCH_ARGON = 'MODEL_PLACEHOLDER_M681';
const ORCH_NEON = 'MODEL_PLACEHOLDER_M537';
const ORCH_EXEC_HYDROGEN = 'MODEL_PLACEHOLDER_M669';

test('Orchestrator (Carbon) direct/planning and inferred compaction steps resolve to orch-carbon and annotate upstream ID', async () => {
  const rows = [step(1, ORCH_CARBON), step(2, undefined, true), step(3, ORCH_CARBON)];
  const raw = {
    trajectory: {
      steps: rows,
      generatorMetadata: [
        {
          stepIndices: [1],
          chatModel: {
            model: ORCH_CARBON,
            responseModel: 'gemini-pro-orchestrator',
            modelDisplayName: 'Orchestrator (Carbon)',
          },
          plannerConfig: {
            planModel: ORCH_CARBON,
            modelName: 'gemini-pro-orchestrator',
            planExecuteConfig: { executionModel: ORCH_EXEC_HYDROGEN },
          },
        },
        {
          stepIndices: [3],
          chatModel: {
            model: ORCH_CARBON,
            responseModel: 'gemini-pro-orchestrator',
            modelDisplayName: 'Orchestrator (Carbon)',
          },
        },
      ],
    },
  };
  const p = await payload(rows, { trajectories: { test: raw } });
  const s1 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const cp = p.activeConversation.recentSteps.find((s) => s.stepIndex === 2);

  assert.equal(s1.modelShort, 'orch-carbon');
  assert.equal(s1.modelUpstream, 'gemini-pro-orchestrator (carbon)');
  assert.equal(s1.costUsd, 0.0129);
  assert.equal(cp.modelKey, ORCH_CARBON);
  assert.equal(cp.modelSource, 'inferred_compaction');
  assert.equal(cp.modelShort, 'orch-carbon·压缩');
  assert.equal(cp.modelUpstream, 'gemini-pro-orchestrator (carbon)·压缩');
  assert.equal(p.activeConversation.activeModelShort, 'orch-carbon');
  assert.equal(p.activeConversation.activeModelUpstream, 'gemini-pro-orchestrator (carbon)');
  assert.equal(p.consumption.account.unpricedCalls, 0);
  assert.equal(p.modelBreakdown.length, 1);
  assert.equal(p.modelBreakdown[0].label, 'Orchestrator (Carbon)');
  assert.equal(p.modelBreakdown[0].upstreamName, 'gemini-pro-orchestrator (carbon)');
  assert.equal(p.modelBreakdown[0].calls, 3);
});

test('Orchestrator (Argon) resolves to orch-argon, annotates upstream ID, and is not misclassified as Carbon', async () => {
  const h = backendHarness({
    clock: () => PROMO_CLOCK_MS,
    summaries: { test: { stepCount: 1 } },
    trajectories: {
      test: {
        trajectory: {
          steps: [step(1, ORCH_ARGON)],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: ORCH_ARGON,
                responseModel: 'gemini-pro-orchestrator-argon',
                modelDisplayName: 'Orchestrator (Argon)',
              },
            },
          ],
        },
      },
    },
  });

  const p = await h.buildTelemetryPayloadInternal('test');
  const s1 = p.activeConversation.recentSteps[0];
  assert.equal(s1.modelShort, 'orch-argon');
  assert.equal(s1.modelUpstream, 'gemini-pro-orchestrator-argon (argon)');
  assert.equal(s1.costUsd, 0.0129);
  assert.equal(p.modelBreakdown[0].label, 'Orchestrator (Argon)');
  assert.equal(p.modelBreakdown[0].upstreamName, 'gemini-pro-orchestrator-argon (argon)');
  assert.equal(h.isArgonModelIdentifier(ORCH_ARGON, 'gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'), true);
  assert.equal(h.isCarbonModelIdentifier(ORCH_ARGON, 'gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'), false);
});

test('Orchestrator (Neon) resolves to orch-neon, annotates upstream ID, uses Neon pricing, and is not misclassified as Carbon', async () => {
  const rows = [step(1, ORCH_NEON), step(2, ORCH_EXEC_HYDROGEN)];
  const h = backendHarness({
    clock: () => PROMO_CLOCK_MS,
    summaries: { test: { stepCount: 2 } },
    trajectories: {
      test: {
        trajectory: {
          steps: rows,
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: ORCH_NEON,
                responseModel: 'gemini-pro-orchestrator-neon',
                modelDisplayName: 'Orchestrator (Neon)',
              },
              plannerConfig: {
                planModel: ORCH_NEON,
                modelName: 'gemini-pro-orchestrator-neon',
                planExecuteConfig: { executionModel: ORCH_EXEC_HYDROGEN },
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: ORCH_EXEC_HYDROGEN,
                responseModel: 'gemini-flash-worker-agy',
                modelDisplayName: 'Gemini Flash',
              },
            },
          ],
        },
      },
    },
  });

  const p = await h.buildTelemetryPayloadInternal('test');
  const s1 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const s2 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  assert.equal(s1.modelShort, 'orch-neon');
  assert.equal(s1.modelLabel, 'Orchestrator (Neon)');
  assert.equal(s1.modelUpstream, 'gemini-pro-orchestrator-neon (neon)');
  // step() fixture: 1000 input ($3/M = 0.003) + 9000 cache ($0.15/M = 0.00135) + 1000 output ($15/M = 0.015) = 0.01935 -> 0.0193 (4-decimal payload rounding)
  assert.equal(s1.costUsd, 0.0193);
  assert.equal(s2.modelShort, 'hydrogen');
  assert.equal(s2.modelLabel, 'Orchestrator Worker (Hydrogen)');
  assert.equal(s2.modelUpstream, 'gemini-flash-worker-agy (hydrogen)');

  const neonRow = p.modelBreakdown.find((m) => m.label === 'Orchestrator (Neon)');
  assert.ok(neonRow, 'modelBreakdown keeps Orchestrator (Neon) separate');
  assert.equal(neonRow.upstreamName, 'gemini-pro-orchestrator-neon (neon)');
  assert.equal(h.isNeonModelIdentifier(ORCH_NEON, 'gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'), true);
  assert.equal(h.isCarbonModelIdentifier(ORCH_NEON, 'gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'), false);
  assert.equal(h.isCarbonModelIdentifier(ORCH_NEON, 'gemini-pro-orchestrator', 'Orchestrator (Neon)'), false);
  assert.equal(h.isArgonModelIdentifier(ORCH_NEON, 'gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'), false);

  // Pure placeholder lookup without modelDisplayName / responseModel
  const neonOrchInfo = h.resolveModelInfo(ORCH_NEON);
  assert.equal(neonOrchInfo.shortName, 'orch-neon');
  assert.equal(neonOrchInfo.label, 'Orchestrator (Neon)');
  assert.equal(neonOrchInfo.pricing.input, 3.0);
  assert.equal(neonOrchInfo.pricing.output, 15.0);

  const neonXhighInfo = h.resolveModelInfo('MODEL_PLACEHOLDER_M535');
  assert.equal(neonXhighInfo.shortName, 'neon-xhigh');
  assert.equal(neonXhighInfo.baseLabel, 'Gemini Neon');
  assert.equal(neonXhighInfo.pricing.input, 3.0);
  assert.equal(neonXhighInfo.pricing.output, 15.0);
});

test('future uncatalogued Orchestrator variants never fall back to Carbon identity, pricing, or display', async () => {
  const FUTURE_ORCH_1 = 'MODEL_PLACEHOLDER_M991';
  const FUTURE_ORCH_2 = 'MODEL_PLACEHOLDER_M992';
  const rows = [step(1, FUTURE_ORCH_1), step(2, FUTURE_ORCH_2)];
  const h = backendHarness({
    clock: () => PROMO_CLOCK_MS,
    summaries: { test: { stepCount: 2 } },
    trajectories: {
      test: {
        trajectory: {
          steps: rows,
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: FUTURE_ORCH_1,
                responseModel: 'gemini-pro-orchestrator-xenon',
                modelDisplayName: 'Orchestrator (Xenon)',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: FUTURE_ORCH_2,
                responseModel: 'gemini-pro-orchestrator',
                modelDisplayName: 'Orchestrator (Helium)',
              },
            },
          ],
        },
      },
    },
  });

  const p = await h.buildTelemetryPayloadInternal('test');
  const s1 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const s2 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 2);

  // Neither future variant may be misclassified as Carbon, given Carbon pricing, or stamped (carbon-4)
  assert.equal(h.isCarbonModelIdentifier(FUTURE_ORCH_1, 'gemini-pro-orchestrator-xenon', 'Orchestrator (Xenon)'), false);
  assert.equal(h.isCarbonModelIdentifier(FUTURE_ORCH_2, 'gemini-pro-orchestrator', 'Orchestrator (Helium)'), false);
  assert.equal(s1.costUsd, null);
  assert.equal(s2.costUsd, null);
  assert.equal(s1.modelUpstream, 'gemini-pro-orchestrator-xenon');
  assert.equal(s2.modelUpstream, 'gemini-pro-orchestrator');
  assert.notEqual(s1.modelShort, 'orch-carbon');
  assert.notEqual(s2.modelShort, 'orch-carbon');

  // Frontend dynamically renders orchestrator-<variant> without silently falling back to orchestrator-carbon
  assert.equal(resolveModelDisplayInfo(s1, { orchestratorIdMode: 'compact' }).text, 'orchestrator-xenon');
  assert.equal(resolveModelDisplayInfo(s1, { orchestratorIdMode: 'full' }).text, 'gemini-pro-orchestrator-xenon');
  assert.equal(resolveModelDisplayInfo(s2, { orchestratorIdMode: 'compact' }).text, 'orchestrator-helium');
  assert.equal(resolveModelDisplayInfo(s2, { orchestratorIdMode: 'full' }).text, 'gemini-pro-orchestrator (helium)');

  // Direct non-Orchestrator Carbon/Argon/Neon models normalize away legacy "4" and separate effort with a space in short mode
  assert.equal(
    resolveModelDisplayInfo(
      { modelKey: 'MODEL_PLACEHOLDER_M429', modelShort: 'carbon-4-high', modelLabel: 'Gemini 4 Carbon (High)', modelUpstream: 'gemini-4-carbon-high' },
      { showUpstreamModel: false, orchestratorIdMode: 'compact' }
    ).text,
    'carbon high'
  );
  assert.equal(
    resolveModelDisplayInfo(
      { modelKey: 'MODEL_PLACEHOLDER_M535', modelShort: 'neon-4-xhigh', modelLabel: 'Gemini 4 Neon (XHigh)', modelUpstream: 'gemini-4-neon-xhigh' },
      { showUpstreamModel: false, orchestratorIdMode: 'compact' }
    ).text,
    'neon xhigh'
  );
  assert.equal(
    resolveModelDisplayInfo({ modelShort: 'neon-4-high' }, { showUpstreamModel: false }).text,
    'neon high'
  );
  assert.equal(
    resolveModelDisplayInfo({ modelShort: '4-neon-high' }, { showUpstreamModel: false }).text,
    'neon high'
  );
  assert.equal(
    resolveModelDisplayInfo({ modelShort: 'flash-3.8-high' }, { showUpstreamModel: false }).text,
    '3.8-flash high'
  );
  assert.equal(
    resolveModelDisplayInfo({ modelShort: 'sonnet-4.6' }, { showUpstreamModel: false }).text,
    'sonnet-4.6'
  );
  // Full / upstream modes preserve raw upstream IDs verbatim when they already include effort,
  // and append space-separated effort when the raw upstream response omits it (keeping raw response in title)
  const neonUpstream = resolveModelDisplayInfo(
    { modelShort: 'neon-4-high', modelLabel: 'Gemini 4 Neon (High)', modelUpstream: 'gemini-4-neon' },
    { modelDisplayMode: 'upstream' }
  );
  assert.equal(neonUpstream.text, 'gemini-4-neon high');
  assert.equal(neonUpstream.title, 'gemini-4-neon');
  const neonAlreadyHasEffort = resolveModelDisplayInfo(
    { modelShort: 'neon-4-xhigh', modelUpstream: 'gemini-4-neon-xhigh' },
    { modelDisplayMode: 'upstream' }
  );
  assert.equal(neonAlreadyHasEffort.text, 'gemini-4-neon-xhigh');
  const flashUpstream = resolveModelDisplayInfo(
    { modelShort: 'flash-3.8-high', modelUpstream: 'gemini-3.8-flash-n' },
    { modelDisplayMode: 'upstream' }
  );
  assert.equal(flashUpstream.text, 'gemini-3.8-flash-n high');
  assert.equal(flashUpstream.title, 'gemini-3.8-flash-n');
  const compactMigratedWithEffort = resolveModelDisplayInfo(
    { modelShort: 'neon-4-low', modelUpstream: 'gemini-4-neon' },
    { modelDisplayMode: 'upstream_compact' }
  );
  assert.equal(compactMigratedWithEffort.text, 'gemini-4-neon low');
});

test('Orchestrator (Opus 5.5) resolves Claude family, Opus 5.5 pricing, distinct display, and Claude & GPT quota pool across label variants', async () => {
  const OPUS_ORCH_PH = 'MODEL_PLACEHOLDER_M940';
  const OPUS_ORCH_PH_2 = 'MODEL_PLACEHOLDER_M941';
  const OPUS_ORCH_PH_3 = 'MODEL_PLACEHOLDER_M942';
  const rows = [
    step(1, OPUS_ORCH_PH),
    step(2, OPUS_ORCH_PH_2),
    step(3, OPUS_ORCH_PH_3),
    step(4, 'MODEL_PLACEHOLDER_M368'),
  ];
  const h = backendHarness({
    clock: () => PROMO_CLOCK_MS,
    summaries: { test: { stepCount: 4 } },
    trajectories: {
      test: {
        trajectory: {
          steps: rows,
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: OPUS_ORCH_PH,
                responseModel: 'claude-opus-5-5',
                modelDisplayName: 'Orchestrator (Opus 5.5)',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: OPUS_ORCH_PH_2,
                responseModel: 'claude-opus-5-5-orchestrator',
                modelDisplayName: 'Orchestrator (Claude Opus 5.5)',
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: OPUS_ORCH_PH_3,
                responseModel: 'claude-orchestrator',
                modelDisplayName: 'Claude Opus 5.5 (Orchestrator)',
              },
            },
            {
              stepIndices: [4],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M368',
                responseModel: 'claude-opus-5-5',
                modelDisplayName: 'Claude Opus 5.5',
              },
            },
          ],
        },
      },
    },
  });

  const p = await h.buildTelemetryPayloadInternal('test');
  const s1 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const s2 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  const s3 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 3);
  const s4 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 4);

  // step() fixture: 1000 input ($4/M = 0.004) + 9000 cache ($0.20/M = 0.0018) + 1000 output ($20/M = 0.02) = 0.0258
  for (const st of [s1, s2, s3]) {
    assert.equal(st.modelShort, 'orch-opus-5.5');
    assert.equal(st.family, 'Claude');
    assert.equal(st.costUsd, 0.0258);
  }
  assert.equal(s1.modelUpstream, 'claude-opus-5-5');
  assert.equal(s2.modelUpstream, 'claude-opus-5-5-orchestrator (opus-5.5)');
  assert.equal(s3.modelUpstream, 'claude-orchestrator (opus-5.5)');
  assert.equal(s4.modelShort, 'opus-5.5');
  assert.equal(s4.costUsd, 0.0258);
  assert.equal(p.consumption.account.unpricedCalls, 0);

  // Never misclassified as Carbon/Argon/Neon even if paired with an opaque upstream id
  assert.equal(h.isCarbonModelIdentifier(OPUS_ORCH_PH, 'gemini-pro-orchestrator', 'Orchestrator (Opus 5.5)'), false);
  assert.equal(h.isArgonModelIdentifier(OPUS_ORCH_PH, 'claude-opus-5-5-orchestrator', 'Orchestrator (Opus 5.5)'), false);
  assert.equal(h.isNeonModelIdentifier(OPUS_ORCH_PH, 'claude-opus-5-5-orchestrator', 'Orchestrator (Opus 5.5)'), false);

  // GetUserStatus clientModelConfig without apiProvider maps placeholder to label without retaining quotaInfo
  const dynOpusMap = h.buildDynamicModelMap([
    {
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M949' },
      modelId: 'orchestrator-v2',
      label: 'Orchestrator (Opus 5.5)',
      quotaInfo: { remainingFraction: 0.75, resetTime: '2026-11-25T00:00:00Z' },
    },
  ]);
  const opusEntry = dynOpusMap.get('MODEL_PLACEHOLDER_M949');
  assert.equal(opusEntry?.label, 'Orchestrator (Opus 5.5)');
  assert.equal(opusEntry?.quotaInfo, undefined);
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M949', dynOpusMap).family, 'Claude');

  // Frontend compact/full Orchestrator display works cleanly and stays separate from standalone Opus 5.5
  assert.equal(resolveModelDisplayInfo(s1, { orchestratorIdMode: 'compact' }).text, 'orchestrator-opus-5.5');
  assert.equal(resolveModelDisplayInfo(s1, { orchestratorIdMode: 'full' }).text, 'claude-opus-5-5');
  assert.equal(resolveModelDisplayInfo(s2, { orchestratorIdMode: 'compact' }).text, 'orchestrator-opus-5.5');
  assert.equal(resolveModelDisplayInfo(s2, { orchestratorIdMode: 'full' }).text, 'claude-opus-5-5-orchestrator (opus-5.5)');
  assert.equal(resolveModelDisplayInfo(s3, { orchestratorIdMode: 'compact' }).text, 'orchestrator-opus-5.5');
  assert.equal(resolveModelDisplayInfo(s3, { orchestratorIdMode: 'full' }).text, 'claude-orchestrator (opus-5.5)');
  assert.equal(
    resolveModelDisplayInfo(
      { modelKey: OPUS_ORCH_PH, modelLabel: 'Orchestrator (Opus 5.5)' },
      { orchestratorIdMode: 'full' }
    ).text,
    'orchestrator-opus-5.5',
    'Non-Gemini Orchestrator without upstream never fabricates gemini-pro-orchestrator-*'
  );
  const mergedCompact = mergeModelsByDisplayName(
    p.modelBreakdown,
    { modelDisplayMode: 'short', orchestratorIdMode: 'compact' },
    { preferLabelInShort: true }
  );
  assert.ok(mergedCompact.some((m) => m.displayText === 'orchestrator-opus-5.5'));
  assert.ok(mergedCompact.some((m) => m.displayText === 'Claude Opus 5.5'));
});

test('Orchestrator executionModel supports Neon and Claude workers without hijacking them into Hydrogen', async () => {
  const OPUS_ORCH_PH = 'MODEL_PLACEHOLDER_M940';
  const NEON_WORKER_PH = 'MODEL_PLACEHOLDER_M945';
  const SONNET_WORKER_PH = 'MODEL_PLACEHOLDER_M946';
  const UNKNOWN_WORKER_PH = 'MODEL_PLACEHOLDER_M947';
  const rows = [
    step(1, OPUS_ORCH_PH),
    step(2, NEON_WORKER_PH),
    step(3, 'MODEL_PLACEHOLDER_M535'),
    step(4, SONNET_WORKER_PH),
    step(5, UNKNOWN_WORKER_PH),
  ];
  const h = backendHarness({
    clock: () => PROMO_CLOCK_MS,
    summaries: { test: { stepCount: 5 } },
    trajectories: {
      test: {
        trajectory: {
          steps: rows,
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: OPUS_ORCH_PH,
                responseModel: 'claude-opus-5-5',
                modelDisplayName: 'Orchestrator (Opus 5.5)',
              },
              plannerConfig: {
                planModel: OPUS_ORCH_PH,
                modelName: 'claude-opus-5-5',
                planExecuteConfig: { executionModel: 'MODEL_PLACEHOLDER_M535' },
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: NEON_WORKER_PH,
                responseModel: 'gemini-neon-worker-agy',
                modelDisplayName: 'Gemini Pro',
              },
              plannerConfig: {
                planModel: OPUS_ORCH_PH,
                modelName: 'claude-opus-5-5-orchestrator',
                planExecuteConfig: { executionModel: NEON_WORKER_PH },
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M535',
                responseModel: 'gemini-4-neon',
                modelDisplayName: 'Orchestrator (Opus 5.5)',
              },
            },
            {
              stepIndices: [4],
              chatModel: {
                model: SONNET_WORKER_PH,
                responseModel: 'claude-sonnet-5-5',
                modelDisplayName: 'Orchestrator Worker (Sonnet 5.5)',
              },
              plannerConfig: {
                planModel: OPUS_ORCH_PH,
                modelName: 'claude-opus-5-5-orchestrator',
                planExecuteConfig: { executionModel: SONNET_WORKER_PH },
              },
            },
            {
              stepIndices: [5],
              chatModel: {
                model: UNKNOWN_WORKER_PH,
                responseModel: 'mystery-worker-agy',
                modelDisplayName: 'Orchestrator Worker (Krypton)',
              },
            },
          ],
        },
      },
    },
  });

  const p = await h.buildTelemetryPayloadInternal('test');
  const s2 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  const s3 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 3);
  const s4 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 4);
  const s5 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 5);

  // Dedicated Neon worker (gemini-neon-worker-agy) resolves to Neon Worker with Neon pricing ($3/$0.15/$15 -> 0.0193)
  assert.equal(s2.modelLabel, 'Orchestrator Worker (Neon)');
  assert.equal(s2.modelShort, 'neon');
  assert.equal(s2.modelUpstream, 'gemini-neon-worker-agy (neon)');
  assert.equal(s2.family, 'Gemini');
  assert.equal(s2.costUsd, 0.0193);
  assert.equal(resolveModelDisplayInfo(s2, { orchestratorIdMode: 'compact' }).text, 'worker-agy-neon');
  assert.equal(resolveModelDisplayInfo(s2, { orchestratorIdMode: 'full' }).text, 'gemini-neon-worker-agy (neon)');

  // Direct M535 Neon execution step with leaked planner name clears leaked label and resolves as Gemini Neon (XHigh)
  assert.equal(s3.modelLabel, 'Gemini Neon (XHigh)');
  assert.equal(s3.modelShort, 'neon-xhigh');
  assert.equal(s3.family, 'Gemini');
  assert.equal(s3.costUsd, 0.0193);

  // Claude Sonnet 5.5 worker keeps Claude family & Sonnet 5.5 pricing ($2/$0.10/$10 -> 0.0129), never Hydrogen
  assert.equal(s4.modelLabel, 'Orchestrator Worker (Sonnet 5.5)');
  assert.equal(s4.family, 'Claude');
  assert.equal(s4.costUsd, 0.0129);
  assert.equal(resolveModelDisplayInfo(s4, { orchestratorIdMode: 'compact' }).text, 'worker-agy-sonnet-5.5');
  assert.equal(resolveModelDisplayInfo(s4, { orchestratorIdMode: 'full' }).text, 'claude-sonnet-5-5');

  // Unknown future worker remains unpriced and renders worker-agy-krypton instead of worker-agy-hydrogen
  assert.equal(s5.modelLabel, 'Orchestrator Worker (Krypton)');
  assert.equal(s5.costUsd, null);
  assert.equal(resolveModelDisplayInfo(s5, { orchestratorIdMode: 'compact' }).text, 'worker-agy-krypton');
  assert.equal(resolveModelDisplayInfo(s5, { orchestratorIdMode: 'full' }).text, 'mystery-worker-agy (krypton)');
});

test('real-world M669 worker steps (responseModel gemini-flash-worker-agy, displayName Gemini Flash) and uncatalogued executionModel resolve to Hydrogen', async () => {
  const FUTURE_EXEC_PH = 'MODEL_PLACEHOLDER_M799';
  const rows = [step(1, ORCH_CARBON), step(2, ORCH_EXEC_HYDROGEN), step(3, FUTURE_EXEC_PH)];
  const raw = {
    trajectory: {
      steps: rows,
      generatorMetadata: [
        {
          stepIndices: [1],
          chatModel: {
            model: ORCH_CARBON,
            responseModel: 'gemini-pro-orchestrator',
            modelDisplayName: 'Orchestrator (Carbon)',
          },
          plannerConfig: {
            planModel: ORCH_CARBON,
            modelName: 'gemini-pro-orchestrator',
            planExecuteConfig: { executionModel: FUTURE_EXEC_PH },
          },
        },
        {
          stepIndices: [2],
          chatModel: {
            model: ORCH_EXEC_HYDROGEN,
            responseModel: 'gemini-flash-worker-agy',
            modelDisplayName: 'Gemini Flash',
          },
        },
        {
          stepIndices: [3],
          chatModel: {
            model: FUTURE_EXEC_PH,
            responseModel: 'gemini-flash-worker-agy',
            modelDisplayName: 'Gemini Flash',
          },
        },
      ],
    },
  };

  const p = await payload(rows, { trajectories: { test: raw } });
  const s1 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const s2 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  const s3 = p.activeConversation.recentSteps.find((s) => s.stepIndex === 3);

  assert.equal(s1.modelShort, 'orch-carbon');
  assert.equal(s1.modelUpstream, 'gemini-pro-orchestrator (carbon)');
  assert.equal(s1.costUsd, 0.0129);

  assert.equal(s2.modelShort, 'hydrogen');
  assert.equal(s2.modelLabel, 'Orchestrator Worker (Hydrogen)');
  assert.equal(s2.modelUpstream, 'gemini-flash-worker-agy (hydrogen)');
  assert.equal(s2.costUsd, 0.0097);

  assert.equal(s3.modelShort, 'hydrogen');
  assert.equal(s3.modelLabel, 'Orchestrator Worker (Hydrogen)');
  assert.equal(s3.modelUpstream, 'gemini-flash-worker-agy (hydrogen)');
  assert.equal(s3.costUsd, 0.0097);

  assert.equal(p.consumption.account.unpricedCalls, 0);
  const orchRow = p.modelBreakdown.find((m) => m.label === 'Orchestrator (Carbon)');
  const hydroRow = p.modelBreakdown.find((m) => m.label === 'Orchestrator Worker (Hydrogen)');
  assert.ok(orchRow && hydroRow, 'modelBreakdown keeps orchestrator planning separate from Hydrogen worker');
  assert.equal(p.modelBreakdown.some((m) => m.label === 'Gemini Flash'), false);
  assert.equal(orchRow.calls, 1);
  assert.equal(hydroRow.calls, 2);
  assert.equal(hydroRow.upstreamName, 'gemini-flash-worker-agy (hydrogen)');

  // Also verify already-cached M669 worker steps carrying vague "Gemini Flash" or transitional "Gemini 4 Hydrogen" resolve cleanly
  const cachedStep = {
    ...extractModelSteps([step(10, ORCH_EXEC_HYDROGEN)])[0],
    responseModel: 'gemini-flash-worker-agy',
    modelDisplayName: 'Gemini Flash',
  };
  const cachedTransitionalDirect = {
    ...extractModelSteps([step(11, 'MODEL_PLACEHOLDER_M528')])[0],
    modelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
  };
  const hCached = backendHarness({
    cache: { test: { signature: 'v13-clean:2:', steps: [cachedStep, cachedTransitionalDirect] } },
    trajectories: { test: new Error('offline') },
  });
  const pCached = await hCached.buildTelemetryPayloadInternal('test');
  assert.equal(pCached.activeConversation.activeModelShort, 'hydrogen-xhigh');
  assert.equal(
    pCached.modelBreakdown.find((m) => m.label === 'Orchestrator Worker (Hydrogen)')?.upstreamName,
    'gemini-flash-worker-agy (hydrogen)'
  );
  assert.ok(
    pCached.modelBreakdown.find((m) => m.label === 'Gemini Hydrogen'),
    'direct Gemini Hydrogen remains in its own breakdown bucket separate from worker-agy'
  );
});

test('new Carbon (M427/M437/M438) and Hydrogen XHigh/High/Medium/Low (M525-M528) placeholders resolve and group cleanly', () => {
  const { resolveModelInfo, getBaseModelLabel } = backendHarness();

  assert.equal(resolveModelInfo('MODEL_PLACEHOLDER_M427').shortName, 'carbon-high');
  assert.equal(resolveModelInfo('MODEL_PLACEHOLDER_M437').shortName, 'carbon');
  assert.equal(resolveModelInfo('MODEL_PLACEHOLDER_M438').shortName, 'carbon-low');

  const xhigh = resolveModelInfo('MODEL_PLACEHOLDER_M528');
  assert.equal(xhigh.shortName, 'hydrogen-xhigh');
  assert.equal(xhigh.baseLabel, 'Gemini Hydrogen');
  assert.equal(xhigh.pricing.input, 1.5);
  assert.equal(xhigh.pricing.cache, 0.075);
  assert.equal(xhigh.pricing.output, 7.5);
  assert.equal(resolveModelInfo('MODEL_PLACEHOLDER_M525').shortName, 'hydrogen-high');
  assert.equal(resolveModelInfo('MODEL_PLACEHOLDER_M526').shortName, 'hydrogen');
  assert.equal(resolveModelInfo('MODEL_PLACEHOLDER_M527').shortName, 'hydrogen-low');
  assert.equal(resolveModelInfo('MODEL_PLACEHOLDER_M527').pricing.input, 1.5);
  assert.equal(resolveModelInfo('MODEL_PLACEHOLDER_M527').pricing.output, 7.5);

  assert.equal(getBaseModelLabel('Orchestrator (Carbon)'), 'Orchestrator (Carbon)');
  assert.equal(getBaseModelLabel('Orchestrator (Argon)'), 'Orchestrator (Argon)');
  assert.equal(getBaseModelLabel('Orchestrator Worker (Hydrogen)'), 'Orchestrator Worker (Hydrogen)');
});

test('orchestratorIdMode defaults to compact, persists via settings action, and controls Orchestrator series independently of showUpstreamModel', (t) => {
  const prevLocale = i18nStore.getState().locale;
  setI18nLanguage('zh-CN');
  t.after(() => setI18nLanguage(prevLocale));
  const h = backendHarness();
  assert.equal(h.loadSettings().orchestratorIdMode, 'compact');

  const resFull = h.executeSettingsAction({ orchestratorIdMode: 'full' });
  assert.equal(resFull.ok, true);
  assert.equal(resFull.updated.orchestratorIdMode, 'full');

  const resInvalid = h.executeSettingsAction({ orchestratorIdMode: 'unexpected' });
  assert.equal(resInvalid.updated.orchestratorIdMode, 'compact');

  const orchCarbon = {
    modelKey: ORCH_CARBON,
    modelShort: 'orch-carbon',
    modelLabel: 'Orchestrator (Carbon)',
    modelUpstream: 'gemini-pro-orchestrator (carbon-4)',
    responseModel: 'gemini-pro-orchestrator',
  };
  const orchArgon = {
    modelKey: ORCH_ARGON,
    modelShort: 'orch-argon',
    modelLabel: 'Orchestrator (Argon)',
    modelUpstream: 'gemini-pro-orchestrator-argon (argon-4)',
    responseModel: 'gemini-pro-orchestrator-argon',
  };
  const orchNeon = {
    modelKey: ORCH_NEON,
    modelShort: 'orch-neon',
    modelLabel: 'Orchestrator (Neon)',
    modelUpstream: 'gemini-pro-orchestrator-neon (neon-4)',
    responseModel: 'gemini-pro-orchestrator-neon',
  };
  const orchNeonCompaction = {
    modelKey: ORCH_NEON,
    modelShort: 'orch-neon·压缩',
    modelLabel: 'Orchestrator (Neon) [自动压缩]',
    modelUpstream: 'gemini-pro-orchestrator-neon (neon-4)·压缩',
    responseModel: 'gemini-pro-orchestrator-neon',
    isCompactionStep: true,
  };
  const orchWorkerCompaction = {
    modelKey: ORCH_EXEC_HYDROGEN,
    modelShort: 'hydrogen-4·压缩',
    modelLabel: 'Orchestrator Worker (Hydrogen) [自动压缩]',
    modelUpstream: 'gemini-flash-worker-agy (hydrogen-4)·压缩',
    responseModel: 'gemini-flash-worker-agy',
    isCompactionStep: true,
  };
  const directHydrogen = {
    modelKey: 'MODEL_PLACEHOLDER_M528',
    modelShort: 'hydrogen-4-xhigh',
    modelLabel: 'Gemini 4 Hydrogen (XHigh)',
    modelUpstream: 'gemini-4-hydrogen-xhigh',
  };

  for (const showUpstreamModel of [false, true]) {
    assert.equal(
      resolveModelDisplayInfo(orchCarbon, { showUpstreamModel, orchestratorIdMode: 'compact' }).text,
      'orchestrator-carbon'
    );
    assert.equal(
      resolveModelDisplayInfo(orchArgon, { showUpstreamModel, orchestratorIdMode: 'compact' }).text,
      'orchestrator-argon'
    );
    assert.equal(
      resolveModelDisplayInfo(orchNeon, { showUpstreamModel, orchestratorIdMode: 'compact' }).text,
      'orchestrator-neon'
    );
    assert.equal(
      resolveModelDisplayInfo(orchNeonCompaction, { showUpstreamModel, orchestratorIdMode: 'compact' }).text,
      'orchestrator-neon·压缩'
    );
    assert.equal(
      resolveModelDisplayInfo(orchWorkerCompaction, { showUpstreamModel, orchestratorIdMode: 'compact' }).text,
      'worker-agy-hydrogen·压缩'
    );
    assert.equal(
      resolveModelDisplayInfo(orchCarbon, { showUpstreamModel, orchestratorIdMode: 'full' }).text,
      'gemini-pro-orchestrator (carbon)'
    );
    assert.equal(
      resolveModelDisplayInfo(orchArgon, { showUpstreamModel, orchestratorIdMode: 'full' }).text,
      'gemini-pro-orchestrator-argon (argon)'
    );
    assert.equal(
      resolveModelDisplayInfo(orchNeon, { showUpstreamModel, orchestratorIdMode: 'full' }).text,
      'gemini-pro-orchestrator-neon (neon)'
    );
    assert.equal(
      resolveModelDisplayInfo(orchNeonCompaction, { showUpstreamModel, orchestratorIdMode: 'full' }).text,
      'gemini-pro-orchestrator-neon (neon)·压缩'
    );
    assert.equal(
      resolveModelDisplayInfo(orchWorkerCompaction, { showUpstreamModel, orchestratorIdMode: 'full' }).text,
      'gemini-flash-worker-agy (hydrogen)·压缩'
    );
  }

  // Non-Orchestrator direct Hydrogen drops legacy "4" and spaces effort in short mode while preserving true upstream ID in full mode
  assert.equal(
    resolveModelDisplayInfo(directHydrogen, { showUpstreamModel: false, orchestratorIdMode: 'compact' }).text,
    'hydrogen xhigh'
  );
  assert.equal(
    resolveModelDisplayInfo(directHydrogen, { showUpstreamModel: true, orchestratorIdMode: 'compact' }).text,
    'gemini-4-hydrogen-xhigh'
  );
  assert.equal(
    resolveModelDisplayInfo(directHydrogen, { showUpstreamModel: false, orchestratorIdMode: 'full' }, { preferLabelInShort: true }).text,
    'Gemini Hydrogen (XHigh)'
  );
});

test('historical placeholders (M15/M16/M47/M84/M132/M133/M264/M330) and verified internal routing slugs resolve and price accurately without wildcarding unknown slugs', () => {
  const { resolveModelInfo } = backendHarness({ clock: () => PROMO_CLOCK_MS });

  const expectedPlaceholders = [
    ['MODEL_PLACEHOLDER_M84', 'flash-3.5-high', 0.75, 3.75],
    ['MODEL_PLACEHOLDER_M15', 'flash-3.5-high', 0.75, 3.75],
    ['MODEL_PLACEHOLDER_M132', 'flash-3.5-high', 0.75, 3.75],
    ['MODEL_PLACEHOLDER_M133', 'flash-3.5', 0.75, 3.75],
    ['MODEL_PLACEHOLDER_M47', 'flash-3', 0.5, 3.0],
    ['MODEL_PLACEHOLDER_M16', 'pro-3.1-high', 2.0, 12.0],
    ['MODEL_PLACEHOLDER_M264', 'flash-3.6-high', 0.75, 3.75],
    ['MODEL_PLACEHOLDER_M330', 'flash-2.5-lite', 0.1, 0.4],
  ];
  for (const [ph, shortName, inputPrice, outputPrice] of expectedPlaceholders) {
    const info = resolveModelInfo(ph);
    assert.equal(info.shortName, shortName, `${ph} shortName`);
    assert.ok(info.pricing, `${ph} should have pricing`);
    assert.equal(info.pricing.input, inputPrice, `${ph} input price`);
    assert.equal(info.pricing.output, outputPrice, `${ph} output price`);
  }

  // Historical pre-Oct-8 timestamps for Gemini 3.5 Flash retain original $1.50/$9.00 pricing
  for (const ph of ['MODEL_PLACEHOLDER_M84', 'MODEL_PLACEHOLDER_M133', 'gemini-3-flash-a']) {
    const preRedirect = resolveModelInfo(ph, new Map(), '', '', '', '2026-10-01T00:00:00Z');
    assert.equal(preRedirect.pricing.input, 1.5, `${ph} pre-Oct-8 input price`);
    assert.equal(preRedirect.pricing.output, 9.0, `${ph} pre-Oct-8 output price`);
  }

  const expectedSlugs = [
    ['gemini-3-flash-a', 'flash-3.5', 0.75, 3.75],
    ['gemini-3-flash-b', 'flash-3.5', 0.75, 3.75],
    ['gemini-3-flash-c', 'flash-3', 0.5, 3.0],
    ['gemini-3-flash-d', 'flash-3.5', 0.75, 3.75],
    ['gemini-3-flash-agent', 'flash-3.5', 0.75, 3.75],
    ['gemini-pro-default', 'pro-3.1', 2.0, 12.0],
    ['gemini-pro-agent', 'pro-3.1', 2.0, 12.0],
    ['gemini-pro-b', 'pro-3.1', 2.0, 12.0],
    ['gemini-3.7-flash-safety-le', 'flash-3.7', 0.75, 3.75],
    ['gemini-3.8-flash-n', 'flash-3.8', 0.75, 3.75],
    ['gemini-4-argon-f', 'argon', 2.0, 10.0],
    ['gemini-4-argon-disabled', 'argon', 2.0, 10.0],
    ['gemini-argon-f', 'argon', 2.0, 10.0],
    ['gemini-argon-disabled', 'argon', 2.0, 10.0],
  ];
  for (const [slug, shortName, inputPrice, outputPrice] of expectedSlugs) {
    const info = resolveModelInfo(slug);
    assert.equal(info.shortName, shortName, `${slug} shortName`);
    assert.ok(info.pricing, `${slug} should have pricing`);
    assert.equal(info.pricing.input, inputPrice, `${slug} input price`);
    assert.equal(info.pricing.output, outputPrice, `${slug} output price`);
  }

  // Unverified future variant must still remain unpriced (no reckless prefix fallback)
  const unknownVariant = resolveModelInfo('gemini-3.1-pro-ultra-v2');
  assert.equal(unknownVariant.pricing, null);
});

test('deep_stats session-display mislabeling is ignored when step-intrinsic model differs, and micro-costs preserve 6-decimal precision', async () => {
  const nowIso = new Date(Date.now() - 5_000).toISOString();
  const h = backendHarness({
    summaries: {
      ide_convo: { stepCount: 1 },
    },
    trajectories: {
      ide_convo: {
        trajectory: {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                sourceTrajectoryStepInfo: { stepIndex: 1 },
                createdAt: nowIso,
                completedAt: new Date(Date.now() - 4_000).toISOString(),
                modelUsage: {
                  model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE',
                  apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                  inputTokens: '1900',
                  cacheReadTokens: '0',
                  outputTokens: '107',
                },
              },
            },
          ],
        },
      },
    },
    deepStats: {
      perConvo: {
        'standalone:11111111-2222-3333-4444-555555555555': {
          appSource: 'standalone',
          entries: [
            {
              ts: nowIso,
              model: 'gemini-2.5-flash-lite',
              modelCanonicalId: 'gemini-2.5-flash-lite',
              modelAggregationId: 'session-display:gemini-3-5-flash-lite',
              modelDisplayName: 'Gemini 3.5 Flash Lite',
              provider: 'API_PROVIDER_GOOGLE_GEMINI',
              inp: 12300,
              cache: 0,
              out: 154,
              reasoning: 0,
            },
            {
              ts: nowIso,
              model: 'gemini-3-flash-a',
              modelCanonicalId: 'gemini-3-flash-a',
              modelAggregationId: 'session:gemini-3-flash-a',
              provider: 'API_PROVIDER_GOOGLE_GEMINI',
              inp: 3320000,
              cache: 32730000,
              out: 120000,
              reasoning: 195500,
            },
          ],
        },
      },
    },
  });

  const p = await h.buildTelemetryPayloadInternal('ide_convo');
  const consumptionModels = p.modelBreakdown;

  // Both gemini-2.5-flash-lite calls (IDE + standalone with session-display:gemini-3-5-flash-lite) merge into one Gemini 2.5 Flash Lite bucket!
  const flash25Rows = consumptionModels.filter((m) => /2\.5 Flash Lite/i.test(m.label));
  assert.equal(flash25Rows.length, 1);
  assert.equal(
    consumptionModels.some((m) => /3\.5 Flash Lite/i.test(m.label)),
    false,
    'mismatched session-display:gemini-3-5-flash-lite should not create a bogus Gemini 3.5 Flash Lite bucket'
  );
  assert.equal(flash25Rows[0].calls, 2);
  assert.equal(flash25Rows[0].unpricedCalls, 0);
  // 14,200 input * $0.10/M + 261 output * $0.40/M = $0.0015244 -> 0.001524 (> 0, not truncated to 0!)
  assert.equal(flash25Rows[0].costUsd, 0.001524);

  // Also check single-step micro-cost (< $0.001) on activeConversation.modelBreakdown
  const sessionFlash25 = p.activeConversation.modelBreakdown.find((m) => /2\.5 Flash Lite/i.test(m.label));
  assert.ok(sessionFlash25);
  // 1,900 * $0.10/M + 107 * $0.40/M = $0.0002328 -> 0.000233
  assert.equal(sessionFlash25.costUsd, 0.000233);
  assert.equal(formatUsd(sessionFlash25.costUsd, { precise: true }), '<$0.001');
  assert.equal(formatUsd(flash25Rows[0].costUsd, { precise: true }), '$0.002');

  // Standalone session:gemini-3-flash-a entry preserves responseModel & prices cleanly (~$6.13 in Oct-Dec promo, ~$12.26 from Jan 2027)
  const flash35Row = consumptionModels.find((m) => m.label === 'Gemini 3.5 Flash');
  assert.ok(flash35Row);
  assert.equal(flash35Row.upstreamName, 'gemini-3-flash-a');
  assert.equal(flash35Row.unpricedCalls, 0);
  assert.ok(flash35Row.costUsd > 6);
});

test('mergeModelsByDisplayName collapses distinct backend buckets that share the same rendered display text', () => {
  const rawModels = [
    {
      label: 'Gemini 3.8 Flash',
      shortName: 'flash-3.8',
      upstreamName: 'gemini-3-flash-a',
      upstreamModels: ['gemini-3-flash-a', 'gemini-3.8-flash'],
      calls: 7063,
      inputTokens: 91_800_000,
      cacheReadTokens: 674_810_000,
      outputTokens: 5_510_000,
      thinkingTokens: 3_130_000,
      responseTokens: 2_380_000,
      totalTokens: 772_120_000,
      costUsd: 286.2,
      unpricedCalls: 0,
      avgTokPerSec: 120,
      speedSummary: { sampleCount: 100, excludedCount: 5, avgTokPerSec: 120 },
      avgTtftSec: 2.0,
      ttftSampleCount: 100,
    },
    {
      label: 'Gemini 3.5 Flash',
      shortName: 'flash-3.5',
      upstreamName: 'gemini-3-flash-a',
      upstreamModels: ['gemini-3-flash-a'],
      calls: 449,
      inputTokens: 3_320_000,
      cacheReadTokens: 32_730_000,
      outputTokens: 315_500,
      thinkingTokens: 195_500,
      responseTokens: 120_000,
      totalTokens: 36_365_500,
      costUsd: 12.73,
      unpricedCalls: 0,
      avgTokPerSec: 80,
      speedSummary: { sampleCount: 100, excludedCount: 2, avgTokPerSec: 80 },
      avgTtftSec: 4.0,
      ttftSampleCount: 100,
    },
  ];

  // In upstream mode, both resolve to 'gemini-3-flash-a' -> merged into 1 row!
  const mergedUpstream = mergeModelsByDisplayName(
    rawModels,
    { showUpstreamModel: true },
    { preferLabelInShort: true }
  );
  assert.equal(mergedUpstream.length, 1);
  assert.equal(mergedUpstream[0].displayText, 'gemini-3-flash-a');
  assert.equal(mergedUpstream[0].calls, 7512);
  assert.equal(mergedUpstream[0].totalTokens, 808_485_500);
  assert.equal(mergedUpstream[0].costUsd, 298.93);
  assert.equal(mergedUpstream[0].avgTokPerSec, 100);
  assert.equal(mergedUpstream[0].avgTtftSec, 3);
  assert.deepEqual(mergedUpstream[0].sourceLabels, ['Gemini 3.8 Flash', 'Gemini 3.5 Flash']);

  // In friendly label mode, 'Gemini 3.8 Flash' and 'Gemini 3.5 Flash' stay distinct!
  const mergedShort = mergeModelsByDisplayName(
    rawModels,
    { showUpstreamModel: false },
    { preferLabelInShort: true }
  );
  assert.equal(mergedShort.length, 2);
});

test('telemetry equivalence tracks changes to histogram counts at the same model median', () => {
  const before = {
    modelBreakdown: [{ avgTokPerSec: 100, speedSummary: { rateBins: { 516: 1, 632: 2 } } }],
  };
  const after = structuredClone(before);
  assert.equal(isEquivalentTelemetry(before, after), true);
  after.modelBreakdown[0].speedSummary.rateBins = { 632: 2, 650: 1 };
  assert.equal(isEquivalentTelemetry(before, after), false);
});

test('mergeModelsByDisplayName falls back cleanly when mixing rateBins and legacy speed entries', () => {
  const merged = mergeModelsByDisplayName(
    [
      {
        label: 'Model A',
        upstreamName: 'shared-upstream',
        calls: 2,
        outputTokens: 200,
        avgTokPerSec: null,
        speedSummary: { sampleCount: 0, rateBins: {}, avgTokPerSec: null },
      },
      {
        label: 'Model B',
        upstreamName: 'shared-upstream',
        calls: 2,
        outputTokens: 200,
        avgTokPerSec: 80,
      },
    ],
    { showUpstreamModel: true }
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].avgTokPerSec, 80);
  assert.equal(merged[0].speedSummary?.rateBins, undefined);

  const mixedWeighted = mergeModelsByDisplayName(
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
    { showUpstreamModel: true }
  );
  assert.equal(mixedWeighted.length, 1);
  assert.equal(mixedWeighted[0].speedSummary?.rateBins, undefined);
  assert.equal(mixedWeighted[0].speedSummary?.tokens, undefined);
  assert.equal(mixedWeighted[0].speedSummary?.seconds, undefined);
});

test('Google AI Studio image resolution tiers and pricing map cleanly across Gemini 3.1 Flash Image, 3 Pro Image, and 2.5 Flash Image', () => {
  const h = backendHarness({ clock: () => PROMO_CLOCK_MS });

  // 1. Gemini 3.1 Flash Image: 0.5K (747), 1K (1120), 2K (1680), 4K (2520) @ $60/1M image output
  const flash31_05k = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-3.1-flash-image',
      prompt: 'tiny icon',
      imageDimensions: { width: 512, height: 512 },
    },
  });
  assert.equal(flash31_05k.resolutionTier, '0.5K');
  assert.equal(flash31_05k.outputTokens, 747);

  const flash31_1k = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-3.1-flash-image',
      prompt: 'cozy cat by rainy window',
      aspectRatio: '4:3',
      imageDimensions: { width: 1200, height: 896 },
    },
  });
  assert.equal(flash31_1k.resolutionTier, '1K');
  assert.equal(flash31_1k.outputTokens, 1120);

  const flash31_2k = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-3.1-flash-image-preview',
      prompt: 'detailed wallpaper',
      imageDimensions: { width: 2048, height: 1536 },
    },
  });
  assert.equal(flash31_2k.resolutionTier, '2K');
  assert.equal(flash31_2k.outputTokens, 1680);

  const flash31_4k = estimateImageGenStepUsage({
    metadata: {
      toolCall: {
        argumentsJson: JSON.stringify({
          Prompt: 'edit reference scene',
          ImagePaths: ['a.png', 'b.png'],
        }),
      },
    },
    generateImage: {
      modelName: 'gemini-3.1-flash-image',
      imageDimensions: { width: 4096, height: 3072 },
    },
  });
  assert.equal(flash31_4k.resolutionTier, '4K');
  assert.equal(flash31_4k.outputTokens, 2520);
  assert.ok(flash31_4k.inputTokens >= 1120, '2 reference images add 2 * 560 = 1120 input tokens');

  // Canceled or failed step without generated result yields 0 image output tokens
  const failedUsage = estimateImageGenStepUsage(
    { generateImage: { modelName: 'gemini-3.1-flash-image', prompt: 'failed prompt' } },
    false
  );
  assert.equal(failedUsage.outputTokens, 0);

  const mFlash31 = h.resolveModelInfo('gemini-3.1-flash-image');
  assert.equal(mFlash31.label, 'Gemini 3.1 Flash Image');
  assert.equal(mFlash31.shortName, 'flash-3.1-img');
  assert.equal(mFlash31.pricing.input, 0.5);
  assert.equal(mFlash31.pricing.imageOutput, 60);
  // 200 input * $0.50/M ($0.0001) + 1120 image output * $60/M ($0.0672) = $0.0673
  const costFlash31 = h.computeStepCost(
    { isImageGenStep: true, inputTokens: 200, cacheReadTokens: 0, outputTokens: 1120 },
    mFlash31.pricing
  );
  assert.ok(Math.abs(costFlash31 - 0.0673) < 1e-9);

  // 2. Gemini 3 Pro Image: 1K/2K -> 1120, 4K -> 2000 @ $120/1M image output ($0.1344 and $0.24)
  const pro3_2k = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-3-pro-image-preview',
      prompt: 'studio product render',
      imageDimensions: { width: 2048, height: 2048 },
    },
  });
  const pro3_4k = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-3-pro-image',
      prompt: 'studio product render 4k',
      imageDimensions: { width: 4096, height: 4096 },
    },
  });
  assert.equal(pro3_2k.outputTokens, 1120);
  assert.equal(pro3_4k.outputTokens, 2000);
  const mPro3 = h.resolveModelInfo('MODEL_GOOGLE_GEMINI_3_PRO_IMAGE_PREVIEW');
  assert.equal(mPro3.shortName, 'pro-3-img');
  assert.equal(mPro3.pricing.imageOutput, 120);
  assert.ok(
    Math.abs(
      h.computeStepCost(
        { isImageGenStep: true, inputTokens: 0, cacheReadTokens: 0, outputTokens: 1120 },
        mPro3.pricing
      ) - 0.1344
    ) < 1e-9
  );
  assert.ok(
    Math.abs(
      h.computeStepCost(
        { isImageGenStep: true, inputTokens: 0, cacheReadTokens: 0, outputTokens: 2000 },
        mPro3.pricing
      ) - 0.24
    ) < 1e-9
  );

  // 3. Gemini 2.5 Flash Image: 1290 output tokens @ $30/1M ($0.0387)
  const flash25 = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-2.5-flash-image',
      prompt: 'sketch',
      imageDimensions: { width: 1024, height: 1024 },
    },
  });
  assert.equal(flash25.outputTokens, 1290);
  const mFlash25 = h.resolveModelInfo('MODEL_GOOGLE_GEMINI_2_5_FLASH_IMAGE_PREVIEW');
  assert.equal(mFlash25.label, 'Gemini 2.5 Flash Image');
  assert.equal(mFlash25.shortName, 'flash-2.5-img');
  assert.equal(mFlash25.pricing.imageOutput, 30);
  assert.ok(
    Math.abs(
      h.computeStepCost(
        { isImageGenStep: true, inputTokens: 0, cacheReadTokens: 0, outputTokens: 1290 },
        mFlash25.pricing
      ) - 0.0387
    ) < 1e-9
  );

  // 4. Structured live activity i18n + reportExporter null-TTFT isolation
  const prevLang = i18nStore.getState().language;
  try {
    setI18nLanguage('zh-CN');
    assert.equal(formatLiveActivityLabel({ actionKey: 'generate_image' }), '生成图片');
    setI18nLanguage('en-US');
    assert.equal(formatLiveActivityLabel({ actionKey: 'generate_image' }), 'Generate Image');
  } finally {
    setI18nLanguage(prevLang);
  }

  const md = buildStepsMarkdownReport(
    [
      {
        stepIndex: 1,
        modelLabel: 'Gemini 4 Hydrogen (High)',
        modelShort: 'hydrogen-4-high',
        inputTokens: 1000,
        cacheReadTokens: 0,
        outputTokens: 200,
        tokPerSec: 50,
        ttftSec: 4.0,
        totalDurationSec: 4.0,
        costUsd: 0.008,
      },
      {
        stepIndex: 2,
        isImageGenStep: true,
        modelLabel: 'Gemini 3.1 Flash Image',
        modelShort: 'flash-3.1-img',
        inputTokens: 200,
        cacheReadTokens: 0,
        outputTokens: 1120,
        tokPerSec: 17.8,
        selectedSpeedReason: 'image_gen',
        ttftSec: null,
        totalDurationSec: 62.785,
        costUsd: 0.0673,
      },
    ],
    { locale: 'en-US' }
  );
  // Avg TTFT must remain 4.0s (from step #1 only), NOT diluted to 2.0s by Number(null) === 0!
  assert.match(md, /\*\*Avg Speed\*\*: 50\.0 tok\/s · \*\*Avg TTFT\*\*: 4\.0s/);
});

test('image-generator subagent surfaces generate_image step, isolates text TPS/TTFT/compaction/context, and auto-upgrades legacy cache', async () => {
  const HYDROGEN_HIGH = 'MODEL_PLACEHOLDER_M424';
  const mainId = '57963098-ddca-4441-a6f1-c931bbf600d8';
  const subId = 'd369e740-1f52-4f06-90a3-2f88bc623e2e';
  const t0 = PROMO_CLOCK_MS - 120_000;

  const mainTraj = {
    trajectory: {
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            sourceTrajectoryStepInfo: { stepIndex: 1 },
            createdAt: new Date(t0).toISOString(),
            completedAt: new Date(t0 + 5_000).toISOString(),
            modelUsage: {
              model: ARGON,
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              inputTokens: '15000',
              cacheReadTokens: '0',
              outputTokens: '500',
            },
          },
          plannerResponse: {
            toolCalls: [{ name: 'invoke_subagent', argumentsJson: '{"TypeName":"image-generator"}' }],
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            sourceTrajectoryStepInfo: { stepIndex: 2 },
            createdAt: new Date(t0 + 5_100).toISOString(),
            completedAt: new Date(t0 + 75_000).toISOString(),
          },
          invokeSubagent: { conversationId: subId },
        },
      ],
    },
  };

  const subTraj = {
    trajectory: {
      steps: [
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            sourceTrajectoryStepInfo: { stepIndex: 1 },
            createdAt: new Date(t0 + 6_000).toISOString(),
            completedAt: new Date(t0 + 10_000).toISOString(),
            modelUsage: {
              model: HYDROGEN_HIGH,
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              inputTokens: '3000',
              cacheReadTokens: '0',
              outputTokens: '400',
            },
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_GENERATE_IMAGE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            sourceTrajectoryStepInfo: { stepIndex: 2 },
            createdAt: new Date(t0 + 11_000).toISOString(),
            // finishedGeneratingAt is tool-call emission (~0.12s), whereas startedAt -> completedAt is 62.785s
            finishedGeneratingAt: new Date(t0 + 11_120).toISOString(),
            startedAt: new Date(t0 + 11_125).toISOString(),
            completedAt: new Date(t0 + 73_910).toISOString(),
            toolCall: {
              name: 'generate_image',
              argumentsJson: JSON.stringify({
                Prompt:
                  'Warm cozy orange tabby cat sitting on wooden windowsill watching gentle rain outside, cinematic warm lamp lighting, detailed illustration',
                AspectRatio: '4:3',
                ImageName: 'cozy_cat_window',
              }),
            },
          },
          generateImage: {
            prompt:
              'Warm cozy orange tabby cat sitting on wooden windowsill watching gentle rain outside, cinematic warm lamp lighting, detailed illustration',
            aspectRatio: '4:3',
            modelName: 'gemini-3.1-flash-image',
            imageName: 'cozy_cat_window',
            fileSizeBytes: 983509,
            imageDimensions: { width: 1200, height: 896 },
          },
        },
        // Checkpoint right after generate_image must inherit HYDROGEN_HIGH, NOT gemini-3.1-flash-image!
        {
          type: 'CORTEX_STEP_TYPE_CHECKPOINT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            sourceTrajectoryStepInfo: { stepIndex: 3 },
            createdAt: new Date(t0 + 74_000).toISOString(),
            completedAt: new Date(t0 + 74_500).toISOString(),
            modelUsage: {
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              inputTokens: '4000',
              cacheReadTokens: '0',
              outputTokens: '150',
            },
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            sourceTrajectoryStepInfo: { stepIndex: 5 },
            createdAt: new Date(t0 + 74_600).toISOString(),
            completedAt: new Date(t0 + 76_600).toISOString(),
            modelUsage: {
              model: HYDROGEN_HIGH,
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              inputTokens: '2800',
              cacheReadTokens: '2200',
              outputTokens: '200',
            },
          },
        },
      ],
      generatorMetadata: [
        {
          stepIndices: [1],
          chatModel: {
            model: HYDROGEN_HIGH,
            responseModel: 'gemini-4-hydrogen-preview',
            modelDisplayName: 'Gemini 4 Hydrogen (High)',
            timeToFirstToken: '2.0s',
            chatStartMetadata: {
              contextWindowMetadata: { estimatedTokensUsed: 3400, maxContextTokens: 512000 },
            },
          },
        },
        {
          stepIndices: [5],
          chatModel: {
            model: HYDROGEN_HIGH,
            responseModel: 'gemini-4-hydrogen-preview',
            modelDisplayName: 'Gemini 4 Hydrogen (High)',
            timeToFirstToken: '1.0s',
            chatStartMetadata: {
              contextWindowMetadata: { estimatedTokensUsed: 5200, maxContextTokens: 512000 },
            },
          },
        },
      ],
    },
  };

  // Seed legacy pre-image-gen cache entry lacking `imageGenTelemetry` to verify automatic cache upgrade
  const h = backendHarness({
    clock: () => PROMO_CLOCK_MS,
    cache: {
      [subId]: {
        stepCount: 6,
        lastModifiedTime: new Date(t0 + 76_600).toISOString(),
        parentConversationId: mainId,
        agentTypeName: 'image-generator',
        steps: [
          {
            stepIndex: 1,
            modelKey: HYDROGEN_HIGH,
            inputTokens: 3000,
            cacheReadTokens: 0,
            outputTokens: 400,
          },
        ],
      },
    },
    summaries: {
      [mainId]: {
        stepCount: 3,
        lastModifiedTime: new Date(t0 + 76_600).toISOString(),
      },
      [subId]: {
        stepCount: 6,
        lastModifiedTime: new Date(t0 + 76_600).toISOString(),
        parentConversationId: mainId,
        trajectoryMetadata: {
          parentConversationId: mainId,
          subagentSpec: { typeName: 'image-generator', role: 'Image Generator' },
        },
      },
    },
    trajectories: {
      [mainId]: mainTraj,
      [subId]: subTraj,
    },
  });

  const p = await h.buildTelemetryPayloadInternal(mainId);
  const subAgent = p.activeConversation.agents.find((a) => !a.isMain);
  assert.ok(subAgent, 'image-generator subagent should be attached to activeConversation.agents');

  const imgStep = subAgent.recentSteps.find((s) => s.stepIndex === 2);
  assert.ok(imgStep, 'step #2 (generate_image) should be surfaced after auto-upgrading legacy cache');
  assert.equal(imgStep.isImageGenStep, true);
  assert.equal(imgStep.modelShort, 'flash-3.1-img');
  assert.equal(imgStep.modelLabel, 'Gemini 3.1 Flash Image');
  assert.equal(imgStep.outputTokens, 1120);
  assert.equal(imgStep.ttftSec, null);
  assert.equal(imgStep.selectedSpeedReason, 'image_gen');
  assert.ok(Math.abs(imgStep.totalDurationSec - 62.785) < 0.01);
  assert.equal(imgStep.tokPerSec, 17.8);
  assert.equal(imgStep.outCostUsd, 0.0672);
  assert.ok(imgStep.costUsd >= 0.0672 && imgStep.costUsd <= 0.0674);

  // Compaction step #3 must inherit Hydrogen High, NOT Gemini 3.1 Flash Image!
  const cpStep = subAgent.recentSteps.find((s) => s.stepIndex === 3);
  assert.ok(cpStep);
  assert.equal(cpStep.modelKey, HYDROGEN_HIGH);
  assert.equal(cpStep.modelSource, 'inferred_compaction');

  // Subagent text LLM TPS & TTFT averages must exclude image-gen step #2 and compaction step #3
  assert.equal(subAgent.speedSummary.sampleCount, 2);
  assert.equal(subAgent.ttftSummary.sampleCount, 2);
  assert.equal(subAgent.ttftSummary.avgSec, 1.5);
  assert.equal(subAgent.context.compactionLimitTokens, 512000);

  // Account & session model breakdowns include Gemini 3.1 Flash Image with 0 unpriced calls
  const imgBreakdown = p.modelBreakdown.find((m) => m.shortName === 'flash-3.1-img');
  assert.ok(imgBreakdown);
  assert.equal(imgBreakdown.label, 'Gemini 3.1 Flash Image');
  assert.equal(imgBreakdown.calls, 1);
  assert.equal(imgBreakdown.outputTokens, 1120);
  assert.equal(imgBreakdown.unpricedCalls, 0);
});

test('latest December 2026 catalog models resolve official pricing, phases, effort tiers, and image token scales', () => {
  const dec4Ms = Date.parse('2026-12-04T04:00:00Z');
  const h = backendHarness({ clock: () => dec4Ms });

  // OpenAI GPT-6.2, specialized configs, Cyber, Rosalind, and Pro (no cached discount)
  const expectedRates = [
    ['gpt-6.2-astra', 'GPT', 'gpt-6.2-astra', 8.0, 0.4, 40.0],
    ['gpt-6.2-astra-law', 'GPT', 'gpt-6.2-astra-law', 8.0, 0.4, 40.0],
    ['gpt-6.2-astra-healthcare', 'GPT', 'gpt-6.2-astra-hc', 8.0, 0.4, 40.0],
    ['gpt-6.2-sol', 'GPT', 'gpt-6.2-sol', 2.0, 0.1, 10.0],
    ['gpt-6.2-sol-healthcare', 'GPT', 'gpt-6.2-sol-hc', 2.0, 0.1, 10.0],
    ['gpt-6-cyber', 'GPT', 'gpt-6-cyber', 20.0, 2.0, 100.0],
    ['gpt-6-rosalind', 'GPT', 'gpt-6-rosalind', 10.0, 1.0, 50.0],
    ['gpt-5.6', 'GPT', 'gpt-5.6', 5.0, 0.5, 30.0],
    ['gpt-5.6-sol', 'GPT', 'gpt-5.6-sol', 5.0, 0.5, 30.0],
    ['gpt-5.6-cyber', 'GPT', 'gpt-5.6-cyber', 12.5, 1.25, 75.0],
    ['gpt-5.5-cyber-preview', 'GPT', 'gpt-5.5-cyber', 12.5, 1.25, 75.0],
    ['gpt-5.5-pro', 'GPT', 'gpt-5.5-pro', 30.0, 30.0, 180.0],
    ['gpt-5.4-pro', 'GPT', 'gpt-5.4-pro', 30.0, 30.0, 180.0],
    ['gpt-5.2-pro', 'GPT', 'gpt-5.2-pro', 21.0, 21.0, 168.0],
    ['gpt-5-pro', 'GPT', 'gpt-5-pro', 15.0, 15.0, 120.0],
    ['o3-pro', 'GPT', 'o3-pro', 20.0, 20.0, 80.0],
    // Anthropic Claude Mythos 5.x and xhigh/max effort tiers
    ['claude-fable-5-2-xhigh', 'Claude', 'fable-5.2-xhigh', 8.0, 0.2, 40.0],
    ['claude-mythos-5-2', 'Claude', 'mythos-5.2', 8.0, 0.2, 40.0],
    ['claude-mythos-5-2-xhigh', 'Claude', 'mythos-5.2-xhigh', 8.0, 0.2, 40.0],
    ['claude-mythos-5-1', 'Claude', 'mythos-5.1', 10.0, 0.25, 50.0],
    ['claude-mythos-5-1-xhigh', 'Claude', 'mythos-5.1-xhigh', 10.0, 0.25, 50.0],
    ['claude-mythos-5', 'Claude', 'mythos-5', 10.0, 1.0, 50.0],
    ['claude-opus-5-5-xhigh', 'Claude', 'opus-5.5-xhigh', 4.0, 0.2, 20.0],
    ['claude-sonnet-5-5-xhigh', 'Claude', 'sonnet-5.5-xhigh', 2.0, 0.1, 10.0],
    ['claude-haiku-5-5-max', 'Claude', 'haiku-5.5-max', 0.1, 0.01, 0.5],
    ['claude-haiku-5-5-xhigh', 'Claude', 'haiku-5.5-xhigh', 0.1, 0.01, 0.5],
  ];
  for (const [id, family, shortName, input, cache, output] of expectedRates) {
    const info = h.resolveModelInfo(id, new Map(), '', '', '', dec4Ms);
    assert.equal(info.family, family, `${id} family`);
    assert.equal(info.shortName, shortName, `${id} shortName`);
    assert.equal(info.pricing?.input, input, `${id} input`);
    assert.equal(info.pricing?.cache, cache, `${id} cache`);
    assert.equal(info.pricing?.output, output, `${id} output`);
  }

  // Historical & scheduled phased pricing transitions
  // 1) Gemini 2.5 Pro -> redirects to Gemini 3.8 Flash on Dec 1, 2026 ($0.75/$3.75 -> $1.50/$7.50 Jan 1, 2027)
  const pro25Pre = h.resolveModelInfo('gemini-2.5-pro', new Map(), '', '', '', '2026-11-30T23:59:59Z');
  const pro25Dec = h.resolveModelInfo('gemini-2.5-pro', new Map(), '', '', '', '2026-12-01T00:00:00Z');
  const pro25Jan = h.resolveModelInfo('gemini-2.5-pro', new Map(), '', '', '', '2027-01-01T00:00:00Z');
  assert.deepEqual([pro25Pre.pricing?.input, pro25Pre.pricing?.cache, pro25Pre.pricing?.output], [1.25, 0.125, 10.0]);
  assert.deepEqual([pro25Dec.pricing?.input, pro25Dec.pricing?.cache, pro25Dec.pricing?.output], [0.75, 0.075, 3.75]);
  assert.deepEqual([pro25Jan.pricing?.input, pro25Jan.pricing?.cache, pro25Jan.pricing?.output], [1.5, 0.15, 7.5]);

  // 2) Gemini 3.5 Flash -> redirects to Gemini 3.6 Flash on Oct 8, 2026
  const f35Pre = h.resolveModelInfo('gemini-3.5-flash', new Map(), '', '', '', '2026-10-07T23:59:59Z');
  const f35Oct = h.resolveModelInfo('gemini-3.5-flash', new Map(), '', '', '', '2026-10-08T00:00:00Z');
  const f35Jan = h.resolveModelInfo('gemini-3.5-flash', new Map(), '', '', '', '2027-01-01T00:00:00Z');
  assert.deepEqual([f35Pre.pricing?.input, f35Pre.pricing?.cache, f35Pre.pricing?.output], [1.5, 0.15, 9.0]);
  assert.deepEqual([f35Oct.pricing?.input, f35Oct.pricing?.cache, f35Oct.pricing?.output], [0.75, 0.075, 3.75]);
  assert.deepEqual([f35Jan.pricing?.input, f35Jan.pricing?.cache, f35Jan.pricing?.output], [1.5, 0.15, 7.5]);

  // 3) Claude Sonnet 5.5 -> cache read lowered from $0.20 to $0.10 on Oct 7, 2026
  const s55Pre = h.resolveModelInfo('claude-sonnet-5-5', new Map(), '', '', '', '2026-10-06T23:59:59Z');
  const s55Post = h.resolveModelInfo('claude-sonnet-5-5', new Map(), '', '', '', '2026-10-07T00:00:00Z');
  assert.equal(s55Pre.pricing?.cache, 0.2);
  assert.equal(s55Post.pricing?.cache, 0.1);

  // 4) GPT-5.6 / GPT-5.6 Sol -> $4/$0.40/$20 promo Aug 21 – Nov 29, 2026; standard $5/$0.50/$30 starting Nov 30, 2026 (OpenAI Nov 4 email)
  const g56Pre = h.resolveModelInfo('gpt-5.6-sol', new Map(), '', '', '', '2026-08-20T23:59:59Z');
  const g56PromoNov25 = h.resolveModelInfo('gpt-5.6', new Map(), '', '', '', '2026-11-25T12:00:00Z');
  const g56PromoEnd = h.resolveModelInfo('gpt-5.6-sol', new Map(), '', '', '', '2026-11-29T23:59:59Z');
  const g56Post = h.resolveModelInfo('gpt-5.6-sol', new Map(), '', '', '', '2026-11-30T00:00:00Z');
  assert.deepEqual([g56Pre.pricing?.input, g56Pre.pricing?.cache, g56Pre.pricing?.output], [5.0, 0.5, 30.0]);
  assert.deepEqual([g56PromoNov25.pricing?.input, g56PromoNov25.pricing?.cache, g56PromoNov25.pricing?.output], [4.0, 0.4, 20.0]);
  assert.deepEqual([g56PromoEnd.pricing?.input, g56PromoEnd.pricing?.cache, g56PromoEnd.pricing?.output], [4.0, 0.4, 20.0]);
  assert.deepEqual([g56Post.pricing?.input, g56Post.pricing?.cache, g56Post.pricing?.output], [5.0, 0.5, 30.0]);

  // Gemini image models have no official context-caching discount (cache === input)
  for (const imgId of [
    'gemini-nano-banana-2.1',
    'gemini-3.1-flash-image',
    'gemini-3.1-flash-lite-image',
    'gemini-3-pro-image',
    'gemini-2.5-flash-image',
  ]) {
    const info = h.resolveModelInfo(imgId);
    assert.equal(info.pricing?.cache, info.pricing?.input, `${imgId} cache equals input (no unsupported discount)`);
  }

  // Gemini Nano Banana 2.1 (1K=1120, 2K=1680, 4K=3780 @ $30/M image output, including panoramic 1:8 3072×384 = 1K)
  const nb21 = h.resolveModelInfo('gemini-nano-banana-2.1');
  assert.equal(nb21.family, 'Gemini');
  assert.equal(nb21.label, 'Gemini Nano Banana 2.1');
  assert.equal(nb21.shortName, 'nano-banana-2.1');
  assert.equal(nb21.pricing?.input, 1.5);
  assert.equal(nb21.pricing?.output, 7.5);
  assert.equal(nb21.pricing?.imageOutput, 30);
  const nb21_1k = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-nano-banana-2.1', prompt: 'hero', imageDimensions: { width: 1024, height: 1024 } },
  });
  const nb21_pano_explicit = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-nano-banana-2.1',
      prompt: 'panoramic banner',
      imageSize: '1K',
      imageDimensions: { width: 3072, height: 384 },
    },
  });
  const nb21_pano_dims_only = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-nano-banana-2.1',
      prompt: 'panoramic banner',
      imageDimensions: { width: 3072, height: 384 },
    },
  });
  const nb21_2k = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-nano-banana-2.1', prompt: 'hero', imageDimensions: { width: 2048, height: 2048 } },
  });
  const nb21_4k = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-nano-banana-2.1', prompt: 'hero', imageDimensions: { width: 4096, height: 4096 } },
  });
  assert.equal(nb21_1k.outputTokens, 1120);
  assert.equal(nb21_pano_explicit.resolutionTier, '1K');
  assert.equal(nb21_pano_explicit.outputTokens, 1120);
  assert.equal(nb21_pano_dims_only.resolutionTier, '1K');
  assert.equal(nb21_pano_dims_only.outputTokens, 1120);
  assert.equal(nb21_2k.outputTokens, 1680);
  assert.equal(nb21_4k.outputTokens, 3780);
  assert.ok(
    Math.abs(
      h.computeStepCost({ isImageGenStep: true, inputTokens: 0, cacheReadTokens: 0, outputTokens: 1120 }, nb21.pricing) -
        0.0336
    ) < 1e-9
  );
  assert.ok(
    Math.abs(
      h.computeStepCost({ isImageGenStep: true, inputTokens: 0, cacheReadTokens: 0, outputTokens: 3780 }, nb21.pricing) -
        0.1134
    ) < 1e-9
  );

  // Gemini 3.1 Flash Lite Image (documented 1K=1120 @ $30/M image output = $0.0336)
  const fli = h.resolveModelInfo('gemini-3.1-flash-lite-image');
  assert.equal(fli.family, 'Gemini');
  assert.equal(fli.label, 'Gemini 3.1 Flash Lite Image');
  assert.equal(fli.shortName, 'flash-3.1-lite-img');
  assert.equal(fli.pricing?.input, 0.25);
  assert.equal(fli.pricing?.output, 1.5);
  assert.equal(fli.pricing?.imageOutput, 30);
  const fliUsage = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-3.1-flash-lite-image', prompt: 'icon', imageDimensions: { width: 1024, height: 1024 } },
  });
  assert.equal(fliUsage.resolutionTier, '1K');
  assert.equal(fliUsage.outputTokens, 1120);
  assert.ok(
    Math.abs(
      h.computeStepCost({ isImageGenStep: true, inputTokens: 0, cacheReadTokens: 0, outputTokens: 1120 }, fli.pricing) -
        0.0336
    ) < 1e-9
  );

  // Mythos family inference (without 'claude-' prefix to exercise MYTHOS branch) & Carbon orchestrator guard
  assert.equal(h.inferFamilyFromProviderOrKey('mythos-5-2'), 'Claude');
  assert.equal(h.isCarbonModelIdentifier('orchestrator-mythos-5-2', '', 'Orchestrator (Mythos 5.2)', 'gemini-pro-orchestrator'), false);
});

test('Gemini Helium, Nano Banana 3 (with 8K tier), and GPT-6.3 Astra / Healthcare models resolve official pricing and display rules', async () => {
  const dec19Ms = Date.parse('2026-12-19T10:15:00Z');
  const h = backendHarness({ clock: () => dec19Ms });

  // 1) Gemini Helium standalone, effort tiers, and Gemini 4 aliases ($1.50 / $0.075 / $7.50)
  const heliumCases = [
    ['gemini-helium', 'Gemini Helium', 'helium', 'helium'],
    ['gemini-helium-max', 'Gemini Helium (Max)', 'helium-max', 'helium max'],
    ['gemini-helium-xhigh', 'Gemini Helium (XHigh)', 'helium-xhigh', 'helium xhigh'],
    ['gemini-helium-high', 'Gemini Helium (High)', 'helium-high', 'helium high'],
    ['gemini-helium-medium', 'Gemini Helium (Medium)', 'helium', 'helium'],
    ['gemini-helium-low', 'Gemini Helium (Low)', 'helium-low', 'helium low'],
    ['gemini-helium-tiered', 'Gemini Helium (Tiered)', 'helium', 'helium'],
    ['gemini-helium-preview', 'Gemini Helium', 'helium', 'helium'],
    ['gemini-4-helium', 'Gemini Helium', 'helium', 'helium'],
    ['gemini-4-helium-max', 'Gemini Helium (Max)', 'helium-max', 'helium max'],
    ['gemini-4-helium-xhigh', 'Gemini Helium (XHigh)', 'helium-xhigh', 'helium xhigh'],
    ['gemini-4-helium-high', 'Gemini Helium (High)', 'helium-high', 'helium high'],
    ['gemini-4-helium-medium', 'Gemini Helium (Medium)', 'helium', 'helium'],
    ['gemini-4-helium-low', 'Gemini Helium (Low)', 'helium-low', 'helium low'],
  ];
  for (const [id, label, shortName, formattedShort] of heliumCases) {
    const info = h.resolveModelInfo(id, new Map(), '', '', '', dec19Ms);
    assert.equal(info.family, 'Gemini', `${id} family`);
    assert.equal(info.label, label, `${id} label`);
    assert.equal(info.shortName, shortName, `${id} shortName`);
    assert.equal(info.pricing?.input, 1.5, `${id} input`);
    assert.equal(info.pricing?.cache, 0.075, `${id} cache`);
    assert.equal(info.pricing?.output, 7.5, `${id} output`);
    assert.equal(
      resolveModelDisplayInfo({ modelKey: id, modelShort: info.shortName, modelLabel: info.label, modelUpstream: id }, { modelDisplayMode: 'short' }).text,
      formattedShort,
      `${id} formatted short`
    );
  }

  // Helium family inference & non-Carbon/Neon/Argon guards
  assert.equal(h.inferFamilyFromProviderOrKey('helium-preview'), 'Gemini');
  assert.equal(h.inferFamilyFromProviderOrKey('nano-banana-4'), 'Gemini');
  assert.equal(h.isCarbonModelIdentifier('gemini-helium', '', 'Gemini Helium', 'gemini-pro-orchestrator'), false);
  assert.equal(h.isNeonModelIdentifier('gemini-helium-worker-agy', '', 'Orchestrator Worker (Helium)'), false);
  assert.equal(h.isArgonModelIdentifier('gemini-4-helium-worker-agy', '', 'Orchestrator Worker (Helium)'), false);

  // 2) Gemini Helium as Orchestrator Worker (end-to-end telemetry extraction + pricing + display)
  const HELIUM_WORKER_PH = 'MODEL_PLACEHOLDER_M951';
  const HELIUM4_WORKER_PH = 'MODEL_PLACEHOLDER_M952';
  const hWorker = backendHarness({
    clock: () => dec19Ms,
    summaries: { heliumOrch: { stepCount: 2 } },
    trajectories: {
      heliumOrch: {
        trajectory: {
          steps: [step(1, HELIUM_WORKER_PH), step(2, HELIUM4_WORKER_PH)],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: HELIUM_WORKER_PH,
                responseModel: 'gemini-helium-worker-agy',
                modelDisplayName: 'Gemini Flash',
              },
              plannerConfig: {
                planModel: ORCH_NEON,
                modelName: 'gemini-pro-orchestrator-neon',
                planExecuteConfig: { executionModel: HELIUM_WORKER_PH },
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: HELIUM4_WORKER_PH,
                responseModel: 'gemini-4-helium-worker-agy',
                modelDisplayName: 'Gemini 4 Helium',
              },
              plannerConfig: {
                planModel: ORCH_NEON,
                modelName: 'gemini-pro-orchestrator-neon',
                planExecuteConfig: { executionModel: HELIUM4_WORKER_PH },
              },
            },
          ],
        },
      },
    },
  });
  const pWorker = await hWorker.buildTelemetryPayloadInternal('heliumOrch');
  const w1 = pWorker.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const w2 = pWorker.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  assert.equal(w1.modelLabel, 'Orchestrator Worker (Helium)');
  assert.equal(w1.modelShort, 'helium');
  assert.equal(w1.modelUpstream, 'gemini-helium-worker-agy (helium)');
  assert.equal(w1.family, 'Gemini');
  assert.equal(w1.costUsd, 0.0097);
  assert.equal(resolveModelDisplayInfo(w1, { orchestratorIdMode: 'compact' }).text, 'worker-agy-helium');
  assert.equal(resolveModelDisplayInfo(w1, { orchestratorIdMode: 'full' }).text, 'gemini-helium-worker-agy (helium)');
  assert.equal(w2.modelLabel, 'Orchestrator Worker (Helium)');
  assert.equal(w2.modelShort, 'helium');
  assert.equal(w2.modelUpstream, 'gemini-4-helium-worker-agy (helium)');
  assert.equal(w2.costUsd, 0.0097);
  assert.equal(resolveModelDisplayInfo(w2, { orchestratorIdMode: 'compact' }).text, 'worker-agy-helium');
  assert.equal(resolveModelDisplayInfo(w2, { orchestratorIdMode: 'full' }).text, 'gemini-4-helium-worker-agy (helium)');

  // 3) Gemini Nano Banana 3 (1K=1120, 2K=1680, 4K=3780, 8K=11340 @ $30/M image output; cache === input)
  for (const nbId of ['gemini-nano-banana-3', 'nano-banana-3']) {
    const nb3 = h.resolveModelInfo(nbId);
    assert.equal(nb3.family, 'Gemini', `${nbId} family`);
    assert.equal(nb3.label, 'Gemini Nano Banana 3', `${nbId} label`);
    assert.equal(nb3.shortName, 'nano-banana-3', `${nbId} shortName`);
    assert.equal(nb3.pricing?.input, 1.5, `${nbId} input`);
    assert.equal(nb3.pricing?.cache, 1.5, `${nbId} cache equals input (no context caching)`);
    assert.equal(nb3.pricing?.output, 7.5, `${nbId} output`);
    assert.equal(nb3.pricing?.imageOutput, 30, `${nbId} imageOutput`);
  }
  const nb21Alias = h.resolveModelInfo('nano-banana-2.1');
  assert.equal(nb21Alias.label, 'Gemini Nano Banana 2.1');
  assert.equal(nb21Alias.pricing?.cache, 1.5);
  assert.equal(nb21Alias.pricing?.imageOutput, 30);

  const nb3Pricing = h.resolveModelInfo('gemini-nano-banana-3').pricing;
  const nb3_1k = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-nano-banana-3', prompt: 'logo', imageDimensions: { width: 1024, height: 1024 } },
  });
  const nb3_2k = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-nano-banana-3', prompt: 'logo', imageDimensions: { width: 2048, height: 2048 } },
  });
  const nb3_4k = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-nano-banana-3', prompt: 'logo', imageDimensions: { width: 4096, height: 4096 } },
  });
  const nb3_8k_dims = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-nano-banana-3', prompt: 'poster', imageDimensions: { width: 8192, height: 8192 } },
  });
  const nb3_8k_16x9 = estimateImageGenStepUsage({
    generateImage: { modelName: 'nano-banana-3', prompt: 'cinema', imageDimensions: { width: 10880, height: 6120 } },
  });
  const nb3_8k_explicit = estimateImageGenStepUsage({
    generateImage: { modelName: 'gemini-nano-banana-3', prompt: 'upscale', imageSize: '8K' },
  });
  assert.deepEqual([nb3_1k.resolutionTier, nb3_1k.outputTokens], ['1K', 1120]);
  assert.deepEqual([nb3_2k.resolutionTier, nb3_2k.outputTokens], ['2K', 1680]);
  assert.deepEqual([nb3_4k.resolutionTier, nb3_4k.outputTokens], ['4K', 3780]);
  assert.deepEqual([nb3_8k_dims.resolutionTier, nb3_8k_dims.outputTokens], ['8K', 11340]);
  assert.deepEqual([nb3_8k_16x9.resolutionTier, nb3_8k_16x9.outputTokens], ['8K', 11340]);
  assert.deepEqual([nb3_8k_explicit.resolutionTier, nb3_8k_explicit.outputTokens], ['8K', 11340]);
  assert.ok(
    Math.abs(
      h.computeStepCost({ isImageGenStep: true, inputTokens: 0, cacheReadTokens: 0, outputTokens: 11340 }, nb3Pricing) -
        0.3402
    ) < 1e-9
  );
  // 4K-max image models clamp 8K resolution tier to their max 4K output tokens rather than falling back to 1K
  assert.equal(
    estimateImageGenStepUsage({ generateImage: { modelName: 'gemini-nano-banana-2.1', imageSize: '8K' } }).outputTokens,
    3780
  );
  assert.equal(
    estimateImageGenStepUsage({ generateImage: { modelName: 'gemini-3-pro-image', imageSize: '8K' } }).outputTokens,
    2000
  );
  assert.equal(
    estimateImageGenStepUsage({ generateImage: { modelName: 'gemini-3.1-flash-image', imageSize: '8K' } }).outputTokens,
    2520
  );

  // 4) OpenAI GPT-6.3 Astra & Healthcare configurations
  const openaiCases = [
    ['gpt-6.3-astra', 'GPT', 'gpt-6.3-astra', 8.0, 0.4, 40.0],
    ['gpt-6.3-astra-healthcare', 'GPT', 'gpt-6.3-astra-hc', 8.0, 0.4, 40.0],
    ['gpt-6.1-terra-healthcare', 'GPT', 'gpt-6.1-terra-hc', 1.0, 0.05, 5.0],
    ['gpt-6-luna-healthcare', 'GPT', 'gpt-6-luna-hc', 0.1, 0.01, 0.5],
  ];
  for (const [id, family, shortName, input, cache, output] of openaiCases) {
    const info = h.resolveModelInfo(id, new Map(), '', '', '', dec19Ms);
    assert.equal(info.family, family, `${id} family`);
    assert.equal(info.shortName, shortName, `${id} shortName`);
    assert.equal(info.pricing?.input, input, `${id} input`);
    assert.equal(info.pricing?.cache, cache, `${id} cache`);
    assert.equal(info.pricing?.output, output, `${id} output`);
  }

  // 5) Review regressions: orchestrator-worker-helium/neon with leaked planner display + direct alias formatting
  const leakedHeliumDirect = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M953',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator (Neon)',
    'orchestrator-worker-helium',
    dec19Ms
  );
  assert.equal(leakedHeliumDirect.label, 'Orchestrator Worker (Helium)');
  assert.equal(leakedHeliumDirect.shortName, 'helium');
  assert.equal(leakedHeliumDirect.pricing?.input, 1.5);
  assert.equal(leakedHeliumDirect.pricing?.output, 7.5);

  const leakedNeonDirect = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M954',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator (Carbon)',
    'orchestrator-worker-neon',
    dec19Ms
  );
  assert.equal(leakedNeonDirect.label, 'Orchestrator Worker (Neon)');
  assert.equal(leakedNeonDirect.shortName, 'neon');
  assert.equal(leakedNeonDirect.pricing?.input, 3.0);
  assert.equal(leakedNeonDirect.pricing?.output, 15.0);

  const hLeakedWorker = backendHarness({
    clock: () => dec19Ms,
    summaries: { leakedOrch: { stepCount: 1 } },
    trajectories: {
      leakedOrch: {
        trajectory: {
          steps: [step(1, 'MODEL_PLACEHOLDER_M953')],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M953',
                responseModel: 'orchestrator-worker-helium',
                modelDisplayName: 'Orchestrator (Neon)',
              },
            },
          ],
        },
      },
    },
  });
  const pLeaked = await hLeakedWorker.buildTelemetryPayloadInternal('leakedOrch');
  const lw1 = pLeaked.activeConversation.recentSteps[0];
  assert.equal(lw1.modelLabel, 'Orchestrator Worker (Helium)');
  assert.equal(lw1.modelShort, 'helium');
  assert.equal(lw1.modelUpstream, 'orchestrator-worker-helium');
  assert.equal(lw1.costUsd, 0.0097);
  assert.equal(
    resolveModelDisplayInfo(
      { modelKey: 'orchestrator-worker-helium', modelShort: 'helium', modelUpstream: 'orchestrator-worker-helium' },
      { orchestratorIdMode: 'compact' }
    ).text,
    'worker-agy-helium'
  );
  assert.equal(
    resolveModelDisplayInfo(
      { modelKey: 'orchestrator-worker-helium', modelShort: 'helium', modelUpstream: 'orchestrator-worker-helium' },
      { orchestratorIdMode: 'full' }
    ).text,
    'orchestrator-worker-helium'
  );
  assert.equal(
    resolveModelDisplayInfo(
      { modelKey: 'orchestrator-worker-neon', modelShort: 'neon-4', modelUpstream: 'orchestrator-worker-neon' },
      { orchestratorIdMode: 'compact' }
    ).text,
    'worker-agy-neon'
  );

  // 6) Review regressions: Extra / Extra High / Minimal display & slug tiers
  const extraHelium = h.resolveModelInfo('MODEL_PLACEHOLDER_M955', new Map(), 'API_PROVIDER_GOOGLE_GEMINI', 'Gemini Helium (Extra)', '', dec19Ms);
  assert.equal(extraHelium.baseLabel, 'Gemini Helium');
  assert.equal(extraHelium.shortName, 'helium-xhigh');
  assert.equal(extraHelium.pricing?.input, 1.5);
  assert.equal(extraHelium.pricing?.output, 7.5);
  const extraNeon = h.resolveModelInfo('MODEL_PLACEHOLDER_M956', new Map(), 'API_PROVIDER_GOOGLE_GEMINI', 'Gemini Neon (Extra)', '', dec19Ms);
  assert.equal(extraNeon.baseLabel, 'Gemini Neon');
  assert.equal(extraNeon.shortName, 'neon-xhigh');
  assert.equal(extraNeon.pricing?.input, 3.0);
  const minimalHelium = h.resolveModelInfo('gemini-helium-minimal', new Map(), '', '', '', dec19Ms);
  assert.equal(minimalHelium.label, 'Gemini Helium (Minimal)');
  assert.equal(minimalHelium.baseLabel, 'Gemini Helium');
  assert.equal(minimalHelium.shortName, 'helium-minimal');
  assert.equal(minimalHelium.pricing?.input, 1.5);
  const minimalHelium4 = h.resolveModelInfo('gemini-4-helium-minimal', new Map(), '', '', '', dec19Ms);
  assert.equal(minimalHelium4.label, 'Gemini Helium (Minimal)');
  assert.equal(minimalHelium4.shortName, 'helium-minimal');
  assert.equal(
    resolveModelDisplayInfo(
      { modelLabel: 'Gemini Helium (Extra)', modelShort: 'helium', modelUpstream: 'gemini-helium' },
      { modelDisplayMode: 'upstream' }
    ).text,
    'gemini-helium xhigh'
  );
  assert.equal(
    resolveModelDisplayInfo(
      { modelLabel: 'Gemini Helium (Extra)', modelShort: 'helium-xhigh', modelUpstream: 'gemini-helium-extra' },
      { modelDisplayMode: 'upstream' }
    ).text,
    'gemini-helium-extra'
  );
  assert.deepEqual({ ...h.parseCliModelAndEffort('Gemini Helium (Extra)') }, {
    modelName: 'Gemini Helium',
    effort: 'xhigh',
  });
  assert.deepEqual({ ...h.parseCliModelAndEffort('Gemini Helium', 'EFFORT_EXTRA') }, {
    modelName: 'Gemini Helium',
    effort: 'xhigh',
  });
  assert.deepEqual({ ...h.parseCliModelAndEffort('Gemini Helium', 'EFFORT_EXTRA_HIGH') }, {
    modelName: 'Gemini Helium',
    effort: 'xhigh',
  });

  // Round-2 P1 regression: M537 (Neon planner placeholder) + orchestrator-worker-helium / gemini-helium-worker-agy must price as Helium ($0.0097), never Neon ($0.0193), and never append (neon-4)
  const hM537HeliumWorker = backendHarness({
    clock: () => dec19Ms,
    summaries: { m537Helium: { stepCount: 2 } },
    trajectories: {
      m537Helium: {
        trajectory: {
          steps: [
            step(1, 'MODEL_PLACEHOLDER_M537'),
            step(2, 'MODEL_PLACEHOLDER_M537'),
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                responseModel: 'orchestrator-worker-helium',
                modelDisplayName: 'Orchestrator (Neon)',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                responseModel: 'gemini-helium-worker-agy',
                modelDisplayName: 'Orchestrator (Neon)',
              },
            },
          ],
        },
      },
    },
  });
  const pM537 = await hM537HeliumWorker.buildTelemetryPayloadInternal('m537Helium');
  const hw1 = pM537.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const hw2 = pM537.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  assert.equal(hw1.modelLabel, 'Orchestrator Worker (Helium)');
  assert.equal(hw1.modelShort, 'helium');
  assert.equal(hw1.modelUpstream, 'orchestrator-worker-helium');
  assert.equal(hw1.costUsd, 0.0097);
  assert.equal(resolveModelDisplayInfo(hw1, { orchestratorIdMode: 'compact' }).text, 'worker-agy-helium');
  assert.equal(resolveModelDisplayInfo(hw1, { orchestratorIdMode: 'full' }).text, 'orchestrator-worker-helium');
  assert.equal(hw2.modelLabel, 'Orchestrator Worker (Helium)');
  assert.equal(hw2.modelShort, 'helium');
  assert.equal(hw2.modelUpstream, 'gemini-helium-worker-agy (helium)');
  assert.equal(hw2.costUsd, 0.0097);
  // Direct resolveModelInfo without pre-rewritten display name also overrides M537 planner with explicit worker responseModel
  const directM537Worker = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M537',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator (Neon)',
    'orchestrator-worker-helium',
    dec19Ms
  );
  assert.equal(directM537Worker.label, 'Orchestrator Worker (Helium)');
  assert.equal(directM537Worker.shortName, 'helium');
  assert.equal(directM537Worker.pricing?.input, 1.5);
  assert.equal(h.formatUpstreamModelId('orchestrator-worker-helium', directM537Worker), 'orchestrator-worker-helium');

  // 7) Review regressions: Long-context tiered pricing (GPT >272K, Claude Haiku 5.5 >100K, Gemini 3.1 Pro >200K)
  const astraPricing = h.resolveModelInfo('gpt-6.3-astra').pricing;
  // Exactly 272,000 total input tokens -> short context ($8 / $0.40 / $40)
  assert.ok(
    Math.abs(
      h.computeStepCost({ inputTokens: 200_000, cacheReadTokens: 72_000, outputTokens: 10_000 }, astraPricing) -
        (0.2 * 8 + 0.072 * 0.4 + 0.01 * 40)
    ) < 1e-9
  );
  // 272,001 total input tokens -> long context ($16 / $0.80 / $60)
  assert.ok(
    Math.abs(
      h.computeStepCost({ inputTokens: 200_001, cacheReadTokens: 72_000, outputTokens: 10_000 }, astraPricing) -
        (0.200001 * 16 + 0.072 * 0.8 + 0.01 * 60)
    ) < 1e-9
  );
  // 300,000 uncached input tokens on GPT-6.3 Astra -> $4.80 (not $2.40)
  assert.ok(
    Math.abs(h.computeStepCost({ inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 0 }, astraPricing) - 4.8) < 1e-9
  );
  // GPT-6.1 Terra Healthcare & GPT-6 Luna Healthcare long-context rates
  assert.ok(
    Math.abs(
      h.computeStepCost(
        { inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 100_000 },
        h.resolveModelInfo('gpt-6.1-terra-healthcare').pricing
      ) - (0.3 * 2.0 + 0.1 * 7.5)
    ) < 1e-9
  );
  assert.ok(
    Math.abs(
      h.computeStepCost(
        { inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 100_000 },
        h.resolveModelInfo('gpt-6-luna-healthcare').pricing
      ) - (0.3 * 0.2 + 0.1 * 0.75)
    ) < 1e-9
  );
  // Claude Haiku 5.5 (>100,000 prompt tokens -> $0.50 / $0.05 / $2.50)
  const haiku55Pricing = h.resolveModelInfo('claude-haiku-5-5').pricing;
  assert.ok(
    Math.abs(h.computeStepCost({ inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000 }, haiku55Pricing) - (0.1 * 0.1 + 0.01 * 0.5)) < 1e-9
  );
  assert.ok(
    Math.abs(h.computeStepCost({ inputTokens: 100_001, cacheReadTokens: 0, outputTokens: 10_000 }, haiku55Pricing) - (0.100001 * 0.5 + 0.01 * 2.5)) < 1e-9
  );
  // Gemini 3.1 Pro (>200,000 prompt tokens -> $4.00 / $0.40 / $18.00)
  const pro31Pricing = h.resolveModelInfo('gemini-3.1-pro').pricing;
  assert.ok(
    Math.abs(h.computeStepCost({ inputTokens: 200_000, cacheReadTokens: 0, outputTokens: 10_000 }, pro31Pricing) - (0.2 * 2.0 + 0.01 * 12.0)) < 1e-9
  );
  assert.ok(
    Math.abs(h.computeStepCost({ inputTokens: 200_001, cacheReadTokens: 0, outputTokens: 10_000 }, pro31Pricing) - (0.200001 * 4.0 + 0.01 * 18.0)) < 1e-9
  );
  // End-to-end telemetry consistency (inCostUsd + cacheCostUsd + outCostUsd === costUsd & savedCost uses longContext rates)
  const hLongCtx = backendHarness({
    clock: () => dec19Ms,
    summaries: { longCtx: { stepCount: 1 } },
    trajectories: {
      longCtx: {
        trajectory: {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                sourceTrajectoryStepInfo: { stepIndex: 1 },
                createdAt: new Date(dec19Ms - 5_000).toISOString(),
                completedAt: new Date(dec19Ms - 1_000).toISOString(),
                modelUsage: {
                  model: 'gpt-6.3-astra',
                  apiProvider: 'API_PROVIDER_OPENAI',
                  inputTokens: '200000',
                  cacheReadTokens: '100000',
                  outputTokens: '10000',
                },
              },
            },
          ],
        },
      },
    },
  });
  const pLong = await hLongCtx.buildTelemetryPayloadInternal('longCtx');
  const ls1 = pLong.activeConversation.recentSteps[0];
  // 0.2M * $16 = $3.20; 0.1M * $0.80 = $0.08; 0.01M * $60 = $0.60 => total $3.88
  assert.equal(ls1.inCostUsd, 3.2);
  assert.equal(ls1.cacheCostUsd, 0.08);
  assert.equal(ls1.outCostUsd, 0.6);
  assert.equal(ls1.costUsd, 3.88);
  assert.equal(pLong.consumption.account.costUsd, 3.88);

  // 8) Review regressions: Nano Banana 3 direct upsampling billing (1,120 input tokens/image; actual output tier capped at requested tier)
  const upscale512to4k = estimateImageGenStepUsage({
    metadata: {
      toolCall: {
        argumentsJson: JSON.stringify({
          generation_config: { image_config: { task: 'upscale' } },
          response_format: { image_size: '4K' },
          ImagePaths: ['small_512.png'],
        }),
      },
    },
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      imageDimensions: { width: 2048, height: 2048 },
    },
  });
  assert.equal(upscale512to4k.inputTokens, 1120);
  assert.equal(upscale512to4k.resolutionTier, '2K');
  assert.equal(upscale512to4k.outputTokens, 1680);

  const upscaleDefaultTier = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      task: 'UPSCALE',
    },
  });
  assert.equal(upscaleDefaultTier.inputTokens, 1120);
  assert.equal(upscaleDefaultTier.resolutionTier, '2K');
  assert.equal(upscaleDefaultTier.outputTokens, 1680);

  const upscaleCappedAndMulti = estimateImageGenStepUsage({
    metadata: {
      toolCall: {
        argumentsJson: JSON.stringify({
          task: 'upscale',
          imageSize: '2K',
          ImagePaths: ['a.png', 'b.png'],
        }),
      },
    },
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      imageDimensions: { width: 4096, height: 4096 },
    },
  });
  assert.equal(upscaleCappedAndMulti.inputTokens, 2240);
  assert.equal(upscaleCappedAndMulti.resolutionTier, '2K');
  assert.equal(upscaleCappedAndMulti.outputTokens, 3360);

  const upscaleGenConfig4k = estimateImageGenStepUsage({
    metadata: {
      toolCall: {
        argumentsJson: JSON.stringify({
          generationConfig: { imageConfig: { task: 'upscale', imageSize: '4K' } },
          ImagePaths: ['photo_2k.png'],
        }),
      },
    },
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      imageDimensions: { width: 4096, height: 4096 },
    },
  });
  assert.equal(upscaleGenConfig4k.inputTokens, 1120);
  assert.equal(upscaleGenConfig4k.resolutionTier, '4K');
  assert.equal(upscaleGenConfig4k.outputTokens, 3780);

  // resolveStepPricing idempotency: long-resolved pricing passed back with short step still resolves short rate
  const astraLongResolved = h.resolveStepPricing(
    { inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 0 },
    astraPricing
  );
  assert.equal(astraLongResolved.input, 16);
  const astraShortReResolved = h.resolveStepPricing(
    { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0 },
    astraLongResolved
  );
  assert.equal(astraShortReResolved.input, 8);

  // Round-2 P2 regressions: gpt-5.6 / gpt-5.6-sol promo phase longContext ($8/$0.80/$30) & gpt-5.6-cyber longContext ($25/$2.50/$112.50)
  const promoOctMs = Date.parse('2026-10-15T00:00:00Z');
  const gpt56Pricing = h.resolveModelInfo('gpt-5.6', new Map(), '', '', '', dec19Ms).pricing;
  assert.ok(
    Math.abs(
      h.computeStepCost({ createdAtMs: promoOctMs, inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 0 }, gpt56Pricing) -
        2.4
    ) < 1e-9
  );
  assert.ok(
    Math.abs(
      h.computeStepCost({ createdAtMs: promoOctMs, inputTokens: 200_000, cacheReadTokens: 0, outputTokens: 0 }, gpt56Pricing) -
        0.8
    ) < 1e-9
  );
  const gpt56SolPricing = h.resolveModelInfo('gpt-5.6-sol', new Map(), '', '', '', dec19Ms).pricing;
  assert.ok(
    Math.abs(
      h.computeStepCost(
        { createdAtMs: promoOctMs, inputTokens: 300_000, cacheReadTokens: 100_000, outputTokens: 100_000 },
        gpt56SolPricing
      ) - (0.3 * 8 + 0.1 * 0.8 + 0.1 * 30)
    ) < 1e-9
  );
  const gpt56CyberPricing = h.resolveModelInfo('gpt-5.6-cyber').pricing;
  assert.ok(
    Math.abs(
      h.computeStepCost({ inputTokens: 300_000, cacheReadTokens: 100_000, outputTokens: 100_000 }, gpt56CyberPricing) -
        (0.3 * 25 + 0.1 * 2.5 + 0.1 * 112.5)
    ) < 1e-9
  );

  // Round-2 P2 regression: nested generateImage.generationConfig.imageConfig.imageSize & snake_case equivalent on direct upsampling
  const upscaleGiNestedCamel = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      generationConfig: { imageConfig: { task: 'upscale', imageSize: '4K' } },
      imageDimensions: { width: 4096, height: 4096 },
    },
  });
  assert.equal(upscaleGiNestedCamel.inputTokens, 1120);
  assert.equal(upscaleGiNestedCamel.resolutionTier, '4K');
  assert.equal(upscaleGiNestedCamel.outputTokens, 3780);

  const upscaleGiNestedSnake = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      generation_config: { image_config: { task: 'upscale', image_size: '4K' } },
      imageDimensions: { width: 4096, height: 4096 },
    },
  });
  assert.equal(upscaleGiNestedSnake.inputTokens, 1120);
  assert.equal(upscaleGiNestedSnake.resolutionTier, '4K');
  assert.equal(upscaleGiNestedSnake.outputTokens, 3780);

  // Round-3 P2 regression: generateImage.input multi-image upsampling parity with args.input
  const upscaleGiMultiInput = estimateImageGenStepUsage({
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      generation_config: { image_config: { task: 'upscale' } },
      response_format: { image_size: '4K' },
      input: [
        { type: 'image', mime_type: 'image/png', data: 'aaa' },
        { type: 'image', mime_type: 'image/png', data: 'bbb' },
      ],
      imageDimensions: { width: 4096, height: 4096 },
    },
  });
  assert.equal(upscaleGiMultiInput.inputTokens, 2240);
  assert.equal(upscaleGiMultiInput.resolutionTier, '4K');
  assert.equal(upscaleGiMultiInput.outputTokens, 7560);

  // Round-3 P1 regressions: explicit worker isolation (uncatalogued workers stay unpriced; hydrogen aliases resolve cleanly)
  const orchNeonWithHydroWorker = h.resolveModelInfo(
    'gemini-pro-orchestrator-neon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'orchestrator-worker-hydrogen',
    dec19Ms
  );
  assert.equal(orchNeonWithHydroWorker.label, 'Orchestrator Worker (Hydrogen)');
  assert.equal(orchNeonWithHydroWorker.shortName, 'hydrogen');
  assert.equal(orchNeonWithHydroWorker.pricing?.input, 1.5);

  const m669WithHydroAlias = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M669',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'orchestrator-worker-hydrogen',
    dec19Ms
  );
  assert.equal(m669WithHydroAlias.label, 'Orchestrator Worker (Hydrogen)');
  assert.equal(m669WithHydroAlias.shortName, 'hydrogen');
  assert.equal(m669WithHydroAlias.pricing?.input, 1.5);

  const m537WithUncatWorker = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M537',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 4 Neon',
    'orchestrator-worker-uncatalogued',
    dec19Ms
  );
  assert.equal(m537WithUncatWorker.label, 'Orchestrator Worker (Uncatalogued)');
  assert.equal(m537WithUncatWorker.pricing, null);
  assert.equal(h.computeStepCost({ inputTokens: 1000, cacheReadTokens: 0, outputTokens: 1000 }, m537WithUncatWorker.pricing), null);

  // Round-3 P2 regressions: M669 + gemini-helium-worker-agy conflict & M537 worker response not polluting subsequent planner step
  const hWorkerIsolation = backendHarness({
    clock: () => dec19Ms,
    summaries: { workerIso: { stepCount: 4 } },
    trajectories: {
      workerIso: {
        trajectory: {
          steps: [
            step(1, 'MODEL_PLACEHOLDER_M669'),
            step(2, 'MODEL_PLACEHOLDER_M669'),
            step(3, 'MODEL_PLACEHOLDER_M537'),
            step(4, 'MODEL_PLACEHOLDER_M537'),
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M669',
                responseModel: 'gemini-helium-worker-agy',
                modelDisplayName: 'Gemini Flash',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M669',
                responseModel: 'gemini-flash-worker-agy',
                modelDisplayName: 'Gemini Flash',
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                responseModel: 'orchestrator-worker-helium',
                modelDisplayName: 'Orchestrator (Neon)',
              },
            },
            {
              stepIndices: [4],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                modelDisplayName: 'Orchestrator (Neon)',
              },
            },
          ],
        },
      },
    },
  });
  const pIso = await hWorkerIsolation.buildTelemetryPayloadInternal('workerIso');
  const iso1 = pIso.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const iso2 = pIso.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  const iso3 = pIso.activeConversation.recentSteps.find((s) => s.stepIndex === 3);
  const iso4 = pIso.activeConversation.recentSteps.find((s) => s.stepIndex === 4);

  assert.equal(iso1.modelLabel, 'Orchestrator Worker (Helium)');
  assert.equal(iso1.modelShort, 'helium');
  assert.equal(iso1.modelUpstream, 'gemini-helium-worker-agy (helium)');
  assert.equal(resolveModelDisplayInfo(iso1, { orchestratorIdMode: 'compact' }).text, 'worker-agy-helium');
  assert.equal(
    resolveModelDisplayInfo(
      { modelKey: 'MODEL_PLACEHOLDER_M669', modelUpstream: 'gemini-helium-worker-agy' },
      { orchestratorIdMode: 'compact' }
    ).text,
    'worker-agy-helium'
  );

  assert.equal(iso2.modelLabel, 'Orchestrator Worker (Hydrogen)');
  assert.equal(iso2.modelShort, 'hydrogen');
  assert.equal(iso2.modelUpstream, 'gemini-flash-worker-agy (hydrogen)');
  assert.equal(resolveModelDisplayInfo(iso2, { orchestratorIdMode: 'compact' }).text, 'worker-agy-hydrogen');
  const breakdownLabels = new Set(pIso.activeConversation.modelBreakdown.map((r) => r.label));
  assert.ok(breakdownLabels.has('Orchestrator Worker (Helium)'));
  assert.ok(breakdownLabels.has('Orchestrator Worker (Hydrogen)'));
  const globalBreakdownLabels = new Set(pIso.modelBreakdown.map((r) => r.label));
  assert.ok(globalBreakdownLabels.has('Orchestrator Worker (Helium)'));
  assert.ok(globalBreakdownLabels.has('Orchestrator Worker (Hydrogen)'));

  assert.equal(iso3.modelShort, 'helium');
  assert.equal(iso3.costUsd, 0.0097);
  assert.equal(resolveModelDisplayInfo(iso3, { orchestratorIdMode: 'compact' }).text, 'worker-agy-helium');

  assert.equal(iso4.modelLabel, 'Orchestrator (Neon)');
  assert.equal(iso4.modelShort, 'orch-neon');
  assert.equal(iso4.costUsd, 0.0193);
  assert.equal(resolveModelDisplayInfo(iso4, { orchestratorIdMode: 'compact' }).text, 'orchestrator-neon');

  // Round-3 P1 regression: stale imageGenTelemetry: 1 cache for Nano Banana 3 8K auto-upgrades to v2 (11,340 tokens / $0.3402)
  const nb3ModIso = new Date(dec19Ms).toISOString();
  const hNb3CacheUpgrade = backendHarness({
    clock: () => dec19Ms,
    summaries: {
      nb3Cached8k: {
        stepCount: 1,
        lastModifiedTime: nb3ModIso,
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
    },
    cache: {
      nb3Cached8k: {
        signature: `v10-model-identity:1:${nb3ModIso}`,
        title: 'NB3 8K legacy v1 cache',
        lastModifiedMs: dec19Ms,
        rawStepCount: 1,
        contextLimitTelemetry: true,
        speedClearedTelemetry: true,
        turnRailTelemetry: true,
        wakeupTurnTelemetry: true,
        contextGroupsTelemetry: 3,
        anomalyTelemetry: 1,
        imageGenTelemetry: 1,
        subagentRefs: [],
        steps: [
          {
            stepIndex: 1,
            createdAtMs: dec19Ms - 5_000,
            isComplete: true,
            isImageGenStep: true,
            modelKey: 'gemini-nano-banana-3',
            modelIdentityVersion: 1,
            modelSource: 'generateImage.modelName',
            responseModel: 'gemini-nano-banana-3',
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            inputTokens: 4,
            cacheReadTokens: 0,
            outputTokens: 2520,
            thinkingTokens: 0,
            responseTokens: 2520,
            contextBreakdown: null,
            toolResultsTokens: 0,
            measurementVersion: 5,
          },
        ],
      },
    },
    trajectories: {
      nb3Cached8k: {
        trajectory: {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_GENERATE_IMAGE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                sourceTrajectoryStepInfo: { stepIndex: 1 },
                createdAt: new Date(dec19Ms - 5_000).toISOString(),
                completedAt: new Date(dec19Ms - 1_000).toISOString(),
              },
              generateImage: {
                modelName: 'gemini-nano-banana-3',
                prompt: 'ultra crisp 8K poster',
                imageName: 'poster_8k.png',
                imageSize: '8K',
                imageDimensions: { width: 8192, height: 8192 },
                generatedImageUri: 'file:///tmp/poster_8k.png',
              },
            },
          ],
        },
      },
    },
  });
  const pNb3Upgraded = await hNb3CacheUpgrade.buildTelemetryPayloadInternal('nb3Cached8k');
  const upgradedStep = pNb3Upgraded.activeConversation.recentSteps[0];
  assert.equal(upgradedStep.outputTokens, 11340);
  assert.equal(Number(upgradedStep.outCostUsd.toFixed(4)), 0.3402);
  assert.equal(hNb3CacheUpgrade.getCachedTrajectory('nb3Cached8k')?.imageGenTelemetry, 2);

  // Round-4 P1 regression: uncatalogued *-worker-agy under M537 / M669 stays strictly unpriced and keeps its own upstream ID
  const hUncatWorkerAgy = backendHarness({
    clock: () => dec19Ms,
    summaries: { uncatWorkerAgy: { stepCount: 5 } },
    trajectories: {
      uncatWorkerAgy: {
        trajectory: {
          steps: [
            step(1, 'MODEL_PLACEHOLDER_M537'),
            step(2, 'MODEL_PLACEHOLDER_M669'),
            step(3, 'MODEL_PLACEHOLDER_M537'),
            step(4, 'gemini-4-neon'),
            step(5, 'gemini-4-neon'),
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                responseModel: 'mystery-worker-agy',
                modelDisplayName: 'Orchestrator (Neon)',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M669',
                responseModel: 'mystery-worker-agy',
                modelDisplayName: 'Gemini Flash',
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                responseModel: 'gemini-argon-worker-agy',
                modelDisplayName: 'Orchestrator (Neon)',
              },
            },
            {
              stepIndices: [4],
              chatModel: {
                model: 'gemini-4-neon',
                responseModel: 'gemini-helium-worker-agy',
                modelDisplayName: 'Gemini 4 Neon',
              },
            },
            {
              stepIndices: [5],
              chatModel: {
                model: 'gemini-4-neon',
                modelDisplayName: 'Gemini 4 Neon',
              },
            },
          ],
        },
      },
    },
  });
  const pR4 = await hUncatWorkerAgy.buildTelemetryPayloadInternal('uncatWorkerAgy');
  const r4s1 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const r4s2 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  const r4s3 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 3);
  const r4s4 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 4);
  const r4s5 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 5);

  assert.equal(r4s1.costUsd, null);
  assert.equal(r4s1.modelUpstream, 'mystery-worker-agy');
  assert.equal(r4s2.costUsd, null);
  assert.equal(r4s2.modelUpstream, 'mystery-worker-agy');
  assert.equal(r4s3.costUsd, null);
  assert.equal(r4s3.modelUpstream, 'gemini-argon-worker-agy');

  // Round-4 P2 regression: ordinary gemini-4-neon step never inherits prior worker upstream
  assert.equal(r4s4.costUsd, 0.0097);
  assert.equal(r4s4.modelShort, 'helium');
  assert.equal(resolveModelDisplayInfo(r4s4, { orchestratorIdMode: 'compact' }).text, 'worker-agy-helium');
  assert.equal(r4s5.costUsd, 0.0193);
  assert.equal(r4s5.modelUpstream, 'gemini-4-neon');
  assert.equal(resolveModelDisplayInfo(r4s5, { modelDisplayMode: 'short' }).text, 'neon');
  assert.equal(resolveModelDisplayInfo(r4s5, { modelDisplayMode: 'upstream' }).text, 'gemini-4-neon');

  // Round-4 P2 regression: empty ImagePaths: [] must not mask generateImage.input, and non-empty lists never double-count
  const upscaleEmptyArgsMask = estimateImageGenStepUsage({
    metadata: {
      toolCall: {
        argumentsJson: JSON.stringify({ ImagePaths: [] }),
      },
    },
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      generation_config: { image_config: { task: 'upscale' } },
      response_format: { image_size: '4K' },
      input: [
        { type: 'image', mime_type: 'image/png', data: 'aaa' },
        { type: 'image', mime_type: 'image/png', data: 'bbb' },
      ],
      imageDimensions: { width: 4096, height: 4096 },
    },
  });
  assert.equal(upscaleEmptyArgsMask.inputTokens, 2240);
  assert.equal(upscaleEmptyArgsMask.outputTokens, 7560);

  const upscaleBothPopulatedNoDouble = estimateImageGenStepUsage({
    metadata: {
      toolCall: {
        argumentsJson: JSON.stringify({ ImagePaths: ['a.png', 'b.png'] }),
      },
    },
    generateImage: {
      modelName: 'gemini-nano-banana-3',
      generation_config: { image_config: { task: 'upscale' } },
      response_format: { image_size: '4K' },
      input: [
        { type: 'image', mime_type: 'image/png', data: 'aaa' },
        { type: 'image', mime_type: 'image/png', data: 'bbb' },
      ],
      imageDimensions: { width: 4096, height: 4096 },
    },
  });
  assert.equal(upscaleBothPopulatedNoDouble.inputTokens, 2240);
  assert.equal(upscaleBothPopulatedNoDouble.outputTokens, 7560);

  // Round-4 P2 regression: Hydrogen worker aliases preserve true upstream IDs in orchestratorIdMode: 'full'
  assert.equal(
    resolveModelDisplayInfo(
      { modelLabel: 'Orchestrator Worker (Hydrogen)', modelUpstream: 'orchestrator-worker-hydrogen' },
      { orchestratorIdMode: 'full' }
    ).text,
    'orchestrator-worker-hydrogen'
  );
  assert.equal(
    resolveModelDisplayInfo(
      { modelLabel: 'Orchestrator Worker (Hydrogen)', modelUpstream: 'orchestrator-worker-hydrogen' },
      { orchestratorIdMode: 'compact' }
    ).text,
    'worker-agy-hydrogen'
  );
  assert.equal(
    resolveModelDisplayInfo(
      { modelLabel: 'Orchestrator Worker (Hydrogen)', modelUpstream: 'gemini-hydrogen-worker-agy (hydrogen-4)' },
      { orchestratorIdMode: 'full' }
    ).text,
    'gemini-hydrogen-worker-agy (hydrogen)'
  );
  assert.equal(
    resolveModelDisplayInfo(
      { modelLabel: 'Orchestrator Worker (Hydrogen)', modelUpstream: 'gemini-4-hydrogen-worker-agy' },
      { orchestratorIdMode: 'full' }
    ).text,
    'gemini-4-hydrogen-worker-agy (hydrogen)'
  );
  assert.equal(
    resolveModelDisplayInfo({ modelKey: 'MODEL_PLACEHOLDER_M669' }, { orchestratorIdMode: 'full' }).text,
    'gemini-flash-worker-agy (hydrogen)'
  );

  // Round-5 regressions: dynamic catalog unknown worker stays unpriced, and cross-worker fallback refuses variant conflicts
  const hR5 = backendHarness({
    clock: () => dec19Ms,
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Mystery Worker',
            modelId: 'mystery-worker-agy',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M951' },
          },
        ],
      },
    },
    summaries: { r5: { stepCount: 3 } },
    trajectories: {
      r5: {
        trajectory: {
          steps: [
            step(1, 'MODEL_PLACEHOLDER_M951'),
            step(2, 'MODEL_PLACEHOLDER_M959'),
            step(3, 'MODEL_PLACEHOLDER_M959'),
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M951',
                modelDisplayName: 'Gemini 4 Neon',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M959',
                responseModel: 'gemini-helium-worker-agy',
                modelDisplayName: 'Orchestrator Worker (Helium)',
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M959',
                modelDisplayName: 'Orchestrator Worker (Neon)',
              },
            },
          ],
        },
      },
    },
  });
  const pR5 = await hR5.buildTelemetryPayloadInternal('r5');
  const r5s1 = pR5.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const r5s3 = pR5.activeConversation.recentSteps.find((s) => s.stepIndex === 3);
  assert.equal(r5s1.costUsd, null);
  assert.equal(r5s1.modelUpstream, 'mystery-worker-agy');
  assert.equal(r5s3.costUsd, 0.0193);
  assert.equal(
    resolveModelDisplayInfo(r5s3, { orchestratorIdMode: 'compact' }).text,
    'worker-agy-neon'
  );
  assert.notEqual(
    resolveModelDisplayInfo(r5s3, { orchestratorIdMode: 'full' }).text,
    'gemini-helium-worker-agy (helium)'
  );
});

test('Gemini non-4 transition: Carbon/Argon non-4 pricing, opaque Orchestrator precedence, tier-preserving lookup, and mixed historical/new aggregation', async () => {
  const dec23Ms = Date.parse('2026-12-23T10:30:00Z');
  const h = backendHarness({ clock: () => dec23Ms });

  // 1) Non-4 Carbon & Argon slugs resolve post-Dec-1 and pre-Dec-1 phased rates & readable labels
  for (const [slug, expectedLabel, expectedShort] of [
    ['gemini-carbon', 'Gemini Carbon', 'carbon'],
    ['gemini-carbon-xhigh', 'Gemini Carbon (XHigh)', 'carbon-xhigh'],
    ['gemini-carbon-high', 'Gemini Carbon (High)', 'carbon-high'],
    ['gemini-carbon-medium', 'Gemini Carbon (Medium)', 'carbon'],
    ['gemini-carbon-low', 'Gemini Carbon (Low)', 'carbon-low'],
    ['gemini-argon', 'Gemini Argon', 'argon'],
    ['gemini-argon-high', 'Gemini Argon (High)', 'argon-high'],
    ['gemini-argon-medium', 'Gemini Argon (Medium)', 'argon'],
    ['gemini-argon-low', 'Gemini Argon (Low)', 'argon-low'],
    ['gemini-argon-b', 'Gemini Argon', 'argon'],
  ]) {
    const infoPost = h.resolveModelInfo(slug, new Map(), '', '', '', dec23Ms);
    assert.equal(infoPost.family, 'Gemini', `${slug} family`);
    assert.equal(infoPost.label, expectedLabel, `${slug} label`);
    assert.equal(infoPost.shortName, expectedShort, `${slug} shortName`);
    assert.deepEqual(
      [infoPost.pricing?.input, infoPost.pricing?.cache, infoPost.pricing?.output],
      [4.0, 0.2, 20.0],
      `${slug} post-Dec-1 rates`
    );
    const infoPre = h.resolveModelInfo(slug, new Map(), '', '', '', '2026-11-20T00:00:00Z');
    assert.deepEqual(
      [infoPre.pricing?.input, infoPre.pricing?.cache, infoPre.pricing?.output],
      [2.0, 0.1, 10.0],
      `${slug} pre-Dec-1 rates`
    );
  }
  // Unmapped placeholder + Gemini Carbon (Medium) display name prices cleanly instead of null
  const unmappedCarbon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M961',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini Carbon (Medium)',
    '',
    dec23Ms
  );
  assert.equal(unmappedCarbon.shortName, 'carbon');
  assert.equal(unmappedCarbon.pricing?.input, 4.0);
  assert.equal(unmappedCarbon.pricing?.output, 20.0);

  // 2) P0 opaque Orchestrator fix: gemini-pro-orchestrator as modelKey with Orchestrator (Neon) / Orchestrator Gemini Neon High prices at Neon ($3/$15), NEVER Carbon ($4/$20)
  const opaqueNeonParen = h.resolveModelInfo(
    'gemini-pro-orchestrator',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator (Neon)',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(opaqueNeonParen.shortName, 'orch-neon');
  assert.equal(opaqueNeonParen.baseLabel, 'Orchestrator (Neon)');
  assert.equal(opaqueNeonParen.pricing?.input, 3.0);
  assert.equal(opaqueNeonParen.pricing?.output, 15.0);
  assert.equal(
    h.formatUpstreamModelId('gemini-pro-orchestrator', opaqueNeonParen),
    'gemini-pro-orchestrator (neon)'
  );
  assert.equal(
    resolveModelDisplayInfo(
      {
        modelKey: 'gemini-pro-orchestrator',
        modelShort: opaqueNeonParen.shortName,
        modelLabel: opaqueNeonParen.label,
        modelUpstream: 'gemini-pro-orchestrator (neon)',
        responseModel: 'gemini-pro-orchestrator',
      },
      { orchestratorIdMode: 'full' }
    ).text,
    'gemini-pro-orchestrator (neon)',
    'Preserves real bare gemini-pro-orchestrator upstream route instead of fabricating -neon'
  );

  const opaqueNeonSpace = h.resolveModelInfo(
    'gemini-pro-orchestrator',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(opaqueNeonSpace.shortName, 'orch-neon');
  assert.equal(opaqueNeonSpace.baseLabel, 'Orchestrator (Neon)');
  assert.equal(opaqueNeonSpace.pricing?.input, 3.0);
  assert.equal(opaqueNeonSpace.pricing?.output, 15.0);
  assert.equal(
    resolveModelDisplayInfo(
      { modelLabel: 'Orchestrator Gemini Neon High', modelUpstream: 'gemini-pro-orchestrator' },
      { orchestratorIdMode: 'compact' }
    ).text,
    'orchestrator-neon'
  );
  assert.equal(
    resolveModelDisplayInfo(
      { modelLabel: 'Orchestrator Gemini Neon High', modelUpstream: 'gemini-pro-orchestrator' },
      { orchestratorIdMode: 'full' }
    ).text,
    'gemini-pro-orchestrator (neon)'
  );

  // Unknown space-separated Orchestrator variant stays unpriced and never falls back to Carbon
  const opaqueXenonSpace = h.resolveModelInfo(
    'gemini-pro-orchestrator',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Xenon High',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(opaqueXenonSpace.baseLabel, 'Orchestrator (Xenon)');
  assert.equal(opaqueXenonSpace.pricing, null);
  assert.equal(h.formatUpstreamModelId('gemini-pro-orchestrator', opaqueXenonSpace), 'gemini-pro-orchestrator');

  // Bare gemini-pro-orchestrator without conflicting variant still resolves to Carbon
  const bareCarbonOrch = h.resolveModelInfo(
    'gemini-pro-orchestrator',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(bareCarbonOrch.shortName, 'orch-carbon');
  assert.equal(bareCarbonOrch.pricing?.input, 4.0);

  // 3) P1 same-model tier-preserving lookup: tierless responseModel (gemini-4-neon / gemini-neon / gemini-3.8-flash-n)
  // preserves explicit display effort while keeping raw upstream responseModel intact in Full mode
  const neonHighOverTierless = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M962',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini Neon (High)',
    'gemini-4-neon',
    dec23Ms
  );
  assert.equal(neonHighOverTierless.shortName, 'neon-high');
  assert.equal(neonHighOverTierless.baseLabel, 'Gemini Neon');
  const neonHighDispShort = resolveModelDisplayInfo(
    {
      modelShort: neonHighOverTierless.shortName,
      modelLabel: neonHighOverTierless.label,
      modelUpstream: 'gemini-4-neon',
    },
    { modelDisplayMode: 'short' }
  );
  assert.equal(neonHighDispShort.text, 'neon high');
  const neonHighDispFull = resolveModelDisplayInfo(
    {
      modelShort: neonHighOverTierless.shortName,
      modelLabel: neonHighOverTierless.label,
      modelUpstream: 'gemini-4-neon',
    },
    { modelDisplayMode: 'upstream' }
  );
  assert.equal(neonHighDispFull.text, 'gemini-4-neon high');
  assert.equal(neonHighDispFull.title, 'gemini-4-neon');

  const neonSpaceExtraHigh = h.resolveModelInfo(
    'gemini-neon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini Neon Extra High',
    'gemini-neon',
    dec23Ms
  );
  assert.equal(neonSpaceExtraHigh.shortName, 'neon-xhigh');
  assert.equal(neonSpaceExtraHigh.baseLabel, 'Gemini Neon');

  // Mismatched display name must NEVER hijack pricing, grouping label, or Full-mode effort of a different model
  const mismatchedDisplay = h.resolveModelInfo(
    'gemini-4-neon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini Carbon (High)',
    'gemini-4-neon',
    dec23Ms
  );
  assert.equal(mismatchedDisplay.shortName, 'neon');
  assert.equal(mismatchedDisplay.label, 'Gemini Neon');
  assert.equal(mismatchedDisplay.baseLabel, 'Gemini Neon');
  assert.equal(mismatchedDisplay.pricing?.input, 3.0);
  assert.equal(
    resolveModelDisplayInfo(
      {
        modelShort: mismatchedDisplay.shortName,
        modelLabel: mismatchedDisplay.label,
        modelUpstream: 'gemini-4-neon',
      },
      { modelDisplayMode: 'upstream' }
    ).text,
    'gemini-4-neon',
    'Mismatched Carbon (High) display does not leak -high onto Neon in Full mode'
  );

  // Review P0 #1: M667 historical planner placeholder with explicit non-Carbon variants
  const m667Neon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M667',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(m667Neon.shortName, 'orch-neon');
  assert.equal(m667Neon.baseLabel, 'Orchestrator (Neon)');
  assert.equal(m667Neon.pricing?.input, 3.0);
  assert.equal(m667Neon.pricing?.output, 15.0);
  assert.equal(h.formatUpstreamModelId('gemini-pro-orchestrator', m667Neon), 'gemini-pro-orchestrator (neon)');

  const m667Xenon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M667',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Xenon High',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(m667Xenon.baseLabel, 'Orchestrator (Xenon)');
  assert.equal(m667Xenon.pricing, null);
  assert.equal(h.formatUpstreamModelId('gemini-pro-orchestrator', m667Xenon), 'gemini-pro-orchestrator');
  assert.equal(
    resolveModelDisplayInfo(
      {
        modelKey: 'MODEL_PLACEHOLDER_M667',
        modelLabel: 'Orchestrator Gemini Xenon High',
        modelUpstream: 'gemini-pro-orchestrator',
      },
      { orchestratorIdMode: 'compact' }
    ).text,
    'orchestrator-xenon'
  );
  assert.equal(
    resolveModelDisplayInfo(
      {
        modelKey: 'MODEL_PLACEHOLDER_M667',
        modelLabel: 'Orchestrator Gemini Xenon High',
        modelUpstream: 'gemini-pro-orchestrator',
      },
      { orchestratorIdMode: 'full' }
    ).text,
    'gemini-pro-orchestrator (xenon)'
  );

  // Review P0 #2: Unknown Argon shards stay unpriced even when paired with a recognizable display label
  for (const unknownShard of ['gemini-argon-z', 'gemini-4-argon-z']) {
    const directUnknown = h.resolveModelInfo(
      unknownShard,
      new Map(),
      'API_PROVIDER_GOOGLE_GEMINI',
      'Gemini Argon Medium',
      '',
      dec23Ms
    );
    assert.equal(directUnknown.pricing, null, `${unknownShard} must stay unpriced with display label`);
    const respUnknown = h.resolveModelInfo(
      'MODEL_PLACEHOLDER_M968',
      new Map(),
      'API_PROVIDER_GOOGLE_GEMINI',
      'Gemini Argon Medium',
      unknownShard,
      dec23Ms
    );
    assert.equal(respUnknown.pricing, null, `unmapped placeholder + ${unknownShard} must stay unpriced`);
  }

  // Review P0 #3: Leaked Orchestrator display must not override a concrete non-Orchestrator responseModel
  const leakedOrchOverCarbon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M969',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    'gemini-4-carbon',
    dec23Ms
  );
  assert.equal(leakedOrchOverCarbon.shortName, 'carbon');
  assert.equal(leakedOrchOverCarbon.label, 'Gemini Carbon');
  assert.equal(leakedOrchOverCarbon.baseLabel, 'Gemini Carbon');
  assert.equal(leakedOrchOverCarbon.pricing?.input, 4.0);
  assert.equal(h.formatUpstreamModelId('gemini-4-carbon', leakedOrchOverCarbon), 'gemini-4-carbon');
  const leakedOrchOverUnknown = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M969',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    'gemini-argon-z',
    dec23Ms
  );
  assert.equal(leakedOrchOverUnknown.pricing, null);

  // Review P1 #4: Tierless modelKey with explicit tiered responseModel must honor responseModel tier over conflicting display
  const flashHighRespOverLowDisplay = h.resolveModelInfo(
    'gemini-3.8-flash',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 3.8 Flash Low',
    'gemini-3.8-flash-high',
    dec23Ms
  );
  assert.equal(flashHighRespOverLowDisplay.shortName, 'flash-3.8-high');
  assert.equal(flashHighRespOverLowDisplay.label, 'Gemini 3.8 Flash (High)');
  assert.equal(flashHighRespOverLowDisplay.pricing?.input, 0.75);

  // Review P2 #6: Genuine orchestrator-* responseModel stays preserved in Full mode (never fabricated as gemini-pro-orchestrator-*)
  const realOrchNeonInfo = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M537',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator (Neon)',
    'orchestrator-neon',
    dec23Ms
  );
  assert.equal(h.formatUpstreamModelId('orchestrator-neon', realOrchNeonInfo), 'orchestrator-neon');
  assert.equal(
    resolveModelDisplayInfo(
      {
        modelKey: 'MODEL_PLACEHOLDER_M537',
        modelShort: 'orch-neon',
        modelLabel: 'Orchestrator (Neon)',
        modelUpstream: 'orchestrator-neon',
        responseModel: 'orchestrator-neon',
      },
      { orchestratorIdMode: 'full' }
    ).text,
    'orchestrator-neon'
  );

  // Review P1 #5 end-to-end: mislabeled Neon step alongside real Carbon step stays in separate Gemini Neon & Gemini Carbon rows
  const hSep = backendHarness({
    clock: () => dec23Ms,
    summaries: { sep: { stepCount: 2 } },
    trajectories: {
      sep: {
        trajectory: {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                sourceTrajectoryStepInfo: { stepIndex: 1 },
                createdAt: '2026-12-23T10:00:00Z',
                completedAt: '2026-12-23T10:00:04Z',
                modelUsage: {
                  model: 'gemini-4-carbon',
                  apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                  inputTokens: '1000000',
                  cacheReadTokens: '0',
                  outputTokens: '0',
                },
              },
            },
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                sourceTrajectoryStepInfo: { stepIndex: 2 },
                createdAt: '2026-12-23T10:05:00Z',
                completedAt: '2026-12-23T10:05:04Z',
                modelUsage: {
                  model: 'gemini-4-neon',
                  apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                  inputTokens: '1000000',
                  cacheReadTokens: '0',
                  outputTokens: '0',
                },
              },
            },
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'gemini-4-carbon',
                responseModel: 'gemini-4-carbon',
                modelDisplayName: 'Gemini Carbon (High)',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'gemini-4-neon',
                responseModel: 'gemini-4-neon',
                modelDisplayName: 'Gemini Carbon (High)',
              },
            },
          ],
        },
      },
    },
  });
  const pSep = await hSep.buildTelemetryPayloadInternal('sep');
  assert.equal(pSep.modelBreakdown.length, 2, 'Mislabeled Neon never merges into Gemini Carbon');
  const sepCarbon = pSep.modelBreakdown.find((m) => m.label === 'Gemini Carbon');
  const sepNeon = pSep.modelBreakdown.find((m) => m.label === 'Gemini Neon');
  assert.ok(sepCarbon && sepNeon);
  assert.equal(sepCarbon.calls, 1);
  assert.equal(sepCarbon.costUsd, 4.0);
  assert.equal(sepCarbon.shortName, 'carbon-high');
  assert.equal(sepNeon.calls, 1);
  assert.equal(sepNeon.costUsd, 3.0);
  assert.equal(sepNeon.shortName, 'neon');

  // Gemini 3.8 Flash (Low) over tierless gemini-3.8-flash-n gets accurate Low rate ($0.30, not $0.75)
  const flashLowOverShard = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M963',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 3.8 Flash (Low)',
    'gemini-3.8-flash-n',
    dec23Ms
  );
  assert.equal(flashLowOverShard.shortName, 'flash-3.8-low');
  assert.equal(flashLowOverShard.pricing?.input, 0.3);

  // 4) Hydrogen worker with non-4 vague display name ("Gemini Hydrogen") still resolves to Orchestrator Worker (Hydrogen)
  const hydroWorkerNon4Display = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M669',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini Hydrogen',
    '',
    dec23Ms
  );
  assert.equal(hydroWorkerNon4Display.label, 'Orchestrator Worker (Hydrogen)');
  assert.equal(hydroWorkerNon4Display.shortName, 'hydrogen');

  // 5) End-to-end mixed historical (Gemini 4 Neon) + new (Gemini Neon / Gemini Neon Extra High) aggregation
  // merges into ONE Gemini Neon bucket with tierless base shortName ('neon'), zero duplicate rows, and accurate costs.
  const makeTimedStep = (idx, model, createdIso) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: idx },
      createdAt: createdIso,
      completedAt: new Date(Date.parse(createdIso) + 4_000).toISOString(),
      modelUsage: {
        model,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '1000000',
        cacheReadTokens: '0',
        outputTokens: '0',
      },
    },
  });
  const hMixed = backendHarness({
    clock: () => dec23Ms,
    summaries: { mixed: { stepCount: 4 } },
    trajectories: {
      mixed: {
        trajectory: {
          steps: [
            makeTimedStep(1, 'MODEL_PLACEHOLDER_M535', '2026-12-23T10:00:00Z'),
            makeTimedStep(2, 'MODEL_PLACEHOLDER_M962', '2026-12-23T10:05:00Z'),
            makeTimedStep(3, 'gemini-neon', '2026-12-23T10:10:00Z'),
            makeTimedStep(4, 'gemini-pro-orchestrator', '2026-12-23T10:15:00Z'),
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M535',
                responseModel: 'gemini-4-neon',
                modelDisplayName: 'Gemini 4 Neon (XHigh)',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M962',
                responseModel: 'gemini-4-neon',
                modelDisplayName: 'Gemini Neon (High)',
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: 'gemini-neon',
                responseModel: 'gemini-neon',
                modelDisplayName: 'Gemini Neon Extra High',
              },
            },
            {
              stepIndices: [4],
              chatModel: {
                model: 'gemini-pro-orchestrator',
                responseModel: 'gemini-pro-orchestrator',
                modelDisplayName: 'Orchestrator Gemini Neon High',
              },
            },
          ],
        },
      },
    },
  });
  const pMixed = await hMixed.buildTelemetryPayloadInternal('mixed');
  assert.equal(pMixed.consumption.account.unpricedCalls, 0);
  // 4 steps x 1M input @ $3.00 = $12.00 (step 4 MUST be $3 Neon, not $4 Carbon!)
  assert.equal(pMixed.consumption.account.costUsd, 12.0);
  const neonRows = pMixed.modelBreakdown.filter((m) => m.label === 'Gemini Neon');
  assert.equal(neonRows.length, 1, 'Legacy Gemini 4 Neon + Gemini Neon + Gemini Neon Extra High merge into 1 row');
  assert.equal(neonRows[0].calls, 3);
  assert.equal(neonRows[0].shortName, 'neon', 'Mixed-tier group settles on tierless base shortName');
  assert.equal(
    pMixed.modelBreakdown.some((m) => /Gemini 4/i.test(m.label)),
    false,
    'No split Gemini 4 row remains'
  );
  const orchNeonRow = pMixed.modelBreakdown.find((m) => m.label === 'Orchestrator (Neon)');
  assert.ok(orchNeonRow);
  assert.equal(orchNeonRow.calls, 1);
  assert.equal(orchNeonRow.costUsd, 3.0);

  // MergeModelsByDisplayName also merges legacy synthetic Gemini 4 Carbon + Gemini Carbon payloads in ConsumptionView
  const mergedLegacyAndNew = mergeModelsByDisplayName(
    [
      { label: 'Gemini 4 Carbon', shortName: 'carbon-4', calls: 2, totalTokens: 2000, costUsd: 0.02 },
      { label: 'Gemini Carbon', shortName: 'carbon', calls: 3, totalTokens: 3000, costUsd: 0.03 },
    ],
    { modelDisplayMode: 'short' },
    { preferLabelInShort: true }
  );
  assert.equal(mergedLegacyAndNew.length, 1);
  assert.equal(mergedLegacyAndNew[0].displayText, 'Gemini Carbon');
  assert.equal(mergedLegacyAndNew[0].calls, 5);

  // Round-2 Review P0 #1: Mapped planner placeholders never override concrete responses
  const m537OverCarbon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M537',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    'gemini-4-carbon',
    dec23Ms
  );
  assert.equal(m537OverCarbon.shortName, 'carbon');
  assert.equal(m537OverCarbon.label, 'Gemini Carbon');
  assert.equal(m537OverCarbon.baseLabel, 'Gemini Carbon');
  assert.equal(m537OverCarbon.pricing?.input, 4.0);

  const m667OverUnknownArgon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M667',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    'gemini-argon-z',
    dec23Ms
  );
  assert.equal(m667OverUnknownArgon.pricing, null);

  // Round-2 Review P0 #2: Unknown shards never acquire pricing through Orchestrator display or dynamic catalog label
  for (const unknownShard of ['gemini-argon-z', 'gemini-4-argon-z']) {
    const keyUnknownWithOrchDisplay = h.resolveModelInfo(
      unknownShard,
      new Map(),
      'API_PROVIDER_GOOGLE_GEMINI',
      'Orchestrator Gemini Neon High',
      '',
      dec23Ms
    );
    assert.equal(keyUnknownWithOrchDisplay.pricing, null, `${unknownShard} + Orch display stays unpriced`);
    assert.notEqual(
      keyUnknownWithOrchDisplay.baseLabel,
      'Orchestrator (Neon)',
      `${unknownShard} does not merge into Orchestrator (Neon) row`
    );
  }
  const dynOrchNeonMap = new Map([
    ['MODEL_PLACEHOLDER_M969', { modelId: '', label: 'Orchestrator Gemini Neon High' }],
  ]);
  const dynOrchOverUnknownShard = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M969',
    dynOrchNeonMap,
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-argon-z',
    dec23Ms
  );
  assert.equal(dynOrchOverUnknownShard.pricing, null);
  const dynOrchOverCarbon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M969',
    dynOrchNeonMap,
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-4-carbon',
    dec23Ms
  );
  assert.equal(dynOrchOverCarbon.shortName, 'carbon');
  assert.equal(dynOrchOverCarbon.pricing?.input, 4.0);

  // Concrete Carbon key with leaked Orchestrator display & empty response keeps Carbon pricing and Carbon baseLabel
  const concreteCarbonKeyLeakedOrch = h.resolveModelInfo(
    'gemini-4-carbon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    '',
    dec23Ms
  );
  assert.equal(concreteCarbonKeyLeakedOrch.shortName, 'carbon');
  assert.equal(concreteCarbonKeyLeakedOrch.baseLabel, 'Gemini Carbon');
  assert.equal(concreteCarbonKeyLeakedOrch.pricing?.input, 4.0);

  // Explicit uncatalogued Orchestrator key never gets priced via leaked Neon display
  const explicitXenonKeyLeakedNeon = h.resolveModelInfo(
    'orchestrator-xenon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    '',
    dec23Ms
  );
  assert.equal(explicitXenonKeyLeakedNeon.baseLabel, 'Orchestrator (Xenon)');
  assert.equal(explicitXenonKeyLeakedNeon.pricing, null);

  // Round-2 Review P0 #3: Explicit planner routes beat historical placeholders (M667/M681)
  const m667ExplicitOrchNeon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M667',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'orchestrator-neon',
    dec23Ms
  );
  assert.equal(m667ExplicitOrchNeon.shortName, 'orch-neon');
  assert.equal(m667ExplicitOrchNeon.baseLabel, 'Orchestrator (Neon)');
  assert.equal(m667ExplicitOrchNeon.pricing?.input, 3.0);
  assert.equal(h.formatUpstreamModelId('orchestrator-neon', m667ExplicitOrchNeon), 'orchestrator-neon');

  const m667ExplicitOrchXenon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M667',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'orchestrator-xenon',
    dec23Ms
  );
  assert.equal(m667ExplicitOrchXenon.baseLabel, 'Orchestrator (Xenon)');
  assert.equal(m667ExplicitOrchXenon.pricing, null);
  assert.equal(h.formatUpstreamModelId('orchestrator-xenon', m667ExplicitOrchXenon), 'orchestrator-xenon');

  const m681BareOrchNeonDisplay = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M681',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(m681BareOrchNeonDisplay.shortName, 'orch-neon');
  assert.equal(m681BareOrchNeonDisplay.baseLabel, 'Orchestrator (Neon)');
  assert.equal(m681BareOrchNeonDisplay.pricing?.input, 3.0);
  assert.equal(
    h.formatUpstreamModelId('gemini-pro-orchestrator', m681BareOrchNeonDisplay),
    'gemini-pro-orchestrator (neon)'
  );

  const m681BareOrchXenonDisplay = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M681',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Xenon High',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(m681BareOrchXenonDisplay.baseLabel, 'Orchestrator (Xenon)');
  assert.equal(m681BareOrchXenonDisplay.pricing, null);
  assert.equal(
    h.formatUpstreamModelId('gemini-pro-orchestrator', m681BareOrchXenonDisplay),
    'gemini-pro-orchestrator'
  );

  // Explicit orchestrator-neon response also overrides a non-orchestrator leaked display
  const orchNeonOverCarbonDisplay = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M969',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini Carbon (High)',
    'orchestrator-neon',
    dec23Ms
  );
  assert.equal(orchNeonOverCarbonDisplay.shortName, 'orch-neon');
  assert.equal(orchNeonOverCarbonDisplay.baseLabel, 'Orchestrator (Neon)');
  assert.equal(orchNeonOverCarbonDisplay.pricing?.input, 3.0);

  // Round-2 Review P1 #4: Explicit tiered responseModel reconciles both pricing and label over tiered placeholders & unmapped keys
  const m320FlashHighResp = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M320',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 3.8 Flash Low',
    'gemini-3.8-flash-high',
    dec23Ms
  );
  assert.equal(m320FlashHighResp.shortName, 'flash-3.8-high');
  assert.equal(m320FlashHighResp.label, 'Gemini 3.8 Flash (High)');
  assert.equal(m320FlashHighResp.pricing?.input, 0.75);

  const unmappedFlashHighResp = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M969',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Gemini 3.8 Flash Low',
    'gemini-3.8-flash-high',
    dec23Ms
  );
  assert.equal(unmappedFlashHighResp.shortName, 'flash-3.8-high');
  assert.equal(unmappedFlashHighResp.label, 'Gemini 3.8 Flash (High)');
  assert.equal(unmappedFlashHighResp.pricing?.input, 0.75);

  // Round-2 Review P1 #5: Genuine orchestrator-neon response with/without display merges into ONE Orchestrator (Neon) row
  const hOrchMerge = backendHarness({
    clock: () => dec23Ms,
    summaries: { om: { stepCount: 2 } },
    trajectories: {
      om: {
        trajectory: {
          steps: [
            makeTimedStep(1, 'MODEL_PLACEHOLDER_M969', '2026-12-23T10:00:00Z'),
            makeTimedStep(2, 'MODEL_PLACEHOLDER_M969', '2026-12-23T10:05:00Z'),
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M969',
                responseModel: 'orchestrator-neon',
                modelDisplayName: 'Orchestrator Gemini Neon High',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M969',
                responseModel: 'orchestrator-neon',
                modelDisplayName: '',
              },
            },
          ],
        },
      },
    },
  });
  const pOrchMerge = await hOrchMerge.buildTelemetryPayloadInternal('om');
  assert.equal(pOrchMerge.modelBreakdown.length, 1, 'With/without display orchestrator-neon steps merge into 1 row');
  assert.equal(pOrchMerge.modelBreakdown[0].label, 'Orchestrator (Neon)');
  assert.equal(pOrchMerge.modelBreakdown[0].shortName, 'orch-neon');
  assert.equal(pOrchMerge.modelBreakdown[0].calls, 2);
  assert.equal(pOrchMerge.modelBreakdown[0].costUsd, 6.0);

  // Round-3 Review P0 #1: Explicit Xenon key stays unpriced even when response is opaque gemini-pro-orchestrator + leaked Neon display
  const explicitXenonOverOpaqueResp = h.resolveModelInfo(
    'orchestrator-xenon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Gemini Neon High',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(explicitXenonOverOpaqueResp.baseLabel, 'Orchestrator (Xenon)');
  assert.equal(explicitXenonOverOpaqueResp.pricing, null);
  assert.equal(
    h.formatUpstreamModelId('gemini-pro-orchestrator', explicitXenonOverOpaqueResp),
    'gemini-pro-orchestrator'
  );

  // Round-3 Review P0 #2: M669 worker placeholder + uncatalogued concrete response stays strictly unpriced (never $1.50 Hydrogen)
  const m669UnknownDirect = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M669',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-argon-z',
    dec23Ms
  );
  assert.equal(m669UnknownDirect.pricing, null);
  assert.equal(m669UnknownDirect.baseLabel, 'gemini-argon-z');

  // Cached M669 with leaked worker/vague display + concrete Carbon response still prices & groups as Carbon
  const m669LeakedWorkerOverCarbon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M669',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Worker (Hydrogen)',
    'gemini-4-carbon',
    dec23Ms
  );
  assert.equal(m669LeakedWorkerOverCarbon.shortName, 'carbon');
  assert.equal(m669LeakedWorkerOverCarbon.baseLabel, 'Gemini Carbon');
  assert.equal(m669LeakedWorkerOverCarbon.pricing?.input, 4.0);

  // Round-3 Review P0 #3: Label-only dynamic catalog entry overrides conflicting static placeholder pricing (M681 -> Neon / Xenon)
  const dynM681Neon = new Map([
    ['MODEL_PLACEHOLDER_M681', { modelId: '', label: 'Orchestrator Gemini Neon High' }],
  ]);
  const m681DynNeon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M681',
    dynM681Neon,
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(m681DynNeon.shortName, 'orch-neon');
  assert.equal(m681DynNeon.baseLabel, 'Orchestrator (Neon)');
  assert.equal(m681DynNeon.pricing?.input, 3.0);
  assert.equal(
    h.formatUpstreamModelId('gemini-pro-orchestrator', m681DynNeon),
    'gemini-pro-orchestrator (neon)'
  );

  const dynM681Xenon = new Map([
    ['MODEL_PLACEHOLDER_M681', { modelId: '', label: 'Orchestrator Gemini Xenon High' }],
  ]);
  const m681DynXenon = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M681',
    dynM681Xenon,
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-pro-orchestrator',
    dec23Ms
  );
  assert.equal(m681DynXenon.baseLabel, 'Orchestrator (Xenon)');
  assert.equal(m681DynXenon.pricing, null);
  assert.equal(
    h.formatUpstreamModelId('gemini-pro-orchestrator', m681DynXenon),
    'gemini-pro-orchestrator'
  );

  // Round-3 Review P1 #4: Dotted Claude model IDs (claude-opus-5.5 / claude-opus-4.6) remain priced; unknown dotted Claude stays unpriced
  const dottedOpus55 = h.resolveModelInfo(
    'claude-opus-5.5',
    new Map(),
    'API_PROVIDER_ANTHROPIC',
    '',
    'claude-opus-5.5',
    dec23Ms
  );
  assert.equal(dottedOpus55.shortName, 'opus-5.5');
  assert.equal(dottedOpus55.pricing?.input, 4.0);
  const dottedOpus46 = h.resolveModelInfo(
    'claude-opus-4.6',
    new Map(),
    'API_PROVIDER_ANTHROPIC',
    '',
    'claude-opus-4.6',
    dec23Ms
  );
  assert.equal(dottedOpus46.shortName, 'opus-4.6');
  assert.equal(dottedOpus46.pricing?.input, 5.0);
  const dottedOpusUnknown = h.resolveModelInfo(
    'claude-opus-9.9',
    new Map(),
    'API_PROVIDER_ANTHROPIC',
    '',
    'claude-opus-9.9',
    dec23Ms
  );
  assert.equal(dottedOpusUnknown.pricing, null);

  // Round-3 Review P0 #1/#2 & P1 #5/#6 end-to-end telemetry + frontend display modes verification
  const hR3 = backendHarness({
    clock: () => dec23Ms,
    summaries: { r3: { stepCount: 5 } },
    trajectories: {
      r3: {
        trajectory: {
          steps: [
            makeTimedStep(1, 'MODEL_PLACEHOLDER_M537', '2026-12-23T10:00:00Z'),
            makeTimedStep(2, 'MODEL_PLACEHOLDER_M669', '2026-12-23T10:01:00Z'),
            makeTimedStep(3, 'MODEL_PLACEHOLDER_M427', '2026-12-23T10:02:00Z'),
            makeTimedStep(4, 'orchestrator-xenon', '2026-12-23T10:03:00Z'),
            makeTimedStep(5, 'orchestrator-xenon', '2026-12-23T10:04:00Z'),
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M537',
                responseModel: 'gemini-4-carbon',
                modelDisplayName: 'Orchestrator Gemini Neon High',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M669',
                responseModel: 'gemini-argon-z',
                modelDisplayName: '',
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M427',
                responseModel: 'orchestrator-neon',
                modelDisplayName: '',
              },
            },
            {
              stepIndices: [4],
              chatModel: {
                model: 'orchestrator-xenon',
                responseModel: 'orchestrator-neon',
                modelDisplayName: '',
              },
            },
            {
              stepIndices: [5],
              chatModel: {
                model: 'orchestrator-xenon',
                responseModel: 'gemini-pro-orchestrator',
                modelDisplayName: 'Orchestrator Gemini Neon High',
              },
            },
          ],
        },
      },
    },
  });
  const pR3 = await hR3.buildTelemetryPayloadInternal('r3');
  const r3Steps = pR3.activeConversation.recentSteps;
  const r3s1 = r3Steps.find((s) => s.stepIndex === 1);
  const r3s2 = r3Steps.find((s) => s.stepIndex === 2);
  const r3s3 = r3Steps.find((s) => s.stepIndex === 3);
  const r3s4 = r3Steps.find((s) => s.stepIndex === 4);
  const r3s5 = r3Steps.find((s) => s.stepIndex === 5);

  // Step 1: M537 + gemini-4-carbon -> $4 Carbon in backend AND Carbon (not orchestrator-neon) in both display modes
  assert.equal(r3s1.costUsd, 4.0);
  assert.equal(r3s1.modelShort, 'carbon');
  assert.equal(r3s1.modelLabel, 'Gemini Carbon');
  assert.equal(
    resolveModelDisplayInfo(r3s1, { modelDisplayMode: 'short', orchestratorIdMode: 'compact' }).text,
    'carbon'
  );
  assert.equal(
    resolveModelDisplayInfo(r3s1, { modelDisplayMode: 'upstream', orchestratorIdMode: 'full' }).text,
    'gemini-4-carbon'
  );

  // Step 2: M669 + gemini-argon-z -> unpriced AND stays gemini-argon-z in both display modes
  assert.equal(r3s2.costUsd, null);
  assert.equal(r3s2.modelLabel, 'gemini-argon-z');
  assert.equal(
    resolveModelDisplayInfo(r3s2, { modelDisplayMode: 'short', orchestratorIdMode: 'compact' }).text,
    'gemini-argon-z'
  );
  assert.equal(
    resolveModelDisplayInfo(r3s2, { modelDisplayMode: 'upstream', orchestratorIdMode: 'full' }).text,
    'gemini-argon-z'
  );

  // Steps 3 & 4: M427 + orchestrator-neon AND orchestrator-xenon + orchestrator-neon -> both $3 Neon in Orchestrator (Neon) row
  for (const st of [r3s3, r3s4]) {
    assert.equal(st.costUsd, 3.0);
    assert.equal(st.modelShort, 'orch-neon');
    assert.equal(st.modelLabel, 'Orchestrator (Neon)');
    assert.equal(
      resolveModelDisplayInfo(st, { modelDisplayMode: 'short', orchestratorIdMode: 'compact' }).text,
      'orchestrator-neon'
    );
    assert.equal(
      resolveModelDisplayInfo(st, { modelDisplayMode: 'upstream', orchestratorIdMode: 'full' }).text,
      'orchestrator-neon'
    );
  }

  // Step 5: orchestrator-xenon + gemini-pro-orchestrator + leaked Neon display -> unpriced Orchestrator (Xenon)
  assert.equal(r3s5.costUsd, null);
  assert.equal(r3s5.modelLabel, 'Orchestrator (Xenon)');
  assert.equal(
    resolveModelDisplayInfo(r3s5, { modelDisplayMode: 'short', orchestratorIdMode: 'compact' }).text,
    'orchestrator-xenon'
  );
  assert.equal(
    resolveModelDisplayInfo(r3s5, { modelDisplayMode: 'upstream', orchestratorIdMode: 'full' }).text,
    'gemini-pro-orchestrator (xenon)'
  );

  // Breakdown verifies pricing & grouping match 1:1 with zero cross-bucket leakage
  assert.equal(pR3.consumption.account.unpricedCalls, 2);
  assert.equal(pR3.consumption.account.costUsd, 10.0);
  const r3CarbonRow = pR3.modelBreakdown.find((m) => m.label === 'Gemini Carbon');
  const r3OrchNeonRow = pR3.modelBreakdown.find((m) => m.label === 'Orchestrator (Neon)');
  const r3OrchXenonRow = pR3.modelBreakdown.find((m) => m.label === 'Orchestrator (Xenon)');
  const r3UnknownRow = pR3.modelBreakdown.find((m) => m.label === 'gemini-argon-z');
  assert.equal(r3CarbonRow?.calls, 1);
  assert.equal(r3CarbonRow?.costUsd, 4.0);
  assert.equal(r3OrchNeonRow?.calls, 2);
  assert.equal(r3OrchNeonRow?.costUsd, 6.0);
  assert.equal(r3OrchXenonRow?.calls, 1);
  assert.equal(r3OrchXenonRow?.costUsd, 0);
  assert.equal(r3UnknownRow?.calls, 1);
  assert.equal(r3UnknownRow?.costUsd, 0);
  assert.equal(
    pR3.modelBreakdown.some((m) => /Worker/i.test(m.label)),
    false,
    'M669 + gemini-argon-z never creates a Hydrogen worker row'
  );

  // Round-4 Review P0 #1: Explicit Worker keys never bypass unknown-response pricing protection
  const workerKeyUnknownShard = h.resolveModelInfo(
    'gemini-flash-worker-agy',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-argon-z',
    dec23Ms
  );
  assert.equal(workerKeyUnknownShard.pricing, null);
  assert.equal(workerKeyUnknownShard.baseLabel, 'gemini-argon-z');

  const workerKeyUnknownOrch = h.resolveModelInfo(
    'gemini-neon-worker-agy',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'orchestrator-xenon',
    dec23Ms
  );
  assert.equal(workerKeyUnknownOrch.pricing, null);
  assert.equal(workerKeyUnknownOrch.baseLabel, 'Orchestrator (Xenon)');

  // Round-4 Review P0 #2: Explicit planner keys never override conflicting concrete responses
  const orchNeonKeyOverCarbonResp = h.resolveModelInfo(
    'orchestrator-neon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-4-carbon',
    dec23Ms
  );
  assert.equal(orchNeonKeyOverCarbonResp.shortName, 'carbon');
  assert.equal(orchNeonKeyOverCarbonResp.baseLabel, 'Gemini Carbon');
  assert.equal(orchNeonKeyOverCarbonResp.pricing?.input, 4.0);
  assert.equal(
    h.formatUpstreamModelId('gemini-4-carbon', orchNeonKeyOverCarbonResp),
    'gemini-4-carbon'
  );

  const orchXenonKeyOverCarbonResp = h.resolveModelInfo(
    'orchestrator-xenon',
    new Map(),
    'API_PROVIDER_GOOGLE_GEMINI',
    '',
    'gemini-4-carbon',
    dec23Ms
  );
  assert.equal(orchXenonKeyOverCarbonResp.shortName, 'carbon');
  assert.equal(orchXenonKeyOverCarbonResp.baseLabel, 'Gemini Carbon');
  assert.equal(orchXenonKeyOverCarbonResp.pricing?.input, 4.0);

  // Round-4 Review P0 #3: Label-only dynamic Worker override (M669 -> Neon Worker) gets Neon $3 pricing, not stale Hydrogen $1.50
  const dynM669NeonWorker = new Map([
    ['MODEL_PLACEHOLDER_M669', { modelId: '', label: 'Orchestrator Worker (Neon)' }],
  ]);
  const m669DynNeonWorker = h.resolveModelInfo(
    'MODEL_PLACEHOLDER_M669',
    dynM669NeonWorker,
    'API_PROVIDER_GOOGLE_GEMINI',
    'Orchestrator Worker (Neon)',
    '',
    dec23Ms
  );
  assert.equal(m669DynNeonWorker.shortName, 'neon');
  assert.equal(m669DynNeonWorker.baseLabel, 'Orchestrator Worker (Neon)');
  assert.equal(m669DynNeonWorker.pricing?.input, 3.0);
  assert.equal(
    resolveModelDisplayInfo(
      {
        modelKey: 'MODEL_PLACEHOLDER_M669',
        modelShort: m669DynNeonWorker.shortName,
        modelLabel: m669DynNeonWorker.label,
        modelUpstream: 'MODEL_PLACEHOLDER_M669',
      },
      { orchestratorIdMode: 'full' }
    ).text,
    'gemini-neon-worker-agy (neon)'
  );

  // Round-4 Review P1 #4 & P0 #1/#2 end-to-end telemetry + frontend display verification
  const hR4 = backendHarness({
    clock: () => dec23Ms,
    summaries: { r4: { stepCount: 5 } },
    trajectories: {
      r4: {
        trajectory: {
          steps: [
            makeTimedStep(1, 'MODEL_PLACEHOLDER_M669', '2026-12-23T10:00:00Z'),
            makeTimedStep(2, 'MODEL_PLACEHOLDER_M525', '2026-12-23T10:01:00Z'),
            makeTimedStep(3, 'orchestrator-neon', '2026-12-23T10:02:00Z'),
            makeTimedStep(4, 'gemini-flash-worker-agy', '2026-12-23T10:03:00Z'),
            makeTimedStep(5, 'gemini-neon-worker-agy', '2026-12-23T10:04:00Z'),
          ],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M669',
                responseModel: 'orchestrator-neon',
                modelDisplayName: '',
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M525',
                responseModel: 'gemini-pro-orchestrator-neon',
                modelDisplayName: '',
              },
            },
            {
              stepIndices: [3],
              chatModel: {
                model: 'orchestrator-neon',
                responseModel: 'gemini-4-carbon',
                modelDisplayName: '',
              },
            },
            {
              stepIndices: [4],
              chatModel: {
                model: 'gemini-flash-worker-agy',
                responseModel: 'gemini-argon-z',
                modelDisplayName: '',
              },
            },
            {
              stepIndices: [5],
              chatModel: {
                model: 'gemini-neon-worker-agy',
                responseModel: 'orchestrator-xenon',
                modelDisplayName: '',
              },
            },
          ],
        },
      },
    },
  });
  const pR4 = await hR4.buildTelemetryPayloadInternal('r4');
  const r4s1 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const r4s2 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  const r4s3 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 3);
  const r4s4 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 4);
  const r4s5 = pR4.activeConversation.recentSteps.find((s) => s.stepIndex === 5);

  // M669 + orchestrator-neon -> $3 Neon, renders orchestrator-neon (never worker-agy-hydrogen)
  assert.equal(r4s1.costUsd, 3.0);
  assert.equal(r4s1.modelLabel, 'Orchestrator (Neon)');
  assert.equal(r4s1.modelUpstream, 'orchestrator-neon');
  assert.equal(
    resolveModelDisplayInfo(r4s1, { orchestratorIdMode: 'compact' }).text,
    'orchestrator-neon'
  );
  assert.equal(
    resolveModelDisplayInfo(r4s1, { orchestratorIdMode: 'full' }).text,
    'orchestrator-neon'
  );

  // M525 + gemini-pro-orchestrator-neon -> $3 Neon, annotated (neon) (never (hydrogen))
  assert.equal(r4s2.costUsd, 3.0);
  assert.equal(r4s2.modelUpstream, 'gemini-pro-orchestrator-neon (neon)');
  assert.equal(
    resolveModelDisplayInfo(r4s2, { orchestratorIdMode: 'compact' }).text,
    'orchestrator-neon'
  );
  assert.equal(
    resolveModelDisplayInfo(r4s2, { orchestratorIdMode: 'full' }).text,
    'gemini-pro-orchestrator-neon (neon)'
  );

  // orchestrator-neon + gemini-4-carbon -> $4 Carbon, renders carbon / gemini-4-carbon (never neon)
  assert.equal(r4s3.costUsd, 4.0);
  assert.equal(r4s3.modelLabel, 'Gemini Carbon');
  assert.equal(r4s3.modelUpstream, 'gemini-4-carbon');
  assert.equal(
    resolveModelDisplayInfo(r4s3, { modelDisplayMode: 'short', orchestratorIdMode: 'compact' }).text,
    'carbon'
  );
  assert.equal(
    resolveModelDisplayInfo(r4s3, { modelDisplayMode: 'upstream', orchestratorIdMode: 'full' }).text,
    'gemini-4-carbon'
  );

  // Worker keys with unknown responses stay strictly unpriced and never leak worker labels or frontend worker IDs
  assert.equal(r4s4.costUsd, null);
  assert.equal(r4s4.modelLabel, 'gemini-argon-z');
  assert.equal(
    resolveModelDisplayInfo(r4s4, { modelDisplayMode: 'short', orchestratorIdMode: 'compact' }).text,
    'gemini-argon-z'
  );
  assert.equal(r4s5.costUsd, null);
  assert.equal(r4s5.modelLabel, 'Orchestrator (Xenon)');
  assert.equal(
    resolveModelDisplayInfo(r4s5, { orchestratorIdMode: 'compact' }).text,
    'orchestrator-xenon'
  );
  assert.equal(
    resolveModelDisplayInfo(r4s5, { orchestratorIdMode: 'full' }).text,
    'orchestrator-xenon'
  );
  assert.equal(pR4.consumption.account.unpricedCalls, 2);
  assert.equal(pR4.consumption.account.costUsd, 10.0);

  // Round-4 Review P1 #5: Dynamic catalog entries without labels (gemini-4-neon / gemini-neon)
  // merge with labeled entries into ONE Gemini Neon breakdown row while preserving raw upstream IDs
  const hDynUnlabeled = backendHarness({
    clock: () => dec23Ms,
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M971' }, modelId: 'gemini-4-neon' },
          { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M972' }, modelId: 'gemini-neon' },
          {
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M973' },
            modelId: 'gemini-4-neon',
            label: 'Gemini 4 Neon',
          },
          {
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M974' },
            modelId: 'gemini-neon',
            label: 'Gemini Neon',
          },
        ],
      },
    },
    summaries: { dynNeon: { stepCount: 4 } },
    trajectories: {
      dynNeon: {
        trajectory: {
          steps: [
            makeTimedStep(1, 'MODEL_PLACEHOLDER_M971', '2026-12-23T10:00:00Z'),
            makeTimedStep(2, 'MODEL_PLACEHOLDER_M972', '2026-12-23T10:01:00Z'),
            makeTimedStep(3, 'MODEL_PLACEHOLDER_M973', '2026-12-23T10:02:00Z'),
            makeTimedStep(4, 'MODEL_PLACEHOLDER_M974', '2026-12-23T10:03:00Z'),
          ],
          generatorMetadata: [
            { stepIndices: [1], chatModel: { model: 'MODEL_PLACEHOLDER_M971', responseModel: '' } },
            { stepIndices: [2], chatModel: { model: 'MODEL_PLACEHOLDER_M972', responseModel: '' } },
            { stepIndices: [3], chatModel: { model: 'MODEL_PLACEHOLDER_M973', responseModel: 'gemini-4-neon' } },
            { stepIndices: [4], chatModel: { model: 'MODEL_PLACEHOLDER_M974', responseModel: 'gemini-neon' } },
          ],
        },
      },
    },
  });
  const pDynNeon = await hDynUnlabeled.buildTelemetryPayloadInternal('dynNeon');
  assert.equal(
    pDynNeon.modelBreakdown.length,
    1,
    'Unlabeled and labeled dynamic gemini-4-neon / gemini-neon entries merge into ONE Gemini Neon row'
  );
  assert.equal(pDynNeon.modelBreakdown[0].label, 'Gemini Neon');
  assert.equal(pDynNeon.modelBreakdown[0].calls, 4);
  assert.equal(pDynNeon.modelBreakdown[0].costUsd, 12.0);
  const dn1 = pDynNeon.activeConversation.recentSteps.find((s) => s.stepIndex === 1);
  const dn2 = pDynNeon.activeConversation.recentSteps.find((s) => s.stepIndex === 2);
  assert.equal(dn1.modelUpstream, 'gemini-4-neon');
  assert.equal(dn2.modelUpstream, 'gemini-neon');

  // End-to-end M669 + label-only dynamic Worker override (empty display & empty response)
  // resolves to Neon $3 in both backend telemetry and frontend display modes
  const hDynM669 = backendHarness({
    clock: () => dec23Ms,
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M669' },
            modelId: '',
            label: 'Orchestrator Worker (Neon)',
          },
        ],
      },
    },
    summaries: { dynM669: { stepCount: 1 } },
    trajectories: {
      dynM669: {
        trajectory: {
          steps: [makeTimedStep(1, 'MODEL_PLACEHOLDER_M669', '2026-12-23T10:00:00Z')],
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                model: 'MODEL_PLACEHOLDER_M669',
                responseModel: '',
                modelDisplayName: '',
              },
            },
          ],
        },
      },
    },
  });
  const pDynM669 = await hDynM669.buildTelemetryPayloadInternal('dynM669');
  const dm1 = pDynM669.activeConversation.recentSteps[0];
  assert.equal(dm1.costUsd, 3.0);
  assert.equal(dm1.modelShort, 'neon');
  assert.equal(dm1.modelLabel, 'Orchestrator Worker (Neon)');
  assert.equal(
    resolveModelDisplayInfo(dm1, { orchestratorIdMode: 'compact' }).text,
    'worker-agy-neon'
  );
  assert.equal(
    resolveModelDisplayInfo(dm1, { orchestratorIdMode: 'full' }).text,
    'gemini-neon-worker-agy (neon)'
  );
});

test('Space-separated thinking effort formatting preserves model hyphens in short mode and avoids duplicating effort on raw upstream IDs', async (t) => {
  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const prevLang = i18nStore.getState().language;
  setI18nLanguage('zh-CN');
  t.after(() => setI18nLanguage(prevLang));

  // Short mode: separates effort with a space while keeping hyphens inside model names
  const shortCases = [
    [{ modelShort: 'neon-xhigh' }, 'neon xhigh'],
    [{ modelShort: 'neon-high' }, 'neon high'],
    [{ modelShort: 'neon-low' }, 'neon low'],
    [{ modelShort: 'neon' }, 'neon'],
    [{ modelShort: 'flash-3.8-high' }, '3.8-flash high'],
    [{ modelShort: 'flash-3.5-xlow' }, '3.5-flash xlow'],
    [{ modelShort: 'flash-3.5-lite' }, '3.5-flash-lite'],
    [{ modelShort: 'pro-3.1-high' }, '3.1-pro high'],
    [{ modelShort: 'opus-5.5-xhigh' }, 'opus-5.5 xhigh'],
    [{ modelShort: 'sonnet-5.5-max' }, 'sonnet-5.5 max'],
    [{ modelShort: 'helium-minimal' }, 'helium minimal'],
    [{ modelShort: 'gpt-5.4-mini' }, 'gpt-5.4-mini'],
    [{ modelShort: 'gpt-6.3-astra-hc' }, 'gpt-6.3-astra-hc'],
    [{ modelShort: 'Qwen-Max' }, 'Qwen-Max'],
    [{ modelShort: 'qwen-max' }, 'qwen-max'],
    [{ modelShort: 'qwen3-max' }, 'qwen3-max'],
  ];
  for (const [input, expected] of shortCases) {
    assert.equal(
      resolveModelDisplayInfo(input, { modelDisplayMode: 'short' }).text,
      expected,
      `short mode: ${input.modelShort}`
    );
  }

  // Color seeds stay identical between hyphenated and space-separated effort labels
  const { getCanonicalModelColorSeed } = await import('../src/core/formatters.js');
  assert.equal(getCanonicalModelColorSeed('neon-high'), getCanonicalModelColorSeed('neon high'));
  assert.equal(getCanonicalModelColorSeed('4-neon-high'), getCanonicalModelColorSeed('neon high'));
  assert.equal(getCanonicalModelColorSeed('opus-5.5-xhigh'), getCanonicalModelColorSeed('opus-5.5 xhigh'));
  assert.equal(getCanonicalModelColorSeed('qwen-max'), 'qwen-max');

  // Short mode with preferLabelInShort falling back to shortName or lowercase slug labels
  assert.equal(
    resolveModelDisplayInfo({ shortName: 'flash-3.8-high' }, { modelDisplayMode: 'short' }, { preferLabelInShort: true }).text,
    '3.8-flash high'
  );
  assert.equal(
    resolveModelDisplayInfo({ label: 'Gemini Neon', shortName: 'neon-xhigh' }, { modelDisplayMode: 'short' }, { preferLabelInShort: true }).text,
    'Gemini Neon'
  );

  // Full / upstream mode: raw upstream ID already carrying effort stays untouched with no duplication
  const upstreamWithEffortCases = [
    { modelShort: 'carbon', modelLabel: 'Gemini Carbon (Medium)', modelUpstream: 'gemini-carbon-medium' },
    { modelShort: 'flash-3.8-high', modelLabel: 'Gemini 3.8 Flash (High)', modelUpstream: 'gemini-3.8-flash-high' },
    { modelShort: 'neon-xhigh', modelLabel: 'Gemini Neon Extra High', modelUpstream: 'gemini-neon-xhigh' },
    { modelShort: 'opus-4.6', modelLabel: 'Claude Opus 4.6 (Thinking)', modelUpstream: 'claude-opus-4-6-thinking' },
    { modelShort: 'sonnet-5.5-max', modelLabel: 'Claude Sonnet 5.5 (Max)', modelUpstream: 'claude-sonnet-5-5-max' },
  ];
  for (const item of upstreamWithEffortCases) {
    const disp = resolveModelDisplayInfo(item, { modelDisplayMode: 'upstream' });
    assert.equal(disp.text, item.modelUpstream, `upstream verbatim: ${item.modelUpstream}`);
    assert.equal(disp.title, item.modelUpstream);
  }

  // Full / upstream mode: raw upstream ID without effort appends space-separated effort while keeping raw ID in title
  const upstreamMissingEffortCases = [
    [{ modelShort: 'neon-xhigh', modelLabel: 'Gemini Neon Extra High', modelUpstream: 'gemini-neon' }, 'gemini-neon xhigh', 'gemini-neon'],
    [{ modelShort: 'neon-high', modelLabel: 'Gemini Neon (High)', modelUpstream: 'gemini-4-neon' }, 'gemini-4-neon high', 'gemini-4-neon'],
    [{ modelShort: 'flash-3.8-high', modelLabel: 'Gemini 3.8 Flash (High)', modelUpstream: 'gemini-3.8-flash-n' }, 'gemini-3.8-flash-n high', 'gemini-3.8-flash-n'],
    [{ modelShort: 'helium', modelLabel: 'Gemini Helium Medium', modelUpstream: 'gemini-helium' }, 'gemini-helium medium', 'gemini-helium'],
    [{ modelShort: 'opus-5.5-max', modelLabel: 'Claude Opus 5.5 (Max)', modelUpstream: 'claude-opus-5-5' }, 'claude-opus-5-5 max', 'claude-opus-5-5'],
  ];
  for (const [item, expectedText, expectedTitle] of upstreamMissingEffortCases) {
    const disp = resolveModelDisplayInfo(item, { modelDisplayMode: 'upstream' });
    assert.equal(disp.text, expectedText, `upstream appended: ${item.modelUpstream}`);
    assert.equal(disp.title, expectedTitle);
  }

  // Compaction suffix stays cleanly attached in both modes
  const compactionShort = resolveModelDisplayInfo(
    { modelShort: 'neon-xhigh·压缩', modelLabel: 'Gemini Neon (Extra High) [自动压缩]', modelUpstream: 'gemini-neon·压缩', isCompactionStep: true },
    { modelDisplayMode: 'short' }
  );
  assert.equal(compactionShort.baseText, 'neon xhigh');
  assert.equal(compactionShort.text, 'neon xhigh·压缩');
  const compactionFull = resolveModelDisplayInfo(
    { modelShort: 'neon-xhigh·压缩', modelLabel: 'Gemini Neon (Extra High) [自动压缩]', modelUpstream: 'gemini-neon·压缩', isCompactionStep: true },
    { modelDisplayMode: 'upstream' }
  );
  assert.equal(compactionFull.baseText, 'gemini-neon xhigh');
  assert.equal(compactionFull.text, 'gemini-neon xhigh·压缩');
  assert.equal(compactionFull.title, 'gemini-neon·压缩');
});
