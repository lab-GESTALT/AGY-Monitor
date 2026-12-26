import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { backendHarness } from './backend-harness.mjs';
import { touchInstalledRuntimeMtimes } from '../backend/plugin-updater.mjs';

const createdAtMs = Date.now() - 20_000;
const PREVIOUS_HEAD = 'a'.repeat(40);
const FETCHED_HEAD = 'b'.repeat(40);

function mockUpdateRevision(args) {
  if (args.includes('--abbrev-ref')) return 'main\n';
  if (args.at(-1) === 'HEAD') return `${PREVIOUS_HEAD}\n`;
  assert.equal(args.at(-1), 'origin/main^{commit}');
  return `${FETCHED_HEAD}\n`;
}

function makeStep(index, modelKey, responseModel = '') {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: index },
      createdAt: new Date(createdAtMs).toISOString(),
      completedAt: new Date(createdAtMs + 5_000).toISOString(),
      modelUsage: {
        model: modelKey,
        ...(responseModel ? { responseModel } : {}),
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '100000',
        cacheReadTokens: '400000',
        outputTokens: '50000',
      },
    },
  };
}

test('sanitizeCatalogPayload filters malformed/null/zero entries, untrusted URLs, and preserves valid pricing', () => {
  const { sanitizeCatalogPayload } = backendHarness();
  assert.equal(sanitizeCatalogPayload(null), null);
  assert.equal(sanitizeCatalogPayload({ pricing: {} }), null);

  const sanitized = sanitizeCatalogPayload({
    schemaVersion: 1,
    catalogVersion: '2026.11.03.9',
    updatedAt: '2026-11-03T15:00:00Z',
    latestPluginVersion: '1.5.0',
    downloadUrl: 'https://evil.example.com/malware.zip',
    pricing: {
      'gemini-4.5-ultra': {
        input: 3.5,
        cache: 0.35,
        output: 15.0,
        short: 'ultra-4.5',
        family: 'Gemini',
        longContext: { threshold: 200000, input: 7.0, cache: 0.7, output: 22.5 },
        phases: [
          { until: '2026-12-01T00:00:00Z', input: 1.75, cache: 0.175, output: 7.5 },
          { from: '2026-12-01T00:00:00Z', input: 3.5, cache: 0.35, output: 15.0 },
          { until: 'not-a-date', input: 1.0, cache: 0.1, output: 5.0 },
          { from: '2026-12-10T00:00:00Z', until: '2026-12-01T00:00:00Z', input: 1.0, cache: 0.1, output: 5.0 },
          { input: 1.0, cache: 0.1, output: 5.0 },
          { until: '2026-12-01T00:00:00Z', input: -1, cache: 0.1, output: 5.0 },
          { until: '2026-12-01T00:00:00Z', input: 0, cache: 0, output: 0 },
          { until: '2026-12-01T00:00:00Z', input: '1.0', cache: 0.1, output: 5.0 },
        ],
      },
      'gemini-bad-long-ctx': {
        input: 2.0,
        cache: 0.2,
        output: 10.0,
        short: 'bad-lc',
        family: 'Gemini',
        longContext: { threshold: -100, input: 4.0, cache: 0.4, output: 15.0 },
      },
      'broken-negative': { input: -1, cache: 0.1, output: 5, short: 'bad', family: 'Gemini' },
      'broken-nan': { input: 'NaN', cache: 0.1, output: 5, short: 'bad', family: 'Gemini' },
      'broken-null': { input: null, cache: null, output: null, short: 'bad', family: 'Gemini' },
      'broken-zero': { input: 0, cache: 0, output: 0, short: 'bad', family: 'Gemini' },
      'broken-string-num': { input: '1.5', cache: 0.1, output: 5, short: 'bad', family: 'Gemini' },
      'broken-missing-short': { input: 1, cache: 0.1, output: 5, short: '', family: 'Gemini' },
    },
    placeholders: {
      MODEL_PLACEHOLDER_M999: { modelId: 'gemini-4.5-ultra', label: 'Gemini 4.5 Ultra' },
      MODEL_BROKEN: { modelId: '', label: 'Broken' },
    },
  });

  assert.ok(sanitized);
  assert.equal(sanitized.catalogVersion, '2026.11.03.9');
  assert.equal(sanitized.latestPluginVersion, '1.5.0');
  assert.ok(sanitized.downloadUrl.startsWith('https://github.com/infinitex233/AGY-Monitor/'));
  assert.deepEqual(Object.keys(sanitized.pricing), ['gemini-4.5-ultra', 'gemini-bad-long-ctx']);
  assert.deepEqual({ ...sanitized.pricing['gemini-4.5-ultra'].longContext }, {
    threshold: 200000,
    input: 7.0,
    cache: 0.7,
    output: 22.5,
  });
  assert.equal(sanitized.pricing['gemini-bad-long-ctx'].longContext, undefined);
  assert.equal(sanitized.pricing['gemini-4.5-ultra'].phases.length, 2);
  assert.equal(sanitized.pricing['gemini-4.5-ultra'].phases[0].input, 1.75);
  assert.equal(sanitized.pricing['gemini-4.5-ultra'].phases[1].input, 3.5);
  assert.deepEqual(Object.keys(sanitized.placeholders), ['MODEL_PLACEHOLDER_M999']);

  // Legacy cloud cache stripped of `longContext` (same version/timestamp or newer) must not erase bundled `longContext` rates
  const localCatalogRaw = JSON.parse(readFileSync(new URL('../../../pricing-catalog.json', import.meta.url), 'utf8'));
  const strippedPricing = Object.fromEntries(
    Object.entries(localCatalogRaw.pricing).map(([k, v]) => {
      const { longContext: _drop, ...rest } = v;
      if (Array.isArray(rest.phases)) {
        rest.phases = rest.phases.map(({ longContext: _pDrop, ...pRest }) => pRest);
      }
      return [k, rest];
    })
  );
  const hSameRev = backendHarness({
    remoteCatalog: { ...localCatalogRaw, pricing: strippedPricing },
  });
  assert.ok(
    Math.abs(
      hSameRev.computeStepCost(
        { inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 0 },
        hSameRev.resolveModelInfo('gpt-6.3-astra').pricing
      ) - 4.8
    ) < 1e-9
  );
  const hNewerStripped = backendHarness({
    remoteCatalog: {
      ...localCatalogRaw,
      catalogVersion: '2026.12.25.1',
      updatedAt: '2026-12-25T00:00:00Z',
      pricing: strippedPricing,
    },
  });
  assert.ok(
    Math.abs(
      hNewerStripped.computeStepCost(
        { inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 0 },
        hNewerStripped.resolveModelInfo('gpt-6.3-astra').pricing
      ) - 4.8
    ) < 1e-9
  );
  assert.ok(
    Math.abs(
      hNewerStripped.computeStepCost(
        { createdAtMs: Date.parse('2026-10-15T00:00:00Z'), inputTokens: 300_000, cacheReadTokens: 0, outputTokens: 0 },
        hNewerStripped.resolveModelInfo('gpt-5.6').pricing
      ) - 2.4
    ) < 1e-9
  );
});

