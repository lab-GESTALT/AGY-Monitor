/**
 * @fileoverview 本地磁盘会话文件发现、外部 IDE/CLI 深层统计缓存加载与历史轨迹增量同步。
 *
 * 负责：
 * 1. 扫描 `~/.gemini/antigravity/conversations` 下的本地 `.db` / `.pb` / `.db-wal` 会话文件及修改时间；
 * 2. 读取跨端共享的 `.deep_stats_cache.json`（兼容 IDE / CLI / Standalone 多端步骤数据合并与账号归属隔离）；
 * 3. 将 Language Server 摘要、本地磁盘文件与内存缓存三方会话列表按大小写不敏感键对齐，并以受控并发（最多 4 路）
 *    拉取新增或 Schema 过期的会话轨迹步骤，持久化至 `trajectory_usage_cache.json`。
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { extractShortPromptTitle } from '../shared/prompt-clean.mjs';
import { decodeWorkspaceFileUriToPath } from '../shared/workspace-uri.mjs';
import {
  MEASUREMENT_VERSION,
  extractLiveActivity,
  extractModelSteps,
  extractSwarmMetaFromSteps,
  getMaxMeaningfulStepIndex,
  isParkedOnSwarmWait,
  parseIsoMs,
  parseSwarmWorkerRole,
} from '../trajectory-metrics.mjs';
import {
  CACHE_SCHEMA_VERSION,
  CONVERSATIONS_DIR,
  externalDeepStatsMemo,
  getAnnotationDirs,
  getBrainDirs,
  getConversationDirs,
  getDeepStatsCacheCandidates,
  loadJson,
  localSummaryMemo,
} from './config.mjs';
import { getEndpointCacheStore, getRegisteredRemoteEndpoint } from './endpoint-registry.mjs';
import {
  computeSqliteWalSig,
  hasBuiltinNodeSqlite,
  isSqliteDbReadyForRead,
  readAnnotationTitleForCascade,
  readLocalImageDimensionsFromUri,
  readLocalSqliteLiveTail,
  readLocalSqliteTrajectory,
  readLocalSummaryIndex,
  readLocalSummarySnapshot,
} from './cli-sqlite-reader.mjs';
import { computeSqliteWalSigWithStats } from './sqlite-client.mjs';
import { callLsRpc } from './ls-rpc.mjs';
import { formatGenericModelSlug, getBaseModelLabel } from './model-pricing.mjs';
import { PLACEHOLDER_MAP } from './pricing-catalog.mjs';
import {
  readTranscriptJsonlLines,
  resolveTranscriptPathInLogsDir,
  synthesizeTranscriptModelStep,
} from './transcript-fallback.mjs';

const CONV_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(db|pb|db-wal)$/i;
const TRANSCRIPT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACP_APP_DATA_PATH_RE = /(?:^|[\\/])antigravity-acp(?:[\\/]|$)/i;
const T3_ANTIGRAVITY_SETUP_RE = /(?:^|\/)t3-antigravity-setup-[^/]+(?:\/|$)/i;

const convDirListingMemo = new Map();
const brainDirListingMemo = new Map();
const transcriptPathLookupMemo = new Map();
const annDirListingMemo = new Map();
const swarmManifestNegMemo = new Map();
const SWARM_NEG_RECHECK_MS = 10_000;
const MAX_TRANSCRIPT_PATH_LOOKUP_ENTRIES = 4096;
const MAX_SWARM_MANIFEST_NEG_ENTRIES = 4096;
const MAX_TRANSCRIPT_BACKFILL_BYTES = 16 * 1024 * 1024;
let knownBrainCascadeSet = null;
let knownBrainCascadeSetRootsKey = '';

function sameSubagentRefs(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (!x || !y) return false;
    if (
      x.cascadeId !== y.cascadeId ||
      x.role !== y.role ||
      x.typeName !== y.typeName ||
      x.createdTimeMs !== y.createdTimeMs ||
      x.spawnOrder !== y.spawnOrder ||
      x.memberName !== y.memberName
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 联合扫描本地多端（Desktop / CLI / IDE）的 `conversations` 与 `brain/<id>/.system_generated/logs/transcript.jsonl`，
 * 按小写 `cascadeId` 归并关联磁盘文件路径。
 *
 * @returns {Map<string, string[]>}
 */
function discoverLocalConversationFiles({ force = false } = {}) {
  const map = new Map();
  const nowMs = Date.now();
  for (const dir of getConversationDirs({ force })) {
    if (!dir) continue;
    try {
      const dirSt = statSync(dir, { throwIfNoEntry: false });
      const dirMtimeMs = dirSt ? Math.floor(dirSt.mtimeMs || 0) : 0;
      const isRacy = dirMtimeMs > 0 && Math.abs(nowMs - dirMtimeMs) < 50;
      let cachedConv =
        !force && !isRacy && dirMtimeMs > 0 ? convDirListingMemo.get(dir) : null;
      if (!cachedConv || cachedConv.mtimeMs !== dirMtimeMs) {
        const items = [];
        const names = readdirSync(dir);
        for (let i = 0; i < names.length; i++) {
          const name = String(names[i] || '');
          const m = CONV_FILE_RE.exec(name);
          if (!m) continue;
          items.push({
            cascadeId: m[1].toLowerCase(),
            fullPath: join(dir, name),
          });
        }
        cachedConv = { mtimeMs: dirMtimeMs, items };
        if (dirMtimeMs > 0 && !isRacy) {
          convDirListingMemo.set(dir, cachedConv);
        }
      }
      const items = cachedConv.items;
      for (let i = 0; i < items.length; i++) {
        const { cascadeId, fullPath } = items[i];
        let list = map.get(cascadeId);
        if (!list) {
          list = [];
          map.set(cascadeId, list);
        }
        list.push(fullPath);
      }
    } catch {
      // 忽略目录读取异常
    }
  }

  const brainDirs = getBrainDirs();
  const nextBrainUuidSet = new Set();
  for (const dir of brainDirs) {
    if (!dir) continue;
    try {
      const dirSt = statSync(dir, { throwIfNoEntry: false });
      if (!dirSt) continue;
      const dirMtimeMs = Math.floor(dirSt.mtimeMs || 0);
      const isBrainDirRacy = Math.abs(nowMs - dirMtimeMs) < 50;
      let cachedListing =
        !force && !isBrainDirRacy && dirMtimeMs > 0 ? brainDirListingMemo.get(dir) : null;
      if (!cachedListing || cachedListing.mtimeMs !== dirMtimeMs) {
        const uuidItems = [];
        for (const rawName of readdirSync(dir)) {
          const name = String(rawName || '').trim();
          const cascadeId = name.toLowerCase();
          if (!TRANSCRIPT_UUID_RE.test(cascadeId)) continue;
          const logsDir = join(dir, name, '.system_generated', 'logs');
          uuidItems.push({
            cascadeId,
            logsDir,
          });
        }
        cachedListing = { mtimeMs: dirMtimeMs, uuidItems };
        if (dirMtimeMs > 0 && !isBrainDirRacy) {
          brainDirListingMemo.set(dir, cachedListing);
        }
      }
      const uuidItems = cachedListing.uuidItems;
      for (let i = 0; i < uuidItems.length; i++) {
        const { cascadeId, logsDir } = uuidItems[i];
        nextBrainUuidSet.add(cascadeId);
        let transcriptPath = '';
        const logsDirSt = statSync(logsDir, { throwIfNoEntry: false });
        const logsDirMtimeMs = logsDirSt ? Math.floor(logsDirSt.mtimeMs || 0) : 0;
        const isLogsDirRacy = logsDirMtimeMs > 0 && Math.abs(nowMs - logsDirMtimeMs) < 50;
        const cachedTp =
          !force && !isLogsDirRacy && logsDirMtimeMs > 0
            ? transcriptPathLookupMemo.get(logsDir)
            : null;
        if (cachedTp && cachedTp.mtimeMs === logsDirMtimeMs) {
          transcriptPath = cachedTp.path;
        } else {
          transcriptPath = resolveTranscriptPathInLogsDir(logsDir) || '';
          if (logsDirMtimeMs > 0 && !isLogsDirRacy) {
            if (
              transcriptPathLookupMemo.size >= MAX_TRANSCRIPT_PATH_LOOKUP_ENTRIES &&
              !transcriptPathLookupMemo.has(logsDir)
            ) {
              const oldestKey = transcriptPathLookupMemo.keys().next().value;
              if (oldestKey !== undefined) transcriptPathLookupMemo.delete(oldestKey);
            }
            transcriptPathLookupMemo.set(logsDir, { mtimeMs: logsDirMtimeMs, path: transcriptPath });
          } else {
            transcriptPathLookupMemo.delete(logsDir);
          }
        }
        if (!transcriptPath) continue;
        let list = map.get(cascadeId);
        if (!list) {
          list = [];
          map.set(cascadeId, list);
        }
        list.push(transcriptPath);
      }
    } catch {
      // 忽略目录读取异常
    }
  }
  knownBrainCascadeSet = nextBrainUuidSet.size > 0 ? nextBrainUuidSet : null;
  knownBrainCascadeSetRootsKey = brainDirs.join('|');

  if (map.size > 0) {
    for (const annDir of getAnnotationDirs()) {
      if (!annDir) continue;
      try {
        const dirSt = statSync(annDir, { throwIfNoEntry: false });
        if (!dirSt) continue;
        const dirMtimeMs = Math.floor(dirSt.mtimeMs || 0);
        let cachedAnn = !force && dirMtimeMs > 0 ? annDirListingMemo.get(annDir) : null;
        if (!cachedAnn || cachedAnn.mtimeMs !== dirMtimeMs) {
          const items = [];
          for (const rawName of readdirSync(annDir)) {
            const name = String(rawName || '');
            if (!name.toLowerCase().endsWith('.pbtxt')) continue;
            items.push({
              cascadeId: name.slice(0, -6).toLowerCase(),
              fullPath: join(annDir, name),
            });
          }
          cachedAnn = { mtimeMs: dirMtimeMs, items };
          if (dirMtimeMs > 0) {
            annDirListingMemo.set(annDir, cachedAnn);
          }
        }
        const items = cachedAnn.items;
        for (let i = 0; i < items.length; i++) {
          const fileList = map.get(items[i].cascadeId);
          if (fileList) {
            fileList.push(items[i].fullPath);
          }
        }
      } catch {
        // 忽略注释目录读取异常
      }
    }
  }
  return map;
}

function readConversationMtime(files = []) {
  let mtimeMs = 0;
  for (const nameOrPath of files) {
    try {
      const fullPath = /[\\/]|^[a-zA-Z]:/.test(nameOrPath)
        ? nameOrPath
        : join(CONVERSATIONS_DIR, nameOrPath);
      const st = statSync(fullPath);
      if (/\.db-wal$/i.test(fullPath) && Number(st?.size || 0) <= 0) continue;
      mtimeMs = Math.max(mtimeMs, Number(st?.mtimeMs || 0));
    } catch {
      // 轨迹文件可能在目录枚举后被宿主删除。
    }
  }
  return mtimeMs;
}

/**
 * 加载并解析跨端（IDE / Standalone / JetBrains）写入的 `.deep_stats_cache.json` 缓存。
 * 使用文件签名 (`mtimeMs + size`) 进行 Memoize，文件未变化时直接返回内存 Map。
 *
 * @returns {Map<string, {cascadeId: string, appSource: string, title: string, lastModifiedMs: number, steps: object[]}>}
 */
export function loadExternalDeepStatsCache() {
  const sigParts = [];
  const existingFiles = [];
  for (const candidate of getDeepStatsCacheCandidates()) {
    try {
      const st = statSync(candidate, { throwIfNoEntry: false });
      if (!st) continue;
      sigParts.push(`${candidate}:${st.mtimeMs || 0}:${st.size || 0}`);
      existingFiles.push(candidate);
    } catch {
      // 忽略 stat 异常
    }
  }
  if (existingFiles.length === 0) {
    return new Map();
  }
  const sig = sigParts.join('|');
  if (externalDeepStatsMemo.sig === sig && externalDeepStatsMemo.convos.size > 0) {
    return externalDeepStatsMemo.convos;
  }

  const convos = new Map();
  const runtimeDisplayMap = new Map();

  for (const filePath of existingFiles) {
    const raw = loadJson(filePath, null);
    if (!raw || typeof raw.perConvo !== 'object' || !raw.perConvo) continue;

    for (const item of Object.values(raw.perConvo)) {
      for (const e of item?.entries || []) {
        const intrinsicDisplay =
          PLACEHOLDER_MAP[e?.modelRuntimeId]?.label ||
          formatGenericModelSlug(e?.modelCanonicalId || e?.model);
        const isSessionDisplayAgg = /^session-display:/i.test(String(e?.modelAggregationId || ''));
        const usableDisplayHint =
          e?.modelDisplayName &&
          !(
            isSessionDisplayAgg &&
            intrinsicDisplay &&
            getBaseModelLabel(e.modelDisplayName) !== getBaseModelLabel(intrinsicDisplay)
          )
            ? e.modelDisplayName
            : '';
        const display =
          usableDisplayHint ||
          intrinsicDisplay ||
          formatGenericModelSlug(e?.modelAggregationId);
        if (!display) continue;
        const base = getBaseModelLabel(display);
        if (e?.modelRuntimeId && !runtimeDisplayMap.has(e.modelRuntimeId)) {
          runtimeDisplayMap.set(e.modelRuntimeId, base);
        }
        if (e?.model && !runtimeDisplayMap.has(e.model)) {
          runtimeDisplayMap.set(e.model, base);
        }
      }
    }

    const titleMap = raw.titleMap || {};
    for (const [fullKey, item] of Object.entries(raw.perConvo)) {
      const rawEntries = item?.entries;
      if (!Array.isArray(rawEntries) || rawEntries.length === 0) continue;
      const colonIdx = fullKey.indexOf(':');
      const appSource = item?.appSource || (colonIdx > 0 ? fullKey.slice(0, colonIdx) : 'ide');
      const cascadeId = (colonIdx > 0 ? fullKey.slice(colonIdx + 1) : fullKey).toLowerCase();
      const mapKey = `${appSource}:${cascadeId}`;
      const existing = convos.get(mapKey);
      if (existing && existing.steps.length >= rawEntries.length) continue;

      const steps = [];
      let lastModifiedMs = 0;
      for (let idx = 0; idx < rawEntries.length; idx++) {
        const e = rawEntries[idx];
        const inputTokens = Math.max(0, Math.floor(Number(e?.inp) || 0));
        const cacheReadTokens = Math.max(0, Math.floor(Number(e?.cache) || 0));
        const responseTokens = Math.max(0, Math.floor(Number(e?.out) || 0));
        const thinkingTokens = Math.max(0, Math.floor(Number(e?.reasoning) || 0));
        const outputTokens = responseTokens + thinkingTokens;
        if (inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) continue;
        const createdAtMs = e?.ts ? Date.parse(e.ts) || 0 : 0;
        if (createdAtMs > lastModifiedMs) lastModifiedMs = createdAtMs;
        const stepIntrinsicLabel =
          PLACEHOLDER_MAP[e?.modelRuntimeId]?.label ||
          formatGenericModelSlug(e?.modelCanonicalId || e?.model);
        const isSessionDisplayAgg = /^session-display:/i.test(String(e?.modelAggregationId || ''));
        const safeStepDisplayName =
          e?.modelDisplayName &&
          !(
            isSessionDisplayAgg &&
            stepIntrinsicLabel &&
            getBaseModelLabel(e.modelDisplayName) !== getBaseModelLabel(stepIntrinsicLabel)
          )
            ? e.modelDisplayName
            : '';
        const resolvedDisplay =
          safeStepDisplayName ||
          stepIntrinsicLabel ||
          runtimeDisplayMap.get(e?.model) ||
          runtimeDisplayMap.get(e?.modelRuntimeId) ||
          formatGenericModelSlug(e?.modelAggregationId) ||
          '';
        const rawUpstreamCandidate = String(e?.model || e?.modelCanonicalId || '').trim();
        const inferredResponseModel =
          /^session:/i.test(String(e?.modelAggregationId || '')) &&
          rawUpstreamCandidate &&
          !/^MODEL_/i.test(rawUpstreamCandidate) &&
          !/\s/.test(rawUpstreamCandidate)
            ? rawUpstreamCandidate
            : '';
        steps.push({
          stepIndex: idx + 1,
          createdAt: e?.ts || '',
          createdAtMs,
          modelKey: e?.modelCanonicalId || e?.model || e?.modelRuntimeId || 'unknown',
          modelDisplayName: resolvedDisplay,
          ...(inferredResponseModel ? { responseModel: inferredResponseModel } : {}),
          apiProvider: e?.provider || '',
          appSource,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          thinkingTokens,
          responseTokens,
        });
      }
      if (steps.length > 0) {
        convos.set(mapKey, {
          cascadeId,
          appSource,
          title: titleMap[fullKey] || titleMap[cascadeId] || cascadeId.slice(0, 8),
          lastModifiedMs,
          steps,
        });
      }
    }
  }

  externalDeepStatsMemo.sig = sig;
  externalDeepStatsMemo.convos = convos;
  return convos;
}

const MAX_CONCURRENT_RPC = 4;
const LEGACY_MIGRATION_BATCH_SIZE = 8;
const stepFieldChecks = new WeakMap();

const MAX_PRESERVED_BREAKDOWN_STEPS = 64;

function extractStaticContextFromStep(st) {
  const bd = st?.contextBreakdown;
  if (!bd || typeof bd !== 'object') return null;
  const sysPrompt = Math.max(0, Number(bd.systemPromptTokens || 0));
  const sysTools = Math.max(0, Number(bd.systemToolsTokens || 0));
  const mcpTools = Math.max(0, Number(bd.mcpToolsTokens || 0));
  const skills = Math.max(0, Number(bd.skillsTokens || 0));
  const userRules = Math.max(0, Number(bd.userRulesTokens || 0));
  const staticSum = sysPrompt + sysTools + mcpTools + skills + userRules;
  if (staticSum <= 0) return null;

  const rawTotal =
    Number(bd.totalTokens || 0) ||
    staticSum +
      Math.max(0, Number(bd.messagesTokens || 0)) ||
    staticSum +
      Math.max(0, Number(bd.userInputTokens || 0)) +
      Math.max(0, Number(bd.assistantTokens || 0)) +
      Math.max(0, Number(bd.toolResultsTokens || 0)) +
      Math.max(0, Number(bd.subagentTokens || 0)) +
      Math.max(0, Number(bd.checkpointTokens || 0));
  const promptTokens =
    Math.max(0, Number(st?.inputTokens || 0)) + Math.max(0, Number(st?.cacheReadTokens || 0));
  const scale =
    rawTotal > 0 && promptTokens >= rawTotal * 0.5 ? promptTokens / rawTotal : 1;

  return {
    systemPromptTokens: Math.round(sysPrompt * scale),
    systemToolsTokens: Math.round(sysTools * scale),
    mcpToolsTokens: Math.round(mcpTools * scale),
    skillsTokens: Math.round(skills * scale),
    userRulesTokens: Math.round(userRules * scale),
  };
}

function isSameHistoricalStep(nextStep, prevStep) {
  if (!nextStep || !prevStep || typeof nextStep !== 'object' || typeof prevStep !== 'object') {
    return false;
  }
  if (Number(nextStep.stepIndex) !== Number(prevStep.stepIndex)) return false;
  if (Boolean(nextStep.isCompactionStep) !== Boolean(prevStep.isCompactionStep)) return false;
  if (
    Number(nextStep.inputTokens || 0) !== Number(prevStep.inputTokens || 0) ||
    Number(nextStep.cacheReadTokens || 0) !== Number(prevStep.cacheReadTokens || 0) ||
    Number(nextStep.outputTokens || 0) !== Number(prevStep.outputTokens || 0)
  ) {
    return false;
  }
  const nextTs = Number(nextStep.createdAtMs || 0);
  const prevTs = Number(prevStep.createdAtMs || 0);
  if (nextTs > 0 && prevTs > 0 && Math.abs(nextTs - prevTs) > 2000) {
    return false;
  }
  return true;
}

/**
 * 宿主只保留末尾一条完整 `gen_metadata` 并裁剪历史拆解；对话运行或回退重扫时，
 * 为当前活跃窗口内（最近压缩前锚点至末尾，最多保留 64 步）完全匹配的未变更历史步保留已缓存的 `contextBreakdown`，
 * 同时维护紧凑的 5 通道静态基线，确保回退到任意较早轮次后上下文窗口拆解不归零。
 */
