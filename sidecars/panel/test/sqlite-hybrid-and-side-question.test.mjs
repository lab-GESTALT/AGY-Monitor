import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeSqliteWalSig,
  isSqliteDbReadyForRead,
  readLocalImageDimensionsFromUri,
  readLocalSqliteTrajectory,
  readLocalSummaryIndex,
  readLocalSummarySnapshot,
  withReadOnlySqliteDb,
} from '../backend/cli-sqlite-reader.mjs';
import {
  readTranscriptJsonlLines,
  resolveTranscriptPathInLogsDir,
} from '../backend/transcript-fallback.mjs';
import {
  buildMergedCliCapsuleContext,
  resolveCliLocalSessionMetrics,
} from '../cli-statusline.mjs';
import { extractModelSteps, MEASUREMENT_VERSION } from '../trajectory-metrics.mjs';
import { backendHarness } from './backend-harness.mjs';
import { i18nStore } from '../src/i18n/index.js';
import {
  formatAgentBadgeText,
  formatAgentLabel,
  resolveScopedConversation,
} from '../src/store/telemetryStore.js';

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

function encodeTimestamp(sec, nanos = 0) {
  return Buffer.concat([encodeFieldVarint(1, sec), ...(nanos ? [encodeFieldVarint(2, nanos)] : [])]);
}

function encodeStepMeta({
  createdSec,
  finishedSec,
  stepIndex,
  originCascadeId = '',
  modelEnumInt = 0,
  inputTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
  thinkingTokens = 0,
  responseTokens = 0,
}) {
  const parts = [encodeFieldBytes(1, encodeTimestamp(createdSec))];
  if (finishedSec) {
    parts.push(encodeFieldBytes(7, encodeTimestamp(finishedSec)));
  }
  if (modelEnumInt || inputTokens || cacheReadTokens || outputTokens) {
    const muParts = [];
    if (modelEnumInt) muParts.push(encodeFieldVarint(1, modelEnumInt));
    if (inputTokens) muParts.push(encodeFieldVarint(2, inputTokens));
    if (outputTokens) muParts.push(encodeFieldVarint(3, outputTokens));
    if (cacheReadTokens) muParts.push(encodeFieldVarint(5, cacheReadTokens));
    muParts.push(encodeFieldVarint(6, 24)); // API_PROVIDER_GOOGLE_GEMINI
    if (thinkingTokens) muParts.push(encodeFieldVarint(9, thinkingTokens));
    if (responseTokens) muParts.push(encodeFieldVarint(10, responseTokens));
    parts.push(encodeFieldBytes(9, Buffer.concat(muParts)));
  }
  const siParts = [encodeFieldVarint(2, stepIndex)];
  if (originCascadeId) {
    siParts.push(encodeFieldBytes(4, originCascadeId));
  }
  parts.push(encodeFieldBytes(20, Buffer.concat(siParts)));
  return Buffer.concat(parts);
}

function encodeUserInputPayload(text) {
  return encodeFieldBytes(19, encodeFieldBytes(2, text));
}

function encodePlannerResponsePayload(text) {
  return encodeFieldBytes(20, encodeFieldBytes(1, text));
}

function encodeGenMeta({
  stepIndex,
  cascadeId,
  responseModel,
  modelDisplayName,
  estimatedTokensUsed = 0,
  maxContextTokens = 256000,
  userMsgTokens = 0,
}) {
  const groups = [];
  if (userMsgTokens > 0) {
    const child = Buffer.concat([
      encodeFieldBytes(1, '0: USER_INPUT'),
      encodeFieldVarint(3, userMsgTokens),
    ]);
    const topGroup = Buffer.concat([
      encodeFieldBytes(1, 'Chat Messages'),
      encodeFieldVarint(2, 7), // TOKEN_TYPE_CHAT_MESSAGES
      encodeFieldVarint(4, userMsgTokens),
      encodeFieldBytes(5, child),
    ]);
    groups.push(encodeFieldBytes(1, topGroup));
  }
  const cwParts = [];
  if (estimatedTokensUsed > 0) cwParts.push(encodeFieldVarint(1, estimatedTokensUsed));
  if (groups.length > 0) cwParts.push(encodeFieldBytes(3, Buffer.concat(groups)));
  if (maxContextTokens > 0) cwParts.push(encodeFieldVarint(4, maxContextTokens));

  const mapCascade = Buffer.concat([
    encodeFieldBytes(1, 'cascade_id'),
    encodeFieldBytes(2, cascadeId),
  ]);
  const chatParts = [
    encodeFieldBytes(9, encodeFieldBytes(10, Buffer.concat(cwParts))),
    encodeFieldBytes(11, encodeTimestamp(1, 0)), // 1s TTFT
    encodeFieldBytes(19, responseModel),
    encodeFieldBytes(20, mapCascade),
    encodeFieldBytes(21, modelDisplayName),
  ];
  return Buffer.concat([
    encodeFieldVarint(2, stepIndex),
    encodeFieldBytes(1, Buffer.concat(chatParts)),
  ]);
}

function encodeSummaryBlob({
  title = '',
  stepCount = 0,
  lastModSec = 0,
  statusInt = 1,
  notFullyIdle = undefined,
  killed = undefined,
  trajectoryType = 0,
  forkParentId = '',
  sideQuestionIds = [],
  sideQuestionTitles = {},
  parentConversationId = '',
  subagentSpec = null,
}) {
  const parts = [];
  if (stepCount > 0) parts.push(encodeFieldVarint(2, stepCount));
  if (lastModSec > 0) parts.push(encodeFieldBytes(3, encodeTimestamp(lastModSec)));
  if (statusInt > 0) parts.push(encodeFieldVarint(5, statusInt));

  const annParts = [];
  if (title) annParts.push(encodeFieldBytes(1, title));
  for (const sqId of sideQuestionIds) {
    annParts.push(encodeFieldBytes(17, sqId));
  }
  for (const [k, v] of Object.entries(sideQuestionTitles)) {
    annParts.push(
      encodeFieldBytes(18, Buffer.concat([encodeFieldBytes(1, k), encodeFieldBytes(2, v)]))
    );
  }
  if (annParts.length > 0) parts.push(encodeFieldBytes(15, Buffer.concat(annParts)));

  if (parentConversationId || subagentSpec) {
    const tmParts = [];
    if (parentConversationId) tmParts.push(encodeFieldBytes(5, parentConversationId));
    if (subagentSpec) {
      const specParts = [];
      if (subagentSpec.typeName) specParts.push(encodeFieldBytes(1, subagentSpec.typeName));
      if (subagentSpec.role) specParts.push(encodeFieldBytes(2, subagentSpec.role));
      tmParts.push(encodeFieldBytes(8, Buffer.concat(specParts)));
    }
    parts.push(encodeFieldBytes(17, Buffer.concat(tmParts)));
  }

  if (notFullyIdle !== undefined) parts.push(encodeFieldVarint(21, notFullyIdle ? 1 : 0));
  if (trajectoryType > 0) parts.push(encodeFieldVarint(22, trajectoryType));
  if (killed !== undefined) parts.push(encodeFieldVarint(23, killed ? 1 : 0));
  if (forkParentId) parts.push(encodeFieldBytes(24, forkParentId));
  return Buffer.concat(parts);
}

