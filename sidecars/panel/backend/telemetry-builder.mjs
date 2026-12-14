/**
 * @fileoverview 遥测载荷组装器与并发请求合并入口。
 *
 * 将遥测构建拆解为清晰的子阶段：
 * 1. 拉取模型配置与轨迹摘要（零账号身份、零订阅配额 RPC）；
 * 2. 调用 `buildDynamicModelMap` 构建动态模型映射表；
 * 3. 调用 `enumerateAndSyncConversations` 枚举会话并增量更新轨迹缓存；
 * 4. 调用 `enrichActiveConversationSteps` 与 `extractActiveContextTelemetry` 计算当前活跃会话指标与 10 通道上下文拆解；
 * 5. 调用 `aggregateMultiWindowUsage` 完成全量多窗口聚合，并组装精简的前端遥测 JSON。
 */

import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { LOCAL_ENDPOINT_ID } from '../shared/window-bridge-protocol.mjs';
import {
  findRecentStepTokPerSec,
  scaleBucketsExact,
} from '../shared/telemetry-display-rules.mjs';
import {
  extractLiveActivity,
  parseSwarmWorkerRole,
  speedMetric,
  summarizeSpeed,
  summarizeTtft,
} from '../trajectory-metrics.mjs';
import {
  CLI_STATUS_SNAPSHOT_FILE,
  computeRuntimeCodeVersion,
  inFlightRequests,
  loadSettings,
  lsRuntimeEndpoint,
  roundMetric,
  saveJson,
} from './config.mjs';
import { getEndpointCacheStore } from './endpoint-registry.mjs';
import { getCliStatusLineRuntimeStatus } from './cli-statusline-config.mjs';
import { readLocalSummarySnapshot } from './cli-sqlite-reader.mjs';
import { enumerateAndSyncConversations } from './local-scanner.mjs';
import { ensureLsEndpointDiscovered } from './ls-discovery.mjs';
import { callLsRpc } from './ls-rpc.mjs';
import {
  buildDynamicModelMap,
  computeStepCost,
  createStepModelResolver,
  formatUpstreamModelId,
} from './model-pricing.mjs';
import { getCloudStatus, getPricingPhaseEpoch, pricingCatalogRevision } from './pricing-catalog.mjs';
import { getDefaultWindowBridgeStatus } from './window-bridge.mjs';
import {
  aggregateConsumptionPresetBundle,
  aggregateMultiWindowUsage,
  aggregateSelectedWindowUsage,
  aggregateSessionUsageForFamily,
  buildScopedModelBreakdown,
  clearUsageAggregatorMemo,
  normalizeWorkspaceBucket,
} from './usage-aggregator.mjs';

const MAX_RECENT_QUICK_STATS = 30;
const MAX_CONVERSATION_ASSEMBLY_CACHE = 8;
const MAX_TELEMETRY_SNAPSHOT_ENDPOINTS = 8;
const MAX_QUICK_STATS_CACHE = 128;
const MAX_DYNAMIC_MODEL_MAP_CACHE = 4;
const CLI_STATUS_SNAPSHOT_RUNNING_HEARTBEAT_MS = 12_000;
const CLI_STATUS_SNAPSHOT_IDLE_HEARTBEAT_MS = 60_000;
const inFlightTelemetrySources = new Map();
const trajectoryModelFacts = new WeakMap();
let agentStepPrepCache = new WeakMap();
const conversationAssemblyCache = new Map();
const lastCompletedTelemetrySnapshotsByEndpoint = new Map();
let tbFormattedUpstreamMemo = new WeakMap();
const tbQuickStatsCache = new Map();
const tbDynamicModelMapCache = [];
let lastCliStatusSnapshotSig = '';
let lastCliStatusSnapshotWrittenAtMs = 0;

function tbSafeTokenCount(val) {
  if (typeof val === 'number') {
    return val > 0 && Number.isFinite(val) ? val : 0;
  }
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function tbComputeStepCostFast(step, pricing) {
  if (!pricing) return null;
  if (Array.isArray(pricing.phases) && pricing.phases.length > 0) {
    return computeStepCost(step, pricing);
  }
  const outRate =
    step?.isImageGenStep &&
    typeof pricing.imageOutput === 'number' &&
    Number.isFinite(pricing.imageOutput) &&
    pricing.imageOutput > 0
      ? pricing.imageOutput
      : pricing.output;
  const inCost = (tbSafeTokenCount(step?.inputTokens) / 1_000_000) * pricing.input;
  const cacheCost = (tbSafeTokenCount(step?.cacheReadTokens) / 1_000_000) * pricing.cache;
  const outCost = (tbSafeTokenCount(step?.outputTokens) / 1_000_000) * outRate;
  return inCost + cacheCost + outCost;
}

function tbFormatUpstreamCached(rawUpstream, mInfo) {
  const key = rawUpstream ? String(rawUpstream) : '';
  if (!mInfo || typeof mInfo !== 'object') {
    return formatUpstreamModelId(key, mInfo);
  }
  let byUpstream = tbFormattedUpstreamMemo.get(mInfo);
  if (byUpstream) {
    const hit = byUpstream.get(key);
    if (hit !== undefined) return hit;
  } else {
    byUpstream = new Map();
    tbFormattedUpstreamMemo.set(mInfo, byUpstream);
  }
  const formatted = formatUpstreamModelId(key, mInfo);
  if (byUpstream.size < 64) {
    byUpstream.set(key, formatted);
  }
  return formatted;
}

function tbCanonicalizeDynamicModelMap(clientConfigs) {
  const nextMap = buildDynamicModelMap(clientConfigs);
  for (let i = 0; i < tbDynamicModelMapCache.length; i++) {
    const candidate = tbDynamicModelMapCache[i];
    if (candidate === nextMap || isDeepStrictEqual(candidate, nextMap)) {
      return candidate;
    }
  }
  if (tbDynamicModelMapCache.length >= MAX_DYNAMIC_MODEL_MAP_CACHE) {
    tbDynamicModelMapCache.shift();
  }
  tbDynamicModelMapCache.push(nextMap);
  return nextMap;
}

export function clearTelemetryBuilderMemo(endpointId = null) {
  if (endpointId) {
    const epKey = String(endpointId);
    lastCompletedTelemetrySnapshotsByEndpoint.delete(epKey);
    const prefix = `${epKey}::`;
    for (const key of Array.from(conversationAssemblyCache.keys())) {
      if (key.startsWith(prefix)) {
        conversationAssemblyCache.delete(key);
      }
    }
    for (const key of Array.from(tbQuickStatsCache.keys())) {
      if (key.startsWith(prefix)) {
        tbQuickStatsCache.delete(key);
      }
    }
    clearUsageAggregatorMemo(epKey);
    return;
  }
  agentStepPrepCache = new WeakMap();
  tbFormattedUpstreamMemo = new WeakMap();
  conversationAssemblyCache.clear();
  lastCompletedTelemetrySnapshotsByEndpoint.clear();
  tbQuickStatsCache.clear();
  tbDynamicModelMapCache.length = 0;
  clearUsageAggregatorMemo();
}

function roundSessionCost(val) {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return val < 0.01 ? +val.toFixed(4) : +val.toFixed(2);
}

function findTrajectoryCacheEntry(cascadeId, cacheStore = null, { hydrate = false } = {}) {
  if (!cascadeId) return null;
  const store = cacheStore || getEndpointCacheStore(null);
  if (hydrate && typeof store.getHydratedTrajectoryEntryByLower === 'function') {
    return store.getHydratedTrajectoryEntryByLower(cascadeId)?.entry || null;
  }
  if (hydrate && typeof store.getHydratedTrajectory === 'function') {
    const hit = store.getHydratedTrajectory(cascadeId);
    if (hit) return hit;
  }
  if (typeof store.getCachedTrajectoryEntryByLower === 'function') {
    return store.getCachedTrajectoryEntryByLower(cascadeId)?.entry || null;
  }
  const entry = store.getCachedTrajectory(cascadeId);
  if (entry) return entry;
  const targetLower = String(cascadeId).toLowerCase();
  for (const [k, v] of store.listCachedTrajectoryEntries()) {
    if (k.toLowerCase() === targetLower) return v;
  }
  return null;
}

function readTrajectoryModelFacts(steps) {
  const cached = trajectoryModelFacts.get(steps);
  if (cached) return cached;
  const upstream = new Map();
  const fallbackModelKeys = new Set();
  for (const step of steps) {
    if (step?.modelKey && step.modelKey !== 'unknown') {
      if (step.responseModel) {
        upstream.set(step.modelKey, step.responseModel);
      } else {
        fallbackModelKeys.add(step.modelKey);
      }
    }
  }
  const result = { upstream, fallbackModelKeys };
  trajectoryModelFacts.set(steps, result);
  return result;
}

/** 合并各会话的上游模型，步骤数组更新后重新提取对应会话的数据。 */
function buildKnownUpstreamModelMap(cacheStore) {
  const knownUpstreamByModelKey = new Map();
  for (const [, entry] of cacheStore.listCachedTrajectoryEntries()) {
    if (!entry?.steps?.length) continue;
    const facts = readTrajectoryModelFacts(entry.steps);
    for (const [key, model] of facts.upstream) knownUpstreamByModelKey.set(key, model);
  }
  return knownUpstreamByModelKey;
}

/**
 * 为当前活跃会话的步骤补充模型标签、上游响应模型、单步费用、缓存命中率与生成速率指标，
 * 并剔除前端未使用的冗余诊断字段以减小 JSON 体积。
 *
 * @param {object[]} activeSteps 当前会话的原始缓存步骤
 * @param {ReturnType<typeof createStepModelResolver>} resolveStepModel 模型身份与价格解析器
 * @param {Map<string, string>} sharedUpstreamMap 预先构建的已知上游模型映射表
 * @param {object} agentFields 步骤所属代理的标签和标识
 */
function enrichActiveConversationSteps(
  activeSteps,
  resolveStepModel,
  sharedUpstreamMap,
  agentFields
) {
  const sessionSpeed = summarizeSpeed(activeSteps);
  const sessionTtft = summarizeTtft(activeSteps);
  let sessionCostUsd = 0;
  let sessionUnpricedCalls = 0;
  let sessionInputTokens = 0;
  let sessionCacheReadTokens = 0;
  let sessionOutputTokens = 0;

  const knownUpstreamByModelKey = sharedUpstreamMap;
  const enrichedActiveSteps = activeSteps.map((st) => {
    const mInfo = resolveStepModel(st);
    const costUsd = tbComputeStepCostFast(st, mInfo.pricing);
    const metric = speedMetric(st);

    sessionCostUsd += costUsd ?? 0;
    if (costUsd === null) sessionUnpricedCalls++;
    sessionInputTokens += st.inputTokens;
    sessionCacheReadTokens += st.cacheReadTokens;
    const outputTokens = resolveStepOutputTokens(st);
    sessionOutputTokens += outputTokens;

    const tokPerSec = metric.value;
    const totalPrompt = st.inputTokens + st.cacheReadTokens;
    const cacheHitPct = totalPrompt > 0 ? (st.cacheReadTokens / totalPrompt) * 100 : 0;

    const inCostUsd = mInfo.pricing ? (st.inputTokens / 1_000_000) * mInfo.pricing.input : null;
    const cacheCostUsd = mInfo.pricing
      ? (st.cacheReadTokens / 1_000_000) * mInfo.pricing.cache
      : null;
    const effectiveOutRate = mInfo.pricing
      ? st.isImageGenStep &&
        typeof mInfo.pricing.imageOutput === 'number' &&
        mInfo.pricing.imageOutput > 0
        ? mInfo.pricing.imageOutput
        : mInfo.pricing.output
      : null;
    const outCostUsd =
      effectiveOutRate !== null ? (st.outputTokens / 1_000_000) * effectiveOutRate : null;
    const resolvedResponseModel =
      st.responseModel ||
      (st.modelKey && st.modelKey !== 'unknown'
        ? knownUpstreamByModelKey.get(st.modelKey) || ''
        : '');
    const rawUpstreamModel =
      resolvedResponseModel ||
      (mInfo.modelId && mInfo.modelId !== 'unknown' ? mInfo.modelId : mInfo.shortName);
    const annotatedUpstreamModel = tbFormatUpstreamCached(rawUpstreamModel, mInfo);
    const modelUpstream = st.isCompactionStep
      ? `${annotatedUpstreamModel}·压缩`
      : annotatedUpstreamModel;

    const {
      accountName: _accountName,
      viewableDelaySec: _viewableDelaySec,
      ttftSource: _ttftSource,
      speedBasis: _speedBasis,
      ...serializedStep
    } = st;

    return {
      ...serializedStep,
      responseModel: st.responseModel || '',
      hasKnownModel: Boolean(mInfo.modelId && mInfo.modelId !== 'unknown'),
      baseModelUpstream: annotatedUpstreamModel,
      baseModelLabel: mInfo.label,
      baseModelShort: mInfo.shortName,
      modelUpstream,
      modelLabel: st.isCompactionStep ? `${mInfo.label} [自动压缩]` : mInfo.label,
      modelShort: st.isCompactionStep ? `${mInfo.shortName}·压缩` : mInfo.shortName,
      family: mInfo.family,
      tokPerSec: roundMetric(tokPerSec),
      selectedSpeedReason: metric.reason,
      ttftSec: st.nativeTtftSec,
      cacheHitPct: +cacheHitPct.toFixed(1),
      costUsd: costUsd === null ? null : +costUsd.toFixed(4),
      inCostUsd: inCostUsd === null ? null : +inCostUsd.toFixed(4),
      cacheCostUsd: cacheCostUsd === null ? null : +cacheCostUsd.toFixed(4),
      outCostUsd: outCostUsd === null ? null : +outCostUsd.toFixed(4),
      contextTokens: totalPrompt + outputTokens,
      ...agentFields,
    };
  });

  // 关联每轮用户提问摘要与最新轮次标识，供步骤表极简导轨与气泡展示
  let maxTurnIndex = 0;
  const promptByTurn = new Map();
  const mediaByTurn = new Map();
  for (const st of enrichedActiveSteps) {
    const tIdx = st.turnIndex;
    if (!Number.isInteger(tIdx) || tIdx <= 0) continue;
    if (tIdx > maxTurnIndex) maxTurnIndex = tIdx;
    if (st.turnPrompt && (st.isTurnStart || !promptByTurn.has(tIdx))) {
      promptByTurn.set(tIdx, st.turnPrompt);
    }
    if (st.isTurnStart || !mediaByTurn.has(tIdx)) {
      mediaByTurn.set(tIdx, {
        cleanPrompt: st.turnPromptClean ?? '',
        hasMedia: Boolean(st.turnHasMedia),
        mediaOnly: Boolean(st.turnMediaOnly),
      });
    }
  }
  for (const st of enrichedActiveSteps) {
    const tIdx = st.turnIndex;
    if (!Number.isInteger(tIdx) || tIdx <= 0) {
      st.turnIndex = null;
      st.isTurnStart = false;
      st.isLatestTurn = false;
      st.turnPrompt = '';
      st.turnPromptClean = '';
      st.turnHasMedia = false;
      st.turnMediaOnly = false;
      continue;
    }
    const turnMedia = mediaByTurn.get(tIdx);
    st.isTurnStart = Boolean(st.isTurnStart);
    st.isLatestTurn = tIdx === maxTurnIndex;
    st.turnPrompt = promptByTurn.get(tIdx) || '';
    st.turnPromptClean = turnMedia?.cleanPrompt || '';
    st.turnHasMedia = Boolean(turnMedia?.hasMedia);
    st.turnMediaOnly = Boolean(turnMedia?.mediaOnly);
  }

  const latestEnriched =
    enrichedActiveSteps.length > 0 ? enrichedActiveSteps[enrichedActiveSteps.length - 1] : null;
  const lastKnownTokPerSec = findRecentValidStepTokPerSec(enrichedActiveSteps);
  const lastKnownTtftSec = findLastValidStepTtft(enrichedActiveSteps);
  const sessionAvgTokPerSec = roundMetric(sessionSpeed.avgTokPerSec);

  return {
    enrichedActiveSteps,
    latestEnriched,
    lastKnownTokPerSec,
    lastKnownTtftSec,
    sessionSpeed,
    sessionTtft,
    sessionAvgTokPerSec,
    sessionCostUsd,
    sessionUnpricedCalls,
    sessionInputTokens,
    sessionCacheReadTokens,
    sessionOutputTokens,
  };
}

function findRecentValidStepTokPerSec(steps) {
  return roundMetric(findRecentStepTokPerSec(steps, (step) => step.tokPerSec));
}

function findLastValidStepTtft(steps) {
  if (!Array.isArray(steps)) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const candidateTtft = steps[i]?.ttftSec;
    if (
      candidateTtft != null &&
      Number.isFinite(Number(candidateTtft)) &&
      Number(candidateTtft) >= 0
    ) {
      return Number(candidateTtft);
    }
  }
  return null;
}

