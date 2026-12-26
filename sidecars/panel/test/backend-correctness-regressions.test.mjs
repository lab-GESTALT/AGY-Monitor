import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeProtoDurationSlice,
  decodeProtoTimestampSlice,
  decodeUtf8Slice,
} from '../backend/proto-wire.mjs';
import { createTrajectoryCacheStore } from '../backend/trajectory-cache-store.mjs';
import { createTrajectorySqliteLedger } from '../backend/trajectory-sqlite-ledger.mjs';
import {
  aggregateConsumptionPresetBundle,
  aggregateMultiWindowUsage,
  aggregateSelectedWindowUsage,
  buildScopedModelBreakdown,
} from '../backend/usage-aggregator.mjs';
import { createStepModelResolver, resolveStepPricing, computeStepCost } from '../backend/model-pricing.mjs';
import { MEASUREMENT_VERSION, MODEL_IDENTITY_VERSION } from '../trajectory-metrics.mjs';

function encodeVarint(val) {
  let n = BigInt.asUintN(64, BigInt(val));
  const bytes = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n !== 0n);
  return bytes;
}

function encodeVarintField(fieldNum, val) {
  return [...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(val)];
}

test('proto-wire: decodeProtoTimestampSlice preserves following fields when nanos is in [2^31, 2^49-1]', () => {
  // nanos = 2^32 + 123_000_000 (as int32 -> 123_000_000), followed by field 1 seconds = 1700000000
  const payloadPos = Uint8Array.from([
    ...encodeVarintField(2, 0x100000000n + 123_000_000n),
    ...encodeVarintField(1, 1700000000n),
  ]);
  const statePos = { off: 0 };
  assert.equal(
    decodeProtoTimestampSlice(payloadPos, statePos, payloadPos.length),
    '2023-11-14T22:13:20.123Z'
  );
  assert.equal(statePos.off, payloadPos.length);

  // nanos = 0x80000001 (as int32 -> -2147483647, negative nanos omitted), followed by field 1 seconds
  const payloadNeg = Uint8Array.from([
    ...encodeVarintField(2, 0x80000001n),
    ...encodeVarintField(1, 1700000000n),
  ]);
  const stateNeg = { off: 0 };
  assert.equal(
    decodeProtoTimestampSlice(payloadNeg, stateNeg, payloadNeg.length),
    '2023-11-14T22:13:20Z'
  );
  assert.equal(stateNeg.off, payloadNeg.length);
});

test('proto-wire: decodeProtoDurationSlice preserves following fields when nanos is in [2^31, 2^49-1]', () => {
  // nanos = 2^32 + 500_000_000 -> int32 500_000_000, followed by seconds = 10 -> 10.5s
  const payloadPos = Uint8Array.from([
    ...encodeVarintField(2, 0x100000000n + 500_000_000n),
    ...encodeVarintField(1, 10n),
  ]);
  const statePos = { off: 0 };
  assert.equal(decodeProtoDurationSlice(payloadPos, statePos, payloadPos.length), '10.5s');

  // nanos = 0xffffffff -> int32 -1, followed by seconds = 10 -> 9.999999999s
  const payloadBorrow = Uint8Array.from([
    ...encodeVarintField(2, 0xffffffffn),
    ...encodeVarintField(1, 10n),
  ]);
  const stateBorrow = { off: 0 };
  assert.equal(
    decodeProtoDurationSlice(payloadBorrow, stateBorrow, payloadBorrow.length),
    '9.999999999s'
  );

  // nanos = 0xffffffff -> int32 -1, seconds = 0 -> negative duration returns ''
  const payloadNegOnly = Uint8Array.from([
    ...encodeVarintField(2, 0xffffffffn),
    ...encodeVarintField(1, 0n),
  ]);
  const stateNegOnly = { off: 0 };
  assert.equal(decodeProtoDurationSlice(payloadNegOnly, stateNegOnly, payloadNegOnly.length), '');
});

test('proto-wire: decodeUtf8Slice matches TextDecoder on UTF-8 BOM inputs', () => {
  const bomBuf = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x62, 0x63]);
  const expected = new TextDecoder('utf-8').decode(bomBuf);
  assert.equal(decodeUtf8Slice(bomBuf, 0, bomBuf.length), expected);
  assert.equal(decodeUtf8Slice(bomBuf, 0, bomBuf.length), 'abc');

  const asciiBuf = Buffer.from('hello-proto-wire');
  assert.equal(decodeUtf8Slice(asciiBuf, 0, asciiBuf.length), 'hello-proto-wire');
});

