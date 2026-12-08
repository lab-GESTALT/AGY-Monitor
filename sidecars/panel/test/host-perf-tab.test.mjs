import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-core/hooks/config.mjs'));
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-core/monitor/host-collector.mjs'));
  assert.ok(releaseFiles.includes('sidecars/panel/backend/host-perf-core/remediate/fixer.mjs'));
  assert.equal(DEFAULT_SETTINGS_SCHEMA.language, 'zh-CN');
  assert.equal(normalizeLanguageSetting(''), 'zh-CN');
  assert.equal(normalizeLanguageSetting('en-US'), 'en-US');
  assert.equal(normalizeLanguageSetting('auto'), 'auto');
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