const CONTEXT_CHANNEL_KEYS = [
  'userInput',
  'assistant',
  'toolResults',
  'subagent',
  'checkpoint',
  'systemTools',
  'mcpTools',
  'skills',
  'systemPrompt',
  'userRules',
];

const STATIC_CONTEXT_CHANNEL_KEYS = [
  'systemTools',
  'mcpTools',
  'skills',
  'systemPrompt',
  'userRules',
];

function applyFallbackStaticChannels(channels, fallbackStaticContext, capTotal = 0) {
  if (!fallbackStaticContext || typeof fallbackStaticContext !== 'object') return 0;
  let staticMap = {
    systemTools: Math.max(0, Math.round(Number(fallbackStaticContext.systemToolsTokens || 0))),
    mcpTools: Math.max(0, Math.round(Number(fallbackStaticContext.mcpToolsTokens || 0))),
    skills: Math.max(0, Math.round(Number(fallbackStaticContext.skillsTokens || 0))),
    systemPrompt: Math.max(0, Math.round(Number(fallbackStaticContext.systemPromptTokens || 0))),
    userRules: Math.max(0, Math.round(Number(fallbackStaticContext.userRulesTokens || 0))),
  };
  let staticSum = STATIC_CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + staticMap[k], 0);
  if (staticSum <= 0) return 0;
  if (capTotal > 0 && staticSum > capTotal) {
    staticMap = scaleBucketsExact(staticMap, STATIC_CONTEXT_CHANNEL_KEYS, Math.round(capTotal));
    staticSum = STATIC_CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + staticMap[k], 0);
  }
  for (const k of STATIC_CONTEXT_CHANNEL_KEYS) {
    channels[k] = staticMap[k];
  }
  return staticSum;
}

function resolveStepOutputTokens(st) {
  const explicitOut = Number(st?.outputTokens || 0);
  if (explicitOut > 0) return explicitOut;
  return Number(st?.thinkingTokens || 0) + Number(st?.responseTokens || 0);
}

function extractRawBreakdownChannels(breakdown) {
  const rawMessages = Number(breakdown?.messagesTokens || 0);
  const hasGranularMsgBreakdown =
    Boolean(breakdown) &&
    Object.prototype.hasOwnProperty.call(breakdown, 'toolResultsTokens');
  const channels = {
    userInput: hasGranularMsgBreakdown
      ? Number(breakdown?.userInputTokens || 0)
      : rawMessages,
    assistant: Number(breakdown?.assistantTokens || 0),
    toolResults: Number(breakdown?.toolResultsTokens || 0),
    subagent: Number(breakdown?.subagentTokens || 0),
    checkpoint: Number(breakdown?.checkpointTokens || 0),
    systemTools: Number(breakdown?.systemToolsTokens || 0),
    mcpTools: Number(breakdown?.mcpToolsTokens || 0),
    skills: Number(breakdown?.skillsTokens || 0),
    systemPrompt: Number(breakdown?.systemPromptTokens || 0),
    userRules: Number(breakdown?.userRulesTokens || 0),
  };
  const msgSubtotal =
    channels.userInput +
    channels.assistant +
    channels.toolResults +
    channels.subagent +
    channels.checkpoint;
  if (rawMessages > msgSubtotal) {
    channels.userInput += rawMessages - msgSubtotal;
  }
  return channels;
}

function resolveCompactionSummaryTokens(compactionStep) {
  const respTok = Number(compactionStep?.responseTokens || 0);
  if (respTok > 0) return respTok;
  return resolveStepOutputTokens(compactionStep);
}

/**
 * 从当前活跃会话的最新步骤提取上下文 10 通道拆解、自动压缩水位与缓存命中率。
 *
 * `chatStartMetadata.contextWindowMetadata` 记录在步骤请求发送前且基于宿主离线估算器：
 * 1. 先按该步模型 API 真实计费输入（`inputTokens + cacheReadTokens`）对请求前 10 通道做等比整数对齐，消除离线估算偏差；
 * 2. 再将该步自身新生成的输出（`outputTokens`）补入 `assistantTokens`，并滚动推进后续无独立拆解的步骤，
 *    使上下文窗口总占用与调用明细表的单步 `contextTokens` 严格一致；
 * 3. 当末尾或最近边界为上下文压缩步骤（`isCompactionStep`）且压缩后尚未产生新的 `contextBreakdown` 时，
 *    继承压缩前最近一次拆解中的 5 个会话静态通道（`systemPrompt` / `systemTools` / `mcpTools` / `skills` / `userRules`），
 *    清空已被折叠的历史对话通道，并将压缩步生成的摘要正文计入 `checkpointTokens`，避免误把压缩前全量输入当作压缩后水位。
 *
 * @param {object[]} enrichedActiveSteps
 * @param {object|null} latestEnriched
 * @param {number} sessionInputTokens
 * @param {number} sessionCacheReadTokens
 */
function extractActiveContextTelemetry(
  enrichedActiveSteps,
  latestEnriched,
  sessionInputTokens,
  sessionCacheReadTokens,
  fallbackStaticContext = null
) {
  let lastCompactionIdx = -1;
  for (let i = enrichedActiveSteps.length - 1; i >= 0; i--) {
    if (enrichedActiveSteps[i]?.isCompactionStep) {
      lastCompactionIdx = i;
      break;
    }
  }

  let latestBreakdown = null;
  let breakdownIdx = -1;
  for (let i = enrichedActiveSteps.length - 1; i > lastCompactionIdx; i--) {
    if (enrichedActiveSteps[i]?.contextBreakdown) {
      latestBreakdown = enrichedActiveSteps[i].contextBreakdown;
      breakdownIdx = i;
      break;
    }
  }

  let channels = extractRawBreakdownChannels(latestBreakdown);
  let fallbackPreCompactionLimit = 0;

  if (latestBreakdown && breakdownIdx > lastCompactionIdx) {
    const rawBreakdownTotal = CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + channels[k], 0);
    if (rawBreakdownTotal > 0) {
      const bdStep = enrichedActiveSteps[breakdownIdx];
      const bdPromptTokens =
        Number(bdStep?.inputTokens || 0) + Number(bdStep?.cacheReadTokens || 0);
      const bdOutTokens = resolveStepOutputTokens(bdStep);
      // 仅当模型 API 返回了完整的请求级输入（排除省略 cacheReadTokens 的残缺网关或极小合成桩数据）时对齐至真实分词口径
      if (bdPromptTokens >= rawBreakdownTotal * 0.5) {
        channels = scaleBucketsExact(channels, CONTEXT_CHANNEL_KEYS, bdPromptTokens);
        channels.assistant += bdOutTokens;
        let runningTotal = bdPromptTokens + bdOutTokens;

        for (let m = breakdownIdx + 1; m < enrichedActiveSteps.length; m++) {
          const stepM = enrichedActiveSteps[m];
          if (!stepM || stepM.isCompactionStep) break;
          if (stepM.isImageGenStep) continue;
          const mPrompt =
            Number(stepM.inputTokens || 0) + Number(stepM.cacheReadTokens || 0);
          const mOut = resolveStepOutputTokens(stepM);
          if (mPrompt >= runningTotal * 0.5) {
            if (mPrompt > runningTotal) {
              const delta = mPrompt - runningTotal;
              if (enrichedActiveSteps[m - 1]?.hasToolCalls) {
                channels.toolResults += delta;
              } else {
                channels.userInput += delta;
              }
            } else if (mPrompt < runningTotal) {
              channels = scaleBucketsExact(channels, CONTEXT_CHANNEL_KEYS, mPrompt);
            }
            channels.assistant += mOut;
            runningTotal = mPrompt + mOut;
          }
        }
      }
    }
  } else if (lastCompactionIdx >= 0) {
    const compactionStep = enrichedActiveSteps[lastCompactionIdx];
    let preStep = null;
    for (let i = lastCompactionIdx - 1; i >= 0; i--) {
      if (enrichedActiveSteps[i]?.contextBreakdown) {
        preStep = enrichedActiveSteps[i];
        break;
      }
    }
    if (preStep) {
      fallbackPreCompactionLimit = Number(preStep.maxContextBudgetTokens || 0);
      let preChannels = extractRawBreakdownChannels(preStep.contextBreakdown);
      const preRawTotal = CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + preChannels[k], 0);
      const prePromptTokens =
        Number(preStep.inputTokens || 0) + Number(preStep.cacheReadTokens || 0);
      if (preRawTotal > 0 && prePromptTokens >= preRawTotal * 0.5) {
        preChannels = scaleBucketsExact(preChannels, CONTEXT_CHANNEL_KEYS, prePromptTokens);
      }
      channels.systemTools = preChannels.systemTools;
      channels.mcpTools = preChannels.mcpTools;
      channels.skills = preChannels.skills;
      channels.systemPrompt = preChannels.systemPrompt;
      channels.userRules = preChannels.userRules;
    } else if (fallbackStaticContext) {
      applyFallbackStaticChannels(channels, fallbackStaticContext, 0);
    }
    channels.userInput = 0;
    channels.assistant = 0;
    channels.toolResults = 0;
    channels.subagent = 0;
    channels.checkpoint = resolveCompactionSummaryTokens(compactionStep);

    let runningTotal = CONTEXT_CHANNEL_KEYS.reduce((sum, k) => sum + channels[k], 0);
    for (let m = lastCompactionIdx + 1; m < enrichedActiveSteps.length; m++) {
      const stepM = enrichedActiveSteps[m];
      if (!stepM || stepM.isCompactionStep || stepM.isImageGenStep) continue;
      const mPrompt =
        Number(stepM.inputTokens || 0) + Number(stepM.cacheReadTokens || 0);
      const mOut = resolveStepOutputTokens(stepM);
      if (mPrompt > 0 && (runningTotal === 0 || mPrompt >= runningTotal * 0.35)) {
        if (mPrompt > runningTotal) {
          const delta = mPrompt - runningTotal;
          if (m > lastCompactionIdx + 1 && enrichedActiveSteps[m - 1]?.hasToolCalls) {
            channels.toolResults += delta;
          } else {
            channels.userInput += delta;
          }
        } else if (mPrompt < runningTotal) {
          channels = scaleBucketsExact(channels, CONTEXT_CHANNEL_KEYS, mPrompt);
        }
        channels.assistant += mOut;
        runningTotal = mPrompt + mOut;
      }
    }
  } else if (enrichedActiveSteps.length > 0) {
    // 当宿主回退或历史裁剪导致全部步骤均无 `contextBreakdown` 且未发生过压缩时，
    // 基于缓存的 5 通道静态基线（如有）和各步真实计费增量重建上下文通道，避免进度条和 10 项图例全归零。
    let runningTotal = 0;
    let seededInitial = false;
    for (let m = 0; m < enrichedActiveSteps.length; m++) {
      const stepM = enrichedActiveSteps[m];
      if (!stepM || stepM.isCompactionStep || stepM.isImageGenStep) continue;
      const mPrompt =
        Number(stepM.inputTokens || 0) + Number(stepM.cacheReadTokens || 0);
      const mOut = resolveStepOutputTokens(stepM);
      if (!seededInitial) {
        if (mPrompt <= 0 && mOut <= 0) continue;
        seededInitial = true;
        if (mPrompt > 0) {
          const staticUsed = applyFallbackStaticChannels(
            channels,
            fallbackStaticContext,
            mPrompt
          );
          channels.userInput += Math.max(0, mPrompt - staticUsed);
        }
        channels.assistant += mOut;
        runningTotal = mPrompt + mOut;
      } else if (mPrompt > 0) {
        if (mPrompt > runningTotal) {
          const delta = mPrompt - runningTotal;
          if (enrichedActiveSteps[m - 1]?.hasToolCalls) {
            channels.toolResults += delta;
          } else {
            channels.userInput += delta;
          }
        } else if (mPrompt < runningTotal) {
          channels = scaleBucketsExact(channels, CONTEXT_CHANNEL_KEYS, mPrompt);
        }
        channels.assistant += mOut;
        runningTotal = mPrompt + mOut;
      }
    }
    if (runningTotal === 0) {
      const estFallback = Math.max(
        0,
        Math.round(Number(latestEnriched?.estimatedContextTokens || 0))
      );
      if (estFallback > 0) {
        const staticUsed = applyFallbackStaticChannels(
          channels,
          fallbackStaticContext,
          estFallback
        );
        channels.userInput += Math.max(0, estFallback - staticUsed);
      }
    }
  }

  const ctxUserInput = channels.userInput;
  const ctxAssistant = channels.assistant;
  const ctxToolResults = channels.toolResults;
  const ctxSubagent = channels.subagent;
  const ctxCheckpoint = channels.checkpoint;
  const ctxMessages =
    ctxUserInput + ctxAssistant + ctxToolResults + ctxSubagent + ctxCheckpoint;
  const ctxSystemTools = channels.systemTools;
  const ctxMcpTools = channels.mcpTools;
  const ctxSkills = channels.skills;
  const ctxSystemPrompt = channels.systemPrompt;
  const ctxUserRules = channels.userRules;
  const ctxBreakdownTotal =
    ctxMessages + ctxSystemTools + ctxMcpTools + ctxSkills + ctxSystemPrompt + ctxUserRules;

  let ctxRefStep = latestEnriched;
  if (ctxRefStep?.isImageGenStep) {
    for (let i = enrichedActiveSteps.length - 1; i >= 0; i--) {
      if (!enrichedActiveSteps[i]?.isImageGenStep) {
        ctxRefStep = enrichedActiveSteps[i];
        break;
      }
    }
  }
  const isLatestCompaction = Boolean(ctxRefStep?.isCompactionStep);
  const ctxCached = ctxRefStep?.cacheReadTokens || 0;
  const ctxFreshInput = ctxRefStep?.inputTokens || 0;
  const ctxThinking = ctxRefStep?.thinkingTokens || 0;
  const ctxResponse = ctxRefStep?.responseTokens || 0;
  const ctxOut = resolveStepOutputTokens(ctxRefStep);
  const ctxTotal = isLatestCompaction
    ? ctxBreakdownTotal
    : ctxBreakdownTotal > 0
      ? ctxBreakdownTotal
      : (ctxRefStep?.isImageGenStep ? 0 : ctxCached + ctxFreshInput + ctxOut) ||
        Number(ctxRefStep?.estimatedContextTokens || 0);
  const compactionLimitTokens = Number(
    (isLatestCompaction && !ctxRefStep?.reportedContextLimitTokens && fallbackPreCompactionLimit > 0
      ? fallbackPreCompactionLimit
      : ctxRefStep?.maxContextBudgetTokens) || 256000
  );
  const compactionUsedTokens = isLatestCompaction
    ? Number(ctxTotal)
    : Number(
        ctxTotal ||
          ctxRefStep?.estimatedContextTokens ||
          (ctxRefStep?.isImageGenStep ? 0 : ctxCached + ctxFreshInput)
      );
  const compactionUsedPct =
    compactionLimitTokens > 0
      ? Math.min(100, +((compactionUsedTokens / compactionLimitTokens) * 100).toFixed(1))
      : 0;

  const ctxLimit = compactionLimitTokens;
  const ctxPct = ctxLimit > 0 ? Math.min(100, +((ctxTotal / ctxLimit) * 100).toFixed(1)) : 0;

  const latestPromptTokens = ctxCached + ctxFreshInput;
  const latestCacheHitPct =
    latestPromptTokens > 0 ? +((ctxCached / latestPromptTokens) * 100).toFixed(1) : 0;
  const sessionPromptTokens = sessionCacheReadTokens + sessionInputTokens;
  const sessionCacheHitPct =
    sessionPromptTokens > 0 ? +((sessionCacheReadTokens / sessionPromptTokens) * 100).toFixed(1) : 0;

  return {
    latestCacheHitPct,
    sessionCacheHitPct,
    context: {
      totalTokens: ctxTotal,
      limitTokens: ctxLimit,
      usedPct: ctxPct,
      compactionUsedTokens,
      compactionLimitTokens,
      compactionUsedPct,
      messagesTokens: ctxMessages,
      userInputTokens: ctxUserInput,
      assistantTokens: ctxAssistant,
      toolResultsTokens: ctxToolResults,
      subagentTokens: ctxSubagent,
      checkpointTokens: ctxCheckpoint,
      systemToolsTokens: ctxSystemTools,
      mcpToolsTokens: ctxMcpTools,
      skillsTokens: ctxSkills,
      systemPromptTokens: ctxSystemPrompt,
      userRulesTokens: ctxUserRules,
      cachedTokens: ctxCached,
      freshInputTokens: ctxFreshInput,
      thinkingTokens: ctxThinking,
      responseTokens: ctxResponse,
    },
  };
}