test('Hybrid SQLite+WAL mode skips trajectory RPCs for local DBs, falls back to RPC when DB is absent, deduplicates cloned Side Question steps, protects mainline context, and renders zh/en badges', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-hybrid-sqlite-'));

  const mainCid = '11111111-1111-4111-8111-111111111111';
  const subCid = '22222222-2222-4222-8222-222222222222';
  const sideCid = '33333333-3333-4333-8333-333333333333';
  const emptySideCid = '44444444-4444-4444-8444-444444444444';
  const rpcOnlyCid = '55555555-5555-4555-8555-555555555555';

  // Use promo-period timestamp: 2026-11-18T00:00:00Z = 1794960000
  const baseSec = Math.floor(Date.parse('2026-11-18T00:00:00Z') / 1000);
  const rpcCalls = [];

  const mockLsServer = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
      const method = req.url.split('/').pop();
      const body = rawBody ? JSON.parse(rawBody) : {};
      rpcCalls.push({ method, cascadeId: body.cascadeId || '' });

      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetUserStatus') {
        res.end(JSON.stringify({ userStatus: { email: 'dev@example.com' } }));
        return;
      }
      if (method === 'RetrieveUserQuotaSummary') {
        res.end(JSON.stringify({ response: { groups: [] } }));
        return;
      }
      if (method === 'GetCascadeTrajectory' && body.cascadeId === rpcOnlyCid) {
        res.end(
          JSON.stringify({
            numTotalSteps: 2,
            trajectory: {
              steps: [
                {
                  // Cloned step from mainCid over RPC — must ALSO be stripped by filterClonedTrajectorySteps!
                  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                  status: 'CORTEX_STEP_STATUS_DONE',
                  metadata: {
                    createdAt: new Date((baseSec + 50) * 1000).toISOString(),
                    finishedGeneratingAt: new Date((baseSec + 54) * 1000).toISOString(),
                    sourceTrajectoryStepInfo: { stepIndex: 0, cascadeId: mainCid },
                    modelUsage: {
                      model: 'MODEL_PLACEHOLDER_M429',
                      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                      inputTokens: '5000000',
                      cacheReadTokens: '0',
                      outputTokens: '0',
                    },
                  },
                },
                {
                  type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                  status: 'CORTEX_STEP_STATUS_DONE',
                  metadata: {
                    createdAt: new Date((baseSec + 100) * 1000).toISOString(),
                    finishedGeneratingAt: new Date((baseSec + 102) * 1000).toISOString(),
                    sourceTrajectoryStepInfo: { stepIndex: 1, cascadeId: rpcOnlyCid },
                    modelUsage: {
                      model: 'MODEL_PLACEHOLDER_M320', // gemini-3.8-flash-low: $0.30/M input
                      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                      inputTokens: '1000000',
                      cacheReadTokens: '0',
                      outputTokens: '0',
                    },
                  },
                },
              ],
            },
          })
        );
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ error: `unexpected RPC ${method}` }));
    });
  });

  await new Promise((resolve) => mockLsServer.listen(0, '127.0.0.1', resolve));
  const lsPort = mockLsServer.address().port;

  try {
    const agyDir = join(tempRoot, 'antigravity');
    const convDir = join(agyDir, 'conversations');
    mkdirSync(convDir, { recursive: true });

    // 1. Build conversation_summaries.db in WAL mode
    const sumDbPath = join(agyDir, 'conversation_summaries.db');
    const sumDb = new DatabaseSync(sumDbPath);
    sumDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        status TEXT,
        source TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        step_count INTEGER,
        last_modified_time TEXT,
        app_data_dir TEXT,
        raw_summary BLOB
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT,
        parent_id TEXT
      );
    `);

    const insSum = sumDb.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, status, parent_conversation_id, step_count, last_modified_time, app_data_dir, raw_summary
      ) VALUES (?, ?, ?, ?, ?, ?, 'antigravity', ?)
    `);

    insSum.run(
      mainCid,
      'Main Architecture Task',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      2,
      '2026-11-18T00:01:35Z',
      encodeSummaryBlob({
        title: 'Main Architecture Task',
        stepCount: 2,
        lastModSec: baseSec + 95,
        sideQuestionIds: [sideCid, emptySideCid],
        sideQuestionTitles: { [sideCid]: '为什么用 WAL 模式？' },
      })
    );
    insSum.run(
      subCid,
      'SQLite Researcher',
      'CASCADE_RUN_STATUS_IDLE',
      mainCid,
      2,
      '2026-11-18T00:01:10Z',
      encodeSummaryBlob({
        title: 'SQLite Researcher',
        stepCount: 2,
        lastModSec: baseSec + 70,
        parentConversationId: mainCid,
        subagentSpec: { typeName: 'research', role: 'SQLite Researcher' },
      })
    );
    insSum.run(
      sideCid,
      '',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      4,
      '2026-11-18T00:02:00Z',
      encodeSummaryBlob({
        stepCount: 4,
        lastModSec: baseSec + 120,
        trajectoryType: 22,
        forkParentId: mainCid,
      })
    );
    insSum.run(
      emptySideCid,
      '',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      2,
      '2026-11-18T00:01:30Z',
      encodeSummaryBlob({
        stepCount: 2,
        lastModSec: baseSec + 90,
        trajectoryType: 22,
        forkParentId: mainCid,
      })
    );
    // rpcOnlyCid is present in summaries, but has NO local .db file -> must fall back to GetCascadeTrajectory RPC!
    insSum.run(
      rpcOnlyCid,
      'Remote WSL Session',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      1,
      '2026-11-18T00:00:30Z',
      encodeSummaryBlob({
        title: 'Remote WSL Session',
        stepCount: 1,
        lastModSec: baseSec + 30,
      })
    );
    sumDb.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run(sideCid, mainCid);
    sumDb.close();

    const initConvDb = (cid, trajectoryType = 1) => {
      const db = new DatabaseSync(join(convDir, `${cid}.db`));
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, 1)').run(cid, cid, trajectoryType);
      return db;
    };

    // 2. Main conversation DB: 1 USER_INPUT ("设计混合 SQLite 读取") + 1 Carbon High response ($12.10, context 120k/256k)
    const mainDb = initConvDb(mainCid, 1);
    mainDb
      .prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)')
      .run(
        encodeStepMeta({ createdSec: baseSec + 1, stepIndex: 0, originCascadeId: mainCid }),
        encodeUserInputPayload('设计混合 SQLite 读取')
      );
    mainDb
      .prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 50,
          finishedSec: baseSec + 54,
          stepIndex: 1,
          originCascadeId: mainCid,
          modelEnumInt: 1429, // MODEL_PLACEHOLDER_M429 -> Carbon High ($2 + $0.1 + $10 = $12.10)
          inputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 1_000_000,
          thinkingTokens: 400_000,
          responseTokens: 600_000,
        }),
        encodePlannerResponsePayload('这是混合架构方案。')
      );
    mainDb
      .prepare('INSERT INTO gen_metadata VALUES (0, ?)')
      .run(
        encodeGenMeta({
          stepIndex: 1,
          cascadeId: mainCid,
          responseModel: 'gemini-4-carbon-high',
          modelDisplayName: 'Gemini 4 Carbon (High)',
          estimatedTokensUsed: 120_000,
          maxContextTokens: 256_000,
          userMsgTokens: 120_000,
        })
      );
    mainDb.close();

    // 3. Regular subagent DB: 1 Flash 3.8 Low step ($0.30)
    const subDb = initConvDb(subCid, 1);
    subDb
      .prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)')
      .run(
        encodeStepMeta({ createdSec: baseSec + 10, stepIndex: 0, originCascadeId: subCid }),
        encodeUserInputPayload('调研 SQLite WAL')
      );
    subDb
      .prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 11,
          finishedSec: baseSec + 13,
          stepIndex: 1,
          originCascadeId: subCid,
          modelEnumInt: 1320, // MODEL_PLACEHOLDER_M320 -> $0.30/1M input
          inputTokens: 1_000_000,
        }),
        encodePlannerResponsePayload('WAL 调研完毕')
      );
    subDb.close();

    // 4. Side Question DB (trajectory_type = 22):
    // Contains 2 CLONED parent steps from mainCid ($12.10) + 1 own USER_INPUT + 1 own Flash 3.8 High step ($0.75)
    // Context watermark in Side Question is tiny (15k) and later than mainCid — must NOT overwrite mainCid's context!
    const sideDb = initConvDb(sideCid, 22);
    sideDb
      .prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)')
      .run(
        encodeStepMeta({ createdSec: baseSec + 1, stepIndex: 0, originCascadeId: mainCid }),
        encodeUserInputPayload('设计混合 SQLite 读取')
      );
    sideDb
      .prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 50,
          finishedSec: baseSec + 54,
          stepIndex: 1,
          originCascadeId: mainCid, // CLONED FROM PARENT! Must be filtered out!
          modelEnumInt: 1429,
          inputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          outputTokens: 1_000_000,
        }),
        encodePlannerResponsePayload('克隆的父回复')
      );
    sideDb
      .prepare('INSERT INTO steps VALUES (2, 14, 3, ?, ?)')
      .run(
        encodeStepMeta({ createdSec: baseSec + 80, stepIndex: 2, originCascadeId: sideCid }),
        encodeUserInputPayload('顺便问下为什么用 WAL？')
      );
    sideDb
      .prepare('INSERT INTO steps VALUES (3, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 81,
          finishedSec: baseSec + 83,
          stepIndex: 3,
          originCascadeId: sideCid,
          modelEnumInt: 1318, // MODEL_PLACEHOLDER_M318 -> $0.75/1M input
          inputTokens: 1_000_000,
        }),
        encodePlannerResponsePayload('因为只读不阻塞 checkpoint。')
      );
    sideDb
      .prepare('INSERT INTO gen_metadata VALUES (0, ?)')
      .run(
        encodeGenMeta({
          stepIndex: 1,
          cascadeId: mainCid, // Cloned gen_metadata from parent!
          responseModel: 'gemini-4-carbon-high',
          modelDisplayName: 'Gemini 4 Carbon (High)',
          estimatedTokensUsed: 120_000,
          maxContextTokens: 256_000,
          userMsgTokens: 120_000,
        })
      );
    sideDb
      .prepare('INSERT INTO gen_metadata VALUES (1, ?)')
      .run(
        encodeGenMeta({
          stepIndex: 3,
          cascadeId: sideCid,
          responseModel: 'gemini-3.8-flash-high',
          modelDisplayName: 'Gemini 3.8 Flash (High)',
          estimatedTokensUsed: 15_000,
          maxContextTokens: 256_000,
          userMsgTokens: 15_000,
        })
      );
    sideDb.close();

    // 5. Empty Side Question DB: only cloned parent steps, 0 own steps -> must be hidden!
    const emptySideDb = initConvDb(emptySideCid, 22);
    emptySideDb
      .prepare('INSERT INTO steps VALUES (0, 15, 3, ?, ?)')
      .run(
        encodeStepMeta({
          createdSec: baseSec + 2,
          finishedSec: baseSec + 6,
          stepIndex: 1,
          originCascadeId: mainCid,
          modelEnumInt: 1429,
          inputTokens: 1_000_000,
        }),
        null
      );
    emptySideDb.close();

    const execFileAsync = promisify(execFile);
    const builderUrl = new URL('../backend/telemetry-builder.mjs', import.meta.url).href;
    const { stdout: rawJson } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { buildTelemetryPayload } = await import(${JSON.stringify(builderUrl)});
         const p = await buildTelemetryPayload(${JSON.stringify(mainCid)}, false, { range: 'all' });
         process.stdout.write(JSON.stringify(p));`,
      ],
      {
        env: {
          ...process.env,
          ANTIGRAVITY_GEMINI_DIR: tempRoot,
          ANTIGRAVITY_APP_DATA_DIR: '',
          USAGE_MONITOR_APP_DATA_DIR: '',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
          USAGE_MONITOR_DATA_DIR: join(tempRoot, 'sidecar-data'),
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
        },
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }
    );

    const payload = JSON.parse(rawJson);

    // A. Verify RPC calls: ZERO GetAllCascadeTrajectories, ZERO GetCascadeTrajectory for local SQLite DBs,
    //    and exactly ONE GetCascadeTrajectory fallback for rpcOnlyCid!
    assert.equal(
      rpcCalls.some((c) => c.method === 'GetAllCascadeTrajectories'),
      false,
      'local conversation_summaries.db must eliminate GetAllCascadeTrajectories RPC'
    );
    const trajRpcTargets = rpcCalls
      .filter((c) => c.method === 'GetCascadeTrajectory')
      .map((c) => c.cascadeId);
    assert.deepEqual(
      trajRpcTargets,
      [rpcOnlyCid],
      'only conversation missing local .db falls back to GetCascadeTrajectory RPC'
    );

    // B. Top-level conversations list contains ONLY mainCid and rpcOnlyCid (no orphan/empty side questions or subagents)
    assert.deepEqual(
      payload.conversations.map((c) => c.cascadeId).sort(),
      [mainCid, rpcOnlyCid].sort()
    );

    // C. Verify Turn Rail prompt decoded directly from SQLite USER_INPUT step_payload
    const mainUnit = payload.activeConversation.agents.find((a) => a.isMain);
    assert.ok(mainUnit);
    assert.equal(payload.activeConversation.recentSteps[0].turnPrompt, '设计混合 SQLite 读取');

    // D. Verify agents under mainCid: [main, subagent #1, side question #1] (emptySideCid hidden!)
    const agents = payload.activeConversation.agents;
    assert.equal(agents.length, 3);
    assert.equal(agents[1].badgeText, '子1');
    assert.equal(Boolean(agents[1].isSideQuestion), false);
    assert.equal(agents[2].badgeText, '旁1');
    assert.equal(agents[2].isSideQuestion, true);
    assert.equal(agents[2].sideIndex, 1);
    assert.equal(agents[2].role, '为什么用 WAL 模式？');
    assert.equal(agents[2].stepCount, 1, 'cloned parent steps must be stripped from Side Question');
    assert.equal(agents[2].sessionCostUsd, 0.75, 'Side Question bills ONLY its own step ($0.75), never parent ($12.10)');

    // E. Verify total session & account costs have ZERO double-counting:
    // Session (main $12.10 + sub $0.30 + sideQ $0.75) = $13.15
    // Account (session $13.15 + rpcOnlyCid $0.30) = $13.45
    assert.equal(payload.activeConversation.aggregated.sessionCostUsd, 13.15);
    assert.equal(payload.consumption.account.costUsd, 13.45);
    assert.equal(payload.activeConversation.aggregated.role, '主代理 + 1 子代理 + 1 旁问');

    // F. Verify mainline context watermark protection (backend aggregated + frontend auto-follow)
    // Main agent has 3_000_000 tokens (1M in + 1M cache + 1M out), Side Question has 15_000/1_000_000
    assert.equal(payload.activeConversation.aggregated.activeAgentId, 'main');
    assert.equal(payload.activeConversation.aggregated.context.totalTokens, mainUnit.context.totalTokens);

    const scopedAuto = resolveScopedConversation(payload, 'all', 'auto', true);
    assert.equal(scopedAuto.ctxAgent.agentId, 'main', 'auto context inspector locks onto mainline agent');
    const scopedExplicitSide = resolveScopedConversation(payload, 'all', sideCid, false);
    assert.equal(scopedExplicitSide.ctxAgent.agentId, sideCid, 'explicitly selecting Side Question pill still inspects it');

    // G. Verify zh-CN & en-US badge and label formatting
    const prevLocale = i18nStore.getState().locale;
    try {
      i18nStore.setState({ locale: 'zh-CN', hostLocale: 'zh-CN' });
      assert.equal(formatAgentBadgeText(agents[2]), '旁1');
      assert.equal(formatAgentLabel(agents[2]), '旁路提问 #1 · 为什么用 WAL 模式？');

      i18nStore.setState({ locale: 'en-US', hostLocale: 'en-US' });
      assert.equal(formatAgentBadgeText(agents[1]), 'S1');
      assert.equal(formatAgentBadgeText(agents[2]), 'Q1');
      assert.equal(formatAgentLabel(agents[2]), 'Side Question #1 · 为什么用 WAL 模式？');
    } finally {
      i18nStore.setState({ locale: prevLocale });
    }
  } finally {
    await new Promise((resolve) => mockLsServer.close(resolve));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('persistTrajectoryCacheIfNeeded throttles RUNNING disk writes to 30s and flushes immediately on IDLE or cache rebuild', () => {
  let now = 1_000_000;
  const scheduled = new Map();
  const h = backendHarness({
    cache: { live: { title: 'Cached session', steps: [] } },
    clock: () => now,
    timerApi: {
      setTimeout(_callback, delay) {
        const id = Symbol();
        scheduled.set(id, delay);
        return id;
      },
      clearTimeout(id) {
        scheduled.delete(id);
      },
    },
  });

  // 1st save (lastSavedAtMs === 0) flushes immediately even while running
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: true, allowThrottleInTest: true });
  assert.equal(h.state.saves.length, 1);
  assert.equal(h.hasPendingTrajectoryCacheSave(), false);

  // Subsequent saves within 30s window while RUNNING are throttled in memory
  now += 2_000;
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: true, allowThrottleInTest: true });
  now += 2_000;
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: true, allowThrottleInTest: true });
  assert.equal(h.state.saves.length, 1, '2s polling during RUNNING must not rewrite disk every tick');
  assert.equal(h.hasPendingTrajectoryCacheSave(), true);
  assert.deepEqual([...scheduled.values()], [28_000]);

  // Transitioning to IDLE flushes immediately and clears pending timer
  now += 2_000;
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: false, allowThrottleInTest: true });
  assert.equal(h.state.saves.length, 2, 'transition to IDLE flushes immediately');
  assert.equal(h.hasPendingTrajectoryCacheSave(), false);
  assert.equal(scheduled.size, 0);

  // Re-arming throttle then calling executeRebuildCacheAction cancels timer cleanly
  now += 2_000;
  h.persistTrajectoryCacheIfNeeded({ hasRunningSessions: true, allowThrottleInTest: true });
  assert.equal(scheduled.size, 1);
  h.state.cacheWriteError = new Error('Disk unavailable');
  assert.equal(h.executeRebuildCacheAction().status, 500);
  assert.equal(h.getCachedTrajectory('live').title, 'Cached session');
  assert.equal(h.hasPendingTrajectoryCacheSave(), true);
  assert.equal(scheduled.size, 1);

  h.state.cacheWriteError = null;
  const rebuildRes = h.executeRebuildCacheAction();
  assert.equal(rebuildRes.ok, true);
  assert.equal(scheduled.size, 0);
  assert.equal(h.hasPendingTrajectoryCacheSave(), false);
  assert.equal(h.listCachedTrajectoryEntries().length, 0);
  assert.deepEqual(h.state.saves.at(-1).data, {});
});

test('SQLite trajectory reader scans backwards past trailing plannerConfig-only gen_metadata rows to preserve pre-compaction tokenBreakdown', (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-compact-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const dbPath = join(tempRoot, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(cid, cid);
  db.prepare('INSERT INTO steps VALUES (0, 15, 3, ?, NULL)').run(
    encodeStepMeta({
      createdSec: 1794960010,
      finishedSec: 1794960014,
      stepIndex: 0,
      originCascadeId: cid,
      modelEnumInt: 1429,
      inputTokens: 10000,
      cacheReadTokens: 110000,
      outputTokens: 500,
    })
  );
  // Step 1: CHECKPOINT compaction step (step_type = 23)
  db.prepare('INSERT INTO steps VALUES (1, 23, 3, ?, NULL)').run(
    encodeStepMeta({
      createdSec: 1794960020,
      finishedSec: 1794960024,
      stepIndex: 1,
      originCascadeId: cid,
      modelEnumInt: 1429,
      inputTokens: 10000,
      cacheReadTokens: 110000,
      outputTokens: 2400,
      thinkingTokens: 400,
      responseTokens: 2000,
    })
  );

  // gen_metadata[0] has the full tokenBreakdown, followed by 3 plannerConfig-only records [1..3]
  db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
    encodeGenMeta({
      stepIndex: 0,
      cascadeId: cid,
      responseModel: 'gemini-4-carbon-high',
      modelDisplayName: 'Gemini 4 Carbon (High)',
      estimatedTokensUsed: 120_000,
      maxContextTokens: 384_000,
      userMsgTokens: 120_000,
    })
  );
  const plannerOnlyBlob = encodeFieldBytes(3, encodeFieldBytes(28, 'gemini-4-carbon-high'));
  db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(plannerOnlyBlob);
  db.prepare('INSERT INTO gen_metadata VALUES (2, ?)').run(plannerOnlyBlob);
  db.prepare('INSERT INTO gen_metadata VALUES (3, ?)').run(plannerOnlyBlob);
  db.close();

  const res = readLocalSqliteTrajectory(dbPath, { cascadeId: cid });
  assert.ok(res);
  assert.equal(res.steps.length, 2);
  assert.equal(res.steps[1].type, 'CORTEX_STEP_TYPE_CHECKPOINT');
  const gm0 = res.generatorMetadata.find((g) => g.stepIndices.includes(0));
  assert.ok(
    gm0?.chatModel?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown?.groups?.length > 0,
    'must decode tokenBreakdown on gen_metadata[0] even with 3 trailing plannerConfig-only records'
  );
});

test('computeSqliteWalSig ignores zero-byte .db-wal mtime churn while detecting non-empty WAL writes', (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-empty-wal-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const dbPath = join(tempRoot, 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111.db');
  const walPath = `${dbPath}-wal`;
  writeFileSync(dbPath, Buffer.from('sqlite-main-placeholder'));
  const baseSec = 1_795_000_000;
  utimesSync(dbPath, baseSec, baseSec);

  const sigNoWal = computeSqliteWalSig(dbPath);
  assert.equal(sigNoWal.exists, true);
  assert.ok(sigNoWal.sig.endsWith('|0:0'), `expected |0:0 suffix, got ${sigNoWal.sig}`);

  // Creating and touching a 0-byte .db-wal (e.g. SQLite WAL open/close or host LRU eviction)
  // must NOT change sig or mtimeMs.
  writeFileSync(walPath, Buffer.alloc(0));
  utimesSync(walPath, baseSec + 120, baseSec + 120);
  const sigEmptyWal1 = computeSqliteWalSig(dbPath);
  assert.deepEqual(sigEmptyWal1, sigNoWal);

  utimesSync(walPath, baseSec + 360, baseSec + 360);
  const sigEmptyWal2 = computeSqliteWalSig(dbPath);
  assert.deepEqual(sigEmptyWal2, sigNoWal);

  // Real uncheckpointed WAL write (size > 0) MUST change sig and advance mtimeMs.
  writeFileSync(walPath, Buffer.alloc(4096, 1));
  utimesSync(walPath, baseSec + 500, baseSec + 500);
  const sigNonEmptyWal = computeSqliteWalSig(dbPath);
  assert.notEqual(sigNonEmptyWal.sig, sigNoWal.sig);
  assert.ok(sigNonEmptyWal.mtimeMs > sigNoWal.mtimeMs);
  assert.ok(sigNonEmptyWal.sig.endsWith(':4096'));

  // Truncating the WAL back to 0 bytes converges back to the canonical |0:0 signature.
  truncateSync(walPath, 0);
  utimesSync(walPath, baseSec + 900, baseSec + 900);
  const sigTruncatedWal = computeSqliteWalSig(dbPath);
  assert.deepEqual(sigTruncatedWal, sigNoWal);
});

test('legacy pre-PR#38 empty-WAL sqlite cache signatures migrate in-place without re-reading SQLite', async (t) => {
  const { normalizeEmptyWalSqliteSig } = await import('../backend/local-scanner.mjs');

  assert.equal(
    normalizeEmptyWalSqliteSig('v10-model-identity:sqlite:12:2026-11-22T10:00:00Z:1795400000:50000|1795412345:0'),
    'v10-model-identity:sqlite:12:2026-11-22T10:00:00Z:1795400000:50000|0:0'
  );
  assert.equal(
    normalizeEmptyWalSqliteSig('v10-model-identity:sqlite:12:2026-11-22T10:00:00Z:1795400000:50000|1795412345:4096'),
    'v10-model-identity:sqlite:12:2026-11-22T10:00:00Z:1795400000:50000|1795412345:4096',
    'non-empty WAL signature must NOT be collapsed'
  );

  // End-to-end verification in isolated subprocess: pre-seed trajectory_usage_cache.json with legacy |<walMtime>:0
  // signature for a real .db + 0-byte .db-wal, verify enumerateAndSyncConversations does NOT re-read SQLite
  // (keeping sentinel step marker intact) and normalizes cached signature to |0:0.
  let sqliteMod = null;
  try {
    sqliteMod = await import('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-smooth-upgrade-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const geminiDir = join(tempRoot, '.gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  const dataDir = join(geminiDir, 'antigravity', 'sidecar_data', 'agy-monitor', 'panel', 'data');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const cid = '99999999-9999-4999-8999-999999999999';
  const dbPath = join(convDir, `${cid}.db`);
  const walPath = `${dbPath}-wal`;
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(cid, cid);
  db.close();

  const baseSec = 1_795_000_000;
  writeFileSync(walPath, Buffer.alloc(0));
  utimesSync(dbPath, baseSec, baseSec);
  utimesSync(walPath, baseSec + 120, baseSec + 120);

  const curSig = computeSqliteWalSig(dbPath);
  assert.ok(curSig.sig.endsWith('|0:0'));
  const legacyDiskSig = curSig.sig.replace(/\|0:0$/, `|${(baseSec + 120) * 1000}:0`);
  const legacyFullSig = `v10-model-identity:sqlite:1::${legacyDiskSig}`;

  // Write a sentinel cached step so if SQLite were re-read (empty steps table), the sentinel would vanish!
  const cacheFile = join(dataDir, 'trajectory_usage_cache.json');
  writeFileSync(
    cacheFile,
    JSON.stringify({
      [cid]: {
        title: 'Pre-PR38 Cached Session',
        signature: legacyFullSig,
        lastModifiedMs: baseSec * 1000,
        diskMtimeMs: baseSec * 1000,
        wasRunning: false,
        offlineSqliteTelemetry: true,
        contextLimitTelemetry: true,
        contextGroupsTelemetry: 2,
        turnRailTelemetry: true,
        anomalyTelemetry: true,
        subagentRefs: [],
        steps: [
          {
            stepIndex: 0,
            turnIndex: 1,
            model: 'MODEL_PLACEHOLDER_M429',
            responseModel: 'gemini-4-carbon-high',
            inputTokens: 1234,
            cacheReadTokens: 0,
            outputTokens: 567,
            thinkingTokens: 0,
            responseTokens: 567,
            createdAtMs: baseSec * 1000,
            completedAtMs: (baseSec + 2) * 1000,
            measurementVersion: MEASUREMENT_VERSION,
            isComplete: true,
            totalDurationSec: 2,
            nativeTtftSec: 0.5,
            totalTokPerSec: 378,
            speedSampleEligible: true,
            contextBreakdown: { toolResultsTokens: 0 },
          },
        ],
      },
    }),
    'utf8'
  );

  const execFileAsync = promisify(execFile);
  const scannerUrl = new URL('../backend/local-scanner.mjs', import.meta.url).href;
  const configUrl = new URL('../backend/config.mjs', import.meta.url).href;
  const script = `
    import { existsSync } from 'node:fs';
    import { enumerateAndSyncConversations } from ${JSON.stringify(scannerUrl)};
    import { CACHE_FILE, TRAJECTORY_DB_FILE, flushTrajectoryCacheNow, getCachedTrajectory } from ${JSON.stringify(configUrl)};
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    await enumerateAndSyncConversations({ summariesObj: {}, requestedConvId: '' });
    const entry = getCachedTrajectory(${JSON.stringify(cid)});
    flushTrajectoryCacheNow();
    const db = new DatabaseSync(TRAJECTORY_DB_FILE, { readOnly: true });
    const row = db.prepare('SELECT meta_json FROM conversations WHERE lower_id = ?').get(${JSON.stringify(cid.toLowerCase())});
    db.close();
    const onDiskMeta = row?.meta_json ? JSON.parse(row.meta_json) : {};
    console.log(JSON.stringify({
      memSig: entry?.signature || '',
      diskSig: onDiskMeta?.signature || '',
      migratedBakExists: existsSync(CACHE_FILE + '.bak'),
      stepCount: entry?.steps?.length || 0,
      firstInput: entry?.steps?.[0]?.inputTokens || 0,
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
  });
  const out = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(out.migratedBakExists, true, 'legacy JSON cache automatically migrated and archived to .bak');
  assert.equal(out.stepCount, 1, 'cached sentinel step preserved (SQLite was NOT re-read)');
  assert.equal(out.firstInput, 1234, 'cached usage preserved intact');
  assert.ok(out.memSig.endsWith('|0:0'), `in-memory signature normalized to |0:0: ${out.memSig}`);
  assert.ok(out.diskSig.endsWith('|0:0'), `persisted signature normalized to |0:0: ${out.diskSig}`);
});

