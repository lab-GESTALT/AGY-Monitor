import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createMockDom } from './mock-dom.mjs';
import { EventEmitter } from 'node:events';
import {
  buildHandoffSummary,
  createHostPerfController,
  createHostPerfWorkerPool,
  disposeHostPerfWorkerPool,
  resolveHostPerfDataDir,
  runHostPerfWorkerTask,
  switchMagpiePresetEssentials,
} from '../backend/host-perf-actions.mjs';
import { dispatchBridgeApiRequest } from '../backend/api-actions.mjs';
import { SCHEMA_VERSION } from '../backend/host-perf-core/monitor/schema.mjs';
import { analyzeSnapshot } from '../backend/host-perf-core/monitor/analyzer.mjs';
import { collectReleaseRuntimeFiles } from '../scripts/pack-release-zip.mjs';
import { getViewTabs } from '../src/store/uiStore.js';
import { I18N_MESSAGES_ZH_CN } from '../src/i18n/zh-CN.js';
import { I18N_MESSAGES_EN_US } from '../src/i18n/en-US.js';
import { DEFAULT_SETTINGS_SCHEMA } from '../backend/settings-schema.mjs';
import { normalizeLanguageSetting } from '../shared/settings-normalization.mjs';

const PANEL_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agym-host-perf-test-'));
}

function makeFakeSnapshot(freeRamMb = 10240) {
  return {
    schemaVersion: SCHEMA_VERSION,
    capturedAt: '2026-12-08T14:30:00.000Z',
    platform: 'win32',
    sampleSec: 1,
    logicalCores: 32,
    totalProcessCount: 150,
    memory: {
      freeRamMb,
      totalRamMb: 32768,
      usedPct: Number((((32768 - freeRamMb) / 32768) * 100).toFixed(1)),
      freeVirtualMb: 12000,
      totalVirtualMb: 40960,
    },
    pagefiles: [],
    displays: [{ Name: 'NVIDIA GeForce RTX 4090 Laptop GPU', CurrentRefreshRate: 240, Status: 'OK' }],
    gpu: {
      name: 'NVIDIA GeForce RTX 4090 Laptop GPU',
      usedVramMb: 2800,
      totalVramMb: 16376,
      utilPct: 4,
      tempC: 58,
      powerW: 32,
    },
    antigravityRender: {
      processCount: 5,
      rendererCount: 3,
      rendererTotalRamMb: 480,
      rendererPeakRamMb: 360,
      rendererTotalPrivateMb: 460,
      gpuProcessPid: 33868,
      gpuProcessRamMb: 170,
      gpuProcessPrivateMb: 420,
      gpuProcessDedicatedVramMb: 155,
      gpuProcessSharedGpuMb: 40,
      totalDedicatedVramMb: 185,
      totalSharedGpuMb: 41,
      diskCacheMb: 148,
      processes: [],
    },
    filesystem: {
      brain: {
        installed: true,
        conversationCount: 10,
        largestConversation: null,
        largestTranscript: null,
        recentTranscripts: [],
      },
      antigravityCache: {
        installed: true,
        userDataDir: '~/AppData/Roaming/Antigravity',
        totalMb: 148,
        totalFiles: 700,
        breakdown: {},
        partitionCount: 1,
        partitionCacheMb: 55,
        partitionCacheFiles: 300,
      },
      magpie: { installed: true, usageJsonlMb: 1.2, preset: 'essentials' },
      codex: { installed: true, threadHistoryMb: 50, logsDbMb: 10, codexWalMb: 0.5, activeWriterLocks: 0 },
      orca: { installed: true, stallCount: 0, maxStallMs: 0 },
      workspaceWatchers: {
        repo: {
          path: '~/repo/.vscode/settings.json',
          exists: true,
          configured: true,
          isParentWithoutGit: false,
          childRepos: [],
        },
      },
    },
    watched: [],
    topCpu: [],
    topRam: [],
  };
}

test('resolveHostPerfDataDir defaults to shared host-perf-guard plugin_data directory', () => {
  const fakeHome = path.join(os.tmpdir(), 'fake-home-dir');
  const resolved = resolveHostPerfDataDir(null, { PLUGIN_DATA: '/unrelated/agy-monitor' }, fakeHome);
  assert.equal(
    resolved,
    path.join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'host-perf-guard')
  );
});

test('all 7 /api/host-perf/* routes enforce cooldown, sanitize homeDir, and round-trip guard config', async () => {
  const dir = makeTempDir();
  try {
    const fakeHome = path.join(dir, 'home-secret-user');
    const dataDir = path.join(fakeHome, 'plugin-data');
    const lockDir = path.join(fakeHome, 'locks');
    const repoRoot = path.join(fakeHome, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, 'stale-test.lock'),
      JSON.stringify({ pid: 9999999, host: 'manual', workload: 'test', acquiredAt: '2026-12-08T00:00:00Z' }),
      'utf8'
    );

    let clockMs = 10_000;
    let sampleCount = 0;
    const controller = createHostPerfController({
      homeDir: fakeHome,
      dataDir,
      lockDir,
      repoRoot,
      cooldownMs: 3000,
      now: () => clockMs,
      collectHostSnapshot: () => {
        sampleCount += 1;
        return makeFakeSnapshot(10240 - sampleCount * 100);
      },
      detectRunning: () => ({ ok: true, pids: [12345] }),
      probeLocked: () => ({ ok: true, lockedCount: 0, lockedMb: 0, samples: [] }),
      execFileSync: () => '[]',
    });

    const opts = { hostPerfController: controller };

    // 1. GET /api/host-perf/state (cold start, zero sampling, sanitized paths)
    const stateRes = await dispatchBridgeApiRequest('/api/host-perf/state', 'GET', {}, opts);
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.body.toLowerCase().includes(fakeHome.toLowerCase()), false);
    const stateJson = JSON.parse(stateRes.body);
    assert.equal(stateJson.snapshotSource, 'none');
    assert.equal(stateJson.locks.stale.length, 1);

    // 2. GET /api/host-perf/snapshot (live sample + cooldown hit)
    const snap1 = await dispatchBridgeApiRequest('/api/host-perf/snapshot', 'GET', { record: '1' }, opts);
    assert.equal(snap1.status, 200);
    assert.equal(JSON.parse(snap1.body).cached, false);
    assert.equal(sampleCount, 1);

    clockMs += 1000;
    const snap2 = await dispatchBridgeApiRequest('/api/host-perf/snapshot', 'GET', { record: '1' }, opts);
    assert.equal(snap2.status, 200);
    assert.equal(JSON.parse(snap2.body).cached, true);
    assert.equal(sampleCount, 1);

    // 3. GET /api/host-perf/fix-preview & POST /api/host-perf/fix-apply
    const previewRes = await dispatchBridgeApiRequest('/api/host-perf/fix-preview', 'GET', {}, opts);
    assert.equal(previewRes.status, 200);
    assert.equal(JSON.parse(previewRes.body).dryRun, true);
    assert.equal(fs.existsSync(path.join(repoRoot, '.vscode', 'settings.json')), false);

    const applyRes = await dispatchBridgeApiRequest(
      '/api/host-perf/fix-apply',
      'POST',
      { confirmKillBrowsers: false },
      opts
    );
    assert.equal(applyRes.status, 200);
    assert.equal(fs.existsSync(path.join(repoRoot, '.vscode', 'settings.json')), true);

    // 4. GET /api/host-perf/cache-preview (blocked while running)
    const cacheRes = await dispatchBridgeApiRequest('/api/host-perf/cache-preview', 'GET', {}, opts);
    assert.equal(cacheRes.status, 200);
    const cacheJson = JSON.parse(cacheRes.body);
    assert.equal(cacheJson.dryRun, true);
    assert.equal(cacheJson.status, 'blocked-running');
    assert.ok(Array.isArray(cacheJson.runningPids) && cacheJson.runningPids.includes(12345));

    // 5. POST /api/host-perf/locks-purge
    fs.writeFileSync(
      path.join(lockDir, 'stale-again.lock'),
      JSON.stringify({ pid: 9999998, host: 'manual', workload: 'test', acquiredAt: '2026-12-08T00:00:00Z' }),
      'utf8'
    );
    const purgeRes = await dispatchBridgeApiRequest('/api/host-perf/locks-purge', 'POST', {}, opts);
    assert.equal(purgeRes.status, 200);
    assert.equal(JSON.parse(purgeRes.body).removed.length, 1);

    // 6. POST /api/host-perf/config save + reset
    const saveRes = await dispatchBridgeApiRequest(
      '/api/host-perf/config',
      'POST',
      { config: { testConcurrency: 2, sessionLowRamGb: 7.5, allowCommands: ['custom-ok'] } },
      opts
    );
    assert.equal(saveRes.status, 200);
    const saveJson = JSON.parse(saveRes.body);
    assert.equal(saveJson.config.testConcurrency, 2);
    assert.equal(saveJson.config.sessionLowRamGb, 7.5);
    assert.deepEqual(saveJson.config.allowCommands, ['custom-ok']);

    const resetRes = await dispatchBridgeApiRequest(
      '/api/host-perf/config',
      'POST',
      { reset: true },
      opts
    );
    assert.equal(resetRes.status, 200);
    const resetJson = JSON.parse(resetRes.body);
    assert.equal(resetJson.reset, true);
    assert.equal(resetJson.config.testConcurrency, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HostPerfView tab wiring, i18n parity, emoji-free assets, and release pack inclusion', () => {
  const tabs = getViewTabs();
  assert.deepEqual(
    tabs.map((item) => item.value),
    ['overview', 'consumption', 'host_perf', 'settings']
  );

  const zhHostKeys = Object.keys(I18N_MESSAGES_ZH_CN).filter((k) => k.startsWith('hostPerf.')).sort();
  const enHostKeys = Object.keys(I18N_MESSAGES_EN_US).filter((k) => k.startsWith('hostPerf.')).sort();
  assert.ok(zhHostKeys.length >= 60);
  assert.deepEqual(zhHostKeys, enHostKeys);

  const viewJs = fs.readFileSync(path.join(PANEL_DIR, 'src', 'views', 'HostPerfView.js'), 'utf8');
  const viewCss = fs.readFileSync(path.join(PANEL_DIR, 'src', 'styles', 'views-host-perf.css'), 'utf8');
  assert.equal(/\p{Extended_Pictographic}/u.test(viewJs), false);
  assert.equal(/\p{Extended_Pictographic}/u.test(viewCss), false);
  assert.equal(viewJs.includes('setInterval('), false, 'HostPerfView must never poll in background');

  const releaseFiles = collectReleaseRuntimeFiles();
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-actions.mjs'));
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-sample-worker.mjs'));
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-core/monitor/worker-audit.mjs'));
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-core/hooks/config.mjs'));
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-core/monitor/host-collector.mjs'));
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-core/remediate/fixer.mjs'));
  assert.equal(DEFAULT_SETTINGS_SCHEMA.language, 'auto');
  assert.equal(normalizeLanguageSetting(''), 'auto');
  assert.equal(normalizeLanguageSetting('unknown'), 'auto');
  assert.equal(normalizeLanguageSetting('en-US'), 'en-US');
  assert.equal(normalizeLanguageSetting('auto'), 'auto');

  const infoTopics = [
    'overview',
    'memory',
    'ssdWriteBurn',
    'quickActions',
    'findings',
    'workers',
    'maintenance',
    'spend',
    'guard',
  ];
  for (const topic of infoTopics) {
    for (const part of ['title', 'how', 'why', 'safety']) {
      const key = `hostPerf.info.${topic}.${part}`;
      assert.ok(I18N_MESSAGES_ZH_CN[key], `Missing zh-CN ${key}`);
      assert.ok(I18N_MESSAGES_EN_US[key], `Missing en-US ${key}`);
    }
  }
  assert.equal(/font-size\s*:\s*\d/.test(viewCss), false, 'views-host-perf.css must use --fs-* tokens only');
  assert.ok(viewCss.includes(':host([data-ui-theme="liquid-glass"]) .host-perf-info-popover'));
  assert.ok(viewCss.includes('var(--lg-popover-bg)'));
  assert.equal(viewCss.includes('--lg-overlay-card-bg'), false, 'popover must use opaque --lg-popover-bg');
  assert.ok(viewJs.includes("closest('.app-shell')"), 'info popover must measure bounds relative to .app-shell');
});