function snapshotFallbackUpstreams(fallbackModelKeys, upstream) {
  const map = new Map();
  if (fallbackModelKeys && upstream) {
    for (const key of fallbackModelKeys) {
      map.set(key, upstream.get(key) || '');
    }
  }
  return map;
}

function sameFallbackUpstreams(prevMap, fallbackModelKeys, upstream) {
  if (!prevMap) return !fallbackModelKeys || fallbackModelKeys.size === 0;
  if ((fallbackModelKeys?.size || 0) !== prevMap.size) return false;
  for (const [key, val] of prevMap.entries()) {
    if ((upstream?.get(key) || '') !== val) return false;
  }
  return true;
}

function prepareAgentSteps(
  rawSteps,
  resolveStepModel,
  upstream,
  agentFields,
  reuseInputs,
  fallbackStaticContext = null
) {
  const facts = readTrajectoryModelFacts(rawSteps);
  for (const [key, model] of facts.upstream) upstream.set(key, model);
  const canCache = Boolean(reuseInputs && Array.isArray(rawSteps));
  if (canCache) {
    const previous = agentStepPrepCache.get(rawSteps);
    if (
      previous &&
      isDeepStrictEqual(previous.agentFields, agentFields) &&
      previous.catalogRevision === reuseInputs.catalogRevision &&
      previous.phaseEpoch === reuseInputs.phaseEpoch &&
      (previous.dynamicModelMap === reuseInputs.dynamicModelMap ||
        isDeepStrictEqual(previous.dynamicModelMap, reuseInputs.dynamicModelMap)) &&
      ((previous.fallbackStaticContext || null) === (fallbackStaticContext || null) ||
        isDeepStrictEqual(previous.fallbackStaticContext || null, fallbackStaticContext || null)) &&
      sameFallbackUpstreams(previous.fallbackUpstreams, facts.fallbackModelKeys, upstream)
    ) {
      return previous.prepared;
    }
  }
  const enrichedRes = enrichActiveConversationSteps(rawSteps, resolveStepModel, upstream, agentFields);
  const taggedSteps = enrichedRes.enrichedActiveSteps;
  const prepared = {
    enrichedRes,
    recentSteps: taggedSteps.slice().reverse(),
    ctxRes: extractActiveContextTelemetry(
      taggedSteps,
      enrichedRes.latestEnriched,
      enrichedRes.sessionInputTokens,
      enrichedRes.sessionCacheReadTokens,
      fallbackStaticContext
    ),
    modelBreakdown: buildScopedModelBreakdown(taggedSteps, resolveStepModel),
  };
  // 按 rawSteps 数组引用缓存各代理（含多代理子代理）步骤富化结果，步骤变更后由 WeakMap 自动淘汰。
  if (canCache) {
    agentStepPrepCache.set(rawSteps, {
      agentFields,
      catalogRevision: reuseInputs.catalogRevision,
      phaseEpoch: reuseInputs.phaseEpoch,
      dynamicModelMap: reuseInputs.dynamicModelMap,
      fallbackStaticContext: fallbackStaticContext || null,
      fallbackUpstreams: snapshotFallbackUpstreams(facts.fallbackModelKeys, upstream),
      prepared,
    });
  }
  return prepared;
}

/**
 * 构建单个代理（主代理或子代理）的标准遥测单元对象。
 */
export function buildAgentUnitTelemetry({
  agentId,
  cascadeId,
  isMain,
  isSideQuestion = false,
  sideIndex = 0,
  agentKind = isMain ? 'main' : isSideQuestion ? 'side_question' : 'subagent',
  agentOrdinal = isMain ? 0 : isSideQuestion ? sideIndex : 0,
  customRole = '',
  swarmState = '',
  isSwarmAuxiliary = false,
  index,
  shortLabel,
  badgeText,
  role,
  typeName,
  agentLabel,
  status,
  rawSteps,
  fallbackStaticContext = null,
  liveActivity = null,
  fallbackLastModMs,
  resolveStepModel,
  knownUpstreamByModelKey,
  includeRecentSteps = true,
  reuseInputs = null,
}) {
  const { enrichedRes, ctxRes, modelBreakdown, recentSteps } = prepareAgentSteps(
    rawSteps,
    resolveStepModel,
    knownUpstreamByModelKey,
    {
      agentId,
      agentCascadeId: cascadeId,
      agentKind,
      agentOrdinal,
      agentCustomRole: customRole,
      agentLabel,
      agentBadge: badgeText,
      agentRole: role,
      agentIndex: index,
      isSubagent: !isMain,
      ...(isSideQuestion ? { isSideQuestion: true, sideIndex } : {}),
    },
    reuseInputs,
    fallbackStaticContext
  );
  const taggedSteps = enrichedRes.enrichedActiveSteps;
  const lastModifiedMs =
    enrichedRes.latestEnriched?.createdAtMs || fallbackLastModMs || 0;
  const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING';
  const resolvedLiveActivity = isRunning
    ? liveActivity ||
      extractLiveActivity([], true, lastModifiedMs || fallbackLastModMs || 0)
    : null;

  return {
    enrichedRes,
    taggedSteps,
    recentSteps,
    ctxRes,
    telemetryUnit: {
      agentId,
      cascadeId,
      isMain,
      agentKind,
      agentOrdinal,
      customRole,
      ...(swarmState ? { swarmState } : {}),
      ...(isSwarmAuxiliary ? { isSwarmAuxiliary: true } : {}),
      ...(isSideQuestion ? { isSideQuestion: true, sideIndex } : {}),
      index,
      shortLabel,
      badgeText,
      role,
      typeName,
      isRunning,
      status: status || 'IDLE',
      liveActivity: resolvedLiveActivity,
      stepCount: taggedSteps.length,
      latestTokPerSec: enrichedRes.latestEnriched?.tokPerSec ?? null,
      lastKnownTokPerSec: enrichedRes.lastKnownTokPerSec ?? null,
      latestTtftSec: enrichedRes.latestEnriched?.ttftSec ?? null,
      lastKnownTtftSec: enrichedRes.lastKnownTtftSec ?? null,
      latestSpeedReason: enrichedRes.latestEnriched?.selectedSpeedReason ?? null,
      avgTokPerSec: enrichedRes.sessionAvgTokPerSec,
      speedSummary: enrichedRes.sessionSpeed,
      ttftSummary: enrichedRes.sessionTtft,
      latestStepCostUsd: enrichedRes.latestEnriched?.costUsd ?? null,
      sessionCostUsd: roundSessionCost(enrichedRes.sessionCostUsd),
      sessionUnpricedCalls: enrichedRes.sessionUnpricedCalls,
      inputTokens: enrichedRes.sessionInputTokens,
      cacheReadTokens: enrichedRes.sessionCacheReadTokens,
      outputTokens: enrichedRes.sessionOutputTokens,
      totalTokens:
        enrichedRes.sessionInputTokens +
        enrichedRes.sessionCacheReadTokens +
        enrichedRes.sessionOutputTokens,
      latestPromptTokens: enrichedRes.latestEnriched
        ? Number(enrichedRes.latestEnriched.inputTokens || 0) +
          Number(enrichedRes.latestEnriched.cacheReadTokens || 0)
        : 0,
      latestCacheHitPct: ctxRes.latestCacheHitPct,
      sessionCacheHitPct: ctxRes.sessionCacheHitPct,
      hasKnownModel: Boolean(enrichedRes.latestEnriched?.hasKnownModel),
      activeBaseModelShort: enrichedRes.latestEnriched?.baseModelShort || '',
      activeBaseModelLabel: enrichedRes.latestEnriched?.baseModelLabel || '',
      activeModelShort: enrichedRes.latestEnriched?.modelShort || '模型未知',
      activeModelLabel: enrichedRes.latestEnriched?.modelLabel || '模型未知',
      activeModelUpstream:
        enrichedRes.latestEnriched?.modelUpstream ||
        enrichedRes.latestEnriched?.modelShort ||
        '模型未知',
      context: ctxRes.context,
      ...(includeRecentSteps ? { recentSteps } : {}),
      modelBreakdown,
      lastModifiedMs,
    },
  };
}

async function readTelemetrySources(
  requestedConvId,
  forceRefresh,
  endpoint = null
) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const localSummaries = isRemote
    ? { available: false, summariesObj: {}, sideQuestionParents: {} }
    : readLocalSummarySnapshot(undefined, { forceRefresh });
  const allTrajRes = localSummaries.available
    ? null
    : await callLsRpc('GetAllCascadeTrajectories', {}, 5000, endpoint).catch(() => ({}));

  return enumerateAndSyncConversations({
    summariesObj: localSummaries.available
      ? localSummaries.summariesObj
      : allTrajRes?.trajectorySummaries || {},
    summariesFromLocalDb: localSummaries.available,
    sideQuestionParents: localSummaries.available ? localSummaries.sideQuestionParents : {},
    requestedConvId,
    forceRefresh,
    endpoint,
  });
}