test('time-phased promotional pricing resolves exact rates across Carbon/Argon (Dec 1) and 3.6-3.8 Flash (Jan 1) boundaries while preserving historical costs and flat models', async () => {
  let now = Date.parse('2026-11-30T23:59:59.000Z');
  const makeTimedStep = (idx, model, isoStart, inTok = 1_000_000, cacheTok = 1_000_000, outTok = 1_000_000) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      sourceTrajectoryStepInfo: { stepIndex: idx },
      createdAt: isoStart,
      completedAt: new Date(Date.parse(isoStart) + 1_000).toISOString(),
      modelUsage: {
        model,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: String(inTok),
        cacheReadTokens: String(cacheTok),
        outputTokens: String(outTok),
      },
    },
  });

  const steps = [
    // Step 1: Carbon High right before Nov 30 cutoff -> $2.0 + $0.1 + $10.0 = $12.10 (saved: $1.90)
    makeTimedStep(1, 'MODEL_PLACEHOLDER_M429', '2026-11-30T23:59:59.999Z'),
    // Step 2: Carbon High at exact Dec 1 cutoff -> $4.0 + $0.2 + $20.0 = $24.20 (saved: $3.80)
    makeTimedStep(2, 'MODEL_PLACEHOLDER_M429', '2026-12-01T00:00:00.000Z'),
    // Step 3: Orchestrator (Argon) in Nov promo -> $2.0 + $0.1 + $10.0 = $12.10
    makeTimedStep(3, 'MODEL_PLACEHOLDER_M681', '2026-11-20T10:00:00.000Z'),
    // Step 4: Orchestrator (Argon) in Dec standard -> $4.0 + $0.2 + $20.0 = $24.20
    makeTimedStep(4, 'MODEL_PLACEHOLDER_M681', '2026-12-05T10:00:00.000Z'),
    // Step 5: Gemini 3.8 Flash (High) in Dec (still promo!) -> $0.75 + $0.075 + $3.75 = $4.575
    makeTimedStep(5, 'MODEL_PLACEHOLDER_M318', '2026-12-31T23:59:59.999Z'),
    // Step 6: Gemini 3.8 Flash (High) on Jan 1, 2027 (standard!) -> $1.50 + $0.15 + $7.50 = $9.15
    makeTimedStep(6, 'MODEL_PLACEHOLDER_M318', '2027-01-01T00:00:00.000Z'),
    // Step 7: Gemini 3.8 Flash (Low) in Jan 2027 (flat, no doubling!) -> $0.30 + $0.03 + $2.50 = $2.83
    makeTimedStep(7, 'MODEL_PLACEHOLDER_M320', '2027-01-15T00:00:00.000Z'),
    // Step 8: Gemini 3.5 Flash before Oct 8 redirect -> $1.50 + $0.15 + $9.00 = $10.65
    makeTimedStep(8, 'MODEL_PLACEHOLDER_M149', '2026-10-01T00:00:00.000Z'),
    // Step 9: Gemini 3.6 Flash in Jan 2027 -> $1.50 + $0.15 + $7.50 = $9.15
    makeTimedStep(9, 'MODEL_PLACEHOLDER_M71', '2027-01-02T00:00:00.000Z'),
    // Step 10: Gemini 3.7 Flash in Nov 2026 -> $0.75 + $0.075 + $3.75 = $4.575
    makeTimedStep(10, 'MODEL_PLACEHOLDER_M298', '2026-11-17T00:00:00.000Z'),
  ];

  // Advance clock to 2027-01-20: historical Nov & Dec steps must NOT be overwritten with 2027 rates!
  now = Date.parse('2027-01-20T12:00:00Z');
  const h = backendHarness({
    clock: () => now,
    summaries: { convPhase: { stepCount: steps.length, lastModifiedTime: '2027-01-15T00:00:01Z' } },
    trajectories: { convPhase: { trajectory: { steps } } },
  });

  // Direct resolveModelInfo without timestamp uses current clock (2027-01-20 -> post-promo for all phased models)
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M429').pricing.input, 4.0);
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M417').pricing.output, 20.0);
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M318').pricing.input, 1.5);
  assert.equal(h.resolveModelInfo('MODEL_PLACEHOLDER_M318').pricing.output, 7.5);
  // Explicit historical timestamp still resolves promo pricing
  assert.equal(
    h.resolveModelInfo('MODEL_PLACEHOLDER_M429', new Map(), '', '', '', '2026-11-17T00:00:00Z').pricing.input,
    2.0
  );
  assert.equal(
    h.resolveModelInfo('MODEL_PLACEHOLDER_M318', new Map(), '', '', '', '2026-12-15T00:00:00Z').pricing.input,
    0.75
  );

  // computeStepCost honors step timestamp even when passed post-promo pricing object
  const postPromoCarbonPricing = h.resolveModelInfo('MODEL_PLACEHOLDER_M429').pricing;
  assert.equal(
    h.computeStepCost(
      { createdAtMs: Date.parse('2026-11-15T00:00:00Z'), inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 },
      postPromoCarbonPricing
    ),
    2.0
  );
  assert.equal(
    h.computeStepCost(
      { createdAtMs: Date.parse('2026-12-15T00:00:00Z'), inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 },
      postPromoCarbonPricing
    ),
    4.0
  );

  const p = await h.buildTelemetryPayloadInternal('convPhase');
  const byIdx = new Map(p.activeConversation.recentSteps.map((s) => [s.stepIndex, s]));

  assert.equal(byIdx.get(1).costUsd, 12.1);
  assert.equal(byIdx.get(1).inCostUsd, 2.0);
  assert.equal(byIdx.get(1).cacheCostUsd, 0.1);
  assert.equal(byIdx.get(1).outCostUsd, 10.0);

  assert.equal(byIdx.get(2).costUsd, 24.2);
  assert.equal(byIdx.get(2).inCostUsd, 4.0);
  assert.equal(byIdx.get(2).cacheCostUsd, 0.2);
  assert.equal(byIdx.get(2).outCostUsd, 20.0);

  assert.equal(byIdx.get(3).costUsd, 12.1);
  assert.equal(byIdx.get(4).costUsd, 24.2);
  assert.equal(byIdx.get(5).costUsd, 4.575);
  assert.equal(byIdx.get(6).costUsd, 9.15);
  assert.equal(byIdx.get(7).costUsd, 2.83);
  assert.equal(byIdx.get(8).costUsd, 10.65);
  assert.equal(byIdx.get(9).costUsd, 9.15);
  assert.equal(byIdx.get(10).costUsd, 4.575);

  // Total across all 10 steps = 12.1 + 24.2 + 12.1 + 24.2 + 4.575 + 9.15 + 2.83 + 10.65 + 9.15 + 4.575 = 113.53
  assert.equal(p.activeConversation.sessionCostUsd, 113.53);
  assert.equal(p.consumption.account.costUsd, 113.53);

  // Verify getPricingPhaseEpoch advances across Dec 1 and Jan 1 boundaries and invalidates cached snapshots for timestamp-less steps
  const epochBeforeDec1 = h.getPricingPhaseEpoch(Date.parse('2026-11-30T23:59:59Z'));
  assert.equal(h.getPricingPhaseEpoch(Date.parse('2026-12-15T00:00:00Z')), epochBeforeDec1 + 1);
  assert.equal(h.getPricingPhaseEpoch(Date.parse('2027-01-01T00:00:00Z')), epochBeforeDec1 + 2);

  let dynamicClock = Date.parse('2026-11-30T23:59:59Z');
  const hBoundary = backendHarness({
    clock: () => dynamicClock,
    summaries: { cZeroTs: { stepCount: 1 } },
    cache: {
      cZeroTs: {
        signature: 'v10-model-identity:disk:0',
        contextLimitTelemetry: true,
        turnRailTelemetry: true,
        contextGroupsTelemetry: true,
        speedClearedTelemetry: true,
        subagentRefs: [],
        steps: [
          {
            stepIndex: 1,
            createdAtMs: 0,
            modelKey: 'MODEL_PLACEHOLDER_M429',
            modelIdentityVersion: 1,
            modelSource: 'usage.model',
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            inputTokens: 1_000_000,
            cacheReadTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            responseTokens: 0,
          },
        ],
      },
    },
  });
  const beforeCutoff = await hBoundary.buildTelemetryPayloadInternal('cZeroTs');
  assert.equal(beforeCutoff.activeConversation.latestStepCostUsd, 2.0);
  assert.equal(beforeCutoff.consumption.account.costUsd, 2.0);

  dynamicClock = Date.parse('2026-12-01T00:00:01Z');
  const afterCutoff = await hBoundary.buildTelemetryPayloadInternal('cZeroTs');
  assert.equal(afterCutoff.activeConversation.latestStepCostUsd, 4.0);
  assert.equal(afterCutoff.consumption.account.costUsd, 4.0);
});