test('POST /api/host-perf/action enforces strict allowlist, Magpie preset switch, and ConversationService calls', async () => {
  const dir = makeTempDir();
  try {
    const fakeHome = path.join(dir, 'home-act');
    const dataDir = path.join(fakeHome, 'data');
    const lockDir = path.join(fakeHome, 'locks');
    const repoRoot = path.join(fakeHome, 'repo');
    const magpieDir = path.join(fakeHome, '.config', 'magpie');
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });
    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, 'plugins.yml'), 'preset: all\n', 'utf8');
    fs.writeFileSync(path.join(magpieDir, 'usage.jsonl'), '{"a":1}\n'.repeat(200), 'utf8');
    fs.writeFileSync(
      path.join(lockDir, 'stale-act.lock'),
      JSON.stringify({ pid: 9999997, host: 'manual', class: 'test' }),
      'utf8'
    );

    const convCalls = [];
    const controller = createHostPerfController({
      homeDir: fakeHome,
      dataDir,
      lockDir,
      repoRoot,
      collectHostSnapshot: () => makeFakeSnapshot(),
      execFileSync: () => '[]',
      callConversationService: async (method, payload) => {
        convCalls.push({ method, payload });
        if (method === 'CreateConversation') {
          return { conversation: { id: 'new-conv-12345678' } };
        }
        return { conversation: { id: payload.conversationId, annotations: payload.annotations } };
      },
    });
    const opts = { hostPerfController: controller };

    // Unknown action rejected with 400
    const badRes = await dispatchBridgeApiRequest('/api/host-perf/action', 'POST', { kind: 'shell_exec' }, opts);
    assert.equal(badRes.status, 400);

    // kill_orphan_browsers requires explicit confirm=true
    const unconfirmedKill = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'kill_orphan_browsers', confirm: false },
      opts
    );
    assert.equal(unconfirmedKill.status, 400);

    // quick_release applies safe watcher + lock purge cleanly
    const qrRes = await dispatchBridgeApiRequest('/api/host-perf/action', 'POST', { kind: 'quick_release' }, opts);
    assert.equal(qrRes.status, 200);
    assert.equal(fs.existsSync(path.join(repoRoot, '.vscode', 'settings.json')), true);

    // set_magpie_essentials backs up and switches preset: all -> essentials
    const presetRes = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'set_magpie_essentials' },
      opts
    );
    assert.equal(presetRes.status, 200);
    const presetJson = JSON.parse(presetRes.body);
    assert.equal(presetJson.result.changed, true);
    assert.match(fs.readFileSync(path.join(magpieDir, 'plugins.yml'), 'utf8'), /preset:\s*essentials/);
    assert.equal(fs.existsSync(path.join(magpieDir, 'plugins.yml.bak')), true);

    // archive_magpie_log archives and truncates usage.jsonl
    const archLogRes = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'archive_magpie_log' },
      opts
    );
    assert.equal(archLogRes.status, 200);
    assert.equal(fs.statSync(path.join(magpieDir, 'usage.jsonl')).size, 0);

    // archive_conversation & create_fresh_conversation call ConversationService
    const archConvRes = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'archive_conversation', conversationId: 'c029144b-ef81-4901-b6dd-6cde055b3ca0' },
      opts
    );
    assert.equal(archConvRes.status, 200);
    const createRes = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'create_fresh_conversation', title: 'Fresh Handoff' },
      opts
    );
    assert.equal(createRes.status, 200);
    assert.equal(JSON.parse(createRes.body).conversationId, 'new-conv-12345678');
    assert.equal(convCalls.length, 2);
    assert.equal(convCalls[0].method, 'UpdateConversation');
    assert.equal(convCalls[0].payload.annotations.archived, true);
    assert.equal(convCalls[1].method, 'CreateConversation');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker cleanup actions purge only verified killed subagents, archive stale subagents, and release Orca workers', async () => {
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite');
  const dir = makeTempDir();
  try {
    const fakeHome = path.join(dir, 'home-workers');
    const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
    const brainDir = path.join(agyDir, 'brain');
    const dataDir = path.join(fakeHome, 'data');
    const lockDir = path.join(fakeHome, 'locks');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });

    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const killedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const staleId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const runningId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

    const db = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        source INTEGER,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        step_count INTEGER,
        last_modified_time TEXT
      )
    `);
    const ins = db.prepare(
      'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    ins.run(rootId, 'Main', 'CASCADE_RUN_STATUS_IDLE', 1, '', 0, '', 0, 0, 10, '2026-12-08T10:00:00Z');
    ins.run(killedId, 'Killed', 'CASCADE_RUN_STATUS_IDLE', 16, rootId, 1, 'self', 0, 1, 20, '2026-12-01T10:00:00Z');
    ins.run(staleId, 'Stale', 'CASCADE_RUN_STATUS_IDLE', 16, rootId, 1, 'research', 0, 0, 15, '2026-12-01T10:00:00Z');
    ins.run(runningId, 'Live', 'CASCADE_RUN_STATUS_RUNNING', 16, rootId, 1, 'browser', 1, 0, 5, '2026-12-08T14:59:00Z');
    db.close();

    fs.mkdirSync(path.join(brainDir, killedId), { recursive: true });
    fs.writeFileSync(path.join(brainDir, killedId, 'trace.bin'), Buffer.alloc(256 * 1024, 1));
    fs.mkdirSync(path.join(brainDir, rootId), { recursive: true });

    const convCalls = [];
    const orcaCalls = [];
    const controller = createHostPerfController({
      homeDir: fakeHome,
      dataDir,
      lockDir,
      collectHostSnapshot: () => makeFakeSnapshot(),
      execFileSync: (bin, args) => {
        orcaCalls.push({ bin, args });
        if (args.includes('worker-list')) {
          return JSON.stringify({
            ok: true,
            result: {
              workers: [
                { dispatchId: 'ctx_unrel99', state: 'succeeded', liveness: 'exited', terminalState: 'open', workspace: 'w1' },
                { dispatchId: 'ctx_rel88', state: 'succeeded', liveness: 'exited', terminalState: 'released', workspace: 'w2' },
              ],
            },
          });
        }
        return JSON.stringify({ ok: true });
      },
      callConversationService: async (method, payload) => {
        convCalls.push({ method, payload });
        return { ok: true };
      },
    });
    const opts = { hostPerfController: controller };

    // Unconfirmed purge rejected with 400
    const badPurge = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'purge_killed_subagents', confirm: false },
      opts
    );
    assert.equal(badPurge.status, 400);

    // Confirmed purge deletes ONLY killedId + its brain dir, never rootId or runningId
    const purgeRes = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'purge_killed_subagents', confirm: true },
      opts
    );
    assert.equal(purgeRes.status, 200);
    assert.equal(JSON.parse(purgeRes.body).deletedCount, 1);
    assert.equal(fs.existsSync(path.join(brainDir, killedId)), false);
    assert.equal(fs.existsSync(path.join(brainDir, rootId)), true);
    assert.equal(convCalls[0].method, 'DeleteConversation');
    assert.equal(convCalls[0].payload.conversationId, killedId);

    // Archive stale subagents calls UpdateConversation { archived: true } on staleId only
    const archRes = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'archive_stale_subagents' },
      opts
    );
    assert.equal(archRes.status, 200);
    assert.equal(JSON.parse(archRes.body).archivedCount, 1);
    assert.equal(convCalls[1].method, 'UpdateConversation');
    assert.equal(convCalls[1].payload.conversationId, staleId);

    // Release Orca workers releases only ctx_unrel99
    const relRes = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'release_orca_workers' },
      opts
    );
    assert.equal(relRes.status, 200);
    assert.deepEqual(JSON.parse(relRes.body).releasedIds, ['ctx_unrel99']);
    assert.ok(orcaCalls.some((c) => c.args.includes('worker-release') && c.args.includes('ctx_unrel99')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('create_fresh_conversation builds sanitized handoffPrompt, getStatePayload exposes alertSummary, and getViewTabs carries alert dot state', async () => {
  const dir = makeTempDir();
  try {
    const fakeHome = path.join(dir, 'secret-home-user');
    const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
    const convDir = path.join(agyDir, 'conversations');
    const convId = '11111111-2222-4333-8444-555555555555';
    const txDir = path.join(agyDir, 'brain', convId, '.system_generated', 'logs');
    const dataDir = path.join(fakeHome, 'data');
    const lockDir = path.join(fakeHome, 'locks');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(txDir, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, `${convId}.db`), Buffer.alloc(2 * 1024 * 1024, 1));
    fs.writeFileSync(
      path.join(txDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: `Fix issue in ${path.join(fakeHome, 'repo', 'app.js')}` }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'working' }),
        JSON.stringify({ type: 'USER_INPUT', content: 'Verify handoff prompt output' }),
      ].join('\n') + '\n',
      'utf8'
    );

    const controller = createHostPerfController({
      homeDir: fakeHome,
      dataDir,
      lockDir,
      collectHostSnapshot: () => makeFakeSnapshot(2048),
      execFileSync: () => '[]',
      callConversationService: async (method, payload) => {
        if (method === 'CreateConversation') {
          return { conversation: { id: 'fresh-99999999', title: payload.title } };
        }
        return { ok: true };
      },
    });
    const opts = { hostPerfController: controller };

    const createRes = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      {
        kind: 'create_fresh_conversation',
        sourceConversationId: convId,
        sourceTitle: 'Giant Session',
        sourceSteps: 1620,
        workspace: path.join(fakeHome, 'repo'),
      },
      opts
    );
    assert.equal(createRes.status, 200);
    const created = JSON.parse(createRes.body);
    assert.equal(created.conversationId, 'fresh-99999999');
    assert.match(created.handoffPrompt, /1620 steps/);
    assert.match(created.handoffPrompt, /local \.db 2 MB/);
    assert.match(created.handoffPrompt, /Verify handoff prompt output/);
    assert.equal(created.handoffPrompt.toLowerCase().includes(fakeHome.toLowerCase()), false);

    // Live snapshot with low RAM triggers critical alertSummary
    await dispatchBridgeApiRequest('/api/host-perf/snapshot', 'GET', { record: '0', force: '1' }, opts);
    const stateRes = await dispatchBridgeApiRequest('/api/host-perf/state', 'GET', {}, opts);
    assert.equal(stateRes.status, 200);
    const stateJson = JSON.parse(stateRes.body);
    assert.equal(stateJson.alertSummary.tone, 'critical');
    assert.ok(stateJson.alertSummary.count >= 1);

    // getViewTabs propagates alertTone/alertTitle cleanly on host_perf tab
    const tabsWithAlert = getViewTabs({
      hostPerfAlert: { tone: 'critical', count: 2, title: '2 critical alerts' },
    });
    const hostTab = tabsWithAlert.find((item) => item.value === 'host_perf');
    assert.equal(hostTab.alertTone, 'critical');
    assert.equal(hostTab.alertTitle, '2 critical alerts');

    // Local-lag remediation copy never mis-recommends /compact to free Renderer RAM
    assert.match(I18N_MESSAGES_ZH_CN['hostPerf.f.antigravity-renderer-ram-bloat.action'], /交接开新会话/);
    assert.match(I18N_MESSAGES_EN_US['hostPerf.f.antigravity-renderer-ram-bloat.action'], /Handoff New Session/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pstack hardening: JSON-array workspace_uris, UTF-8 tail slicing, CRLF Magpie YAML, 409 mutex, SSH guard, and UI/CSS invariants', async () => {
  const dir = makeTempDir();
  try {
    const fakeHome = path.join(dir, 'home-secret-pstack');
    const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
    const convId = 'eeeeeeee-1111-4222-8333-444444444444';
    const killedId = 'ffffffff-1111-4222-8333-444444444444';
    const rootId = '11111111-2222-4333-8444-555555555555';
    const txDir = path.join(agyDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(txDir, { recursive: true });

    // Create > 65 KiB transcript with multi-byte UTF-8 Chinese characters across the tail boundary
    const padLine = `${JSON.stringify({ type: 'ASSISTANT', content: '中文填充数据'.repeat(120) })}\n`;
    const bigPrefix = padLine.repeat(60);
    const tailUserLine = `${JSON.stringify({ type: 'USER_INPUT', content: `检查 ${fakeHome}\\secret-proj 的进度` })}\n`;
    fs.writeFileSync(path.join(txDir, 'transcript.jsonl'), bigPrefix + tailUserLine, 'utf8');

    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req('node:sqlite');
    const summaryDbPath = path.join(agyDir, 'conversation_summaries.db');
    const db = new DatabaseSync(summaryDbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        source INTEGER,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT
      )
    `);
    const wsUri = `file:///${path.join(fakeHome, 'my-workspace').replace(/\\/g, '/')}`;
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run(convId, `Task in ${fakeHome}\\repo`, 'CASCADE_RUN_STATUS_IDLE', 1, '', 0, '', 0, 0, 910, '2026-12-08T12:00:00.000Z', JSON.stringify([wsUri]));
    ins.run(rootId, 'Root', 'CASCADE_RUN_STATUS_IDLE', 1, '', 0, '', 0, 0, 10, '2026-12-08T12:00:00.000Z', '');
    ins.run(killedId, 'Killed Child', 'CASCADE_RUN_STATUS_IDLE', 16, rootId, 1, 'self', 0, 1, 20, '2026-12-06T12:00:00.000Z', '');
    db.close();

    // 1. buildHandoffSummary parses JSON-array workspace_uris and sanitizes homeDir in workspace, title & goals
    const handoff = buildHandoffSummary({ homeDir: fakeHome, conversationId: convId });
    assert.equal(handoff.sourceMetrics.workspace, '~/my-workspace');
    assert.equal(handoff.handoffPrompt.includes(fakeHome), false);
    assert.match(handoff.handoffPrompt, /~\/my-workspace/);
    assert.match(handoff.handoffPrompt, /检查 ~[\\/]secret-proj 的进度/);

    // 2. switchMagpiePresetEssentials ignores empty CRLF preset & nested keys, updates quoted top-level preset
    const magpieDir = path.join(fakeHome, '.config', 'magpie');
    fs.mkdirSync(magpieDir, { recursive: true });
    const ymlPath = path.join(magpieDir, 'plugins.yml');
    fs.writeFileSync(ymlPath, 'preset:\r\n  nested: foo\r\nservers:\r\n  preset: all\r\n', 'utf8');
    const noMatch = switchMagpiePresetEssentials(fakeHome);
    assert.equal(noMatch.changed, false);
    assert.equal(noMatch.action, 'no-preset-key');

    fs.writeFileSync(ymlPath, 'preset: "all" # comment\r\nservers:\r\n  preset: all\r\n', 'utf8');
    const switched = switchMagpiePresetEssentials(fakeHome);
    assert.equal(switched.changed, true);
    assert.equal(switched.previousPreset, 'all');
    const ymlAfter = fs.readFileSync(ymlPath, 'utf8');
    assert.match(ymlAfter, /^preset: "essentials" # comment/m);

    // 3. Remote SSH endpoint blocks mutating POSTs (400) while allowing GET state with meta.isRemoteEndpoint=true
    let releaseFirstDelete;
    let deleteCallNum = 0;
    const controller = createHostPerfController({
      homeDir: fakeHome,
      dataDir: path.join(fakeHome, 'data'),
      lockDir: path.join(fakeHome, 'locks'),
      repoRoot: dir,
      collectHostSnapshot: () => makeFakeSnapshot(10240),
      callConversationService: async (method) => {
        if (method === 'DeleteConversation') {
          deleteCallNum += 1;
          if (deleteCallNum === 1) {
            await new Promise((resolve) => {
              releaseFirstDelete = resolve;
            });
          }
          throw new Error('simulated RPC error');
        }
        return { conversation: { id: 'new-1' } };
      },
    });

    const remoteState = await dispatchBridgeApiRequest(
      '/api/host-perf/state',
      'GET',
      {},
      { hostPerfController: controller, endpointId: 'ssh:prod' }
    );
    assert.equal(remoteState.status, 200);
    assert.equal(JSON.parse(remoteState.body).meta.isRemoteEndpoint, true);

    const remotePost = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'quick_release' },
      { hostPerfController: controller, endpointId: 'ssh:prod' }
    );
    assert.equal(remotePost.status, 400);
    assert.equal(JSON.parse(remotePost.body).ok, false);

    // 4. Concurrent destructive mutations return HTTP 409; all-failed purge returns HTTP 500 ok:false
    const p1 = dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'purge_killed_subagents', confirm: true },
      { hostPerfController: controller }
    );
    // Allow p1 to acquire mutex and enter DeleteConversation
    await new Promise((r) => setTimeout(r, 15));
    const p2 = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'purge_killed_subagents', confirm: true },
      { hostPerfController: controller }
    );
    assert.equal(p2.status, 409);
    releaseFirstDelete();
    const res1 = await p1;
    assert.equal(res1.status, 500);
    const body1 = JSON.parse(res1.body);
    assert.equal(body1.ok, false);
    assert.equal(body1.failedCount, 1);

    // 5. Static UI/CSS/i18n invariants
    const viewSrc = fs.readFileSync(path.join(PANEL_DIR, 'src', 'views', 'HostPerfView.js'), 'utf8');
    assert.equal(viewSrc.includes('GWCtlSrv'), false, 'HostPerfView must use GlassWire, never GWCtlSrv');
    assert.match(viewSrc, /Stop-Service -Name GlassWire/);
    assert.equal(viewSrc.includes('setInterval('), false, 'HostPerfView must never use setInterval');
    assert.equal(
      viewSrc.includes('uiStore.setState({ hostPerfAlert:'),
      false,
      'HostPerfView must write hostStateAlert, leaving hostPerfAlert exclusively to App.js'
    );
    assert.match(viewSrc, /hostStateAlert/);

    const cssSrc = fs.readFileSync(path.join(PANEL_DIR, 'src', 'styles', 'views-host-perf.css'), 'utf8');
    assert.equal(/font-size\s*:\s*\d+(?:\.\d+)?px/i.test(cssSrc), false, 'No hardcoded px font-size in views-host-perf.css');
    assert.match(cssSrc, /@container agy-panel \(max-width:\s*420px\)/);
    assert.match(cssSrc, /--hp-pop-x/);
    assert.match(cssSrc, /\.wm-popover-panel \.host-perf-info-popover/);
    assert.match(cssSrc, /\[data-ui-theme="liquid-glass"\] \.status-tag\.state-danger/);
    assert.match(cssSrc, /\.is-armed:hover:not\(:disabled\)/);

    const zhKeys = Object.keys(I18N_MESSAGES_ZH_CN).sort();
    const enKeys = Object.keys(I18N_MESSAGES_EN_US).sort();
    assert.deepEqual(zhKeys, enKeys, 'zh-CN and en-US must have 100% key parity');
    assert.ok(I18N_MESSAGES_ZH_CN['hostPerf.f.external-memory-pressure-spike.title']);
    assert.ok(I18N_MESSAGES_EN_US['hostPerf.f.external-memory-pressure-spike.title']);
    assert.match(viewSrc, /AUTO_REFRESH_LOW_RAM_INTERVAL_MS/);
    assert.match(viewSrc, /host-perf-top-ram-line/);

    // Synced analyzer avoids false-positive repaint storm on calm high-lifetime writeMb and flags external RAM spikes
    const calmExtSnap = makeFakeSnapshot(2400);
    calmExtSnap.watched = [
      {
        pid: 15004,
        name: 'Antigravity',
        oneCorePct: 8,
        allCoresPct: 0.2,
        cpuSec: 3000,
        ramMb: 650,
        handles: 800,
        readMb: 1000,
        writeMb: 520000,
        readMbPerSec: 0.1,
        writeMbPerSec: 0.2,
        pageFaults: 1000,
        cmd: 'Antigravity --type=renderer',
      },
    ];
    calmExtSnap.topRam = [
      {
        pid: 29092,
        name: 'alma-server',
        oneCorePct: 10,
        allCoresPct: 0.3,
        cpuSec: 400,
        ramMb: 10578,
        handles: 400,
        readMb: 500,
        writeMb: 50,
        pageFaults: 1000,
        cmd: 'alma-server.exe serve',
      },
    ];
    const extAnalysis = analyzeSnapshot(calmExtSnap);
    assert.equal(
      extAnalysis.findings.some((f) => f.id === 'antigravity-gpu-dwm-repaint-storm'),
      false
    );
    const extFinding = extAnalysis.findings.find((f) => f.id === 'external-memory-pressure-spike');
    assert.ok(extFinding);
    assert.equal(extFinding.evidence.processName, 'alma-server');
    assert.equal(extFinding.evidence.ramMb, 10578);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function flushMicrotasks(rounds = 32) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function setupHostPerfDomEnv(t, { fetchImpl }) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevRo = globalThis.ResizeObserver;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  const { document } = createMockDom();
  const copiedTexts = [];
  const storageMap = new Map();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 460,
    innerHeight: 820,
    devicePixelRatio: 1,
    getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'visible', zoom: '', transform: 'none' }),
    addEventListener() {},
    removeEventListener() {},
    sidecar: {
      fetch: fetchImpl,
    },
  };
  globalThis.getComputedStyle = globalThis.window.getComputedStyle;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      language: 'zh-CN',
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text);
        },
      },
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    configurable: true,
  });

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.ResizeObserver = prevRo;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
    if (prevStorageDesc) Object.defineProperty(globalThis, 'localStorage', prevStorageDesc);
    else delete globalThis.localStorage;
  });

  return { document, copiedTexts };
}