function getTelemetrySources(
  requestedConvId,
  forceRefresh,
  endpoint = null
) {
  const endpointKey = endpoint?.isRemote ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const read = () => readTelemetrySources(requestedConvId, forceRefresh, endpoint);
  if (forceRefresh) return read();
  const key = JSON.stringify([endpointKey, requestedConvId || '']);
  const existing = inFlightTelemetrySources.get(key);
  if (existing) return existing;
  const pending = read().finally(() => {
    inFlightTelemetrySources.delete(key);
  });
  inFlightTelemetrySources.set(key, pending);
  return pending;
}

function classifySubagentDisplayMeta(subSum, subEntry, idx, counters) {
  const subSpec = subSum.subagentSpec || subEntry?.subagentSpec || null;
  const isSideQ = Boolean(
    subSum.isSideQuestion || subEntry?.isSideQuestion || subSpec?.typeName === 'side_question'
  );
  const rawRole =
    subSpec?.role || subSum.agentScriptName || subEntry?.agentScriptName || subSpec?.typeName || '';
  const parsedSwarm = !isSideQ
    ? parseSwarmWorkerRole({
        role: subSpec?.role || '',
        typeName: subSpec?.typeName || '',
        agentScriptName: subSum.agentScriptName || subEntry?.agentScriptName || '',
        memberName: subSum.swarmMemberName || '',
      })
    : { isSwarmWorker: false };
  const isSwarmW = Boolean(!isSideQ && (subSum.isSwarmWorker || parsedSwarm.isSwarmWorker));
  const isSubRunning = subSum.status === 'CASCADE_RUN_STATUS_RUNNING';
  const isKilled = Boolean(subSum.killed || subSum.swarmState === 'killed');
  const subIndex = idx + 1;
  let sideIndex = 0;
  let agentKind = 'subagent';
  let agentOrdinal = 0;
  let customRole = '';
  let swarmState = '';
  let isSwarmAuxiliary = false;
  let shortLabel = '';
  let badgeText = '';
  let roleLabel = '';
  let runningRole = '';
  let typeName = '';
  let agentLabel = '';

  if (isSideQ) {
    sideIndex = ++counters.side;
    agentKind = 'side_question';
    agentOrdinal = sideIndex;
    shortLabel = `旁路提问 #${sideIndex}`;
    badgeText = `旁${sideIndex}`;
    const cleanSideRole =
      rawRole &&
      rawRole !== '旁路提问' &&
      rawRole !== 'Side Question' &&
      rawRole !== 'side_question'
        ? rawRole
        : '';
    customRole = cleanSideRole;
    roleLabel = cleanSideRole || '旁路提问';
    runningRole = cleanSideRole || shortLabel;
    typeName = 'side_question';
    agentLabel = cleanSideRole ? `${shortLabel} · ${cleanSideRole}` : shortLabel;
  } else if (isSwarmW) {
    const swOrd = ++counters.swarm;
    agentKind = 'swarm_worker';
    agentOrdinal = swOrd;
    const memberTag = parsedSwarm.memberName ? `@${parsedSwarm.memberName}` : '';
    customRole = memberTag;
    shortLabel = `蜂群 #${swOrd}`;
    badgeText = `蜂${swOrd}`;
    roleLabel = memberTag || '蜂群';
    runningRole = memberTag || shortLabel;
    typeName = 'worker';
    agentLabel = memberTag ? `${shortLabel} · ${memberTag}` : shortLabel;
    swarmState = isKilled ? 'killed' : isSubRunning ? 'working' : subSum.swarmState || 'waiting';
    isSwarmAuxiliary = Boolean(subSum.isSwarmAuxiliary || parsedSwarm.isAuxiliary);
  } else {
    const subOrd = ++counters.normal;
    agentKind = 'subagent';
    agentOrdinal = subOrd;
    customRole = rawRole && rawRole !== '子代理' && rawRole !== 'Subagent' ? rawRole : '';
    shortLabel = `子代理 #${subOrd}`;
    badgeText = `子${subOrd}`;
    roleLabel = rawRole || '子代理';
    runningRole = rawRole || shortLabel;
    typeName = subSpec?.typeName || '';
    agentLabel = rawRole ? `${shortLabel} · ${rawRole}` : shortLabel;
  }

  return {
    subSpec,
    isSideQ,
    isSwarmW,
    isSubRunning,
    isKilled,
    subIndex,
    sideIndex,
    agentKind,
    agentOrdinal,
    customRole,
    swarmState,
    isSwarmAuxiliary,
    shortLabel,
    badgeText,
    roleLabel,
    runningRole,
    typeName,
    agentLabel,
  };
}

