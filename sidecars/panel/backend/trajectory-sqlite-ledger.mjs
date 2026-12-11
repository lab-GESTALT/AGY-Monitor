/**
 * @fileoverview Incremental SQLite trajectory & permanent usage ledger engine (`trajectory-sqlite-ledger.mjs`).
 *
 * Architecture:
 * 1. Short-lived connections (`open -> WAL/NORMAL/busy_timeout -> tx -> close` in `finally`) prevent Windows
 *    file-handle lock retention (`EBUSY`) across Sidecar, `bridge-daemon.mjs`, and `standalone.mjs`.
 * 2. Two-tier step storage:
 *    - `accounting_json`: compact 21-slot tuple holding scalar billing/timing/model/anomaly fields; cold
 *      conversations keep only interned slim objects in V8 memory (`~80ms` startup for `57k+` steps).
 *    - `detail_json`: lossless remainder (`contextBreakdown`, `turnPrompt*`, ISO timestamps, context limits, etc.),
 *      lazily hydrated on demand (`~1ms`) only for active/inspected conversations via a 24-entry LRU.
 * 3. Step-level `O(delta)` incremental `UPSERT` with tail truncation (`DELETE ... WHERE pos >= ?`) on conversation
 *    undo/branching, plus `ledger_epoch` + `write_seq` cross-process WAL synchronization.
 */

import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { inferCompactionStepModels, normalizeCachedStep } from '../trajectory-metrics.mjs';
import { isPlainObject } from './http-helpers.mjs';
import {
  computeSqliteWalSig,
  getNodeSqliteDatabaseSync,
  isSqliteBusyError,
} from './sqlite-client.mjs';

export const LEDGER_SCHEMA_VERSION = '1';
const TSL_BUSY_TIMEOUT_WRITE_MS = 3000;
const TSL_BUSY_TIMEOUT_READ_MS = 1500;
const TSL_MAX_BUSY_ATTEMPTS = 3;

const TSL_FLAG_COMPACTION = 1 << 0;
const TSL_FLAG_IMAGE_GEN = 1 << 1;
const TSL_FLAG_COMPLETE = 1 << 2;
const TSL_FLAG_SPEED_ELIGIBLE = 1 << 3;
const TSL_FLAG_VISIBLE_TEXT = 1 << 4;
const TSL_FLAG_TOOL_CALLS = 1 << 5;

const TSL_CORE_STEP_KEYS = new Set([
  'stepIndex',
  'createdAtMs',
  'isCompactionStep',
  'isImageGenStep',
  'isComplete',
  'speedSampleEligible',
  'hasVisibleText',
  'hasToolCalls',
  'modelKey',
  'responseModel',
  'apiProvider',
  'modelDisplayName',
  'modelSource',
  'modelIdentityVersion',
  'inputTokens',
  'cacheReadTokens',
  'outputTokens',
  'thinkingTokens',
  'responseTokens',
  'totalDurationSec',
  'totalTokPerSec',
  'nativeTtftSec',
  'speedReason',
  'measurementVersion',
  'accountName',
  'anomaly',
]);

const tslSlimStepWeakSet = new WeakSet();

function tslCreateInternPool() {
  const pool = new Map();
  return function internString(val) {
    if (typeof val !== 'string' || val.length === 0) return '';
    if (val.length > 96) return val;
    const hit = pool.get(val);
    if (hit !== undefined) return hit;
    if (pool.size >= 4096) pool.clear();
    pool.set(val, val);
    return val;
  };
}

/**
 * Computes conversation-level step completeness flags for scanner `toFetch` checks
 * without hydrating cold `detail_json`.
 *
 * @param {object[]} steps
 * @returns {{
 *   hasMissingStepFields: boolean,
 *   hasMissingTurnRailFields: boolean,
 *   hasAnyTurnIndex: boolean,
 *   hasIncompleteTiming: boolean,
 * }}
 */
export function computePrecomputedStepFlags(steps) {
  const list = Array.isArray(steps) ? steps : [];
  if (list.length === 0) {
    return {
      hasMissingStepFields: false,
      hasMissingTurnRailFields: false,
      hasAnyTurnIndex: false,
      hasAnyContextBreakdown: false,
      hasIncompleteTiming: false,
    };
  }
  const lastStep = list[list.length - 1];
  const lastHasContextBdProp = Boolean(
    lastStep && Object.prototype.hasOwnProperty.call(lastStep, 'contextBreakdown')
  );
  const lastHasTurnIdxProp = Boolean(
    lastStep && Object.prototype.hasOwnProperty.call(lastStep, 'turnIndex')
  );
  let missingResponseModel = false;
  let missingToolResultsTokens = false;
  let checkedLastBd = false;
  let hasAnyTurnIndex = false;
  let hasAnyContextBreakdown = false;
  let hasIncompleteTiming = false;

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const st = list[i];
    if (!st || typeof st !== 'object') continue;
    if (st.contextBreakdown && typeof st.contextBreakdown === 'object') {
      hasAnyContextBreakdown = true;
      if (!checkedLastBd) {
        checkedLastBd = true;
        missingToolResultsTokens = !Object.prototype.hasOwnProperty.call(
          st.contextBreakdown,
          'toolResultsTokens'
        );
      }
    }
    if (!Object.prototype.hasOwnProperty.call(st, 'responseModel')) {
      missingResponseModel = true;
    }
    if (st.turnIndex) {
      hasAnyTurnIndex = true;
    }
    if (st.speedReason === 'incomplete_or_invalid_timing') {
      hasIncompleteTiming = true;
    }
  }

  return {
    hasMissingStepFields: !lastHasContextBdProp || missingResponseModel || missingToolResultsTokens,
    hasMissingTurnRailFields: !lastHasTurnIdxProp,
    hasAnyTurnIndex,
    hasAnyContextBreakdown,
    hasIncompleteTiming,
  };
}