test('trajectory-sqlite-ledger: persists same-length distinct turnPrompt edits without hash skip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ledger-sig-'));
  try {
    const sqliteFilePath = join(dir, 'ledger.sqlite');
    const ledger = createTrajectorySqliteLedger({ sqliteFilePath });
    ledger.openAndHydrateInitial();
    const makeEntry = (turnPrompt) => ({
      cascadeId: 'conv-sig-test',
      title: 'Sig Test',
      appSource: 'standalone',
      steps: [
        {
          stepIndex: 0,
          modelKey: 'MODEL_PLACEHOLDER_M429',
          responseModel: 'gemini-4-carbon-high',
          modelIdentityVersion: MODEL_IDENTITY_VERSION,
          modelDisplayName: 'Gemini 4 Carbon (High)',
          apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
          createdAt: '2026-12-10T10:00:00.000Z',
          createdAtMs: Date.parse('2026-12-10T10:00:00.000Z'),
          inputTokens: 1000,
          cacheReadTokens: 2000,
          outputTokens: 300,
          thinkingTokens: 100,
          responseTokens: 200,
          isComplete: true,
          turnPrompt,
        },
      ],
    });

    ledger.flushDeltaBatch({
      upserts: [{ cascadeId: 'conv-sig-test', entry: makeEntry('prompt-same-len-AAAA') }],
    });
    ledger.flushDeltaBatch({
      upserts: [{ cascadeId: 'conv-sig-test', entry: makeEntry('prompt-same-len-BBBB') }],
    });

    const reader = createTrajectorySqliteLedger({ sqliteFilePath });
    const initial = reader.openAndHydrateInitial();
    const hydrated = reader.loadHydratedStepsForConversation(
      'conv-sig-test',
      initial.cacheObj['conv-sig-test']
    );
    assert.equal(hydrated?.length, 1);
    assert.equal(hydrated[0].turnPrompt, 'prompt-same-len-BBBB');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usage-aggregator: preset bundle isolates anomalyByKind and excludedReasons across nested windows', (t) => {
  const fixedNow = Date.parse('2026-12-10T12:00:00.000Z');
  t.mock.method(Date, 'now', () => fixedNow);

  const cacheStore = createTrajectoryCacheStore({ cachePath: null, loadJson: () => null });
  const endpoint = { id: 'remote:test-isolation', isRemote: true, store: cacheStore };
  const todayTs = fixedNow - 30 * 60 * 1000;
  const fiveDaysAgoTs = fixedNow - 5 * 24 * 60 * 60 * 1000;
  const twentyDaysAgoTs = fixedNow - 20 * 24 * 60 * 60 * 1000;

  cacheStore.setCachedTrajectory('conv-isolation', {
    cascadeId: 'conv-isolation',
    title: 'Isolation Test',
    appSource: 'standalone',
    steps: [
      {
        stepIndex: 0,
        modelKey: 'MODEL_A',
        responseModel: 'model-a',
        createdAtMs: todayTs,
        inputTokens: 100,
        cacheReadTokens: 0,
        outputTokens: 50,
        thinkingTokens: 0,
        responseTokens: 50,
        measurementVersion: MEASUREMENT_VERSION,
        isComplete: true,
        speedSampleEligible: false,
        speedReason: 'too_short',
        anomaly: { count: 1, severity: 'warning', totalDelaySec: 1.5, kinds: { retry: 1 } },
      },
      {
        stepIndex: 1,
        modelKey: 'MODEL_A',
        responseModel: 'model-a',
        createdAtMs: fiveDaysAgoTs,
        inputTokens: 200,
        cacheReadTokens: 0,
        outputTokens: 80,
        thinkingTokens: 0,
        responseTokens: 80,
        measurementVersion: MEASUREMENT_VERSION,
        isComplete: true,
        speedSampleEligible: false,
        speedReason: 'missing_duration',
        anomaly: { count: 2, severity: 'danger', totalDelaySec: 4.0, kinds: { retry: 1, timeout: 1 } },
      },
      {
        stepIndex: 2,
        modelKey: 'MODEL_A',
        responseModel: 'model-a',
        createdAtMs: twentyDaysAgoTs,
        inputTokens: 300,
        cacheReadTokens: 0,
        outputTokens: 90,
        thinkingTokens: 0,
        responseTokens: 90,
        measurementVersion: MEASUREMENT_VERSION,
        isComplete: true,
        speedSampleEligible: false,
        speedReason: 'too_short',
        anomaly: { count: 1, severity: 'warning', totalDelaySec: 2.0, kinds: { stalled: 1 } },
      },
    ],
  });

  const resolveStepModel = () => ({
    baseLabel: 'Model A',
    label: 'Model A',
    shortName: 'model-a',
    modelId: 'model-a',
    family: 'test',
    pricing: { input: 1, cache: 0.1, output: 2 },
  });
  const modelInputs = {
    catalogRevision: 'rev-iso-1',
    phaseEpoch: 1,
    dynamicModelMap: {},
  };

  const bundle = aggregateConsumptionPresetBundle({
    activeCascadeId: 'conv-isolation',
    resolveStepModel,
    modelInputs,
    endpoint,
  });

  const todayModel = bundle.ranges.today.modelBreakdown[0];
  const weekModel = bundle.ranges['7d'].modelBreakdown[0];
  const monthModel = bundle.ranges['30d'].modelBreakdown[0];

  assert.deepEqual(todayModel.anomalyByKind, { retry: 1 });
  assert.deepEqual(todayModel.speedSummary.excludedReasons, { too_short: 1 });

  assert.deepEqual(weekModel.anomalyByKind, { retry: 2, timeout: 1 });
  assert.deepEqual(weekModel.speedSummary.excludedReasons, {
    too_short: 1,
    missing_duration: 1,
  });

  assert.deepEqual(monthModel.anomalyByKind, { retry: 2, timeout: 1, stalled: 1 });
  assert.deepEqual(monthModel.speedSummary.excludedReasons, {
    too_short: 2,
    missing_duration: 1,
  });

  assert.notEqual(todayModel.anomalyByKind, weekModel.anomalyByKind);
  assert.notEqual(todayModel.speedSummary.excludedReasons, weekModel.speedSummary.excludedReasons);
});