function buildActiveConversationAssembly({
  activeCascadeId,
  activeConvSummary,
  activeEntry,
  resolveStepModel,
  knownUpstreamByModelKey,
  modelInputs,
  endpointId = LOCAL_ENDPOINT_ID,
  cacheStore = null,
}) {
  const activeSteps = activeEntry?.steps || [];
  const subagentSummaries = activeConvSummary?.subagents || [];
  const epKey = String(endpointId || LOCAL_ENDPOINT_ID);
  const cacheKey = `${epKey}::${String(activeCascadeId || '__empty__').toLowerCase()}`;

  const subEntries = subagentSummaries.map((subSum) =>
    findTrajectoryCacheEntry(subSum.cascadeId, cacheStore, { hydrate: true })
  );
  const subRawStepsList = subEntries.map((entry) => entry?.steps || []);
  const combinedFallbackKeys = new Set();
  for (const k of readTrajectoryModelFacts(activeSteps).fallbackModelKeys) {
    combinedFallbackKeys.add(k);
  }
  for (const steps of subRawStepsList) {
    for (const k of readTrajectoryModelFacts(steps).fallbackModelKeys) {
      combinedFallbackKeys.add(k);
    }
  }

  const assemblyMetaSig = JSON.stringify([
    activeCascadeId || '',
    activeConvSummary?.title || '',
    activeConvSummary?.swarmTitle || '',
    activeConvSummary?.status || 'IDLE',
    activeConvSummary?.lastModifiedMs || activeEntry?.lastModifiedMs || 0,
    activeConvSummary?.liveActivity?.signature || '',
    activeConvSummary?.liveActivity?.startedAtMs || 0,
    activeEntry?.lastKnownStaticContext || null,
    subagentSummaries.map((subSum, idx) => {
      const subEntry = subEntries[idx];
      const subSpec = subSum.subagentSpec || subEntry?.subagentSpec || null;
      return [
        subSum.cascadeId || '',
        subSum.status || 'IDLE',
        Boolean(subSum.killed),
        subSum.swarmState || '',
        Boolean(subSum.isSwarmWorker),
        Boolean(subSum.isSwarmAuxiliary),
        Boolean(subSum.isSideQuestion || subEntry?.isSideQuestion),
        subSum.swarmMemberName || '',
        subSum.agentScriptName || subEntry?.agentScriptName || '',
        subSum.lastModifiedMs || subEntry?.lastModifiedMs || 0,
        subSum.liveActivity?.signature || '',
        subSum.liveActivity?.startedAtMs || 0,
        subEntry?.lastKnownStaticContext || null,
        subSpec?.role || '',
        subSpec?.typeName || '',
      ];
    }),
  ]);

  const cachedAssembly = conversationAssemblyCache.get(cacheKey);
  if (
    cachedAssembly &&
    cachedAssembly.activeSteps === activeSteps &&
    cachedAssembly.assemblyMetaSig === assemblyMetaSig &&
    cachedAssembly.subRawStepsList.length === subRawStepsList.length &&
    cachedAssembly.subRawStepsList.every((s, idx) => s === subRawStepsList[idx]) &&
    cachedAssembly.catalogRevision === modelInputs.catalogRevision &&
    cachedAssembly.phaseEpoch === modelInputs.phaseEpoch &&
    (cachedAssembly.dynamicModelMap === modelInputs.dynamicModelMap ||
      isDeepStrictEqual(cachedAssembly.dynamicModelMap, modelInputs.dynamicModelMap)) &&
    sameFallbackUpstreams(
      cachedAssembly.fallbackUpstreams,
      combinedFallbackKeys,
      knownUpstreamByModelKey
    )
  ) {
    conversationAssemblyCache.delete(cacheKey);
    conversationAssemblyCache.set(cacheKey, cachedAssembly);
    return cachedAssembly.result;
  }

  const mainUnit = buildAgentUnitTelemetry({
    agentId: 'main',
    cascadeId: activeCascadeId,
    isMain: true,
    index: 0,
    shortLabel: '主代理',
    badgeText: '主',
    role: '主代理',
    typeName: 'root',
    agentLabel: '主代理',
    status: activeConvSummary?.status || 'IDLE',
    rawSteps: activeSteps,
    fallbackStaticContext: activeEntry?.lastKnownStaticContext || null,
    liveActivity: activeConvSummary?.liveActivity || null,
    fallbackLastModMs: activeConvSummary?.lastModifiedMs || activeEntry?.lastModifiedMs || 0,
    resolveStepModel,
    knownUpstreamByModelKey,
    includeRecentSteps: false,
    reuseInputs: modelInputs,
  });

  const enrichedActiveSteps = mainUnit.taggedSteps;
  const {
    latestEnriched,
    sessionSpeed,
    sessionTtft,
    sessionAvgTokPerSec,
    sessionCostUsd,
    sessionUnpricedCalls,
    sessionInputTokens,
    sessionCacheReadTokens,
    sessionOutputTokens,
  } = mainUnit.enrichedRes;
  const { latestCacheHitPct, sessionCacheHitPct, context } = mainUnit.ctxRes;
  const mainAgentTelemetry = mainUnit.telemetryUnit;
  const mainModelBreakdown = mainAgentTelemetry.modelBreakdown;

  const activeFamilyCascadeIds = new Set(activeCascadeId ? [activeCascadeId.toLowerCase()] : []);
  const subAgentTelemetries = [];
  const hasSubagentSummaries = subagentSummaries.length > 0;
  const mainStepsForFamily = hasSubagentSummaries
    ? enrichedActiveSteps.map((st) => ({ ...st }))
    : enrichedActiveSteps;
  const allCombinedRawSteps = hasSubagentSummaries ? activeSteps.slice() : [];
  const allCombinedEnrichedSteps = hasSubagentSummaries ? mainStepsForFamily.slice() : [];
  let totalRawSessionCostUsd = sessionCostUsd;
  let totalFamilyInputTokens = sessionInputTokens;
  let totalFamilyCacheReadTokens = sessionCacheReadTokens;
  let totalFamilyOutputTokens = sessionOutputTokens;

  const subCounters = { normal: 0, swarm: 0, side: 0 };
  for (let idx = 0; idx < subagentSummaries.length; idx++) {
    const subSum = subagentSummaries[idx];
    const subCid = subSum.cascadeId;
    activeFamilyCascadeIds.add(String(subCid || '').toLowerCase());
    const subEntry = subEntries[idx];
    const subRawSteps = subRawStepsList[idx];
    for (const step of subRawSteps) allCombinedRawSteps.push(step);

    const {
      isSideQ,
      subIndex,
      sideIndex,
      agentKind,
      agentOrdinal,
      customRole,
      swarmState,
      isSwarmAuxiliary,
      shortLabel,
      badgeText,
      roleLabel,
      typeName,
      agentLabel,
    } = classifySubagentDisplayMeta(subSum, subEntry, idx, subCounters);

    const subUnit = buildAgentUnitTelemetry({
      agentId: subCid,
      cascadeId: subCid,
      isMain: false,
      isSideQuestion: isSideQ,
      sideIndex,
      agentKind,
      agentOrdinal,
      customRole,
      swarmState,
      isSwarmAuxiliary,
      index: subIndex,
      shortLabel,
      badgeText,
      role: roleLabel,
      typeName,
      agentLabel,
      status: subSum.status || 'IDLE',
      rawSteps: subRawSteps,
      fallbackStaticContext: subEntry?.lastKnownStaticContext || null,
      liveActivity: subSum.liveActivity || null,
      fallbackLastModMs: subSum.lastModifiedMs || subEntry?.lastModifiedMs || 0,
      resolveStepModel,
      knownUpstreamByModelKey,
      includeRecentSteps: false,
      reuseInputs: modelInputs,
    });

    const clonedSubSteps = subUnit.taggedSteps.map((st) => ({ ...st }));
    for (const step of clonedSubSteps) allCombinedEnrichedSteps.push(step);
    totalRawSessionCostUsd += subUnit.enrichedRes.sessionCostUsd;
    totalFamilyInputTokens += subUnit.enrichedRes.sessionInputTokens;
    totalFamilyCacheReadTokens += subUnit.enrichedRes.sessionCacheReadTokens;
    totalFamilyOutputTokens += subUnit.enrichedRes.sessionOutputTokens;
    subAgentTelemetries.push({
      ...subUnit.telemetryUnit,
      recentSteps: clonedSubSteps.slice().reverse(),
    });
  }

  const allAgents = [mainAgentTelemetry, ...subAgentTelemetries];
  let aggregatedTelemetry = mainAgentTelemetry;
  let mainRecentSteps = mainUnit.recentSteps;

  if (subAgentTelemetries.length > 0) {
    mainRecentSteps = mainStepsForFamily.slice().reverse();
    allCombinedRawSteps.sort(
      (a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0) || (a.stepIndex || 0) - (b.stepIndex || 0)
    );
    allCombinedEnrichedSteps.sort(
      (a, b) =>
        (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
        (a.agentIndex || 0) - (b.agentIndex || 0) ||
        (a.stepIndex || 0) - (b.stepIndex || 0)
    );

    // 在多代理汇总视图下，将并行交错的子代理步骤按时间归入对应的主会话用户轮次，避免导轨被交错步骤切碎
    const mainTurnByIdx = new Map();
    let maxRootTurn = 0;
    for (const mSt of mainStepsForFamily) {
      const tIdx = mSt.turnIndex;
      if (!Number.isInteger(tIdx) || tIdx <= 0) continue;
      if (tIdx > maxRootTurn) maxRootTurn = tIdx;
      if (!mainTurnByIdx.has(tIdx) || mSt.isTurnStart) {
        mainTurnByIdx.set(tIdx, {
          turnIndex: tIdx,
          startMs: mSt.createdAtMs || 0,
          prompt: mSt.turnPrompt || '',
          cleanPrompt: mSt.turnPromptClean ?? '',
          hasMedia: Boolean(mSt.turnHasMedia),
          mediaOnly: Boolean(mSt.turnMediaOnly),
        });
      }
    }
    const mainTurns = Array.from(mainTurnByIdx.values()).sort(
      (a, b) => a.turnIndex - b.turnIndex
    );
    if (mainTurns.length > 0) {
      const seenRootStarts = new Set();
      for (const st of allCombinedEnrichedSteps) {
        let matched = null;
        if (!st.isSubagent && Number.isInteger(st.turnIndex) && st.turnIndex > 0) {
          matched = mainTurnByIdx.get(st.turnIndex) || null;
        } else {
          const ts = st.createdAtMs || 0;
          for (let k = mainTurns.length - 1; k >= 0; k--) {
            if (ts >= mainTurns[k].startMs) {
              matched = mainTurns[k];
              break;
            }
          }
          if (!matched) matched = mainTurns[0];
        }
        if (matched) {
          st.rootTurnIndex = matched.turnIndex;
          st.isRootLatestTurn = matched.turnIndex === maxRootTurn;
          st.rootTurnPrompt = matched.prompt || '';
          st.rootTurnPromptClean = matched.cleanPrompt ?? '';
          st.rootTurnHasMedia = Boolean(matched.hasMedia);
          st.rootTurnMediaOnly = Boolean(matched.mediaOnly);
          if (!seenRootStarts.has(matched.turnIndex)) {
            seenRootStarts.add(matched.turnIndex);
            st.isRootTurnStart = true;
          } else {
            st.isRootTurnStart = false;
          }
        }
      }
    }
    const combinedSpeed = summarizeSpeed(allCombinedRawSteps);
    const combinedTtft = summarizeTtft(allCombinedRawSteps);
    const combinedAvgTokPerSec = roundMetric(combinedSpeed.avgTokPerSec);
    const combinedModelBreakdown = buildScopedModelBreakdown(
      allCombinedEnrichedSteps,
      resolveStepModel
    );

    const runningAgent = allAgents.find((a) => a.isRunning);
    const latestActiveAgent =
      runningAgent ||
      allAgents
        .slice()
        .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
      mainAgentTelemetry;

    const agentsWithSteps = allAgents.filter((a) => a.stepCount > 0);
    const latestMetricAgent =
      latestActiveAgent.stepCount > 0
        ? latestActiveAgent
        : agentsWithSteps.find((a) => a.isRunning) ||
          agentsWithSteps
            .slice()
            .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
          latestActiveAgent;

    // 汇总视图与自动跟随上下文始终锁定主线（主代理与常规子代理），防止旁路提问抽屉篡改主会话 10 通道上下文水位
    const mainlineAgents = allAgents.filter((a) => !a.isSideQuestion);
    const activeMainlineAgent = !latestActiveAgent.isSideQuestion
      ? latestActiveAgent
      : mainlineAgents.find((a) => a.isRunning) ||
        mainlineAgents
          .slice()
          .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
        mainAgentTelemetry;
    const mainlineWithSteps = mainlineAgents.filter((a) => a.stepCount > 0);
    const contextMetricAgent = !latestMetricAgent.isSideQuestion
      ? latestMetricAgent
      : mainlineWithSteps.find((a) => a.isRunning) ||
        mainlineWithSteps
          .slice()
          .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
        mainAgentTelemetry;

    const roleSummaryParts = [];
    if (subCounters.swarm > 0) roleSummaryParts.push(`${subCounters.swarm} 蜂群`);
    if (subCounters.normal > 0) roleSummaryParts.push(`${subCounters.normal} 子代理`);
    if (subCounters.side > 0) {
      roleSummaryParts.push(
        roleSummaryParts.length > 0 ? `${subCounters.side} 旁问` : `${subCounters.side} 旁路提问`
      );
    }
    const aggregatedRoleLabel =
      roleSummaryParts.length > 0
        ? `主代理 + ${roleSummaryParts.join(' + ')}`
        : `主代理 + ${subAgentTelemetries.length} 子代理`;

    const totalCostUsd = roundSessionCost(totalRawSessionCostUsd);
    const totalUnpricedCalls = allAgents.reduce(
      (sum, a) => sum + (a.sessionUnpricedCalls || 0),
      0
    );
    const totalFamilyPromptTokens = totalFamilyInputTokens + totalFamilyCacheReadTokens;
    const combinedSessionCacheHitPct =
      totalFamilyPromptTokens > 0
        ? +((totalFamilyCacheReadTokens / totalFamilyPromptTokens) * 100).toFixed(1)
        : 0;

    const runningSubs = subAgentTelemetries.filter((a) => a.isRunning);
    const primaryRunningSub = runningSubs
      .slice()
      .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0];
    const activeActivityAgent =
      primaryRunningSub || (mainAgentTelemetry.isRunning ? mainAgentTelemetry : null);
    const aggregatedLiveActivity = activeActivityAgent?.liveActivity
      ? {
          ...activeActivityAgent.liveActivity,
          agentId: activeActivityAgent.agentId,
          agentKind: activeActivityAgent.agentKind || (activeActivityAgent.isMain ? 'main' : activeActivityAgent.isSideQuestion ? 'side_question' : 'subagent'),
          agentOrdinal: activeActivityAgent.agentOrdinal || 0,
          agentBadge: activeActivityAgent.badgeText,
          agentShortLabel: activeActivityAgent.shortLabel,
          agentRole: activeActivityAgent.role,
          agentIndex: activeActivityAgent.index,
          isMain: Boolean(activeActivityAgent.isMain),
          ...(activeActivityAgent.isSideQuestion
            ? { isSideQuestion: true, sideIndex: activeActivityAgent.sideIndex || 0 }
            : {}),
          parallelCount: runningSubs.length > 1 ? runningSubs.length : 1,
        }
      : null;

    const combinedLastKnownTtftSec =
      findLastValidStepTtft(allCombinedEnrichedSteps) ??
      latestMetricAgent.lastKnownTtftSec ??
      null;

    aggregatedTelemetry = {
      agentId: 'all',
      cascadeId: activeCascadeId,
      isMain: false,
      agentKind: 'all',
      agentOrdinal: 0,
      index: -1,
      shortLabel: '全部汇总',
      badgeText: '全部',
      role: aggregatedRoleLabel,
      typeName: 'all',
      activeAgentId: activeMainlineAgent.agentId,
      activeAgentKind: activeMainlineAgent.agentKind || (activeMainlineAgent.isMain ? 'main' : activeMainlineAgent.isSideQuestion ? 'side_question' : 'subagent'),
      activeAgentOrdinal: activeMainlineAgent.agentOrdinal || 0,
      activeAgentShortLabel: activeMainlineAgent.shortLabel,
      activeAgentBadge: activeMainlineAgent.badgeText,
      activeAgentRole: activeMainlineAgent.role,
      isRunning: allAgents.some((a) => a.isRunning),
      status: allAgents.some((a) => a.isRunning) ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
      liveActivity: aggregatedLiveActivity,
      stepCount: allCombinedEnrichedSteps.length,
      latestTokPerSec: latestMetricAgent.latestTokPerSec,
      lastKnownTokPerSec: latestMetricAgent.lastKnownTokPerSec ?? null,
      latestTtftSec: latestMetricAgent.latestTtftSec,
      lastKnownTtftSec: combinedLastKnownTtftSec,
      latestSpeedReason: latestMetricAgent.latestSpeedReason,
      avgTokPerSec: combinedAvgTokPerSec,
      speedSummary: combinedSpeed,
      ttftSummary: combinedTtft,
      latestStepCostUsd: latestMetricAgent.latestStepCostUsd,
      sessionCostUsd: totalCostUsd,
      sessionUnpricedCalls: totalUnpricedCalls,
      inputTokens: totalFamilyInputTokens,
      cacheReadTokens: totalFamilyCacheReadTokens,
      outputTokens: totalFamilyOutputTokens,
      totalTokens: totalFamilyInputTokens + totalFamilyCacheReadTokens + totalFamilyOutputTokens,
      latestPromptTokens: latestMetricAgent.latestPromptTokens ?? 0,
      latestCacheHitPct: latestMetricAgent.latestCacheHitPct,
      sessionCacheHitPct: combinedSessionCacheHitPct,
      hasKnownModel: Boolean(latestMetricAgent.hasKnownModel),
      activeBaseModelShort: latestMetricAgent.activeBaseModelShort || '',
      activeBaseModelLabel: latestMetricAgent.activeBaseModelLabel || '',
      activeModelShort: latestMetricAgent.activeModelShort,
      activeModelLabel: latestMetricAgent.activeModelLabel,
      activeModelUpstream: latestMetricAgent.activeModelUpstream,
      context: contextMetricAgent.context,
      modelBreakdown: combinedModelBreakdown,
      lastModifiedMs: latestActiveAgent.lastModifiedMs,
    };
  }

  const latestFamilyStep =
    allCombinedEnrichedSteps.length > 0
      ? allCombinedEnrichedSteps[allCombinedEnrichedSteps.length - 1]
      : latestEnriched;

  const activeConversation = {
    cascadeId: activeCascadeId,
    title: activeConvSummary?.title || '当前会话',
    ...(activeConvSummary?.swarmTitle ? { swarmTitle: activeConvSummary.swarmTitle } : {}),
    isRunning: activeConvSummary?.status === 'CASCADE_RUN_STATUS_RUNNING',
    status: activeConvSummary?.status || 'IDLE',
    liveActivity: mainAgentTelemetry.liveActivity || null,
    stepCount: enrichedActiveSteps.length,
    hasSubagents: subAgentTelemetries.length > 0,
    subagentCount: subAgentTelemetries.length,
    swarmCount: subCounters.swarm,
    normalSubagentCount: subCounters.normal,
    sideQuestionCount: subCounters.side,
    totalStepsAllAgents: subAgentTelemetries.length
      ? allCombinedEnrichedSteps.length
      : enrichedActiveSteps.length,
    latestTokPerSec: latestEnriched?.tokPerSec ?? null,
    lastKnownTokPerSec: mainAgentTelemetry.lastKnownTokPerSec ?? null,
    latestTtftSec: latestEnriched?.ttftSec ?? null,
    lastKnownTtftSec:
      mainAgentTelemetry.lastKnownTtftSec ?? findLastValidStepTtft(enrichedActiveSteps),
    latestSpeedReason: latestEnriched?.selectedSpeedReason ?? null,
    avgTokPerSec: sessionAvgTokPerSec,
    speedSummary: sessionSpeed,
    ttftSummary: sessionTtft,
    latestStepCostUsd: latestEnriched?.costUsd ?? null,
    sessionCostUsd: roundSessionCost(sessionCostUsd),
    sessionUnpricedCalls,
    inputTokens: sessionInputTokens,
    cacheReadTokens: sessionCacheReadTokens,
    outputTokens: sessionOutputTokens,
    totalTokens: sessionInputTokens + sessionCacheReadTokens + sessionOutputTokens,
    latestPromptTokens: latestEnriched
      ? Number(latestEnriched.inputTokens || 0) + Number(latestEnriched.cacheReadTokens || 0)
      : 0,
    latestCacheHitPct,
    sessionCacheHitPct,
    hasKnownModel: Boolean(latestEnriched?.hasKnownModel),
    activeBaseModelShort: latestEnriched?.baseModelShort || '',
    activeBaseModelLabel: latestEnriched?.baseModelLabel || '',
    activeModelShort: latestEnriched?.modelShort || '模型未知',
    activeModelLabel: latestEnriched?.modelLabel || '模型未知',
    activeModelUpstream:
      latestEnriched?.modelUpstream || latestEnriched?.modelShort || '模型未知',
    context,
    recentSteps: mainRecentSteps,
    modelBreakdown: mainModelBreakdown,
    agents: allAgents,
    aggregated: aggregatedTelemetry,
  };

  const result = {
    activeConversation,
    activeFamilyCascadeIds,
    latestFamilyStep,
  };

  if (
    !conversationAssemblyCache.has(cacheKey) &&
    conversationAssemblyCache.size >= MAX_CONVERSATION_ASSEMBLY_CACHE
  ) {
    conversationAssemblyCache.delete(conversationAssemblyCache.keys().next().value);
  }
  conversationAssemblyCache.delete(cacheKey);
  conversationAssemblyCache.set(cacheKey, {
    activeSteps,
    subRawStepsList,
    assemblyMetaSig,
    catalogRevision: modelInputs.catalogRevision,
    phaseEpoch: modelInputs.phaseEpoch,
    dynamicModelMap: modelInputs.dynamicModelMap,
    fallbackUpstreams: snapshotFallbackUpstreams(combinedFallbackKeys, knownUpstreamByModelKey),
    result,
  });

  return result;
}

/**
 * 构建完整的前端遥测载荷（核心内部实现，直接供单元测试沙箱调用）。
 *
 * @param {string} requestedConvId 请求指定的会话 ID（为空时自动选定最近活跃会话）
 * @param {boolean} [forceRefresh=false] 是否强制穿透本地轨迹缓存
 * @param {{ range?: string, startMs?: number, endMs?: number, endpoint?: object|null }} [filterOpts={}] 时间范围筛选选项与可选远端端点
 * @returns {Promise<object>}
 */