/**
 * Splits a full normalized step object into a compact 21-slot accounting tuple and an optional detail object.
 *
 * @param {object} step
 * @returns {{ accountingTuple: any[], detailObj: Record<string, any> | null }}
 */
export function splitStepForStorage(step) {
  const s = step && typeof step === 'object' ? step : {};
  let flags = 0;
  if (s.isCompactionStep) flags |= TSL_FLAG_COMPACTION;
  if (s.isImageGenStep) flags |= TSL_FLAG_IMAGE_GEN;
  if (s.isComplete) flags |= TSL_FLAG_COMPLETE;
  if (s.speedSampleEligible) flags |= TSL_FLAG_SPEED_ELIGIBLE;
  if (s.hasVisibleText) flags |= TSL_FLAG_VISIBLE_TEXT;
  if (s.hasToolCalls) flags |= TSL_FLAG_TOOL_CALLS;

  const accountingTuple = [
    s.stepIndex ?? null,
    Number(s.createdAtMs || 0),
    flags,
    s.modelKey || '',
    s.responseModel ?? '',
    s.apiProvider || '',
    s.modelDisplayName || '',
    s.modelSource || '',
    s.modelIdentityVersion ?? null,
    Number(s.inputTokens || 0),
    Number(s.cacheReadTokens || 0),
    Number(s.outputTokens || 0),
    Number(s.thinkingTokens || 0),
    s.responseTokens !== undefined && s.responseTokens !== null
      ? Number(s.responseTokens)
      : Math.max(0, Number(s.outputTokens || 0) - Number(s.thinkingTokens || 0)),
    s.totalDurationSec ?? null,
    s.totalTokPerSec ?? null,
    s.nativeTtftSec ?? null,
    s.speedReason ?? null,
    s.measurementVersion ?? null,
    s.accountName ?? null,
    s.anomaly ?? null,
  ];

  let detailObj = null;
  for (const key in s) {
    if (!Object.prototype.hasOwnProperty.call(s, key)) continue;
    if (TSL_CORE_STEP_KEYS.has(key)) continue;
    const val = s[key];
    if (val === undefined) continue;
    if (!detailObj) detailObj = {};
    detailObj[key] = val;
  }
  return { accountingTuple, detailObj };
}

/**
 * Rebuilds a fixed-shape slim step object from a compact accounting tuple (or legacy plain object).
 *
 * @param {any[] | Record<string, any>} rawAccounting
 * @param {(val: string) => string} [internFn]
 * @returns {object}
 */
function isSqliteCorruptError(err) {
  const msg = String(err?.message || err?.errstr || err?.code || '');
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(
    msg
  );
}