test('HostPerfView new i18n keys, CSS idle pill, action-tier findings, Magpie gui-cpu mode, and Swap/MemComp Card 2 chip', async (t) => {
  const newHostKeys = [
    'hostPerf.autoRefreshIdle',
    'hostPerf.swapCompLine',
    'hostPerf.btnCopyInspectProc',
    'hostPerf.f.antigravity-sidecar-io-storm.title',
    'hostPerf.f.antigravity-sidecar-io-storm.action',
    'hostPerf.f.memory-compression-swap-thrash.title',
    'hostPerf.f.memory-compression-swap-thrash.action',
    'hostPerf.f.runaway-background-cpu-burn.title',
    'hostPerf.f.runaway-background-cpu-burn.action',
    'hostPerf.f.magpie-background-io-burn.guiTitle',
    'hostPerf.f.magpie-background-io-burn.guiAction',
  ];
  for (const key of newHostKeys) {
    assert.ok(I18N_MESSAGES_ZH_CN[key], `Missing zh-CN ${key}`);
    assert.ok(I18N_MESSAGES_EN_US[key], `Missing en-US ${key}`);
    assert.equal(/\p{Extended_Pictographic}/u.test(I18N_MESSAGES_ZH_CN[key]), false);
    assert.equal(/\p{Extended_Pictographic}/u.test(I18N_MESSAGES_EN_US[key]), false);
  }
  const viewCss = fs.readFileSync(path.join(PANEL_DIR, 'src', 'styles', 'views-host-perf.css'), 'utf8');
  assert.match(viewCss, /\.host-perf-auto-pill\.is-idle\b/);
  assert.equal(/font-size\s*:\s*\d+(?:\.\d+)?px/i.test(viewCss), false);

  let currentStatePayload = null;
  const { document, copiedTexts } = setupHostPerfDomEnv(t, {
    fetchImpl: async (url) => {
      const payload = String(url).includes('/api/host-perf/snapshot')
        ? { cached: false, analysis: currentStatePayload?.analysis }
        : currentStatePayload;
      return {
        ok: true,
        status: 200,
        json: async () => payload,
      };
    },
  });

  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const prevLang = i18nStore.getState().language;
  const { uiStore } = await import('../src/store/uiStore.js');
  const prevUiState = { ...uiStore.getState() };

  const snap = makeFakeSnapshot(10240);
  snap.capturedAt = new Date().toISOString();
  snap.pagefiles = [{ CurrentUsage: 640 }, { CurrentUsage: 128 }];
  snap.watched = [{ pid: 4, name: 'Memory Compression', ramMb: 310 }];
  snap.topRam = [{ pid: 4, name: 'Memory Compression', ramMb: 420 }];

  currentStatePayload = {
    snapshotSource: 'live',
    snapshot: snap,
    hooks: { totalCalls: 10, p95Ms: 4.2, byDecision: { allow: 9, warn: 1 } },
    locks: { active: [], stale: [] },
    config: { configPath: '~/.gemini/antigravity/plugin_data/host-perf-guard/config.json', config: { criticalLowRamGb: 3.5 } },
    analysis: {
      status: 'critical',
      findings: [
        {
          id: 'runaway-background-cpu-burn',
          severity: 'warning',
          evidence: { processName: 'ChatGPT', pid: 5511, oneCorePct: 165, cpuSec: 640, ramMb: 920, offenderCount: 2 },
        },
        {
          id: 'antigravity-sidecar-io-storm',
          severity: 'critical',
          evidence: { pid: 4100, readMbPerSec: 32.5, readMb: 1200, oneCorePct: 45, ramMb: 620 },
        },
        {
          id: 'memory-compression-swap-thrash',
          severity: 'warning',
          evidence: { pagefileUsedMb: 4096, compressionRamMb: 1280, freeRamMb: 3072 },
        },
        {
          id: 'magpie-background-io-burn',
          severity: 'warning',
          evidence: {
            pid: 7788,
            oneCorePct: 68,
            readMb: 950,
            readMbPerSec: 1.2,
            usageJsonlMb: 3.4,
            preset: 'essentials',
            mode: 'gui-cpu',
            isGui: true,
          },
        },
      ],
    },
  };

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'host_perf', monitorVisible: true }, { sync: true });

  const { HostPerfView } = await import('../src/views/HostPerfView.js');
  const view = HostPerfView();
  t.after(() => {
    view.destroy();
    setI18nLanguage(prevLang);
    uiStore.setState(prevUiState, { sync: true });
  });
  document.body.appendChild(view.el);
  await flushMicrotasks();

  // 1. Card 2 Swap & MemComp chip visibility and calculation (pagefile 768M, max MemComp 420M)
  const memFooterChips = view.el.querySelectorAll('.host-perf-mem-footer .host-perf-foot-chip');
  assert.equal(memFooterChips.length, 5);
  const swapChip = memFooterChips[2];
  assert.equal(swapChip.hasAttribute('hidden'), false);
  assert.equal(memFooterChips[3].hasAttribute('hidden'), true);
  assert.equal(memFooterChips[4].hasAttribute('hidden'), true);
  assert.equal(swapChip.textContent, '分页 768M · 压缩内存 420M');

  setI18nLanguage('en-US');
  await flushMicrotasks();
  assert.equal(swapChip.textContent, 'Swap 768M · MemComp 420M');
  setI18nLanguage('zh-CN');
  await flushMicrotasks();

  // 2. Actionability sorting: Tier 0 (magpie) -> Tier 1 (sidecar, swap-thrash) -> Tier 2 (runaway-cpu)
  const cards = view.el.querySelectorAll('.host-perf-stack .host-perf-row-card');
  assert.equal(cards.length, 4);
  assert.match(cards[0].querySelector('.host-perf-finding-title').textContent, /Magpie GUI 窗口高 CPU 占用/);
  assert.match(cards[1].querySelector('.host-perf-finding-title').textContent, /Antigravity Sidecar 读盘风暴/);
  assert.match(cards[2].querySelector('.host-perf-finding-title').textContent, /Windows 内存压缩与页面文件换页升高/);
  assert.match(cards[3].querySelector('.host-perf-finding-title').textContent, /后台进程高 CPU 持续空转：ChatGPT/);

  // 3. Magpie gui-cpu mode with low usageJsonlMb & essentials preset shows ONLY Copy Inspect Command
  const magpieBtns = cards[0].querySelectorAll('button');
  assert.deepEqual(
    magpieBtns.map((b) => b.textContent),
    ['复制进程排查命令']
  );
  magpieBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
  await flushMicrotasks();
  assert.equal(
    copiedTexts.at(-1),
    'Get-Process -Id 7788 | Select-Object Id,Name,CPU,WorkingSet64'
  );

  // 4. antigravity-sidecar-io-storm: Handoff Session (primary) + Tune Guard (secondary)
  const sidecarBtns = cards[1].querySelectorAll('button');
  assert.deepEqual(
    sidecarBtns.map((b) => b.textContent),
    ['交接开新会话', '调优守卫']
  );
  assert.ok(sidecarBtns[0].classList.contains('btn-primary'));
  assert.ok(sidecarBtns[1].classList.contains('btn-secondary'));

  // 5. memory-compression-swap-thrash: Safe Release (primary) + Handoff Session (secondary)
  const swapBtns = cards[2].querySelectorAll('button');
  assert.deepEqual(
    swapBtns.map((b) => b.textContent),
    ['一键安全释放', '交接开新会话']
  );
  assert.ok(swapBtns[0].classList.contains('btn-primary'));
  assert.ok(swapBtns[1].classList.contains('btn-secondary'));

  // 6. runaway-background-cpu-burn: copy-only inspect command, never auto-kill
  const cpuBtns = cards[3].querySelectorAll('button');
  assert.deepEqual(
    cpuBtns.map((b) => b.textContent),
    ['复制进程排查命令']
  );
  cpuBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
  await flushMicrotasks();
  assert.equal(
    copiedTexts.at(-1),
    'Get-Process -Id 5511 | Select-Object Id,Name,CPU,WorkingSet64'
  );

  // 7. Clicking Tune Guard switches directly to Guard sub-tab
  sidecarBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  await flushMicrotasks();
  const subPanes = view.el.querySelectorAll('.host-perf-detail-panel .host-perf-subpane');
  assert.equal(subPanes[2].hasAttribute('hidden'), false, 'Guard sub-pane opens on Tune Guard click');

  // 8. Magpie gui-cpu with >=20 MB usageJsonlMb and non-essentials preset includes Archive + Switch essentials;
  //    low pagefile + low compression hides Swap/MemComp chip
  const lowSwapSnap = makeFakeSnapshot(10240);
  lowSwapSnap.capturedAt = new Date().toISOString();
  lowSwapSnap.pagefiles = [{ CurrentUsage: 200 }];
  lowSwapSnap.watched = [{ pid: 4, name: 'Memory Compression', ramMb: 128 }];
  currentStatePayload = {
    ...currentStatePayload,
    snapshot: lowSwapSnap,
    analysis: {
      status: 'warning',
      findings: [
        {
          id: 'magpie-background-io-burn',
          severity: 'warning',
          evidence: {
            pid: 9912,
            oneCorePct: 55,
            readMb: 100,
            readMbPerSec: 1.5,
            usageJsonlMb: 24,
            preset: 'custom',
            mode: 'gui-cpu',
            isGui: true,
          },
        },
      ],
    },
  };
  await view.refs.refreshStateOnly(false);
  assert.equal(swapChip.hasAttribute('hidden'), true);
  const updatedMagpieBtns = view.el.querySelectorAll('.host-perf-stack .host-perf-row-card button');
  assert.deepEqual(
    updatedMagpieBtns.map((b) => b.textContent),
    ['复制进程排查命令', '轮转压缩 Magpie 日志', '切换 essentials']
  );
});