function preserveCachedContextTelemetry(steps, prev) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return {
      steps,
      lastKnownStaticContext: prev?.lastKnownStaticContext || null,
    };
  }

  let preservedSteps = steps;
  const prevSteps = Array.isArray(prev?.steps) ? prev.steps : [];
  if (prevSteps.length > 0 && (!prev?._stepFlags || prev._stepFlags.hasAnyContextBreakdown)) {
    const prevWithBdByIdx = new Map();
    for (const ps of prevSteps) {
      if (!ps || typeof ps !== 'object' || !ps.contextBreakdown) continue;
      const idx = Number(ps.stepIndex);
      if (Number.isFinite(idx)) {
        prevWithBdByIdx.set(idx, ps);
      }
    }

    if (prevWithBdByIdx.size > 0) {
      let lastCompIdx = -1;
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        if (steps[i]?.isCompactionStep) {
          lastCompIdx = i;
          break;
        }
      }
      let keepStartIdx = Math.max(0, steps.length - MAX_PRESERVED_BREAKDOWN_STEPS);
      if (lastCompIdx >= 0) {
        const anchorIdx = Math.max(0, lastCompIdx - 1);
        keepStartIdx = Math.max(keepStartIdx, anchorIdx);
      }

      let mutated = false;
      const nextList = steps.map((st, pos) => {
        if (!st || st.isCompactionStep || st.contextBreakdown || pos < keepStartIdx) {
          return st;
        }
        const idx = Number(st.stepIndex);
        const matchedPrev = Number.isFinite(idx) ? prevWithBdByIdx.get(idx) : null;
        if (!matchedPrev || !isSameHistoricalStep(st, matchedPrev)) {
          return st;
        }
        mutated = true;
        return {
          ...st,
          contextBreakdown: matchedPrev.contextBreakdown,
          ...(!st.reportedContextLimitTokens && matchedPrev.reportedContextLimitTokens
            ? {
                reportedContextLimitTokens: matchedPrev.reportedContextLimitTokens,
                maxContextBudgetTokens: matchedPrev.maxContextBudgetTokens,
              }
            : {}),
        };
      });
      if (mutated) {
        preservedSteps = nextList;
      }
    }
  }

  let lastKnownStaticContext = null;
  for (let i = preservedSteps.length - 1; i >= 0; i -= 1) {
    const extracted = extractStaticContextFromStep(preservedSteps[i]);
    if (extracted) {
      lastKnownStaticContext = extracted;
      break;
    }
  }
  if (!lastKnownStaticContext && prev?.lastKnownStaticContext) {
    lastKnownStaticContext = prev.lastKnownStaticContext;
  }

  return { steps: preservedSteps, lastKnownStaticContext };
}

/**
 * 将旧版缓存签名中 0 字节 `.db-wal` 的非零 mtime 规范化为 `|0:0`（仅当主库签名和 `walSize=0` 完全一致时生效），
 * 避免从 PR #38 前升级后把数百个未变更的本地 SQLite 历史库一次性全部重扫。
 *
 * @param {string} sigStr
 * @returns {string}
 */
export function normalizeEmptyWalSqliteSig(sigStr) {
  const s = String(sigStr || '');
  if (!s.includes(':sqlite:')) return s;
  return s.replace(/\|\d+:0(?=~fb:|$)/, '|0:0');
}

const MAX_SUBAGENT_RECONCILE_DEPTH = 4;
const FAILED_RPC_COOLDOWN_MS = 60_000;
const ACTIVE_FAILED_RPC_COOLDOWN_MS = 15_000;
const REMOTE_FAILED_RPC_COOLDOWN_MS = 15 * 60_000;
const REMOTE_ACTIVE_FAILED_RPC_COOLDOWN_MS = 30_000;
const NOT_FOUND_RPC_COOLDOWN_MS = 30 * 60_000;
const REMOTE_TRAJECTORY_RPC_TIMEOUT_MS = 12_000;
const REMOTE_POLL_TRAJECTORY_BUDGET_MS = 18_000;
const REMOTE_MIN_REMAINING_BUDGET_MS = 2_500;
const REMOTE_BACKGROUND_FETCH_LIMIT = 2;
const REMOTE_CONSECUTIVE_TIMEOUT_BREAKER = 2;
const TRANSCRIPT_TAIL_MAX_BYTES = 96 * 1024;
const MAX_TRANSCRIPT_MEMO_ENTRIES = 64;
export const SQLITE_UNCHANGED_RUNNING_MIN_BYTES = 1 * 1024 * 1024;
export const SQLITE_UNCHANGED_RUNNING_RECHECK_MS = 10_000;
export const LARGE_SQLITE_THROTTLE_BYTES = 16 * 1024 * 1024;
export const HUGE_SQLITE_THROTTLE_BYTES = 48 * 1024 * 1024;
export const LARGE_SQLITE_FULL_SCAN_INTERVAL_MS = 8_000;
export const HUGE_SQLITE_FULL_SCAN_INTERVAL_MS = 15_000;
const MAX_SQLITE_FULL_READ_MEMO = 256;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const failedFetchCooldownMap = new Map();
const liveActivityMemo = new Map();
const liveActivitySourceStepIdx = new WeakMap();
const transcriptTailMemo = new Map();
const swarmManifestMemo = new Map();
const sqliteFullReadAtMemo = new Map();
let lastKnownLocalLiveCascadeIds = null;

function recordSqliteFullReadAt(cidLower, timestampMs = Date.now()) {
  if (!cidLower) return;
  sqliteFullReadAtMemo.delete(cidLower);
  sqliteFullReadAtMemo.set(cidLower, timestampMs);
  while (sqliteFullReadAtMemo.size > MAX_SQLITE_FULL_READ_MEMO) {
    const oldestKey = sqliteFullReadAtMemo.keys().next().value;
    if (oldestKey === undefined) break;
    sqliteFullReadAtMemo.delete(oldestKey);
  }
}

export function shouldThrottleRunningSqliteScan({
  dbPath = '',
  dbTotalBytes = 0,
  sqliteAvailable = false,
  cached = null,
  sigMatches = false,
  isRunning = false,
  forceRefresh = false,
  nowMs = 0,
  lastFullReadMs = 0,
} = {}) {
  if (
    forceRefresh ||
    !dbPath ||
    !sqliteAvailable ||
    !cached ||
    !(cached.steps?.length > 0) ||
    !isRunning ||
    !cached.wasRunning ||
    !(lastFullReadMs > 0)
  ) {
    return { throttle: false, reason: 'none' };
  }
  const totalBytes = Number(dbTotalBytes || 0);
  const rawElapsedMs = Number(nowMs || 0) - Number(lastFullReadMs || 0);
  if (rawElapsedMs < 0) {
    return { throttle: false, reason: 'none' };
  }
  const elapsedMs = rawElapsedMs;
  if (totalBytes >= HUGE_SQLITE_THROTTLE_BYTES && elapsedMs < HUGE_SQLITE_FULL_SCAN_INTERVAL_MS) {
    return {
      throttle: true,
      reason: 'huge-db-cooldown',
      intervalMs: HUGE_SQLITE_FULL_SCAN_INTERVAL_MS,
    };
  }
  if (totalBytes >= LARGE_SQLITE_THROTTLE_BYTES && elapsedMs < LARGE_SQLITE_FULL_SCAN_INTERVAL_MS) {
    return {
      throttle: true,
      reason: 'large-db-cooldown',
      intervalMs: LARGE_SQLITE_FULL_SCAN_INTERVAL_MS,
    };
  }
  if (
    sigMatches &&
    totalBytes >= SQLITE_UNCHANGED_RUNNING_MIN_BYTES &&
    elapsedMs < SQLITE_UNCHANGED_RUNNING_RECHECK_MS
  ) {
    return {
      throttle: true,
      reason: 'unchanged-running-cooldown',
      intervalMs: SQLITE_UNCHANGED_RUNNING_RECHECK_MS,
    };
  }
  return { throttle: false, reason: 'none' };
}

/**
 * 收集目标端点当前仍存活的原始会话源 ID 集合（供「重建缓存」区分“存活待重扫会话”和“原对话已被删除需永久归档留存会话”）。
 *
 * @param {object|null} [endpoint=null]
 * @returns {Set<string> | null}
 */
export function collectAuthoritativeLiveCascadeIds(endpoint = null) {
  if (endpoint && endpoint.isRemote) {
    return endpoint.lastKnownLiveCascadeIds instanceof Set
      ? new Set(endpoint.lastKnownLiveCascadeIds)
      : null;
  }
  const hasAnyLocalConvDir = getConversationDirs({ force: true }).some((dir) => existsSync(dir));
  localSummaryMemo.rootsKey = '';
  localSummaryMemo.sig = '';
  localSummaryMemo.byRootsKey.clear();
  convDirListingMemo.clear();
  brainDirListingMemo.clear();
  transcriptPathLookupMemo.clear();
  annDirListingMemo.clear();
  swarmManifestNegMemo.clear();
  const diskConvMap = discoverLocalConversationFiles();
  const localSnap = readLocalSummarySnapshot();
  if (!hasAnyLocalConvDir && diskConvMap.size === 0 && !localSnap.available) {
    return lastKnownLocalLiveCascadeIds instanceof Set
      ? new Set(lastKnownLocalLiveCascadeIds)
      : null;
  }
  const liveIds = new Set();
  for (const id of diskConvMap.keys()) liveIds.add(String(id).toLowerCase());
  for (const id of localSnap.byId.keys()) liveIds.add(String(id).toLowerCase());
  const localStore = getEndpointCacheStore(null);
  const cachedEntries = localStore.listCachedTrajectoryEntries();
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [rawKey, entry] of cachedEntries) {
      const lower = String(rawKey || '').toLowerCase();
      if (!lower) continue;
      if (liveIds.has(lower)) {
        for (const ref of entry?.subagentRefs || []) {
          const refLower = String(ref?.cascadeId || '').trim().toLowerCase();
          if (refLower && !liveIds.has(refLower)) {
            liveIds.add(refLower);
            expanded = true;
          }
        }
      } else {
        const parentLower = String(entry?.parentConversationId || entry?.parentCascadeId || '')
          .trim()
          .toLowerCase();
        const rootLower = String(entry?.rootConversationId || '').trim().toLowerCase();
        if (
          (parentLower && liveIds.has(parentLower)) ||
          (rootLower && liveIds.has(rootLower))
        ) {
          liveIds.add(lower);
          expanded = true;
        }
      }
    }
  }
  return liveIds;
}

export function clearScannerRuntimeMemos(endpointId = null) {
  if (endpointId && endpointId !== 'local') {
    const ep = getRegisteredRemoteEndpoint(endpointId);
    if (ep) {
      ep.failedFetchCooldownMap.clear();
      ep.liveActivityMemo.clear();
      ep.lastKnownLiveCascadeIds = null;
    }
    return;
  }
  failedFetchCooldownMap.clear();
  liveActivityMemo.clear();
  transcriptTailMemo.clear();
  swarmManifestMemo.clear();
  swarmManifestNegMemo.clear();
  convDirListingMemo.clear();
  brainDirListingMemo.clear();
  transcriptPathLookupMemo.clear();
  annDirListingMemo.clear();
  sqliteFullReadAtMemo.clear();
  knownBrainCascadeSet = null;
  lastKnownLocalLiveCascadeIds = null;
}

function findSwarmMembersPath(cascadeId) {
  if (!cascadeId) return '';
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return '';
  const dirs = getBrainDirs();
  if (
    knownBrainCascadeSet &&
    knownBrainCascadeSetRootsKey === dirs.join('|') &&
    !knownBrainCascadeSet.has(normId)
  ) {
    return '';
  }
  let bestPath = '';
  let bestMtime = -1;
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, normId, '.system_generated', 'swarm', 'members.json');
    if (!existsSync(candidate)) continue;
    if (dirs.length === 1) return candidate;
    try {
      const mtime = Number(statSync(candidate)?.mtimeMs || 0);
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestPath = candidate;
      }
    } catch {
      if (!bestPath) bestPath = candidate;
    }
  }
  return bestPath;
}

/**
 * 按会话 ID 精确读取本地 `brain/<cascadeId>/.system_generated/swarm/members.json` 蜂群花名册（O(1) 定点读取 + `mtimeMs + size` 缓存）。
 *
 * @param {string} cascadeId
 * @returns {{
 *   title: string,
 *   coordinator: object|null,
 *   membersByCid: Map<string, object>,
 *   membersByName: Map<string, object>,
 *   workerRefs: Array<object>
 * } | null}
 */
export function readSwarmManifestForCascade(cascadeId) {
  if (!cascadeId) return null;
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return null;
  const membersPath = findSwarmMembersPath(normId);
  if (!membersPath) {
    swarmManifestMemo.delete(normId);
    return null;
  }
  try {
    const st = statSync(membersPath);
    const mtimeMs = Number(st?.mtimeMs || 0);
    const size = Number(st?.size || 0);
    const cached = swarmManifestMemo.get(normId);
    if (
      cached &&
      cached.path === membersPath &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size &&
      size > 0
    ) {
      return cached.manifest;
    }
    const raw = readFileSync(membersPath, 'utf8');
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return null;

    const title = String(parsed.title || '').trim();
    const rawMembers = parsed.members && typeof parsed.members === 'object' ? parsed.members : {};
    const membersByCid = new Map();
    const membersByName = new Map();
    const workerRefs = [];
    let coordinator = null;

    for (const [rawKey, m] of Object.entries(rawMembers)) {
      if (!m || typeof m !== 'object') continue;
      const memberName = String(m.name || rawKey || '').replace(/^@+/, '').trim();
      const cid = String(m.conversation_id || m.conversationId || '').trim().toLowerCase();
      if (!cid || !UUID_RE.test(cid)) continue;
      const role = String(m.role || '').trim().toLowerCase();
      const wakeMode = String(m.wake_mode || m.wakeMode || '').trim().toLowerCase();
      const killed = Boolean(m.killed);
      const workspaceMode = String(m.workspace_mode || m.workspaceMode || 'inherit').trim();
      const model = String(m.applied_model || m.model || m.desired_model || '').trim();
      const entry = {
        memberName,
        conversationId: cid,
        role,
        wakeMode,
        killed,
        workspaceMode,
        model,
      };
      membersByCid.set(cid, entry);
      if (memberName) {
        membersByName.set(memberName.toLowerCase(), entry);
      }
      if (role === 'coordinator' || cid === normId) {
        coordinator = entry;
      } else {
        workerRefs.push({
          cascadeId: cid,
          role: memberName ? `Swarm Worker (${memberName})` : 'Swarm Worker',
          typeName: 'worker',
          memberName,
          createdTimeMs: 0,
          spawnOrder: null,
        });
      }
    }

    const manifest = { title, coordinator, membersByCid, membersByName, workerRefs };
    if (swarmManifestMemo.size >= MAX_TRANSCRIPT_MEMO_ENTRIES && !swarmManifestMemo.has(normId)) {
      const oldestKey = swarmManifestMemo.keys().next().value;
      if (oldestKey !== undefined) swarmManifestMemo.delete(oldestKey);
    }
    swarmManifestMemo.set(normId, { path: membersPath, mtimeMs, size, manifest });
    return manifest;
  } catch {
    return null;
  }
}

function findTranscriptPath(cascadeId) {
  if (!cascadeId) return '';
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return '';
  const dirs = getBrainDirs();
  let bestPath = '';
  let bestMtime = -1;
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = resolveTranscriptPathInLogsDir(
      join(dir, normId, '.system_generated', 'logs')
    );
    if (!candidate) continue;
    if (dirs.length === 1) return candidate;
    try {
      const mtime = Number(statSync(candidate)?.mtimeMs || 0);
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestPath = candidate;
      }
    } catch {
      if (!bestPath) bestPath = candidate;
    }
  }
  return bestPath;
}

function inferConversationAppSource(diskFiles = [], extMatch = null) {
  for (const filePath of Array.isArray(diskFiles) ? diskFiles : []) {
    const s = String(filePath || '');
    if (/[\\/]antigravity-(?:cli|acp)(?:[\\/]|$)/i.test(s)) return 'cli';
    if (/[\\/]antigravity-ide(?:[\\/]|$)/i.test(s)) return 'ide';
  }
  if (extMatch?.appSource && extMatch.appSource !== 'standalone') {
    return extMatch.appSource;
  }
  return '';
}

function extractOfflineUserTitle(rawContent) {
  return extractShortPromptTitle(rawContent, 48, { firstLineOnly: true });
}

const MAX_TITLE_PROBE_CACHE = 2000;
const titleProbeCache = new Map();

function isMeaningfulTitle(rawTitle, cidLower = '') {
  const clean = String(rawTitle || '').trim();
  if (!clean) return false;
  const low = clean.toLowerCase();
  if (cidLower && (low === cidLower || low === cidLower.slice(0, 8))) return false;
  if (UUID_RE.test(clean)) return false;
  return true;
}

function pickFirstMeaningfulTitle(cidLower, candidates = []) {
  for (const cand of candidates) {
    if (isMeaningfulTitle(cand, cidLower)) {
      return String(cand).trim();
    }
  }
  return '';
}

function extractFirstStepTurnTitle(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!st) continue;
    const raw = st.turnPromptClean || st.turnPrompt || '';
    if (!raw) continue;
    const title = extractOfflineUserTitle(raw);
    if (title) return title;
  }
  return '';
}

function readLocalTranscriptHeadTitle(cidLower) {
  if (!cidLower || !UUID_RE.test(cidLower)) return '';
  const transcriptPath = findTranscriptPath(cidLower);
  if (!transcriptPath || !existsSync(transcriptPath)) return '';
  try {
    const fd = openSync(transcriptPath, 'r');
    let chunk = '';
    try {
      const buf = Buffer.allocUnsafe(32768);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead > 0) chunk = buf.toString('utf8', 0, bytesRead);
    } finally {
      closeSync(fd);
    }
    if (!chunk) return '';
    for (const rawLine of chunk.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || !trimmed.startsWith('{')) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const upperType = String(parsed?.type || '').toUpperCase();
      if (
        upperType === 'USER_INPUT' ||
        upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        (parsed?.userInput && typeof parsed.userInput === 'object')
      ) {
        const title = extractOfflineUserTitle(
          typeof parsed.content === 'string'
            ? parsed.content
            : parsed.userInput?.userResponse || ''
        );
        if (title) return title;
      }
    }
  } catch {
    // 忽略单文件头部读取异常
  }
  return '';
}

function probeLocalFallbackTitle(cidLower, mtimeSig = 0) {
  if (!cidLower) return '';
  const sig = Number(mtimeSig) || 0;
  const cached = titleProbeCache.get(cidLower);
  if (cached && cached.sig === sig) {
    return cached.title;
  }
  const annTitle = readAnnotationTitleForCascade(cidLower);
  const resolved = isMeaningfulTitle(annTitle, cidLower)
    ? String(annTitle).trim()
    : readLocalTranscriptHeadTitle(cidLower);
  const finalTitle = isMeaningfulTitle(resolved, cidLower) ? String(resolved).trim() : '';
  if (titleProbeCache.size >= MAX_TITLE_PROBE_CACHE && !titleProbeCache.has(cidLower)) {
    const oldestKey = titleProbeCache.keys().next().value;
    if (oldestKey !== undefined) titleProbeCache.delete(oldestKey);
  }
  titleProbeCache.set(cidLower, { sig, title: finalTitle });
  return finalTitle;
}

function hasLocalSqliteDb(diskFiles = []) {
  return Array.isArray(diskFiles) && diskFiles.some((f) => /\.db$/i.test(String(f || '')));
}

function hasLocalPbFile(diskFiles = []) {
  return Array.isArray(diskFiles) && diskFiles.some((f) => /\.pb$/i.test(String(f || '')));
}

/**
 * 计算本地 `.pb` 与 `transcript.jsonl` 辅助轨迹文件的复合签名（`mtimeMs + size`）。
 * 仅在会话不存在有效 SQLite 主库、或同时存在 `.pb` / 处于 `offlineTranscriptFallback` 模式时按需调用，
 * 确保主 `.db` 因 `database is locked` 沦为空壳而实际数据写入 `.pb` + `transcript.jsonl` 时仍能实时感知变更。
 *
 * @param {string[]} [diskFiles=[]]
 * @returns {{ mtimeMs: number, sig: string }}
 */
function computeFallbackDiskInfo(diskFiles = []) {
  if (!Array.isArray(diskFiles) || diskFiles.length === 0) {
    return { mtimeMs: 0, sig: '' };
  }
  let mtimeMs = 0;
  const parts = [];
  for (const rawPath of diskFiles) {
    const p = String(rawPath || '').trim();
    const isPb = /\.pb$/i.test(p);
    const isTranscript = /\.jsonl$/i.test(p);
    if (!isPb && !isTranscript) continue;
    try {
      const fullPath = /[\\/]|^[a-zA-Z]:/.test(p) ? p : join(CONVERSATIONS_DIR, p);
      const st = statSync(fullPath, { throwIfNoEntry: false });
      if (!st) continue;
      const m = Number(st.mtimeMs || 0);
      const sz = Number(st.size || 0);
      if (m > mtimeMs) mtimeMs = m;
      parts.push(`${isPb ? 'p' : 't'}:${Math.floor(m)}:${sz}`);
    } catch {
      // 忽略单文件瞬时 stat 异常
    }
  }
  if (parts.length > 1) parts.sort();
  return { mtimeMs, sig: parts.join(',') };
}

