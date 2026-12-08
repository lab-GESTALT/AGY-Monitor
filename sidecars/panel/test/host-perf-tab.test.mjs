import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  createHostPerfController,
  resolveHostPerfDataDir,
} from '../backend/host-perf-actions.mjs';
import { dispatchBridgeApiRequest } from '../backend/api-actions.mjs';
import { SCHEMA_VERSION } from '../backend/host-perf-core/monitor/schema.mjs';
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
  assert.equal(DEFAULT_SETTINGS_SCHEMA.language, 'zh-CN');
  assert.equal(normalizeLanguageSetting(''), 'zh-CN');
  assert.equal(normalizeLanguageSetting('en-US'), 'en-US');
  assert.equal(normalizeLanguageSetting('auto'), 'auto');

  const infoTopics = ['overview', 'memory', 'quickActions', 'findings', 'workers', 'maintenance', 'spend', 'guard'];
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