test('HostPerfView idle auto-refresh backoff uses 45s after 180s idle, wakes on user interactions, yields to low RAM, and cleans up root listeners', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });

  let freeRamMb = 10240;
  let snapshotFetchCount = 0;
  const { document } = setupHostPerfDomEnv(t, {
    fetchImpl: async (url) => {
      const sUrl = String(url);
      if (sUrl.includes('/api/host-perf/snapshot')) {
        snapshotFetchCount += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ cached: false, analysis: { status: 'healthy', findings: [] } }),
        };
      }
      const snap = makeFakeSnapshot(freeRamMb);
      snap.capturedAt = new Date(Date.now()).toISOString();
      return {
        ok: true,
        status: 200,
        json: async () => ({
          snapshotSource: 'live',
          snapshot: snap,
          hooks: { totalCalls: 1, p95Ms: 1.0, byDecision: { allow: 1 } },
          locks: { active: [], stale: [] },
          config: { configPath: 'config.json', config: { criticalLowRamGb: 3.5 } },
          analysis: { status: freeRamMb < 3584 ? 'critical' : 'healthy', findings: [] },
        }),
      };
    },
  });

  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const prevLang = i18nStore.getState().language;
  const { uiStore } = await import('../src/store/uiStore.js');
  const prevUiState = { ...uiStore.getState() };

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'host_perf', monitorVisible: true }, { sync: true });

  const { HostPerfView } = await import('../src/views/HostPerfView.js');
  const view = HostPerfView();
  let destroyed = false;
  t.after(() => {
    if (!destroyed) view.destroy();
    setI18nLanguage(prevLang);
    uiStore.setState(prevUiState, { sync: true });
    t.mock.timers.reset();
  });
  document.body.appendChild(view.el);
  await flushMicrotasks();

  const { autoRefreshBtn, sampleBtn, subTabControl } = view.refs;

  // Initial mount stays 15s (autoRefreshOn)
  assert.equal(autoRefreshBtn.textContent, '自动 15s');
  assert.equal(autoRefreshBtn.classList.contains('is-active'), true);
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), false);
  assert.equal(autoRefreshBtn.classList.contains('is-low-ram'), false);

  // At 15s, first auto-sample runs
  t.mock.timers.tick(15_000);
  await flushMicrotasks();
  assert.equal(snapshotFetchCount, 1);
  assert.equal(autoRefreshBtn.textContent, '自动 15s');

  // Step through 11 more 15s cycles -> reaches 180_000ms idle threshold at t=1_180_000
  for (let i = 0; i < 11; i++) {
    t.mock.timers.tick(15_000);
    await flushMicrotasks();
  }
  assert.equal(snapshotFetchCount, 12);
  assert.equal(autoRefreshBtn.textContent, '自动 45s · 空闲降频');
  assert.equal(autoRefreshBtn.classList.contains('is-active'), true);
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), true);
  assert.equal(autoRefreshBtn.classList.contains('is-low-ram'), false);

  // Idle cadence is 45s: 15s tick must NOT fire, +30s (45s total) MUST fire
  const beforeIdleTick = snapshotFetchCount;
  t.mock.timers.tick(15_000);
  await flushMicrotasks();
  assert.equal(snapshotFetchCount, beforeIdleTick);
  t.mock.timers.tick(30_000);
  await flushMicrotasks();
  assert.equal(snapshotFetchCount, beforeIdleTick + 1);

  // Pointerdown on rootEl resets idle timer back to 15s immediately
  view.el.dispatchEvent({ type: 'pointerdown' });
  await flushMicrotasks();
  assert.equal(autoRefreshBtn.textContent, '自动 15s');
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), false);
  const afterPointerWake = snapshotFetchCount;
  t.mock.timers.tick(15_000);
  await flushMicrotasks();
  assert.equal(snapshotFetchCount, afterPointerWake + 1);

  // Reach idle again, verify keydown & click & tab switch & sampleBtn & unsubUi wakeups
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(15_000);
    await flushMicrotasks();
  }
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), true);
  view.el.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), false);

  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(15_000);
    await flushMicrotasks();
  }
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), true);
  subTabControl.el.querySelectorAll('button.seg-btn')[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), false);

  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(15_000);
    await flushMicrotasks();
  }
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), true);
  sampleBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await flushMicrotasks();
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), false);

  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(15_000);
    await flushMicrotasks();
  }
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), true);
  uiStore.setState({ activeView: 'overview' }, { sync: true });
  uiStore.setState({ activeView: 'host_perf' }, { sync: true });
  await flushMicrotasks();
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), false);

  // Low RAM takes priority over idle backoff (is-low-ram: true, is-idle: false)
  freeRamMb = 2048;
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(15_000);
    await flushMicrotasks();
  }
  assert.equal(autoRefreshBtn.textContent, '自动 45s · 省内存');
  assert.equal(autoRefreshBtn.classList.contains('is-low-ram'), true);
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), false);

  // Manual toggle via autoRefreshBtn clears idle/low-ram and restores on re-enable
  autoRefreshBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(autoRefreshBtn.textContent, '手动');
  assert.equal(autoRefreshBtn.classList.contains('is-active'), false);
  assert.equal(autoRefreshBtn.classList.contains('is-idle'), false);
  assert.equal(autoRefreshBtn.classList.contains('is-low-ram'), false);

  // onCleanup removes pointerdown, keydown, and click listeners from rootEl
  assert.equal(view.el._listeners.get('pointerdown')?.length || 0, 1);
  assert.equal(view.el._listeners.get('keydown')?.length || 0, 1);
  assert.equal(view.el._listeners.get('click')?.length || 0, 1);
  view.destroy();
  destroyed = true;
  assert.equal(view.el._listeners.get('pointerdown')?.length || 0, 0);
  assert.equal(view.el._listeners.get('keydown')?.length || 0, 0);
  assert.equal(view.el._listeners.get('click')?.length || 0, 0);
});

