import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeSqliteWalSig } from '../backend/sqlite-client.mjs';
import {
  HUGE_SQLITE_FULL_SCAN_INTERVAL_MS,
  HUGE_SQLITE_THROTTLE_BYTES,
  LARGE_SQLITE_FULL_SCAN_INTERVAL_MS,
  LARGE_SQLITE_THROTTLE_BYTES,
  SQLITE_UNCHANGED_RUNNING_MIN_BYTES,
  SQLITE_UNCHANGED_RUNNING_RECHECK_MS,
  shouldThrottleRunningSqliteScan,
} from '../backend/local-scanner.mjs';

const execFileAsync = promisify(execFile);

test('computeSqliteWalSig returns dbSize, walSize, totalBytes on hit and zeros on missing/error', (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-wal-bytes-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  assert.deepEqual(computeSqliteWalSig(''), {
    exists: false,
    mtimeMs: 0,
    sig: '',
    dbSize: 0,
    walSize: 0,
    totalBytes: 0,
  });
  assert.deepEqual(computeSqliteWalSig(null), {
    exists: false,
    mtimeMs: 0,
    sig: '',
    dbSize: 0,
    walSize: 0,
    totalBytes: 0,
  });
  assert.deepEqual(computeSqliteWalSig(join(tempRoot, 'missing.db')), {
    exists: false,
    mtimeMs: 0,
    sig: '',
    dbSize: 0,
    walSize: 0,
    totalBytes: 0,
  });

  const dbPath = join(tempRoot, 'sample.db');
  const walPath = `${dbPath}-wal`;
  const baseSec = 1_795_000_000;
  writeFileSync(dbPath, Buffer.alloc(12_345, 0x11));
  utimesSync(dbPath, baseSec, baseSec);

  const hitNoWal = computeSqliteWalSig(dbPath);
  assert.equal(hitNoWal.exists, true);
  assert.equal(hitNoWal.dbSize, 12_345);
  assert.equal(hitNoWal.walSize, 0);
  assert.equal(hitNoWal.totalBytes, 12_345);
  assert.equal(hitNoWal.sig, `${baseSec * 1000}:12345|0:0`);

  writeFileSync(walPath, Buffer.alloc(0));
  utimesSync(walPath, baseSec + 10, baseSec + 10);
  const hitEmptyWal = computeSqliteWalSig(dbPath);
  assert.deepEqual(hitEmptyWal, hitNoWal);

  writeFileSync(walPath, Buffer.alloc(4_096, 0x22));
  utimesSync(walPath, baseSec + 20, baseSec + 20);
  const hitWithWal = computeSqliteWalSig(dbPath);
  assert.equal(hitWithWal.exists, true);
  assert.equal(hitWithWal.dbSize, 12_345);
  assert.equal(hitWithWal.walSize, 4_096);
  assert.equal(hitWithWal.totalBytes, 12_345 + 4_096);
  assert.equal(hitWithWal.mtimeMs, (baseSec + 20) * 1000);
  assert.equal(hitWithWal.sig, `${baseSec * 1000}:12345|${(baseSec + 20) * 1000}:4096`);

  const hitSkipWal = computeSqliteWalSig(dbPath, { skipWalCheck: true });
  assert.deepEqual(hitSkipWal, hitNoWal);
});