function resolveBestSqliteDbInfo(diskFiles = [], { skipMissingWalFromListing = false } = {}) {
  if (!Array.isArray(diskFiles) || diskFiles.length === 0) return null;
  let walPathsLower = null;
  if (skipMissingWalFromListing) {
    for (let i = 0; i < diskFiles.length; i++) {
      const s = String(diskFiles[i] || '').trim();
      if (/\.db-wal$/i.test(s)) {
        if (!walPathsLower) walPathsLower = new Set();
        const fullWal = /[\\/]|^[a-zA-Z]:/.test(s) ? s : join(CONVERSATIONS_DIR, s);
        walPathsLower.add(fullWal.toLowerCase());
      }
    }
  }
  let best = null;
  for (let i = 0; i < diskFiles.length; i++) {
    const p = String(diskFiles[i] || '').trim();
    if (!/\.db$/i.test(p)) continue;
    const fullPath = /[\\/]|^[a-zA-Z]:/.test(p) ? p : join(CONVERSATIONS_DIR, p);
    const skipWalCheck =
      skipMissingWalFromListing &&
      (!walPathsLower || !walPathsLower.has(`${fullPath.toLowerCase()}-wal`));
    const { info: walInfo, dbStat, walStat } = computeSqliteWalSigWithStats(fullPath, { skipWalCheck });
    if (!walInfo.exists) continue;
    if (!best || walInfo.mtimeMs > best.mtimeMs) {
      best = {
        dbPath: fullPath,
        mtimeMs: walInfo.mtimeMs,
        sig: walInfo.sig,
        totalBytes: Number(walInfo.totalBytes || 0),
        dbStat,
        walStat,
        skipWalCheck,
      };
    }
  }
  return best;
}

function readUnstattedOtherDiskMtime(diskFiles = [], { skipDb = false, skipFallback = false } = {}) {
  let mtimeMs = 0;
  for (const nameOrPath of diskFiles) {
    if (skipDb && /\.(?:db|db-wal)$/i.test(nameOrPath)) continue;
    if (skipFallback && /\.(?:pb|jsonl)$/i.test(nameOrPath)) continue;
    try {
      const fullPath = /[\\/]|^[a-zA-Z]:/.test(nameOrPath)
        ? nameOrPath
        : join(CONVERSATIONS_DIR, nameOrPath);
      const st = statSync(fullPath, { throwIfNoEntry: false });
      if (!st) continue;
      if (/\.db-wal$/i.test(fullPath) && Number(st.size || 0) <= 0) continue;
      mtimeMs = Math.max(mtimeMs, Number(st.mtimeMs || 0));
    } catch {
      // 忽略异常
    }
  }
  return mtimeMs;
}

function findBestSqliteDbPath(diskFiles = []) {
  return resolveBestSqliteDbInfo(diskFiles)?.dbPath || '';
}

function inferAppSourceFromSummary(sourceEnum = '', diskFiles = [], fallback = '', appDataDir = '') {
  if (ACP_APP_DATA_PATH_RE.test(appDataDir)) return 'cli';
  const fromDisk = inferConversationAppSource(diskFiles, null);
  if (fromDisk) return fromDisk;
  const src = String(sourceEnum || '').toUpperCase();
  if (src.includes('CLI')) return 'cli';
  if (src.includes('VSCODE') || src.includes('JETBOX') || src.includes('VISUAL_STUDIO')) {
    return 'ide';
  }
  return fallback || 'standalone';
}

function enrichSqliteStepsFromTranscriptIfNeeded(cidLower, sqliteSteps) {
  if (!cidLower || !Array.isArray(sqliteSteps) || sqliteSteps.length === 0) {
    return { firstUserTitle: '' };
  }
  const needsTranscriptBackfill = sqliteSteps.some(
    (s) =>
      (s?.type === 'CORTEX_STEP_TYPE_USER_INPUT' && !s.userInput) ||
      (s?.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && !s.content && !s.systemMessage) ||
      (s?.metadata?.modelUsage && !s.metadata.modelUsage.model)
  );
  if (!needsTranscriptBackfill) {
    return { firstUserTitle: '' };
  }
  const transcriptPath = findTranscriptPath(cidLower);
  if (!transcriptPath) {
    return { firstUserTitle: '' };
  }
  const transcriptStat = statSync(transcriptPath, { throwIfNoEntry: false });
  if (
    !transcriptStat ||
    !transcriptStat.isFile() ||
    transcriptStat.size > MAX_TRANSCRIPT_BACKFILL_BYTES
  ) {
    return { firstUserTitle: '' };
  }
  let raw = '';
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return { firstUserTitle: '' };
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return { firstUserTitle: '' };
  }

  let firstUserTitle = '';
  const byStepIdx = new Map();
  let lineOrdinal = 0;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object') continue;
      const idx = Number.isFinite(Number(parsed.step_index))
        ? Number(parsed.step_index)
        : lineOrdinal;
      lineOrdinal += 1;
      byStepIdx.set(idx, parsed);
      const upperType = String(parsed.type || '').trim().toUpperCase();
      if (
        !firstUserTitle &&
        (upperType === 'USER_INPUT' ||
          upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
          (parsed.userInput && typeof parsed.userInput === 'object'))
      ) {
        firstUserTitle = extractOfflineUserTitle(
          typeof parsed.content === 'string'
            ? parsed.content
            : parsed.userInput?.userResponse || ''
        );
      }
    } catch {
      // 忽略损坏 JSON 行
    }
  }

  let maxSqliteIdx = -1;
  for (const sq of sqliteSteps) {
    const sIdx = Number(sq?.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? sq?.idx);
    if (Number.isFinite(sIdx) && sIdx > maxSqliteIdx) maxSqliteIdx = sIdx;
    const tLine = byStepIdx.get(sIdx);
    if (!tLine) continue;
    if (sq.type === 'CORTEX_STEP_TYPE_USER_INPUT' && !sq.userInput) {
      if (typeof tLine.content === 'string') sq.content = tLine.content;
      if (tLine.userInput) sq.userInput = tLine.userInput;
      if (Array.isArray(tLine.media)) sq.media = tLine.media;
    } else if (
      sq.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' &&
      !sq.content &&
      typeof tLine.content === 'string'
    ) {
      sq.content = tLine.content;
    } else if (sq.metadata?.modelUsage && !sq.metadata.modelUsage.model) {
      const fallbackModel = String(tLine.model || tLine.generator_model || '').trim();
      if (fallbackModel) sq.metadata.modelUsage.model = fallbackModel;
    }
  }

  return { firstUserTitle };
}

function filterClonedTrajectorySteps(rawSteps, generatorMeta, targetCidLower) {
  if (!targetCidLower) {
    return { steps: rawSteps || [], generatorMeta: generatorMeta || [] };
  }
  const filteredSteps = (rawSteps || []).filter((s) => {
    const originCid = String(s?.metadata?.sourceTrajectoryStepInfo?.cascadeId || '')
      .trim()
      .toLowerCase();
    return !originCid || originCid === targetCidLower;
  });
  const filteredGen = (generatorMeta || []).filter((gm) => {
    const gmCid = String(gm?.chatModel?.customMetadata?.cascade_id || '')
      .trim()
      .toLowerCase();
    return !gmCid || gmCid === targetCidLower;
  });
  return { steps: filteredSteps, generatorMeta: filteredGen };
}

function unwrapOfflineToolArgString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // 忽略非标准二次转义
    }
  }
  return trimmed.replace(/^"+|"+$/g, '').trim();
}

function extractSubagentRefsFromTranscriptLines(transcriptLines = [], baseSteps = [], cidLower = '') {
  const refs = extractSubagentRefsFromSteps(baseSteps);
  const byCid = new Map(refs.map((r) => [r.cascadeId, r]));
  let nextOrder = refs.length;
  const pendingSpecs = [];
  const pendingByCallId = new Map();

  for (const line of transcriptLines || []) {
    if (!line || typeof line !== 'object') continue;
    const createdTimeMs = parseIsoMs(line.created_at || line.createdAt) || 0;
    const toolCalls = Array.isArray(line.tool_calls) ? line.tool_calls : [];
    for (const tc of toolCalls) {
      const name = String(tc?.name || tc?.tool_name || '').trim().toLowerCase();
      if (name === 'invoke_subagent' || name === 'default_api:invoke_subagent') {
        const args = tc?.args || tc?.arguments || {};
        const callId = String(tc?.id || tc?.call_id || tc?.tool_call_id || '').trim();
        const spec = {
          callId,
          role: unwrapOfflineToolArgString(args.Role ?? args.role ?? ''),
          typeName: unwrapOfflineToolArgString(args.TypeName ?? args.typeName ?? ''),
          createdTimeMs,
          consumed: false,
        };
        pendingSpecs.push(spec);
        if (callId) pendingByCallId.set(callId, spec);
      }
    }
    const content = typeof line.content === 'string' ? line.content : '';
    if (content && content.includes('Created the following subagent')) {
      const resultCallId = String(line.tool_call_id || line.call_id || '').trim();
      const matches = content.matchAll(
        /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi
      );
      for (const m of matches) {
        const subCid = String(m[1] || '').trim().toLowerCase();
        if (!subCid || subCid === cidLower) continue;
        let spec = null;
        if (resultCallId && pendingByCallId.has(resultCallId)) {
          const direct = pendingByCallId.get(resultCallId);
          if (direct && !direct.consumed) {
            direct.consumed = true;
            spec = direct;
          }
        }
        if (!spec) {
          while (pendingSpecs.length > 0 && pendingSpecs[0].consumed) {
            pendingSpecs.shift();
          }
          spec = pendingSpecs.shift() || null;
          if (spec) spec.consumed = true;
        }
        const prev = byCid.get(subCid);
        const merged = {
          cascadeId: subCid,
          role: spec?.role || prev?.role || '',
          typeName: spec?.typeName || prev?.typeName || '',
          createdTimeMs: createdTimeMs || spec?.createdTimeMs || prev?.createdTimeMs || 0,
          spawnOrder: prev ? prev.spawnOrder : nextOrder++,
        };
        byCid.set(subCid, merged);
      }
    }
  }

  const swarmManifest = cidLower ? readSwarmManifestForCascade(cidLower) : null;
  if (swarmManifest?.workerRefs?.length) {
    for (const wRef of swarmManifest.workerRefs) {
      if (wRef?.cascadeId && !byCid.has(wRef.cascadeId)) {
        byCid.set(wRef.cascadeId, wRef);
      }
    }
  }
  return Array.from(byCid.values());
}

/**
 * 当 Language Server RPC 离线、跨端不可达（如 `agy` CLI 独立会话目录）或本地 `.db` 因初始化锁冲突降级为 `.pb` 空壳时，
 * 优先融合本地可用 SQLite、`conversation_summaries.db`、`annotations/<id>.pbtxt` 与 `transcript.jsonl`
 * （及可选 `.deep_stats_cache.json`）恢复模型步骤、Token 消耗、轮次提问、派生子代理与真实标题。
 */
function loadOfflineTranscriptConversation(
  conv,
  diskFiles,
  externalByLower,
  localSummary = null,
  { skipSqlite = false } = {}
) {
  const cidLower = String(conv?.cascadeId || '').trim().toLowerCase();
  if (!cidLower) return null;
  const extMatch = externalByLower?.get(cidLower) || null;
  const sqliteDbPath = skipSqlite ? '' : findBestSqliteDbPath(diskFiles);
  const sqliteTraj = sqliteDbPath ? readLocalSqliteTrajectory(sqliteDbPath) : null;
  const transcriptPath = findTranscriptPath(cidLower);

  const transcriptLines = transcriptPath ? readTranscriptJsonlLines(transcriptPath) : [];

  if (!sqliteTraj && transcriptLines.length === 0 && !extMatch) {
    return null;
  }

  let firstUserTitle = '';
  const transcriptByStepIdx = new Map();
  for (let rawIdx = 0; rawIdx < transcriptLines.length; rawIdx++) {
    const line = transcriptLines[rawIdx];
    const sIdx = Number.isFinite(Number(line.step_index)) ? Number(line.step_index) : rawIdx;
    transcriptByStepIdx.set(sIdx, line);
    const upperType = String(line.type || '').trim().toUpperCase();
    if (
      !firstUserTitle &&
      (upperType === 'USER_INPUT' ||
        upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        (line.userInput && typeof line.userInput === 'object'))
    ) {
      firstUserTitle = extractOfflineUserTitle(
        typeof line.content === 'string' ? line.content : line.userInput?.userResponse || ''
      );
    }
  }

  let steps = [];
  let fromSqlite = false;

  if (sqliteTraj && sqliteTraj.steps.length > 0) {
    fromSqlite = true;
    const sqliteRawSteps = [];
    let maxSqliteStepIdx = -1;
    let modelOrdinal = 0;

    for (const sq of sqliteTraj.steps) {
      const sIdx = Number(sq.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? sq.idx);
      if (Number.isFinite(sIdx) && sIdx > maxSqliteStepIdx) {
        maxSqliteStepIdx = sIdx;
      }
      const tLine = transcriptByStepIdx.get(sIdx) || null;
      if (sq.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
        sqliteRawSteps.push({
          type: sq.type,
          status: sq.status,
          ...(typeof tLine?.content === 'string' ? { content: tLine.content } : {}),
          ...(tLine?.userInput ? { userInput: tLine.userInput } : {}),
          ...(Array.isArray(tLine?.media) ? { media: tLine.media } : {}),
          metadata: sq.metadata,
        });
        continue;
      }
      if (sq.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') {
        const sysText =
          typeof sq.content === 'string' && sq.content
            ? sq.content
            : typeof tLine?.content === 'string'
              ? tLine.content
              : '';
        if (sysText) {
          sqliteRawSteps.push({
            type: sq.type,
            status: sq.status,
            content: sysText,
            metadata: sq.metadata,
          });
        }
        continue;
      }
      if (sq.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
        sqliteRawSteps.push({
          type: sq.type,
          status: sq.status,
          ...(sq.errorMessage ? { errorMessage: sq.errorMessage } : {}),
          ...(typeof tLine?.error === 'string' && tLine.error ? { error: tLine.error } : {}),
          ...(typeof tLine?.content === 'string' && tLine.content ? { content: tLine.content } : {}),
          metadata: sq.metadata,
        });
        continue;
      }

      const rawUsage = sq.metadata?.modelUsage || sq.metadata?.retryInfos?.[0]?.usage;
      if (rawUsage) {
        const deepStep = extMatch?.steps?.[modelOrdinal] || null;
        modelOrdinal += 1;
        const mu = { ...rawUsage };
        if (!mu.model) {
          const fallbackModel = String(
            tLine?.model || tLine?.generator_model || deepStep?.modelKey || ''
          ).trim();
          if (fallbackModel) mu.model = fallbackModel;
        }
        if (!mu.responseModel && (tLine?.response_model || deepStep?.responseModel)) {
          mu.responseModel = String(tLine?.response_model || deepStep?.responseModel).trim();
        }
        sqliteRawSteps.push({
          type: sq.type,
          status: sq.status,
          plannerResponse: {
            response: typeof tLine?.content === 'string' ? tLine.content : '',
            thinking: typeof tLine?.thinking === 'string' ? tLine.thinking : '',
            toolCalls: Array.isArray(tLine?.tool_calls) ? tLine.tool_calls : [],
          },
          metadata: {
            ...sq.metadata,
            modelUsage: mu,
          },
        });
      }
    }

    // 补充可能已刷入 transcript.jsonl 但尚未刷入 SQLite 的尾部步骤
    for (const [sIdx, line] of transcriptByStepIdx.entries()) {
      if (sIdx <= maxSqliteStepIdx) continue;
      const upperType = String(line.type || '').trim().toUpperCase();
      if (
        upperType === 'USER_INPUT' ||
        upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        (line.userInput && typeof line.userInput === 'object') ||
        upperType === 'SYSTEM_MESSAGE' ||
        upperType === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' ||
        upperType === 'ERROR_MESSAGE' ||
        upperType === 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
      ) {
        sqliteRawSteps.push(line);
      } else if (
        line.input_tokens !== undefined ||
        line.cache_read_tokens !== undefined ||
        line.output_tokens !== undefined
      ) {
        const tailStatus = String(line.status || '').trim().toUpperCase();
        sqliteRawSteps.push({
          type:
            upperType === 'CHECKPOINT' || upperType === 'CORTEX_STEP_TYPE_CHECKPOINT'
              ? 'CORTEX_STEP_TYPE_CHECKPOINT'
              : String(line.type || 'PLANNER_RESPONSE'),
          status: /CANCEL/.test(tailStatus)
            ? 'CORTEX_STEP_STATUS_CANCELED'
            : /ERROR/.test(tailStatus)
              ? 'CORTEX_STEP_STATUS_ERROR'
              : /INTERRUPT/.test(tailStatus)
                ? 'CORTEX_STEP_STATUS_INTERRUPTED'
                : 'CORTEX_STEP_STATUS_DONE',
          plannerResponse: {
            response: typeof line.content === 'string' ? line.content : '',
            thinking: typeof line.thinking === 'string' ? line.thinking : '',
            toolCalls: Array.isArray(line.tool_calls) ? line.tool_calls : [],
          },
          metadata: {
            createdAt: String(line.created_at || line.createdAt || ''),
            sourceTrajectoryStepInfo: { stepIndex: sIdx },
            modelUsage: {
              model: String(line.model || line.generator_model || 'unknown').trim() || 'unknown',
              inputTokens: line.input_tokens ?? 0,
              cacheReadTokens: line.cache_read_tokens ?? 0,
              outputTokens: line.output_tokens ?? 0,
            },
          },
        });
      }
    }

    steps = extractModelSteps(sqliteRawSteps, sqliteTraj.generatorMetadata || []);
  }

  if (steps.length === 0 && transcriptLines.length > 0) {
    const syntheticSteps = [];
    let modelOrdinal = 0;

    for (let rawIdx = 0; rawIdx < transcriptLines.length; rawIdx++) {
      const line = transcriptLines[rawIdx];
      const rawType = String(line.type || '').trim();
      const upperType = rawType.toUpperCase();
      if (
        upperType === 'USER_INPUT' ||
        upperType === 'CORTEX_STEP_TYPE_USER_INPUT' ||
        (line.userInput && typeof line.userInput === 'object') ||
        upperType === 'SYSTEM_MESSAGE' ||
        upperType === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' ||
        upperType === 'ERROR_MESSAGE' ||
        upperType === 'CORTEX_STEP_TYPE_ERROR_MESSAGE'
      ) {
        syntheticSteps.push(line);
        continue;
      }

      if (line.metadata?.modelUsage) {
        syntheticSteps.push(line);
        modelOrdinal += 1;
        continue;
      }

      const hasTokenCounts =
        line.input_tokens !== undefined ||
        line.cache_read_tokens !== undefined ||
        line.output_tokens !== undefined;
      if (!hasTokenCounts) continue;

      const deepStep = extMatch?.steps?.[modelOrdinal] || null;
      modelOrdinal += 1;
      syntheticSteps.push(
        synthesizeTranscriptModelStep(line, { stepIndex: rawIdx, deepStep })
      );
    }

    steps = syntheticSteps.length > 0 ? extractModelSteps(syntheticSteps, []) : [];
  }

  if (steps.length === 0 && Array.isArray(extMatch?.steps) && extMatch.steps.length > 0) {
    const extSynthetic = extMatch.steps.map((ds, idx) => ({
      type: 'PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: {
        ...(ds.thinkingTokens > 0 ? { thinkingTokens: ds.thinkingTokens } : {}),
        ...(ds.responseTokens !== undefined ? { responseTokens: ds.responseTokens } : {}),
      },
      metadata: {
        createdAt: ds.createdAt || '',
        sourceTrajectoryStepInfo: { stepIndex: ds.stepIndex ?? idx + 1 },
        modelUsage: {
          model: ds.modelKey || 'unknown',
          ...(ds.responseModel ? { responseModel: ds.responseModel } : {}),
          ...(ds.apiProvider ? { apiProvider: ds.apiProvider } : {}),
          inputTokens: ds.inputTokens || 0,
          cacheReadTokens: ds.cacheReadTokens || 0,
          outputTokens: ds.outputTokens || 0,
          ...(ds.thinkingTokens > 0 ? { thinkingOutputTokens: ds.thinkingTokens } : {}),
          ...(ds.responseTokens !== undefined
            ? { responseOutputTokens: ds.responseTokens }
            : {}),
        },
        ...(ds.modelDisplayName
          ? { generatorMetadata: [{ chatModel: { modelDisplayName: ds.modelDisplayName } }] }
          : {}),
      },
    }));
    steps = extractModelSteps(extSynthetic, []);
  }

  const defaultShortId = cidLower.slice(0, 8);
  const nonShortTitle = (t) => {
    const clean = String(t || '').trim();
    return clean && clean.toLowerCase() !== defaultShortId ? clean : '';
  };
  const annotationTitle = nonShortTitle(readAnnotationTitleForCascade(cidLower));
  const summaryTitle = nonShortTitle(localSummary?.title);
  const currentTitle = nonShortTitle(conv.title);
  const extTitle = nonShortTitle(extMatch?.title);
  const resolvedTitle =
    annotationTitle ||
    summaryTitle ||
    currentTitle ||
    extTitle ||
    firstUserTitle ||
    String(conv.title || '').trim() ||
    conv.cascadeId.slice(0, 8);

  const parentConversationId = String(
    localSummary?.parentConversationId ||
      sqliteTraj?.parentConversationId ||
      conv.parentConversationId ||
      ''
  )
    .trim()
    .toLowerCase();
  const rawRootCid = String(sqliteTraj?.rootConversationId || conv.rootConversationId || '')
    .trim()
    .toLowerCase();
  const rootConversationId =
    rawRootCid && rawRootCid !== cidLower ? rawRootCid : parentConversationId;

  const lastStepMs = steps[steps.length - 1]?.createdAtMs || 0;
  const offlineSubagentRefs = extractSubagentRefsFromTranscriptLines(
    transcriptLines,
    sqliteTraj?.steps || [],
    cidLower
  );
  return {
    steps,
    fromSqlite,
    title: resolvedTitle,
    appSource: inferConversationAppSource(diskFiles, extMatch),
    parentConversationId,
    rootConversationId,
    lastModifiedMs: Math.max(
      conv.lastModifiedMs || 0,
      localSummary?.lastModifiedMs || 0,
      extMatch?.lastModifiedMs || 0,
      lastStepMs
    ),
    subagentRefs: offlineSubagentRefs,
  };
}