test('backend fast batched purge supports excludeIds and returns instant statePatch across actions without rescanning host', async () => {
  const req = createRequire(import.meta.url);
  const { DatabaseSync } = req('node:sqlite');
  const dir = makeTempDir();
  try {
    const fakeHome = path.join(dir, 'home-batch-patch');
    const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
    const brainDir = path.join(agyDir, 'brain');
    const dataDir = path.join(fakeHome, 'data');
    const lockDir = path.join(fakeHome, 'locks');
    const repoRoot = path.join(fakeHome, 'repo');
    const magpieDir = path.join(fakeHome, '.config', 'magpie');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, 'plugins.yml'), 'preset: all\n', 'utf8');
    fs.writeFileSync(path.join(magpieDir, 'usage.jsonl'), 'x'.repeat(25 * 1024 * 1024), 'utf8');

    const rootId = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const killedIds = [
      '22222221-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      '22222223-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      '22222224-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      '22222225-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ];

    const db = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        source INTEGER,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        step_count INTEGER,
        last_modified_time TEXT
      )
    `);
    const ins = db.prepare(
      'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    ins.run(rootId, 'Main', 'CASCADE_RUN_STATUS_IDLE', 1, '', 0, '', 0, 0, 10, '2026-12-08T10:00:00Z');
    for (let i = 0; i < killedIds.length; i += 1) {
      const id = killedIds[i];
      ins.run(id, `Killed-${i}`, 'CASCADE_RUN_STATUS_IDLE', 16, rootId, 1, 'self', 0, 1, 10 + i, `2026-12-0${i + 1}T10:00:00Z`);
      fs.mkdirSync(path.join(brainDir, id), { recursive: true });
      fs.writeFileSync(path.join(brainDir, id, 'blob.bin'), Buffer.alloc(128 * 1024, 1));
    }
    db.close();

    let collectorCalls = 0;
    const seededSnap = makeFakeSnapshot(10240);
    seededSnap.filesystem.workspaceWatchers.repo.configured = false;
    seededSnap.filesystem.magpie = { installed: true, usageJsonlMb: 25, preset: 'all' };
    seededSnap.filesystem.workers = {
      antigravity: {
        installed: true,
        sqliteAvailable: true,
        totalConversations: 6,
        totalSubagents: 5,
        activeSubagents: 0,
        killedCount: 5,
        killedDiskMb: 0.6,
        staleIdleCount: 0,
        staleIdleDiskMb: 0,
        orphanParentCount: 0,
        swarmEventFiles: 0,
        swarmEventMb: 0,
        killedIds: [...killedIds],
        staleIdleIds: [],
        samples: killedIds.map((id) => ({ id, shortId: id.slice(0, 8), kind: 'killed', agentName: 'self', steps: 10, ageHours: 24, diskMb: 0.1 })),
      },
      orca: { available: false, total: 0, liveCount: 0, unreleasedCount: 0, releasedCount: 0, unreleasedDispatches: [], samples: [] },
    };

    const deletedInCalls = [];
    const controller = createHostPerfController({
      homeDir: fakeHome,
      dataDir,
      lockDir,
      repoRoot,
      collectHostSnapshot: () => {
        collectorCalls += 1;
        return structuredClone(seededSnap);
      },
      execFileSync: () => '[]',
      callConversationService: async (method, payload) => {
        // Deliberately leave SQLite rows intact to simulate WAL flush lag across consecutive batches.
        if (method === 'DeleteConversation') {
          deletedInCalls.push(payload.conversationId);
        }
        return { ok: true };
      },
    });
    const opts = { hostPerfController: controller };

    // Seed initial cached snapshot once
    const snapRes = await dispatchBridgeApiRequest('/api/host-perf/snapshot', 'GET', { record: '0' }, opts);
    assert.equal(snapRes.status, 200);
    assert.equal(collectorCalls, 1);

    // Batch 1: deletes 2 killed orphans, returns deletedIds & patched statePatch
    const b1Res = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'purge_killed_subagents', confirm: true, limit: 2, fastMode: true },
      opts
    );
    assert.equal(b1Res.status, 200);
    const b1 = JSON.parse(b1Res.body);
    assert.equal(b1.deletedCount, 2);
    assert.equal(b1.deletedIds.length, 2);
    assert.equal(b1.totalBeforeBatch, 5);
    assert.equal(b1.remainingEligibleCount, 3);
    assert.equal(b1.remainingKilledCount, 3);
    assert.equal(b1.statePatch.workers.antigravity.killedCount, 3);
    assert.equal(b1.statePatch.workers.antigravity.killedIds.length, 3);

    // Batch 2 with excludeIds deletes 2 MORE distinct IDs even with unchanged SQLite rows
    const b2Res = await dispatchBridgeApiRequest(
      '/api/host-perf/action',
      'POST',
      { kind: 'purge_killed_subagents', confirm: true, limit: 2, fastMode: true, excludeIds: b1.deletedIds },
      opts
    );
    assert.equal(b2Res.status, 200);
    const b2 = JSON.parse(b2Res.body);
    assert.equal(b2.deletedCount, 2);
    assert.equal(b2.remainingEligibleCount, 1);
    assert.equal(b2.remainingKilledCount, 1);
    assert.equal(b2.statePatch.workers.antigravity.killedCount, 1);
    assert.equal(new Set(deletedInCalls).size, 4, 'excludeIds must guarantee zero duplicate deletes');

    // quick_release returns statePatch clearing missing-workspace-watcher-excludes and magpie bloat without rescanning
    const qrRes = await dispatchBridgeApiRequest('/api/host-perf/action', 'POST', { kind: 'quick_release' }, opts);
    assert.equal(qrRes.status, 200);
    const qr = JSON.parse(qrRes.body);
    assert.equal(qr.statePatch.snapshot.filesystem.workspaceWatchers.repo.configured, true);
    assert.equal(qr.statePatch.snapshot.filesystem.magpie.usageJsonlMb, 0);
    assert.equal(
      qr.statePatch.analysis.findings.some((f) => f.id === 'missing-workspace-watcher-excludes'),
      false
    );

    // set_magpie_essentials clears magpie-background-io-burn finding immediately in statePatch
    const presetRes = await dispatchBridgeApiRequest('/api/host-perf/action', 'POST', { kind: 'set_magpie_essentials' }, opts);
    assert.equal(presetRes.status, 200);
    const preset = JSON.parse(presetRes.body);
    assert.equal(preset.statePatch.snapshot.filesystem.magpie.preset, 'essentials');
    assert.equal(
      preset.statePatch.analysis.findings.some((f) => f.id === 'magpie-background-io-burn'),
      false
    );

    // GET /api/host-perf/state immediately reflects all patched mutations with ZERO extra collector calls
    const stateRes = await dispatchBridgeApiRequest('/api/host-perf/state', 'GET', {}, opts);
    const state = JSON.parse(stateRes.body);
    assert.equal(state.workers.antigravity.killedCount, 1);
    assert.equal(state.snapshot.filesystem.magpie.preset, 'essentials');
    assert.equal(collectorCalls, 1, 'actions must update state in-memory without extra collectHostSnapshot spawns');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HostPerfView drains all killed orphans continuously with 0ms progress card, live counts, and stop button', async (t) => {
  const pendingActions = [];
  let snapshotFetches = 0;

  function makeKilledState(killedCount, staleIdleCount = 2) {
    const snap = makeFakeSnapshot(10240);
    snap.capturedAt = new Date().toISOString();
    const workers = {
      antigravity: {
        installed: true,
        sqliteAvailable: true,
        totalConversations: killedCount + staleIdleCount + 1,
        totalSubagents: killedCount + staleIdleCount,
        activeSubagents: 0,
        killedCount,
        killedDiskMb: Number((killedCount * 4.0).toFixed(1)),
        staleIdleCount,
        staleIdleDiskMb: 2.0,
        orphanParentCount: 0,
        swarmEventFiles: 0,
        swarmEventMb: 0,
        killedIds: [],
        staleIdleIds: [],
        samples: [],
      },
      orca: { available: false, total: 0, liveCount: 0, unreleasedCount: 0, releasedCount: 0, unreleasedDispatches: [], samples: [] },
    };
    snap.filesystem.workers = workers;
    const analysis = analyzeSnapshot(snap);
    return {
      snapshotSource: 'live',
      snapshot: snap,
      analysis,
      workers,
      locks: { active: [], stale: [] },
      hooks: { totalCalls: 5, p95Ms: 2.1, byDecision: { allow: 5 } },
      config: { configPath: 'config.json', config: { criticalLowRamGb: 3.5 } },
      alertSummary: { tone: analysis.status === 'critical' ? 'critical' : 'warning', count: analysis.findings.length },
    };
  }

  let serverState = makeKilledState(40, 2);

  setupHostPerfDomEnv(t, {
    fetchImpl: async (url, init = {}) => {
      const sUrl = String(url);
      if (sUrl.includes('/api/host-perf/snapshot')) {
        snapshotFetches += 1;
        return { ok: true, status: 200, json: async () => ({ cached: false, analysis: serverState.analysis }) };
      }
      if (sUrl.includes('/api/host-perf/state')) {
        return { ok: true, status: 200, json: async () => serverState };
      }
      if (sUrl.includes('/api/host-perf/action')) {
        const body = init?.body ? JSON.parse(init.body) : {};
        return new Promise((resolve) => {
          pendingActions.push({ body, resolve });
        });
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const prevLang = i18nStore.getState().language;
  const { uiStore } = await import('../src/store/uiStore.js');
  const prevUiState = { ...uiStore.getState() };

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'host_perf', monitorVisible: true }, { sync: true });

  const { HostPerfView } = await import('../src/views/HostPerfView.js');
  const view = HostPerfView();
  t.after(() => {
    view.destroy();
    setI18nLanguage(prevLang);
    uiStore.setState(prevUiState, { sync: true });
  });
  await flushMicrotasks();

  const { purgeProgressCardEl, purgeStopBtn } = view.refs;
  assert.equal(purgeProgressCardEl.hasAttribute('hidden'), true);

  // Two-click confirmation on finding card purge button starts batch 1 synchronously at 0 ms
  const purgeBtn = view.el
    .querySelectorAll('.host-perf-stack .host-perf-row-card button')
    .find((b) => b.textContent.includes('清理全部已终止孤儿 (40)'));
  assert.ok(purgeBtn, 'Expected Purge All Killed (40) button');
  purgeBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(purgeBtn.textContent, '再次点击确认清理全部 (40 个)');
  assert.equal(pendingActions.length, 0);

  purgeBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  // Synchronously BEFORE chunk 1 resolves: progress card visible, indeterminate, stop enabled, quickRelease disabled
  assert.equal(pendingActions.length, 1);
  assert.equal(pendingActions[0].body.kind, 'purge_killed_subagents');
  assert.equal(pendingActions[0].body.limit, 15);
  assert.equal(pendingActions[0].body.fastMode, true);
  assert.equal(purgeProgressCardEl.hasAttribute('hidden'), false);
  const fillEl = purgeProgressCardEl.querySelector('.host-perf-progress-fill');
  assert.equal(fillEl.classList.contains('is-indeterminate'), true);
  assert.equal(purgeStopBtn.hasAttribute('disabled'), false);
  const quickReleaseBtn = view.el
    .querySelectorAll('.host-perf-quick-bar button')
    .find((b) => b.textContent === '一键安全释放');
  assert.equal(quickReleaseBtn.hasAttribute('disabled'), true);

  // Resolve chunk 1: 15 deleted, 25 remaining
  serverState = makeKilledState(25, 2);
  pendingActions.shift().resolve({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      deletedCount: 15,
      failedCount: 0,
      deletedIds: Array.from({ length: 15 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`),
      failedIds: [],
      totalBeforeBatch: 40,
      remainingKilledCount: 25,
      remainingEligibleCount: 25,
      freedMb: 60.0,
      statePatch: serverState,
    }),
  });
  await flushMicrotasks();

  // Live progress bar updates and chunk 2 auto-dispatches immediately without hitting /snapshot
  assert.equal(fillEl.classList.contains('is-indeterminate'), false);
  assert.equal(fillEl.style.getPropertyValue('--hp-progress-pct'), '38%');
  assert.match(purgeProgressCardEl.textContent, /15 \/ 40 \(38%\)/);
  assert.match(view.el.querySelector('.host-perf-stack').textContent, /25 个已终止子代理残留/);
  assert.equal(pendingActions.length, 1);
  assert.equal(pendingActions[0].body.excludeIds.length, 15);
  assert.equal(snapshotFetches, 0);

  // Resolve chunk 2: 15 deleted, 10 remaining (finding clears as count drops below warning thresholds)
  serverState = makeKilledState(10, 2);
  pendingActions.shift().resolve({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      deletedCount: 15,
      failedCount: 0,
      deletedIds: Array.from({ length: 15 }, (_, i) => `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`),
      failedIds: [],
      totalBeforeBatch: 25,
      remainingKilledCount: 10,
      remainingEligibleCount: 10,
      freedMb: 60.0,
      statePatch: serverState,
    }),
  });
  await flushMicrotasks();

  assert.equal(fillEl.style.getPropertyValue('--hp-progress-pct'), '75%');
  assert.equal(pendingActions.length, 1);
  assert.equal(pendingActions[0].body.excludeIds.length, 30);

  // Resolve chunk 3: final 10 deleted, 0 remaining
  serverState = makeKilledState(0, 2);
  pendingActions.shift().resolve({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      deletedCount: 10,
      failedCount: 0,
      deletedIds: Array.from({ length: 10 }, (_, i) => `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`),
      failedIds: [],
      totalBeforeBatch: 10,
      remainingKilledCount: 0,
      remainingEligibleCount: 0,
      freedMb: 40.0,
      statePatch: serverState,
    }),
  });
  await flushMicrotasks();

  assert.equal(pendingActions.length, 0);
  assert.equal(purgeProgressCardEl.hasAttribute('hidden'), true);
  assert.equal(quickReleaseBtn.hasAttribute('disabled'), false);
  assert.equal(snapshotFetches, 0, 'continuous drain must rely on statePatch instead of blocking snapshot');
  assert.equal(uiStore.getState().toast?.message, '已全部清理 40 个已终止孤儿，共释放约 160 MB');

  // Test mid-run cancellation via Stop Purge button
  serverState = makeKilledState(40, 0);
  await view.refs.refreshStateOnly(false);
  const purgeBtn2 = view.el
    .querySelectorAll('.host-perf-stack .host-perf-row-card button')
    .find((b) => b.textContent.includes('清理全部已终止孤儿 (40)'));
  purgeBtn2.dispatchEvent({ type: 'click', stopPropagation() {} });
  purgeBtn2.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(pendingActions.length, 1);
  assert.equal(purgeProgressCardEl.hasAttribute('hidden'), false);

  purgeStopBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(purgeStopBtn.textContent, '正在停止...');
  assert.equal(purgeStopBtn.hasAttribute('disabled'), true);
  assert.match(purgeProgressCardEl.textContent, /正在完成当前批次后停止/);

  serverState = makeKilledState(25, 0);
  pendingActions.shift().resolve({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      deletedCount: 15,
      failedCount: 0,
      deletedIds: [],
      failedIds: [],
      remainingKilledCount: 25,
      remainingEligibleCount: 25,
      freedMb: 12.0,
      statePatch: serverState,
    }),
  });
  await flushMicrotasks();

  assert.equal(pendingActions.length, 0, 'Stop button must halt loop cleanly after in-flight chunk');
  assert.equal(purgeProgressCardEl.hasAttribute('hidden'), true);
  assert.equal(uiStore.getState().toast?.message, '已停止清理：本次清理 15 个，释放约 12 MB（剩余 25 个）');
});