test('cloud catalog sync fetches from GitHub raw URL and dynamically prices newly pushed models', async () => {
  const step = makeStep(1, 'MODEL_PLACEHOLDER_M888');
  let fetchedUrl = '';

  const h = backendHarness({
    pluginManifest: { name: 'agy-monitor', version: '1.4.0' },
    summaries: { conv1: { stepCount: 1 } },
    trajectories: { conv1: { trajectory: { steps: [step] } } },
    remoteFetch: async (url) => {
      fetchedUrl = String(url);
      return {
        ok: true,
        json: async () => ({
          schemaVersion: 1,
          catalogVersion: '2026.11.03.2',
          updatedAt: '2026-11-03T16:00:00Z',
          latestPluginVersion: '1.5.0',
          pricing: {
            'gemini-5-nova': { input: 4.0, cache: 0.4, output: 20.0, short: 'nova-5', family: 'Gemini' },
          },
          placeholders: {
            MODEL_PLACEHOLDER_M888: { modelId: 'gemini-5-nova', label: 'Gemini 5 Nova' },
          },
        }),
      };
    },
  });

  // Before cloud sync: M888 is unknown and unpriced
  const before = await h.buildTelemetryPayloadInternal('conv1');
  assert.equal(before.activeConversation.activeModelShort, 'MODEL_PLACEHOLDER_M888');
  assert.equal(before.activeConversation.latestStepCostUsd, null);
  assert.equal(before.consumption.account.unpricedCalls, 1);
  assert.equal(before.cloudStatus.updateAvailable, false);

  // Sync cloud catalog from GitHub
  const syncStatus = await h.syncCloudCatalog({ force: true });
  assert.ok(fetchedUrl.startsWith('https://raw.githubusercontent.com/infinitex233/AGY-Monitor/main/pricing-catalog.json'));
  assert.equal(syncStatus.source, 'remote');
  assert.equal(syncStatus.catalogVersion, '2026.11.03.2');
  assert.equal(syncStatus.latestPluginVersion, '1.5.0');
  assert.equal(syncStatus.updateAvailable, true);

  // Immediately re-evaluate payload: M888 is now resolved and priced without clearing trajectoryCache
  const after = await h.buildTelemetryPayloadInternal('conv1');
  assert.equal(after.activeConversation.activeModelShort, 'nova-5');
  assert.equal(after.activeConversation.activeModelLabel, 'Gemini 5 Nova');
  // Cost = 0.1M * $4.0 + 0.4M * $0.4 + 0.05M * $20.0 = 0.4 + 0.16 + 1.0 = $1.56
  assert.equal(after.activeConversation.latestStepCostUsd, 1.56);
  assert.equal(after.consumption.account.unpricedCalls, 0);
  assert.equal(after.consumption.account.costUsd, 1.56);
});