test('usage-aggregator: partial preset rollover bumps usageRevision and clears stale snapshot.ranges', (t) => {
  // 2026-12-10 10:30 local (02:30 UTC): +2h stays in the same local day so 7d/14d/30d/all stay valid while 24h/today roll over
  let fakeNow = Date.parse('2026-12-10T02:30:00.000Z');
  t.mock.method(Date, 'now', () => fakeNow);

  const cacheStore = createTrajectoryCacheStore({ cachePath: null, loadJson: () => null });
  const endpoint = { id: 'remote:test-rollover', isRemote: true, store: cacheStore };
  const stepTs = Date.parse('2026-12-09T03:30:00.000Z');
  cacheStore.setCachedTrajectory('conv-rollover', {
    cascadeId: 'conv-rollover',
    title: 'Rollover Test',
    appSource: 'standalone',
    steps: [
      {
        stepIndex: 0,
        modelKey: 'MODEL_A',
        responseModel: 'model-a',
        createdAtMs: stepTs,
        inputTokens: 500,
        cacheReadTokens: 0,
        outputTokens: 100,
        thinkingTokens: 0,
        responseTokens: 100,
        isComplete: true,
      },
    ],
  });

  let resolveCount = 0;
  const resolveStepModel = () => {
    resolveCount += 1;
    return {
      baseLabel: 'Model A',
      label: 'Model A',
      shortName: 'model-a',
      modelId: 'model-a',
      family: 'test',
      pricing: { input: 1, cache: 0.1, output: 2 },
    };
  };
  const modelInputs = {
    catalogRevision: 'rev-roll-1',
    phaseEpoch: 1,
    dynamicModelMap: {},
  };

  // Populate snapshot.ranges with '24h' via aggregateMultiWindowUsage
  aggregateMultiWindowUsage({
    filterOpts: { range: '24h' },
    activeCascadeId: 'conv-rollover',
    resolveStepModel,
    modelInputs,
    endpoint,
  });

  // Populate all 6 presets at T0
  const bundleT0 = aggregateConsumptionPresetBundle({
    activeCascadeId: 'conv-rollover',
    resolveStepModel,
    modelInputs,
    endpoint,
  });
  assert.equal(bundleT0.ranges['24h'].account.calls, 1);

  // Advance clock by +2h: stepTs falls out of 24h (partial rollover; 7d/14d/30d/all remain valid)
  fakeNow += 2 * 60 * 60 * 1000;

  const bundleT1 = aggregateConsumptionPresetBundle({
    activeCascadeId: 'conv-rollover',
    resolveStepModel,
    modelInputs,
    endpoint,
  });
  assert.ok(
    bundleT1.usageRevision > bundleT0.usageRevision,
    `expected usageRevision to increment on partial rollover (${bundleT0.usageRevision} -> ${bundleT1.usageRevision})`
  );
  assert.equal(bundleT1.ranges['24h'].account.calls, 0);
  assert.equal(bundleT1.ranges['7d'].account.calls, 1);
  assert.equal(bundleT1.ranges.all.account.calls, 1);

  // Verify a second call at T1+5s hits the refreshed selectedRanges cache (0 model resolutions,
  // proving stale snapshot.ranges is not shadowing selectedRanges) and keeps the exact same usageRevision
  resolveCount = 0;
  fakeNow += 5_000;
  const bundleT2 = aggregateConsumptionPresetBundle({
    activeCascadeId: 'conv-rollover',
    resolveStepModel,
    modelInputs,
    endpoint,
  });
  assert.equal(resolveCount, 0);
  assert.equal(bundleT2.usageRevision, bundleT1.usageRevision);
  assert.equal(bundleT2.ranges['24h'].account.calls, 0);
});