test('HostPerfView shows 0ms busy banner, keeps archive out of safe release, and requires confirmation for all archives', async (t) => {
  const sentActions = [];
  const pendingFetches = [];

  const snap = makeFakeSnapshot(10240);
  snap.capturedAt = new Date().toISOString();
  snap.filesystem.workers = {
    antigravity: {
      installed: true,
      sqliteAvailable: true,
      totalConversations: 12,
      totalSubagents: 10,
      activeSubagents: 0,
      killedCount: 30,
      killedDiskMb: 120,
      staleIdleCount: 22,
      staleIdleDiskMb: 45,
      orphanParentCount: 0,
      swarmEventFiles: 0,
      swarmEventMb: 0,
      killedIds: [],
      staleIdleIds: [],
      samples: [],
    },
    orca: { available: false, total: 0, liveCount: 0, unreleasedCount: 0, releasedCount: 0, unreleasedDispatches: [], samples: [] },
  };
  let statePayload = {
    snapshotSource: 'live',
    snapshot: snap,
    hooks: { totalCalls: 4, p95Ms: 1.5, byDecision: { allow: 4 } },
    locks: { active: [], stale: [] },
    config: { configPath: 'config.json', config: { criticalLowRamGb: 3.5 } },
    workers: snap.filesystem.workers,
    analysis: {
      status: 'warning',
      findings: [
        {
          id: 'antigravity-brain-conversation-bloat',
          severity: 'warning',
          evidence: {
            conversationId: 'c029144b-ef81-4901-b6dd-6cde055b3ca0',
            sizeMb: 180,
            files: 350,
            conversationCount: 12,
          },
        },
        {
          id: 'killed-orphan-subagents-bloat',
          severity: 'warning',
          evidence: { killedCount: 30, killedDiskMb: 120, staleIdleCount: 22, staleIdleDiskMb: 45 },
        },
      ],
    },
  };

  setupHostPerfDomEnv(t, {
    fetchImpl: async (url, init = {}) => {
      const sUrl = String(url);
      if (sUrl.includes('/api/host-perf/state')) {
        return { ok: true, status: 200, json: async () => statePayload };
      }
      if (sUrl.includes('/api/host-perf/action')) {
        const body = init?.body ? JSON.parse(init.body) : {};
        sentActions.push(body);
        return new Promise((resolve) => pendingFetches.push({ body, resolve }));
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const prevLang = i18nStore.getState().language;
  const { uiStore } = await import('../src/store/uiStore.js');
  const prevUiState = { ...uiStore.getState() };

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'host_perf', monitorVisible: true }, { sync: true });

  const { HostPerfView } = await import('../src/views/HostPerfView.js');
  const view = HostPerfView();
  t.after(() => {
    view.destroy();
    setI18nLanguage(prevLang);
    uiStore.setState(prevUiState, { sync: true });
  });
  await flushMicrotasks();

  const { busyBannerEl, maintControl } = view.refs;
  assert.equal(busyBannerEl.hasAttribute('hidden'), true);

  // 1. Safe release copy explicitly guarantees it never archives chats/subagents
  assert.match(I18N_MESSAGES_ZH_CN['hostPerf.info.quickActions.safety'], /绝不归档/);
  assert.match(I18N_MESSAGES_EN_US['hostPerf.info.quickActions.safety'], /NEVER archives/i);
  for (const val of Object.values(I18N_MESSAGES_ZH_CN)) {
    assert.equal(/\p{Extended_Pictographic}/u.test(val), false);
  }
  for (const val of Object.values(I18N_MESSAGES_EN_US)) {
    assert.equal(/\p{Extended_Pictographic}/u.test(val), false);
  }

  // 2. Sorting: Tier 0 killed-orphan-subagents-bloat appears BEFORE Tier 1 antigravity-brain-conversation-bloat
  const cards = view.el.querySelectorAll('.host-perf-stack .host-perf-row-card');
  assert.equal(cards.length, 2);
  assert.match(cards[0].textContent, /30 个已终止子代理残留/);
  assert.match(cards[1].textContent, /超大 Antigravity 会话目录/);

  // 3. Conversation bloat card puts Handoff Session as primary, Archive Old Session as secondary with 2-click confirm
  const convBtns = cards[1].querySelectorAll('button');
  assert.deepEqual(
    convBtns.map((b) => b.textContent),
    ['交接开新会话', '归档该旧会话']
  );
  assert.ok(convBtns[0].classList.contains('btn-primary'));
  assert.ok(convBtns[1].classList.contains('btn-secondary'));

  convBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(convBtns[1].textContent, '再次点击确认归档（仅隐藏，不删数据）');
  assert.equal(convBtns[1].classList.contains('is-armed'), true);
  assert.equal(sentActions.length, 0, '1st click on Archive Old Session must not mutate');

  convBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(sentActions.length, 1);
  assert.equal(sentActions[0].kind, 'archive_conversation');
  assert.equal(busyBannerEl.hasAttribute('hidden'), false);
  assert.match(busyBannerEl.textContent, /正在执行：归档旧会话/);
  pendingFetches.shift().resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, kind: 'archive_conversation', statePatch: statePayload }),
  });
  await flushMicrotasks();
  assert.equal(busyBannerEl.hasAttribute('hidden'), true);

  // 4. Stale idle subagent archive button in Finding card requires 2-click confirm
  const freshCard0Btns = view.el.querySelectorAll('.host-perf-stack .host-perf-row-card')[0].querySelectorAll('button');
  assert.equal(freshCard0Btns[1].textContent, '归档闲置旧子代理 (22)');
  freshCard0Btns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(freshCard0Btns[1].textContent, '再次点击确认归档（仅隐藏，需回看请取消）');
  assert.equal(freshCard0Btns[1].classList.contains('is-armed'), true);
  assert.equal(sentActions.length, 1, '1st click on Archive Stale Subagents must not mutate');

  freshCard0Btns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(sentActions.length, 2);
  assert.equal(sentActions[1].kind, 'archive_stale_subagents');
  assert.equal(busyBannerEl.hasAttribute('hidden'), false);
  assert.match(busyBannerEl.textContent, /正在执行：归档闲置旧子代理/);
  pendingFetches.shift().resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, kind: 'archive_stale_subagents', archivedCount: 22, statePatch: statePayload }),
  });
  await flushMicrotasks();
  assert.equal(busyBannerEl.hasAttribute('hidden'), true);

  // 5. Maintenance Orphan Agents pane also requires 2-click confirm on Archive Stale Subagents & shows busy banner on quick_release
  maintControl.el.querySelectorAll('button.seg-btn')[0].dispatchEvent({ type: 'click', stopPropagation() {} });
  const maintArchiveBtn = view.el
    .querySelectorAll('.host-perf-maint-pane button')
    .find((b) => b.textContent.includes('归档闲置旧子代理 (22)'));
  assert.ok(maintArchiveBtn);
  maintArchiveBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(maintArchiveBtn.textContent, '再次点击确认归档（仅隐藏，需回看请取消）');
  assert.equal(sentActions.length, 2);

  // Trigger quick_release and verify immediate 0ms busy banner
  const quickReleaseBtn = view.el
    .querySelectorAll('.host-perf-quick-bar button')
    .find((b) => b.textContent === '一键安全释放');
  quickReleaseBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(sentActions.length, 3);
  assert.equal(sentActions[2].kind, 'quick_release');
  assert.equal(busyBannerEl.hasAttribute('hidden'), false);
  assert.match(busyBannerEl.textContent, /正在执行：一键安全释放/);
  pendingFetches.shift().resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, kind: 'quick_release', statePatch: statePayload }),
  });
  await flushMicrotasks();
  assert.equal(busyBannerEl.hasAttribute('hidden'), true);
});

test('persistent host perf worker pool multiplexes requests, terminates on idle, respawns on crash/timeout, and disposes cleanly', async (t) => {
  const pool = createHostPerfWorkerPool({ idleTimeoutMs: 90 });
  t.after(async () => {
    await pool.dispose();
    await disposeHostPerfWorkerPool();
  });

  // 1. Multiple sequential + concurrent tasks reuse a single persistent worker
  const first = await pool.runTask({ task: 'ping' });
  assert.deepEqual(first, { pong: true });
  const batch = await Promise.all([
    pool.runTask({ task: 'ping' }),
    pool.runTask({ task: 'ping' }),
    pool.runTask({ task: 'unknown-task-xyz' }).catch((err) => ({ errMsg: err.message })),
  ]);
  assert.deepEqual(batch[0], { pong: true });
  assert.deepEqual(batch[1], { pong: true });
  assert.match(batch[2].errMsg, /Unsupported host perf worker task/);
  assert.equal(pool.getStats().spawnCount, 1);
  assert.equal(pool.getStats().taskCount, 4);
  assert.equal(pool.getStats().hasWorker, true);

  // 2. Idle termination clears worker and next call transparently respawns
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(pool.getStats().hasWorker, false);
  const afterIdle = await pool.runTask({ task: 'ping' });
  assert.deepEqual(afterIdle, { pong: true });
  assert.equal(pool.getStats().spawnCount, 2);

  // 3. Default singleton pool ping + dispose
  const singletonRes = await runHostPerfWorkerTask({ task: 'ping' });
  assert.deepEqual(singletonRes, { pong: true });
  await disposeHostPerfWorkerPool();

  // 4. Timeout & unexpected crash automatically tear down and respawn on next call
  let fakeWorkerCount = 0;
  let unrefCount = 0;
  let refCount = 0;
  class FakeWorker extends EventEmitter {
    constructor() {
      super();
      fakeWorkerCount += 1;
      this.id = fakeWorkerCount;
      this.terminated = false;
    }
    unref() {
      unrefCount += 1;
    }
    ref() {
      refCount += 1;
    }
    postMessage(msg) {
      if (this.id === 1) {
        // Never respond on worker #1 to trigger timeout
        return;
      }
      if (this.id === 2 && msg.payload?.task === 'crash') {
        queueMicrotask(() => this.emit('exit', 1));
        return;
      }
      queueMicrotask(() => this.emit('message', { id: msg.id, ok: true, result: { workerId: this.id } }));
    }
    async terminate() {
      this.terminated = true;
    }
  }

  const resiliencePool = createHostPerfWorkerPool({
    WorkerClass: FakeWorker,
    idleTimeoutMs: 5000,
  });
  t.after(async () => {
    await resiliencePool.dispose();
  });

  await assert.rejects(
    resiliencePool.runTask({ task: 'hang' }, 30),
    /timed out/
  );
  assert.equal(resiliencePool.getStats().hasWorker, false);

  await assert.rejects(
    resiliencePool.runTask({ task: 'crash' }, 200),
    /exited with code 1/
  );
  assert.equal(resiliencePool.getStats().hasWorker, false);

  const recovered = await resiliencePool.runTask({ task: 'ping' }, 200);
  assert.deepEqual(recovered, { workerId: 3 });
  assert.equal(resiliencePool.getStats().spawnCount, 3);
  assert.ok(refCount >= 3);
  assert.ok(unrefCount >= 3);

  await resiliencePool.dispose();
  assert.equal(resiliencePool.getStats().hasWorker, false);
});