test('cloud catalog sync keeps the last saved pricing and skips mirrors after a local write failure', async () => {
  const sourceUrl = 'https://raw.githubusercontent.com/infinitex233/AGY-Monitor/main/pricing-catalog.json';
  const rate = { input: 2, cache: 0.1, output: 10, short: 'test', family: 'Gemini' };
  const saved = {
    sourceUrl, fetchedAtMs: 100, catalogVersion: 'saved',
    pricing: { 'gemini-test': rate },
  };
  const fetched = [];
  const h = backendHarness({
    clock: () => 200,
    remoteCatalog: saved,
    remoteFetch: async (url) => {
      fetched.push(url);
      return { ok: true, json: async () => ({
        catalogVersion: 'new', pricing: { 'gemini-test': { ...rate, input: 4 } },
      }) };
    },
  });
  h.state.catalogWriteError = new Error('Disk full');
  const status = await h.syncCloudCatalog({ force: true, urls: [sourceUrl, 'https://mirror.invalid/catalog'] });
  assert.match(status.lastSyncError, /save.*pricing catalog/i);
  assert.equal(status.lastSyncedAtMs, 100);
  assert.equal(status.catalogVersion, 'saved');
  assert.equal(h.resolveModelInfo('gemini-test').pricing.input, 2);
  assert.equal(h.state.remoteCatalog, saved);
  assert.deepEqual(fetched, [`${sourceUrl}?_t=200`]);

  h.state.catalogWriteError = null;
  const retry = await h.syncCloudCatalog({ force: true });
  assert.equal(retry.lastSyncError, null);
  assert.equal(retry.lastSyncedAtMs, 200);
  assert.equal(retry.catalogVersion, 'new');
  assert.equal(h.resolveModelInfo('gemini-test').pricing.input, 4);
});

test('resolveModelInfo falls back to responseModel when placeholder enum is unmapped', async () => {
  const step = makeStep(1, 'MODEL_PLACEHOLDER_M777', 'gemini-4-argon-high');
  const h = backendHarness({
    summaries: { conv1: { stepCount: 1 } },
    trajectories: { conv1: { trajectory: { steps: [step] } } },
  });
  const p = await h.buildTelemetryPayloadInternal('conv1');
  assert.equal(p.activeConversation.activeModelShort, 'argon-high');
  assert.equal(p.consumption.account.unpricedCalls, 0);
  assert.ok(p.activeConversation.latestStepCostUsd > 0);
});

test('performPluginUpdate blocks overwriting dirty worktrees (including untracked ?? files) without stashing', async () => {
  for (const [rootPath, porcelainOutput] of [
    ['/workspace/antigravity-usage-monitor', ' M sidecars/panel/main.mjs\n'],
    ['/Users/test/.gemini/config/plugins/agy-monitor', '?? sidecars/panel/backend/config.mjs\n'],
  ]) {
    const gitCalls = [];
    const h = backendHarness({
      hasGitDir: true,
      pluginRootPath: rootPath,
      pluginManifest: { name: 'agy-monitor', version: '1.4.0' },
      execFileImpl: (_cmd, args, opts, cb) => {
        const fn = typeof opts === 'function' ? opts : cb;
        gitCalls.push(args);
        if (args.includes('status')) {
          assert(!args.includes('--untracked-files=no'), 'must inspect untracked files too');
          fn(null, porcelainOutput, '');
          return;
        }
        fn(null, '', '');
      },
    });

    const res = await h.performPluginUpdate({ isAuto: false });
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'dirty_worktree');
    assert.equal(gitCalls.length, 1);
    assert(!gitCalls.some((args) => args.includes('stash')));
  }
});