function tslQuarantineCorruptDbFiles(sqliteFilePath) {
  if (!sqliteFilePath || !existsSync(sqliteFilePath)) return '';
  const stamp = Date.now();
  const quarantineBase = `${sqliteFilePath}.corrupt.${stamp}`;
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${sqliteFilePath}${suffix}`;
    if (!existsSync(src)) continue;
    try {
      renameSync(src, `${quarantineBase}${suffix}`);
    } catch {
      try {
        rmSync(src, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  }
  return quarantineBase;
}

function tslBuildSlimCore(rawAccounting, internFn = (v) => v || '') {
  if (!Array.isArray(rawAccounting)) {
    if (isPlainObject(rawAccounting)) {
      const { accountingTuple } = splitStepForStorage(rawAccounting);
      return tslBuildSlimCore(accountingTuple, internFn);
    }
    return {};
  }
  const t = rawAccounting;
  const flags = Number(t[2] || 0);
  const slim = {
    stepIndex: t[0] ?? null,
    createdAtMs: Number(t[1] || 0),
    isCompactionStep: Boolean(flags & TSL_FLAG_COMPACTION),
    isComplete: Boolean(flags & TSL_FLAG_COMPLETE),
    speedSampleEligible: Boolean(flags & TSL_FLAG_SPEED_ELIGIBLE),
    hasVisibleText: Boolean(flags & TSL_FLAG_VISIBLE_TEXT),
    hasToolCalls: Boolean(flags & TSL_FLAG_TOOL_CALLS),
    modelKey: t[3] ? internFn(t[3]) : '',
    responseModel: t[4] ? internFn(t[4]) : '',
    apiProvider: t[5] ? internFn(t[5]) : '',
    modelDisplayName: t[6] ? internFn(t[6]) : '',
    modelSource: t[7] ? internFn(t[7]) : '',
    modelIdentityVersion: t[8] ?? null,
    inputTokens: Number(t[9] || 0),
    cacheReadTokens: Number(t[10] || 0),
    outputTokens: Number(t[11] || 0),
    thinkingTokens: Number(t[12] || 0),
    responseTokens: Number(t[13] || 0),
    totalDurationSec: t[14] ?? null,
    totalTokPerSec: t[15] ?? null,
    nativeTtftSec: t[16] ?? null,
    speedReason: t[17] ? internFn(t[17]) : null,
    measurementVersion: t[18] ?? null,
  };
  if (flags & TSL_FLAG_IMAGE_GEN) {
    slim.isImageGenStep = true;
  }
  if (t[19]) {
    slim.accountName = internFn(t[19]);
  }
  if (t[20]) {
    slim.anomaly = t[20];
  }
  return slim;
}

export function buildSlimStepFromAccounting(rawAccounting, internFn = (v) => v || '') {
  const slim = tslBuildSlimCore(rawAccounting, internFn);
  Object.defineProperty(slim, '_isSlimStep', {
    value: true,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return slim;
}

/**
 * Merges a slim accounting step and parsed `detail_json` object into a complete step object.
 *
 * @param {object | any[]} accountingOrSlim
 * @param {Record<string, any> | null | undefined} detailObj
 * @param {(val: string) => string} [internFn]
 * @returns {object}
 */
export function mergeStepFromStorage(accountingOrSlim, detailObj, internFn) {
  const base = Array.isArray(accountingOrSlim)
    ? tslBuildSlimCore(accountingOrSlim, internFn)
    : { ...(accountingOrSlim || {}) };
  if (detailObj && typeof detailObj === 'object' && !Array.isArray(detailObj)) {
    return Object.assign(base, detailObj);
  }
  return base;
}

/**
 * Converts a hydrated in-memory step into its cold slim representation, releasing heavy `detail` properties.
 *
 * @param {object} step
 * @param {(val: string) => string} [internFn]
 * @returns {object}
 */
export function dehydrateStepForColdMemory(step, internFn) {
  const { accountingTuple } = splitStepForStorage(step);
  const slim = tslBuildSlimCore(accountingTuple, internFn);
  tslSlimStepWeakSet.add(slim);
  return slim;
}

function tslStepSignature(accountingJson, detailJson) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  const aLen = accountingJson.length;
  let i = 0;
  for (; i + 1 < aLen; i += 2) {
    const c0 = accountingJson.charCodeAt(i);
    const c1 = accountingJson.charCodeAt(i + 1);
    h1 = Math.imul(h1 ^ c0, 0x01000193);
    h1 = Math.imul(h1 ^ c1, 0x01000193);
    h2 = Math.imul(h2 ^ (c0 + (c1 << 7) + i), 0x85ebca6b);
  }
  if (i < aLen) {
    const c = accountingJson.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  h1 = Math.imul(h1 ^ 0x0a, 0x01000193);
  const dLen = detailJson ? detailJson.length : 0;
  if (dLen > 0) {
    let j = 0;
    for (; j + 1 < dLen; j += 2) {
      const c0 = detailJson.charCodeAt(j);
      const c1 = detailJson.charCodeAt(j + 1);
      h1 = Math.imul(h1 ^ c0, 0x01000193);
      h1 = Math.imul(h1 ^ c1, 0x01000193);
      h2 = Math.imul(h2 ^ (c0 + (c1 << 7) + j), 0x85ebca6b);
    }
    if (j < dLen) {
      const c = detailJson.charCodeAt(j);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + j), 0x85ebca6b);
    }
  }
  return `${aLen}:${dLen}:${h1 >>> 0}:${h2 >>> 0}`;
}

function tslSerializeEntryHeader(entry) {
  const meta = {};
  if (entry && typeof entry === 'object') {
    for (const k in entry) {
      if (!Object.prototype.hasOwnProperty.call(entry, k)) continue;
      if (k === 'steps' || k === '_coldSteps') continue;
      const v = entry[k];
      if (v !== undefined) meta[k] = v;
    }
  }
  if (!meta._stepFlags && Array.isArray(entry?.steps) && !entry._coldSteps) {
    meta._stepFlags = computePrecomputedStepFlags(entry.steps);
  }
  return meta;
}

function tslWithSqliteConnection(dbPath, { readOnly = false, skipWalPragma = false }, fn) {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync unavailable');
  }
  if (!readOnly) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  for (let attempt = 0; attempt < TSL_MAX_BUSY_ATTEMPTS; attempt += 1) {
    let db = null;
    try {
      db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
      if (readOnly) {
        db.exec(`PRAGMA busy_timeout = ${TSL_BUSY_TIMEOUT_READ_MS};`);
      } else if (skipWalPragma) {
        db.exec(`PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = ${TSL_BUSY_TIMEOUT_WRITE_MS};`);
      } else {
        db.exec(
          `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = ${TSL_BUSY_TIMEOUT_WRITE_MS};`
        );
      }
      return fn(db);
    } catch (err) {
      if (attempt + 1 < TSL_MAX_BUSY_ATTEMPTS && isSqliteBusyError(err)) {
        continue;
      }
      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
      }
    }
  }
  return null;
}

function tslEnsureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      cascade_id TEXT PRIMARY KEY,
      lower_id TEXT NOT NULL UNIQUE,
      is_archived INTEGER NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      write_seq INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conv_write_seq ON conversations(write_seq);
    CREATE INDEX IF NOT EXISTS idx_conv_updated ON conversations(updated_at_ms);
    CREATE TABLE IF NOT EXISTS steps (
      cascade_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      accounting_json TEXT NOT NULL,
      detail_json TEXT,
      PRIMARY KEY (cascade_id, pos)
    );
  `);
  const verRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'")
    .get();
  if (!verRow) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('schema_version', ?)").run(
      LEDGER_SCHEMA_VERSION
    );
  }
  const epochRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'ledger_epoch'")
    .get();
  if (!epochRow) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('ledger_epoch', '1')").run();
  }
  const seqRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'last_write_seq'")
    .get();
  if (!seqRow) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', '0')").run();
  }
}