test('usage-aggregator: long-context pricing parity holds across scoped breakdown, selected window, multi-window, and preset bundle', (t) => {
  const fakeNow = Date.parse('2026-12-26T04:00:00.000Z');
  t.mock.method(Date, 'now', () => fakeNow);

  const cacheStore = createTrajectoryCacheStore({ cachePath: null, loadJson: () => null });
  const endpoint = { id: 'remote:test-long-context', isRemote: true, store: cacheStore };
  const lcStep = {
    stepIndex: 0,
    modelKey: 'MODEL_PLACEHOLDER_M37',
    responseModel: 'gemini-3.1-pro-high',
    createdAtMs: fakeNow - 60_000,
    inputTokens: 150_000,
    cacheReadTokens: 100_000,
    outputTokens: 10_000,
    thinkingTokens: 0,
    responseTokens: 10_000,
    isComplete: true,
  };
  cacheStore.setCachedTrajectory('conv-lc-parity', {
    cascadeId: 'conv-lc-parity',
    title: 'Long Context Parity',
    appSource: 'standalone',
    steps: [lcStep],
  });

  const resolveStepModel = createStepModelResolver({});
  const mInfo = resolveStepModel(lcStep);
  const effPricing = resolveStepPricing(lcStep, mInfo.pricing);
  const expectedCost = +computeStepCost(lcStep, effPricing).toFixed(2);
  const expectedSaved = +(
    (lcStep.cacheReadTokens / 1_000_000) *
    Math.max(0, effPricing.input - effPricing.cache)
  ).toFixed(2);
  assert.equal(expectedCost, 0.82);
  assert.equal(expectedSaved, 0.36);

  const scoped = buildScopedModelBreakdown([lcStep], resolveStepModel);
  assert.equal(scoped[0].costUsd, expectedCost);

  const single = aggregateSelectedWindowUsage({
    filterOpts: { range: 'today' },
    activeCascadeId: 'conv-lc-parity',
    resolveStepModel,
    endpoint,
  });
  assert.equal(single.finalizedSelectedAccount.costUsd, expectedCost);
  assert.equal(single.finalizedSelectedAccount.savedCostUsd, expectedSaved);
  assert.equal(single.finalizedSelectedSession.costUsd, expectedCost);

  const multi = aggregateMultiWindowUsage({
    filterOpts: { range: 'today' },
    activeCascadeId: 'conv-lc-parity',
    resolveStepModel,
    endpoint,
  });
  assert.equal(multi.finalizedSelectedAccount.costUsd, expectedCost);
  assert.equal(multi.finalizedSelectedAccount.savedCostUsd, expectedSaved);
  assert.equal(multi.finalizedPresets.today.account.costUsd, expectedCost);
  assert.equal(multi.finalizedPresets.today.account.savedCostUsd, expectedSaved);

  const preset = aggregateConsumptionPresetBundle({
    activeCascadeId: 'conv-lc-parity',
    resolveStepModel,
    endpoint,
  });
  assert.equal(preset.ranges.today.account.costUsd, expectedCost);
  assert.equal(preset.ranges.today.account.savedCostUsd, expectedSaved);
  assert.equal(preset.ranges.all.account.costUsd, expectedCost);
  assert.equal(preset.ranges.all.account.savedCostUsd, expectedSaved);

  // Also exercise the non-partitioned multi-range fallback path in aggregateConsumptionPresetBundle
  const customPartialEndpoint = {
    id: 'remote:test-long-context-fallback',
    isRemote: true,
    store: cacheStore,
  };
  const preSingle = aggregateSelectedWindowUsage({
    filterOpts: { range: '7d' },
    activeCascadeId: 'conv-lc-parity',
    resolveStepModel,
    endpoint: customPartialEndpoint,
  });
  assert.equal(preSingle.finalizedSelectedAccount.costUsd, expectedCost);
  const presetFallback = aggregateConsumptionPresetBundle({
    activeCascadeId: 'conv-lc-parity',
    resolveStepModel,
    endpoint: customPartialEndpoint,
  });
  assert.equal(presetFallback.ranges.today.account.costUsd, expectedCost);
  assert.equal(presetFallback.ranges.today.account.savedCostUsd, expectedSaved);
});