test('ZIP updater retries after an up-to-date check and preserves the backup if rollback fails', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-update-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const pluginRootPath = join(tmp, 'installed');
  const dataDir = join(tmp, 'data');
  mkdirSync(pluginRootPath);
  const oldManifest = JSON.stringify({ name: 'agy-monitor', version: '1.0.0' });
  writeFileSync(join(pluginRootPath, 'plugin.json'), oldManifest);
  let downloads = 0;
  let backupPath;
  const h = backendHarness({
    pluginRootPath, dataDir,
    fsOps: {
      existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
      cpSync(from, to, opts) {
        if (basename(to) === 'backup') {
          backupPath = to;
          return cpSync(from, to, opts);
        }
        throw new Error(from === backupPath ? 'restore failed' : 'install failed');
      },
    },
    remoteFetch: async () => {
      downloads++;
      const zip = Buffer.alloc(1024);
      zip.write('PK');
      return { ok: true, arrayBuffer: async () => zip };
    },
    execFileImpl(cmd, _args, _opts, cb) {
      if (cmd === 'powershell.exe') {
        const extracted = join(dataDir, readdirSync(dataDir)[0], 'extracted');
        writeFileSync(join(extracted, 'plugin.json'), JSON.stringify({ version: '1.1.0' }));
        const panel = join(extracted, 'sidecars', 'panel');
        mkdirSync(panel, { recursive: true });
        for (const file of ['main.mjs', 'app.js', 'styles.css', 'index.html']) writeFileSync(join(panel, file), '');
      }
      cb(null, '', '');
    },
  });

  assert.equal((await h.performPluginUpdate()).upToDate, true);
  writeFileSync(join(pluginRootPath, 'pricing-catalog.json'), JSON.stringify({
    schemaVersion: 1, latestPluginVersion: '1.1.0', pricing: { model: { input: 1, cache: 1, output: 1, short: 'model', family: 'Gemini' } },
  }));
  h.rebuildActiveCatalog();
  const result = await h.performPluginUpdate();
  assert.equal(result.ok, false);
  assert.match(result.message, /install failed.*rollback failed.*restore failed/);
  assert.ok(result.message.includes(backupPath));
  assert.equal(readFileSync(join(backupPath, 'plugin.json'), 'utf8'), oldManifest);
  assert.equal(downloads, 1);
});

test('performPluginUpdate blocks non-main branches and diverged git history', async () => {
  const branchH = backendHarness({
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/agy-monitor',
    pluginManifest: { name: 'agy-monitor', version: '1.4.0' },
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      if (args.includes('rev-parse')) {
        fn(null, 'fix/humanize-copy-strings\n', '');
        return;
      }
      fn(null, '', '');
    },
  });
  const branchRes = await branchH.performPluginUpdate({ isAuto: false });
  assert.equal(branchRes.ok, false);
  assert.equal(branchRes.reason, 'not_on_main_branch');

  const divergedH = backendHarness({
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/agy-monitor',
    pluginManifest: { name: 'agy-monitor', version: '1.3.0' },
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      if (args.includes('rev-parse')) {
        fn(null, mockUpdateRevision(args), '');
        return;
      }
      if (args.includes('show')) {
        fn(null, JSON.stringify({ name: 'agy-monitor', version: '1.4.0' }), '');
        return;
      }
      if (args.includes('merge-base')) {
        fn(new Error('not ancestor'));
        return;
      }
      fn(null, '', '');
    },
  });
  const divRes = await divergedH.performPluginUpdate({ isAuto: false });
  assert.equal(divRes.ok, false);
  assert.equal(divRes.reason, 'diverged_worktree');
});

test('performPluginUpdate refuses to merge when the fetched version is older, equal, or unreadable', async () => {
  for (const showOutput of [
    JSON.stringify({ name: 'agy-monitor', version: '1.2.0' }),
    JSON.stringify({ name: 'agy-monitor', version: '1.4.0' }),
    '', // git show failed or empty — must NOT fall back to cloudSyncState.latestPluginVersion
  ]) {
    const gitCalls = [];
    const h = backendHarness({
      hasGitDir: true,
      pluginRootPath: '/Users/test/.gemini/config/plugins/agy-monitor',
      pluginManifest: { name: 'agy-monitor', version: '1.4.0' },
      remoteCatalog: {
        schemaVersion: 1,
        catalogVersion: '2026.11.03.9',
        updatedAt: '2026-11-03T18:00:00Z',
        latestPluginVersion: '1.9.0',
        pricing: { 'gemini-4-argon': { input: 2, cache: 0.1, output: 10, short: 'argon-4', family: 'Gemini' } },
      },
      execFileImpl: (_cmd, args, opts, cb) => {
        const fn = typeof opts === 'function' ? opts : cb;
        gitCalls.push(args);
        if (args.includes('rev-parse')) {
          fn(null, mockUpdateRevision(args), '');
          return;
        }
        if (args.includes('show')) {
          if (!showOutput) {
            fn(new Error('fatal: Path plugin.json does not exist'));
            return;
          }
          fn(null, showOutput, '');
          return;
        }
        fn(null, '', '');
      },
    });

    const res = await h.performPluginUpdate({ isAuto: false });
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
    assert.equal(res.upToDate, true);
    assert.equal(res.reason, 'already_up_to_date');
    assert.equal(res.currentVersion, '1.4.0');
    assert(!gitCalls.some((args) => args.includes('pull') || args.includes('merge')));
  }
});