test('readLocalImageDimensionsFromUri and readLocalSqliteTrajectory decode PNG/JPEG/WebP headers and step_type 132 GenerateImage protobuf (140.2.6)', (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempDir = mkdtempSync(join(tmpdir(), 'agy-imggen-sqlite-'));
  t.after(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore Windows WAL cleanup lock
    }
  });

  // 1. Minimal valid PNG header (1200x896)
  const pngPath = join(tempDir, 'cat_1k.png');
  const pngBuf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBuf, 0);
  pngBuf.writeUInt32BE(13, 8);
  pngBuf.write('IHDR', 12, 'ascii');
  pngBuf.writeUInt32BE(1200, 16);
  pngBuf.writeUInt32BE(896, 20);
  writeFileSync(pngPath, pngBuf);

  // 2. Minimal valid JPEG SOF2 header (2048x1536) after APP0 segment
  const jpgPath = join(tempDir, 'scene_2k.jpg');
  const jpgBuf = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 (len 4)
    0xff, 0xc2, 0x00, 0x0b, 0x08, 0x06, 0x00, 0x08, 0x00, 0x01, 0x01, 0x11, 0x00, // SOF2: height=1536 (0x0600), width=2048 (0x0800)
    0xff, 0xd9,
  ]);
  writeFileSync(jpgPath, jpgBuf);

  // 3. Minimal valid WebP VP8X header (4096x3072 -> minus-one LE24: 4095=0x000fff, 3071=0x000bff)
  const webpPath = join(tempDir, 'poster_4k.webp');
  const webpBuf = Buffer.alloc(30);
  webpBuf.write('RIFF', 0, 'ascii');
  webpBuf.writeUInt32LE(22, 4);
  webpBuf.write('WEBP', 8, 'ascii');
  webpBuf.write('VP8X', 12, 'ascii');
  webpBuf.writeUInt32LE(10, 16);
  webpBuf[24] = 0xff;
  webpBuf[25] = 0x0f;
  webpBuf[26] = 0x00;
  webpBuf[27] = 0xff;
  webpBuf[28] = 0x0b;
  webpBuf[29] = 0x00;
  writeFileSync(webpPath, webpBuf);

  const toFileUri = (p) => `file:///${p.replace(/\\/g, '/').replace(/^\/+/, '')}`;
  assert.deepEqual(readLocalImageDimensionsFromUri(toFileUri(pngPath)), { width: 1200, height: 896 });
  assert.deepEqual(readLocalImageDimensionsFromUri(toFileUri(jpgPath)), { width: 2048, height: 1536 });
  assert.deepEqual(readLocalImageDimensionsFromUri(toFileUri(webpPath)), { width: 4096, height: 3072 });

  // 4. SQLite trajectory with step_type=132 (GENERIC tool step, toolCall.name='generate_image', payload 140.2.6)
  const cid = 'd369e740-1f52-4f06-90a3-2f88bc623e2e';
  const dbPath = join(tempDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(cid, cid);

  const baseSec = Math.floor(Date.parse('2026-11-24T01:50:21Z') / 1000);
  const toolCallBytes = Buffer.concat([
    encodeFieldBytes(1, 'call_img_1'),
    encodeFieldBytes(2, 'generate_image'),
    encodeFieldBytes(3, JSON.stringify({ Prompt: '2K mountain sunrise', AspectRatio: '4:3' })),
  ]);
  const metaBytes = Buffer.concat([
    encodeFieldBytes(1, encodeTimestamp(baseSec, 217_000_000)), // createdAt
    encodeFieldBytes(4, toolCallBytes), // toolCall
    encodeFieldBytes(7, encodeTimestamp(baseSec, 337_000_000)), // finishedGeneratingAt (0.12s!)
    encodeFieldBytes(8, encodeTimestamp(baseSec + 63, 127_000_000)), // completedAt (~62.785s!)
    encodeFieldBytes(20, Buffer.concat([encodeFieldVarint(2, 2), encodeFieldBytes(4, cid)])),
    encodeFieldBytes(32, encodeTimestamp(baseSec, 342_000_000)), // startedAt
  ]);

  const genImgProto = Buffer.concat([
    encodeFieldBytes(1, '2K mountain sunrise'),
    encodeFieldBytes(3, '4:3'),
    encodeFieldBytes(4, toFileUri(jpgPath)),
    encodeFieldVarint(5, jpgBuf.length),
    encodeFieldBytes(6, 'gemini-3.1-flash-image'),
    encodeFieldBytes(8, 'scene_2k'),
  ]);
  const anyProto = Buffer.concat([
    encodeFieldBytes(1, 'type.googleapis.com/exa.cortex.core.tools.GenerateImage'),
    encodeFieldBytes(2, genImgProto),
  ]);
  const stepPayload140 = encodeFieldBytes(140, encodeFieldBytes(2, encodeFieldBytes(6, anyProto)));

  db.prepare('INSERT INTO steps VALUES (2, 132, 3, ?, ?)').run(metaBytes, stepPayload140);
  db.close();

  const decoded = readLocalSqliteTrajectory(dbPath, { cascadeId: cid });
  assert.ok(decoded);
  assert.equal(decoded.steps.length, 1);
  assert.equal(decoded.steps[0].type, 'CORTEX_STEP_TYPE_GENERATE_IMAGE');
  assert.equal(decoded.steps[0].generateImage.modelName, 'gemini-3.1-flash-image');
  assert.equal(decoded.steps[0].generateImage.width, 2048);
  assert.equal(decoded.steps[0].generateImage.height, 1536);

  // Extract model steps -> 2048x1536 hits 2K tier -> 1680 output tokens and 62.785s duration!
  const modelSteps = extractModelSteps(decoded.steps, decoded.generatorMetadata);
  assert.equal(modelSteps.length, 1);
  assert.equal(modelSteps[0].isImageGenStep, true);
  assert.equal(modelSteps[0].modelKey, 'gemini-3.1-flash-image');
  assert.equal(modelSteps[0].outputTokens, 1680);
  assert.equal(modelSteps[0].ttftSec, null);
  assert.ok(Math.abs(modelSteps[0].totalDurationSec - 62.785) < 0.01);
});