test('shouldThrottleRunningSqliteScan enforces size tiers, cooldowns, and immediate bypasses', () => {
  const baseArgs = {
    dbPath: '/tmp/session.db',
    dbTotalBytes: 64 * 1024 * 1024,
    sqliteAvailable: true,
    cached: { wasRunning: true, steps: [{ stepIndex: 0 }] },
    sigMatches: false,
    isRunning: true,
    forceRefresh: false,
    nowMs: 100_000,
    lastFullReadMs: 99_000,
  };

  // Precondition bypasses
  assert.deepEqual(shouldThrottleRunningSqliteScan({ ...baseArgs, forceRefresh: true }), {
    throttle: false,
    reason: 'none',
  });
  assert.deepEqual(shouldThrottleRunningSqliteScan({ ...baseArgs, dbPath: '' }), {
    throttle: false,
    reason: 'none',
  });
  assert.deepEqual(shouldThrottleRunningSqliteScan({ ...baseArgs, sqliteAvailable: false }), {
    throttle: false,
    reason: 'none',
  });
  assert.deepEqual(shouldThrottleRunningSqliteScan({ ...baseArgs, cached: null }), {
    throttle: false,
    reason: 'none',
  });
  assert.deepEqual(shouldThrottleRunningSqliteScan({ ...baseArgs, cached: { wasRunning: true, steps: [] } }), {
    throttle: false,
    reason: 'none',
  });
  assert.deepEqual(shouldThrottleRunningSqliteScan({ ...baseArgs, isRunning: false }), {
    throttle: false,
    reason: 'none',
  });
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({ ...baseArgs, cached: { wasRunning: false, steps: [{ stepIndex: 0 }] } }),
    { throttle: false, reason: 'none' }
  );
  assert.deepEqual(shouldThrottleRunningSqliteScan({ ...baseArgs, lastFullReadMs: 0 }), {
    throttle: false,
    reason: 'none',
  });

  // < 1 MiB: never throttled even if sigMatches is true
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: SQLITE_UNCHANGED_RUNNING_MIN_BYTES - 1,
      sigMatches: true,
    }),
    { throttle: false, reason: 'none' }
  );

  // 1 MiB - 16 MiB: unchanged-running-cooldown (10s) only when sigMatches
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: SQLITE_UNCHANGED_RUNNING_MIN_BYTES,
      sigMatches: false,
      nowMs: 99_500,
      lastFullReadMs: 99_000,
    }),
    { throttle: false, reason: 'none' }
  );
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: SQLITE_UNCHANGED_RUNNING_MIN_BYTES,
      sigMatches: true,
      nowMs: 99_000 + SQLITE_UNCHANGED_RUNNING_RECHECK_MS - 1,
      lastFullReadMs: 99_000,
    }),
    {
      throttle: true,
      reason: 'unchanged-running-cooldown',
      intervalMs: SQLITE_UNCHANGED_RUNNING_RECHECK_MS,
    }
  );
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: LARGE_SQLITE_THROTTLE_BYTES - 1,
      sigMatches: true,
      nowMs: 99_000 + SQLITE_UNCHANGED_RUNNING_RECHECK_MS,
      lastFullReadMs: 99_000,
    }),
    { throttle: false, reason: 'none' }
  );

  // 16 MiB - 48 MiB: large-db-cooldown (8s) even when !sigMatches
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: LARGE_SQLITE_THROTTLE_BYTES,
      sigMatches: false,
      nowMs: 99_000 + LARGE_SQLITE_FULL_SCAN_INTERVAL_MS - 1,
      lastFullReadMs: 99_000,
    }),
    {
      throttle: true,
      reason: 'large-db-cooldown',
      intervalMs: LARGE_SQLITE_FULL_SCAN_INTERVAL_MS,
    }
  );
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: HUGE_SQLITE_THROTTLE_BYTES - 1,
      sigMatches: false,
      nowMs: 99_000 + LARGE_SQLITE_FULL_SCAN_INTERVAL_MS,
      lastFullReadMs: 99_000,
    }),
    { throttle: false, reason: 'none' }
  );
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: LARGE_SQLITE_THROTTLE_BYTES,
      sigMatches: true,
      nowMs: 99_000 + LARGE_SQLITE_FULL_SCAN_INTERVAL_MS,
      lastFullReadMs: 99_000,
    }),
    {
      throttle: true,
      reason: 'unchanged-running-cooldown',
      intervalMs: SQLITE_UNCHANGED_RUNNING_RECHECK_MS,
    }
  );

  // >= 48 MiB: huge-db-cooldown (15s) even when !sigMatches
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: HUGE_SQLITE_THROTTLE_BYTES,
      sigMatches: false,
      nowMs: 99_000 + HUGE_SQLITE_FULL_SCAN_INTERVAL_MS - 1,
      lastFullReadMs: 99_000,
    }),
    {
      throttle: true,
      reason: 'huge-db-cooldown',
      intervalMs: HUGE_SQLITE_FULL_SCAN_INTERVAL_MS,
    }
  );
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: HUGE_SQLITE_THROTTLE_BYTES,
      sigMatches: false,
      nowMs: 99_000 + HUGE_SQLITE_FULL_SCAN_INTERVAL_MS,
      lastFullReadMs: 99_000,
    }),
    { throttle: false, reason: 'none' }
  );
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: HUGE_SQLITE_THROTTLE_BYTES,
      sigMatches: true,
      nowMs: 99_000 + HUGE_SQLITE_FULL_SCAN_INTERVAL_MS,
      lastFullReadMs: 99_000,
    }),
    { throttle: false, reason: 'none' }
  );

  // Clock skew clamps elapsedMs to 0
  assert.deepEqual(
    shouldThrottleRunningSqliteScan({
      ...baseArgs,
      dbTotalBytes: HUGE_SQLITE_THROTTLE_BYTES,
      nowMs: 98_000,
      lastFullReadMs: 99_000,
    }),
    {
      throttle: true,
      reason: 'huge-db-cooldown',
      intervalMs: HUGE_SQLITE_FULL_SCAN_INTERVAL_MS,
    }
  );
});