export async function buildTelemetryPayloadInternal(
  requestedConvId,
  forceRefresh = false,
  filterOpts = {}
) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const isRemote = Boolean(endpoint);
  const endpointId = isRemote ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const endpointLabel = isRemote ? String(endpoint.label || 'SSH') : '';
  const cacheStore = getEndpointCacheStore(endpoint);

  const settings = loadSettings();
  let userStatus = await callLsRpc('GetUserStatus', {}, 5000, endpoint)
    .then((data) => data?.userStatus)
    .catch(() => null);
  if (
    !isRemote &&
    !userStatus &&
    lsRuntimeEndpoint.addr !== 'test.invalid' &&
    (!lsRuntimeEndpoint.baseUrl || lsRuntimeEndpoint.isDynamic)
  ) {
    const prevBaseUrl = lsRuntimeEndpoint.baseUrl;
    const prevCsrf = lsRuntimeEndpoint.csrfToken;
    await ensureLsEndpointDiscovered({
      force: true,
      respectCooldown: !forceRefresh,
    });
    if (
      lsRuntimeEndpoint.baseUrl &&
      (lsRuntimeEndpoint.baseUrl !== prevBaseUrl || lsRuntimeEndpoint.csrfToken !== prevCsrf)
    ) {
      userStatus = await callLsRpc('GetUserStatus', {})
        .then((data) => data?.userStatus)
        .catch(() => null);
    }
  }
  // 仅读取静态模型配置列表用于占位符名称映射（绝不提取用户身份或订阅配额信息）
  const clientConfigs = userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
  const sessions = await getTelemetrySources(requestedConvId, forceRefresh, endpoint);
  const { conversations, activeConvSummary, activeCascadeId } = sessions;
  const dynamicModelMap = tbCanonicalizeDynamicModelMap(clientConfigs);

  const resolveStepModel = createStepModelResolver(dynamicModelMap);

  // 3. 计算当前活跃根会话及其子代理的步骤指标、10 通道上下文拆解与按模型汇总
  const knownUpstreamByModelKey = buildKnownUpstreamModelMap(cacheStore);
  const activeEntry = findTrajectoryCacheEntry(activeCascadeId, cacheStore, { hydrate: true });
  const modelInputs = {
    catalogRevision: pricingCatalogRevision,
    phaseEpoch: getPricingPhaseEpoch(),
    dynamicModelMap,
  };
  const {
    activeConversation: assembledActiveConversation,
    activeFamilyCascadeIds,
  } = buildActiveConversationAssembly({
    activeCascadeId,
    activeConvSummary,
    activeEntry,
    resolveStepModel,
    knownUpstreamByModelKey,
    modelInputs,
    endpointId,
    cacheStore,
  });

  // 4. 多时间窗口聚合（预设窗口 + 当前选定窗口 + 趋势 + 来源与模型拆解）
  const {
    usageRevision,
    selectedWindow,
    trendStartMs,
    trendEndMs,
    finalizedSelectedSession,
    finalizedSelectedAccount,
    finalizedPresets,
    trendSeries,
    sourcesBreakdown,
    modelBreakdown,
    topConversations,
    topWorkspaces,
  } = aggregateMultiWindowUsage({
    filterOpts,
    activeCascadeId,
    activeFamilyCascadeIds,
    resolveStepModel,
    modelInputs,
    endpoint,
  });

  const uiBundleVersion = computeRuntimeCodeVersion();

  // 预计算近期会话与运行中会话的轻量缓存速览指标（零额外 RPC 开销）
  const quickStatsMemo = new Map();
  const getConversationQuickStats = (rootConv) => {
    const cidKey = String(rootConv?.cascadeId || '').toLowerCase();
    if (cidKey && quickStatsMemo.has(cidKey)) {
      return quickStatsMemo.get(cidKey);
    }
    const rawSubs = Array.isArray(rootConv?.subagents) ? rootConv.subagents : [];
    const qsCacheKey = cidKey ? `${endpointId}::${cidKey}` : '';
    let rootEntry = findTrajectoryCacheEntry(rootConv?.cascadeId, cacheStore);
    const isMainRunning = rootConv?.status === 'CASCADE_RUN_STATUS_RUNNING';
    const rootVer = rootEntry ? rootEntry._stepsContentVersion || rootEntry.steps || null : null;
    const rootStepCount = rootEntry?.steps?.length || 0;
    const rootStaticCtx = rootEntry?.lastKnownStaticContext || null;

    let subLookupEntries = null;
    const resolveSubEntries = () => {
      if (subLookupEntries) return subLookupEntries;
      subLookupEntries = new Array(rawSubs.length);
      for (let i = 0; i < rawSubs.length; i++) {
        subLookupEntries[i] = findTrajectoryCacheEntry(rawSubs[i]?.cascadeId, cacheStore);
      }
      return subLookupEntries;
    };

    if (qsCacheKey) {
      const cachedQs = tbQuickStatsCache.get(qsCacheKey);
      if (
        cachedQs &&
        cachedQs.cacheStore === cacheStore &&
        cachedQs.rootVer === rootVer &&
        cachedQs.rootStepCount === rootStepCount &&
        cachedQs.isMainRunning === isMainRunning &&
        cachedQs.catalogRevision === modelInputs.catalogRevision &&
        cachedQs.phaseEpoch === modelInputs.phaseEpoch &&
        cachedQs.subs.length === rawSubs.length &&
        (cachedQs.dynamicModelMap === dynamicModelMap ||
          isDeepStrictEqual(cachedQs.dynamicModelMap, dynamicModelMap)) &&
        (cachedQs.rootStaticCtx === rootStaticCtx ||
          isDeepStrictEqual(cachedQs.rootStaticCtx, rootStaticCtx)) &&
        (!cachedQs.fallbackModelKey ||
          (knownUpstreamByModelKey.get(cachedQs.fallbackModelKey) || '') ===
            cachedQs.fallbackUpstreamVal)
      ) {
        let subsMatch = true;
        if (rawSubs.length > 0) {
          const subs = resolveSubEntries();
          for (let i = 0; i < rawSubs.length; i++) {
            const subSum = rawSubs[i];
            const subEntry = subs[i];
            const cSub = cachedQs.subs[i];
            const subVer = subEntry ? subEntry._stepsContentVersion || subEntry.steps || null : null;
            if (
              cSub.cascadeId !== (subSum?.cascadeId || '') ||
              cSub.running !== (subSum?.status === 'CASCADE_RUN_STATUS_RUNNING') ||
              cSub.ver !== subVer ||
              cSub.len !== (subEntry?.steps?.length || 0)
            ) {
              subsMatch = false;
              break;
            }
          }
        }
        if (subsMatch) {
          tbQuickStatsCache.delete(qsCacheKey);
          tbQuickStatsCache.set(qsCacheKey, cachedQs);
          quickStatsMemo.set(cidKey, cachedQs.stats);
          return cachedQs.stats;
        }
      }
    }

    if (!rootEntry || rootEntry._coldSteps) {
      rootEntry = findTrajectoryCacheEntry(rootConv?.cascadeId, cacheStore, { hydrate: true });
    }
    const rootSteps = rootEntry?.steps || [];

    let totalCost = 0;
    let unpricedCalls = 0;
    const accumulateStepsCost = (steps) => {
      for (let i = 0; i < steps.length; i++) {
        const st = steps[i];
        const mInfo = resolveStepModel(st);
        const c = tbComputeStepCostFast(st, mInfo.pricing);
        if (c === null) unpricedCalls += 1;
        else totalCost += c;
      }
    };
    accumulateStepsCost(rootSteps);

    const lastRootStep = rootSteps.length > 0 ? rootSteps[rootSteps.length - 1] : null;
    let bestMetricStep = lastRootStep;
    let bestMetricSteps = rootSteps;
    let bestMetricRunning = isMainRunning && Boolean(lastRootStep);

    const subEntries = rawSubs.length > 0 ? resolveSubEntries() : [];
    for (let i = 0; i < rawSubs.length; i++) {
      const subSum = rawSubs[i];
      const subEntry = subEntries[i];
      const subSteps = subEntry?.steps || [];
      if (subSteps.length === 0) continue;
      accumulateStepsCost(subSteps);
      const lastSub = subSteps[subSteps.length - 1];
      const subRunning = subSum?.status === 'CASCADE_RUN_STATUS_RUNNING';
      if (
        !bestMetricStep ||
        (subRunning && !bestMetricRunning) ||
        (subRunning === bestMetricRunning &&
          (lastSub.createdAtMs || 0) >= (bestMetricStep.createdAtMs || 0))
      ) {
        bestMetricStep = lastSub;
        bestMetricSteps = subSteps;
        bestMetricRunning = subRunning;
      }
    }

    let contextUsedPct = null;
    if (lastRootStep) {
      contextUsedPct = extractActiveContextTelemetry(
        rootSteps,
        lastRootStep,
        0,
        0,
        rootEntry?.lastKnownStaticContext || null
      ).context.compactionUsedPct;
    }

    let modelShort = '';
    let modelUpstream = '';
    let latestTokPerSec = null;
    let fallbackModelKey = '';
    let fallbackUpstreamVal = '';
    if (bestMetricStep) {
      const mInfo = resolveStepModel(bestMetricStep);
      let resolvedResp = bestMetricStep.responseModel || '';
      if (!resolvedResp && bestMetricStep.modelKey && bestMetricStep.modelKey !== 'unknown') {
        fallbackModelKey = bestMetricStep.modelKey;
        fallbackUpstreamVal = knownUpstreamByModelKey.get(fallbackModelKey) || '';
        resolvedResp = fallbackUpstreamVal;
      }
      modelShort = mInfo.shortName || '';
      const rawQuickUpstream =
        resolvedResp ||
        (mInfo.modelId && mInfo.modelId !== 'unknown' ? mInfo.modelId : mInfo.shortName) ||
        '';
      modelUpstream = tbFormatUpstreamCached(rawQuickUpstream, mInfo);
      latestTokPerSec = roundMetric(speedMetric(bestMetricStep).value);
    }
    const lastKnownTokPerSec = bestMetricStep
      ? roundMetric(findRecentStepTokPerSec(bestMetricSteps, (step) => speedMetric(step).value))
      : null;

    const stats = {
      modelShort,
      modelUpstream,
      latestTokPerSec,
      lastKnownTokPerSec,
      contextUsedPct,
      sessionCostUsd: roundSessionCost(totalCost),
      sessionUnpricedCalls: unpricedCalls,
    };
    if (cidKey) {
      quickStatsMemo.set(cidKey, stats);
      if (tbQuickStatsCache.size >= MAX_QUICK_STATS_CACHE && !tbQuickStatsCache.has(qsCacheKey)) {
        const oldestKey = tbQuickStatsCache.keys().next().value;
        if (oldestKey !== undefined) tbQuickStatsCache.delete(oldestKey);
      }
      tbQuickStatsCache.delete(qsCacheKey);
      tbQuickStatsCache.set(qsCacheKey, {
        cacheStore,
        rootVer: rootEntry ? rootEntry._stepsContentVersion || rootEntry.steps || null : null,
        rootStepCount: rootSteps.length,
        isMainRunning,
        catalogRevision: modelInputs.catalogRevision,
        phaseEpoch: modelInputs.phaseEpoch,
        dynamicModelMap,
        rootStaticCtx: rootEntry?.lastKnownStaticContext || null,
        fallbackModelKey,
        fallbackUpstreamVal,
        subs: rawSubs.map((subSum, i) => {
          const se = subEntries[i];
          return {
            cascadeId: subSum?.cascadeId || '',
            running: subSum?.status === 'CASCADE_RUN_STATUS_RUNNING',
            ver: se ? se._stepsContentVersion || se.steps || null : null,
            len: se?.steps?.length || 0,
          };
        }),
        stats,
      });
    }
    return stats;
  };

  // 7. 构建所有正在运行的主进程（根会话）及其子代理缩略状态列表
  const runningConversations = [];
  for (const rootConv of conversations) {
    const isMainRunning = rootConv.status === 'CASCADE_RUN_STATUS_RUNNING';
    const rawSubs = Array.isArray(rootConv.subagents) ? rootConv.subagents : [];
    const hasRunningSub = rawSubs.some((s) => s.status === 'CASCADE_RUN_STATUS_RUNNING');
    if (!isMainRunning && !hasRunningSub) {
      continue;
    }

    const rootEntry = findTrajectoryCacheEntry(rootConv.cascadeId, cacheStore);
    const rootFallbackMs =
      rootConv.lastModifiedMs || rootEntry?.lastModifiedMs || rootConv.createdTimeMs || 0;

    const runCounters = { normal: 0, swarm: 0, side: 0 };
    const subItems = rawSubs.map((subSum, idx) => {
      const subCid = subSum.cascadeId;
      const subEntry = findTrajectoryCacheEntry(subCid, cacheStore);
      const {
        subSpec,
        isSideQ,
        isSwarmW,
        isSubRunning,
        isKilled,
        subIndex,
        sideIndex,
        agentKind,
        agentOrdinal,
        customRole,
        swarmState,
        isSwarmAuxiliary,
        badgeText,
        shortLabel,
        runningRole: role,
      } = classifySubagentDisplayMeta(subSum, subEntry, idx, runCounters);
      const stepCount = Number(subSum.stepCount ?? subEntry?.steps?.length ?? 0);
      const subModMs = subSum.lastModifiedMs || subEntry?.lastModifiedMs || 0;
      const liveActivity = isSubRunning
        ? subSum.liveActivity || extractLiveActivity([], true, subModMs)
        : isSwarmW
          ? isKilled
            ? {
                phase: 'done',
                actionKey: 'swarm_killed',
                waitingApproval: false,
                detailKey: '',
                label: '已终止',
                detail: '',
                stepProgress: '',
                startedAtMs: subModMs,
                signature: `killed:${stepCount}`,
              }
            : {
                phase: 'waiting',
                actionKey: 'swarm_waiting',
                waitingApproval: false,
                detailKey: '',
                label: '待命中',
                detail: '',
                stepProgress: '',
                startedAtMs: subModMs,
                signature: `waiting:${stepCount}`,
              }
          : {
              phase: 'done',
              actionKey: 'done',
              waitingApproval: false,
              detailKey: '',
              label: '已完成',
              detail: '',
              stepProgress: '',
              startedAtMs: subModMs,
              signature: `done:${stepCount}`,
            };
      return {
        cascadeId: subCid,
        index: subIndex,
        agentKind,
        agentOrdinal,
        customRole,
        ...(swarmState ? { swarmState } : {}),
        ...(isSwarmAuxiliary ? { isSwarmAuxiliary: true } : {}),
        ...(isSideQ ? { isSideQuestion: true, sideIndex } : {}),
        badgeText,
        shortLabel,
        role,
        typeName: isSideQ ? 'side_question' : isSwarmW ? 'worker' : subSpec?.typeName || '',
        isRunning: isSubRunning,
        status: subSum.status || 'IDLE',
        stepCount,
        lastModifiedMs: subModMs,
        liveActivity,
      };
    });

    const mainLiveAct = isMainRunning
      ? rootConv.liveActivity || extractLiveActivity([], true, rootFallbackMs)
      : null;

    const runningSubCount = subItems.filter((s) => s.isRunning).length;
    const isPendingSubSpawn =
      mainLiveAct?.toolName === 'invoke_subagent' || mainLiveAct?.actionKey === 'invoke_subagent';
    const isPendingSwarmSpawn = mainLiveAct?.actionKey === 'swarm_add';
    if (isMainRunning && (isPendingSubSpawn || isPendingSwarmSpawn) && runningSubCount === 0) {
      const pendingIndex = subItems.length + 1;
      const pendingCustomRole = mainLiveAct.detail || '';
      if (isPendingSwarmSpawn) {
        const pendingSwarmOrd = ++runSwarmIdx;
        const pendingRole = pendingCustomRole || `蜂群 #${pendingSwarmOrd}`;
        subItems.push({
          cascadeId: `${rootConv.cascadeId}:pending-swarm-${pendingIndex}`,
          index: pendingIndex,
          agentKind: 'swarm_worker',
          agentOrdinal: pendingSwarmOrd,
          customRole: pendingCustomRole,
          swarmState: 'working',
          badgeText: `蜂${pendingSwarmOrd}`,
          shortLabel: `蜂群 #${pendingSwarmOrd}`,
          role: pendingRole,
          typeName: 'worker',
          isRunning: true,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          stepCount: 0,
          lastModifiedMs: rootFallbackMs,
          liveActivity: {
            phase: 'thinking',
            actionKey: 'starting',
            waitingApproval: false,
            detailKey: '',
            label: '启动中',
            detail: '',
            stepProgress: '',
            startedAtMs: mainLiveAct.startedAtMs || 0,
            signature: `spawning-swarm:${pendingSwarmOrd}:${pendingRole}`,
          },
        });
      } else {
        const pendingNormOrd = ++runNormalSubIdx;
        const pendingRole = pendingCustomRole || '子代理';
        subItems.push({
          cascadeId: `${rootConv.cascadeId}:pending-sub-${pendingIndex}`,
          index: pendingIndex,
          agentKind: 'subagent',
          agentOrdinal: pendingNormOrd,
          customRole: pendingCustomRole,
          badgeText: `子${pendingNormOrd}`,
          shortLabel: `子代理 #${pendingNormOrd}`,
          role: pendingRole,
          typeName: '',
          isRunning: true,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          stepCount: 0,
          lastModifiedMs: rootFallbackMs,
          liveActivity: {
            phase: 'thinking',
            actionKey: 'starting',
            waitingApproval: false,
            detailKey: '',
            label: '启动中',
            detail: '',
            stepProgress: '',
            startedAtMs: mainLiveAct.startedAtMs || 0,
            signature: `spawning-sub:${pendingIndex}:${pendingRole}`,
          },
        });
      }
    }

    const runningSubList = subItems.filter((s) => s.isRunning);
    const allRunningAreSwarm =
      runningSubList.length > 0 && runningSubList.every((s) => s.agentKind === 'swarm_worker');
    const resolvedMainActivity =
      mainLiveAct ||
      (runningSubList.length > 0
        ? {
            phase: 'waiting',
            actionKey: allRunningAreSwarm ? 'waiting_swarm' : 'waiting_subagent',
            waitingApproval: false,
            detailKey: '',
            label: allRunningAreSwarm ? '等待工蜂' : '等待子代理',
            detail: runningSubList.map((s) => s.customRole || s.role).join(', '),
            stepProgress: '',
            startedAtMs: runningSubList[0]?.liveActivity?.startedAtMs || rootFallbackMs,
            signature: `wait-subs:${runningSubList.length}:${runningSubList[0]?.cascadeId || ''}`,
          }
        : extractLiveActivity([], true, rootFallbackMs));

    const qStats = getConversationQuickStats(rootConv);
    runningConversations.push({
      cascadeId: rootConv.cascadeId,
      title: rootConv.title || rootConv.cascadeId.slice(0, 8),
      ...(rootConv.swarmTitle ? { swarmTitle: rootConv.swarmTitle } : {}),
      isCurrentSelected:
        Boolean(activeCascadeId) &&
        rootConv.cascadeId.toLowerCase() === String(activeCascadeId).toLowerCase(),
      isMainRunning,
      isRunning: true,
      status: isMainRunning ? rootConv.status : 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: Number(rootConv.stepCount || 0),
      totalStepCount: Number(rootConv.totalStepCount || rootConv.stepCount || 0),
      lastModifiedMs: rootConv.groupLastModifiedMs || rootConv.lastModifiedMs || 0,
      mainActivity: resolvedMainActivity,
      subagentCount: subItems.length,
      swarmCount: runCounters.swarm,
      normalSubagentCount: runCounters.normal,
      sideQuestionCount: runCounters.side,
      runningSubagentCount: runningSubList.length,
      runningSwarmCount: runningSubList.filter((s) => s.agentKind === 'swarm_worker').length,
      subagents: subItems,
      modelShort: qStats.modelShort,
      modelUpstream: qStats.modelUpstream,
      latestTokPerSec: qStats.latestTokPerSec,
      lastKnownTokPerSec: qStats.lastKnownTokPerSec,
      contextUsedPct: qStats.contextUsedPct,
      sessionCostUsd: qStats.sessionCostUsd,
      sessionUnpricedCalls: qStats.sessionUnpricedCalls,
    });
  }

  const activeCascadeIdLower = activeCascadeId ? String(activeCascadeId).toLowerCase() : '';
  const summaryIndex = tbBuildSummaryIndex(conversations);
  const finalPayload = {
    timestamp: new Date().toISOString(),
    hostPlatform: process.platform || 'unknown',
    endpoint: {
      id: endpointId,
      isRemote,
      label: endpointLabel,
    },
    uiBundleVersion,
    windowBridge: getDefaultWindowBridgeStatus(),
    cliStatusLine: getCliStatusLineRuntimeStatus({ maxAgeMs: forceRefresh ? 0 : 30_000 }),
    settings,
    cloudStatus: getCloudStatus(),
    ...(sessions.requestOnlyConversationId
      ? { requestOnlyConversationId: sessions.requestOnlyConversationId }
      : {}),
    totalConversations: conversations.length,
    runningConversations,
    conversations: conversations.map((c, idx) => {
      const rawSubs = Array.isArray(c.subagents) ? c.subagents : [];
      let runningSubCount = 0;
      let swarmCountAcc = 0;
      let cSideCount = 0;
      for (let sIdx = 0; sIdx < rawSubs.length; sIdx++) {
        const s = rawSubs[sIdx];
        if (s.status === 'CASCADE_RUN_STATUS_RUNNING') runningSubCount += 1;
        if (s.isSwarmWorker) swarmCountAcc += 1;
        if (s.isSideQuestion) cSideCount += 1;
      }
      const isConvRunning = c.status === 'CASCADE_RUN_STATUS_RUNNING' || runningSubCount > 0;
      const includeQuickStats =
        idx < MAX_RECENT_QUICK_STATS ||
        isConvRunning ||
        (Boolean(activeCascadeIdLower) &&
          String(c.cascadeId || '').toLowerCase() === activeCascadeIdLower);
      const qStats = includeQuickStats ? getConversationQuickStats(c) : null;
      const cSwarmCount = Number(c.swarmCount ?? swarmCountAcc);
      const cNormalSubCount = Math.max(0, rawSubs.length - cSwarmCount - cSideCount);
      const wsInfo = normalizeWorkspaceBucket(
        c.workspaceUri || findTrajectoryCacheEntry(c.cascadeId, cacheStore)?.workspaceUri || ''
      );
      return {
        cascadeId: c.cascadeId,
        title: c.title,
        ...(c.swarmTitle ? { swarmTitle: c.swarmTitle } : {}),
        ...(wsInfo ? { workspaceName: wsInfo.label, workspacePath: wsInfo.workspacePath } : {}),
        stepCount: c.stepCount,
        subagentCount: c.subagentCount || 0,
        swarmCount: cSwarmCount,
        normalSubagentCount: cNormalSubCount,
        sideQuestionCount: cSideCount,
        runningSubagentCount: runningSubCount,
        totalStepCount: c.totalStepCount || c.stepCount || 0,
        ...(rawSubs.length > 0 ? { memberCascadeIds: rawSubs.map((s) => s.cascadeId) } : {}),
        isRunning: isConvRunning,
        status: c.status,
        lastModifiedTime: c.lastModifiedTime,
        lastModifiedMs: c.groupLastModifiedMs || c.lastModifiedMs,
        ...(qStats
          ? {
              modelShort: qStats.modelShort,
              modelUpstream: qStats.modelUpstream,
              latestTokPerSec: qStats.latestTokPerSec,
              lastKnownTokPerSec: qStats.lastKnownTokPerSec,
              contextUsedPct: qStats.contextUsedPct,
              sessionCostUsd: qStats.sessionCostUsd,
              sessionUnpricedCalls: qStats.sessionUnpricedCalls,
            }
          : {}),
      };
    }),
    activeConversation: assembledActiveConversation,
    consumption: {
      revision: usageRevision,
      selectedRange: {
        key: selectedWindow.key,
        label: selectedWindow.label,
        startMs: trendStartMs,
        endMs: trendEndMs,
      },
      session: finalizedSelectedSession,
      account: finalizedSelectedAccount,
      presets: finalizedPresets,
      trendSeries,
      sourcesBreakdown,
      topConversations: enrichTopConversationTitles(topConversations, conversations, summaryIndex),
      topWorkspaces: enrichTopWorkspaces(topWorkspaces, conversations, summaryIndex),
    },
    modelBreakdown,
  };

  const endpointSig = isRemote
    ? `${Number(endpoint?.instanceId || 0)}|${String(endpoint?.baseUrl || '')}|${String(endpoint?.csrfToken || '')}`
    : String(lsRuntimeEndpoint.addr || '');
  lastCompletedTelemetrySnapshotsByEndpoint.delete(endpointId);
  if (lastCompletedTelemetrySnapshotsByEndpoint.size >= MAX_TELEMETRY_SNAPSHOT_ENDPOINTS) {
    const oldestKey = lastCompletedTelemetrySnapshotsByEndpoint.keys().next().value;
    if (oldestKey !== undefined) {
      lastCompletedTelemetrySnapshotsByEndpoint.delete(oldestKey);
    }
  }
  lastCompletedTelemetrySnapshotsByEndpoint.set(endpointId, {
    endpointId,
    isRemote,
    endpointSig,
    catalogRevision: modelInputs.catalogRevision,
    phaseEpoch: modelInputs.phaseEpoch,
    basePayload: finalPayload,
    sessions,
    summaryIndex,
    knownUpstreamByModelKey,
    aggContext: {
      activeCascadeId,
      activeFamilyCascadeIds,
      resolveStepModel,
      modelInputs,
      endpoint,
    },
  });

  if (!isRemote && lsRuntimeEndpoint.addr !== 'test.invalid') {
    try {
      const snapNowMs = Date.now();
      const cliSnap = buildCliStatusSnapshot(finalPayload, snapNowMs);
      const semanticSig = JSON.stringify({ ...cliSnap, updatedAtMs: 0 });
      const heartbeatMs =
        Number(cliSnap?.runningCount || 0) > 0
          ? CLI_STATUS_SNAPSHOT_RUNNING_HEARTBEAT_MS
          : CLI_STATUS_SNAPSHOT_IDLE_HEARTBEAT_MS;
      const shouldPersist =
        semanticSig !== lastCliStatusSnapshotSig ||
        snapNowMs - lastCliStatusSnapshotWrittenAtMs >= heartbeatMs ||
        !existsSync(CLI_STATUS_SNAPSHOT_FILE);
      if (shouldPersist && saveJson(CLI_STATUS_SNAPSHOT_FILE, cliSnap)) {
        lastCliStatusSnapshotSig = semanticSig;
        lastCliStatusSnapshotWrittenAtMs = snapNowMs;
      }
    } catch {
      // 快照落盘属于旁路辅助能力，任何异常绝不阻断主遥测响应
    }
  }

  return finalPayload;
}