test('performPluginUpdate inspects and fast-forwards to the same fetched commit', async () => {
  const gitCalls = [];
  const h = backendHarness({
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/agy-monitor',
    pluginManifest: { name: 'agy-monitor', version: '1.3.1' },
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      gitCalls.push(args);
      if (args.includes('rev-parse')) {
        fn(null, mockUpdateRevision(args), '');
        return;
      }
      if (args.includes('show')) {
        fn(null, JSON.stringify({ name: 'agy-monitor', version: '1.4.0' }), '');
        return;
      }
      if (args.includes('merge')) {
        h.state.pluginManifest = { name: 'agy-monitor', version: '1.4.0' };
      }
      fn(null, '', '');
    },
  });

  const res = await h.performPluginUpdate({ isAuto: false });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'git');
  assert.equal(res.previousVersion, '1.3.1');
  assert.equal(res.currentVersion, '1.4.0');
  assert.equal(res.restarting, false);
  assert.match(res.message, /请手动重启/);
  assert.deepEqual(gitCalls.map((args) => [...args.slice(2)]), [
    ['status', '--porcelain'],
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    ['fetch', 'origin', 'main', '--tags'],
    ['rev-parse', '--verify', 'origin/main^{commit}'],
    ['show', `${FETCHED_HEAD}:plugin.json`],
    ['merge-base', '--is-ancestor', 'HEAD', FETCHED_HEAD],
    ['rev-parse', 'HEAD'],
    ['merge', '--ff-only', FETCHED_HEAD],
  ]);
});

test('Git update rolls back on syntax failure and schedules a supervisor only on success', async () => {
  const pluginRoot = '/Users/test/.gemini/config/plugins/agy-monitor';
  const commands = [];
  const scheduled = [];
  let badSyntax = true;
  let restarts = 0;
  const h = backendHarness({
    hasGitDir: true,
    pluginRootPath: pluginRoot,
    pluginManifest: { name: 'agy-monitor', version: '1.3.1' },
    diskDirs: { [`${pluginRoot}/sidecars/panel/app.js`]: true },
    timerApi: {
      setTimeout: (callback, delay) => scheduled.push({ callback, delay }),
      clearTimeout() {},
    },
    execFileImpl: (cmd, args, _opts, cb) => {
      commands.push(cmd === 'git' ? [...args.slice(2)] : [args[0]]);
      if (args.includes('rev-parse')) {
        cb(null, mockUpdateRevision(args), '');
      } else if (args.includes('show')) {
        cb(null, JSON.stringify({ version: '1.4.0' }), '');
      } else if (cmd === 'node' && badSyntax) {
        cb(new Error('Unexpected token'));
      } else {
        if (args.includes('merge')) h.state.pluginManifest.version = '1.4.0';
        if (args.includes('reset')) h.state.pluginManifest.version = '1.3.1';
        cb(null, '', '');
      }
    },
  });
  const update = async (onRestart) => JSON.parse((await h.dispatchBridgeApiRequest(
    '/api/plugin-update', 'POST', {}, { onRestart },
  )).body);
  const onRestart = () => { restarts += 1; };

  const failed = await update(onRestart);
  assert.equal(failed.ok, false);
  assert.match(failed.message, /Unexpected token/);
  assert.deepEqual(commands.slice(-3), [
    ['merge', '--ff-only', FETCHED_HEAD],
    ['--check'],
    ['reset', '--merge', PREVIOUS_HEAD],
  ]);
  assert.equal(h.state.pluginManifest.version, '1.3.1');
  assert.deepEqual(scheduled, []);

  badSyntax = false;
  const result = await update(onRestart);
  assert.equal(result.ok, true);
  assert.equal(result.restarting, true);
  assert.equal(scheduled.length, 1);
  assert.ok(scheduled[0].delay > 0);
  assert.equal(restarts, 0);
  scheduled[0].callback();
  assert.equal(restarts, 1);
});