test('SQLite header readiness guard skips 0-byte, pre-DDL, 32-byte WAL-header-only, and active rollback-journal DBs without acquiring locks', (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-init-guard-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  // 1. Fresh 0-byte DB (just opened by host, before WAL switch or DDL)
  const zeroDbPath = join(tempRoot, 'zero.db');
  const writerZero = new DatabaseSync(zeroDbPath);
  try {
    let readerCalled = false;
    assert.equal(isSqliteDbReadyForRead(zeroDbPath), false);
    assert.equal(computeSqliteWalSig(zeroDbPath).exists, true);
    const res = withReadOnlySqliteDb(zeroDbPath, () => {
      readerCalled = true;
      return 'unexpected';
    });
    assert.equal(res, null);
    assert.equal(readerCalled, false);

    // Host immediately runs page_size + WAL + schema init without hitting SQLITE_BUSY
    writerZero.exec(`
      PRAGMA page_size = 32768;
      PRAGMA journal_mode = WAL;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER);
      INSERT INTO steps VALUES (0, 14);
    `);

    // Open uncheckpointed WAL DB (pages=1 in main file, committed frames in .db-wal) IS ready
    assert.equal(isSqliteDbReadyForRead(zeroDbPath), true);
    const rowCnt = withReadOnlySqliteDb(zeroDbPath, (db) =>
      db.prepare('SELECT count(*) AS c FROM steps').get()
    );
    assert.equal(rowCnt?.c, 1);
  } finally {
    writerZero.close();
  }

  // After close (WAL checkpointed & removed, pages >= 2 & schemaCookie > 0 in main file), still ready
  assert.equal(isSqliteDbReadyForRead(zeroDbPath), true);

  // 2. 1-page WAL header before any DDL is committed (walSize=0 or 32B WAL header only)
  const preDdlWalPath = join(tempRoot, 'pre-ddl-wal.db');
  const writerPreDdl = new DatabaseSync(preDdlWalPath);
  try {
    writerPreDdl.exec('PRAGMA page_size = 32768; PRAGMA journal_mode = WAL;');
    assert.equal(isSqliteDbReadyForRead(preDdlWalPath), false);
    assert.equal(isSqliteDbReadyForRead(preDdlWalPath, { walStat: { size: 32 } }), false);
    assert.equal(withReadOnlySqliteDb(preDdlWalPath, () => 1), null);
  } finally {
    writerPreDdl.close();
  }

  // 3. Active rollback-journal DDL transaction (non-empty <db>-journal before WAL switch)
  const rollbackDbPath = join(tempRoot, 'rollback-init.db');
  const writerRollback = new DatabaseSync(rollbackDbPath);
  try {
    writerRollback.exec('CREATE TABLE t_seed (x INT);');
    writerRollback.exec('BEGIN IMMEDIATE; CREATE TABLE steps (idx INT); INSERT INTO steps VALUES (1);');
    assert.equal(isSqliteDbReadyForRead(rollbackDbPath), false);
    assert.equal(withReadOnlySqliteDb(rollbackDbPath, () => 1), null);

    // Writer commits and switches to WAL cleanly without lock contention
    writerRollback.exec('COMMIT; PRAGMA journal_mode = WAL;');
    assert.equal(isSqliteDbReadyForRead(rollbackDbPath), true);
    const rbCnt = withReadOnlySqliteDb(rollbackDbPath, (db) =>
      db.prepare('SELECT count(*) AS c FROM steps').get()
    );
    assert.equal(rbCnt?.c, 1);
  } finally {
    writerRollback.close();
  }

  // 4. Oversized transcript_full.jsonl is safely rejected by size guard
  const logsDir = join(tempRoot, 'oversize-logs');
  mkdirSync(logsDir, { recursive: true });
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  writeFileSync(fullPath, '{"step_index":0,"input_tokens":10,"output_tokens":5}\n', 'utf8');
  assert.equal(resolveTranscriptPathInLogsDir(logsDir, { maxFullBytes: 1024 }), fullPath);
  assert.equal(resolveTranscriptPathInLogsDir(logsDir, { maxFullBytes: 16 }), '');
  assert.deepEqual(readTranscriptJsonlLines(fullPath, { maxBytes: 16 }), []);
});