function tslReadMetaEpochAndSeq(db, fallbackEpoch = 1, fallbackSeq = 0) {
  let epoch = fallbackEpoch;
  let seq = fallbackSeq;
  const rows = db
    .prepare("SELECT key, value FROM ledger_meta WHERE key IN ('ledger_epoch', 'last_write_seq')")
    .all();
  for (const r of rows) {
    const num = Number(r?.value);
    if (!Number.isFinite(num) || num < 0) continue;
    const floored = Math.floor(num);
    if (r.key === 'ledger_epoch') epoch = floored;
    else if (r.key === 'last_write_seq') seq = floored;
  }
  return { epoch, seq };
}

function tslArchiveLegacyJsonToBak(legacyJsonPath) {
  if (!legacyJsonPath || !existsSync(legacyJsonPath)) return true;
  const bakPath = `${legacyJsonPath}.bak`;
  try {
    renameSync(legacyJsonPath, bakPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
    return false;
  }
}

/**
 * Creates a short-connection SQLite trajectory ledger controller for one database file.
 *
 * @param {{
 *   sqliteFilePath: string,
 *   legacyJsonPath?: string,
 *   loadJsonFn?: (filePath: string, fallback: any) => any,
 * }} options
 */
export function createTrajectorySqliteLedger({
  sqliteFilePath,
  legacyJsonPath = '',
  loadJsonFn = null,
}) {
  const internString = tslCreateInternPool();
  // Each baseline describes the local copy. A peer may have committed more steps since it was read.
  const persistedByLower = new Map();
  let localEpoch = 1;
  let localWriteSeq = 0;
  let lastSeenWalSig = '';
  let schemaVerified = false;

  function normalizeLegacyEntriesForMigration(rawLoaded) {
    const dedupedByLower = new Map();
    if (!isPlainObject(rawLoaded)) return dedupedByLower;
    for (const [rawId, rawEntry] of Object.entries(rawLoaded)) {
      const id = String(rawId || '').trim();
      const lower = id.toLowerCase();
      if (!lower || !isPlainObject(rawEntry)) continue;
      const rawSteps = Array.isArray(rawEntry.steps) ? rawEntry.steps.filter(isPlainObject) : [];
      const normalized = inferCompactionStepModels(
        rawSteps.map((s) => normalizeCachedStep(s)).filter(Boolean)
      );
      const canonId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
        ? lower
        : id;
      const prev = dedupedByLower.get(lower);
      if (!prev || normalized.length >= prev.entry.steps.length) {
        dedupedByLower.set(lower, {
          cascadeId: canonId,
          lowerId: lower,
          entry: { ...rawEntry, steps: normalized },
        });
      }
    }
    return dedupedByLower;
  }

  function openAndHydrateInitialCore() {
    let migratedLegacy = false;
    let shouldArchiveLegacy = false;
    const bakJsonPath = legacyJsonPath ? `${legacyJsonPath}.bak` : '';
    const hasLegacyJsonOnDisk = Boolean(legacyJsonPath && existsSync(legacyJsonPath));
    const dbExistsBefore = existsSync(sqliteFilePath);

    if (!dbExistsBefore || hasLegacyJsonOnDisk) {
      tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
        tslEnsureSchema(db);
        const migRow = db
          .prepare("SELECT value FROM ledger_meta WHERE key = 'migrated_legacy_json'")
          .get();
        if (migRow?.value === '1') {
          if (hasLegacyJsonOnDisk) {
            const pendingArchiveRow = db
              .prepare("SELECT value FROM ledger_meta WHERE key = 'legacy_json_archive_pending'")
              .get();
            if (pendingArchiveRow?.value === '1') {
              shouldArchiveLegacy = true;
            }
          }
          return;
        }

        let rawLoaded = null;
        if (typeof loadJsonFn === 'function') {
          if (hasLegacyJsonOnDisk) {
            rawLoaded = loadJsonFn(legacyJsonPath, null);
          } else if (!dbExistsBefore && bakJsonPath && existsSync(bakJsonPath)) {
            rawLoaded = loadJsonFn(bakJsonPath, null);
          }
        }
        if (hasLegacyJsonOnDisk && !isPlainObject(rawLoaded)) return;

        db.exec('BEGIN IMMEDIATE');
        try {
          const migRowInTx = db
            .prepare("SELECT value FROM ledger_meta WHERE key = 'migrated_legacy_json'")
            .get();
          if (migRowInTx?.value !== '1') {
            let { seq } = tslReadMetaEpochAndSeq(db, localEpoch, 0);
            const nowMs = Date.now();
            if (rawLoaded && isPlainObject(rawLoaded)) {
              const deduped = normalizeLegacyEntriesForMigration(rawLoaded);
              const existingLowers = new Set(
                db
                  .prepare('SELECT lower_id FROM conversations')
                  .all()
                  .map((row) => String(row.lower_id || '').toLowerCase())
                  .filter(Boolean)
              );
              const insConv = db.prepare(`
                INSERT OR REPLACE INTO conversations (
                  cascade_id, lower_id, is_archived, step_count, write_seq, updated_at_ms, meta_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
              `);
              const insStep = db.prepare(`
                INSERT OR REPLACE INTO steps (cascade_id, pos, accounting_json, detail_json)
                VALUES (?, ?, ?, ?)
              `);
              for (const { cascadeId, lowerId, entry } of deduped.values()) {
                // Preserve any conversation already written to SQLite (e.g., if legacy JSON was temporarily unreadable earlier).
                if (existingLowers.has(lowerId)) continue;
                seq += 1;
                const steps = entry.steps || [];
                const header = tslSerializeEntryHeader(entry);
                const metaJson = JSON.stringify(header);
                const archivedInt = entry.archived ? 1 : 0;
                insConv.run(cascadeId, lowerId, archivedInt, steps.length, seq, nowMs, metaJson);
                const stepSigs = new Array(steps.length);
                for (let pos = 0; pos < steps.length; pos += 1) {
                  const { accountingTuple, detailObj } = splitStepForStorage(steps[pos]);
                  const accJson = JSON.stringify(accountingTuple);
                  const detJson = detailObj ? JSON.stringify(detailObj) : null;
                  insStep.run(cascadeId, pos, accJson, detJson);
                  stepSigs[pos] = tslStepSignature(accJson, detJson);
                }
                persistedByLower.set(lowerId, {
                  cascadeId,
                  metaJson,
                  archivedInt,
                  stepSigs,
                });
              }
              migratedLegacy = true;
            }
            db.prepare(
              "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', ?)"
            ).run(String(seq));
            db.prepare(
              "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('migrated_legacy_json', '1')"
            ).run();
            if (migratedLegacy && hasLegacyJsonOnDisk) {
              db.prepare(
                "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('legacy_json_archive_pending', '1')"
              ).run();
              shouldArchiveLegacy = true;
            }
          }
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // Ignore rollback error
          }
          throw err;
        }
      });

      if (shouldArchiveLegacy && hasLegacyJsonOnDisk) {
        if (tslArchiveLegacyJsonToBak(legacyJsonPath)) {
          tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
            db.prepare(
              "DELETE FROM ledger_meta WHERE key = 'legacy_json_archive_pending'"
            ).run();
          });
        }
      }
    }

    return hydrateAllSlimFromDb();
  }

  /**
   * Initializes schema, migrates legacy `.json` inside a single `BEGIN IMMEDIATE` transaction if needed,
   * self-heals corrupted SQLite images by quarantining `.corrupt.<ts>` and recovering from `.json.bak`,
   * and hydrates all conversations in cold slim accounting mode.
   */
  function openAndHydrateInitial() {
    try {
      return openAndHydrateInitialCore();
    } catch (err) {
      if (!isSqliteCorruptError(err)) {
        throw err;
      }
      schemaVerified = false;
      persistedByLower.clear();
      const quarantined = tslQuarantineCorruptDbFiles(sqliteFilePath);
      console.error(
        `Quarantined corrupt SQLite trajectory ledger (${quarantined || sqliteFilePath}): ${err.message}`
      );
      return openAndHydrateInitialCore();
    }
  }

  function hydrateAllSlimFromDb(dirtyUpserts = new Set()) {
    const walInfo = computeSqliteWalSig(sqliteFilePath);
    if (!walInfo.exists) {
      localEpoch = 1;
      localWriteSeq = 0;
      lastSeenWalSig = '';
      schemaVerified = false;
      return { cacheObj: Object.create(null) };
    }
    const cacheObj = Object.create(null);
    tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      db.exec('BEGIN');
      const meta = tslReadMetaEpochAndSeq(db, 1, 0);
      localEpoch = meta.epoch;
      localWriteSeq = meta.seq;
      const convRows = db
        .prepare(
          'SELECT cascade_id, lower_id, is_archived, step_count, write_seq, meta_json FROM conversations'
        )
        .all();
      const stepRows = db
        .prepare('SELECT cascade_id, pos, accounting_json FROM steps ORDER BY cascade_id, pos ASC')
        .all();

      for (const row of convRows) {
        let entry = null;
        try {
          entry = JSON.parse(row.meta_json);
        } catch {
          entry = null;
        }
        if (!entry || typeof entry !== 'object') {
          entry = {};
        }
        entry._coldSteps = true;
        entry.steps = [];
        if (row.is_archived) {
          entry.archived = true;
        } else if (entry.archived) {
          delete entry.archived;
        }
        cacheObj[row.cascade_id] = entry;
        if (dirtyUpserts.has(row.lower_id)) {
          localWriteSeq = Math.min(localWriteSeq, row.write_seq - 1);
        } else if (!persistedByLower.has(row.lower_id)) {
          persistedByLower.set(row.lower_id, {
            cascadeId: row.cascade_id,
            metaJson: row.meta_json,
            archivedInt: row.is_archived ? 1 : 0,
            stepCount: row.step_count,
            stepSigs: null,
          });
        }
      }

      let lastCid = '';
      let lastTarget = null;
      for (let i = 0; i < stepRows.length; i += 1) {
        const sRow = stepRows[i];
        if (sRow.cascade_id !== lastCid) {
          lastCid = sRow.cascade_id;
          lastTarget = cacheObj[lastCid] || null;
        }
        if (!lastTarget) continue;
        let parsedAcc = null;
        try {
          parsedAcc = JSON.parse(sRow.accounting_json);
        } catch {
          continue;
        }
        const slim = tslBuildSlimCore(parsedAcc, internString);
        tslSlimStepWeakSet.add(slim);
        lastTarget.steps.push(slim);
      }
    });
    lastSeenWalSig = walInfo.sig;
    return { cacheObj };
  }

  /**
   * Synchronously hydrates full `detail_json` rows for a single cold conversation (`<1.5ms`).
   *
   * @param {string} cascadeId
   * @param {object} currentEntry
   * @returns {object[] | null}
   */
  function loadHydratedStepsForConversation(cascadeId, currentEntry) {
    if (!cascadeId || !currentEntry || !existsSync(sqliteFilePath)) return null;
    const slimSteps = Array.isArray(currentEntry.steps) ? currentEntry.steps : [];
    if (slimSteps.length === 0) return [];

    return tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      const lower = String(cascadeId).toLowerCase();
      const cachedDigest = persistedByLower.get(lower);
      let dbCid = cachedDigest?.cascadeId || '';
      let detailRows = null;
      if (dbCid) {
        detailRows = db
          .prepare('SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ? ORDER BY pos ASC')
          .all(dbCid);
      }
      if (!detailRows || detailRows.length === 0) {
        const row = db
          .prepare('SELECT cascade_id FROM conversations WHERE lower_id = ? LIMIT 1')
          .get(lower);
        const resolvedCid = row?.cascade_id || cascadeId;
        if (resolvedCid !== dbCid) {
          dbCid = resolvedCid;
          detailRows = db
            .prepare('SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ? ORDER BY pos ASC')
            .all(dbCid);
        }
      }
      if (!detailRows || detailRows.length === 0) {
        return slimSteps.map((s) => ({ ...s }));
      }
      const hydrated = new Array(detailRows.length);
      const hydratedStepSigs = new Array(detailRows.length);
      let posAligned = true;
      for (let i = 0; i < detailRows.length; i += 1) {
        const r = detailRows[i];
        if (Number(r.pos) !== i) {
          posAligned = false;
        }
        let acc = null;
        let det = null;
        try {
          acc = JSON.parse(r.accounting_json);
        } catch {
          acc = slimSteps[i] || {};
        }
        if (r.detail_json) {
          try {
            det = JSON.parse(r.detail_json);
          } catch {
            det = null;
          }
        }
        hydratedStepSigs[i] = tslStepSignature(r.accounting_json, r.detail_json);
        hydrated[i] = mergeStepFromStorage(acc, det, internString);
      }
      if (posAligned) {
        const prevDigest = persistedByLower.get(lower);
        if (prevDigest && prevDigest.cascadeId === dbCid) {
          prevDigest.stepSigs = hydratedStepSigs;
        }
      }
      return hydrated;
    });
  }

  /**
   * Persists dirty conversations and removals incrementally inside a single `BEGIN IMMEDIATE` transaction.
   *
   * @param {{
   *   upserts: Array<{ cascadeId: string, entry: object }>,
   *   removals: string[],
   *   bumpEpoch?: boolean,
   * }} batch
   */
  function flushDeltaBatch({ upserts = [], removals = [], bumpEpoch = false } = {}) {
    if (upserts.length === 0 && removals.length === 0 && !bumpEpoch) {
      return true;
    }
    if (schemaVerified && !existsSync(sqliteFilePath)) {
      schemaVerified = false;
    }
    const runFlush = (ensureSchemaNow) =>
      tslWithSqliteConnection(
        sqliteFilePath,
        { readOnly: false, skipWalPragma: !ensureSchemaNow },
        (db) => {
          if (ensureSchemaNow) {
            tslEnsureSchema(db);
            schemaVerified = true;
          }
          db.exec('BEGIN IMMEDIATE');
          try {
            let { epoch, seq } = tslReadMetaEpochAndSeq(db, localEpoch, localWriteSeq);
        const caughtUp = seq === localWriteSeq && epoch === localEpoch;
        const digestChanges = new Map();
        const nowMs = Date.now();

        if (bumpEpoch || removals.length > 0) {
          epoch += 1;
          db.prepare(
            "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('ledger_epoch', ?)"
          ).run(String(epoch));
        }

        if (removals.length > 0) {
          const selByLower = db.prepare(
            'SELECT cascade_id FROM conversations WHERE lower_id = ?'
          );
          const delSteps = db.prepare('DELETE FROM steps WHERE cascade_id = ?');
          const delConv = db.prepare('DELETE FROM conversations WHERE lower_id = ?');
          for (const rawRem of removals) {
            const lower = String(rawRem || '').toLowerCase();
            if (!lower) continue;
            const existing = selByLower.get(lower);
            if (existing?.cascade_id) {
              delSteps.run(existing.cascade_id);
            }
            delSteps.run(rawRem);
            delConv.run(lower);
            digestChanges.set(lower, null);
          }
        }

        if (upserts.length > 0) {
          const selExisting = db.prepare(
            'SELECT cascade_id, step_count FROM conversations WHERE lower_id = ?'
          );
          const upConv = db.prepare(`
            INSERT OR REPLACE INTO conversations (
              cascade_id, lower_id, is_archived, step_count, write_seq, updated_at_ms, meta_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          const upStep = db.prepare(`
            INSERT OR REPLACE INTO steps (cascade_id, pos, accounting_json, detail_json)
            VALUES (?, ?, ?, ?)
          `);
          const upSlimStepKeepDetail = db.prepare(`
            INSERT INTO steps (cascade_id, pos, accounting_json, detail_json)
            VALUES (?, ?, ?, NULL)
            ON CONFLICT(cascade_id, pos) DO UPDATE SET
              accounting_json = excluded.accounting_json
          `);
          const truncSteps = db.prepare('DELETE FROM steps WHERE cascade_id = ? AND pos >= ?');
          const rekeyStepsCid = db.prepare('UPDATE steps SET cascade_id = ? WHERE cascade_id = ?');

          for (const { cascadeId, entry } of upserts) {
            if (!cascadeId || !entry || typeof entry !== 'object') continue;
            const lower = String(cascadeId).toLowerCase();
            const prevDbRow = selExisting.get(lower);
            if (prevDbRow?.cascade_id && prevDbRow.cascade_id !== cascadeId) {
              rekeyStepsCid.run(cascadeId, prevDbRow.cascade_id);
            }

            const prevDigest = digestChanges.has(lower)
              ? digestChanges.get(lower)
              : prevDbRow
                ? persistedByLower.get(lower) || null
                : null;
            const header = tslSerializeEntryHeader(entry);
            const metaJson = JSON.stringify(header);
            const archivedInt = entry.archived ? 1 : 0;
            const steps = Array.isArray(entry.steps) ? entry.steps : [];

            // When an entry is still in `_coldSteps` mode (only metadata such as `signature`, `title`,
            // `workspaceUri`, or `archived` changed without hydrating `detail_json`), NEVER overwrite
            // `detail_json` with NULL or truncate newer steps written concurrently by a peer process.
            if (entry._coldSteps) {
              if (prevDbRow) {
                const preservedStepCount = Number(prevDbRow.step_count);
                if (
                  prevDigest &&
                  prevDigest.cascadeId === cascadeId &&
                  prevDigest.metaJson === metaJson &&
                  prevDigest.archivedInt === archivedInt &&
                  prevDbRow.cascade_id === cascadeId
                ) {
                  continue;
                }
                seq += 1;
                upConv.run(cascadeId, lower, archivedInt, preservedStepCount, seq, nowMs, metaJson);
                digestChanges.set(lower, {
                  cascadeId,
                  metaJson,
                  archivedInt,
                  stepCount: steps.length,
                  stepSigs:
                    preservedStepCount === steps.length ? prevDigest?.stepSigs || null : null,
                });
                continue;
              }

              // Cold entry flushed when row was absent in `conversations` (e.g. after external reset):
              // insert accounting tuples without ever clobbering any existing `detail_json`.
              for (let pos = 0; pos < steps.length; pos += 1) {
                const { accountingTuple } = splitStepForStorage(steps[pos]);
                upSlimStepKeepDetail.run(cascadeId, pos, JSON.stringify(accountingTuple));
              }
              seq += 1;
              upConv.run(cascadeId, lower, archivedInt, steps.length, seq, nowMs, metaJson);
              digestChanges.set(lower, {
                cascadeId,
                metaJson,
                archivedInt,
                stepCount: steps.length,
                stepSigs: null,
              });
              continue;
            }

            const prevStepSigs =
              prevDigest?.cascadeId === cascadeId && Array.isArray(prevDigest.stepSigs)
                ? prevDigest.stepSigs
                : null;
            const prevCount = Number(prevDbRow?.step_count || 0);
            const baseCount = prevDigest?.stepSigs?.length ?? prevDigest?.stepCount ?? 0;
            // A metadata or same-length edit preserves the peer's tail. Only a local
            // append may extend it, and only an undo against the local base may shorten it.
            let effectiveStepCount = prevCount;
            if (steps.length > baseCount) effectiveStepCount = Math.max(prevCount, steps.length);
            if (steps.length < baseCount) effectiveStepCount = Math.min(prevCount, steps.length);
            const nextStepSigs = new Array(steps.length);
            let anyStepWritten = false;

            for (let pos = 0; pos < steps.length; pos += 1) {
              const rawStep = steps[pos];
              const { accountingTuple, detailObj } = splitStepForStorage(rawStep);
              const accJson = JSON.stringify(accountingTuple);
              const detJson = detailObj ? JSON.stringify(detailObj) : null;
              const isUnexpandedSlim = Boolean(
                (tslSlimStepWeakSet.has(rawStep) || rawStep?._isSlimStep === true) && detJson === null
              );
              const sig = tslStepSignature(accJson, detJson);
              nextStepSigs[pos] = sig;
              if (pos >= effectiveStepCount) continue;
              if (!prevStepSigs || pos >= prevCount || prevStepSigs[pos] !== sig) {
                if (isUnexpandedSlim) {
                  upSlimStepKeepDetail.run(cascadeId, pos, accJson);
                } else {
                  upStep.run(cascadeId, pos, accJson, detJson);
                }
                anyStepWritten = true;
              }
            }

            if (effectiveStepCount < prevCount) {
              truncSteps.run(cascadeId, effectiveStepCount);
              anyStepWritten = true;
            }

            if (
              anyStepWritten ||
              !prevDigest ||
              prevDigest.cascadeId !== cascadeId ||
              prevDigest.metaJson !== metaJson ||
              prevDigest.archivedInt !== archivedInt ||
              prevCount !== effectiveStepCount
            ) {
              seq += 1;
              upConv.run(cascadeId, lower, archivedInt, effectiveStepCount, seq, nowMs, metaJson);
            }

            digestChanges.set(lower, {
              cascadeId,
              metaJson,
              archivedInt,
              stepSigs: nextStepSigs,
            });
          }
        }

        db.prepare(
          "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', ?)"
        ).run(String(seq));
        db.exec('COMMIT');
        for (const [lower, digest] of digestChanges) {
          if (digest) persistedByLower.set(lower, digest);
          else persistedByLower.delete(lower);
        }
        // Advance only across our own writes. A peer may have committed since our last read.
        if (caughtUp) {
          localEpoch = epoch;
          localWriteSeq = seq;
        }
        // A signature sampled after releasing the write lock could include another peer commit.
        lastSeenWalSig = '';
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
        }
      );

    if (!schemaVerified) {
      runFlush(true);
    } else {
      try {
        runFlush(false);
      } catch (err) {
        if (/no such table/i.test(String(err?.message || ''))) {
          schemaVerified = false;
          runFlush(true);
        } else {
          throw err;
        }
      }
    }

    return true;
  }

  /**
   * Checks WAL composite signature and pulls incremental updates or epoch resets written by peer processes.
   *
   * @param {Set<string>} dirtyUpserts Lowercase IDs whose edits still refer to the local baseline.
   * @returns {{
   *   changed: boolean,
   *   fullReset?: boolean,
   *   cacheObj?: Record<string, any>,
   *   updatedEntries?: Array<{ cascadeId: string, lowerId: string, entry: object }>,
   * }}
   */
  function syncExternalChangesIfNeeded(dirtyUpserts = new Set()) {
    const walInfo = computeSqliteWalSig(sqliteFilePath);
    if (!walInfo.exists || !walInfo.sig || walInfo.sig === lastSeenWalSig) {
      return { changed: false };
    }

    let fullResetNeeded = false;
    let sawChangedRows = false;
    const updatedEntries = [];

    tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      db.exec('BEGIN');
      const { epoch: dbEpoch, seq: dbSeq } = tslReadMetaEpochAndSeq(db, 1, 0);
      if (dbEpoch !== localEpoch) {
        fullResetNeeded = true;
        return;
      }
      if (dbSeq <= localWriteSeq) {
        localWriteSeq = dbSeq;
        return;
      }
      const changedConvs = db
        .prepare(
          `SELECT cascade_id, lower_id, is_archived, step_count, write_seq, meta_json
           FROM conversations
           WHERE write_seq > ?
           ORDER BY write_seq ASC`
        )
        .all(localWriteSeq);
      const selSteps = db.prepare(
        'SELECT pos, accounting_json FROM steps WHERE cascade_id = ? ORDER BY pos ASC'
      );
      sawChangedRows = changedConvs.length > 0;
      let appliedSeq = dbSeq;
      for (const row of changedConvs) {
        if (dirtyUpserts.has(row.lower_id)) {
          // Keep this entry's edit baseline and revisit the merged row after the local flush.
          appliedSeq = Math.min(appliedSeq, row.write_seq - 1);
          continue;
        }
        let meta = {};
        try {
          meta = JSON.parse(row.meta_json) || {};
        } catch {
          meta = {};
        }
        const sRows = selSteps.all(row.cascade_id);
        const slimSteps = [];
        for (const sr of sRows) {
          try {
            const slim = tslBuildSlimCore(JSON.parse(sr.accounting_json), internString);
            tslSlimStepWeakSet.add(slim);
            slimSteps.push(slim);
          } catch {
            // Skip malformed step JSON
          }
        }
        const entry = {
          ...meta,
          ...(row.is_archived ? { archived: true } : {}),
          _coldSteps: true,
          steps: slimSteps,
        };
        if (!row.is_archived && entry.archived) {
          delete entry.archived;
        }
        persistedByLower.set(row.lower_id, {
          cascadeId: row.cascade_id,
          metaJson: row.meta_json,
          archivedInt: row.is_archived ? 1 : 0,
          stepCount: row.step_count,
          stepSigs: null,
        });
        updatedEntries.push({
          cascadeId: row.cascade_id,
          lowerId: row.lower_id,
          entry,
        });
      }
      localWriteSeq = appliedSeq;
    });

    if (fullResetNeeded) {
      for (const lower of persistedByLower.keys()) {
        if (!dirtyUpserts.has(lower)) persistedByLower.delete(lower);
      }
      const full = hydrateAllSlimFromDb(dirtyUpserts);
      return { changed: true, fullReset: true, cacheObj: full.cacheObj };
    }

    lastSeenWalSig = walInfo.sig;
    if (!sawChangedRows) {
      return { changed: false };
    }
    return { changed: true, fullReset: false, updatedEntries };
  }

  return {
    sqliteFilePath,
    internString,
    openAndHydrateInitial,
    loadHydratedStepsForConversation,
    flushDeltaBatch,
    syncExternalChangesIfNeeded,
    dehydrateStep: (step) => dehydrateStepForColdMemory(step, internString),
  };
}