test('repository decoupling: ignores foreign upstream catalog latestPluginVersion/TTL and syncs from infinitex233', async () => {
  let fetchedNewRepoUrl = '';
  const cacheH = backendHarness({
    pluginManifest: { name: 'agy-monitor', version: '1.0.0' },
    remoteCatalog: {
      schemaVersion: 1,
      catalogVersion: '2026.11.25.1',
      updatedAt: '2026-11-25T14:23:00+09:00',
      latestPluginVersion: '1.5.5',
      releaseUrl: 'https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest',
      downloadUrl: 'https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/latest/download/usage-monitor.zip',
      archiveFallbackUrl: 'https://codeload.github.com/yuhuan-dev/antigravity-usage-monitor/zip/refs/heads/main',
      sourceUrl: 'https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/main/pricing-catalog.json',
      fetchedAtMs: Date.now() - 60_000,
      pricing: {
        'gemini-4-carbon-high': { input: 2.0, cache: 0.1, output: 10.0, short: 'carbon-4-high', family: 'Gemini' },
      },
    },
    remoteFetch: async (url) => {
      fetchedNewRepoUrl = String(url);
      return {
        ok: true,
        json: async () => ({
          schemaVersion: 1,
          catalogVersion: '2026.11.26.1',
          updatedAt: '2026-11-26T10:00:00+09:00',
          latestPluginVersion: '1.0.1',
          pricing: {
            'gemini-4-carbon-high': { input: 2.0, cache: 0.1, output: 10.0, short: 'carbon-4-high', family: 'Gemini' },
          },
        }),
      };
    },
  });

  const initialStatus = cacheH.getCloudStatus();
  assert.equal(initialStatus.currentPluginVersion, '1.0.0');
  assert.equal(initialStatus.latestPluginVersion, '1.0.0');
  assert.equal(initialStatus.updateAvailable, false);
  assert.equal(initialStatus.lastSyncedAtMs, 0);
  assert.equal(initialStatus.releaseUrl, 'https://github.com/infinitex233/AGY-Monitor/releases/latest');
  assert.equal(initialStatus.downloadUrl, 'https://github.com/infinitex233/AGY-Monitor/releases/latest/download/agy-monitor.zip');

  const synced = await cacheH.syncCloudCatalog({ force: false });
  assert.ok(
    fetchedNewRepoUrl.startsWith('https://raw.githubusercontent.com/infinitex233/AGY-Monitor/main/pricing-catalog.json')
  );
  assert.equal(synced.catalogVersion, '2026.11.26.1');
  assert.equal(synced.latestPluginVersion, '1.0.1');

  const gitCalls = [];
  const updateH = backendHarness({
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/agy-monitor',
    pluginManifest: { name: 'agy-monitor', version: '1.0.0' },
    execFileImpl: (_cmd, args, opts, cb) => {
      const fn = typeof opts === 'function' ? opts : cb;
      gitCalls.push(args);
      if (args.includes('rev-parse')) {
        fn(null, mockUpdateRevision(args), '');
        return;
      }
      if (args.includes('show')) {
        fn(null, JSON.stringify({ name: 'agy-monitor', version: '1.0.1' }), '');
        return;
      }
      if (args.includes('merge')) {
        updateH.state.pluginManifest = { name: 'agy-monitor', version: '1.0.1' };
      }
      fn(null, '', '');
    },
  });

  const updRes = await updateH.performPluginUpdate({ isAuto: false });
  assert.equal(updRes.ok, true);
  assert.equal(updRes.currentVersion, '1.0.1');
  assert.equal(gitCalls.some((args) => args.includes('remote')), false);
});