function resolveValidFastSnapshot(endpoint = null) {
  const isRemote = Boolean(endpoint?.isRemote);
  const endpointId = isRemote ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const snap = lastCompletedTelemetrySnapshotsByEndpoint.get(endpointId);
  if (!snap || !snap.basePayload || !snap.aggContext) return null;
  const expectedSig = isRemote
    ? `${Number(endpoint?.instanceId || 0)}|${String(endpoint?.baseUrl || '')}|${String(endpoint?.csrfToken || '')}`
    : String(lsRuntimeEndpoint.addr || '');
  if (snap.endpointSig !== expectedSig) return null;
  if (
    snap.catalogRevision !== pricingCatalogRevision ||
    snap.phaseEpoch !== getPricingPhaseEpoch()
  ) {
    return null;
  }
  return snap;
}

function entryNeedsLazyTelemetryUpgrade(entry) {
  if (!entry || entry.archived || !Array.isArray(entry.steps) || entry.steps.length === 0) {
    return false;
  }
  const grpVer = Number(entry.contextGroupsTelemetry || 0);
  const needsUndoCtxUpgrade =
    grpVer < 2 || (grpVer === 2 && !entry.steps.some((st) => Boolean(st?.contextBreakdown)));
  return (
    !entry.turnRailTelemetry ||
    !entry.anomalyTelemetry ||
    needsUndoCtxUpgrade
  );
}

function findConversationFamily(conversations, lowerId) {
  const list = Array.isArray(conversations) ? conversations : [];
  return (
    list.find((c) => String(c?.cascadeId || '').toLowerCase() === lowerId) ||
    list.find((c) => c?.subagents?.some((s) => String(s?.cascadeId || '').toLowerCase() === lowerId))
  );
}