/**
 * 读取指定会话在本地 `brain/<cascadeId>/.system_generated/logs/transcript.jsonl` 的尾部步骤。
 * 采用 `mtimeMs + size` 签名缓存与尾部 96KB 定长切片读取，避免长会话大文件全量读取阻塞事件循环。
 *
 * @param {string} cascadeId
 * @param {number} [maxLines=24]
 * @returns {object[]}
 */
function readTranscriptTailSteps(cascadeId, maxLines = 24) {
  if (!cascadeId) return [];
  const normId = String(cascadeId).trim().toLowerCase();
  if (!UUID_RE.test(normId)) return [];
  const transcriptPath = findTranscriptPath(normId);
  if (!transcriptPath) return [];
  try {
    const st = statSync(transcriptPath);
    const mtimeMs = Number(st?.mtimeMs || 0);
    const size = Number(st?.size || 0);
    const cached = transcriptTailMemo.get(normId);
    if (
      cached &&
      cached.path === transcriptPath &&
      cached.mtimeMs === mtimeMs &&
      cached.size === size &&
      size > 0
    ) {
      return cached.steps;
    }

    let raw = '';
    if (
      size > TRANSCRIPT_TAIL_MAX_BYTES &&
      typeof openSync === 'function' &&
      typeof readSync === 'function' &&
      typeof closeSync === 'function'
    ) {
      const fd = openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(TRANSCRIPT_TAIL_MAX_BYTES);
        const bytesRead = readSync(
          fd,
          buf,
          0,
          TRANSCRIPT_TAIL_MAX_BYTES,
          size - TRANSCRIPT_TAIL_MAX_BYTES
        );
        raw = buf.toString('utf8', 0, bytesRead);
        const trimmedRaw = raw.replace(/[\r\n]+$/, '');
        const firstNewline = trimmedRaw.indexOf('\n');
        if (firstNewline >= 0 && !trimmedRaw.trimStart().startsWith('{')) {
          raw = trimmedRaw.slice(firstNewline + 1);
        } else {
          raw = trimmedRaw;
        }
      } finally {
        try {
          closeSync(fd);
        } catch {
          // 忽略关闭异常
        }
      }
    } else {
      raw = readFileSync(transcriptPath, 'utf8');
    }

    if (typeof raw !== 'string' || !raw.trim()) {
      transcriptTailMemo.set(normId, { path: transcriptPath, mtimeMs, size, steps: [] });
      return [];
    }
    const lines = raw.trim().split(/\r?\n/);
    const tail = lines.slice(-maxLines);
    const steps = [];
    for (const line of tail) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          steps.push(parsed);
        }
      } catch {
        // 忽略头部被截断或末尾正在写入的半行 JSON
      }
    }
    if (transcriptTailMemo.size >= MAX_TRANSCRIPT_MEMO_ENTRIES && !transcriptTailMemo.has(normId)) {
      const oldestKey = transcriptTailMemo.keys().next().value;
      if (oldestKey !== undefined) transcriptTailMemo.delete(oldestKey);
    }
    transcriptTailMemo.set(normId, { path: transcriptPath, mtimeMs, size, steps });
    return steps;
  } catch {
    return [];
  }
}

function scoreLiveActivitySpecificity(act) {
  if (!act || typeof act !== 'object') return 0;
  const sig = String(act.signature || '');
  if (sig.startsWith('compacting:') || sig.startsWith('compacting-done:')) {
    return 5;
  }
  if (
    sig.startsWith('planner-tool:') ||
    sig.startsWith('step-run:') ||
    sig.startsWith('pending-tool:')
  ) {
    return 4;
  }
  if (
    sig.startsWith('responding:') ||
    sig.startsWith('thinking:') ||
    sig.startsWith('responding-done:') ||
    sig.startsWith('thinking-done:')
  ) {
    return 3;
  }
  if (
    sig.startsWith('post-tool-think:') ||
    sig.startsWith('post-step-tool:')
  ) {
    return 2;
  }
  return 1;
}

function tagLiveActivityStepIdx(act, stepIdx) {
  if (act && typeof act === 'object' && Number.isFinite(stepIdx) && stepIdx >= 0) {
    liveActivitySourceStepIdx.set(act, stepIdx);
  }
  return act;
}

function getMaxCachedStepIndex(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    const idx = Number(steps[i]?.stepIndex);
    if (Number.isFinite(idx) && idx >= 0) return idx;
  }
  return -1;
}

function pickPreferredSameStepActivity(primaryAct, transcriptAct) {
  const primaryScore = scoreLiveActivitySpecificity(primaryAct);
  const transScore = scoreLiveActivitySpecificity(transcriptAct);
  if (primaryScore !== transScore) {
    return primaryScore > transScore ? primaryAct : transcriptAct;
  }
  // 同一步骤且均为压缩态时，优先采用已完成态或携带更精确完成时刻的活动；常规步骤则优先采用含完整参数的 transcript.jsonl
  if (primaryAct.phase === 'compacting') {
    const primaryDone = String(primaryAct.signature || '').startsWith('compacting-done:');
    const transDone = String(transcriptAct.signature || '').startsWith('compacting-done:');
    if (primaryDone !== transDone) {
      return primaryDone ? primaryAct : transcriptAct;
    }
    const primaryMs = Number(primaryAct.startedAtMs || 0);
    const transMs = Number(transcriptAct.startedAtMs || 0);
    if (primaryMs !== transMs) {
      return primaryMs >= transMs ? primaryAct : transcriptAct;
    }
  }
  return transcriptAct;
}

function resolveBestLiveActivity(
  cascadeId,
  rpcRawSteps,
  isRunning,
  fallbackMs,
  { isRemote = false, liveActivityMemoMap = liveActivityMemo, minStepIdx = -1 } = {}
) {
  if (!isRunning) return null;
  const hasRpcSteps = Array.isArray(rpcRawSteps) && rpcRawSteps.length > 0;
  const rpcAct = hasRpcSteps ? extractLiveActivity(rpcRawSteps, true, fallbackMs) : null;
  const rpcStepIdx = hasRpcSteps ? getMaxMeaningfulStepIndex(rpcRawSteps) : -1;
  const transcriptSteps = isRemote ? [] : readTranscriptTailSteps(cascadeId);
  const transcriptAct =
    transcriptSteps.length > 0 ? extractLiveActivity(transcriptSteps, true, fallbackMs) : null;
  const transStepIdx = transcriptSteps.length > 0 ? getMaxMeaningfulStepIndex(transcriptSteps) : -1;

  if (rpcAct && transcriptAct) {
    // 1. 先按真实 Cortex 步骤序号对齐比较：尚未刷入 transcript.jsonl 的新步骤（如正在进行的 CHECKPOINT 压缩或流式回复）优先采用 RPC
    if (rpcStepIdx >= 0 && transStepIdx >= 0 && rpcStepIdx !== transStepIdx) {
      return rpcStepIdx > transStepIdx
        ? tagLiveActivityStepIdx(rpcAct, rpcStepIdx)
        : tagLiveActivityStepIdx(transcriptAct, transStepIdx);
    }

    // 2. 同一步骤序号下按语义具体度、压缩完成态/时间戳优先级仲裁
    const maxIdx = Math.max(rpcStepIdx, transStepIdx);
    return tagLiveActivityStepIdx(pickPreferredSameStepActivity(rpcAct, transcriptAct), maxIdx);
  }
  if (rpcAct) {
    return tagLiveActivityStepIdx(rpcAct, rpcStepIdx);
  }
  const prevMemoAct = liveActivityMemoMap.get(String(cascadeId || '').toLowerCase()) || null;
  const prevStepIdx = Math.max(
    prevMemoAct ? (liveActivitySourceStepIdx.get(prevMemoAct) ?? -1) : -1,
    Number.isFinite(minStepIdx) ? minStepIdx : -1
  );
  if (transcriptAct) {
    // 当本轮仅通过 transcript 增量核对（未做全量 RPC/SQLite 读）时，禁止更旧的 transcript 步骤覆盖已知更新的 memo 状态
    if (prevStepIdx >= 0 && transStepIdx >= 0 && transStepIdx < prevStepIdx) {
      return prevMemoAct || extractLiveActivity([], true, fallbackMs);
    }
    if (prevMemoAct && prevStepIdx >= 0 && transStepIdx === prevStepIdx) {
      const winner = pickPreferredSameStepActivity(prevMemoAct, transcriptAct);
      return winner === prevMemoAct ? prevMemoAct : tagLiveActivityStepIdx(transcriptAct, transStepIdx);
    }
    return tagLiveActivityStepIdx(transcriptAct, transStepIdx);
  }
  return prevMemoAct || extractLiveActivity([], true, fallbackMs);
}

/**
 * 清洗并裁剪 `subagentSpec`，仅保留 UI 与分组所需的 `typeName` 和 `role`，
 * 剔除体积较大的 `initialPrompt`，避免膨胀 `trajectory_usage_cache.json`。
 *
 * @param {object|null|undefined} rawSpec
 * @returns {{ typeName: string, role: string } | null}
 */
function sanitizeSubagentSpec(rawSpec) {
  if (!rawSpec || typeof rawSpec !== 'object') return null;
  const typeName = String(rawSpec.typeName || '').trim();
  const role = String(rawSpec.role || '').trim();
  if (!typeName && !role) return null;
  return { typeName, role };
}

/**
 * 按字段合并两个来源的 `subagentSpec`，避免仅含 `typeName` 的元数据覆盖掉父步骤中的 `role`。
 *
 * @param {object|null|undefined} primary
 * @param {object|null|undefined} secondary
 * @returns {{ typeName: string, role: string } | null}
 */
function mergeSubagentSpecs(primary, secondary) {
  const a = sanitizeSubagentSpec(primary);
  const b = sanitizeSubagentSpec(secondary);
  if (!a && !b) return null;
  return {
    typeName: a?.typeName || b?.typeName || '',
    role: a?.role || b?.role || '',
  };
}

/**
 * 从主/父会话的原始轨迹步骤 (`CORTEX_STEP_TYPE_INVOKE_SUBAGENT`) 中提取派生子代理列表。
 *
 * @param {object[]} [rawSteps=[]]
 * @returns {Array<{ cascadeId: string, role: string, typeName: string, createdTimeMs: number, spawnOrder: number }>}
 */
function extractSubagentRefsFromSteps(rawSteps = []) {
  const refsMap = new Map();
  let orderCounter = 0;
  for (const st of rawSteps || []) {
    const inv = st?.invokeSubagent;
    if (!inv) continue;
    let toolArgs = {};
    const argsJson = st?.metadata?.toolCall?.argumentsJson;
    if (typeof argsJson === 'string' && argsJson.trim()) {
      try {
        toolArgs = JSON.parse(argsJson);
      } catch {
        // 忽略非标准 JSON
      }
    }
    const subSpecs = Array.isArray(inv.subagents) ? inv.subagents : [];
    const results = Array.isArray(inv.results) ? inv.results : [];
    const createdTimeMs = parseIsoMs(st?.metadata?.createdAt) || 0;
    const count = Math.max(
      subSpecs.length,
      results.length,
      inv.conversationId || inv.subagentConversationId ? 1 : 0
    );
    for (let idx = 0; idx < count; idx++) {
      const resItem = results[idx] || {};
      const specItem = subSpecs[idx] || (subSpecs.length === 1 ? subSpecs[0] : {}) || {};
      const fallbackInvCid =
        idx === 0 || count === 1 ? inv.conversationId || inv.subagentConversationId || '' : '';
      const cid = String(
        resItem.conversationId ||
          resItem.subagentConversationId ||
          resItem.cascadeId ||
          specItem.conversationId ||
          specItem.subagentConversationId ||
          specItem.cascadeId ||
          fallbackInvCid
      )
        .trim()
        .toLowerCase();
      if (!cid) continue;
      const role = String(specItem.role || toolArgs.Role || toolArgs.role || '').trim();
      const typeName = String(
        specItem.typeName || toolArgs.TypeName || toolArgs.typeName || ''
      ).trim();
      const prev = refsMap.get(cid);
      refsMap.set(cid, {
        cascadeId: cid,
        role: role || prev?.role || '',
        typeName: typeName || prev?.typeName || '',
        createdTimeMs: createdTimeMs || prev?.createdTimeMs || 0,
        spawnOrder: prev ? prev.spawnOrder : orderCounter++,
      });
    }
  }
  return Array.from(refsMap.values());
}

/**
 * 从 `GetCascadeTrajectory` 响应的 `trajectory.metadata` 中提取子代理归属关系与角色元数据。
 *
 * @param {object} trajRes
 * @param {object} [fallback={}]
 */
function extractTrajectorySubagentMeta(trajRes, fallback = {}) {
  const meta =
    trajRes?.trajectory?.metadata ||
    trajRes?.trajectory?.trajectoryMetadata ||
    trajRes?.trajectoryMetadata ||
    {};
  const parentConversationId = String(
    meta.parentConversationId || fallback.parentConversationId || ''
  )
    .trim()
    .toLowerCase();
  const rootConversationId = String(
    meta.rootConversationId || fallback.rootConversationId || parentConversationId || ''
  )
    .trim()
    .toLowerCase();
  const subagentSpec = mergeSubagentSpecs(meta.subagentSpec, fallback.subagentSpec);
  const agentScriptName = String(
    meta.agentScript?.name || fallback.agentScriptName || ''
  ).trim();
  const createdTimeMs =
    parseIsoMs(meta.createdAt || meta.createdTime) || fallback.createdTimeMs || 0;
  return {
    parentConversationId,
    rootConversationId,
    subagentSpec,
    agentScriptName,
    createdTimeMs,
  };
}

/**
 * 枚举所有会话（合并 LS `trajectorySummaries`、本地磁盘文件与 `trajectoryCache`），
 * 选定当前活跃会话，并以最多 4 路并发增量同步更新了的会话轨迹。
 *
 * @param {{
 *   summariesObj?: Record<string, object>,
 *   requestedConvId?: string,
 *   forceRefresh?: boolean
 * }} params
 * @returns {Promise<{
 *   conversations: object[],
 *   activeConvSummary: object|null,
 *   activeCascadeId: string|null,
 *   requestOnlyConversationId: string
 * }>}
 */