test('getStatePayload caches report aggregation by ledger mtime+size and invalidates on append', () => {
  const dir = makeTempDir();
  try {
    const fakeHome = path.join(dir, 'home-cache');
    const dataDir = path.join(fakeHome, 'data');
    const lockDir = path.join(fakeHome, 'locks');
    const repoRoot = path.join(fakeHome, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });
    fs.mkdirSync(repoRoot, { recursive: true });

    const snap = makeFakeSnapshot(9000);
    fs.writeFileSync(
      path.join(dataDir, 'host-snapshots.jsonl'),
      `${JSON.stringify({ recordedAt: snap.capturedAt, snapshot: snap, analysis: { status: 'healthy' } })}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dataDir, 'hook-overhead.jsonl'),
      `${JSON.stringify({ ts: snap.capturedAt, event: 'PreToolUse', tool: 'read_file', decision: 'allow', outcome: 'allow', durationMs: 1.5 })}\n`,
      'utf8'
    );

    const controller = createHostPerfController({
      homeDir: fakeHome,
      dataDir,
      lockDir,
      repoRoot,
      collectHostSnapshot: () => makeFakeSnapshot(),
      execFileSync: () => '[]',
    });

    const s1 = controller.getStatePayload({ window: 20 });
    const s2 = controller.getStatePayload({ window: 20 });
    assert.equal(s1.hooks.totalCalls, 1);
    assert.equal(s2.report, s1.report, 'Unchanged ledger files must reuse cached report object');
    assert.equal(s2.hooks, s1.hooks, 'Unchanged ledger files must reuse cached hook summary');
    assert.equal(s2.analysis, s1.analysis, 'Unchanged ledger snapshot must reuse cached analysis');

    fs.appendFileSync(
      path.join(dataDir, 'hook-overhead.jsonl'),
      `${JSON.stringify({ ts: new Date().toISOString(), event: 'PreToolUse', tool: 'run_command', decision: 'warn', outcome: 'allow', durationMs: 3.0 })}\n`,
      'utf8'
    );

    const s3 = controller.getStatePayload({ window: 20 });
    assert.notEqual(s3.report, s1.report, 'Appending hook ledger must invalidate cached report');
    assert.equal(s3.hooks.totalCalls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HostPerfView structural memoization skips unchanged DOM rebuilds while preserving locale and busy/purge transitions', async (t) => {
  const pendingActions = [];
  let statePayload = {
    snapshotSource: 'live',
    snapshot: {
      ...makeFakeSnapshot(8192),
      capturedAt: new Date().toISOString(),
    },
    hooks: { totalCalls: 12, p50Ms: 1.1, p95Ms: 2.8, p99Ms: 3.4, byDecision: { allow: 11, warn: 1 } },
    locks: {
      active: [{ class: 'build', pid: 1234, host: 'antigravity', file: 'build.lock' }],
      stale: [{ class: 'test', pid: 999999, host: 'manual', reason: 'dead-pid', file: 'test.lock' }],
    },
    report: {
      window: { spanSec: 120 },
      hookOverhead: {
        sessionCurves: {
          conversations: [
            { conversationId: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa', latestTranscriptBytes: 2 * 1024 * 1024, transcriptKbPerTurn: 18.4, maxSubagentCount: 2 },
          ],
        },
      },
      topSpenders: {
        byCpuDelta: [{ name: 'Antigravity', pid: 4444, deltaCpuSec: 12.5, deltaRamMb: 40, deltaIoMb: 8.2 }],
      },
    },
    workers: {
      antigravity: {
        installed: true,
        sqliteAvailable: true,
        killedCount: 5,
        killedDiskMb: 20,
        staleIdleCount: 2,
        staleIdleDiskMb: 4,
        activeSubagents: 1,
        swarmEventFiles: 0,
        samples: [
          { shortId: 'bbbbbbbb', kind: 'killed', agentName: 'research', diskMb: 4, steps: 12, ageHours: 8 },
        ],
      },
      orca: { available: true, liveCount: 1, unreleasedCount: 1, releasedCount: 0 },
    },
    config: {
      configPath: 'config.json',
      config: { testConcurrency: 4, playwrightWorkers: 2, criticalLowRamGb: 3.5, checkCrossHostLocks: true },
    },
    analysis: {
      status: 'warning',
      findings: [
        {
          id: 'killed-orphan-subagents-bloat',
          severity: 'warning',
          evidence: { killedCount: 5, killedDiskMb: 20, staleIdleCount: 2, staleIdleDiskMb: 4 },
        },
      ],
    },
  };

  const { document } = setupHostPerfDomEnv(t, {
    fetchImpl: async (url, init = {}) => {
      const sUrl = String(url);
      if (sUrl.includes('/api/host-perf/snapshot')) {
        return { ok: true, status: 200, json: async () => ({ cached: false, analysis: statePayload.analysis }) };
      }
      if (sUrl.includes('/api/host-perf/action')) {
        const body = init?.body ? JSON.parse(init.body) : {};
        return new Promise((resolve) => pendingActions.push({ body, resolve }));
      }
      return { ok: true, status: 200, json: async () => statePayload };
    },
  });

  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const prevLang = i18nStore.getState().language;
  const { uiStore } = await import('../src/store/uiStore.js');
  const prevUiState = { ...uiStore.getState() };

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'host_perf', monitorVisible: true }, { sync: true });

  const { HostPerfView } = await import('../src/views/HostPerfView.js');
  const view = HostPerfView();
  t.after(() => {
    view.destroy();
    setI18nLanguage(prevLang);
    uiStore.setState(prevUiState, { sync: true });
  });
  document.body.appendChild(view.el);
  await flushMicrotasks();

  const findingsStack = view.el.querySelector('.host-perf-detail-panel .host-perf-stack');
  const maintBodies = view.el.querySelectorAll('.host-perf-maint-body');
  const workersBody = maintBodies[0];
  const locksBody = maintBodies[3];
  const spendTbody = view.el.querySelector('.host-perf-table tbody');
  const defenseGrid = view.el.querySelector('.host-perf-defense-grid');

  const prevFindingCard = findingsStack.firstChild;
  const prevWorkersChild = workersBody.firstChild;
  const prevLocksChild = locksBody.firstChild;
  const prevSpendRow = spendTbody.firstChild;
  const prevDefenseItem = defenseGrid.firstChild;

  // Instrument createElement after initial mount
  let createdNodes = 0;
  const origCreate = document.createElement.bind(document);
  document.createElement = (tag) => {
    createdNodes += 1;
    return origCreate(tag);
  };

  // Unchanged refresh ticks must perform ZERO DOM rebuilds across all memoized sections
  await view.refs.refreshStateOnly(false);
  await view.refs.refreshStateOnly(false);
  assert.equal(createdNodes, 0);
  assert.equal(findingsStack.firstChild, prevFindingCard);
  assert.equal(workersBody.firstChild, prevWorkersChild);
  assert.equal(locksBody.firstChild, prevLocksChild);
  assert.equal(spendTbody.firstChild, prevSpendRow);
  assert.equal(defenseGrid.firstChild, prevDefenseItem);

  // Locale switch must immediately re-render all memoized sections
  setI18nLanguage('en-US');
  await flushMicrotasks();
  assert.ok(createdNodes > 0);
  assert.notEqual(findingsStack.firstChild, prevFindingCard);
  assert.notEqual(workersBody.firstChild, prevWorkersChild);
  assert.notEqual(locksBody.firstChild, prevLocksChild);
  assert.notEqual(spendTbody.firstChild, prevSpendRow);
  assert.notEqual(defenseGrid.firstChild, prevDefenseItem);
  assert.match(findingsStack.textContent, /killed subagent/);

  setI18nLanguage('zh-CN');
  await flushMicrotasks();
  assert.match(findingsStack.textContent, /已终止子代理/);

  // Busy transition must immediately re-render findings & worker action buttons as disabled
  const quickBtn = view.el
    .querySelectorAll('.host-perf-quick-bar button')
    .find((b) => b.textContent === '一键安全释放');
  quickBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(pendingActions.length, 1);
  const inlineBtnsDuringBusy = findingsStack.querySelectorAll('button');
  assert.ok(inlineBtnsDuringBusy.length > 0);
  assert.equal(inlineBtnsDuringBusy.every((b) => b.hasAttribute('disabled')), true);

  pendingActions.shift().resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, kind: 'quick_release', statePatch: statePayload }),
  });
  await flushMicrotasks();
  const inlineBtnsAfterBusy = findingsStack.querySelectorAll('button');
  assert.equal(inlineBtnsAfterBusy.every((b) => !b.hasAttribute('disabled')), true);
});

test('POST /api/host-perf/action audit_task_logs and clean_stale_task_logs enforce confirm gate, active exclusion, and statePatch sync', async () => {
  const dir = makeTempDir();
  try {
    const fakeHome = path.join(dir, 'home-task-logs');
    const dataDir = path.join(fakeHome, 'data');
    const lockDir = path.join(fakeHome, 'locks');
    const repoRoot = path.join(fakeHome, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(lockDir, { recursive: true });
    fs.mkdirSync(repoRoot, { recursive: true });

    const staleCid = '11111111-1111-4111-8111-111111111111';
    const activeCid = '22222222-2222-4222-8222-222222222222';
    const staleTasksDir = path.join(
      fakeHome,
      '.gemini',
      'antigravity',
      'brain',
      staleCid,
      '.system_generated',
      'tasks'
    );
    const activeTasksDir = path.join(
      fakeHome,
      '.gemini',
      'antigravity',
      'brain',
      activeCid,
      '.system_generated',
      'tasks'
    );
    const staleLogsDir = path.join(
      fakeHome,
      '.gemini',
      'antigravity',
      'brain',
      staleCid,
      '.system_generated',
      'logs'
    );
    const convDir = path.join(fakeHome, '.gemini', 'antigravity', 'conversations');
    fs.mkdirSync(staleTasksDir, { recursive: true });
    fs.mkdirSync(activeTasksDir, { recursive: true });
    fs.mkdirSync(staleLogsDir, { recursive: true });
    fs.mkdirSync(convDir, { recursive: true });

    const staleLogPath = path.join(staleTasksDir, 'task-99.log');
    const activeLogPath = path.join(activeTasksDir, 'task-100.log');
    const transcriptPath = path.join(staleLogsDir, 'transcript.jsonl');
    const convDbPath = path.join(convDir, `${staleCid}.db`);

    fs.writeFileSync(staleLogPath, Buffer.alloc(3 * 1024 * 1024, 0x61));
    fs.writeFileSync(activeLogPath, Buffer.alloc(3 * 1024 * 1024, 0x62));
    fs.writeFileSync(transcriptPath, '{"step":1}\n', 'utf8');
    fs.writeFileSync(convDbPath, 'SQLite format 3\0dummy', 'utf8');

    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(staleLogPath, oldDate, oldDate);
    fs.utimesSync(activeLogPath, oldDate, oldDate);

    const ctrl = createHostPerfController({
      homeDir: fakeHome,
      dataDir,
      lockDir,
      defaultRepoRoot: repoRoot,
      useWorkerThread: false,
      collectHostSnapshot: () => ({
        schemaVersion: 1,
        capturedAt: new Date().toISOString(),
        platform: 'win32',
        sampleSec: 1,
        logicalCores: 16,
        memory: { freeRamMb: 12000, totalRamMb: 32768, usedPct: 63.4 },
        disk: { physicalWriteMbPerSec: 1.5, physicalWriteIops: 40, physicalReadMbPerSec: 1, physicalReadIops: 20 },
        watched: [
          { pid: 7001, name: 'language_server_windows_x64', oneCorePct: 2, ramMb: 300, writeMb: 2048, writeMbPerSec: 0.4, writeOpsPerSec: 5 },
        ],
        topCpu: [],
        topRam: [],
        topWrite: [
          { pid: 7001, name: 'language_server_windows_x64', oneCorePct: 2, ramMb: 300, writeMb: 2048, writeMbPerSec: 0.4, writeOpsPerSec: 5 },
        ],
        filesystem: {
          brain: {
            installed: true,
            conversationCount: 2,
            taskLogs: {
              totalFiles: 2,
              totalMb: 6,
              oversizedCount: 2,
              activeOversizedCount: 0,
              staleOversizedCount: 2,
              reclaimableStaleMb: 6,
              largest: { file: 'task-99.log', sizeMb: 3, isActive: false },
              topFiles: [],
            },
          },
          workers: { antigravity: { installed: true, sqliteAvailable: false, killedCount: 0 } },
        },
      }),
    });

    await ctrl.executeAction('host_perf_snapshot', { force: true, record: false });

    const auditRes = await ctrl.executeAction('host_perf_action', {
      kind: 'audit_task_logs',
      currentConversationId: activeCid,
    });
    assert.equal(auditRes.status, 200);
    const auditBody = JSON.parse(auditRes.body);
    assert.equal(auditBody.ok, true);
    assert.equal(auditBody.result.dryRun, true);
    assert.equal(auditBody.result.eligibleCount, 1);
    assert.equal(auditBody.result.skippedActiveCount, 1);
    assert.equal(fs.existsSync(staleLogPath), true);
    assert.equal(fs.existsSync(activeLogPath), true);

    const blockedRes = await ctrl.executeAction('host_perf_action', {
      kind: 'clean_stale_task_logs',
      currentConversationId: activeCid,
    });
    assert.equal(blockedRes.status, 400);
    assert.equal(fs.existsSync(staleLogPath), true);

    const cleanRes = await ctrl.executeAction('host_perf_action', {
      kind: 'clean_stale_task_logs',
      confirm: true,
      currentConversationId: activeCid,
    });
    assert.equal(cleanRes.status, 200);
    const cleanBody = JSON.parse(cleanRes.body);
    assert.equal(cleanBody.ok, true);
    assert.equal(cleanBody.result.removed.length, 1);
    assert.equal(fs.existsSync(staleLogPath), false, 'stale >= 2 MB >= 24h task log should be deleted');
    assert.equal(fs.existsSync(activeLogPath), true, 'current active conversation task log must be preserved');
    assert.equal(fs.existsSync(transcriptPath), true, 'transcript.jsonl must never be touched');
    assert.equal(fs.existsSync(convDbPath), true, 'conversations/*.db must never be touched');
    assert.equal(cleanBody.statePatch.snapshot.filesystem.brain.taskLogs.totalFiles, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HostPerfView renders SSD write-burn footer, task-log actions, ipcLikely copy, and Spend Disk Write sort', async (t) => {
  const actionsPosted = [];
  const statePayload = {
    snapshot: {
      capturedAt: '2026-12-14T18:00:00.000Z',
      memory: { freeRamMb: 11264, totalRamMb: 32768, usedPct: 65.6 },
      gpu: { usedVramMb: 2048, totalVramMb: 16384 },
      disk: {
        physicalWriteMbPerSec: 12.4,
        physicalWriteIops: 240,
        physicalReadMbPerSec: 2.1,
        physicalReadIops: 45,
      },
      antigravityRender: {
        rendererCount: 2,
        rendererTotalRamMb: 780,
        gpuProcessRamMb: 240,
        totalDedicatedVramMb: 180,
        diskCacheMb: 310,
      },
      watched: [
        {
          pid: 52312,
          name: 'language_server_windows_x64',
          oneCorePct: 8.5,
          ramMb: 512,
          writeMb: 31744,
          writeMbPerSec: 6.8,
          writeOpsPerSec: 42,
        },
      ],
      topWrite: [
        {
          pid: 52312,
          name: 'language_server_windows_x64',
          oneCorePct: 8.5,
          ramMb: 512,
          writeMb: 31744,
          writeMbPerSec: 6.8,
          writeOpsPerSec: 42,
        },
      ],
      topRam: [{ pid: 52312, name: 'language_server_windows_x64', ramMb: 512 }],
      filesystem: {
        brain: {
          installed: true,
          conversationCount: 18,
          taskLogs: {
            totalFiles: 40,
            totalMb: 42.5,
            oversizedCount: 3,
            activeOversizedCount: 0,
            staleOversizedCount: 2,
            reclaimableStaleMb: 18.4,
            largest: { file: 'task-273.log', sizeMb: 12.4, isActive: false },
            topFiles: [],
          },
        },
        workers: {
          antigravity: { installed: true, sqliteAvailable: true, killedCount: 0, staleIdleCount: 0, samples: [] },
          orca: { available: false, liveCount: 0, unreleasedCount: 0, releasedCount: 0 },
        },
      },
    },
    hooks: { totalCalls: 12, p50Ms: 0.4, p95Ms: 1.1, p99Ms: 2.0 },
    locks: { active: [], stale: [] },
    report: {
      window: { spanSec: 0 },
      hookOverhead: { sessionCurves: { conversations: [] } },
      topSpenders: { byCpuDelta: [], byRamDelta: [], byIoDelta: [], byWriteDelta: [] },
      latestSpenders: {
        byWriteRate: [
          {
            pid: 52312,
            name: 'language_server_windows_x64',
            oneCorePct: 8.5,
            ramMb: 512,
            writeMb: 31744,
            writeMbPerSec: 6.8,
          },
        ],
      },
    },
    workers: {
      antigravity: { installed: true, sqliteAvailable: true, killedCount: 0, staleIdleCount: 0, samples: [] },
      orca: { available: false, liveCount: 0, unreleasedCount: 0, releasedCount: 0 },
    },
    config: {
      configPath: 'config.json',
      config: {
        testConcurrency: 4,
        playwrightWorkers: 2,
        criticalLowRamGb: 3.5,
        checkCrossHostLocks: true,
        guardSsdWriteAmp: true,
        rgMaxColumns: 500,
        taskLogWarnMb: 2,
      },
    },
    analysis: {
      status: 'warning',
      findings: [
        {
          id: 'language-server-ssd-write-burn',
          severity: 'info',
          evidence: {
            processName: 'language_server_windows_x64',
            pid: 52312,
            writeMbPerSec: 6.8,
            writeOpsPerSec: 42,
            writeMb: 31744,
            physicalWriteMbPerSec: 0.3,
            ipcLikely: true,
          },
        },
        {
          id: 'antigravity-task-log-write-amplification',
          severity: 'warning',
          evidence: {
            oversizedCount: 3,
            activeOversizedCount: 0,
            staleOversizedCount: 2,
            reclaimableStaleMb: 18.4,
            largestFile: 'task-273.log',
            largestMb: 12.4,
            totalMb: 42.5,
          },
        },
      ],
    },
  };

  const { document } = setupHostPerfDomEnv(t, {
    fetchImpl: async (url, init = {}) => {
      const sUrl = String(url);
      if (sUrl.includes('/api/host-perf/snapshot')) {
        return { ok: true, status: 200, json: async () => ({ cached: false, analysis: statePayload.analysis }) };
      }
      if (sUrl.includes('/api/host-perf/action')) {
        const body = init?.body ? JSON.parse(init.body) : {};
        actionsPosted.push(body);
        if (body.kind === 'audit_task_logs') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              kind: 'audit_task_logs',
              result: { eligibleCount: 2, reclaimableMb: 18.4, skippedActiveCount: 1 },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            kind: body.kind,
            result: { removed: ['~/.gemini/antigravity/brain/a/.system_generated/tasks/task-1.log', '~/.gemini/antigravity/brain/a/.system_generated/tasks/task-2.log'], freedMb: 18.4 },
            statePatch: statePayload,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => statePayload };
    },
  });

  const { i18nStore, setI18nLanguage } = await import('../src/i18n/index.js');
  const prevLang = i18nStore.getState().language;
  const { uiStore } = await import('../src/store/uiStore.js');
  const prevUiState = { ...uiStore.getState() };

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'host_perf', monitorVisible: true }, { sync: true });

  const { HostPerfView } = await import('../src/views/HostPerfView.js');
  const view = HostPerfView();
  t.after(() => {
    view.destroy();
    setI18nLanguage(prevLang);
    uiStore.setState(prevUiState, { sync: true });
  });
  document.body.appendChild(view.el);
  await flushMicrotasks();

  const memFooter = view.el.querySelector('.host-perf-mem-footer');
  assert.match(memFooter.textContent, /LS 写入 6\.8 MB\/s/);
  assert.match(memFooter.textContent, /磁盘写 12\.4 MB\/s/);
  assert.match(memFooter.textContent, /超大 task 日志：3 个/);

  const findingsStack = view.el.querySelector('.host-perf-detail-panel .host-perf-stack');
  assert.match(findingsStack.textContent, /检测到超大 Antigravity task 日志/);
  assert.match(findingsStack.textContent, /物理盘写较低/);

  const previewBtn = findingsStack
    .querySelectorAll('button')
    .find((b) => b.textContent.includes('预览过期 task 日志'));
  assert.ok(previewBtn, 'should render task-log preview button');
  previewBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await flushMicrotasks();
  assert.equal(actionsPosted[0]?.kind, 'audit_task_logs');

  const cleanBtn = findingsStack
    .querySelectorAll('button')
    .find((b) => b.textContent.includes('清理过期 task 日志'));
  assert.ok(cleanBtn, 'should render armed clean stale task-logs button');
  cleanBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(actionsPosted.length, 1, 'first click must only arm confirmation');
  assert.match(cleanBtn.textContent, /再次点击确认清理/);
  cleanBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await flushMicrotasks();
  assert.equal(actionsPosted[1]?.kind, 'clean_stale_task_logs');
  assert.equal(actionsPosted[1]?.confirm, true);

  // Switch Spend process table to Disk Write mode and verify single-snapshot live fallback renders
  const spendControls = view.el.querySelector('.host-perf-spend-controls');
  const writeTabBtn = spendControls
    .querySelectorAll('button')
    .find((b) => b.textContent.includes('磁盘写'));
  assert.ok(writeTabBtn, 'should expose Disk Write sort toggle in Spend tab');
  writeTabBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await flushMicrotasks();
  const spendTbody = view.el.querySelector('.host-perf-table tbody');
  assert.match(spendTbody.textContent, /language_server_windows_x64/);
  assert.match(spendTbody.textContent, /6\.8 MB\/s/);
});

test('window-bridge-lease throttles unchanged disk rewrites inside the 15s heartbeat window', async () => {
  const dir = makeTempDir();
  try {
    const leaseFile = path.join(dir, 'window-bridge-lease.json');
    const { createWindowBridgeController } = await import('../backend/window-bridge.mjs');
    const ctrl = createWindowBridgeController({
      leaseFilePath: leaseFile,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: () => 'v-lease-throttle-1',
      readAssetFn: async () => '',
      autoConfigureIdeArgv: false,
      handleApiRequest: async () => ({
        status: 200,
        contentType: 'application/json',
        body: '{}',
      }),
    });
    try {
      await ctrl.syncAllWindows();
      const firstRaw = fs.readFileSync(leaseFile, 'utf8');
      const firstTs = JSON.parse(firstRaw).updatedAtMs;
      await new Promise((r) => setTimeout(r, 30));
      await ctrl.syncAllWindows();
      const secondRaw = fs.readFileSync(leaseFile, 'utf8');
      const secondTs = JSON.parse(secondRaw).updatedAtMs;
      assert.equal(
        secondTs,
        firstTs,
        'repeated unchanged syncAllWindows within 15s heartbeat must skip rewriting window-bridge-lease.json'
      );
    } finally {
      await ctrl.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('App lazy-mounts HostPerfView on first tab switch while keeping 4-tab shell and cross-tab alert state intact', async (t) => {
  const { document } = setupHostPerfDomEnv(t, {
    fetchImpl: async (url) => {
      const u = String(url || '');
      if (u.includes('/api/host-perf/state')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            alertSummary: { tone: 'warning', count: 1 },
            config: {},
            hooks: { totalCalls: 0 },
            locks: { active: [], stale: [] },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const { uiStore } = await import('../src/store/uiStore.js');
  const { telemetryStore } = await import('../src/store/telemetryStore.js');
  const { setI18nLanguage, i18nStore } = await import('../src/i18n/index.js');
  const prevUi = { ...uiStore.getState() };
  const prevTel = { ...telemetryStore.getState() };
  const prevLang = i18nStore.getState().language;

  setI18nLanguage('zh-CN');
  uiStore.setState({ activeView: 'overview', monitorVisible: true }, { sync: true });

  const { App } = await import('../src/App.js');
  const app = App();
  try {
    document.body.appendChild(app.el);

    assert.equal(app.refs.hostPerfView, null, 'HostPerfView must remain unmounted until first visit');
    assert.equal(app.refs.consumptionView, null, 'ConsumptionView must remain unmounted until first visit');
    assert.equal(app.refs.settingsView, null, 'SettingsView must remain unmounted until first visit');

    uiStore.setState({ activeView: 'host_perf' }, { sync: true });
    const mountedRef = app.refs.hostPerfView;
    assert.notEqual(mountedRef, null, 'HostPerfView must mount lazily on switching to host_perf');
    assert.ok(
      app.el.querySelector('.host-perf-mem-footer'),
      'Mounted HostPerfView DOM should be attached inside viewport-stage'
    );
    assert.equal(mountedRef.el.hasAttribute('hidden'), false);

    // Switching language and toggling tabs back and forth must reuse the same HostPerfView instance
    setI18nLanguage('en-US');
    uiStore.setState({ activeView: 'overview' }, { sync: true });
    assert.equal(mountedRef.el.hasAttribute('hidden'), true);
    uiStore.setState({ activeView: 'host_perf' }, { sync: true });
    assert.equal(app.refs.hostPerfView, mountedRef, 'HostPerfView must not double-mount on revisit');
    assert.equal(mountedRef.el.hasAttribute('hidden'), false);
  } finally {
    app.destroy();
    setI18nLanguage(prevLang);
    uiStore.setState(prevUi, { sync: true });
    telemetryStore.setState(prevTel, { sync: true });
  }
});

test('computeRuntimeCodeVersion detects mtime bumps inside backend/host-perf-core subdirectories', async () => {
  const { computeRuntimeCodeVersion } = await import('../backend/config.mjs');
  const coreFile = path.join(PANEL_DIR, 'backend', 'host-perf-core', 'monitor', 'host-collector.mjs');
  const prevStat = fs.statSync(coreFile);
  const vBefore = computeRuntimeCodeVersion({ force: true });
  const bumpedSec = Math.floor(Date.now() / 1000) + 120;
  try {
    fs.utimesSync(coreFile, bumpedSec, bumpedSec);
    const vAfter = computeRuntimeCodeVersion({ force: true });
    assert.notEqual(vAfter, vBefore, 'updating a host-perf-core module must bump runtime code version');
  } finally {
    fs.utimesSync(coreFile, prevStat.atime, prevStat.mtime);
    computeRuntimeCodeVersion({ force: true });
  }
});