function tryBuildFastConversationPayload(requestedConvId, filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const endpointId = endpoint ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const cacheStore = getEndpointCacheStore(endpoint);
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap || !Array.isArray(snap.sessions?.conversations)) return null;

  const convList = snap.sessions.conversations;
  const reqLower = String(requestedConvId || '').trim().toLowerCase();
  const { requestOnlyConversationId } = snap.sessions;
  // A conversation slice preserves the current dropdown, so refresh it when leaving an empty session.
  if (requestOnlyConversationId && requestOnlyConversationId !== reqLower) return null;
  const activeConvSummary = reqLower
    ? findConversationFamily(convList, reqLower)
    : convList[0];
  if (!activeConvSummary?.cascadeId) return null;

  const activeCascadeId = activeConvSummary.cascadeId;
  const activeEntry = findTrajectoryCacheEntry(activeCascadeId, cacheStore, { hydrate: true });
  if (!activeEntry) return null;

  const subagentSummaries = Array.isArray(activeConvSummary.subagents)
    ? activeConvSummary.subagents
    : [];
  let needsBackgroundSync =
    activeConvSummary.status === 'CASCADE_RUN_STATUS_RUNNING' ||
    entryNeedsLazyTelemetryUpgrade(activeEntry);
  if (!needsBackgroundSync) {
    for (const subSum of subagentSummaries) {
      if (subSum?.status === 'CASCADE_RUN_STATUS_RUNNING') {
        needsBackgroundSync = true;
        break;
      }
      const subEntry = findTrajectoryCacheEntry(subSum?.cascadeId, cacheStore, { hydrate: true });
      if (!subEntry || entryNeedsLazyTelemetryUpgrade(subEntry)) {
        needsBackgroundSync = true;
        break;
      }
    }
  }

  const {
    activeConversation,
    activeFamilyCascadeIds,
  } = buildActiveConversationAssembly({
    activeCascadeId,
    activeConvSummary,
    activeEntry,
    resolveStepModel: snap.aggContext.resolveStepModel,
    knownUpstreamByModelKey: snap.knownUpstreamByModelKey,
    modelInputs: snap.aggContext.modelInputs,
    endpointId,
    cacheStore,
  });

  const sessionUsage = aggregateSessionUsageForFamily({
    filterOpts,
    activeCascadeId,
    activeFamilyCascadeIds,
    resolveStepModel: snap.aggContext.resolveStepModel,
    endpoint,
  });

  return {
    scope: 'conversation',
    timestamp: new Date().toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    activeCascadeId,
    activeConversation,
    consumption: {
      session: sessionUsage.finalizedSelectedSession,
      sessionPresets: sessionUsage.sessionPresets,
    },
    needsBackgroundSync,
  };
}

function tbBuildSummaryIndex(convSummaries) {
  const titleMap = new Map();
  const jumpableIds = new Set();
  if (Array.isArray(convSummaries)) {
    for (let i = 0; i < convSummaries.length; i++) {
      const c = convSummaries[i];
      const cid = String(c?.cascadeId || '').toLowerCase();
      if (cid) jumpableIds.add(cid);
      const title = String(c?.title || '').trim();
      if (cid && title && !titleMap.has(cid)) {
        titleMap.set(cid, title);
      }
      const subs = c?.subagents;
      if (Array.isArray(subs)) {
        for (let j = 0; j < subs.length; j++) {
          const sid = String(subs[j]?.cascadeId || '').toLowerCase();
          if (sid && title && !titleMap.has(sid)) {
            titleMap.set(sid, title);
          }
        }
      }
    }
  }
  return { titleMap, jumpableIds };
}

function tbGetSnapSummaryIndex(snap) {
  if (!snap) return null;
  if (!snap.summaryIndex) {
    snap.summaryIndex = tbBuildSummaryIndex(snap.sessions?.conversations);
  }
  return snap.summaryIndex;
}

function enrichTopConversationTitles(topList, convSummaries, summaryIndex = null) {
  if (!Array.isArray(topList) || topList.length === 0) return [];
  const { titleMap } = summaryIndex || tbBuildSummaryIndex(convSummaries);
  return topList.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const cidLower = String(item.cascadeId || '').toLowerCase();
    const fallbackTitle = titleMap.get(cidLower) || '';
    const existingTitle = String(item.title || '').trim();
    const resolvedTitle = existingTitle || fallbackTitle || (item.cascadeId ? item.cascadeId.slice(0, 8) : '—');
    return {
      ...item,
      title: resolvedTitle,
      canJump: titleMap.has(cidLower),
    };
  });
}

function enrichTopWorkspaces(wsList, convSummaries, summaryIndex = null) {
  if (!Array.isArray(wsList) || wsList.length === 0) return [];
  const { jumpableIds } = summaryIndex || tbBuildSummaryIndex(convSummaries);
  return wsList.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const latestCid = String(item.latestCascadeId || '').toLowerCase();
    return {
      ...item,
      canJump: Boolean(latestCid && (jumpableIds.size === 0 || jumpableIds.has(latestCid))),
    };
  });
}

function consumptionContextForConversation(snap, requestedConvId) {
  const context = snap.aggContext;
  const lowerId = String(requestedConvId || '').trim().toLowerCase();
  if (!lowerId || context.activeFamilyCascadeIds.has(lowerId)) return context;

  const family = findConversationFamily(snap.sessions.conversations, lowerId);
  if (family) {
    const familyIds = new Set(
      [family.cascadeId, ...(family.subagents || []).map((s) => s?.cascadeId)]
        .map((id) => String(id || '').trim().toLowerCase())
        .filter(Boolean)
    );
    return {
      ...context,
      activeCascadeId: family.cascadeId,
      activeFamilyCascadeIds: familyIds,
    };
  }

  // Archived conversations can be present only in the usage ledger.
  const store = getEndpointCacheStore(context.endpoint);
  const entry = findTrajectoryCacheEntry(lowerId, store);
  const rootId = String(entry?.rootConversationId || entry?.parentConversationId || lowerId).toLowerCase();
  const members = new Set([rootId, lowerId]);
  for (const [id, cached] of store.listCachedTrajectoryEntries()) {
    if (String(cached?.rootConversationId || cached?.parentConversationId || '').toLowerCase() === rootId) {
      members.add(String(id || '').trim().toLowerCase());
    }
  }
  return { ...context, activeCascadeId: rootId, activeFamilyCascadeIds: members };
}

function tryBuildFastConsumptionPayload(requestedConvId, filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap) return null;
  const agg = aggregateSelectedWindowUsage({
    filterOpts,
    ...consumptionContextForConversation(snap, requestedConvId),
    endpoint,
  });
  return {
    scope: 'consumption',
    timestamp: new Date().toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    usageRevision: agg.usageRevision,
    consumption: {
      revision: agg.usageRevision,
      selectedRange: {
        key: agg.selectedWindow.key,
        label: agg.selectedWindow.label,
        startMs: agg.trendStartMs,
        endMs: agg.trendEndMs,
      },
      session: agg.finalizedSelectedSession,
      account: agg.finalizedSelectedAccount,
      trendSeries: agg.trendSeries,
      sourcesBreakdown: agg.sourcesBreakdown,
      topConversations: enrichTopConversationTitles(
        agg.topConversations,
        snap.sessions?.conversations,
        tbGetSnapSummaryIndex(snap)
      ),
      topWorkspaces: enrichTopWorkspaces(
        agg.topWorkspaces,
        snap.sessions?.conversations,
        tbGetSnapSummaryIndex(snap)
      ),
    },
    modelBreakdown: agg.modelBreakdown,
  };
}

function tryBuildConsumptionPresetsPayload(requestedConvId, filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap) return null;
  const bundle = aggregateConsumptionPresetBundle({
    ...consumptionContextForConversation(snap, requestedConvId),
    endpoint,
  });
  const summaryIndex = tbGetSnapSummaryIndex(snap);
  const enrichedRanges = {};
  for (const [rangeKey, entry] of Object.entries(bundle.ranges || {})) {
    enrichedRanges[rangeKey] = {
      ...entry,
      topConversations: enrichTopConversationTitles(
        entry?.topConversations,
        snap.sessions?.conversations,
        summaryIndex
      ),
      topWorkspaces: enrichTopWorkspaces(
        entry?.topWorkspaces,
        snap.sessions?.conversations,
        summaryIndex
      ),
    };
  }
  return {
    scope: 'consumption-presets',
    timestamp: new Date().toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    usageRevision: bundle.usageRevision,
    ranges: enrichedRanges,
  };
}

export function buildCliStatusSnapshot(finalPayload, updatedAtMs = Date.now()) {
  const ac = finalPayload?.activeConversation || {};
  const capSource = ac.aggregated || ac;
  const {
    latestTokPerSec = ac.latestTokPerSec ?? null,
    lastKnownTokPerSec = ac.lastKnownTokPerSec ?? null,
  } = capSource;
  const ctx = ac.context || {};
  const limitTok = Number(ctx.compactionLimitTokens || ctx.limitTokens || 256000);
  const totalTok = Number(ctx.totalTokens || 0);
  const usedPctVal =
    limitTok > 0 ? Math.min(100, +((totalTok / limitTok) * 100).toFixed(1)) : 0;

  const runningList = Array.isArray(finalPayload?.runningConversations)
    ? finalPayload.runningConversations
    : [];
  const activeSteps = Array.isArray(ac.recentSteps) ? ac.recentSteps : [];
  let sessionAnomalyCount = 0;
  let latestAnomaly = null;
  for (let i = 0; i < activeSteps.length; i += 1) {
    const a = activeSteps[i]?.anomaly;
    if (a && Number(a.count) > 0) {
      sessionAnomalyCount += Number(a.count);
    }
  }
  const lastStepAnomaly = activeSteps.length > 0 ? activeSteps[activeSteps.length - 1]?.anomaly : null;
  if (lastStepAnomaly && Number(lastStepAnomaly.count) > 0) {
    latestAnomaly = {
      primaryKind: String(lastStepAnomaly.primaryKind || 'error'),
      count: Number(lastStepAnomaly.count),
      severity: lastStepAnomaly.severity === 'danger' ? 'danger' : 'warn',
      totalDelaySec: Number(lastStepAnomaly.totalDelaySec || 0),
    };
  }

  const waitingCascadeIds = runningList
    .filter(
      (item) =>
        item?.mainActivity?.phase === 'waiting' ||
        (Array.isArray(item?.subagents) &&
          item.subagents.some((sub) => sub?.isRunning && sub?.liveActivity?.phase === 'waiting'))
    )
    .map((item) => String(item?.cascadeId || '').toLowerCase())
    .filter(Boolean);

  return {
    updatedAtMs,
    runningCount: runningList.length,
    runningSubCount: runningList.reduce(
      (acc, item) => acc + Number(item?.runningSubagentCount || 0),
      0
    ),
    hasWaiting: waitingCascadeIds.length > 0,
    waitingCascadeIds,
    activeConversation: {
      cascadeId: ac.cascadeId || '',
      isRunning: Boolean(capSource.isRunning || ac.isRunning),
      stepCount: Number(capSource.stepCount ?? ac.stepCount ?? 0),
      usedPct: usedPctVal,
      latestTokPerSec,
      lastKnownTokPerSec,
      avgTokPerSec: capSource.avgTokPerSec ?? ac.avgTokPerSec ?? null,
      latestTtftSec: capSource.latestTtftSec ?? ac.latestTtftSec ?? null,
      lastKnownTtftSec: capSource.lastKnownTtftSec ?? ac.lastKnownTtftSec ?? null,
      latestStepCostUsd: capSource.latestStepCostUsd ?? ac.latestStepCostUsd ?? null,
      sessionCostUsd: capSource.sessionCostUsd ?? ac.sessionCostUsd ?? null,
      latestCacheHitPct: capSource.latestCacheHitPct ?? ac.latestCacheHitPct ?? null,
      latestPromptTokens: Number(capSource.latestPromptTokens ?? ac.latestPromptTokens ?? 0),
      totalTokens: Number(capSource.totalTokens ?? ac.totalTokens ?? 0),
      ...(latestAnomaly ? { latestAnomaly } : {}),
      ...(sessionAnomalyCount > 0 ? { sessionAnomalyCount } : {}),
    },
  };
}

/**
 * 带并发请求合并（In-Flight Deduplication）的遥测载荷构建入口。
 *
 * @param {string} requestedConvId
 * @param {boolean} [forceRefresh=false]
 * @param {{ range?: string, startMs?: number, endMs?: number, scope?: string }} [filterOpts={}]
 * @returns {Promise<object>}
 */
export function buildTelemetryPayload(
  requestedConvId,
  forceRefresh = false,
  filterOpts = {}
) {
  const endpointKey = filterOpts?.endpoint?.isRemote
    ? String(filterOpts.endpoint.id || 'remote')
    : LOCAL_ENDPOINT_ID;
  if (!forceRefresh) {
    if (filterOpts?.scope === 'conversation') {
      const convPayload = tryBuildFastConversationPayload(requestedConvId, filterOpts);
      if (convPayload) {
        return Promise.resolve(convPayload);
      }
    }
    if (filterOpts?.scope === 'consumption-presets') {
      const presetsPayload = tryBuildConsumptionPresetsPayload(requestedConvId, filterOpts);
      if (presetsPayload) {
        return Promise.resolve(presetsPayload);
      }
      const key = `${endpointKey}::${requestedConvId || '__auto__'}::presets-cold`;
      if (inFlightRequests.has(key)) {
        return inFlightRequests.get(key);
      }
      const coldFilterOpts = filterOpts?.endpoint
        ? { range: 'today', endpoint: filterOpts.endpoint }
        : { range: 'today' };
      const p = buildTelemetryPayloadInternal(requestedConvId, false, coldFilterOpts)
        .then(() => tryBuildConsumptionPresetsPayload(requestedConvId, filterOpts))
        .finally(() => {
          inFlightRequests.delete(key);
        });
      inFlightRequests.set(key, p);
      return p;
    }
    if (filterOpts?.scope === 'consumption') {
      const litePayload = tryBuildFastConsumptionPayload(requestedConvId, filterOpts);
      if (litePayload) {
        return Promise.resolve(litePayload);
      }
    }
  }
  const rangeSig = `${filterOpts.range || 'all'}:${filterOpts.startMs || 0}:${filterOpts.endMs || 0}`;
  const key = `${endpointKey}::${requestedConvId || '__auto__'}::${forceRefresh ? 'force' : 'normal'}::${rangeSig}`;
  if (inFlightRequests.has(key)) {
    return inFlightRequests.get(key);
  }
  const p = buildTelemetryPayloadInternal(requestedConvId, forceRefresh, filterOpts).finally(
    () => {
      inFlightRequests.delete(key);
    }
  );
  inFlightRequests.set(key, p);
  return p;
}