export async function enumerateAndSyncConversations({
  summariesObj = {},
  summariesFromLocalDb = false,
  sideQuestionParents = {},
  requestedConvId = '',
  forceRefresh = false,
  endpoint = null,
  remoteDeadlineMs = 0,
  remoteConnGen = 0,
}) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const expectedRemoteConnGen = isRemote
    ? Number(remoteConnGen > 0 ? remoteConnGen : endpoint.connectionGen || 0)
    : 0;
  const isStaleRemoteConn = () =>
    isRemote &&
    expectedRemoteConnGen > 0 &&
    Number(endpoint.connectionGen || 0) !== expectedRemoteConnGen;
  const cacheStore = getEndpointCacheStore(endpoint);
  const getEntry = cacheStore.getCachedTrajectory;
  const getEntryCaseInsensitive = (cid) =>
    (typeof cacheStore.getCachedTrajectoryEntryByLower === 'function'
      ? cacheStore.getCachedTrajectoryEntryByLower(cid)?.entry
      : null) || getEntry(cid);
  const getHydratedEntry =
    typeof cacheStore.getHydratedTrajectory === 'function'
      ? cacheStore.getHydratedTrajectory
      : getEntry;
  const setEntry = (...args) => {
    if (isStaleRemoteConn()) return;
    return cacheStore.setCachedTrajectory(...args);
  };
  const listEntries = cacheStore.listCachedTrajectoryEntries;
  const hasPendingSave = cacheStore.hasPendingTrajectoryCacheSave;
  const persistCacheIfNeeded = (...args) => {
    if (isStaleRemoteConn()) return;
    return cacheStore.persistTrajectoryCacheIfNeeded(...args);
  };
  const rawCooldownMap = isRemote ? endpoint.failedFetchCooldownMap : failedFetchCooldownMap;
  const activeCooldownMap = isRemote
    ? {
        get: (k) => rawCooldownMap.get(k),
        has: (k) => rawCooldownMap.has(k),
        entries: () => rawCooldownMap.entries(),
        set: (k, v) => (isStaleRemoteConn() ? rawCooldownMap : rawCooldownMap.set(k, v)),
        delete: (k) => (isStaleRemoteConn() ? false : rawCooldownMap.delete(k)),
        clear: () => {
          if (!isStaleRemoteConn()) rawCooldownMap.clear();
        },
      }
    : rawCooldownMap;
  const rawLiveActivityMemo = isRemote ? endpoint.liveActivityMemo : liveActivityMemo;
  const activeLiveActivityMemo = isRemote
    ? {
        get: (k) => rawLiveActivityMemo.get(k),
        has: (k) => rawLiveActivityMemo.has(k),
        entries: () => rawLiveActivityMemo.entries(),
        set: (k, v) => (isStaleRemoteConn() ? rawLiveActivityMemo : rawLiveActivityMemo.set(k, v)),
        delete: (k) => (isStaleRemoteConn() ? false : rawLiveActivityMemo.delete(k)),
        clear: () => {
          if (!isStaleRemoteConn()) rawLiveActivityMemo.clear();
        },
      }
    : rawLiveActivityMemo;
  const maxConcurrentRpc = isRemote ? 1 : MAX_CONCURRENT_RPC;
  let remoteConsecutiveTimeouts = 0;
  let remainingRemoteBackgroundBudget = REMOTE_BACKGROUND_FETCH_LIMIT;
  let remoteFetchStartedAtMs = 0;

  const getRemoteRemainingBudgetMs = () => {
    if (!isRemote) return Infinity;
    const localBudgetRemaining =
      remoteFetchStartedAtMs <= 0
        ? REMOTE_POLL_TRAJECTORY_BUDGET_MS
        : Math.max(0, REMOTE_POLL_TRAJECTORY_BUDGET_MS - (Date.now() - remoteFetchStartedAtMs));
    const sharedDeadlineRemaining =
      remoteDeadlineMs > 0 ? Math.max(0, remoteDeadlineMs - Date.now()) : Infinity;
    return Math.min(localBudgetRemaining, sharedDeadlineRemaining);
  };

  const isRemoteFetchHalted = () =>
    isRemote &&
    (isStaleRemoteConn() ||
      remoteConsecutiveTimeouts >= REMOTE_CONSECUTIVE_TIMEOUT_BREAKER ||
      getRemoteRemainingBudgetMs() < REMOTE_MIN_REMAINING_BUDGET_MS);

  const nowSweepMs = Date.now();
  if (forceRefresh) {
    activeCooldownMap.clear();
  } else {
    for (const [k, rec] of activeCooldownMap.entries()) {
      const failedAt = typeof rec === 'number' ? rec : rec?.failedAt || 0;
      const cooldownMs = typeof rec === 'number' ? FAILED_RPC_COOLDOWN_MS : rec?.cooldownMs || FAILED_RPC_COOLDOWN_MS;
      if (nowSweepMs - failedAt >= cooldownMs) {
        activeCooldownMap.delete(k);
      }
    }
  }

  let cacheDirty = hasPendingSave();
  const diskConvMap = isRemote ? new Map() : discoverLocalConversationFiles({ force: forceRefresh });

  // 构建大小写不敏感索引，将同一会话的不同大小写键合并至唯一规范键（优先保留 summariesObj 中的原始键以兼容 RPC）
  const mergedSideQuestionParents = { ...(sideQuestionParents || {}) };
  const canonicalIdByLower = new Map();
  const summariesByLower = new Map();
  for (const [rawId, summary] of Object.entries(summariesObj || {})) {
    const lower = String(rawId || '').trim().toLowerCase();
    if (!lower) continue;
    canonicalIdByLower.set(lower, rawId);
    summariesByLower.set(lower, summary);

    const sqIds = summary?.annotations?.sideQuestionCascadeIds;
    const sqTitles = summary?.annotations?.sideQuestionTitles || {};
    if (Array.isArray(sqIds)) {
      for (const sqId of sqIds) {
        const sqLower = String(sqId || '').trim().toLowerCase();
        if (!sqLower) continue;
        mergedSideQuestionParents[sqLower] = {
          parentConversationId: lower,
          title: String(sqTitles[sqLower] || mergedSideQuestionParents[sqLower]?.title || ''),
        };
      }
    }
    if (sqTitles && typeof sqTitles === 'object') {
      for (const [sqKey, sqTitle] of Object.entries(sqTitles)) {
        const sqLower = String(sqKey || '').trim().toLowerCase();
        if (!sqLower) continue;
        const prevSq = mergedSideQuestionParents[sqLower];
        mergedSideQuestionParents[sqLower] = {
          parentConversationId: prevSq?.parentConversationId || lower,
          title: String(sqTitle || prevSq?.title || ''),
        };
      }
    }
    const isSummarySideQ =
      Boolean(summary?.isSideQuestion) ||
      Number(summary?.trajectoryType) === 22 ||
      summary?.trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION';
    const forkParent = String(summary?.forkParentConversationId || '').trim().toLowerCase();
    if (isSummarySideQ && forkParent) {
      const prevSq = mergedSideQuestionParents[lower];
      mergedSideQuestionParents[lower] = {
        parentConversationId: prevSq?.parentConversationId || forkParent,
        title: String(prevSq?.title || summary?.annotations?.title || ''),
      };
    }
  }

  let initialEntries = listEntries();
  for (let i = 0; i < initialEntries.length; i++) {
    const rawCacheKey = initialEntries[i][0];
    const lower = String(rawCacheKey || '').trim().toLowerCase();
    if (!lower) continue;
    const existingCanon = canonicalIdByLower.get(lower);
    if (!existingCanon) {
      // 标准 UUID 统一收敛为小写键，避免大小写分裂产生双份条目
      const normalizedKey = UUID_RE.test(rawCacheKey) ? lower : rawCacheKey;
      if (normalizedKey !== rawCacheKey) {
        const prevVal = initialEntries[i][1];
        if (prevVal) {
          setEntry(normalizedKey, prevVal);
          cacheDirty = true;
        }
      }
      canonicalIdByLower.set(lower, normalizedKey);
    } else if (existingCanon !== rawCacheKey) {
      const targetEntry = getEntry(existingCanon);
      const dupEntry = initialEntries[i][1];
      const winner =
        !targetEntry || (dupEntry?.steps?.length || 0) > (targetEntry?.steps?.length || 0)
          ? dupEntry
          : targetEntry;
      if (winner) {
        setEntry(existingCanon, winner);
        cacheDirty = true;
      }
    }
  }
  if (cacheDirty) {
    initialEntries = listEntries();
  }

  for (const diskLowerId of diskConvMap.keys()) {
    if (!canonicalIdByLower.has(diskLowerId)) {
      canonicalIdByLower.set(diskLowerId, diskLowerId);
    }
  }

  const localSummaryByLower = isRemote ? new Map() : readLocalSummaryIndex();
  const sqliteAvailable = isRemote ? false : hasBuiltinNodeSqlite();
  const observedLiveIds = new Set();
  for (const k of summariesByLower.keys()) observedLiveIds.add(k);
  for (const k of localSummaryByLower.keys()) observedLiveIds.add(k);
  for (const k of diskConvMap.keys()) observedLiveIds.add(k);

  // 单次遍历缓存条目同时收集 subagentRefs 与 observedLiveIds
  for (let i = 0; i < initialEntries.length; i++) {
    const rawKey = initialEntries[i][0];
    const entry = initialEntries[i][1];
    const refs = entry?.subagentRefs;
    if (!refs || refs.length === 0) continue;
    const lower = String(rawKey || '').toLowerCase();
    const isObsLive = observedLiveIds.has(lower);
    for (let r = 0; r < refs.length; r++) {
      const refCid = String(refs[r]?.cascadeId || '').trim().toLowerCase();
      if (!refCid) continue;
      if (!canonicalIdByLower.has(refCid)) {
        canonicalIdByLower.set(refCid, refCid);
      }
      if (isObsLive) {
        observedLiveIds.add(refCid);
      }
    }
  }
  const hasAuthoritativeSourceSnapshot = isRemote
    ? summariesByLower.size > 0
    : summariesByLower.size > 0 || localSummaryByLower.size > 0 || diskConvMap.size > 0;
  if (hasAuthoritativeSourceSnapshot) {
    if (isRemote && endpoint) {
      if (!isStaleRemoteConn()) {
        endpoint.lastKnownLiveCascadeIds = observedLiveIds;
      }
    } else if (!isRemote) {
      lastKnownLocalLiveCascadeIds = observedLiveIds;
    }
  }
  const STALE_LOCAL_RUNNING_MAX_AGE_MS = 10 * 60_000;
  const reqLower = String(requestedConvId || '').trim().toLowerCase();
  const rawConversations = [];
  for (const [cidLower, cascadeId] of canonicalIdByLower.entries()) {
    const item = summariesByLower.get(cidLower);
    const localSum = localSummaryByLower.get(cidLower) || null;
    const cached = getEntry(cascadeId);
    const diskFiles = diskConvMap.get(cidLower) || [];
    const sqliteDbInfo = sqliteAvailable
      ? resolveBestSqliteDbInfo(diskFiles, { skipMissingWalFromListing: true })
      : null;
    const dbPath = sqliteDbInfo?.dbPath || '';
    const dbTotalBytes = Number(sqliteDbInfo?.totalBytes || 0);
    const diskFileSig = sqliteDbInfo?.sig || '';
    const hasPbFile = !isRemote && hasLocalPbFile(diskFiles);
    const needFallbackDiskInfo =
      !isRemote &&
      diskFiles.length > 0 &&
      (!sqliteDbInfo ||
        hasPbFile ||
        Boolean(cached?.offlineTranscriptFallback) ||
        !(cached?.steps?.length > 0));
    const fallbackDiskInfo = needFallbackDiskInfo ? computeFallbackDiskInfo(diskFiles) : null;
    const fallbackDiskSig = fallbackDiskInfo?.sig || '';
    const lastModifiedTime = item?.lastModifiedTime || item?.createdTime || '';
    const summaryMtimeMs = parseIsoMs(lastModifiedTime);
    const rawDiskMtimeMs = summaryMtimeMs
      ? null
      : readUnstattedOtherDiskMtime(diskFiles, {
          skipDb: Boolean(sqliteDbInfo),
          skipFallback: Boolean(fallbackDiskInfo),
        });
    const baseDiskMtimeMs = sqliteDbInfo
      ? Math.max(rawDiskMtimeMs || 0, sqliteDbInfo.mtimeMs || 0)
      : rawDiskMtimeMs;
    const diskMtimeMs = fallbackDiskInfo
      ? Math.max(baseDiskMtimeMs || 0, fallbackDiskInfo.mtimeMs || 0)
      : baseDiskMtimeMs;
    const appSource = isRemote
      ? 'ssh'
      : inferAppSourceFromSummary(
          item?.source || '',
          diskFiles,
          cached?.appSource || 'standalone',
          item?.appDataDir || localSum?.appDataDir || ''
        );

    const sqParentInfo = mergedSideQuestionParents[cidLower] || null;
    const isSideQuestion = Boolean(
      sqParentInfo ||
        item?.isSideQuestion ||
        Number(item?.trajectoryType) === 22 ||
        item?.trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION' ||
        localSum?.isSideQuestion ||
        Number(localSum?.trajectoryType) === 22 ||
        cached?.isSideQuestion ||
        cached?.subagentSpec?.typeName === 'side_question'
    );

    const rawMeta = item?.trajectoryMetadata || item?.metadata || {};
    const parentConversationId = String(
      rawMeta.parentConversationId ||
        sqParentInfo?.parentConversationId ||
        item?.forkParentConversationId ||
        localSum?.parentConversationId ||
        localSum?.forkParentConversationId ||
        cached?.parentConversationId ||
        cached?.parentCascadeId ||
        ''
    ).toLowerCase();
    const rawRootCid = String(
      rawMeta.rootConversationId || localSum?.rootConversationId || ''
    )
      .trim()
      .toLowerCase();
    const cachedRootCid = String(cached?.rootConversationId || '').trim().toLowerCase();
    const rootConversationId =
      (rawRootCid && rawRootCid !== cidLower ? rawRootCid : '') ||
      (cachedRootCid && cachedRootCid !== cidLower ? cachedRootCid : '') ||
      parentConversationId ||
      '';
    const localAgentSpec =
      parentConversationId && (localSum?.subagentSpec || localSum?.agentName)
        ? localSum.subagentSpec || { role: localSum.agentName }
        : null;
    const primarySpec = isSideQuestion
      ? {
          typeName: 'side_question',
          role: String(sqParentInfo?.title || item?.annotations?.title || localSum?.title || '').trim(),
        }
      : rawMeta.subagentSpec;
    const subagentSpec = mergeSubagentSpecs(
      primarySpec,
      mergeSubagentSpecs(localAgentSpec, cached?.subagentSpec)
    );
    const agentScriptName = rawMeta.agentScript?.name || cached?.agentScriptName || '';
    const createdTimeMs =
      parseIsoMs(item?.createdTime || rawMeta?.createdAt || localSum?.createdTime) ||
      cached?.createdTimeMs ||
      0;
    const spawnOrder = Number.isFinite(cached?.spawnOrder) ? cached.spawnOrder : null;
    const subagentRefs = Array.isArray(cached?.subagentRefs) ? cached.subagentRefs : null;
    const isSubagent =
      isSideQuestion ||
      Boolean(cached?.isSubagent) ||
      Boolean(parentConversationId) ||
      Boolean(rootConversationId && rootConversationId !== cidLower);
    const isKilled = Boolean(item?.killed || localSum?.killed);
    const latestLocalTouchMs = Math.max(diskMtimeMs || 0, localSum?.lastModifiedMs || 0);
    const localStatus =
      !isKilled &&
      localSum?.status === 'CASCADE_RUN_STATUS_RUNNING' &&
      latestLocalTouchMs > 0 &&
      nowSweepMs - latestLocalTouchMs <= STALE_LOCAL_RUNNING_MAX_AGE_MS
        ? 'CASCADE_RUN_STATUS_RUNNING'
        : 'IDLE';

    const rawWsList = Array.isArray(item?.workspaces) ? item.workspaces : [];
    const rpcWorkspaceUri = String(
      rawWsList[0]?.workspaceFolderAbsoluteUri ||
        rawWsList[0]?.gitRootAbsoluteUri ||
        item?.workspaceFolderAbsoluteUri ||
        item?.workspaceUri ||
        ''
    ).trim();
    const workspaceUri = String(
      rpcWorkspaceUri || localSum?.workspaceUri || cached?.workspaceUri || ''
    ).trim();

    if (item) {
      const lastModifiedMs =
        summaryMtimeMs || diskMtimeMs || cached?.lastModifiedMs || 0;
      const rawSummaryStepCount = Number(item?.stepCount || 0);
      const modelStepCount = Array.isArray(cached?.steps)
        ? cached.steps.length
        : isSideQuestion
          ? 0
          : rawSummaryStepCount;
      rawConversations.push({
        cascadeId,
        title:
          pickFirstMeaningfulTitle(cidLower, [
            sqParentInfo?.title,
            item?.annotations?.title,
            item?.summary,
            localSum?.title,
            cached?.title,
          ]) || (isSideQuestion ? '旁路提问' : cascadeId.slice(0, 8)),
        stepCount: modelStepCount,
        rawStepCount: rawSummaryStepCount,
        status: isKilled ? 'IDLE' : item?.status || '',
        killed: isKilled,
        lastModifiedTime,
        lastModifiedMs,
        diskMtimeMs,
        dbPath,
        dbTotalBytes,
        diskFileSig,
        fallbackDiskSig,
        _dbStat: sqliteDbInfo?.dbStat || null,
        _walStat: sqliteDbInfo?.walStat || null,
        _skipWalCheck: Boolean(sqliteDbInfo?.skipWalCheck),
        appSource,
        ...(workspaceUri ? { workspaceUri } : {}),
        inSummaries: true,
        isSubagent,
        isSideQuestion,
        parentConversationId,
        rootConversationId,
        subagentSpec,
        agentScriptName,
        createdTimeMs,
        spawnOrder,
        subagentRefs,
      });
    } else if (cached) {
      const lastStepMs = cached.steps?.[cached.steps.length - 1]?.createdAtMs || 0;
      const cachedStepCount = Number(cached.steps?.length || 0);
      rawConversations.push({
        cascadeId,
        title:
          pickFirstMeaningfulTitle(cidLower, [
            sqParentInfo?.title,
            localSum?.title,
            cached.title,
          ]) || (isSideQuestion ? '旁路提问' : cascadeId.slice(0, 8)),
        stepCount: cachedStepCount,
        rawStepCount: localSum?.stepCount || cached.rawStepCount || cachedStepCount,
        status: localStatus,
        killed: isKilled,
        lastModifiedTime: localSum?.lastModifiedTime || '',
        lastModifiedMs: Math.max(
          cached.lastModifiedMs || 0,
          lastStepMs,
          diskMtimeMs || 0,
          localSum?.lastModifiedMs || 0
        ),
        diskMtimeMs,
        dbPath,
        dbTotalBytes,
        diskFileSig,
        fallbackDiskSig,
        _dbStat: sqliteDbInfo?.dbStat || null,
        _walStat: sqliteDbInfo?.walStat || null,
        _skipWalCheck: Boolean(sqliteDbInfo?.skipWalCheck),
        appSource,
        ...(workspaceUri ? { workspaceUri } : {}),
        inSummaries: false,
        isSubagent,
        isSideQuestion,
        parentConversationId,
        rootConversationId,
        subagentSpec,
        agentScriptName,
        createdTimeMs,
        spawnOrder,
        subagentRefs,
      });
    } else {
      rawConversations.push({
        cascadeId,
        title:
          pickFirstMeaningfulTitle(cidLower, [
            sqParentInfo?.title,
            localSum?.title,
          ]) || (isSideQuestion ? '旁路提问' : cascadeId.slice(0, 8)),
        stepCount: 0,
        rawStepCount: localSum?.stepCount || 0,
        status: localStatus,
        killed: isKilled,
        lastModifiedTime: localSum?.lastModifiedTime || '',
        lastModifiedMs: Math.max(diskMtimeMs || 0, localSum?.lastModifiedMs || 0),
        diskMtimeMs,
        dbPath,
        dbTotalBytes,
        diskFileSig,
        fallbackDiskSig,
        _dbStat: sqliteDbInfo?.dbStat || null,
        _walStat: sqliteDbInfo?.walStat || null,
        _skipWalCheck: Boolean(sqliteDbInfo?.skipWalCheck),
        appSource,
        ...(workspaceUri ? { workspaceUri } : {}),
        inSummaries: false,
        needsInitialLoad: true,
        isSubagent,
        isSideQuestion,
        parentConversationId,
        rootConversationId,
        subagentSpec,
        agentScriptName,
        createdTimeMs,
        spawnOrder: null,
        subagentRefs: null,
      });
    }
  }

  rawConversations.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);

  const attemptedFetchIds = new Set();
  const nowPollMs = Date.now();

  function buildConvSig(conv, forceRecompute = false) {
    if (!forceRecompute && conv._sig) return conv._sig;
    const fbSuffix = conv.fallbackDiskSig ? `~fb:${conv.fallbackDiskSig}` : '';
    let sig;
    if (conv.dbPath && conv.diskFileSig && sqliteAvailable) {
      sig = `${CACHE_SCHEMA_VERSION}:sqlite:${conv.rawStepCount ?? conv.stepCount}:${conv.lastModifiedTime || ''}:${conv.diskFileSig}${fbSuffix}`;
    } else {
      const base = conv.inSummaries
        ? `${CACHE_SCHEMA_VERSION}:${conv.rawStepCount ?? conv.stepCount}:${conv.lastModifiedTime}`
        : `${CACHE_SCHEMA_VERSION}:disk:${Math.floor(conv.diskMtimeMs || conv.lastModifiedMs || 0)}`;
      sig = `${base}${fbSuffix}`;
    }
    conv._sig = sig;
    return sig;
  }

  function getCooldownRecord(conv, sig) {
    if (forceRefresh) return null;
    const key = `${conv.cascadeId.toLowerCase()}::${sig}`;
    const rec = activeCooldownMap.get(key);
    if (!rec) return null;
    const failedAt = typeof rec === 'number' ? rec : rec.failedAt;
    const cooldownMs = typeof rec === 'number' ? FAILED_RPC_COOLDOWN_MS : rec.cooldownMs;
    if (nowPollMs - failedAt >= cooldownMs) {
      activeCooldownMap.delete(key);
      return null;
    }
    return typeof rec === 'number' ? { failedAt, cooldownMs } : rec;
  }

  function isFetchInCooldown(conv, sig) {
    return Boolean(getCooldownRecord(conv, sig));
  }

  function hasOutdatedMeasurement(cached) {
    const steps = cached?.steps || [];
    const lastCachedStep = steps[steps.length - 1];
    return Boolean(lastCachedStep && lastCachedStep.measurementVersion !== MEASUREMENT_VERSION);
  }

  /**
   * 检查缓存条目的步骤分解字段是否缺失。
   */
  function hasMissingStepFields(cached) {
    const steps = cached?.steps || [];
    const lastCachedStep = steps[steps.length - 1];
    if (!lastCachedStep) return false;
    if (cached?._stepFlags) {
      return Boolean(cached._stepFlags.hasMissingStepFields);
    }
    if (!Object.prototype.hasOwnProperty.call(lastCachedStep, 'contextBreakdown')) {
      return true;
    }
    const { missingResponseModel, missingToolResultsTokens } = readStepFieldChecks(steps);
    return missingResponseModel || missingToolResultsTokens;
  }

  function readStepFieldChecks(steps) {
    const known = stepFieldChecks.get(steps);
    if (known) return known;
    let missingToolResultsTokens = false;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i]?.contextBreakdown) {
        missingToolResultsTokens = !Object.prototype.hasOwnProperty.call(
          steps[i].contextBreakdown,
          'toolResultsTokens'
        );
        break;
      }
    }
    const checks = {
      missingResponseModel: steps.some((s) => !Object.prototype.hasOwnProperty.call(s, 'responseModel')),
      missingToolResultsTokens,
      hasIncompleteTiming: steps.some((s) => s.speedReason === 'incomplete_or_invalid_timing'),
    };
    stepFieldChecks.set(steps, checks);
    return checks;
  }

  let lazyExternalByLower = null;
  const getExternalByLower = () => {
    if (!lazyExternalByLower) {
      lazyExternalByLower = new Map();
      for (const ext of loadExternalDeepStatsCache().values()) {
        const extCid = String(ext?.cascadeId || '').toLowerCase();
        if (!extCid) continue;
        const existingExt = lazyExternalByLower.get(extCid);
        if (!existingExt || (ext.steps?.length || 0) > (existingExt.steps?.length || 0)) {
          lazyExternalByLower.set(extCid, ext);
        }
      }
    }
    return lazyExternalByLower;
  };
  const pollSwarmManifestByCid = new Map();
  const getPollSwarmManifest = (cascadeId, conv = null, cached = null) => {
    if (isRemote || !cascadeId) return null;
    const key = String(cascadeId).trim().toLowerCase();
    if (pollSwarmManifestByCid.has(key)) return pollSwarmManifestByCid.get(key);
    if (!forceRefresh && conv && cached) {
      const neg = swarmManifestNegMemo.get(key);
      if (
        neg &&
        conv.status !== 'CASCADE_RUN_STATUS_RUNNING' &&
        !cached.swarmTitle &&
        !conv.needsInitialLoad &&
        !(Array.isArray(conv.subagentRefs) && conv.subagentRefs.length > 0) &&
        neg.modMs === (conv.lastModifiedMs || 0) &&
        neg.diskMs === (conv.diskMtimeMs || 0) &&
        nowPollMs >= neg.checkedAtMs &&
        nowPollMs - neg.checkedAtMs < SWARM_NEG_RECHECK_MS
      ) {
        pollSwarmManifestByCid.set(key, null);
        return null;
      }
    }
    const val = readSwarmManifestForCascade(key);
    if (!val && conv && cached) {
      if (
        swarmManifestNegMemo.size >= MAX_SWARM_MANIFEST_NEG_ENTRIES &&
        !swarmManifestNegMemo.has(key)
      ) {
        const oldestKey = swarmManifestNegMemo.keys().next().value;
        if (oldestKey !== undefined) swarmManifestNegMemo.delete(oldestKey);
      }
      swarmManifestNegMemo.set(key, {
        checkedAtMs: nowPollMs,
        modMs: conv.lastModifiedMs || 0,
        diskMs: conv.diskMtimeMs || 0,
      });
    } else if (val) {
      swarmManifestNegMemo.delete(key);
    }
    pollSwarmManifestByCid.set(key, val);
    return val;
  };

  /**
   * 批量拉取会话轨迹并提取步骤、子代理元数据 (`trajectory.metadata`) 与子代理调用引用 (`invokeSubagent`)。
   *
   * @param {object[]} targetConvs
   */
  async function fetchTrajectoryBatch(targetConvs) {
    if (!Array.isArray(targetConvs) || targetConvs.length === 0) return;
    if (isRemote && remoteFetchStartedAtMs <= 0) {
      remoteFetchStartedAtMs = Date.now();
    }
    for (const c of targetConvs) {
      attemptedFetchIds.add(c.cascadeId.toLowerCase());
    }
    for (let i = 0; i < targetConvs.length; i += maxConcurrentRpc) {
      if (isRemoteFetchHalted()) {
        break;
      }
      const batch = targetConvs.slice(i, i + maxConcurrentRpc);
      await Promise.all(
        batch.map(async (conv) => {
          const sig = buildConvSig(conv);
          const cooldownKey = `${conv.cascadeId.toLowerCase()}::${sig}`;
          const isRunning = conv.status === 'CASCADE_RUN_STATUS_RUNNING';
          const isReq = Boolean(reqLower && conv.cascadeId.toLowerCase() === reqLower);
          const prev = getHydratedEntry(conv.cascadeId);
          let partialTailSteps = [];
          let hasTailStepInfo = false;
          let sqliteNotReady = false;
          let sqliteProbedEmpty = false;
          let sqliteReadFailed = false;
          try {
            const cidLower = conv.cascadeId.toLowerCase();
            let trajRes = null;
            let loadedViaSqlite = false;
            let transcriptFirstTitle = '';
            if (!isRemote && conv.dbPath && sqliteAvailable) {
              if (
                !isSqliteDbReadyForRead(conv.dbPath, {
                  dbStat: conv._dbStat,
                  walStat: conv._walStat,
                  skipWalStat: conv._skipWalCheck,
                })
              ) {
                sqliteNotReady = true;
              } else {
                const sqliteReadStatus = {};
                const sqlRes = readLocalSqliteTrajectory(conv.dbPath, {
                  cascadeId: conv.cascadeId,
                  isRunning,
                  statusOut: sqliteReadStatus,
                });
                if (sqlRes && Array.isArray(sqlRes.trajectory?.steps)) {
                  trajRes = sqlRes;
                  loadedViaSqlite = true;
                  const enriched = enrichSqliteStepsFromTranscriptIfNeeded(
                    cidLower,
                    trajRes.trajectory.steps
                  );
                  transcriptFirstTitle = enriched.firstUserTitle || '';
                } else {
                  sqliteProbedEmpty = Boolean(sqliteReadStatus.confirmedEmpty);
                  sqliteReadFailed = !sqliteProbedEmpty;
                  const diskFilesForEmptyCheck = diskConvMap.get(cidLower) || [];
                  if (
                    sqliteProbedEmpty &&
                    !isRunning &&
                    Number(conv.rawStepCount || 0) === 0 &&
                    !hasLocalPbFile(diskFilesForEmptyCheck) &&
                    !findTranscriptPath(cidLower) &&
                    !getExternalByLower().has(cidLower)
                  ) {
                    // 已初始化但确实为 0 步（无 .pb 降级文件、摘要 0 步且无 transcript）的空本地会话，直接归档空缓存避免无意义 RPC 超时
                    trajRes = {
                      cascadeId: cidLower,
                      numTotalSteps: 0,
                      rawTableStepCount: 0,
                      steps: [],
                      generatorMetadata: [],
                      trajectory: { metadata: {}, steps: [], generatorMetadata: [] },
                    };
                    loadedViaSqlite = true;
                  }
                }
              }
            }
            if (loadedViaSqlite) {
              recordSqliteFullReadAt(cidLower);
            }
            if (!trajRes) {
              const rpcTimeoutMs = isRemote
                ? Math.min(
                    REMOTE_TRAJECTORY_RPC_TIMEOUT_MS,
                    Math.max(REMOTE_MIN_REMAINING_BUDGET_MS, getRemoteRemainingBudgetMs())
                  )
                : 5000;
              trajRes = await callLsRpc(
                'GetCascadeTrajectory',
                { cascadeId: conv.cascadeId },
                rpcTimeoutMs,
                endpoint
              );
            }
            if (isRemote) {
              remoteConsecutiveTimeouts = 0;
            }
            if (!Array.isArray(trajRes?.trajectory?.steps)) {
              throw new Error('Trajectory steps unavailable');
            }
            const rawStepsUnfiltered = trajRes.trajectory.steps;
            if (!loadedViaSqlite && Number(trajRes.numTotalSteps) > rawStepsUnfiltered.length) {
              if (rawStepsUnfiltered.length > 0) {
                partialTailSteps = rawStepsUnfiltered;
                const tailIdx =
                  rawStepsUnfiltered[rawStepsUnfiltered.length - 1]?.metadata?.sourceTrajectoryStepInfo
                    ?.stepIndex;
                hasTailStepInfo = Number.isFinite(Number(tailIdx));
              }
              throw new Error('Incomplete trajectory; retaining cached usage');
            }
            activeCooldownMap.delete(cooldownKey);
            const rawGenMeta = trajRes?.trajectory?.generatorMetadata || [];
            const { steps: rawSteps, generatorMeta } = loadedViaSqlite
              ? { steps: rawStepsUnfiltered, generatorMeta: rawGenMeta }
              : filterClonedTrajectorySteps(rawStepsUnfiltered, rawGenMeta, cidLower);
            if (!isRemote && !loadedViaSqlite) {
              for (const rawSt of rawSteps) {
                const gi = rawSt?.generateImage;
                const mediaUri = gi?.generatedMedia?.uri;
                if (gi && mediaUri && !(Number(gi.width) > 0 && Number(gi.height) > 0)) {
                  const dims = readLocalImageDimensionsFromUri(mediaUri);
                  if (dims) {
                    gi.width = dims.width;
                    gi.height = dims.height;
                  }
                }
              }
            }
            const steps = extractModelSteps(rawSteps, generatorMeta);
            if (
              steps.length === 0 &&
              (prev?.steps?.length || 0) > 0 &&
              !prev.offlineTranscriptFallback &&
              !conv.inSummaries &&
              !conv.dbPath
            ) {
              throw new Error('Empty orphan trajectory; retaining cached usage');
            }
            const nextLast = steps[steps.length - 1];

            // 提取轨迹内携带的子代理归属元数据、旁路提问父归属与派生的子代理引用列表
            const sqParentInfo = mergedSideQuestionParents[cidLower] || null;
            const extractedMeta = extractTrajectorySubagentMeta(trajRes, conv);
            const detectedSideQuestion = Boolean(
              trajRes?.isSideQuestion ||
                Number(trajRes?.trajectoryType) === 22 ||
                trajRes?.trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION' ||
                conv.isSideQuestion ||
                sqParentInfo
            );
            const defaultShortId = cidLower.slice(0, 8);
            const nonShortTitle = (t) => {
              const clean = String(t || '').trim();
              return clean && clean.toLowerCase() !== defaultShortId ? clean : '';
            };

            if (detectedSideQuestion) {
              const parentCid = String(
                sqParentInfo?.parentConversationId ||
                  trajRes?.forkParentConversationId ||
                  extractedMeta.parentConversationId ||
                  conv.parentConversationId ||
                  ''
              )
                .trim()
                .toLowerCase();
              const sqTitle = String(
                sqParentInfo?.title ||
                  trajRes?.firstOwnUserPrompt ||
                  transcriptFirstTitle ||
                  (prev?.isSideQuestion ? nonShortTitle(prev?.title) : '') ||
                  nonShortTitle(conv.title) ||
                  ''
              ).trim();
              const cleanSqRole = sqTitle && sqTitle !== '旁路提问' ? sqTitle : '';
              conv.isSideQuestion = true;
              conv.parentConversationId = parentCid;
              const extRoot = String(extractedMeta.rootConversationId || '').trim().toLowerCase();
              const prevConvRoot = String(conv.rootConversationId || '').trim().toLowerCase();
              conv.rootConversationId =
                (extRoot && extRoot !== cidLower ? extRoot : '') ||
                (prevConvRoot && prevConvRoot !== cidLower ? prevConvRoot : '') ||
                parentCid ||
                '';
              conv.title = cleanSqRole || '旁路提问';
              conv.subagentSpec = {
                typeName: 'side_question',
                role: cleanSqRole || '旁路提问',
              };
              conv.agentScriptName = '';
              conv.createdTimeMs =
                extractedMeta.createdTimeMs || steps[0]?.createdAtMs || conv.createdTimeMs || 0;
              conv.isSubagent = Boolean(conv.parentConversationId || conv.rootConversationId);
            } else {
              conv.parentConversationId = extractedMeta.parentConversationId;
              conv.rootConversationId = extractedMeta.rootConversationId;
              conv.subagentSpec = extractedMeta.subagentSpec;
              conv.agentScriptName = extractedMeta.agentScriptName;
              conv.createdTimeMs = extractedMeta.createdTimeMs;
              conv.isSubagent =
                Boolean(conv.parentConversationId) ||
                Boolean(
                  conv.rootConversationId && conv.rootConversationId !== cidLower
                );
              if (!isRemote && !nonShortTitle(conv.title)) {
                const annTitle = nonShortTitle(readAnnotationTitleForCascade(cidLower));
                const resolvedFallbackTitle =
                  annTitle || trajRes?.firstOwnUserPrompt || transcriptFirstTitle;
                if (resolvedFallbackTitle) {
                  conv.title = resolvedFallbackTitle;
                }
              }
            }
            if (loadedViaSqlite && Number.isFinite(trajRes?.rawTableStepCount) && !conv.inSummaries) {
              conv.rawStepCount = trajRes.rawTableStepCount;
            }

            const subagentRefs = extractSubagentRefsFromSteps(rawSteps);
            const rpcSwarmMeta = extractSwarmMetaFromSteps(rawSteps);
            const ownSwarmManifest =
              !isRemote && !conv.isSubagent ? getPollSwarmManifest(cidLower, conv, prev) : null;
            if (ownSwarmManifest?.workerRefs?.length) {
              const seenRefCids = new Set(subagentRefs.map((r) => r.cascadeId));
              for (const wRef of ownSwarmManifest.workerRefs) {
                if (!seenRefCids.has(wRef.cascadeId)) {
                  seenRefCids.add(wRef.cascadeId);
                  subagentRefs.push(wRef);
                }
              }
            }
            const resolvedSwarmTitle = !conv.isSubagent
              ? String(ownSwarmManifest?.title || rpcSwarmMeta?.title || '').trim()
              : '';
            if (!nonShortTitle(conv.title) && resolvedSwarmTitle) {
              conv.title = resolvedSwarmTitle;
            }
            conv.subagentRefs = subagentRefs;

            const lastStepMs = nextLast?.createdAtMs || 0;
            const resolvedLastModMs = Math.max(conv.lastModifiedMs || 0, lastStepMs);
            conv.lastModifiedMs = resolvedLastModMs;
            conv.stepCount = steps.length;
            const finalSig = buildConvSig(conv, true);

            const isParkedSwarm = isParkedOnSwarmWait(rawSteps);
            const effectiveIsRunning = isRunning && !isParkedSwarm;
            if (!effectiveIsRunning && conv.status === 'CASCADE_RUN_STATUS_RUNNING') {
              conv.status = 'IDLE';
            }

            const liveAct = resolveBestLiveActivity(
              conv.cascadeId,
              rawSteps,
              effectiveIsRunning,
              resolvedLastModMs || conv.createdTimeMs || 0,
              { isRemote, liveActivityMemoMap: activeLiveActivityMemo }
            );
            if (liveAct && liveAct.actionKey !== 'swarm_wait') {
              conv.liveActivity = liveAct;
              activeLiveActivityMemo.set(cidLower, liveAct);
            } else {
              if (liveAct?.actionKey === 'swarm_wait') {
                conv.status = 'IDLE';
              }
              conv.liveActivity = null;
              activeLiveActivityMemo.delete(cidLower);
            }

            const contextPreserved = preserveCachedContextTelemetry(steps, prev);
            const cacheEntry = {
              signature: finalSig,
              title: conv.title,
              lastModifiedMs: resolvedLastModMs,
              diskMtimeMs:
                conv.diskMtimeMs ?? readConversationMtime(diskConvMap.get(cidLower)),
              rawStepCount: conv.rawStepCount ?? contextPreserved.steps.length,
              wasRunning: conv.status === 'CASCADE_RUN_STATUS_RUNNING',
              contextLimitTelemetry: true,
              speedClearedTelemetry: true,
              turnRailTelemetry: true,
              wakeupTurnTelemetry: true,
              contextGroupsTelemetry: 3,
              anomalyTelemetry: 1,
              imageGenTelemetry: 2,
              steps: contextPreserved.steps,
              ...(contextPreserved.lastKnownStaticContext
                ? { lastKnownStaticContext: contextPreserved.lastKnownStaticContext }
                : {}),
              subagentRefs,
            };
            if (rpcSwarmMeta) cacheEntry.swarmMeta = rpcSwarmMeta;
            if (isParkedSwarm) cacheEntry.parkedOnSwarmWait = true;
            if (conv.diskFileSig) cacheEntry.diskFileSig = conv.diskFileSig;
            if (conv.workspaceUri) cacheEntry.workspaceUri = conv.workspaceUri;
            if (conv.appSource && conv.appSource !== 'standalone') {
              cacheEntry.appSource = conv.appSource;
            }
            if (conv.isSideQuestion) {
              cacheEntry.isSideQuestion = true;
            }
            if (conv.isSubagent) {
              cacheEntry.parentConversationId = conv.parentConversationId;
              cacheEntry.rootConversationId = conv.rootConversationId;
              if (conv.subagentSpec) cacheEntry.subagentSpec = conv.subagentSpec;
              if (conv.agentScriptName) cacheEntry.agentScriptName = conv.agentScriptName;
              if (conv.createdTimeMs) cacheEntry.createdTimeMs = conv.createdTimeMs;
              if (Number.isFinite(conv.spawnOrder)) cacheEntry.spawnOrder = conv.spawnOrder;
            }

            const stepsChanged =
              !prev ||
              Boolean(prev.offlineTranscriptFallback) ||
              prev.signature !== finalSig ||
              Boolean(prev.wasRunning) !== Boolean(cacheEntry.wasRunning) ||
              !prev.contextLimitTelemetry ||
              !prev.speedClearedTelemetry ||
              !prev.turnRailTelemetry ||
              Number(prev.contextGroupsTelemetry || 0) < 3 ||
              !prev.anomalyTelemetry ||
              Number(prev.imageGenTelemetry || 0) < 2 ||
              !Array.isArray(prev.subagentRefs) ||
              Boolean(prev.parkedOnSwarmWait) !== Boolean(cacheEntry.parkedOnSwarmWait) ||
              (prev.rootConversationId || '') !== (cacheEntry.rootConversationId || '') ||
              Boolean(prev.isSideQuestion) !== Boolean(cacheEntry.isSideQuestion) ||
              !sameSubagentRefs(prev.subagentRefs, subagentRefs) ||
              !isDeepStrictEqual(prev.swarmMeta || null, cacheEntry.swarmMeta || null) ||
              !isDeepStrictEqual(
                prev.lastKnownStaticContext || null,
                cacheEntry.lastKnownStaticContext || null
              ) ||
              !isDeepStrictEqual(prev.steps, cacheEntry.steps);

            if (!stepsChanged) cacheEntry.steps = prev.steps;
            const latestCachedBeforeWrite = getEntryCaseInsensitive(conv.cascadeId);
            if (
              cacheEntry.steps.length === 0 &&
              latestCachedBeforeWrite &&
              latestCachedBeforeWrite !== prev &&
              (latestCachedBeforeWrite.steps?.length || 0) > 0
            ) {
              conv.stepCount = latestCachedBeforeWrite.steps.length;
              return;
            }
            setEntry(conv.cascadeId, cacheEntry);
            activeCooldownMap.delete(cooldownKey);
            if (stepsChanged) {
              cacheDirty = true;
            }
          } catch (err) {
            const currentCached = getEntryCaseInsensitive(conv.cascadeId);
            const concurrentlyUpdatedWithSteps = Boolean(
              currentCached &&
                currentCached !== prev &&
                (currentCached.steps?.length || 0) > 0
            );
            if (concurrentlyUpdatedWithSteps) {
              conv.stepCount = currentCached.steps.length;
              return;
            }
            let offlineRecovered = false;
            const cidLower = conv.cascadeId.toLowerCase();
            const diskFiles = isRemote ? [] : diskConvMap.get(cidLower) || [];
            if (!isRemote && (!prev || prev.offlineTranscriptFallback || !(prev.steps?.length > 0))) {
              const offlineFallback = loadOfflineTranscriptConversation(
                conv,
                diskFiles,
                getExternalByLower(),
                localSummaryByLower.get(cidLower) || null,
                { skipSqlite: sqliteProbedEmpty || sqliteNotReady }
              );
              if (offlineFallback) {
                offlineRecovered = true;
                conv.title = offlineFallback.title;
                conv.lastModifiedMs = offlineFallback.lastModifiedMs;
                conv.stepCount = offlineFallback.steps.length;
                conv.subagentRefs = offlineFallback.subagentRefs;
                if (!conv.parentConversationId && offlineFallback.parentConversationId) {
                  conv.parentConversationId = offlineFallback.parentConversationId;
                }
                if (!conv.rootConversationId && offlineFallback.rootConversationId) {
                  conv.rootConversationId = offlineFallback.rootConversationId;
                }
                conv.isSubagent =
                  Boolean(conv.parentConversationId) ||
                  Boolean(conv.rootConversationId && conv.rootConversationId !== cidLower);
                const resolvedDiskMtime = conv.diskMtimeMs ?? readConversationMtime(diskFiles);
                const offlinePreserved = preserveCachedContextTelemetry(offlineFallback.steps, prev);
                const offlineEntry = {
                  signature: sig,
                  title: offlineFallback.title,
                  ...(offlineFallback.appSource ? { appSource: offlineFallback.appSource } : {}),
                  ...(conv.workspaceUri ? { workspaceUri: conv.workspaceUri } : {}),
                  ...(conv.diskFileSig ? { diskFileSig: conv.diskFileSig } : {}),
                  lastModifiedMs: offlineFallback.lastModifiedMs,
                  diskMtimeMs: resolvedDiskMtime,
                  rawStepCount: conv.rawStepCount ?? offlinePreserved.steps.length,
                  wasRunning: isRunning,
                  offlineTranscriptFallback: true,
                  ...(offlineFallback.fromSqlite ? { offlineSqliteTelemetry: true } : {}),
                  contextLimitTelemetry: true,
                  speedClearedTelemetry: true,
                  turnRailTelemetry: true,
                  wakeupTurnTelemetry: true,
                  contextGroupsTelemetry: 3,
                  anomalyTelemetry: 1,
                  imageGenTelemetry: 2,
                  steps: offlinePreserved.steps,
                  ...(offlinePreserved.lastKnownStaticContext
                    ? { lastKnownStaticContext: offlinePreserved.lastKnownStaticContext }
                    : {}),
                  subagentRefs: offlineFallback.subagentRefs,
                };
                if (conv.isSubagent) {
                  offlineEntry.parentConversationId = conv.parentConversationId;
                  offlineEntry.rootConversationId = conv.rootConversationId;
                  if (conv.subagentSpec) offlineEntry.subagentSpec = conv.subagentSpec;
                  if (conv.agentScriptName) offlineEntry.agentScriptName = conv.agentScriptName;
                  if (conv.createdTimeMs) offlineEntry.createdTimeMs = conv.createdTimeMs;
                  if (Number.isFinite(conv.spawnOrder)) offlineEntry.spawnOrder = conv.spawnOrder;
                }
                const changed =
                  !prev ||
                  prev.signature !== sig ||
                  prev.title !== offlineEntry.title ||
                  Boolean(prev.wasRunning) !== isRunning ||
                  Boolean(prev.offlineSqliteTelemetry) !== Boolean(offlineEntry.offlineSqliteTelemetry) ||
                  Number(prev.imageGenTelemetry || 0) < 2 ||
                  !sameSubagentRefs(prev.subagentRefs || [], offlineEntry.subagentRefs || []) ||
                  !isDeepStrictEqual(prev.steps, offlineEntry.steps);
                if (!changed) offlineEntry.steps = prev.steps;
                setEntry(conv.cascadeId, offlineEntry);
                if (changed) {
                  cacheDirty = true;
                }
              }
            }
            const postFallbackCached = getEntryCaseInsensitive(conv.cascadeId);
            const hasCachedSteps = Boolean(postFallbackCached?.steps?.length > 0);
            const normalizedEmpty =
              !offlineRecovered &&
              !prev &&
              !hasCachedSteps &&
              !isRemote &&
              (sqliteProbedEmpty || (!sqliteNotReady && !sqliteReadFailed && hasLocalPbFile(diskFiles)));
            if (normalizedEmpty) {
              // 本地 .db 为空壳或会话仅落盘加密 .pb、且连 transcript.jsonl 与 RPC 均无法恢复步骤时，避免顶栏继续虚标原始 step_count
              conv.stepCount = 0;
            }
            if (
              !offlineRecovered &&
              !(
                (!conv.inSummaries || summariesFromLocalDb || conv.appSource === 'cli') &&
                /(?:\(404\)|\bnot_found\b|Language Server address unavailable)/i.test(
                  String(err?.message || '')
                )
              )
            ) {
              console.error(`Failed loading trajectory ${conv.cascadeId}: ${err.message}`);
            }
            const errText = String(err?.message || '');
            const isNotFoundErr = /(?:\(404\)|\bnot_found\b)/i.test(errText);
            const isTimeoutErr = /(?:timed\s*out|timeout|etimedout|aborted)/i.test(errText);
            if (isRemote && isTimeoutErr) {
              remoteConsecutiveTimeouts += 1;
            }
            if (!(isRunning && (hasTailStepInfo || offlineRecovered))) {
              const cooldownMs = isNotFoundErr
                ? NOT_FOUND_RPC_COOLDOWN_MS
                : isRemote
                  ? isRunning || isReq
                    ? REMOTE_ACTIVE_FAILED_RPC_COOLDOWN_MS
                    : REMOTE_FAILED_RPC_COOLDOWN_MS
                  : isRunning || isReq
                    ? ACTIVE_FAILED_RPC_COOLDOWN_MS
                    : FAILED_RPC_COOLDOWN_MS;
              activeCooldownMap.set(cooldownKey, { failedAt: Date.now(), cooldownMs, normalizedEmpty });
            }
            const tailStepsOnErr =
              partialTailSteps.length > 0
                ? partialTailSteps
                : isRemote
                  ? []
                  : readTranscriptTailSteps(conv.cascadeId);
            const parkedOnErr =
              tailStepsOnErr.length > 0
                ? isParkedOnSwarmWait(tailStepsOnErr)
                : Boolean(prev?.parkedOnSwarmWait) && prev.signature === sig;
            if (!isRunning || (!offlineRecovered && parkedOnErr)) {
              if (isRunning) {
                conv.status = 'IDLE';
                conv.liveActivity = null;
              }
              activeLiveActivityMemo.delete(conv.cascadeId.toLowerCase());
            } else {
              const fallbackLive = resolveBestLiveActivity(
                conv.cascadeId,
                partialTailSteps,
                true,
                conv.lastModifiedMs || conv.createdTimeMs || 0,
                { isRemote, liveActivityMemoMap: activeLiveActivityMemo }
              );
              conv.liveActivity = fallbackLive;
              if (fallbackLive) {
                activeLiveActivityMemo.set(conv.cascadeId.toLowerCase(), fallbackLive);
              }
            }
            if (
              !offlineRecovered &&
              prev &&
              getEntry(conv.cascadeId) === prev &&
              String(prev.signature || '').startsWith(`${CACHE_SCHEMA_VERSION}:`) &&
              !Array.isArray(prev.subagentRefs)
            ) {
              setEntry(conv.cascadeId, { ...prev, subagentRefs: [] });
              cacheDirty = true;
            }
          }
        })
      );
    }
  }

  // 阶段 1：拉取常规新增/变更会话，以及摘要列表中尚未提取 subagentRefs 的会话
  // 先对处于冷却期且已确认无有效步骤的会话归零 stepCount，再选取主焦点会话，避免空壳/不可读会话抢占升级优先级。
  for (const conv of rawConversations) {
    if (
      !(getEntryCaseInsensitive(conv.cascadeId)?.steps?.length > 0) &&
      getCooldownRecord(conv, buildConvSig(conv))?.normalizedEmpty
    ) {
      conv.stepCount = 0;
    }
  }
  const contextTelemetryCascadeId = reqLower || rawConversations.find(
    (c) =>
      !c.isSideQuestion &&
      (c.stepCount > 0 || (c.needsInitialLoad && c.rawStepCount > 0) || c.status === 'CASCADE_RUN_STATUS_RUNNING')
  )?.cascadeId.toLowerCase();
  const selectedRootId = rawConversations.find(
    (c) => c.cascadeId.toLowerCase() === contextTelemetryCascadeId
  )?.rootConversationId || contextTelemetryCascadeId;
  function hasMissingTurnRailFields(cached) {
    if (cached?._stepFlags) {
      return Boolean(cached._stepFlags.hasMissingTurnRailFields);
    }
    const steps = cached?.steps || [];
    const lastCachedStep = steps[steps.length - 1];
    if (!lastCachedStep) return false;
    return !Object.prototype.hasOwnProperty.call(lastCachedStep, 'turnIndex');
  }
  function hasDroppedContextGroups(cached) {
    const grpVer = Number(cached?.contextGroupsTelemetry || 0);
    if (grpVer >= 3) return false;
    const steps = cached?.steps || [];
    if (grpVer === 2) {
      if (cached?._stepFlags) {
        return steps.length > 0 && !cached._stepFlags.hasAnyContextBreakdown;
      }
      return steps.length > 0 && !steps.some((st) => Boolean(st?.contextBreakdown));
    }
    if (steps.some((st) => st?.isCompactionStep)) {
      return true;
    }
    if (cached?.contextGroupsTelemetry) return false;
    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      if (!st || st.isCompactionStep) break;
      if (st.contextBreakdown) {
        const cb = st.contextBreakdown;
        const cbSum =
          Number(cb.totalTokens || 0) ||
          Number(cb.messagesTokens || 0) +
            Number(cb.systemToolsTokens || 0) +
            Number(cb.mcpToolsTokens || 0) +
            Number(cb.skillsTokens || 0) +
            Number(cb.systemPromptTokens || 0) +
            Number(cb.userRulesTokens || 0);
        return Number(st.estimatedContextTokens || 0) > cbSum;
      }
    }
    return false;
  }

  function needsWakeupTurnRefresh(conv, cached) {
    if (!conv?.isSubagent || conv.isSideQuestion || cached?.wakeupTurnTelemetry) return false;
    if (cached?._stepFlags) {
      return (cached.steps?.length || 0) > 0 && !cached._stepFlags.hasAnyTurnIndex;
    }
    const steps = cached?.steps || [];
    return steps.length > 0 && steps.every((s) => !s?.turnIndex);
  }

  let remainingTimingRefreshes = LEGACY_MIGRATION_BATCH_SIZE;
  const toFetch = rawConversations.filter((conv) => {
    const lowerCid = conv.cascadeId.toLowerCase();
    let cached = getEntry(conv.cascadeId);
    const isRunning = conv.status === 'CASCADE_RUN_STATUS_RUNNING';
    if (
      summariesFromLocalDb &&
      !cached &&
      lowerCid !== reqLower &&
      !isRunning &&
      conv.rawStepCount === 0 &&
      !diskConvMap.has(lowerCid) &&
      !findTranscriptPath(lowerCid) &&
      !getExternalByLower().has(lowerCid) &&
      T3_ANTIGRAVITY_SETUP_RE.test(decodeWorkspaceFileUriToPath(conv.workspaceUri))
    ) {
      // A summary-only T3 probe has no local trajectory to recover. Recheck on later polls.
      return false;
    }
    const sig = buildConvSig(conv);
    if (isFetchInCooldown(conv, sig)) return false;
    if (!cached || conv.needsInitialLoad) return true;
    if (
      !isRemote &&
      !(cached.steps?.length > 0) &&
      getExternalByLower().has(lowerCid)
    ) {
      return true;
    }
    const hasLiveBacking = Boolean(
      conv.inSummaries ||
        conv.dbPath ||
        (diskConvMap.get(lowerCid)?.length || 0) > 0 ||
        observedLiveIds.has(lowerCid)
    );
    if (cached.archived && hasLiveBacking) {
      const unarchived = { ...cached };
      delete unarchived.archived;
      setEntry(conv.cascadeId, unarchived);
      cached = getEntry(conv.cascadeId) || unarchived;
      cacheDirty = true;
    } else if (
      !hasLiveBacking &&
      (cached.steps?.length || 0) > 0 &&
      !cached.offlineTranscriptFallback
    ) {
      if (cached.archived) {
        return false;
      }
      if (hasAuthoritativeSourceSnapshot) {
        const parentRefLower = String(
          conv.rootConversationId || conv.parentConversationId || ''
        ).toLowerCase();
        const linkedToLiveParent = Boolean(parentRefLower && observedLiveIds.has(parentRefLower));
        if (!linkedToLiveParent) {
          setEntry(conv.cascadeId, { ...cached, archived: true });
          cacheDirty = true;
          return false;
        }
      }
    }
    const isSelectedFamily =
      lowerCid === contextTelemetryCascadeId ||
      lowerCid === selectedRootId ||
      Boolean(conv.rootConversationId && conv.rootConversationId.toLowerCase() === selectedRootId);
    if (!cached.contextLimitTelemetry && lowerCid === contextTelemetryCascadeId) return true;
    const isImgGenAgent =
      String(
        conv.subagentSpec?.typeName ||
          cached.subagentSpec?.typeName ||
          cached.agentTypeName ||
          ''
      )
        .trim()
        .toLowerCase() === 'image-generator';
    const hasImgGenSteps =
      Array.isArray(cached.steps) && cached.steps.some((st) => Boolean(st?.isImageGenStep));
    if (Number(cached.imageGenTelemetry || 0) < 2 && (isImgGenAgent || hasImgGenSteps)) {
      return true;
    }
    if (
      (!cached.turnRailTelemetry ||
        !cached.anomalyTelemetry ||
        hasMissingTurnRailFields(cached) ||
        needsWakeupTurnRefresh(conv, cached) ||
        hasDroppedContextGroups(cached)) &&
      isSelectedFamily
    ) {
      return true;
    }
    const hasCurrentSchema = String(cached.signature || '').startsWith(
      `${CACHE_SCHEMA_VERSION}:`
    );
    if (!hasCurrentSchema) return true;
    if (
      conv.dbPath &&
      sqliteAvailable &&
      !String(cached.signature || '').startsWith(`${CACHE_SCHEMA_VERSION}:sqlite:`)
    ) {
      return true;
    }
    if (hasMissingStepFields(cached)) return true;
    const missingSubagentRefs = !Array.isArray(cached.subagentRefs);
    let sigMatches = cached.signature === sig;
    if (
      !sigMatches &&
      conv.dbPath &&
      sqliteAvailable &&
      normalizeEmptyWalSqliteSig(cached.signature) === sig
    ) {
      setEntry(conv.cascadeId, { ...cached, signature: sig });
      cacheDirty = true;
      sigMatches = true;
    }
    const tryThrottleRunningSqlite = () => {
      const decision = shouldThrottleRunningSqliteScan({
        dbPath: conv.dbPath,
        dbTotalBytes: conv.dbTotalBytes,
        sqliteAvailable,
        cached,
        sigMatches,
        isRunning,
        forceRefresh,
        nowMs: nowPollMs,
        lastFullReadMs: sqliteFullReadAtMemo.get(lowerCid) || 0,
      });
      if (!decision.throttle) return false;
      if (!sigMatches && conv.dbPath) {
        const tailRes = readLocalSqliteLiveTail(conv.dbPath, 16);
        const tailSteps = tailRes?.steps || [];
        if (isParkedOnSwarmWait(tailSteps)) {
          return false;
        }
        const liveAct = resolveBestLiveActivity(
          conv.cascadeId,
          tailSteps,
          true,
          conv.lastModifiedMs || conv.createdTimeMs || 0,
          { isRemote: false, liveActivityMemoMap: activeLiveActivityMemo }
        );
        if (liveAct?.actionKey === 'swarm_wait') {
          return false;
        }
        if (liveAct) {
          conv.liveActivity = liveAct;
          activeLiveActivityMemo.set(lowerCid, liveAct);
        } else {
          conv.liveActivity = null;
          activeLiveActivityMemo.delete(lowerCid);
        }
      }
      // sigMatches === true 时不盲目锁定旧 memo，留给收尾循环读取廉价的 transcript 尾部以即时感知仅在 transcript 发生的状态切换（无 transcript 时自动回退至 activeLiveActivityMemo）
      return true;
    };
    if (!conv.inSummaries) {
      if (conv.dbPath && sqliteAvailable) {
        if (Boolean(isRunning) !== Boolean(cached.wasRunning) || !sigMatches) {
          if (!missingSubagentRefs && tryThrottleRunningSqlite()) {
            return false;
          }
          return true;
        }
        return false;
      }
      if (isRunning || cached.wasRunning) return true;
      if (
        cached.offlineTranscriptFallback &&
        !cached.offlineSqliteTelemetry &&
        hasBuiltinNodeSqlite() &&
        hasLocalSqliteDb(diskConvMap.get(lowerCid)) &&
        !String(cached.signature || '').startsWith(`${CACHE_SCHEMA_VERSION}:sqlite:`)
      ) {
        return true;
      }
      const localSum = localSummaryByLower.get(lowerCid);
      if (cached.offlineTranscriptFallback && localSum?.title && cached.title !== localSum.title) {
        return true;
      }
      if (missingSubagentRefs && lowerCid === reqLower) {
        return true;
      }
      if (
        conv.diskMtimeMs > 0 &&
        conv.diskMtimeMs > (cached.diskMtimeMs || cached.lastModifiedMs || 0)
      ) return true;
    } else {
      const shouldRetryOfflineUpgrade =
        Boolean(cached.offlineTranscriptFallback) &&
        (!summariesFromLocalDb ||
          conv.appSource !== 'cli' ||
          (forceRefresh && lowerCid === reqLower));
      if (shouldRetryOfflineUpgrade || missingSubagentRefs) {
        return true;
      }
      if (!sigMatches || isRunning || cached.wasRunning) {
        if (tryThrottleRunningSqlite()) {
          return false;
        }
        return true;
      }
    }
    // 保留已有效的历史测速，按批补读旧版测量口径或需要确认原始状态与生成结束时间的历史步骤。
    const hasIncompleteTiming = cached?._stepFlags
      ? Boolean(cached._stepFlags.hasIncompleteTiming)
      : readStepFieldChecks(cached.steps).hasIncompleteTiming;
    if (hasOutdatedMeasurement(cached) || (!cached.speedClearedTelemetry && hasIncompleteTiming)) {
      if (isSelectedFamily) return true;
      if (remainingTimingRefreshes > 0) {
        remainingTimingRefreshes -= 1;
        return true;
      }
    }
    return false;
  });

  let fetchQueue = toFetch;
  if (isRemote && toFetch.length > 0) {
    const priorityConvs = [];
    const backgroundConvs = [];
    for (const conv of toFetch) {
      const lowerCid = conv.cascadeId.toLowerCase();
      const isPriority =
        conv.status === 'CASCADE_RUN_STATUS_RUNNING' ||
        lowerCid === reqLower ||
        lowerCid === contextTelemetryCascadeId ||
        lowerCid === selectedRootId ||
        Boolean(conv.rootConversationId && conv.rootConversationId.toLowerCase() === selectedRootId);
      if (isPriority) {
        priorityConvs.push(conv);
      } else if (remainingRemoteBackgroundBudget > 0) {
        backgroundConvs.push(conv);
        remainingRemoteBackgroundBudget -= 1;
      }
    }
    fetchQueue = [...priorityConvs, ...backgroundConvs];
  }

  await fetchTrajectoryBatch(fetchQueue);

  /**
   * 阶段 2：根据父会话的 `subagentRefs` 将子代理归属关系、角色名称与启动顺序回填至子代理会话，
   * 支持多层嵌套子代理（主会话 -> 子代理 -> 二级子代理）逐层补拉与归属收敛。
   */
  async function reconcileParentSubagentRefs() {
    const byLowerId = new Map();
    for (let i = 0; i < rawConversations.length; i++) {
      byLowerId.set(rawConversations[i].cascadeId.toLowerCase(), rawConversations[i]);
    }
    for (let depth = 0; depth < MAX_SUBAGENT_RECONCILE_DEPTH; depth++) {
      const missingSubagentsToFetch = [];
      const parentCount = rawConversations.length;

      for (let pIdx = 0; pIdx < parentCount; pIdx++) {
        const parentConv = rawConversations[pIdx];
        const parentCached = getEntry(parentConv.cascadeId);
        const baseRefs = parentConv.subagentRefs || parentCached?.subagentRefs || [];
        const swarmManifest =
          !isRemote && !parentConv.isSubagent
            ? getPollSwarmManifest(parentConv.cascadeId, parentConv, parentCached)
            : null;
        let refs = baseRefs;
        if (swarmManifest?.workerRefs?.length) {
          const merged = Array.isArray(baseRefs) ? baseRefs.slice() : [];
          const seenRefCids = new Set(merged.map((r) => String(r?.cascadeId || '').toLowerCase()));
          for (const wRef of swarmManifest.workerRefs) {
            if (!seenRefCids.has(wRef.cascadeId)) {
              seenRefCids.add(wRef.cascadeId);
              merged.push(wRef);
            }
          }
          refs = merged;
        }
        if (!Array.isArray(refs) || refs.length === 0) continue;

        const parentId = parentConv.cascadeId.toLowerCase();
        const rootId = (
          parentConv.rootConversationId ||
          parentConv.parentConversationId ||
          parentId
        ).toLowerCase();

        for (const ref of refs) {
          const subCid = String(ref?.cascadeId || '').trim().toLowerCase();
          if (!subCid || subCid === parentId) continue;

          const canonSubId = canonicalIdByLower.get(subCid) || subCid;
          canonicalIdByLower.set(subCid, canonSubId);
          let subConv = byLowerId.get(subCid);
          const subCached = getEntry(subConv?.cascadeId || canonSubId);
          if (!subConv) {
            const subDiskFiles = diskConvMap.get(subCid) || [];
            const subDbInfo = sqliteAvailable ? resolveBestSqliteDbInfo(subDiskFiles) : null;
            const subNeedFb =
              !isRemote &&
              subDiskFiles.length > 0 &&
              (!subDbInfo ||
                hasLocalPbFile(subDiskFiles) ||
                Boolean(subCached?.offlineTranscriptFallback));
            const subFallbackInfo = subNeedFb ? computeFallbackDiskInfo(subDiskFiles) : null;
            const diskMtimeMs = Math.max(
              readConversationMtime(subDiskFiles),
              subDbInfo?.mtimeMs || 0,
              subFallbackInfo?.mtimeMs || 0
            );
            const lastStepMs = subCached?.steps?.[subCached.steps.length - 1]?.createdAtMs || 0;
            const stepCount = Number(subCached?.steps?.length || 0);
            subConv = {
              cascadeId: canonSubId,
              title: ref.role || subCached?.title || canonSubId.slice(0, 8),
              stepCount,
              rawStepCount: stepCount,
              status: 'IDLE',
              lastModifiedTime: '',
              lastModifiedMs: Math.max(
                subCached?.lastModifiedMs || 0,
                lastStepMs,
                diskMtimeMs,
                ref.createdTimeMs || 0
              ),
              diskMtimeMs,
              dbPath: subDbInfo?.dbPath || '',
              dbTotalBytes: Number(subDbInfo?.totalBytes || 0),
              diskFileSig: subDbInfo?.sig || '',
              fallbackDiskSig: subFallbackInfo?.sig || '',
              appSource: isRemote
                ? 'ssh'
                : inferAppSourceFromSummary('', subDiskFiles, subCached?.appSource || 'standalone'),
              inSummaries: false,
              needsInitialLoad: !subCached,
              isSubagent: true,
              isSideQuestion: false,
              parentConversationId: parentId,
              rootConversationId: rootId,
              subagentSpec: mergeSubagentSpecs(ref, subCached?.subagentSpec),
              agentScriptName: subCached?.agentScriptName || '',
              createdTimeMs: ref.createdTimeMs || subCached?.createdTimeMs || 0,
              spawnOrder: Number.isFinite(ref.spawnOrder) ? ref.spawnOrder : null,
              subagentRefs: Array.isArray(subCached?.subagentRefs) ? subCached.subagentRefs : null,
            };
            rawConversations.push(subConv);
            byLowerId.set(subCid, subConv);
          } else {
            subConv.isSubagent = true;
            subConv.parentConversationId = subConv.parentConversationId || parentId;
            subConv.rootConversationId = subConv.rootConversationId || rootId;
            subConv.subagentSpec = mergeSubagentSpecs(subConv.subagentSpec, ref);
            if (ref.createdTimeMs && !subConv.createdTimeMs) {
              subConv.createdTimeMs = ref.createdTimeMs;
            }
            if (Number.isFinite(ref.spawnOrder) && !Number.isFinite(subConv.spawnOrder)) {
              subConv.spawnOrder = ref.spawnOrder;
            }
            if (Array.isArray(subCached?.steps)) {
              subConv.stepCount = subCached.steps.length;
            }
          }

          const targetCacheKey = subConv.cascadeId;
          const existingSubCache = getEntry(targetCacheKey);
          const isSelectedSubFamily = rootId === selectedRootId;
          const subSig = buildConvSig(subConv);
          const canUpgradeOfflineSub =
            Boolean(existingSubCache?.offlineTranscriptFallback && subConv.inSummaries) &&
            (!summariesFromLocalDb || subConv.appSource !== 'cli') &&
            !attemptedFetchIds.has(subCid) &&
            !isFetchInCooldown(subConv, subSig);
          const isImgGenSub =
            String(
              subConv.subagentSpec?.typeName ||
                existingSubCache?.subagentSpec?.typeName ||
                existingSubCache?.agentTypeName ||
                ''
            )
              .trim()
              .toLowerCase() === 'image-generator';
          const hasSubImgGenSteps =
            Array.isArray(existingSubCache?.steps) &&
            existingSubCache.steps.some((st) => Boolean(st?.isImageGenStep));
          const hasValidSubCache =
            existingSubCache &&
            !canUpgradeOfflineSub &&
            String(existingSubCache.signature || '').startsWith(
              subConv.dbPath && sqliteAvailable
                ? `${CACHE_SCHEMA_VERSION}:sqlite:`
                : `${CACHE_SCHEMA_VERSION}:`
            ) &&
            !hasMissingStepFields(existingSubCache) &&
            (!(isImgGenSub || hasSubImgGenSteps) || Number(existingSubCache.imageGenTelemetry || 0) >= 2) &&
            (!isSelectedSubFamily ||
              (!hasOutdatedMeasurement(existingSubCache) &&
                Boolean(existingSubCache.turnRailTelemetry) &&
                Boolean(existingSubCache.anomalyTelemetry) &&
                !hasMissingTurnRailFields(existingSubCache) &&
                !needsWakeupTurnRefresh(subConv, existingSubCache) &&
                !hasDroppedContextGroups(existingSubCache)));

          if (hasValidSubCache) {
            const updatedMetadata = {};
            if (existingSubCache.parentConversationId !== subConv.parentConversationId) {
              updatedMetadata.parentConversationId = subConv.parentConversationId;
            }
            if (existingSubCache.rootConversationId !== subConv.rootConversationId) {
              updatedMetadata.rootConversationId = subConv.rootConversationId;
            }
            const nextSpec = sanitizeSubagentSpec(subConv.subagentSpec);
            const prevSpec = existingSubCache.subagentSpec || null;
            if (
              nextSpec &&
              (!prevSpec ||
                (prevSpec.typeName || '') !== nextSpec.typeName ||
                (prevSpec.role || '') !== nextSpec.role)
            ) {
              updatedMetadata.subagentSpec = nextSpec;
            }
            if (
              subConv.createdTimeMs &&
              existingSubCache.createdTimeMs !== subConv.createdTimeMs
            ) {
              updatedMetadata.createdTimeMs = subConv.createdTimeMs;
            }
            if (
              Number.isFinite(subConv.spawnOrder) &&
              existingSubCache.spawnOrder !== subConv.spawnOrder
            ) {
              updatedMetadata.spawnOrder = subConv.spawnOrder;
            }
            if (!Array.isArray(existingSubCache.subagentRefs)) {
              updatedMetadata.subagentRefs = [];
            }
            if (Object.keys(updatedMetadata).length > 0) {
              setEntry(targetCacheKey, { ...existingSubCache, ...updatedMetadata });
              cacheDirty = true;
            }
          } else {
            if (!attemptedFetchIds.has(subCid) && !isFetchInCooldown(subConv, subSig)) {
              missingSubagentsToFetch.push(subConv);
            }
          }
        }
      }

      if (missingSubagentsToFetch.length === 0 || isRemoteFetchHalted()) break;
      let subagentFetchQueue = missingSubagentsToFetch;
      if (isRemote) {
        const prioritySubs = [];
        const backgroundSubs = [];
        for (const subConv of missingSubagentsToFetch) {
          const isPrioritySub =
            subConv.status === 'CASCADE_RUN_STATUS_RUNNING' ||
            subConv.cascadeId.toLowerCase() === reqLower ||
            Boolean(subConv.rootConversationId && subConv.rootConversationId.toLowerCase() === selectedRootId);
          if (isPrioritySub) {
            prioritySubs.push(subConv);
          } else if (remainingRemoteBackgroundBudget > 0) {
            backgroundSubs.push(subConv);
            remainingRemoteBackgroundBudget -= 1;
          }
        }
        subagentFetchQueue = [...prioritySubs, ...backgroundSubs];
      }
      if (subagentFetchQueue.length === 0) break;
      await fetchTrajectoryBatch(subagentFetchQueue);
    }
  }

  await reconcileParentSubagentRefs();

  // 阶段 3：对剩余尚未标记 subagentRefs 的纯磁盘历史会话每次增量迁移最多 8 个（远端共享整轮背景额度），避免单次轮询阻塞
  const legacyBatchCap = isRemote
    ? isRemoteFetchHalted()
      ? 0
      : Math.min(LEGACY_MIGRATION_BATCH_SIZE, remainingRemoteBackgroundBudget)
    : LEGACY_MIGRATION_BATCH_SIZE;
  const remainingLegacyDiskConvs =
    legacyBatchCap > 0
      ? rawConversations
          .filter((c) => {
            const sig = buildConvSig(c);
            if (attemptedFetchIds.has(c.cascadeId.toLowerCase()) || isFetchInCooldown(c, sig)) {
              return false;
            }
            const cached = getEntry(c.cascadeId);
            return cached && !Array.isArray(cached.subagentRefs);
          })
          .slice(0, legacyBatchCap)
      : [];

  if (remainingLegacyDiskConvs.length > 0) {
    if (isRemote) {
      remainingRemoteBackgroundBudget = Math.max(
        0,
        remainingRemoteBackgroundBudget - remainingLegacyDiskConvs.length
      );
    }
    await fetchTrajectoryBatch(remainingLegacyDiskConvs);
    await reconcileParentSubagentRefs();
  }

  // 阶段 4：将多层嵌套子代理的 rootConversationId 沿着父链向上收敛至最顶层根会话，防止二级子代理丢失
  const byId = new Map(rawConversations.map((c) => [c.cascadeId.toLowerCase(), c]));
  for (const conv of rawConversations) {
    if (!conv.isSubagent) continue;
    const cid = conv.cascadeId.toLowerCase();
    let candidate = (conv.rootConversationId || conv.parentConversationId || '').toLowerCase();
    if (candidate === cid) {
      candidate = (conv.parentConversationId || '').toLowerCase();
    }
    const visited = new Set([cid]);
    while (candidate && !visited.has(candidate)) {
      visited.add(candidate);
      const ancestor = byId.get(candidate);
      if (!ancestor || !ancestor.isSubagent) break;
      const nextUp = (
        ancestor.parentConversationId ||
        ancestor.rootConversationId ||
        ''
      ).toLowerCase();
      if (!nextUp || nextUp === candidate) break;
      candidate = nextUp;
    }
    if (candidate && candidate !== conv.rootConversationId) {
      conv.rootConversationId = candidate;
      const cached = getEntry(conv.cascadeId);
      if (cached && cached.rootConversationId !== candidate) {
        setEntry(conv.cascadeId, { ...cached, rootConversationId: candidate });
        cacheDirty = true;
      }
    }
  }

  const hasRunningSessions = rawConversations.some(
    (c) => c.status === 'CASCADE_RUN_STATUS_RUNNING'
  );
  if (cacheDirty || (hasPendingSave() && !hasRunningSessions)) {
    persistCacheIfNeeded({ hasRunningSessions });
  }

  // 确保所有处于 RUNNING 状态的会话（含本轮未触发 RPC 拉取的会话）都同步了最新的实时动作摘要，并剔除已进入 swarm_wait 待命的假运行态
  for (const conv of rawConversations) {
    if (conv.status === 'CASCADE_RUN_STATUS_RUNNING') {
      if (!conv.liveActivity) {
        const cachedConv = getEntry(conv.cascadeId);
        const parkedByCache =
          Boolean(cachedConv?.parkedOnSwarmWait) &&
          cachedConv.signature === buildConvSig(conv);
        const tailSteps = isRemote ? [] : readTranscriptTailSteps(conv.cascadeId);
        const prevMemoAct = activeLiveActivityMemo.get(conv.cascadeId.toLowerCase()) || null;
        const floorStepIdx = Math.max(
          prevMemoAct ? (liveActivitySourceStepIdx.get(prevMemoAct) ?? -1) : -1,
          getMaxCachedStepIndex(cachedConv?.steps)
        );
        const tailStepIdx = tailSteps.length > 0 ? getMaxMeaningfulStepIndex(tailSteps) : -1;
        const transcriptIsStale =
          floorStepIdx >= 0 && tailStepIdx >= 0 && tailStepIdx < floorStepIdx;
        const isParked =
          tailSteps.length > 0 && !transcriptIsStale
            ? isParkedOnSwarmWait(tailSteps)
            : parkedByCache;
        if (isParked) {
          conv.status = 'IDLE';
          conv.liveActivity = null;
          activeLiveActivityMemo.delete(conv.cascadeId.toLowerCase());
          continue;
        }
        const fallbackMs = conv.lastModifiedMs || conv.createdTimeMs || 0;
        const resolved = resolveBestLiveActivity(conv.cascadeId, [], true, fallbackMs, {
          isRemote,
          liveActivityMemoMap: activeLiveActivityMemo,
          minStepIdx: floorStepIdx,
        });
        if (resolved?.actionKey === 'swarm_wait') {
          conv.status = 'IDLE';
          conv.liveActivity = null;
          activeLiveActivityMemo.delete(conv.cascadeId.toLowerCase());
          continue;
        }
        conv.liveActivity = resolved;
        if (resolved) {
          activeLiveActivityMemo.set(conv.cascadeId.toLowerCase(), resolved);
        }
      } else if (conv.liveActivity.actionKey === 'swarm_wait') {
        conv.status = 'IDLE';
        conv.liveActivity = null;
        activeLiveActivityMemo.delete(conv.cascadeId.toLowerCase());
      }
    } else {
      conv.liveActivity = null;
      activeLiveActivityMemo.delete(conv.cascadeId.toLowerCase());
    }
  }

  // 按最终收敛的 rootConversationId 将所有层级的子代理挂载至对应顶层根会话下；孤儿子代理绝不提升为顶层根会话
  const subagentsByRoot = new Map();
  const conversations = [];
  let requestOnlyConversationId = '';

  for (const conv of rawConversations) {
    const cid = conv.cascadeId.toLowerCase();
    const rootId = (conv.rootConversationId || conv.parentConversationId || '').toLowerCase();
    const rootTarget = byId.get(rootId);
    if (conv.isSubagent || conv.isSideQuestion) {
      if (
        conv.isSideQuestion &&
        Number(conv.stepCount || 0) === 0 &&
        conv.status !== 'CASCADE_RUN_STATUS_RUNNING'
      ) {
        if (cid !== reqLower) {
          continue;
        }
        requestOnlyConversationId = reqLower;
      }
      if (
        rootId &&
        rootId !== cid &&
        rootTarget &&
        !rootTarget.isSubagent &&
        !rootTarget.isSideQuestion
      ) {
        if (!subagentsByRoot.has(rootId)) {
          subagentsByRoot.set(rootId, []);
        }
        subagentsByRoot.get(rootId).push(conv);
      } else if (conv.isSideQuestion && cid === reqLower) {
        conversations.push(conv);
      }
    } else {
      conversations.push(conv);
    }
  }

  let titleBackfillDirty = false;
  for (const rootConv of conversations) {
    const cid = rootConv.cascadeId.toLowerCase();
    const rootCached = getEntry(rootConv.cascadeId);
    const swarmManifest = isRemote ? null : getPollSwarmManifest(cid, rootConv, rootCached);
    const swarmTitle = String(swarmManifest?.title || rootCached?.swarmMeta?.title || '').trim();
    if (swarmTitle) {
      rootConv.swarmTitle = swarmTitle;
      if (!isMeaningfulTitle(rootConv.title, cid)) {
        rootConv.title = swarmTitle;
      }
    }
    if (!isMeaningfulTitle(rootConv.title, cid)) {
      const localSumTitle = localSummaryByLower.get(cid)?.title || '';
      let recoveredTitle = pickFirstMeaningfulTitle(cid, [
        localSumTitle,
        rootCached?.title,
      ]);
      if (!recoveredTitle && rootCached) {
        const titleSourceEntry = rootCached._coldSteps
          ? getHydratedEntry(rootConv.cascadeId) || rootCached
          : rootCached;
        recoveredTitle = pickFirstMeaningfulTitle(cid, [
          extractFirstStepTurnTitle(titleSourceEntry?.steps),
        ]);
      }
      if (!recoveredTitle && !isRemote) {
        recoveredTitle = probeLocalFallbackTitle(
          cid,
          rootConv.diskMtimeMs || rootConv.lastModifiedMs || 0
        );
      }
      if (recoveredTitle) {
        rootConv.title = recoveredTitle;
        const curRootCached = getEntry(rootConv.cascadeId) || rootCached;
        if (curRootCached && curRootCached.title !== recoveredTitle) {
          setEntry(rootConv.cascadeId, { ...curRootCached, title: recoveredTitle });
          titleBackfillDirty = true;
        }
      }
    }
    const latestRootCached = getEntry(rootConv.cascadeId);
    if (rootConv.workspaceUri && latestRootCached && latestRootCached.workspaceUri !== rootConv.workspaceUri) {
      setEntry(rootConv.cascadeId, { ...latestRootCached, workspaceUri: rootConv.workspaceUri });
      titleBackfillDirty = true;
    }
    if (swarmManifest?.coordinator?.killed || rootConv.killed) {
      rootConv.status = 'IDLE';
      rootConv.liveActivity = null;
    }

    const subs = subagentsByRoot.get(cid) || [];
    const rpcKilledByMember = new Map();
    const mergeRpcKilled = (killedMap) => {
      if (!killedMap || typeof killedMap !== 'object') return;
      for (const [memberKey, killMs] of Object.entries(killedMap)) {
        const normMember = String(memberKey || '').trim().toLowerCase();
        if (!normMember) continue;
        const numMs = Number(killMs || 0);
        const prevMs = rpcKilledByMember.get(normMember);
        if (prevMs === undefined || numMs > prevMs) {
          rpcKilledByMember.set(normMember, numMs);
        }
      }
    };
    mergeRpcKilled(rootCached?.swarmMeta?.killedMembers);
    for (const s of subs) {
      mergeRpcKilled(getEntry(s.cascadeId)?.swarmMeta?.killedMembers);
    }

    let swarmCount = 0;
    for (const s of subs) {
      const subLower = s.cascadeId.toLowerCase();
      const mEntry = swarmManifest?.membersByCid.get(subLower) || null;
      const subCached = getEntry(s.cascadeId);
      const parsedSwarm = !s.isSideQuestion
        ? parseSwarmWorkerRole({
            role: s.subagentSpec?.role || subCached?.subagentSpec?.role || '',
            typeName: s.subagentSpec?.typeName || subCached?.subagentSpec?.typeName || '',
            agentScriptName: s.agentScriptName || subCached?.agentScriptName || '',
            memberName: mEntry?.memberName || '',
          })
        : { isSwarmWorker: false };
      if (parsedSwarm.isSwarmWorker) {
        swarmCount += 1;
        s.isSwarmWorker = true;
        s.swarmMemberName = parsedSwarm.memberName;
        s.isSwarmAuxiliary = Boolean(parsedSwarm.isAuxiliary);
        const memberKey = String(parsedSwarm.memberName || '').trim().toLowerCase();
        const rpcKilledAtMs =
          memberKey && rpcKilledByMember.has(memberKey)
            ? rpcKilledByMember.get(memberKey)
            : undefined;
        const subCreatedMs =
          s.createdTimeMs || subCached?.createdTimeMs || subCached?.steps?.[0]?.createdAtMs || 0;
        const subLastStepMs =
          subCached?.steps?.[subCached.steps.length - 1]?.createdAtMs || 0;
        const killedByRpc =
          rpcKilledAtMs !== undefined &&
          !(
            rpcKilledAtMs > 0 &&
            ((subCreatedMs > 0 && subCreatedMs > rpcKilledAtMs) ||
              subLastStepMs > rpcKilledAtMs)
          );
        s.killed = Boolean(s.killed || (mEntry ? mEntry.killed : killedByRpc));
        if (s.killed) {
          s.status = 'IDLE';
          s.liveActivity = null;
          activeLiveActivityMemo.delete(subLower);
          s.swarmState = 'killed';
        } else if (s.status === 'CASCADE_RUN_STATUS_RUNNING') {
          const parkedInManifest =
            Boolean(mEntry) &&
            (mEntry.wakeMode === 'mentions' || mEntry.wakeMode === 'anything') &&
            (!s.liveActivity || s.liveActivity.signature === 'init:0');
          if (s.liveActivity?.actionKey === 'swarm_wait' || parkedInManifest) {
            s.status = 'IDLE';
            s.liveActivity = null;
            activeLiveActivityMemo.delete(subLower);
            s.swarmState = 'waiting';
          } else {
            s.swarmState = 'working';
          }
        } else {
          s.swarmState = 'waiting';
        }
      }
    }

    subs.sort((a, b) => {
      const aSide = Boolean(a.isSideQuestion);
      const bSide = Boolean(b.isSideQuestion);
      if (aSide !== bSide) {
        return aSide ? 1 : -1;
      }
      if (
        !aSide &&
        a.parentConversationId === b.parentConversationId &&
        Number.isFinite(a.spawnOrder) &&
        Number.isFinite(b.spawnOrder) &&
        a.spawnOrder !== b.spawnOrder
      ) {
        return a.spawnOrder - b.spawnOrder;
      }
      const aStart =
        a.createdTimeMs ||
        getEntry(a.cascadeId)?.steps?.[0]?.createdAtMs ||
        a.lastModifiedMs ||
        0;
      const bStart =
        b.createdTimeMs ||
        getEntry(b.cascadeId)?.steps?.[0]?.createdAtMs ||
        b.lastModifiedMs ||
        0;
      return aStart - bStart || String(a.cascadeId).localeCompare(String(b.cascadeId));
    });
    rootConv.subagents = subs;
    rootConv.subagentCount = subs.length;
    rootConv.swarmCount = swarmCount;
    rootConv.totalStepCount =
      Number(rootConv.stepCount || 0) +
      subs.reduce((sum, s) => sum + Number(s.stepCount || 0), 0);
    const maxSubModMs = subs.reduce((m, s) => Math.max(m, s.lastModifiedMs || 0), 0);
    rootConv.groupLastModifiedMs = Math.max(rootConv.lastModifiedMs || 0, maxSubModMs);
  }

  if (titleBackfillDirty) {
    const hasRunningSessions = rawConversations.some(
      (c) => c.status === 'CASCADE_RUN_STATUS_RUNNING'
    );
    persistCacheIfNeeded({ hasRunningSessions });
  }

  const visibleConversations = conversations.filter((conv) => {
    if (
      conv.totalStepCount > 0 ||
      conv.status === 'CASCADE_RUN_STATUS_RUNNING' ||
      conv.subagents.some((sub) => sub.status === 'CASCADE_RUN_STATUS_RUNNING')
    ) {
      return true;
    }
    const matchesRequest = reqLower && (
      conv.cascadeId.toLowerCase() === reqLower ||
      conv.subagents.some((sub) => sub.cascadeId.toLowerCase() === reqLower)
    );
    if (matchesRequest) requestOnlyConversationId = reqLower;
    return matchesRequest;
  });

  visibleConversations.sort(
    (a, b) =>
      (b.groupLastModifiedMs || b.lastModifiedMs || 0) -
      (a.groupLastModifiedMs || a.lastModifiedMs || 0)
  );

  // 选定当前活跃根会话：若指定了有效 requestedConvId（支持根会话 ID 或子代理 ID）则优先使用，否则取最近修改的根会话
  const activeConvSummary =
    (reqLower &&
      (visibleConversations.find((c) => c.cascadeId.toLowerCase() === reqLower) ||
        visibleConversations.find((c) =>
          c.subagents.some((s) => s.cascadeId.toLowerCase() === reqLower)
        ))) ||
    visibleConversations[0] ||
    null;
  const safeReqId =
    requestedConvId && !/[\\/]|\.\./.test(String(requestedConvId)) ? requestedConvId : null;
  const activeCascadeId = activeConvSummary?.cascadeId || safeReqId || null;

  return {
    conversations: visibleConversations,
    activeConvSummary,
    activeCascadeId,
    requestOnlyConversationId,
  };
}