test('pluginUpdateMode supports manual (default) and off, normalizes legacy auto to manual, and syncCloudCatalog never triggers background auto-update', async () => {
  const defaultH = backendHarness();
  assert.equal(defaultH.loadSettings().pluginUpdateMode, 'manual');
  assert.equal(defaultH.loadSettings().autoUpdatePlugin, false);

  const legacyAutoH = backendHarness({ settings: { autoUpdatePlugin: true, pluginUpdateMode: 'auto' } });
  assert.equal(legacyAutoH.loadSettings().pluginUpdateMode, 'manual');
  assert.equal(legacyAutoH.loadSettings().autoUpdatePlugin, false);

  const offSettings = {};
  let gitTriggered = false;
  const offH = backendHarness({
    settings: offSettings,
    hasGitDir: true,
    pluginRootPath: '/Users/test/.gemini/config/plugins/agy-monitor',
    pluginManifest: { name: 'agy-monitor', version: '1.4.0' },
    remoteFetch: async () => ({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        catalogVersion: '2026.11.11.9',
        updatedAt: '2026-11-11T22:00:00+09:00',
        latestPluginVersion: '1.5.0',
        pricing: {
          'gemini-4-argon': { input: 2.0, cache: 0.1, output: 10.0, short: 'argon-4', family: 'Gemini' },
        },
      }),
    }),
    execFileImpl: (_cmd, _args, opts, cb) => {
      gitTriggered = true;
      const fn = typeof opts === 'function' ? opts : cb;
      fn(null, '', '');
    },
  });

  const saveOff = offH.executeSettingsAction({ pluginUpdateMode: 'off' }).updated;
  assert.equal(saveOff.pluginUpdateMode, 'off');
  assert.equal(saveOff.autoUpdatePlugin, false);
  Object.assign(offSettings, saveOff);

  await offH.syncCloudCatalog({ force: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gitTriggered, false, 'pluginUpdateMode=off must never trigger auto update');

  const saveLegacyAuto = offH.executeSettingsAction({ pluginUpdateMode: 'auto', autoUpdatePlugin: true }).updated;
  assert.equal(saveLegacyAuto.pluginUpdateMode, 'manual');
  assert.equal(saveLegacyAuto.autoUpdatePlugin, false);
  Object.assign(offSettings, saveLegacyAuto);

  await offH.syncCloudCatalog({ force: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(gitTriggered, false, 'syncCloudCatalog must never trigger background auto update');
});

test('argon-b / argon-trial deployment shards resolve phased pricing without wildcarding unknown single-letter suffixes, and custom Git forks suppress upstream update badges', async () => {
  const hPromo = backendHarness({ clock: () => Date.parse('2026-11-20T00:00:00Z') });
  for (const shardSlug of ['gemini-4-argon-b', 'gemini-4-argon-trial', 'gemini-argon-b', 'gemini-argon-trial']) {
    const promoInfo = hPromo.resolveModelInfo(shardSlug);
    assert.equal(promoInfo.label, 'Gemini Argon');
    assert.equal(promoInfo.shortName, 'argon');
    assert.equal(promoInfo.pricing.input, 2.0);
    assert.equal(promoInfo.pricing.output, 10.0);

    const postInfo = hPromo.resolveModelInfo(shardSlug, new Map(), '', '', '', '2026-12-05T00:00:00Z');
    assert.equal(postInfo.pricing.input, 4.0);
    assert.equal(postInfo.pricing.output, 20.0);
  }

  // Unverified single-letter shard must NOT recklessly fall back to base model pricing
  const unknownShard = hPromo.resolveModelInfo('gemini-4-argon-z');
  assert.equal(unknownShard.pricing, null);
  const unknownPlainShard = hPromo.resolveModelInfo('gemini-argon-z');
  assert.equal(unknownPlainShard.pricing, null);

  // Per-layer bidirectional alias backfill: newer remote cloud catalog updating only gemini-4-carbon-high
  // must also update gemini-carbon-high (no stale local $4 left behind), and vice versa.
  const hRemoteLegacyOnly = backendHarness({
    clock: () => Date.parse('2026-12-26T00:00:00Z'),
    remoteCatalog: {
      schemaVersion: 1,
      catalogVersion: '2026.12.26.1',
      updatedAt: '2026-12-26T00:00:00Z',
      pricing: {
        'gemini-4-carbon-high': {
          input: 5.0,
          cache: 0.25,
          output: 25.0,
          short: 'carbon-4-high',
          family: 'Gemini',
          phases: [
            { until: '2026-12-01T00:00:00Z', input: 2.0, cache: 0.1, output: 10.0 },
            { from: '2026-12-01T00:00:00Z', input: 5.0, cache: 0.25, output: 25.0 },
          ],
        },
        'gemini-neon-high': {
          input: 3.5,
          cache: 0.175,
          output: 17.5,
          short: 'neon-high',
          family: 'Gemini',
        },
      },
      placeholders: {
        MODEL_PLACEHOLDER_M429: { modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
      },
    },
  });
  const plainCarbonRemote = hRemoteLegacyOnly.resolveModelInfo('gemini-carbon-high');
  assert.equal(plainCarbonRemote.pricing?.input, 5.0);
  assert.equal(plainCarbonRemote.pricing?.output, 25.0);
  assert.equal(plainCarbonRemote.shortName, 'carbon-high');
  const plainCarbonPreDec = hRemoteLegacyOnly.resolveModelInfo(
    'gemini-carbon-high',
    new Map(),
    '',
    '',
    '',
    '2026-11-20T00:00:00Z'
  );
  assert.equal(plainCarbonPreDec.pricing?.input, 2.0);
  const legacyNeonRemote = hRemoteLegacyOnly.resolveModelInfo('gemini-4-neon-high');
  assert.equal(legacyNeonRemote.pricing?.input, 3.5);
  assert.equal(legacyNeonRemote.shortName, 'neon-high');
  const phCarbonRemote = hRemoteLegacyOnly.resolveModelInfo('MODEL_PLACEHOLDER_M429');
  assert.equal(phCarbonRemote.modelId, 'gemini-carbon-high');
  assert.equal(phCarbonRemote.label, 'Gemini Carbon (High)');

  // Custom Git fork: upstream cloud catalog sync updates model pricing, while suppressing upstream version badge
  const forkH = backendHarness({
    hasGitDir: true,
    gitConfigText: '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/custom-contributor/antigravity-usage-monitor.git\n',
    pluginManifest: { name: 'agy-monitor', version: '1.5.0' },
    remoteFetch: async () => ({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        catalogVersion: '2026.12.10.1',
        updatedAt: '2026-12-10T10:00:00Z',
        latestPluginVersion: '1.9.0',
        pricing: {
          'gemini-5-experimental': {
            input: 6.0,
            cache: 0.3,
            output: 30.0,
            short: 'gem-5-exp',
            family: 'Gemini',
          },
        },
      }),
    }),
  });

  assert.equal(forkH.detectCustomGitForkRepo(), 'custom-contributor/antigravity-usage-monitor');
  const statusAfterSync = await forkH.syncCloudCatalog({ force: true });
  assert.equal(statusAfterSync.catalogVersion, '2026.12.10.1');
  assert.equal(statusAfterSync.updateAvailable, false, 'custom fork must not show false update badge from upstream repo');
  assert.equal(statusAfterSync.latestPluginVersion, '1.5.0');
  assert.equal(
    statusAfterSync.releaseUrl,
    'https://github.com/custom-contributor/antigravity-usage-monitor/releases/latest'
  );
  assert.equal(forkH.resolveModelInfo('gemini-5-experimental').pricing.input, 6.0);
});

test('touchInstalledRuntimeMtimes advances backdated runtime files while preserving .git and .data', (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'ag-um-touch-mtime-'));
  t.after(() => {
    try {
      rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  });

  const panelDir = join(rootDir, 'sidecars', 'panel');
  const gitDir = join(rootDir, '.git');
  const dataDir = join(rootDir, '.data');
  mkdirSync(panelDir, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const runtimeFiles = [
    join(rootDir, 'plugin.json'),
    join(panelDir, 'app.js'),
    join(panelDir, 'main.mjs'),
  ];
  const protectedFiles = [
    join(gitDir, 'HEAD'),
    join(dataDir, 'settings.json'),
  ];

  const eightHoursAgo = new Date(Date.now() - 8 * 3600 * 1000);
  for (const file of [...runtimeFiles, ...protectedFiles]) {
    writeFileSync(file, '{}', 'utf8');
    utimesSync(file, eightHoursAgo, eightHoursAgo);
  }

  const stampedMs = Date.now() + 5000;
  touchInstalledRuntimeMtimes(rootDir, stampedMs);

  for (const file of runtimeFiles) {
    assert.ok(
      statSync(file).mtimeMs >= stampedMs - 2000,
      `Runtime file ${file} mtime should be stamped forward`
    );
  }
  for (const file of protectedFiles) {
    assert.ok(
      statSync(file).mtimeMs < stampedMs - 3600 * 1000,
      `Protected file ${file} mtime must remain untouched`
    );
  }
});