test('enumerateAndSyncConversations throttles large/huge/unchanged running SQLite full scans while updating liveActivity via readLocalSqliteLiveTail and flushing on forceRefresh or RUNNING->IDLE', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-throttle-e2e-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const geminiDir = join(tempRoot, '.gemini');
  const cliDir = join(geminiDir, 'antigravity-cli');
  const cliConvDir = join(cliDir, 'conversations');
  const dataDir = join(geminiDir, 'antigravity', 'sidecar_data', 'agy-monitor', 'panel', 'data');
  mkdirSync(cliConvDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const scannerUrl = new URL('../backend/local-scanner.mjs', import.meta.url).href;
  const configUrl = new URL('../backend/config.mjs', import.meta.url).href;

  const tinyCid = '11111111-1111-4111-8111-111111111111';
  const medCid = '22222222-2222-4222-8222-222222222222';
  const largeCid = '33333333-3333-4333-8333-333333333333';
  const hugeCid = '44444444-4444-4444-8444-444444444444';
  const nonSummaryCid = '55555555-5555-4555-8555-555555555555';

  const script = `
    import { utimesSync } from 'node:fs';
    import { join } from 'node:path';
    import { clearScannerRuntimeMemos, enumerateAndSyncConversations } from ${JSON.stringify(scannerUrl)};
    import { getCachedTrajectory } from ${JSON.stringify(configUrl)};

    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const cliDir = ${JSON.stringify(cliDir)};
    const cliConvDir = ${JSON.stringify(cliConvDir)};
    const cids = {
      tiny: ${JSON.stringify(tinyCid)},
      med: ${JSON.stringify(medCid)},
      large: ${JSON.stringify(largeCid)},
      huge: ${JSON.stringify(hugeCid)},
      nonSum: ${JSON.stringify(nonSummaryCid)},
    };

    function encodeVarint(val) {
      let v = BigInt(val);
      if (v < 0n) v = BigInt.asUintN(64, v);
      const out = [];
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return Buffer.from(out);
    }
    function encodeFieldVarint(fieldNo, val) {
      return Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(val)]);
    }
    function encodeFieldBytes(fieldNo, bufOrStr) {
      const b = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
      return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(b.length), b]);
    }
    function encodeTimestamp(sec) {
      return encodeFieldVarint(1, sec);
    }
    function encodePlannerMeta(createdSec, stepIndex, cid, inputTokens) {
      const mu = Buffer.concat([
        encodeFieldVarint(1, 1429),
        encodeFieldVarint(2, inputTokens),
        encodeFieldVarint(3, 100),
        encodeFieldVarint(6, 24),
      ]);
      const si = Buffer.concat([encodeFieldVarint(2, stepIndex), encodeFieldBytes(4, cid)]);
      return Buffer.concat([
        encodeFieldBytes(1, encodeTimestamp(createdSec)),
        encodeFieldBytes(7, encodeTimestamp(createdSec + 2)),
        encodeFieldBytes(9, mu),
        encodeFieldBytes(20, si),
      ]);
    }
    function encodeToolMeta(createdSec, stepIndex, cid, toolName, argsObj) {
      const tc = Buffer.concat([
        encodeFieldBytes(1, 'call_' + stepIndex),
        encodeFieldBytes(2, toolName),
        encodeFieldBytes(3, JSON.stringify(argsObj)),
      ]);
      const si = Buffer.concat([encodeFieldVarint(2, stepIndex), encodeFieldBytes(4, cid)]);
      return Buffer.concat([
        encodeFieldBytes(1, encodeTimestamp(createdSec)),
        encodeFieldBytes(4, tc),
        encodeFieldBytes(20, si),
      ]);
    }

    const baseSec = Math.floor(Date.parse('2026-11-25T00:00:00Z') / 1000);
    let fakeNowMs = baseSec * 1000 + 1000;
    Date.now = () => fakeNowMs;

    function createConvDb(cid, padBytes, initialToolArg) {
      const dbPath = join(cliConvDir, cid + '.db');
      const db = new DatabaseSync(dbPath);
      db.exec(\`
        PRAGMA journal_mode = WAL;
        CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE _pad (b BLOB);
      \`);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(cid, cid);
      if (padBytes > 0) {
        db.prepare('INSERT INTO _pad VALUES (zeroblob(?))').run(padBytes);
      }
      db.prepare('INSERT INTO steps VALUES (0, 15, 3, ?, NULL)').run(encodePlannerMeta(baseSec + 1, 0, cid, 1000));
      db.prepare('INSERT INTO steps VALUES (1, 132, 2, ?, NULL)').run(
        encodeToolMeta(baseSec + 2, 1, cid, 'run_command', { CommandLine: initialToolArg })
      );
      db.close();
      utimesSync(dbPath, baseSec + 2, baseSec + 2);
      return dbPath;
    }

    function appendModelAndRunningTool(dbPath, cid, modelIdx, toolIdx, toolName, argsObj, mtimeSec) {
      const db = new DatabaseSync(dbPath);
      db.prepare('INSERT INTO steps VALUES (?, 15, 3, ?, NULL)').run(
        modelIdx,
        encodePlannerMeta(mtimeSec - 1, modelIdx, cid, 2000)
      );
      if (toolName) {
        db.prepare('INSERT INTO steps VALUES (?, 132, 2, ?, NULL)').run(
          toolIdx,
          encodeToolMeta(mtimeSec, toolIdx, cid, toolName, argsObj)
        );
      }
      db.close();
      utimesSync(dbPath, mtimeSec, mtimeSec);
    }

    const dbPaths = {
      tiny: createConvDb(cids.tiny, 0, 'echo tiny-init'),
      med: createConvDb(cids.med, 2 * 1024 * 1024, 'echo med-init'),
      large: createConvDb(cids.large, 17 * 1024 * 1024, 'echo large-init'),
      huge: createConvDb(cids.huge, 49 * 1024 * 1024, 'echo huge-init'),
      nonSum: createConvDb(cids.nonSum, 17 * 1024 * 1024, 'echo nonsum-init'),
    };

    // local conversation_summaries.db tracks nonSum as RUNNING (while summariesObj does NOT include nonSum!)
    const sumDb = new DatabaseSync(join(cliDir, 'conversation_summaries.db'));
    sumDb.exec(\`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        parent_conversation_id TEXT,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        step_count INTEGER,
        last_modified_time TEXT,
        app_data_dir TEXT
      );
    \`);
    sumDb.prepare(
      'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, 1, 0, 2, ?, ?)'
    ).run(cids.nonSum, 'Non-summary CLI session', 'CASCADE_RUN_STATUS_RUNNING', '', '', '2026-11-25T00:00:02Z', 'antigravity-cli');
    sumDb.close();

    const makeSummaries = (hugeStatus = 'CASCADE_RUN_STATUS_RUNNING') => ({
      [cids.tiny]: {
        stepCount: 2,
        lastModifiedTime: '2026-11-25T00:00:02Z',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        annotations: { title: 'Tiny' },
      },
      [cids.med]: {
        stepCount: 2,
        lastModifiedTime: '2026-11-25T00:00:02Z',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        annotations: { title: 'Medium' },
      },
      [cids.large]: {
        stepCount: 2,
        lastModifiedTime: '2026-11-25T00:00:02Z',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        annotations: { title: 'Large' },
      },
      [cids.huge]: {
        stepCount: 2,
        lastModifiedTime: '2026-11-25T00:00:02Z',
        status: hugeStatus,
        annotations: { title: 'Huge' },
      },
    });

    const getStepCount = (cid) => getCachedTrajectory(cid)?.steps?.length || 0;
    const findConv = (res, cid) => res.conversations.find((c) => c.cascadeId === cid);

    // Poll 1 (t=0): all 5 running DBs perform initial full scan
    const p1 = await enumerateAndSyncConversations({ summariesObj: makeSummaries(), requestedConvId: '' });
    const afterPoll1 = {
      tinySteps: getStepCount(cids.tiny),
      medSteps: getStepCount(cids.med),
      largeSteps: getStepCount(cids.large),
      hugeSteps: getStepCount(cids.huge),
      nonSumSteps: getStepCount(cids.nonSum),
      largeLive: findConv(p1, cids.large)?.liveActivity?.detail || '',
      hugeLive: findConv(p1, cids.huge)?.liveActivity?.detail || '',
      nonSumLive: findConv(p1, cids.nonSum)?.liveActivity?.detail || '',
    };

    // Mutate tiny, large, huge, nonSum on disk (med stays unchanged so sigMatches === true)
    appendModelAndRunningTool(dbPaths.tiny, cids.tiny, 2, 3, 'run_command', { CommandLine: 'npm run tiny-2' }, baseSec + 4);
    appendModelAndRunningTool(dbPaths.large, cids.large, 2, 3, 'run_command', { CommandLine: 'npm run large-tail' }, baseSec + 4);
    appendModelAndRunningTool(dbPaths.huge, cids.huge, 2, 3, 'run_command', { CommandLine: 'npm run huge-tail' }, baseSec + 4);
    appendModelAndRunningTool(dbPaths.nonSum, cids.nonSum, 2, 3, 'run_command', { CommandLine: 'npm run nonsum-tail' }, baseSec + 4);

    // Poll 2 (t=+2000ms): tiny rescans; large/huge/nonSum throttle full scan BUT update liveActivity via readLocalSqliteLiveTail
    fakeNowMs += 2_000;
    const p2 = await enumerateAndSyncConversations({ summariesObj: makeSummaries(), requestedConvId: '' });
    const afterPoll2 = {
      tinySteps: getStepCount(cids.tiny),
      medSteps: getStepCount(cids.med),
      largeSteps: getStepCount(cids.large),
      hugeSteps: getStepCount(cids.huge),
      nonSumSteps: getStepCount(cids.nonSum),
      largeLive: findConv(p2, cids.large)?.liveActivity?.detail || '',
      hugeLive: findConv(p2, cids.huge)?.liveActivity?.detail || '',
      nonSumLive: findConv(p2, cids.nonSum)?.liveActivity?.detail || '',
      medLive: findConv(p2, cids.med)?.liveActivity?.detail || '',
    };

    // Poll 3 (t=+8500ms): large (8s cooldown expired) rescans; huge (15s) remains throttled; nonSum (17MB) also rescans
    fakeNowMs += 6_500;
    const p3 = await enumerateAndSyncConversations({ summariesObj: makeSummaries(), requestedConvId: '' });
    const afterPoll3 = {
      largeSteps: getStepCount(cids.large),
      hugeSteps: getStepCount(cids.huge),
      nonSumSteps: getStepCount(cids.nonSum),
      medSteps: getStepCount(cids.med),
    };

    // Poll 4 (t=+15500ms): huge (15s cooldown expired) rescans
    fakeNowMs += 7_000;
    const p4 = await enumerateAndSyncConversations({ summariesObj: makeSummaries(), requestedConvId: '' });
    const afterPoll4 = {
      hugeSteps: getStepCount(cids.huge),
    };

    // Poll 5 (t=+17500ms, only 2s after huge full scan): append new step + forceRefresh=true bypasses 15s cooldown immediately
    appendModelAndRunningTool(dbPaths.huge, cids.huge, 4, 5, 'run_command', { CommandLine: 'npm run huge-forced' }, baseSec + 18);
    fakeNowMs += 2_000;
    const p5 = await enumerateAndSyncConversations({
      summariesObj: makeSummaries(),
      requestedConvId: '',
      forceRefresh: true,
    });
    const afterPoll5 = {
      hugeSteps: getStepCount(cids.huge),
    };

    // Poll 6 (t=+18500ms, only 1s after forced scan): append final step & transition RUNNING -> IDLE -> immediate final scan
    appendModelAndRunningTool(dbPaths.huge, cids.huge, 6, 0, '', null, baseSec + 19);
    fakeNowMs += 1_000;
    const p6 = await enumerateAndSyncConversations({
      summariesObj: makeSummaries('CASCADE_RUN_STATUS_IDLE'),
      requestedConvId: '',
    });
    const afterPoll6 = {
      hugeSteps: getStepCount(cids.huge),
      hugeWasRunning: Boolean(getCachedTrajectory(cids.huge)?.wasRunning),
      hugeLive: findConv(p6, cids.huge)?.liveActivity || null,
    };

    // Poll 7 (!conv.inSummaries branch): clearScannerRuntimeMemos('remote-only') retains throttle, clearScannerRuntimeMemos('local') clears it
    appendModelAndRunningTool(dbPaths.nonSum, cids.nonSum, 4, 5, 'swarm_wait', { since: 1 }, baseSec + 20);
    fakeNowMs += 1_000;
    clearScannerRuntimeMemos('remote-only');
    const p7a = await enumerateAndSyncConversations({ summariesObj: makeSummaries('CASCADE_RUN_STATUS_IDLE'), requestedConvId: '' });
    const afterPoll7a = {
      nonSumSteps: getStepCount(cids.nonSum),
      nonSumStatus: findConv(p7a, cids.nonSum)?.status || '',
      nonSumLive: findConv(p7a, cids.nonSum)?.liveActivity || null,
    };

    clearScannerRuntimeMemos('local');
    const p7b = await enumerateAndSyncConversations({ summariesObj: makeSummaries('CASCADE_RUN_STATUS_IDLE'), requestedConvId: '' });
    const afterPoll7b = {
      nonSumSteps: getStepCount(cids.nonSum),
    };

    console.log(JSON.stringify({
      afterPoll1,
      afterPoll2,
      afterPoll3,
      afterPoll4,
      afterPoll5,
      afterPoll6,
      afterPoll7a,
      afterPoll7b,
    }));
  `;

  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: '',
      USAGE_MONITOR_APP_DATA_DIR: '',
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    },
    maxBuffer: 16 * 1024 * 1024,
  });

  const out = JSON.parse(stdout.trim().split('\n').pop());

  assert.deepEqual(out.afterPoll1, {
    tinySteps: 1,
    medSteps: 1,
    largeSteps: 1,
    hugeSteps: 1,
    nonSumSteps: 1,
    largeLive: 'echo large-init',
    hugeLive: 'echo huge-init',
    nonSumLive: 'echo nonsum-init',
  });

  assert.equal(out.afterPoll2.tinySteps, 2, '<1MB DB rescans immediately when changed');
  assert.equal(out.afterPoll2.medSteps, 1, '1-16MB unchanged DB throttles full scan');
  assert.equal(out.afterPoll2.medLive, 'echo med-init', '1-16MB unchanged DB reuses liveActivity memo');
  assert.equal(out.afterPoll2.largeSteps, 1, '16-48MB DB throttles full scan within 8s');
  assert.equal(out.afterPoll2.hugeSteps, 1, '>=48MB DB throttles full scan within 15s');
  assert.equal(out.afterPoll2.nonSumSteps, 1, '!inSummaries >=16MB DB throttles full scan within 8s');
  assert.equal(out.afterPoll2.largeLive, 'npm run large-tail', 'readLocalSqliteLiveTail updates large DB liveActivity while throttled');
  assert.equal(out.afterPoll2.hugeLive, 'npm run huge-tail', 'readLocalSqliteLiveTail updates huge DB liveActivity while throttled');
  assert.equal(out.afterPoll2.nonSumLive, 'npm run nonsum-tail', 'readLocalSqliteLiveTail updates !inSummaries liveActivity while throttled');

  assert.equal(out.afterPoll3.largeSteps, 2, '16-48MB DB rescans once 8s cooldown expires');
  assert.equal(out.afterPoll3.nonSumSteps, 2, '!inSummaries 17MB DB rescans once 8s cooldown expires');
  assert.equal(out.afterPoll3.hugeSteps, 1, '>=48MB DB still throttled at 8.5s (<15s)');
  assert.equal(out.afterPoll3.medSteps, 1, '1-16MB unchanged DB still throttled at 8.5s (<10s)');

  assert.equal(out.afterPoll4.hugeSteps, 2, '>=48MB DB rescans once 15s cooldown expires');
  assert.equal(out.afterPoll5.hugeSteps, 3, 'forceRefresh immediately bypasses 15s cooldown');
  assert.equal(out.afterPoll6.hugeSteps, 4, 'RUNNING -> IDLE immediately bypasses cooldown for final scan');
  assert.equal(out.afterPoll6.hugeWasRunning, false);
  assert.equal(out.afterPoll6.hugeLive, null);

  assert.equal(out.afterPoll7a.nonSumSteps, 2, 'remote memo clear preserves local SQLite throttle');
  assert.equal(out.afterPoll7a.nonSumStatus, 'IDLE', 'throttled live tail parks swarm_wait session to IDLE');
  assert.equal(out.afterPoll7a.nonSumLive, null);
  assert.equal(out.afterPoll7b.nonSumSteps, 3, 'local memo clear lifts SQLite throttle for immediate full scan');
});