test('Empty-shell .db + encrypted .pb fallback recovers CLI conversation steps, subagents, and live updates from transcript.jsonl even when present in conversation_summaries.db', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-pb-fallback-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const p3Cid = '73384c09-50e3-4434-9b39-f8336aee5909';
  const childCid = '1d0dfb7b-2a04-47b6-bcaf-1eb76aa34e34';
  const orphanPbCid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const probeCid = 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff';
  const summaryOnlyProbeCid = 'aaaaaaaa-bbbb-4ccc-8ddd-222222222222';
  const fullTranscriptProbeCid = 'aaaaaaaa-bbbb-4ccc-8ddd-333333333333';
  const emptyCid = 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111';
  const normalOlderCid = 'bbbbbbbb-1111-4222-8333-cccccccccccc';

  const rpcCalls = [];
  const mockLsServer = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
      const method = req.url.split('/').pop();
      const body = rawBody ? JSON.parse(rawBody) : {};
      rpcCalls.push({ method, cascadeId: body.cascadeId || '' });

      res.setHeader('Content-Type', 'application/json');
      if (method === 'GetUserStatus') {
        res.end(JSON.stringify({ userStatus: { email: 'dev@example.com' } }));
        return;
      }
      if (method === 'RetrieveUserQuotaSummary') {
        res.end(JSON.stringify({ response: { groups: [] } }));
        return;
      }
      if (method === 'GetCascadeTrajectory') {
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 'not_found', message: 'conversation not found in desktop LS' }));
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ error: `unexpected RPC ${method}` }));
    });
  });

  await new Promise((resolve) => mockLsServer.listen(0, '127.0.0.1', resolve));
  const lsPort = mockLsServer.address().port;
  t.after(() => mockLsServer.close());

  const geminiDir = join(tempRoot, '.gemini');
  const cliDir = join(geminiDir, 'antigravity-cli');
  const cliConvDir = join(cliDir, 'conversations');
  const dataDir = join(geminiDir, 'antigravity', 'sidecar_data', 'agy-monitor', 'panel', 'data');
  mkdirSync(cliConvDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // 1. Create CLI conversation_summaries.db with P3 (step_count=35, empty title), child subagent, and an unreadable .pb-only session
  const sumDb = new DatabaseSync(join(cliDir, 'conversation_summaries.db'));
  sumDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      status TEXT,
      source TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      agent_name TEXT,
      not_fully_idle INTEGER,
      killed INTEGER,
      step_count INTEGER,
      last_modified_time TEXT,
      app_data_dir TEXT,
      workspace_uris TEXT,
      raw_summary BLOB
    );
    CREATE TABLE conversations_fts (
      conversation_id TEXT,
      workspace TEXT,
      last_modified_time TEXT,
      chunk_index INTEGER
    );
  `);
  const insSum = sumDb.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, status, source, parent_conversation_id,
      nesting_depth, agent_name, not_fully_idle, killed, step_count, last_modified_time, app_data_dir
    ) VALUES (?, ?, '', 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', ?, ?, '', 0, 0, ?, ?, 'antigravity-cli')
  `);
  insSum.run(p3Cid, '', '', 0, 35, '2026-11-24 15:09:34.2531675+00:00');
  insSum.run(childCid, '', p3Cid, 1, 4, '2026-11-24 15:05:00.0000000+00:00');
  insSum.run(orphanPbCid, 'Legacy Encrypted Only', '', 0, 20, '2026-11-24 15:09:52.0000000+00:00');
  insSum.run(probeCid, '', '', 0, 0, '2026-11-24 15:09:55.0000000+00:00');
  insSum.run(summaryOnlyProbeCid, '', '', 0, 0, '2026-11-24 15:09:56.0000000+00:00');
  insSum.run(fullTranscriptProbeCid, '', '', 0, 0, '2026-11-24 15:09:30.0000000+00:00');
  insSum.run(emptyCid, '', '', 0, 0, '2026-11-24 15:09:50.0000000+00:00');
  const probeWorkspace = 'file:///C:/Users/dev/AppData/Local/Temp/t3-antigravity-setup-LPBHI4';
  const assignWorkspace = sumDb.prepare('UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?');
  assignWorkspace.run(JSON.stringify([probeWorkspace]), probeCid);
  assignWorkspace.run(JSON.stringify(['C:\\Temp\\t3-antigravity-setup-SECOND']), summaryOnlyProbeCid);
  assignWorkspace.run(JSON.stringify(['C:\\Temp\\t3-antigravity-setup-FULL']), fullTranscriptProbeCid);
  const workspace = 'file:///C:/projects/example';
  const addWorkspace = sumDb.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?, -1)');
  addWorkspace.run(orphanPbCid, workspace, '2026-11-24 15:09:52');
  addWorkspace.run(emptyCid, workspace, '2026-11-24 15:09:50');
  addWorkspace.run(p3Cid, workspace, '2026-11-24 15:09:34');
  sumDb.close();

  // 2. Create empty-shell .db (steps=0, gen_metadata=0) + encrypted .pb for P3 and orphanPbCid
  for (const cid of [p3Cid, orphanPbCid, probeCid, emptyCid]) {
    const emptyDbPath = join(cliConvDir, `${cid}.db`);
    const emptyDb = new DatabaseSync(emptyDbPath);
    emptyDb.exec(`
      PRAGMA page_size = 32768;
      PRAGMA journal_mode = WAL;
      CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      PRAGMA user_version = 1;
    `);
    emptyDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 0, 0)').run(cid, cid);
    emptyDb.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', X'')").run();
    emptyDb.close();
  }

  const p3PbPath = join(cliConvDir, `${p3Cid}.pb`);
  const orphanPbPath = join(cliConvDir, `${orphanPbCid}.pb`);
  writeFileSync(p3PbPath, Buffer.alloc(4096, 0xa5));
  writeFileSync(orphanPbPath, Buffer.alloc(2048, 0x5a));

  // Older normal SQLite session to ensure cli-statusline prefers newer .pb session mtime
  const olderDbPath = join(cliConvDir, `${normalOlderCid}.db`);
  const olderDb = new DatabaseSync(olderDbPath);
  olderDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  olderDb
    .prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 15, 3, ?)')
    .run(
      encodeStepMeta({
        createdSec: 1795520000,
        finishedSec: 1795520002,
        stepIndex: 0,
        originCascadeId: normalOlderCid,
        modelEnumInt: 1429,
        inputTokens: 500,
        outputTokens: 50,
      })
    );
  olderDb.close();
  utimesSync(olderDbPath, 1795520002, 1795520002);
  utimesSync(join(cliConvDir, `${orphanPbCid}.db`), 1795532992, 1795532992);
  utimesSync(orphanPbPath, 1795532992, 1795532992);
  utimesSync(join(cliConvDir, `${probeCid}.db`), 1795532995, 1795532995);
  utimesSync(join(cliConvDir, `${emptyCid}.db`), 1795532990, 1795532990);
  utimesSync(join(cliConvDir, `${p3Cid}.db`), 1795532499, 1795532499);
  utimesSync(p3PbPath, 1795532974, 1795532974);

  // 3. Write P3 and child subagent transcript.jsonl files
  const p3LogDir = join(cliDir, 'brain', p3Cid, '.system_generated', 'logs');
  const childLogDir = join(cliDir, 'brain', childCid, '.system_generated', 'logs');
  mkdirSync(p3LogDir, { recursive: true });
  mkdirSync(childLogDir, { recursive: true });

  const p3TranscriptPath = join(p3LogDir, 'transcript.jsonl');
  const p3Lines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-24T15:01:39Z',
      content: '<USER_REQUEST>\nPolyglot P3 八道题离线求解\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T15:01:39Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 16431,
      cache_read_tokens: 0,
      output_tokens: 2476,
      tool_calls: [
        {
          id: 'call_sub_1',
          name: 'invoke_subagent',
          args: { Role: '"Polyglot Verifier"', TypeName: '"research"' },
        },
      ],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      tool_call_id: 'call_sub_1',
      created_at: '2026-11-24T15:02:00Z',
      content: `Created the following subagent:\n{\n  "conversationId": "${childCid}"\n}`,
    }),
    JSON.stringify({
      step_index: 34,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T15:02:05Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 10611,
      cache_read_tokens: 16432,
      output_tokens: 54193,
      content: '已完成全部 8 道题。',
    }),
  ];
  writeFileSync(p3TranscriptPath, p3Lines.join('\n'), 'utf8');

  writeFileSync(
    join(childLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-24T15:02:01Z',
        content: 'Verify edge cases for poker and sgf-parsing.',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T15:02:03Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 4000,
        cache_read_tokens: 0,
        output_tokens: 500,
        content: 'Verified.',
      }),
    ].join('\n'),
    'utf8'
  );

  const fullProbeLogDir = join(cliDir, 'brain', fullTranscriptProbeCid, '.system_generated', 'logs');
  mkdirSync(fullProbeLogDir, { recursive: true });
  writeFileSync(
    join(fullProbeLogDir, 'transcript_full.jsonl'),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-24T15:09:30Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 1200,
      cache_read_tokens: 0,
      output_tokens: 300,
      content: 'Recovered from transcript_full.jsonl',
    }) + '\n',
    'utf8'
  );

  // CLI fallback skips newer empty sessions and still recovers P3 via transcript.jsonl.
  const prevDataDirEnv = process.env.USAGE_MONITOR_DATA_DIR;
  process.env.USAGE_MONITOR_DATA_DIR = dataDir;
  try {
    const resolveMetrics = (stdinData) => resolveCliLocalSessionMetrics({
      cliRoot: cliDir,
      stdinData,
      nowMs: Date.parse('2026-11-24T15:10:00Z'),
    });
    const cliMetrics = resolveMetrics(null);
    assert.equal(cliMetrics.found, true);
    assert.equal(cliMetrics.cascadeId, p3Cid);
    assert.equal(cliMetrics.stepCount, 2);
    assert.equal(cliMetrics.sessionTokens, 16431 + 2476 + 10611 + 16432 + 54193);
    assert.ok(cliMetrics.sessionCost > 0.9, `expected priced Neon cost, got ${cliMetrics.sessionCost}`);
    assert.match(cliMetrics.latestModelHint, /Neon/i);
    assert.equal(resolveMetrics({ cwd: workspace }).cascadeId, p3Cid);
    const prevEnvCid = process.env.ANTIGRAVITY_CONVERSATION_ID;
    process.env.ANTIGRAVITY_CONVERSATION_ID = '99999999-8888-4777-8666-555555555555';
    try {
      assert.equal(
        resolveMetrics({ cwd: workspace }).cascadeId,
        p3Cid,
        'inherited foreign ANTIGRAVITY_CONVERSATION_ID without local .db/.pb falls back to workspace FTS'
      );
    } finally {
      if (prevEnvCid === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
      else process.env.ANTIGRAVITY_CONVERSATION_ID = prevEnvCid;
    }
    const explicitMissing = resolveMetrics({ session_id: '88888888-7777-4666-8555-444444444444', cwd: workspace });
    assert.equal(explicitMissing.found, false, 'explicit missing stdin session_id must not leak another session');
    assert.equal(explicitMissing.cascadeId, '88888888-7777-4666-8555-444444444444');
    const explicitMissingCascade = resolveMetrics({ cascade_id: '77777777-6666-4555-8444-333333333333', cwd: workspace });
    assert.equal(explicitMissingCascade.found, false, 'explicit missing stdin cascade_id must not leak another session');
    assert.equal(explicitMissingCascade.cascadeId, '77777777-6666-4555-8444-333333333333');

    const explicitEmpty = resolveMetrics({ session_id: emptyCid });
    assert.equal(explicitEmpty.cascadeId, emptyCid);
    assert.equal(explicitEmpty.found, false);

    // DB-only empty session cached in emptySigs must pick up a newly created transcript.jsonl immediately.
    const emptyLogDir = join(cliDir, 'brain', emptyCid, '.system_generated', 'logs');
    mkdirSync(emptyLogDir, { recursive: true });
    const emptyTrPath = join(emptyLogDir, 'transcript.jsonl');
    writeFileSync(
      emptyTrPath,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T15:09:51Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 200,
        content: 'Recovered after emptySigs negative cache',
      }) + '\n',
      'utf8'
    );
    try {
      const recoveredFromDbOnly = resolveMetrics({ cwd: workspace });
      assert.equal(recoveredFromDbOnly.found, true);
      assert.equal(recoveredFromDbOnly.cascadeId, emptyCid);
      assert.equal(recoveredFromDbOnly.stepCount, 1);
    } finally {
      rmSync(join(cliDir, 'brain', emptyCid), { recursive: true, force: true });
    }
    const cliSummaryDb = new DatabaseSync(join(cliDir, 'conversation_summaries.db'));
    try {
      const updateStatus = cliSummaryDb.prepare('UPDATE conversation_summaries SET status = ? WHERE conversation_id = ?');
      updateStatus.run('CASCADE_RUN_STATUS_RUNNING', emptyCid);
      const runningEmpty = resolveMetrics(null);
      assert.equal(runningEmpty.cascadeId, emptyCid);
      assert.equal(runningEmpty.found, false);
      assert.equal(runningEmpty.targetIsRunning, true);
      updateStatus.run('CASCADE_RUN_STATUS_IDLE', emptyCid);
      assert.equal(resolveMetrics(null).cascadeId, p3Cid);

      const updateParent = cliSummaryDb.prepare('UPDATE conversation_summaries SET parent_conversation_id = ? WHERE conversation_id = ?');
      updateParent.run(emptyCid, childCid);
      assert.equal(resolveMetrics(null).cascadeId, emptyCid, 'CLI keeps a root with model steps in its child');
      updateParent.run(p3Cid, childCid);
      updateParent.run(emptyCid, probeCid);
      updateStatus.run('CASCADE_RUN_STATUS_RUNNING', probeCid);
      const runningChild = resolveMetrics(null);
      assert.equal(runningChild.cascadeId, emptyCid);
      assert.equal(runningChild.targetIsRunning, true);
      assert.equal(runningChild.runningSubCount, 1);
      updateStatus.run('CASCADE_RUN_STATUS_IDLE', probeCid);
      updateParent.run('', probeCid);
    } finally {
      cliSummaryDb.close();
    }
  } finally {
    if (prevDataDirEnv === undefined) delete process.env.USAGE_MONITOR_DATA_DIR;
    else process.env.USAGE_MONITOR_DATA_DIR = prevDataDirEnv;
  }

  // Verify panel telemetry-builder recovers P3 + subagent, preserves contextGroupsTelemetry=3, avoids steady-state RPC spam, and picks up live transcript growth
  const execFileAsync = promisify(execFile);
  const builderUrl = new URL('../backend/telemetry-builder.mjs', import.meta.url).href;
  const configUrl = new URL('../backend/config.mjs', import.meta.url).href;
  const script = `
    import { appendFileSync, utimesSync } from 'node:fs';
    import { buildTelemetryPayload } from ${JSON.stringify(builderUrl)};
    import { getCachedTrajectory } from ${JSON.stringify(configUrl)};

    const p1 = await buildTelemetryPayload('', false, { range: 'all' });
    const cachedP3 = getCachedTrajectory(${JSON.stringify(p3Cid)});
    const p2 = await buildTelemetryPayload('', false, { range: 'all' });

    // Append a new step to P3 transcript.jsonl + touch .pb while empty .db remains untouched
    appendFileSync(
      ${JSON.stringify(p3TranscriptPath)},
      '\\n' + JSON.stringify({
        step_index: 35,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T15:09:40Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 2000,
        cache_read_tokens: 20000,
        output_tokens: 1000,
        content: '补充自检通过。',
      }),
      'utf8'
    );
    utimesSync(${JSON.stringify(p3PbPath)}, 1795532985, 1795532985);
    const p3 = await buildTelemetryPayload(${JSON.stringify(p3Cid)}, false, { range: 'all' });

    const orphan = await buildTelemetryPayload(${JSON.stringify(orphanPbCid)}, false, { scope: 'conversation' });
    const probe = await buildTelemetryPayload(${JSON.stringify(summaryOnlyProbeCid)}, false, { scope: 'conversation' });
    const convEntry1 = p1.conversations.find((c) => c.cascadeId === ${JSON.stringify(p3Cid)});
    const orphanEntry = orphan.conversations.find((c) => c.cascadeId === ${JSON.stringify(orphanPbCid)});
    console.log(JSON.stringify({
      active1: p1.activeConversation?.cascadeId,
      active2: p2.activeConversation?.cascadeId,
      list1: p1.conversations.map((c) => c.cascadeId),
      list2: p2.conversations.map((c) => c.cascadeId),
      title: p1.activeConversation?.title,
      cachedCtxGrpVer: cachedP3?.contextGroupsTelemetry || 0,
      mainSteps1: p1.activeConversation?.agents?.[0]?.stepCount,
      subCount1: p1.activeConversation?.subagentCount,
      subRole1: p1.activeConversation?.agents?.[1]?.role,
      subSteps1: p1.activeConversation?.agents?.[1]?.stepCount,
      listStepCount1: convEntry1?.stepCount,
      listTotalStepCount1: convEntry1?.totalStepCount,
      mainIn1: p1.activeConversation?.agents?.[0]?.inputTokens,
      mainCache1: p1.activeConversation?.agents?.[0]?.cacheReadTokens,
      mainOut1: p1.activeConversation?.agents?.[0]?.outputTokens,
      orphanActive: orphan.activeConversation?.cascadeId,
      orphanStepCount: orphanEntry?.stepCount,
      probeActive: probe.activeConversation?.cascadeId,
      probeStepCount: probe.activeConversation?.stepCount,
      mainSteps2: p2.activeConversation?.agents?.[0]?.stepCount,
      mainSteps3: p3.activeConversation?.agents?.[0]?.stepCount,
    }));
  `;

  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: '',
        USAGE_MONITOR_APP_DATA_DIR: '',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_LS_PLAIN_HTTP: '1',
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      },
    }
  );

  assert.equal(stderr.trim(), '', `expected no noisy stderr on expected CLI 404 fallback, got: ${stderr}`);
  const res = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(res.active1, p3Cid);
  assert.equal(res.active2, p3Cid);
  assert.ok(res.list1.includes(fullTranscriptProbeCid), 'T3 probe with transcript_full.jsonl is recovered instead of skipped');
  for (const cid of [orphanPbCid, probeCid, summaryOnlyProbeCid, emptyCid]) {
    assert.ok(!res.list1.includes(cid), `${cid} is hidden from the default session list`);
    assert.ok(!res.list2.includes(cid), `${cid} stays hidden on the next poll`);
  }
  assert.equal(rpcCalls.some((c) => [probeCid, emptyCid].includes(c.cascadeId)), false,
    'confirmed empty SQLite sessions skip trajectory RPCs');
  assert.equal(rpcCalls.filter((c) => c.cascadeId === summaryOnlyProbeCid).length, 1,
    'a summary-only T3 probe skips background RPCs and is fetched when explicitly opened');
  assert.equal(res.probeActive, summaryOnlyProbeCid);
  assert.equal(res.probeStepCount, 0);
  assert.equal(res.title, 'Polyglot P3 八道题离线求解');
  assert.equal(res.cachedCtxGrpVer, 3, 'offline recovered entry keeps contextGroupsTelemetry=3');
  assert.equal(res.mainSteps1, 2);
  assert.equal(res.subCount1, 1);
  assert.equal(res.subRole1, 'Polyglot Verifier');
  assert.equal(res.subSteps1, 1);
  assert.equal(res.listStepCount1, 2, 'root stepCount matches 2 recovered main model steps (not raw 35)');
  assert.equal(res.listTotalStepCount1, 3, 'root totalStepCount matches 2 main + 1 subagent recovered model steps');
  assert.equal(res.mainIn1, 16431 + 10611);
  assert.equal(res.mainCache1, 16432);
  assert.equal(res.mainOut1, 2476 + 54193);
  assert.equal(res.orphanActive, orphanPbCid);
  assert.equal(res.orphanStepCount, 0, 'explicitly opened unreadable .pb stays normalized during RPC cooldown');
  assert.equal(res.mainSteps2, 2);
  assert.equal(res.mainSteps3, 3, 'growing transcript.jsonl + .pb advances signature even when empty .db is frozen');

  const p3RpcCallsAfter2Polls = rpcCalls.filter(
    (c) => c.method === 'GetCascadeTrajectory' && c.cascadeId === p3Cid
  );
  assert.equal(
    p3RpcCallsAfter2Polls.length,
    2,
    'poll 1 and post-growth poll 3 attempted RPC once each; steady poll 2 hit cooldown without hammering LS'
  );
});

test('SQLite summary reader preserves CANCELING over notFullyIdle across plain columns, raw_summary Protobuf, and runningConversations', async (t) => {
  const sqliteMod =
    typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null;
  if (!sqliteMod?.DatabaseSync) {
    t.skip('node:sqlite DatabaseSync unavailable');
    return;
  }
  const { DatabaseSync } = sqliteMod;
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-sqlite-canceling-'));
  t.after(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  // 1. Plain SQL columns (schema without raw_summary)
  const plainRoot = join(tempRoot, 'plain-cli');
  mkdirSync(plainRoot, { recursive: true });
  const plainDb = new DatabaseSync(join(plainRoot, 'conversation_summaries.db'));
  try {
    plainDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT NOT NULL,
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
      INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, killed) VALUES
        ('idle-nfi', 'CASCADE_RUN_STATUS_IDLE', 1, 0),
        ('canceling', 'CASCADE_RUN_STATUS_CANCELING', 1, 0),
        ('busy-nfi', 'CASCADE_RUN_STATUS_BUSY', 1, 0),
        ('busy-idle', 'CASCADE_RUN_STATUS_BUSY', 0, 0),
        ('running', 'CASCADE_RUN_STATUS_RUNNING', 0, 0),
        ('killed-running', 'CASCADE_RUN_STATUS_RUNNING', 1, 1);
    `);
  } finally {
    plainDb.close();
  }

  const plainMap = readLocalSummaryIndex([plainRoot]);
  assert.equal(plainMap.get('idle-nfi')?.status, 'CASCADE_RUN_STATUS_IDLE');
  assert.equal(plainMap.get('canceling')?.status, 'CASCADE_RUN_STATUS_CANCELING');
  assert.equal(plainMap.get('busy-nfi')?.status, 'CASCADE_RUN_STATUS_RUNNING');
  assert.equal(plainMap.get('busy-idle')?.status, 'CASCADE_RUN_STATUS_BUSY');
  assert.equal(plainMap.get('running')?.status, 'CASCADE_RUN_STATUS_RUNNING');
  assert.equal(plainMap.get('killed-running')?.status, 'CASCADE_RUN_STATUS_IDLE');
  assert.equal(plainMap.get('killed-running')?.killed, true);

  // 2. Modern WAL schema with raw_summary Protobuf + E2E runningConversations filtering
  const geminiDir = join(tempRoot, 'gemini');
  const cliRoot = join(geminiDir, 'antigravity-cli');
  const convDir = join(cliRoot, 'conversations');
  const dataDir = join(tempRoot, 'data');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const cancelingCid = 'a1111111-1111-4111-8111-111111111111';
  const fallbackCancelingCid = 'a2222222-2222-4222-8222-222222222222';
  const busyCid = 'a3333333-3333-4333-8333-333333333333';
  const idleCid = 'a4444444-4444-4444-8444-444444444444';
  const cancelingParentCid = 'a5555555-5555-4555-8555-555555555555';
  const runningSubCid = 'a6666666-6666-4666-8666-666666666666';
  const idleParentCid = 'a7777777-7777-4777-8777-777777777777';
  const idleParentRunningSubCid = 'a8888888-8888-4888-8888-888888888888';
  const killedRunningCid = 'a9999999-9999-4999-8999-999999999999';
  const baseSec = 1795000000;

  const protoDb = new DatabaseSync(join(cliRoot, 'conversation_summaries.db'));
  try {
    protoDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        status TEXT,
        source TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        agent_name TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        step_count INTEGER,
        last_modified_time TEXT,
        app_data_dir TEXT,
        raw_summary BLOB
      );
    `);
    const ins = protoDb.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, status, parent_conversation_id, not_fully_idle, killed,
        step_count, last_modified_time, app_data_dir, raw_summary
      ) VALUES (?, ?, ?, ?, ?, 0, 2, ?, 'antigravity-cli', ?)
    `);

    // Protobuf status=3 (CANCELING) + notFullyIdle=true overrides stale SQL status='RUNNING'
    ins.run(
      cancelingCid,
      'Aborted CLI Task',
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      1,
      '2026-11-18T10:00:00Z',
      encodeSummaryBlob({
        title: 'Aborted CLI Task',
        stepCount: 2,
        lastModSec: baseSec + 10,
        statusInt: 3,
        notFullyIdle: true,
        killed: false,
      })
    );
    // Protobuf omits status and notFullyIdle -> falls back to SQL CANCELING + not_fully_idle=1
    ins.run(
      fallbackCancelingCid,
      'SQL Fallback Canceling Task',
      'CASCADE_RUN_STATUS_CANCELING',
      '',
      1,
      '2026-11-18T10:01:00Z',
      encodeSummaryBlob({
        title: 'SQL Fallback Canceling Task',
        stepCount: 2,
        lastModSec: baseSec + 20,
        statusInt: 0,
      })
    );
    // Protobuf status=4 (BUSY) + notFullyIdle=true continues to promote to RUNNING
    ins.run(
      busyCid,
      'Busy Active Task',
      'CASCADE_RUN_STATUS_BUSY',
      '',
      1,
      '2026-11-18T10:02:00Z',
      encodeSummaryBlob({
        title: 'Busy Active Task',
        stepCount: 2,
        lastModSec: baseSec + 30,
        statusInt: 4,
        notFullyIdle: true,
      })
    );
    ins.run(
      idleCid,
      'Idle Completed Task',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      0,
      '2026-11-18T10:03:00Z',
      encodeSummaryBlob({
        title: 'Idle Completed Task',
        stepCount: 2,
        lastModSec: baseSec + 40,
        statusInt: 1,
        notFullyIdle: false,
      })
    );
    // Canceling root whose child subagent is still RUNNING must keep the family in runningConversations
    ins.run(
      cancelingParentCid,
      'Parent Canceling With Live Child',
      'CASCADE_RUN_STATUS_CANCELING',
      '',
      1,
      '2026-11-18T10:04:00Z',
      encodeSummaryBlob({
        title: 'Parent Canceling With Live Child',
        stepCount: 2,
        lastModSec: baseSec + 50,
        statusInt: 3,
        notFullyIdle: true,
      })
    );
    ins.run(
      runningSubCid,
      'Live Verifier Subagent',
      'CASCADE_RUN_STATUS_RUNNING',
      cancelingParentCid,
      1,
      '2026-11-18T10:05:00Z',
      encodeSummaryBlob({
        title: 'Live Verifier Subagent',
        stepCount: 2,
        lastModSec: baseSec + 60,
        statusInt: 2,
        notFullyIdle: true,
        parentConversationId: cancelingParentCid,
        subagentSpec: { typeName: 'research', role: 'Live Verifier' },
      })
    );
    // Idle parent whose child subagent is still RUNNING must also count as an active session family
    ins.run(
      idleParentCid,
      'Idle Parent With Live Child',
      'CASCADE_RUN_STATUS_IDLE',
      '',
      0,
      '2026-11-18T10:05:30Z',
      encodeSummaryBlob({
        title: 'Idle Parent With Live Child',
        stepCount: 2,
        lastModSec: baseSec + 70,
        statusInt: 1,
        notFullyIdle: false,
      })
    );
    ins.run(
      idleParentRunningSubCid,
      'Idle Parent Live Worker',
      'CASCADE_RUN_STATUS_RUNNING',
      idleParentCid,
      1,
      '2026-11-18T10:06:00Z',
      encodeSummaryBlob({
        title: 'Idle Parent Live Worker',
        stepCount: 2,
        lastModSec: baseSec + 80,
        statusInt: 2,
        notFullyIdle: true,
        parentConversationId: idleParentCid,
        subagentSpec: { typeName: 'research', role: 'Live Worker' },
      })
    );
    // Killed session with stale RUNNING status in Protobuf must normalize to IDLE and expose killed=true
    ins.run(
      killedRunningCid,
      'Killed Stale Running Task',
      'CASCADE_RUN_STATUS_RUNNING',
      '',
      1,
      '2026-11-18T10:06:30Z',
      encodeSummaryBlob({
        title: 'Killed Stale Running Task',
        stepCount: 2,
        lastModSec: baseSec + 90,
        statusInt: 2,
        notFullyIdle: true,
        killed: true,
      })
    );
  } finally {
    protoDb.close();
  }

  const snap = readLocalSummarySnapshot([cliRoot], { forceRefresh: true });
  assert.equal(snap.available, true);
  assert.equal(snap.byId.get(cancelingCid)?.status, 'CASCADE_RUN_STATUS_CANCELING');
  assert.equal(snap.byId.get(cancelingCid)?.killed, false);
  assert.equal(snap.summariesObj[cancelingCid]?.status, 'CASCADE_RUN_STATUS_CANCELING');
  assert.equal(snap.summariesObj[cancelingCid]?.notFullyIdle, true);
  assert.equal(snap.byId.get(fallbackCancelingCid)?.status, 'CASCADE_RUN_STATUS_CANCELING');
  assert.equal(snap.byId.get(busyCid)?.status, 'CASCADE_RUN_STATUS_RUNNING');
  assert.equal(snap.summariesObj[busyCid]?.status, 'CASCADE_RUN_STATUS_RUNNING');
  assert.equal(snap.byId.get(idleCid)?.status, 'CASCADE_RUN_STATUS_IDLE');
  assert.equal(snap.byId.get(cancelingParentCid)?.status, 'CASCADE_RUN_STATUS_CANCELING');
  assert.equal(snap.byId.get(runningSubCid)?.status, 'CASCADE_RUN_STATUS_RUNNING');
  assert.equal(snap.byId.get(killedRunningCid)?.status, 'CASCADE_RUN_STATUS_IDLE');
  assert.equal(snap.byId.get(killedRunningCid)?.killed, true);
  assert.equal(snap.summariesObj[killedRunningCid]?.status, 'CASCADE_RUN_STATUS_IDLE');
  assert.equal(snap.summariesObj[killedRunningCid]?.killed, true);

  const writeMinimalConvDb = (cid, prompt, offsetSec) => {
    const db = new DatabaseSync(join(convDir, `${cid}.db`));
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 17)').run(cid, cid);
      db.prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)').run(
        encodeStepMeta({ createdSec: baseSec + offsetSec, stepIndex: 0, originCascadeId: cid }),
        encodeUserInputPayload(prompt)
      );
      db.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)').run(
        encodeStepMeta({
          createdSec: baseSec + offsetSec + 1,
          finishedSec: baseSec + offsetSec + 2,
          stepIndex: 1,
          originCascadeId: cid,
          modelEnumInt: 1526,
          inputTokens: 1000,
          outputTokens: 50,
        }),
        encodePlannerResponsePayload('ok')
      );
      db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(
        encodeGenMeta({
          stepIndex: 1,
          cascadeId: cid,
          responseModel: 'gemini-4-hydrogen',
          modelDisplayName: 'Gemini 4 Hydrogen (Medium)',
          estimatedTokensUsed: 1050,
          userMsgTokens: 20,
        })
      );
    } finally {
      db.close();
    }
  };

  writeMinimalConvDb(cancelingCid, 'Aborted task', 10);
  writeMinimalConvDb(fallbackCancelingCid, 'SQL fallback canceling task', 20);
  writeMinimalConvDb(busyCid, 'Busy task', 30);
  writeMinimalConvDb(idleCid, 'Idle task', 40);
  writeMinimalConvDb(cancelingParentCid, 'Parent canceling task', 50);
  writeMinimalConvDb(runningSubCid, 'Running subagent task', 60);
  writeMinimalConvDb(idleParentCid, 'Idle parent task', 70);
  writeMinimalConvDb(idleParentRunningSubCid, 'Idle parent running subagent', 80);
  writeMinimalConvDb(killedRunningCid, 'Killed running task', 90);

  // Verify CLI statusLine local metrics count active families (busy + canceling-with-sub + idle-with-sub) and exclude killed/canceling-only
  const prevDataDirEnv = process.env.USAGE_MONITOR_DATA_DIR;
  process.env.USAGE_MONITOR_DATA_DIR = dataDir;
  try {
    const cliMetrics = resolveCliLocalSessionMetrics({
      cliRoot,
      nowMs: (baseSec + 100) * 1000,
    });
    assert.equal(cliMetrics.runningRootCount, 3);
    assert.equal(cliMetrics.runningSubCount, 2);

    // 3-level nested subagent chain (A -> B -> C without rootConversationId) must converge to root A
    const nestedRoot = join(tempRoot, 'nested-cli');
    mkdirSync(nestedRoot, { recursive: true });
    const nestedRootCid = 'b1111111-1111-4111-8111-111111111111';
    const nestedMidCid = 'b2222222-2222-4222-8222-222222222222';
    const nestedLeafCid = 'b3333333-3333-4333-8333-333333333333';
    const nestedIso = new Date((baseSec + 95) * 1000).toISOString();
    const writeNestedDb = (midStatus) => {
      const db = new DatabaseSync(join(nestedRoot, 'conversation_summaries.db'));
      try {
        db.exec(`
          DROP TABLE IF EXISTS conversation_summaries;
          CREATE TABLE conversation_summaries (
            conversation_id TEXT NOT NULL,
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
        `);
        const insNested = db.prepare(`
          INSERT INTO conversation_summaries (
            conversation_id, title, status, parent_conversation_id, agent_name,
            not_fully_idle, killed, step_count, last_modified_time, app_data_dir
          ) VALUES (?, ?, ?, ?, '', 0, 0, 1, ?, 'antigravity-cli')
        `);
        insNested.run(nestedRootCid, 'Root A', 'CASCADE_RUN_STATUS_IDLE', '', nestedIso);
        insNested.run(nestedMidCid, 'Child B', midStatus, nestedRootCid, nestedIso);
        insNested.run(nestedLeafCid, 'Grandchild C', 'CASCADE_RUN_STATUS_RUNNING', nestedMidCid, nestedIso);
      } finally {
        db.close();
      }
    };

    writeNestedDb('CASCADE_RUN_STATUS_RUNNING');
    readLocalSummarySnapshot([nestedRoot], { forceRefresh: true });
    const nestedBothRunning = resolveCliLocalSessionMetrics({
      cliRoot: nestedRoot,
      stdinData: { conversation_id: nestedRootCid },
      nowMs: (baseSec + 100) * 1000,
    });
    assert.equal(nestedBothRunning.runningRootCount, 1);
    assert.equal(nestedBothRunning.runningSubCount, 2);
    assert.equal(nestedBothRunning.targetIsRunning, true);

    writeNestedDb('CASCADE_RUN_STATUS_IDLE');
    readLocalSummarySnapshot([nestedRoot], { forceRefresh: true });
    const nestedLeafOnly = resolveCliLocalSessionMetrics({
      cliRoot: nestedRoot,
      stdinData: { conversation_id: nestedRootCid },
      nowMs: (baseSec + 100) * 1000,
    });
    assert.equal(nestedLeafOnly.runningRootCount, 1);
    assert.equal(nestedLeafOnly.runningSubCount, 1);
    assert.equal(nestedLeafOnly.targetIsRunning, true);

    // When root A has no local .db/.pb on disk but child B / grandchild C do, targetIsRunning must still resolve via root A
    const nestedConvDir = join(nestedRoot, 'conversations');
    mkdirSync(nestedConvDir, { recursive: true });
    const writeNestedConvDb = (cid, prompt, offsetSec) => {
      const db = new DatabaseSync(join(nestedConvDir, `${cid}.db`));
      try {
        db.exec(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
          CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
          CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        `);
        db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 17)').run(cid, cid);
        db.prepare('INSERT INTO steps VALUES (0, 14, 3, ?, ?)').run(
          encodeStepMeta({ createdSec: baseSec + offsetSec, stepIndex: 0, originCascadeId: cid }),
          encodeUserInputPayload(prompt)
        );
        db.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, ?)').run(
          encodeStepMeta({
            createdSec: baseSec + offsetSec + 1,
            finishedSec: baseSec + offsetSec + 2,
            stepIndex: 1,
            originCascadeId: cid,
            modelEnumInt: 1526,
            inputTokens: 500,
            outputTokens: 20,
          }),
          encodePlannerResponsePayload('ok')
        );
      } finally {
        db.close();
      }
    };
    writeNestedConvDb(nestedMidCid, 'Child B work', 92);
    writeNestedConvDb(nestedLeafCid, 'Grandchild C live work', 94);
    const missingRootMetrics = resolveCliLocalSessionMetrics({
      cliRoot: nestedRoot,
      nowMs: (baseSec + 100) * 1000,
    });
    assert.equal(missingRootMetrics.found, true);
    assert.equal(missingRootMetrics.runningRootCount, 1);
    assert.equal(missingRootMetrics.runningSubCount, 1);
    assert.equal(missingRootMetrics.targetIsRunning, true);
    const mergedWithZeroSnap = buildMergedCliCapsuleContext({
      stdinData: { agent_state: 'idle' },
      localMetrics: missingRootMetrics,
      snapshot: {
        updatedAtMs: (baseSec + 99) * 1000,
        runningCount: 0,
        runningSubCount: 0,
        hasWaiting: false,
      },
      nowMs: (baseSec + 100) * 1000,
    });
    assert.equal(mergedWithZeroSnap.runningCount, 1);
  } finally {
    if (prevDataDirEnv === undefined) delete process.env.USAGE_MONITOR_DATA_DIR;
    else process.env.USAGE_MONITOR_DATA_DIR = prevDataDirEnv;
  }

  const trajectoryRpcCalls = [];
  const mockLs = http.createServer((req, res) => {
    const method = String(req.url || '').split('/').pop();
    res.setHeader('Content-Type', 'application/json');
    if (method === 'GetUserStatus') {
      res.end(JSON.stringify({ userStatus: { email: 'dev@example.com' } }));
      return;
    }
    trajectoryRpcCalls.push(method);
    res.statusCode = 500;
    res.end(JSON.stringify({ error: `unexpected RPC call: ${method}` }));
  });
  await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => mockLs.close(resolve)));
  const lsPort = mockLs.address().port;

  const execFileAsync = promisify(execFile);
  const builderUrl = new URL('../backend/telemetry-builder.mjs', import.meta.url).href;
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { buildTelemetryPayload } from ${JSON.stringify(builderUrl)};
       const p = await buildTelemetryPayload('', false, { range: 'all' });
       process.stdout.write(JSON.stringify({
         running: (p.runningConversations || []).map((c) => ({
           cascadeId: c.cascadeId,
           isMainRunning: c.isMainRunning,
           runningSubagentCount: c.runningSubagentCount,
         })),
         conversations: (p.conversations || []).map((c) => ({
           cascadeId: c.cascadeId,
           status: c.status,
           isRunning: c.isRunning,
         })),
       }));`,
    ],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: '',
        USAGE_MONITOR_APP_DATA_DIR: '',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
        USAGE_MONITOR_DATA_DIR: dataDir,
        T3_USERDATA_DIR: '',
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_LS_PLAIN_HTTP: '1',
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      },
    }
  );

  assert.equal(stderr.trim(), '');
  assert.deepEqual(
    trajectoryRpcCalls,
    [],
    'all local SQLite sessions should load without trajectory LS RPC calls'
  );
  const result = JSON.parse(stdout.trim());

  const runningById = new Map(result.running.map((c) => [c.cascadeId, c]));
  assert.deepEqual(
    [...runningById.keys()].sort(),
    [busyCid, cancelingParentCid, idleParentCid].sort()
  );
  assert.equal(runningById.get(busyCid)?.isMainRunning, true);
  assert.equal(runningById.get(cancelingParentCid)?.isMainRunning, false);
  assert.equal(runningById.get(cancelingParentCid)?.runningSubagentCount, 1);
  assert.equal(runningById.get(idleParentCid)?.isMainRunning, false);
  assert.equal(runningById.get(idleParentCid)?.runningSubagentCount, 1);

  const convById = new Map(result.conversations.map((c) => [c.cascadeId, c]));
  assert.equal(convById.get(cancelingCid)?.status, 'CASCADE_RUN_STATUS_CANCELING');
  assert.equal(convById.get(cancelingCid)?.isRunning, false);
  assert.equal(convById.get(fallbackCancelingCid)?.status, 'CASCADE_RUN_STATUS_CANCELING');
  assert.equal(convById.get(fallbackCancelingCid)?.isRunning, false);
  assert.equal(convById.get(busyCid)?.isRunning, true);
  assert.equal(convById.get(idleCid)?.isRunning, false);
  assert.equal(convById.get(killedRunningCid)?.isRunning, false);
});
