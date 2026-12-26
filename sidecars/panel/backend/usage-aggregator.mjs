/**
 * @fileoverview 多时间窗口解析、用量桶累加、趋势序列与分模型/分来源聚合引擎。
 *
 * 负责将内存缓存 (`trajectoryCache`) 与外部深层统计缓存 (`loadExternalDeepStatsCache`)
 * 中的所有步骤按预设窗口（`today`, `24h`, `7d`, `14d`, `30d`, `all`）与当前选定窗口
 * 进行去重遍历聚合，输出前端消费分析与模型明细所需的完整统计结构。
 */

import { isDeepStrictEqual } from 'node:util';
import { stripShortEffortSuffix } from '../shared/model-name-normalization.mjs';
import { decodeWorkspaceFileUriToPath } from '../shared/workspace-uri.mjs';
import {
  MEASUREMENT_VERSION,
  parseIsoMs,
  speedMetric,
} from '../trajectory-metrics.mjs';
import { roundMetric } from './config.mjs';
import { getEndpointCacheStore } from './endpoint-registry.mjs';
import { loadExternalDeepStatsCache } from './local-scanner.mjs';
import {
  computeStepCost,
  formatUpstreamModelId,
  resolveStepPricing,
} from './model-pricing.mjs';

/** @typedef {ReturnType<import('./model-pricing.mjs').createStepModelResolver>} StepModelResolver */

function safeTok(val) {
  if (typeof val === 'number') {
    return val > 0 && Number.isFinite(val) ? Math.floor(val) : 0;
  }
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 获取本地当日 00:00:00.000 的毫秒时间戳。
 *
 * @param {Date|number} [now=new Date()]
 * @returns {number}
 */
function getStartOfLocalDayMs(now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function getStartOfLocalOffsetDaysMs(nowMs, offsetDays) {
  const d = new Date(nowMs);
  d.setDate(d.getDate() - offsetDays);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 获取本地本周一 00:00:00.000 的毫秒时间戳。
 *
 * @param {Date|number} [now=new Date()]
 * @returns {number}
 */
function getStartOfCurrentWeekMs(now = new Date()) {
  const d = new Date(now);
  const day = d.getDay(); // 0 = Sun, 1 = Mon
  const diffToMon = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diffToMon);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 根据时间范围键名 (`rangeKey`) 解析起止毫秒时间戳。
 *
 * @param {string} [rangeKey='all']
 * @param {number} [customStartMs=0]
 * @param {number} [customEndMs=0]
 * @param {number} [nowMs=Date.now()]
 * @returns {{ key: string, label: string, startMs: number, endMs: number }}
 */
function resolveTimeWindow(
  rangeKey = 'all',
  customStartMs = 0,
  customEndMs = 0,
  nowMs = Date.now()
) {
  const now = new Date(nowMs);
  switch (rangeKey) {
    case '5h':
      return {
        key: '5h',
        label: '近 5 小时',
        startMs: nowMs - 5 * 3600 * 1000,
        endMs: nowMs,
      };
    case 'today':
      return { key: 'today', label: '今日', startMs: getStartOfLocalDayMs(now), endMs: nowMs };
    case '24h':
      return { key: '24h', label: '近 24 小时', startMs: nowMs - 24 * 3600 * 1000, endMs: nowMs };
    case 'cycle':
    case 'week':
      return {
        key: 'week',
        label: '本周',
        startMs: getStartOfCurrentWeekMs(now),
        endMs: nowMs,
      };
    case '7d':
      return {
        key: '7d',
        label: '近 7 天',
        startMs: getStartOfLocalOffsetDaysMs(nowMs, 6),
        endMs: nowMs,
      };
    case '14d':
      return {
        key: '14d',
        label: '近 14 天',
        startMs: getStartOfLocalOffsetDaysMs(nowMs, 13),
        endMs: nowMs,
      };
    case '30d':
      return {
        key: '30d',
        label: '近 30 天',
        startMs: getStartOfLocalOffsetDaysMs(nowMs, 29),
        endMs: nowMs,
      };
    case 'custom': {
      const s = Number(customStartMs) > 0 ? Number(customStartMs) : 0;
      const e = Number(customEndMs) > 0 ? Number(customEndMs) : nowMs;
      return {
        key: 'custom',
        label: '自定义时段',
        startMs: Math.min(s, e),
        endMs: Math.max(s, e),
      };
    }
    case 'all':
    default:
      return { key: 'all', label: '全部时间', startMs: 0, endMs: Infinity };
  }
}

const LOCAL_TIMEZONE_TTL_MS = 30_000;
let cachedLocalTimeZone = '';
let cachedLocalTimeZoneAtMs = 0;

function resolveCachedLocalTimeZone() {
  const nowMs = Date.now();
  if (cachedLocalTimeZone && nowMs - cachedLocalTimeZoneAtMs < LOCAL_TIMEZONE_TTL_MS) {
    return cachedLocalTimeZone;
  }
  cachedLocalTimeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  cachedLocalTimeZoneAtMs = nowMs;
  return cachedLocalTimeZone;
}

const MAX_WORKSPACE_BUCKET_MEMO = 2048;
const uaWorkspaceBucketMemo = new Map();
const uaFormattedUpstreamMemo = new WeakMap();

function uaFormatUpstreamCached(rawUpstream, mInfo) {
  const key = rawUpstream || '';
  if (!mInfo || typeof mInfo !== 'object') {
    return formatUpstreamModelId(key, mInfo);
  }
  let inner = uaFormattedUpstreamMemo.get(mInfo);
  if (!inner) {
    inner = new Map();
    uaFormattedUpstreamMemo.set(mInfo, inner);
  }
  const hit = inner.get(key);
  if (hit !== undefined) return hit;
  const formatted = formatUpstreamModelId(key, mInfo);
  if (inner.size < 64) inner.set(key, formatted);
  return formatted;
}

function uaResolveEffectivePricing(pricing, step) {
  if (!pricing || typeof pricing !== 'object') return null;
  const phases = pricing.phases;
  if (!Array.isArray(phases) || phases.length === 0) return pricing;
  let stepMs = 0;
  const direct = Number(step?.createdAtMs);
  if (Number.isFinite(direct) && direct > 0) {
    stepMs = direct;
  } else if (typeof step?.createdAt === 'string' && step.createdAt.trim()) {
    stepMs = parseIsoMs(step.createdAt.trim()) || 0;
  }
  if (stepMs <= 0) return pricing;
  const baseEntry = pricing._basePricing || pricing;
  const basePhases = baseEntry.phases;
  if (!Array.isArray(basePhases) || basePhases.length === 0) return pricing;
  for (let i = 0; i < basePhases.length; i++) {
    const ph = basePhases[i];
    if (!ph || typeof ph !== 'object') continue;
    const fromMs = Number.isFinite(ph.fromMs)
      ? ph.fromMs
      : typeof ph.from === 'string' && ph.from.trim()
        ? parseIsoMs(ph.from.trim()) || -Infinity
        : -Infinity;
    const untilMs = Number.isFinite(ph.untilMs)
      ? ph.untilMs
      : typeof ph.until === 'string' && ph.until.trim()
        ? parseIsoMs(ph.until.trim()) || Infinity
        : Infinity;
    if (stepMs >= fromMs && stepMs < untilMs) {
      return ph;
    }
  }
  return baseEntry;
}

function uaQuickSelect(arr, k) {
  let left = 0;
  let right = arr.length - 1;
  while (left < right) {
    if (right - left <= 16) {
      for (let i = left + 1; i <= right; i++) {
        const v = arr[i];
        let j = i - 1;
        while (j >= left && arr[j] > v) {
          arr[j + 1] = arr[j];
          j--;
        }
        arr[j + 1] = v;
      }
      return arr[k];
    }
    const mid = (left + right) >>> 1;
    const a = arr[left];
    const b = arr[mid];
    const c = arr[right];
    let pivot = b;
    if ((a <= b && b <= c) || (c <= b && b <= a)) pivot = b;
    else if ((b <= a && a <= c) || (c <= a && a <= b)) pivot = a;
    else pivot = c;

    let lt = left;
    let i = left;
    let gt = right;
    while (i <= gt) {
      const v = arr[i];
      if (v < pivot) {
        arr[i] = arr[lt];
        arr[lt] = v;
        lt++;
        i++;
      } else if (v > pivot) {
        arr[i] = arr[gt];
        arr[gt] = v;
        gt--;
      } else {
        i++;
      }
    }
    if (k < lt) right = lt - 1;
    else if (k > gt) left = gt + 1;
    else return pivot;
  }
  return arr[k];
}

function uaMedianSpeedExact(rates) {
  const len = rates.length;
  if (len === 0) return null;
  if (len === 1) return rates[0];
  if (len === 2) return (rates[0] + rates[1]) / 2;
  const mid = len >> 1;
  const upper = uaQuickSelect(rates, mid);
  if ((len & 1) === 1) return upper;
  let lower = rates[0];
  for (let i = 1; i < mid; i++) {
    if (rates[i] > lower) lower = rates[i];
  }
  return (lower + upper) / 2;
}

function uaFlattenNumberChunks(chunks) {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
  const out = new Array(total);
  let pos = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    for (let j = 0; j < c.length; j++) out[pos++] = c[j];
  }
  return out;
}

const _uaStepSpeedTtftScratch = {
  speedMetric: null,
  speedRate: null,
  isTtftValid: false,
  nativeTtftSec: 0,
};

function uaComputeStepSpeedAndTtft(st) {
  if (!st || st.isCompactionStep || st.isImageGenStep) {
    _uaStepSpeedTtftScratch.speedMetric = null;
    _uaStepSpeedTtftScratch.speedRate = null;
    _uaStepSpeedTtftScratch.isTtftValid = false;
    _uaStepSpeedTtftScratch.nativeTtftSec = 0;
    return _uaStepSpeedTtftScratch;
  }
  const sm = speedMetric(st);
  const speedRate = sm.eligible && Number.isFinite(sm.value) ? sm.value : null;
  const isTtftValid = Boolean(
    st.measurementVersion === MEASUREMENT_VERSION &&
      st.isComplete &&
      Number.isFinite(st.totalDurationSec) &&
      Number.isFinite(st.nativeTtftSec) &&
      st.nativeTtftSec >= 0 &&
      st.nativeTtftSec <= st.totalDurationSec + 0.01
  );
  _uaStepSpeedTtftScratch.speedMetric = sm;
  _uaStepSpeedTtftScratch.speedRate = speedRate;
  _uaStepSpeedTtftScratch.isTtftValid = isTtftValid;
  _uaStepSpeedTtftScratch.nativeTtftSec = isTtftValid ? st.nativeTtftSec : 0;
  return _uaStepSpeedTtftScratch;
}

function uaSpeedRateForStep(st) {
  if (!st || st.isCompactionStep || st.isImageGenStep) return null;
  const metric = speedMetric(st);
  return metric.eligible && Number.isFinite(metric.value) ? metric.value : null;
}

function uaCreateTrendStepCollector() {
  return {
    isTrendCollector: true,
    nums: [],
    meta: [],
  };
}

function uaPushTrendStep(collector, tMs, inTok, cacheTok, outTok, thinkTok, respTok, costUsd, unpricedCalls, mInfo, fmtResp) {
  collector.nums.push(tMs, inTok, cacheTok, outTok, thinkTok, respTok, costUsd, unpricedCalls);
  collector.meta.push(mInfo, fmtResp);
}

function uaComputeStepCostFast(step, pricing, inTok, cacheTok, outTok) {
  if (!pricing) return null;
  const effective = uaResolveEffectivePricing(pricing, step);
  if (!effective) return null;
  const baseEntry = pricing._basePricing || pricing;
  const imgOut = effective.imageOutput ?? baseEntry.imageOutput;
  const outRate =
    step?.isImageGenStep && typeof imgOut === 'number' && Number.isFinite(imgOut) && imgOut > 0
      ? imgOut
      : effective.output;
  return (
    (inTok / 1_000_000) * effective.input +
    (cacheTok / 1_000_000) * effective.cache +
    (outTok / 1_000_000) * outRate
  );
}

/**
 * 创建一个空的用量统计累加桶。
 */
function createUsageBucket() {
  return {
    calls: 0,
    conversationsSet: new Set(),
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    responseTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    unpricedCalls: 0,
    savedCostUsd: 0,
    speedRates: [],
  };
}

/**
 * 将单个模型步骤的 Token 与成本累加至目标统计桶。
 *
 * @param {ReturnType<typeof createUsageBucket>} bucket
 * @param {number} inTok
 * @param {number} cacheTok
 * @param {number} outTok
 * @param {number} thinkTok
 * @param {number} respTok
 * @param {number} stepTotalTokens
 * @param {number} resolvedCost
 * @param {number} savedCost
 * @param {number} unpriced
 * @param {number|null} speedRate
 */
function accumulateStepScalarsIntoBucket(
  bucket,
  inTok,
  cacheTok,
  outTok,
  thinkTok,
  respTok,
  stepTotalTokens,
  resolvedCost,
  savedCost,
  unpriced,
  speedRate
) {
  if (unpriced) bucket.unpricedCalls += 1;
  bucket.calls += 1;
  bucket.inputTokens += inTok;
  bucket.cacheReadTokens += cacheTok;
  bucket.outputTokens += outTok;
  bucket.thinkingTokens += thinkTok;
  bucket.responseTokens += respTok;
  bucket.totalTokens += stepTotalTokens;
  bucket.costUsd += resolvedCost;
  bucket.savedCostUsd += savedCost;
  if (speedRate !== null) {
    bucket.speedRates.push(speedRate);
  }
}

/**
 * 将累加完成的用量桶定型为可序列化的前端统计结构（计算缓存命中率并舍入金额）。
 *
 * @param {ReturnType<typeof createUsageBucket>} bucket
 */
function finalizeUsageBucket(bucket) {
  const promptTokens = bucket.inputTokens + bucket.cacheReadTokens;
  const cacheHitPct =
    promptTokens > 0 ? +((bucket.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0;
  return {
    calls: bucket.calls,
    conversationsCount: bucket.conversationsSet.size,
    inputTokens: bucket.inputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    outputTokens: bucket.outputTokens,
    thinkingTokens: bucket.thinkingTokens,
    responseTokens: bucket.responseTokens,
    totalTokens: bucket.totalTokens,
    costUsd: +bucket.costUsd.toFixed(2),
    unpricedCalls: bucket.unpricedCalls || 0,
    savedCostUsd: +bucket.savedCostUsd.toFixed(2),
    cacheHitPct,
    avgTokPerSec: roundMetric(uaMedianSpeedExact(bucket.speedRates)),
  };
}

/**
 * 将单步统计数据累加至按模型分组的映射表中（供单代理、主+子汇总与全局时间范围共用）。
 *
 * @param {Map<string, object>} perModelStats
 * @param {object} st
 * @param {object} mInfo
 * @param {number|null} stepCost
 */
function accumulateStepIntoModelMap(
  perModelStats,
  st,
  mInfo,
  stepCost,
  preInTok,
  preCacheTok,
  preOutTok,
  preThinkTok,
  preRespTok,
  preTotalTok,
  preSpeedTtft = null,
  preFormattedResp = null
) {
  const inTok = preInTok !== undefined ? preInTok : safeTok(st?.inputTokens);
  const cacheTok = preCacheTok !== undefined ? preCacheTok : safeTok(st?.cacheReadTokens);
  const outTok = preOutTok !== undefined ? preOutTok : safeTok(st?.outputTokens);
  const thinkTok = preThinkTok !== undefined ? preThinkTok : safeTok(st?.thinkingTokens);
  const respTok =
    preRespTok !== undefined
      ? preRespTok
      : st?.responseTokens !== undefined && st?.responseTokens !== null
        ? safeTok(st.responseTokens)
        : Math.max(0, outTok - thinkTok);
  const stepTotalTokens = preTotalTok !== undefined ? preTotalTok : inTok + cacheTok + outTok;
  const unpriced = stepCost === null ? 1 : 0;
  const modelGroupKey = mInfo.baseLabel || mInfo.label;

  let agg = perModelStats.get(modelGroupKey);
  if (!agg) {
    agg = {
      label: modelGroupKey,
      shortName: mInfo.shortName,
      shortNameMixed: false,
      fallbackModelId:
        mInfo.modelId && mInfo.modelId !== 'unknown'
          ? uaFormatUpstreamCached(mInfo.modelId, mInfo)
          : '',
      upstreamModelCounts: new Map(),
      family: mInfo.family,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      responseTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      ttftSumSec: 0,
      ttftSampleCount: 0,
      speedTokens: 0,
      speedSeconds: 0,
      speedSampleCount: 0,
      speedExcludedCount: 0,
      speedExcludedReasons: {},
      speedRates: [],
      anomalySteps: 0,
      anomalyCount: 0,
      anomalyDangerCount: 0,
      anomalyTotalDelaySec: 0,
      anomalyByKind: {},
    };
    perModelStats.set(modelGroupKey, agg);
  }
  if (mInfo.shortName && agg.shortName && mInfo.shortName !== agg.shortName) {
    agg.shortNameMixed = true;
    agg.shortName = stripShortEffortSuffix(agg.shortName);
  }
  if (st.responseModel) {
    const formattedResp =
      preFormattedResp !== null ? preFormattedResp : uaFormatUpstreamCached(st.responseModel, mInfo);
    agg.upstreamModelCounts.set(
      formattedResp,
      (agg.upstreamModelCounts.get(formattedResp) || 0) + 1
    );
  }
  const speedTtft = preSpeedTtft || uaComputeStepSpeedAndTtft(st);
  if (speedTtft.speedMetric) {
    const metric = speedTtft.speedMetric;
    if (metric.eligible) {
      agg.speedTokens += metric.tokens;
      agg.speedSeconds += metric.seconds;
      agg.speedSampleCount += 1;
      agg.speedRates.push(metric.value);
    } else {
      agg.speedExcludedCount += 1;
      agg.speedExcludedReasons[metric.reason] =
        (agg.speedExcludedReasons[metric.reason] || 0) + 1;
    }
  }
  if (speedTtft.isTtftValid) {
    agg.ttftSumSec += speedTtft.nativeTtftSec;
    agg.ttftSampleCount += 1;
  }

  if (st?.anomaly && Number(st.anomaly.count) > 0) {
    agg.anomalySteps += 1;
    agg.anomalyCount += Number(st.anomaly.count);
    if (st.anomaly.severity === 'danger') {
      agg.anomalyDangerCount += 1;
    }
    if (Number(st.anomaly.totalDelaySec) > 0) {
      agg.anomalyTotalDelaySec += Number(st.anomaly.totalDelaySec);
    }
    if (st.anomaly.kinds && typeof st.anomaly.kinds === 'object') {
      for (const [k, v] of Object.entries(st.anomaly.kinds)) {
        const cnt = Number(v || 0);
        if (cnt > 0) {
          agg.anomalyByKind[k] = (agg.anomalyByKind[k] || 0) + cnt;
        }
      }
    } else if (st.anomaly.primaryKind) {
      agg.anomalyByKind[st.anomaly.primaryKind] =
        (agg.anomalyByKind[st.anomaly.primaryKind] || 0) + Number(st.anomaly.count);
    }
  }

  agg.calls += 1;
  agg.inputTokens += inTok;
  agg.cacheReadTokens += cacheTok;
  agg.outputTokens += outTok;
  agg.thinkingTokens += thinkTok;
  agg.responseTokens += respTok;
  agg.totalTokens += stepTotalTokens;
  agg.costUsd += Number.isFinite(stepCost) ? stepCost : 0;
  agg.unpricedCalls = (agg.unpricedCalls || 0) + unpriced;
}

/**
 * 将按模型分组的统计映射表定型并排序为前端可渲染数组。
 *
 * @param {Map<string, object>} perModelStats
 * @returns {object[]}
 */
const UA_SPEED_HIST_LOG = Math.log(1.02);

function uaFinishSpeedWithBins(tokens, seconds, sampleCount, excludedCount, excludedReasons, rates) {
  const rateBins = {};
  for (let i = 0; i < rates.length; i++) {
    const bin = Math.max(0, Math.floor(Math.log(rates[i]) / UA_SPEED_HIST_LOG) + 400);
    rateBins[bin] = (rateBins[bin] || 0) + 1;
  }
  return {
    tokens,
    seconds,
    sampleCount,
    excludedCount,
    excludedReasons: { ...(excludedReasons || {}) },
    avgTokPerSec: uaMedianSpeedExact(rates),
    rateBins,
  };
}

function finalizeModelBreakdownMap(perModelStats) {
  return Array.from(perModelStats.values())
    .sort((a, b) => b.calls - a.calls || String(a.label).localeCompare(String(b.label)))
    .map(
      ({
        speedTokens,
        speedSeconds,
        speedSampleCount,
        speedExcludedCount,
        speedExcludedReasons,
        speedRates,
        upstreamModelCounts,
        fallbackModelId,
        shortNameMixed: _shortNameMixed,
        ttftSumSec,
        ttftSampleCount,
        anomalySteps,
        anomalyCount,
        anomalyDangerCount,
        anomalyTotalDelaySec,
        anomalyByKind,
        ...m
      }) => {
        const sortedUpstream = Array.from((upstreamModelCounts || new Map()).entries())
          .sort((a, b) => b[1] - a[1])
          .map(([name]) => name);
        const primaryUpstream =
          sortedUpstream.length > 0 ? sortedUpstream[0] : fallbackModelId || m.shortName || m.label;
        const finishedSpeed = uaFinishSpeedWithBins(
          speedTokens,
          speedSeconds,
          speedSampleCount,
          speedExcludedCount,
          speedExcludedReasons,
          speedRates
        );
        const promptTokens = m.inputTokens + m.cacheReadTokens;
        const cacheHitPct =
          promptTokens > 0 ? +((m.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0;
        const avgTtftSec =
          ttftSampleCount > 0 ? roundMetric(ttftSumSec / ttftSampleCount) : null;
        const hasAnomalies = Number(anomalyCount || 0) > 0;
        return {
          ...m,
          upstreamName: primaryUpstream,
          upstreamModels: sortedUpstream,
          costUsd: +m.costUsd.toFixed(6),
          cacheHitPct,
          avgTtftSec,
          ttftSampleCount,
          avgTokPerSec: roundMetric(finishedSpeed.avgTokPerSec),
          speedSummary: finishedSpeed,
          ...(hasAnomalies
            ? {
                anomalySteps: Number(anomalySteps || 0),
                anomalyCount: Number(anomalyCount || 0),
                anomalyDangerCount: Number(anomalyDangerCount || 0),
                anomalyTotalDelaySec: +(Number(anomalyTotalDelaySec || 0)).toFixed(1),
                anomalyByKind: { ...(anomalyByKind || {}) },
              }
            : {}),
        };
      }
    );
}

/**
 * 针对给定步骤数组构建按模型聚合的统计列表（供单代理、主+子汇总及全局时间范围复用）。
 *
 * @param {object[]} [steps=[]]
 * @param {StepModelResolver} resolveStepModel
 * @returns {object[]}
 */
export function buildScopedModelBreakdown(steps, resolveStepModel) {
  const perModelStats = new Map();
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!st || typeof st !== 'object') continue;
    const mInfo = resolveStepModel(st);
    const inTok = safeTok(st.inputTokens);
    const cacheTok = safeTok(st.cacheReadTokens);
    const outTok = safeTok(st.outputTokens);
    const thinkTok = safeTok(st.thinkingTokens);
    const respTok =
      st.responseTokens !== undefined && st.responseTokens !== null
        ? safeTok(st.responseTokens)
        : Math.max(0, outTok - thinkTok);
    const stepCost = uaComputeStepCostFast(st, mInfo.pricing, inTok, cacheTok, outTok);
    accumulateStepIntoModelMap(
      perModelStats,
      st,
      mInfo,
      stepCost,
      inTok,
      cacheTok,
      outTok,
      thinkTok,
      respTok,
      inTok + cacheTok + outTok
    );
  }
  return finalizeModelBreakdownMap(perModelStats);
}

const MAX_USAGE_SNAPSHOT_ENDPOINTS = 8;
const lastUsageSnapshotsByEndpoint = new Map();
let usageSnapshotRevisionSeq = 0;
const stepsTimeBoundsCache = new WeakMap();
const MAX_TREND_TIMESTAMP_MS = 8_640_000_000_000_000;
export const CONSUMPTION_PRESET_RANGE_KEYS = ['today', '24h', '7d', '14d', '30d', 'all'];
const USAGE_SOURCE_LABELS = {
  standalone: 'Antigravity App',
  ide: 'Antigravity IDE',
  cli: 'Antigravity CLI',
  ssh: 'Antigravity SSH',
};

export function clearUsageAggregatorMemo(endpointId = null) {
  if (endpointId) {
    lastUsageSnapshotsByEndpoint.delete(String(endpointId));
  } else {
    lastUsageSnapshotsByEndpoint.clear();
  }
  usageSnapshotRevisionSeq += 1;
}

function getStepsTimeBounds(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { minMs: Infinity, maxMs: 0 };
  }
  const cached = stepsTimeBoundsCache.get(steps);
  if (cached) return cached;
  let minMs = Infinity;
  let maxMs = 0;
  for (let i = 0; i < steps.length; i++) {
    const tMs = Number(steps[i]?.createdAtMs);
    if (tMs > 0) {
      if (tMs < minMs) minMs = tMs;
      if (tMs > maxMs) maxMs = tMs;
    }
  }
  const bounds = { minMs, maxMs };
  stepsTimeBoundsCache.set(steps, bounds);
  return bounds;
}

function collectUsageEntriesToAggregate(familySet, endpoint = null) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const cacheStore = getEndpointCacheStore(endpoint);
  const externalConvos = isRemote ? new Map() : loadExternalDeepStatsCache();

  // 构建大小写归一化的内存缓存与跨端深层缓存索引，彻底杜绝 `${appSource}:${cascadeId}` 键不匹配导致的双倍重复计费
  const allLiveByLower = new Map();
  for (const [rawId, entry] of cacheStore.listCachedTrajectoryEntries()) {
    const cidLower = String(rawId || '').toLowerCase();
    if (!cidLower || !entry || typeof entry !== 'object') continue;
    const prev = allLiveByLower.get(cidLower);
    if (!prev || (entry.steps?.length || 0) > (prev.steps?.length || 0)) {
      allLiveByLower.set(cidLower, entry);
    }
  }

  const externalByCid = new Map();
  for (const ext of externalConvos.values()) {
    const extCidLower = String(ext?.cascadeId || '').toLowerCase();
    if (!extCidLower) continue;
    const prevExt = externalByCid.get(extCidLower);
    if (!prevExt || (ext.steps?.length || 0) > (prevExt.steps?.length || 0)) {
      externalByCid.set(extCidLower, ext);
    }
  }

  const allEntriesToAggregate = [];

  for (const [cidLower, entry] of allLiveByLower.entries()) {
    const extMatch = externalByCid.get(cidLower);
    // A fetched trajectory (RPC or SQLite) is authoritative even when Undo removes steps;
    // partial offline transcript fallbacks still defer to a fuller external deep-stats snapshot.
    const isPartialOfflineFallback = Boolean(
      entry.offlineTranscriptFallback && !entry.offlineSqliteTelemetry
    );
    const hasAuthoritativeLive =
      !isPartialOfflineFallback &&
      (entry.steps?.length > 0 || entry.contextLimitTelemetry === true);
    if (!hasAuthoritativeLive && (extMatch?.steps?.length || 0) > (entry.steps?.length || 0)) {
      continue;
    }
    externalByCid.delete(cidLower);
    const groupCascadeId = String(
      entry?.rootConversationId || entry?.parentConversationId || cidLower
    ).toLowerCase();
    const rootLive = allLiveByLower.get(groupCascadeId);
    const entryTitle = String(
      rootLive?.title || entry?.title || extMatch?.title || ''
    ).trim();
    const entryWorkspaceUri = String(
      rootLive?.workspaceUri || entry?.workspaceUri || extMatch?.workspaceUri || ''
    ).trim();
    allEntriesToAggregate.push({
      cascadeId: groupCascadeId,
      title: entryTitle,
      appSource: isRemote ? 'ssh' : entry?.appSource || 'standalone',
      workspaceUri: entryWorkspaceUri,
      steps: entry?.steps || [],
      isCurrentConv: familySet.has(cidLower),
    });
  }

  for (const [extCidLower, ext] of externalByCid.entries()) {
    const liveEntry = allLiveByLower.get(extCidLower);
    allEntriesToAggregate.push({
      cascadeId: extCidLower,
      title: String(ext.title || liveEntry?.title || '').trim(),
      appSource: ext.appSource || 'ide',
      workspaceUri: String(ext.workspaceUri || liveEntry?.workspaceUri || '').trim(),
      steps: ext.steps || [],
      isCurrentConv: familySet.has(extCidLower),
    });
  }

  return allEntriesToAggregate;
}

const MAX_TOP_CONVERSATIONS_LIMIT = 10;
const MAX_TOP_WORKSPACES_LIMIT = 12;
const UNBOUND_WORKSPACE_KEY = '__unbound__';

/**
 * 将 `file://` URI 或本地文件系统路径归一化为稳定的工作区聚合键、项目短名及可读路径。
 *
 * @param {string} rawUri
 * @returns {{ workspaceKey: string, label: string, workspacePath: string }|null}
 */
export function normalizeWorkspaceBucket(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri) return null;
  const hit = uaWorkspaceBucketMemo.get(rawUri);
  if (hit !== undefined) return hit;
  const decoded = decodeWorkspaceFileUriToPath(rawUri).replace(/^\/+(?=[a-z]:(?:\/|$))/i, '');
  let result = null;
  if (decoded) {
    const parts = decoded.split('/').filter(Boolean);
    const label = parts.length > 0 ? parts[parts.length - 1] : decoded;
    result = {
      workspaceKey: /^(?:[a-z]:(?:\/|$)|\/\/)/i.test(decoded) ? decoded.toLowerCase() : decoded,
      label,
      workspacePath: decoded,
    };
  }
  if (uaWorkspaceBucketMemo.size >= MAX_WORKSPACE_BUCKET_MEMO) {
    const oldestKey = uaWorkspaceBucketMemo.keys().next().value;
    if (oldestKey !== undefined) uaWorkspaceBucketMemo.delete(oldestKey);
  }
  uaWorkspaceBucketMemo.set(rawUri, result);
  return result;
}

function accumulateEntryScalarsIntoSourceMap(
  perSourceMap,
  srcKey,
  srcName,
  calls,
  inTok,
  cacheTok,
  respTok,
  thinkTok,
  totalTok,
  costUsd,
  unpricedCalls
) {
  let source = perSourceMap.get(srcKey);
  if (!source) {
    source = {
      name: srcName,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
    };
    perSourceMap.set(srcKey, source);
  }
  source.calls += calls;
  source.inputTokens += inTok;
  source.cacheReadTokens += cacheTok;
  source.responseTokens += respTok;
  source.thinkingTokens += thinkTok;
  source.totalTokens += totalTok;
  source.costUsd += costUsd;
  source.unpricedCalls += unpricedCalls;
}

function finalizeSourcesBreakdown(perSourceMap) {
  return Array.from(perSourceMap.values())
    .filter((s) => s.totalTokens > 0 || s.calls > 0)
    .map((s) => ({ ...s, costUsd: +s.costUsd.toFixed(2) }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);
}

function accumulateEntryScalarsIntoWorkspaceMap(
  perWorkspaceMap,
  norm,
  cid,
  calls,
  inTok,
  cacheTok,
  respTok,
  thinkTok,
  totalTok,
  costUsd,
  unpricedCalls,
  maxTs
) {
  const key = norm ? norm.workspaceKey : UNBOUND_WORKSPACE_KEY;
  let acc = perWorkspaceMap.get(key);
  if (!acc) {
    acc = {
      workspaceKey: key,
      label: norm ? norm.label : '',
      workspacePath: norm ? norm.workspacePath : '',
      isUnbound: !norm,
      sessionIds: new Set(),
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      lastTimestampMs: 0,
      latestCascadeId: '',
    };
    perWorkspaceMap.set(key, acc);
  }
  if (cid) acc.sessionIds.add(cid);
  acc.calls += calls;
  acc.inputTokens += inTok;
  acc.cacheReadTokens += cacheTok;
  acc.responseTokens += respTok;
  acc.thinkingTokens += thinkTok;
  acc.totalTokens += totalTok;
  acc.costUsd += costUsd;
  acc.unpricedCalls += unpricedCalls;
  if (maxTs >= acc.lastTimestampMs) {
    acc.lastTimestampMs = maxTs;
    if (cid) acc.latestCascadeId = cid;
  }
}

function finalizeTopWorkspacesMap(perWorkspaceMap, maxItems = MAX_TOP_WORKSPACES_LIMIT) {
  let hasRealWorkspace = false;
  for (const w of perWorkspaceMap.values()) {
    if (!w.isUnbound && (w.totalTokens > 0 || w.calls > 0)) {
      hasRealWorkspace = true;
      break;
    }
  }
  if (!hasRealWorkspace) return [];
  return Array.from(perWorkspaceMap.values())
    .filter((w) => w.totalTokens > 0 || w.calls > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems)
    .map((w) => {
      const promptTokens = w.inputTokens + w.cacheReadTokens;
      return {
        workspaceKey: w.workspaceKey,
        label: w.label,
        workspacePath: w.workspacePath,
        isUnbound: w.isUnbound,
        sessionCount: w.sessionIds.size,
        calls: w.calls,
        inputTokens: w.inputTokens,
        cacheReadTokens: w.cacheReadTokens,
        responseTokens: w.responseTokens,
        thinkingTokens: w.thinkingTokens,
        totalTokens: w.totalTokens,
        costUsd: +w.costUsd.toFixed(6),
        unpricedCalls: w.unpricedCalls,
        cacheHitPct: promptTokens > 0 ? +((w.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
        lastTimestampMs: w.lastTimestampMs,
        latestCascadeId: w.latestCascadeId,
      };
    });
}

function accumulateEntryScalarsIntoConversationMap(
  perConvMap,
  entry,
  cid,
  srcKey,
  srcName,
  calls,
  inTok,
  cacheTok,
  respTok,
  thinkTok,
  totalTok,
  costUsd,
  unpricedCalls,
  maxTs
) {
  if (!cid) return;
  let acc = perConvMap.get(cid);
  if (!acc) {
    acc = {
      cascadeId: cid,
      title: String(entry?.title || '').trim(),
      appSource: srcKey,
      sourceName: srcName,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      lastTimestampMs: 0,
    };
    perConvMap.set(cid, acc);
  }
  if (!acc.title && entry?.title) {
    acc.title = String(entry.title).trim();
  }
  acc.calls += calls;
  acc.inputTokens += inTok;
  acc.cacheReadTokens += cacheTok;
  acc.responseTokens += respTok;
  acc.thinkingTokens += thinkTok;
  acc.totalTokens += totalTok;
  acc.costUsd += costUsd;
  acc.unpricedCalls += unpricedCalls;
  if (maxTs > acc.lastTimestampMs) {
    acc.lastTimestampMs = maxTs;
  }
}

function finalizeTopConversationsMap(perConvMap, maxItems = MAX_TOP_CONVERSATIONS_LIMIT) {
  return Array.from(perConvMap.values())
    .filter((c) => c.totalTokens > 0 || c.calls > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || b.calls - a.calls)
    .slice(0, maxItems)
    .map((c) => {
      const promptTokens = c.inputTokens + c.cacheReadTokens;
      return {
        cascadeId: c.cascadeId,
        title: c.title,
        appSource: c.appSource,
        sourceName: c.sourceName,
        calls: c.calls,
        inputTokens: c.inputTokens,
        cacheReadTokens: c.cacheReadTokens,
        responseTokens: c.responseTokens,
        thinkingTokens: c.thinkingTokens,
        totalTokens: c.totalTokens,
        costUsd: +c.costUsd.toFixed(6),
        unpricedCalls: c.unpricedCalls,
        cacheHitPct: promptTokens > 0 ? +((c.cacheReadTokens / promptTokens) * 100).toFixed(1) : 0,
        lastTimestampMs: c.lastTimestampMs,
      };
    });
}

function buildUsageTrendSeries(
  selectedWindow,
  effectiveSelectedWindow,
  selectedWindowSteps,
  nowMs,
  earliestSelectedStepMs,
  latestSelectedStepMs
) {
  const trend = planUsageTrend(
    effectiveSelectedWindow,
    nowMs,
    earliestSelectedStepMs,
    latestSelectedStepMs
  );
  const { start: trendStartMs, end: trendEndMs, hourly: useHourly, stepMs: plannedStepMs } = trend;
  const pad2 = (n) => String(n).padStart(2, '0');
  const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  const trendSeries = [];
  if (useHourly) {
    const firstSlotMs = trend.first;
    const lastSlotMs = trend.last;
    const slotMs = Math.max(60 * 1000, Number(plannedStepMs) || 3600 * 1000);
    const stepMinutes = Math.max(1, Math.round(slotMs / (60 * 1000)));
    const isSubHour = stepMinutes < 60;
    const slotCount = Math.max(1, Math.floor((lastSlotMs - firstSlotMs) / slotMs) + 1);

    const firstD = new Date(firstSlotMs);
    const lastD = new Date(firstSlotMs + (slotCount - 1) * slotMs);
    const isSameDay =
      firstD.getFullYear() === lastD.getFullYear() &&
      firstD.getMonth() === lastD.getMonth() &&
      firstD.getDate() === lastD.getDate();

    for (let idx = 0; idx < slotCount; idx++) {
      const sMs = firstSlotMs + idx * slotMs;
      const eMs = sMs + slotMs;
      const sd = new Date(sMs);
      const ed = new Date(eMs);
      if (Number.isNaN(sd.getTime())) continue;
      const hh = `${pad2(sd.getHours())}:${pad2(sd.getMinutes())}`;
      const endHh = `${pad2(ed.getHours())}:${pad2(ed.getMinutes())}`;
      const dateStr = `${sd.getMonth() + 1}/${pad2(sd.getDate())}`;
      const axisLabel = isSameDay ? hh : `${dateStr} ${hh}`;
      const fullLabel = `${sd.getMonth() + 1}月${sd.getDate()}日 ${hh} - ${endHh}`;
      trendSeries.push({
        index: idx,
        startMs: sMs,
        endMs: eMs,
        granularity: isSubHour ? 'minute' : 'hour',
        ...(isSubHour ? { stepMinutes } : {}),
        label: axisLabel,
        fullLabel,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        costUsd: 0,
        unpricedCalls: 0,
        calls: 0,
      });
    }
  } else {
    const firstDayMs = trend.first;
    const lastDayMs = trend.last;
    const dayStarts = [];
    const cursor = new Date(firstDayMs);
    cursor.setHours(0, 0, 0, 0);
    let safety = 0;
    while (cursor.getTime() <= lastDayMs && safety < 3660) {
      dayStarts.push(cursor.getTime());
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      safety++;
    }
    if (dayStarts.length === 0) {
      const fallbackDay = new Date(firstDayMs);
      fallbackDay.setHours(0, 0, 0, 0);
      dayStarts.push(fallbackDay.getTime());
    }

    const firstYear = new Date(dayStarts[0]).getFullYear();
    const lastYear = new Date(dayStarts[dayStarts.length - 1]).getFullYear();
    const showFullYear = firstYear !== lastYear || dayStarts.length > 90;

    for (let i = 0; i < dayStarts.length; i++) {
      const sMs = dayStarts[i];
      const endCursor = new Date(sMs);
      endCursor.setDate(endCursor.getDate() + 1);
      endCursor.setHours(0, 0, 0, 0);
      const eMs = endCursor.getTime();

      const sd = new Date(sMs);
      const axisLabel = `${sd.getMonth() + 1}/${pad2(sd.getDate())}`;
      const datePrefix = showFullYear ? `${sd.getFullYear()}年` : '';
      const fullLabel = `${datePrefix}${sd.getMonth() + 1}月${sd.getDate()}日 (${WEEKDAY_NAMES[sd.getDay()]})`;

      trendSeries.push({
        index: i,
        startMs: sMs,
        endMs: eMs,
        granularity: 'day',
        label: axisLabel,
        fullLabel,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        costUsd: 0,
        unpricedCalls: 0,
        calls: 0,
      });
    }
  }

  if (trendSeries.length > 0) {
    const firstBucketStart = trendSeries[0].startMs;
    const lastIdx = trendSeries.length - 1;
    const uniformSlotMs = useHourly ? Math.max(60 * 1000, Number(plannedStepMs) || 3600 * 1000) : 0;
    let previousBucketIndex = 0;

    const addTrendPoint = (
      tMs,
      inTok,
      cacheTok,
      outTok,
      thinkTok,
      respTok,
      tokens,
      costUsd,
      unpricedCalls,
      mInfo,
      formattedResp
    ) => {
      let targetIdx = lastIdx;
      if (tMs <= firstBucketStart) {
        targetIdx = 0;
      } else if (uniformSlotMs > 0) {
        const directIdx = Math.floor((tMs - firstBucketStart) / uniformSlotMs);
        targetIdx = directIdx >= lastIdx ? lastIdx : directIdx;
      } else {
        const previousBucket = trendSeries[previousBucketIndex];
        if (tMs >= previousBucket.startMs && tMs < previousBucket.endMs) {
          targetIdx = previousBucketIndex;
        } else {
          let lo = 0;
          let hi = lastIdx;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const b = trendSeries[mid];
            if (tMs < b.startMs) {
              hi = mid - 1;
            } else if (tMs >= b.endMs && mid < lastIdx) {
              lo = mid + 1;
            } else {
              targetIdx = mid;
              break;
            }
          }
        }
      }
      previousBucketIndex = targetIdx;
      const bucket = trendSeries[targetIdx];
      bucket.tokens += tokens;
      bucket.inputTokens += inTok;
      bucket.cacheReadTokens += cacheTok;
      bucket.outputTokens += outTok;
      bucket.thinkingTokens += thinkTok;
      bucket.responseTokens += respTok;
      bucket.costUsd += costUsd;
      bucket.unpricedCalls = (bucket.unpricedCalls || 0) + unpricedCalls;
      bucket.calls += 1;

      if (mInfo && tokens > 0) {
        bucket.perModelStats ??= new Map();
        const modelGroupKey = mInfo.baseLabel || mInfo.label;
        let bModel = bucket.perModelStats.get(modelGroupKey);
        if (!bModel) {
          bModel = {
            label: modelGroupKey,
            shortName: mInfo.shortName,
            shortNameMixed: false,
            fallbackModelId:
              mInfo.modelId && mInfo.modelId !== 'unknown'
                ? uaFormatUpstreamCached(mInfo.modelId, mInfo)
                : '',
            upstreamModelCounts: new Map(),
            family: mInfo.family,
            calls: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            responseTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            unpricedCalls: 0,
          };
          bucket.perModelStats.set(modelGroupKey, bModel);
        } else if (mInfo.shortName && bModel.shortName && mInfo.shortName !== bModel.shortName) {
          bModel.shortNameMixed = true;
          bModel.shortName = stripShortEffortSuffix(bModel.shortName);
        }
        if (formattedResp) {
          bModel.upstreamModelCounts.set(
            formattedResp,
            (bModel.upstreamModelCounts.get(formattedResp) || 0) + 1
          );
        }
        bModel.calls += 1;
        bModel.inputTokens += inTok;
        bModel.cacheReadTokens += cacheTok;
        bModel.outputTokens += outTok;
        bModel.thinkingTokens += thinkTok;
        bModel.responseTokens += respTok;
        bModel.totalTokens += tokens;
        bModel.costUsd += costUsd;
        bModel.unpricedCalls += unpricedCalls;
      }
    };

    if (selectedWindowSteps?.isTrendCollector) {
      const nums = selectedWindowSteps.nums;
      const meta = selectedWindowSteps.meta;
      for (let j = 0, mp = 0; j < nums.length; j += 8, mp += 2) {
        const inTok = nums[j + 1];
        const cacheTok = nums[j + 2];
        const outTok = nums[j + 3];
        addTrendPoint(
          nums[j],
          inTok,
          cacheTok,
          outTok,
          nums[j + 4],
          nums[j + 5],
          inTok + cacheTok + outTok,
          nums[j + 6],
          nums[j + 7],
          meta[mp],
          meta[mp + 1]
        );
      }
    } else if (selectedWindowSteps?.chunks) {
      const chunks = selectedWindowSteps.chunks;
      for (let c = 0; c < chunks.length; c++) {
        const chunk = chunks[c];
        const nums = chunk.nums;
        const meta = chunk.meta;
        for (let j = 0, mp = 0; j < nums.length; j += 8, mp += 2) {
          const inTok = nums[j + 1];
          const cacheTok = nums[j + 2];
          const outTok = nums[j + 3];
          addTrendPoint(
            nums[j],
            inTok,
            cacheTok,
            outTok,
            nums[j + 4],
            nums[j + 5],
            inTok + cacheTok + outTok,
            nums[j + 6],
            nums[j + 7],
            meta[mp],
            meta[mp + 1]
          );
        }
      }
    } else {
      for (let sIdx = 0; sIdx < selectedWindowSteps.length; sIdx++) {
        const item = selectedWindowSteps[sIdx];
        const fmtResp = item.responseModel
          ? uaFormatUpstreamCached(item.responseModel, item.mInfo)
          : '';
        addTrendPoint(
          item.tMs,
          item.inputTokens || 0,
          item.cacheReadTokens || 0,
          item.outputTokens || 0,
          item.thinkingTokens || 0,
          item.responseTokens || 0,
          item.tokens,
          item.costUsd,
          item.unpricedCalls || 0,
          item.mInfo,
          fmtResp
        );
      }
    }
    for (const b of trendSeries) {
      b.costUsd = +b.costUsd.toFixed(4);
      if (b.perModelStats) {
        b.models = Array.from(b.perModelStats.values())
          .sort((a, c) => c.totalTokens - a.totalTokens || c.calls - a.calls)
          .map(({ upstreamModelCounts, fallbackModelId, shortNameMixed: _shortNameMixed, ...m }) => {
            const sortedUpstream = Array.from(upstreamModelCounts.entries())
              .sort((a, c) => c[1] - a[1])
              .map(([name]) => name);
            const primaryUpstream =
              sortedUpstream.length > 0 ? sortedUpstream[0] : fallbackModelId || m.shortName || m.label;
            return {
              ...m,
              upstreamName: primaryUpstream,
              upstreamModels: sortedUpstream,
              costUsd: +m.costUsd.toFixed(6),
            };
          });
        delete b.perModelStats;
      }
    }
  }

  return { trend, trendStartMs, trendEndMs, trendSeries };
}

function resolveIntradayStepMinutes(spanMs, windowKey = '') {
  if (windowKey !== 'all') {
    if (spanMs < 15 * 60 * 1000) return 1;
    if (spanMs < 60 * 60 * 1000) return 5;
    if (spanMs < 2 * 3600 * 1000) return 15;
  }
  const totalHours = Math.max(2, Math.floor(spanMs / (3600 * 1000)) + 1);
  return totalHours > 72 ? Math.ceil(totalHours / 48) * 60 : 60;
}

function floorToLocalTrendSlotMs(ms, stepMinutes) {
  const d = new Date(ms);
  if (stepMinutes < 60) {
    const alignedMin = Math.floor(d.getMinutes() / stepMinutes) * stepMinutes;
    d.setMinutes(alignedMin, 0, 0);
  } else {
    d.setMinutes(0, 0, 0);
  }
  return d.getTime();
}

function planUsageTrend(window, nowMs, earliest, latest) {
  const safeMs = (value, fallback) =>
    Number.isFinite(value) && value > 0 && value <= MAX_TREND_TIMESTAMP_MS ? value : fallback;
  const end = Math.max(safeMs(window.endMs, Math.max(nowMs, latest || nowMs)), latest);
  const defaultStart = end - 24 * 3600 * 1000;
  let start;
  if (window.key === 'all') {
    const curWeekMonMs = getStartOfCurrentWeekMs(end);
    const halfYearStart = new Date(curWeekMonMs);
    halfYearStart.setDate(halfYearStart.getDate() - 25 * 7);
    halfYearStart.setHours(0, 0, 0, 0);
    const halfYearFloorMs = halfYearStart.getTime();
    start = Math.min(safeMs(earliest, halfYearFloorMs), halfYearFloorMs);
  } else {
    start = Math.min(safeMs(window.startMs, defaultStart), end);
  }
  const spanMs = Math.max(0, end - start);
  const hourly =
    window.key === 'today' ||
    window.key === '24h' ||
    window.key === '5h' ||
    spanMs <= 72 * 3600 * 1000;
  if (hourly) {
    const stepMinutes = resolveIntradayStepMinutes(spanMs, window.key);
    const stepMs = stepMinutes * 60 * 1000;
    const first = floorToLocalTrendSlotMs(start, stepMinutes);
    const last = floorToLocalTrendSlotMs(end, stepMinutes);
    return { start, end, hourly, stepMs, first, last };
  }
  const first = new Date(start);
  const last = new Date(end);
  first.setHours(0, 0, 0, 0);
  last.setHours(0, 0, 0, 0);
  return {
    start,
    end,
    hourly,
    stepMs: 24 * 3600 * 1000,
    first: first.getTime(),
    last: last.getTime(),
  };
}

function sameUsageEntries(previous, current) {
  return previous.length === current.length && current.every((entry, index) => {
    const before = previous[index];
    return entry.steps === before.steps && entry.cascadeId === before.cascadeId &&
      entry.appSource === before.appSource &&
      entry.workspaceUri === before.workspaceUri;
  });
}

function buildFamilySig(familySet) {
  if (!(familySet instanceof Set) || familySet.size === 0) return '';
  return Array.from(familySet).sort().join(',');
}

function computeFamilySessionBuckets({
  entries,
  familySet,
  presetKeys = [],
  presetWindows = {},
  selectedWindow,
  resolveStepModel,
}) {
  const sessionBuckets = {};
  for (const k of presetKeys) {
    sessionBuckets[k] = createUsageBucket();
  }
  const selectedSessionBucket =
    selectedWindow?.key && sessionBuckets[selectedWindow.key]
      ? sessionBuckets[selectedWindow.key]
      : createUsageBucket();
  if (!(familySet instanceof Set) || familySet.size === 0) {
    const sessionPresets = {};
    for (const k of presetKeys) {
      sessionPresets[k] = finalizeUsageBucket(sessionBuckets[k]);
    }
    return {
      finalizedSelectedSession: finalizeUsageBucket(selectedSessionBucket),
      sessionPresets,
    };
  }

  for (const entry of entries || []) {
    const cidLower = String(entry?.cascadeId || '').toLowerCase();
    if (!cidLower || !familySet.has(cidLower)) continue;
    const entrySteps = entry.steps || [];
    const addedPresets = new Array(presetKeys.length).fill(false);
    let addedSelected = false;
    for (let sIdx = 0; sIdx < entrySteps.length; sIdx++) {
      const st = entrySteps[sIdx];
      if (!st || typeof st !== 'object') continue;
      const mInfo = resolveStepModel(st);
      const inTok = safeTok(st.inputTokens);
      const cacheTok = safeTok(st.cacheReadTokens);
      const outTok = safeTok(st.outputTokens);
      const thinkTok = safeTok(st.thinkingTokens);
      const respTok =
        st.responseTokens !== undefined && st.responseTokens !== null
          ? safeTok(st.responseTokens)
          : Math.max(0, outTok - thinkTok);
      const stepTotalTokens = inTok + cacheTok + outTok;
      const effectivePricing = resolveStepPricing(st, mInfo.pricing);
      const stepCost = computeStepCost(st, effectivePricing);
      const resolvedCost = Number.isFinite(stepCost) ? stepCost : 0;
      const unpriced = stepCost === null ? 1 : 0;
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
      const savedCost = effectivePricing
        ? (cacheTok / 1_000_000) * Math.max(0, effectivePricing.input - effectivePricing.cache)
        : 0;
      const speedRate = uaSpeedRateForStep(st);

      for (let pIdx = 0; pIdx < presetKeys.length; pIdx++) {
        const k = presetKeys[pIdx];
        const w = presetWindows[k];
        if (k === 'all' || (tMs > 0 && tMs >= w.startMs && tMs <= w.endMs)) {
          const b = sessionBuckets[k];
          if (!addedPresets[pIdx] && entry.cascadeId) {
            b.conversationsSet.add(entry.cascadeId);
            addedPresets[pIdx] = true;
          }
          accumulateStepScalarsIntoBucket(
            b,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            stepTotalTokens,
            resolvedCost,
            savedCost,
            unpriced,
            speedRate
          );
        }
      }

      if (selectedWindow && (!sessionBuckets[selectedWindow.key] || selectedWindow.key === 'custom')) {
        const inSelectedWindow =
          selectedWindow.key === 'all'
            ? true
            : tMs > 0 && tMs >= selectedWindow.startMs && tMs <= selectedWindow.endMs;
        if (inSelectedWindow) {
          if (!addedSelected && entry.cascadeId) {
            selectedSessionBucket.conversationsSet.add(entry.cascadeId);
            addedSelected = true;
          }
          accumulateStepScalarsIntoBucket(
            selectedSessionBucket,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            stepTotalTokens,
            resolvedCost,
            savedCost,
            unpriced,
            speedRate
          );
        }
      }
    }
  }

  const sessionPresets = {};
  for (const k of presetKeys) {
    sessionPresets[k] = finalizeUsageBucket(sessionBuckets[k]);
  }
  return {
    finalizedSelectedSession: finalizeUsageBucket(selectedSessionBucket),
    sessionPresets,
  };
}

function sortedUsageTimestamps(entries) {
  const dates = new Float64Array(entries.reduce((sum, entry) => sum + entry.steps.length, 0));
  let count = 0;
  for (const { steps } of entries) {
    for (const step of steps) {
      const date = Number(step?.createdAtMs);
      if (date > 0) dates[count++] = date;
    }
  }
  return dates.subarray(0, count).sort();
}

function usageTimestampBoundary(dates, value, inclusive) {
  let start = 0;
  let end = dates.length;
  while (start < end) {
    const i = (start + end) >>> 1;
    if (dates[i] < value || (inclusive && dates[i] === value)) start = i + 1;
    else end = i;
  }
  return start;
}

function sameUsageWindows(previous, current, dates) {
  return previous.length === current.length && current.every((window, index) => {
    const before = previous[index];
    return before.key === window.key && before.label === window.label &&
      (before.startMs === window.startMs ||
        usageTimestampBoundary(dates, before.startMs, false) ===
          usageTimestampBoundary(dates, window.startMs, false)) &&
      (before.endMs === window.endMs ||
        usageTimestampBoundary(dates, before.endMs, true) ===
          usageTimestampBoundary(dates, window.endMs, true));
  });
}

/**
 * 聚合所有预设时间窗口、当前选定窗口、趋势图、年度月序列、来源占比与分模型统计。
 *
 * @param {{
 *   filterOpts?: { range?: string, startMs?: number, endMs?: number },
 *   activeCascadeId?: string|null,
 *   activeFamilyCascadeIds?: Set<string>|null,
 *   resolveStepModel: StepModelResolver,
 *   modelInputs?: { catalogRevision: number, dynamicModelMap: Map },
 *   endpoint?: object|null,
 * }} params
 */
export function aggregateMultiWindowUsage({
  filterOpts = {},
  activeCascadeId = null,
  activeFamilyCascadeIds = null,
  resolveStepModel,
  modelInputs = null,
  endpoint = null,
}) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const endpointKey = isRemote ? String(endpoint.id || 'remote') : 'local';
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()));
  const nowMs = Date.now();
  const selectedWindow = resolveTimeWindow(
    filterOpts.range || 'all',
    filterOpts.startMs,
    filterOpts.endMs,
    nowMs
  );

  const presetKeys = CONSUMPTION_PRESET_RANGE_KEYS;
  const presetWindows = {};
  for (const k of presetKeys) {
    presetWindows[k] = resolveTimeWindow(k, 0, 0, nowMs);
  }

  const selectedRangeCacheKey = selectedWindow.key;
  const allEntriesToAggregate = collectUsageEntriesToAggregate(familySet, endpoint);
  const familySig = buildFamilySig(familySet);

  const timeZone = modelInputs ? resolveCachedLocalTimeZone() : '';
  const windows = [selectedWindow, ...Object.values(presetWindows)];
  const snapshot = lastUsageSnapshotsByEndpoint.get(endpointKey) || null;
  const sameSnapshot = Boolean(
    modelInputs &&
      snapshot &&
      timeZone === snapshot.timeZone &&
      modelInputs.catalogRevision === snapshot.modelInputs.catalogRevision &&
      modelInputs.phaseEpoch === snapshot.modelInputs.phaseEpoch &&
      (modelInputs.dynamicModelMap === snapshot.modelInputs.dynamicModelMap ||
        isDeepStrictEqual(modelInputs.dynamicModelMap, snapshot.modelInputs.dynamicModelMap)) &&
      sameUsageEntries(snapshot.entries, allEntriesToAggregate)
  );
  const previous = sameSnapshot ? snapshot.ranges.get(selectedRangeCacheKey) : null;
  if (previous) {
    // 时钟继续前进，只有实际有步骤跨过窗口边界时才重新聚合。
    const trend = planUsageTrend(selectedWindow, nowMs, previous.earliest, previous.latest);
    if (
      trend.hourly === previous.trend.hourly &&
      trend.stepMs === previous.trend.stepMs &&
      trend.first === previous.trend.first &&
      trend.last === previous.trend.last &&
      sameUsageWindows(
        previous.windows,
        windows,
        (snapshot.dates ??= sortedUsageTimestamps(allEntriesToAggregate))
      )
    ) {
      snapshot.ranges.delete(selectedRangeCacheKey);
      snapshot.ranges.set(selectedRangeCacheKey, previous);
      if (previous.familySig === familySig) {
        return {
          ...previous.result,
          usageRevision: snapshot.revision,
          selectedWindow,
          trendStartMs: trend.start,
          trendEndMs: trend.end,
        };
      }
      const { finalizedSelectedSession: nextSelSession, sessionPresets } =
        computeFamilySessionBuckets({
          entries: allEntriesToAggregate,
          familySet,
          presetKeys,
          presetWindows,
          selectedWindow,
          resolveStepModel,
        });
      const prevPresets = previous.result.finalizedPresets || {};
      const nextFinalizedPresets = {};
      for (const k of presetKeys) {
        nextFinalizedPresets[k] = {
          ...(prevPresets[k] || { label: presetWindows[k].label }),
          session: sessionPresets[k],
        };
      }
      return {
        ...previous.result,
        usageRevision: snapshot.revision,
        selectedWindow,
        trendStartMs: trend.start,
        trendEndMs: trend.end,
        finalizedSelectedSession: nextSelSession,
        finalizedPresets: nextFinalizedPresets,
      };
    }
  }

  const accountBuckets = {};
  const sessionBuckets = {};
  const presetBucketList = new Array(presetKeys.length);
  const presetSessionBucketList = new Array(presetKeys.length);
  const presetStartMsList = new Float64Array(presetKeys.length);
  const presetEndMsList = new Float64Array(presetKeys.length);
  const presetIsAllList = new Uint8Array(presetKeys.length);
  for (let i = 0; i < presetKeys.length; i++) {
    const k = presetKeys[i];
    const w = presetWindows[k];
    const ab = createUsageBucket();
    const sb = createUsageBucket();
    accountBuckets[k] = ab;
    sessionBuckets[k] = sb;
    presetBucketList[i] = ab;
    presetSessionBucketList[i] = sb;
    presetStartMsList[i] = w.startMs;
    presetEndMsList[i] = w.endMs;
    presetIsAllList[i] = k === 'all' ? 1 : 0;
  }
  const usesPresetBucket = Object.hasOwn(presetWindows, selectedWindow.key);
  const selectedAccountBucket = accountBuckets[selectedWindow.key] || createUsageBucket();
  const selectedSessionBucket = sessionBuckets[selectedWindow.key] || createUsageBucket();
  const selIsAll = selectedWindow.key === 'all';
  const selStartMs = selectedWindow.startMs;
  const selEndMs = selectedWindow.endMs;
  const perModelStats = new Map();
  const perSourceStats = new Map();
  const perConvStats = new Map();
  const perWorkspaceStats = new Map();
  const selectedWindowSteps = uaCreateTrendStepCollector();
  let earliestSelectedStepMs = Infinity;
  let latestSelectedStepMs = 0;

  for (let eIdx = 0; eIdx < allEntriesToAggregate.length; eIdx++) {
    const entry = allEntriesToAggregate[eIdx];
    const entrySteps = entry.steps || [];
    if (entrySteps.length === 0) continue;

    const { cascadeId, isCurrentConv } = entry;
    const cidTrimmed = String(cascadeId || '').trim();
    const srcKey = entry.appSource || 'standalone';
    const srcName = USAGE_SOURCE_LABELS[srcKey] || `Antigravity (${srcKey})`;
    const normWs = normalizeWorkspaceBucket(entry.workspaceUri);
    const bounds = getStepsTimeBounds(entrySteps);
    const activePresetIdxs = [];
    for (let p = 0; p < presetKeys.length; p++) {
      if (
        presetIsAllList[p] ||
        (bounds.maxMs > 0 && bounds.maxMs >= presetStartMsList[p] && bounds.minMs <= presetEndMsList[p])
      ) {
        activePresetIdxs.push(p);
      }
    }
    const selCanOverlap =
      selIsAll || (bounds.maxMs > 0 && bounds.maxMs >= selStartMs && bounds.minMs <= selEndMs);

    const addedPresetAcc = new Uint8Array(presetKeys.length);
    const addedPresetSes = new Uint8Array(presetKeys.length);
    let addedSelAcc = false;
    let addedSelSes = false;
    let eCalls = 0;
    let eIn = 0;
    let eCache = 0;
    let eOut = 0;
    let eThink = 0;
    let eResp = 0;
    let eTotal = 0;
    let eCost = 0;
    let eUnpriced = 0;
    let eMaxTs = 0;

    for (let sIdx = 0; sIdx < entrySteps.length; sIdx++) {
      const st = entrySteps[sIdx];
      if (!st || typeof st !== 'object') continue;
      const mInfo = resolveStepModel(st);
      const inTok = safeTok(st.inputTokens);
      const cacheTok = safeTok(st.cacheReadTokens);
      const outTok = safeTok(st.outputTokens);
      const thinkTok = safeTok(st.thinkingTokens);
      const respTok =
        st.responseTokens !== undefined && st.responseTokens !== null
          ? safeTok(st.responseTokens)
          : Math.max(0, outTok - thinkTok);
      const stepTotalTokens = inTok + cacheTok + outTok;
      const effectivePricing = resolveStepPricing(st, mInfo.pricing);
      const stepCost = computeStepCost(st, effectivePricing);
      const resolvedCost = Number.isFinite(stepCost) ? stepCost : 0;
      const unpriced = stepCost === null ? 1 : 0;
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
      const savedCost = effectivePricing
        ? (cacheTok / 1_000_000) * Math.max(0, effectivePricing.input - effectivePricing.cache)
        : 0;
      const speedTtft = uaComputeStepSpeedAndTtft(st);
      const speedRate = speedTtft.speedRate;
      const formattedResp = st.responseModel ? uaFormatUpstreamCached(st.responseModel, mInfo) : '';

      for (let ap = 0; ap < activePresetIdxs.length; ap++) {
        const p = activePresetIdxs[ap];
        if (presetIsAllList[p] || (tMs > 0 && tMs >= presetStartMsList[p] && tMs <= presetEndMsList[p])) {
          const ab = presetBucketList[p];
          if (!addedPresetAcc[p] && cascadeId) {
            ab.conversationsSet.add(cascadeId);
            addedPresetAcc[p] = 1;
          }
          accumulateStepScalarsIntoBucket(
            ab,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            stepTotalTokens,
            resolvedCost,
            savedCost,
            unpriced,
            speedRate
          );
          if (isCurrentConv) {
            const sb = presetSessionBucketList[p];
            if (!addedPresetSes[p] && cascadeId) {
              sb.conversationsSet.add(cascadeId);
              addedPresetSes[p] = 1;
            }
            accumulateStepScalarsIntoBucket(
              sb,
              inTok,
              cacheTok,
              outTok,
              thinkTok,
              respTok,
              stepTotalTokens,
              resolvedCost,
              savedCost,
              unpriced,
              speedRate
            );
          }
        }
      }

      if (selCanOverlap && (selIsAll || (tMs > 0 && tMs >= selStartMs && tMs <= selEndMs))) {
        if (!usesPresetBucket) {
          if (!addedSelAcc && cascadeId) {
            selectedAccountBucket.conversationsSet.add(cascadeId);
            addedSelAcc = true;
          }
          accumulateStepScalarsIntoBucket(
            selectedAccountBucket,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            stepTotalTokens,
            resolvedCost,
            savedCost,
            unpriced,
            speedRate
          );
          if (isCurrentConv) {
            if (!addedSelSes && cascadeId) {
              selectedSessionBucket.conversationsSet.add(cascadeId);
              addedSelSes = true;
            }
            accumulateStepScalarsIntoBucket(
              selectedSessionBucket,
              inTok,
              cacheTok,
              outTok,
              thinkTok,
              respTok,
              stepTotalTokens,
              resolvedCost,
              savedCost,
              unpriced,
              speedRate
            );
          }
        }
        if (tMs > 0) {
          if (tMs < earliestSelectedStepMs) earliestSelectedStepMs = tMs;
          if (tMs > latestSelectedStepMs && tMs <= MAX_TREND_TIMESTAMP_MS) latestSelectedStepMs = tMs;
          uaPushTrendStep(
            selectedWindowSteps,
            tMs,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            resolvedCost,
            unpriced,
            mInfo,
            formattedResp
          );
        }

        eCalls += 1;
        eIn += inTok;
        eCache += cacheTok;
        eOut += outTok;
        eThink += thinkTok;
        eResp += respTok;
        eTotal += stepTotalTokens;
        eCost += resolvedCost;
        eUnpriced += unpriced;
        if (tMs > eMaxTs) eMaxTs = tMs;
        accumulateStepIntoModelMap(
          perModelStats,
          st,
          mInfo,
          stepCost,
          inTok,
          cacheTok,
          outTok,
          thinkTok,
          respTok,
          stepTotalTokens,
          speedTtft,
          formattedResp
        );
      }
    }

    if (eCalls > 0) {
      accumulateEntryScalarsIntoSourceMap(
        perSourceStats,
        srcKey,
        srcName,
        eCalls,
        eIn,
        eCache,
        eResp,
        eThink,
        eTotal,
        eCost,
        eUnpriced
      );
      accumulateEntryScalarsIntoConversationMap(
        perConvStats,
        entry,
        cidTrimmed,
        srcKey,
        srcName,
        eCalls,
        eIn,
        eCache,
        eResp,
        eThink,
        eTotal,
        eCost,
        eUnpriced,
        eMaxTs
      );
      accumulateEntryScalarsIntoWorkspaceMap(
        perWorkspaceStats,
        normWs,
        cidTrimmed,
        eCalls,
        eIn,
        eCache,
        eResp,
        eThink,
        eTotal,
        eCost,
        eUnpriced,
        eMaxTs
      );
    }
  }

  // 构建当前选定时间窗口的自适应自然整点/整日趋势序列 (trendSeries)
  const { trend, trendStartMs, trendEndMs, trendSeries } = buildUsageTrendSeries(
    selectedWindow,
    selectedWindow,
    selectedWindowSteps,
    nowMs,
    earliestSelectedStepMs,
    latestSelectedStepMs
  );

  const finalizedPresets = {};
  for (const k of presetKeys) {
    finalizedPresets[k] = {
      label: presetWindows[k].label,
      session: finalizeUsageBucket(sessionBuckets[k]),
      account: finalizeUsageBucket(accountBuckets[k]),
    };
  }

  const finalizedSelectedSession = finalizeUsageBucket(selectedSessionBucket);
  const finalizedSelectedAccount = finalizeUsageBucket(selectedAccountBucket);

  const sourcesBreakdown = finalizeSourcesBreakdown(perSourceStats);
  const modelBreakdown = finalizeModelBreakdownMap(perModelStats);
  const topConversations = finalizeTopConversationsMap(perConvStats);
  const topWorkspaces = finalizeTopWorkspacesMap(perWorkspaceStats);

  let resolvedUsageRevision = usageSnapshotRevisionSeq;
  let activeSnap = snapshot;
  if (modelInputs) {
    if (!sameSnapshot) {
      resolvedUsageRevision = ++usageSnapshotRevisionSeq;
      activeSnap = {
        revision: resolvedUsageRevision,
        timeZone,
        modelInputs,
        entries: allEntriesToAggregate,
        dates: null,
        ranges: new Map(),
        selectedRanges: new Map(),
      };
      lastUsageSnapshotsByEndpoint.delete(endpointKey);
      if (lastUsageSnapshotsByEndpoint.size >= MAX_USAGE_SNAPSHOT_ENDPOINTS) {
        const oldestKey = lastUsageSnapshotsByEndpoint.keys().next().value;
        if (oldestKey !== undefined) lastUsageSnapshotsByEndpoint.delete(oldestKey);
      }
      lastUsageSnapshotsByEndpoint.set(endpointKey, activeSnap);
    } else if (previous) {
      resolvedUsageRevision = ++usageSnapshotRevisionSeq;
      activeSnap.revision = resolvedUsageRevision;
      activeSnap.ranges.clear();
      activeSnap.selectedRanges?.clear?.();
    } else {
      resolvedUsageRevision = activeSnap.revision;
    }
  } else {
    resolvedUsageRevision = ++usageSnapshotRevisionSeq;
  }

  const result = {
    usageRevision: resolvedUsageRevision,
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
  };
  if (modelInputs && activeSnap) {
    const { ranges } = activeSnap;
    ranges.delete(selectedRangeCacheKey);
    ranges.set(selectedRangeCacheKey, {
      familySig,
      windows,
      selectedWindow,
      trend,
      result,
      earliest: earliestSelectedStepMs,
      latest: latestSelectedStepMs,
    });
    // 缓存各时间窗口的完整多窗口聚合结果，同快照复用时亚毫秒命中。
    if (ranges.size > 16) ranges.delete(ranges.keys().next().value);
  }
  return result;
}

/**
 * 轻量级单时间窗口剪枝聚合器（专为 `scope=consumption` / `scope=consumption-presets` 瞬切服务）：
 * 1. 跳过 6 个预设桶；
 * 2. 基于会话级 `[minMs, maxMs]` 边界直接跳过时间完全不重叠的历史会话；
 * 3. 与 `aggregateMultiWindowUsage` 共用完全一致的时间窗口、来源/模型归并及趋势分桶逻辑。
 */
export function aggregateSelectedWindowUsage({
  filterOpts = {},
  activeCascadeId = null,
  activeFamilyCascadeIds = null,
  resolveStepModel,
  modelInputs = null,
  precollectedEntries = null,
  endpoint = null,
}) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const endpointKey = isRemote ? String(endpoint.id || 'remote') : 'local';
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()));
  const nowMs = Date.now();
  const selectedWindow = resolveTimeWindow(
    filterOpts.range || 'all',
    filterOpts.startMs,
    filterOpts.endMs,
    nowMs
  );
  const selectedRangeCacheKey = selectedWindow.key;

  const allEntriesToAggregate = Array.isArray(precollectedEntries)
    ? precollectedEntries
    : collectUsageEntriesToAggregate(familySet, endpoint);
  const familySig = buildFamilySig(familySet);
  const timeZone = modelInputs ? resolveCachedLocalTimeZone() : '';

  const currentCheckWindows = [selectedWindow];

  const snapshot = lastUsageSnapshotsByEndpoint.get(endpointKey) || null;
  const sameSnapshot = Boolean(
    modelInputs &&
      snapshot &&
      timeZone === snapshot.timeZone &&
      modelInputs.catalogRevision === snapshot.modelInputs.catalogRevision &&
      modelInputs.phaseEpoch === snapshot.modelInputs.phaseEpoch &&
      (modelInputs.dynamicModelMap === snapshot.modelInputs.dynamicModelMap ||
        isDeepStrictEqual(modelInputs.dynamicModelMap, snapshot.modelInputs.dynamicModelMap)) &&
      sameUsageEntries(snapshot.entries, allEntriesToAggregate)
  );

  if (sameSnapshot) {
    snapshot.selectedRanges ??= new Map();
    const cachedFull = snapshot.ranges.get(selectedRangeCacheKey);
    const cachedLite = snapshot.selectedRanges.get(selectedRangeCacheKey);
    const candidate = cachedFull || cachedLite;
    if (candidate) {
      const prevWin = candidate.selectedWindow || candidate.windows?.[0] || selectedWindow;
      const trend = planUsageTrend(selectedWindow, nowMs, candidate.earliest, candidate.latest);
      const prevCheckWindows = candidate.checkWindows || [prevWin];
      if (
        trend.hourly === candidate.trend.hourly &&
        trend.stepMs === candidate.trend.stepMs &&
        trend.first === candidate.trend.first &&
        trend.last === candidate.trend.last &&
        sameUsageWindows(
          prevCheckWindows.length === currentCheckWindows.length ? prevCheckWindows : [prevWin],
          currentCheckWindows,
          (snapshot.dates ??= sortedUsageTimestamps(allEntriesToAggregate))
        )
      ) {
        const res = candidate.result;
        const resolvedSelectedSession =
          candidate.familySig === familySig
            ? res.finalizedSelectedSession
            : computeFamilySessionBuckets({
                entries: allEntriesToAggregate,
                familySet,
                presetKeys: [],
                presetWindows: {},
                selectedWindow,
                resolveStepModel,
              }).finalizedSelectedSession;
        return {
          usageRevision: snapshot.revision,
          selectedWindow,
          trendStartMs: trend.start,
          trendEndMs: trend.end,
          finalizedSelectedSession: resolvedSelectedSession,
          finalizedSelectedAccount: res.finalizedSelectedAccount,
          trendSeries: res.trendSeries,
          sourcesBreakdown: res.sourcesBreakdown,
          modelBreakdown: res.modelBreakdown,
          topConversations: res.topConversations || [],
          topWorkspaces: res.topWorkspaces || [],
        };
      }
      snapshot.revision = ++usageSnapshotRevisionSeq;
      snapshot.ranges.clear();
      snapshot.selectedRanges.clear();
    }
  }

  let minCutoffMs = 0;
  let maxCutoffMs = Infinity;
  let canPruneByTime = false;
  if (selectedWindow.key !== 'all') {
    canPruneByTime = true;
    minCutoffMs = selectedWindow.startMs;
    maxCutoffMs = selectedWindow.endMs;
  }

  const selectedAccountBucket = createUsageBucket();
  const selectedSessionBucket = createUsageBucket();
  const perModelStats = new Map();
  const perSourceStats = new Map();
  const perConvStats = new Map();
  const perWorkspaceStats = new Map();
  const selectedWindowSteps = [];
  let earliestSelectedStepMs = Infinity;
  let latestSelectedStepMs = 0;

  for (let eIdx = 0; eIdx < allEntriesToAggregate.length; eIdx++) {
    const entry = allEntriesToAggregate[eIdx];
    const steps = entry.steps || [];
    if (steps.length === 0) continue;
    if (canPruneByTime) {
      const bounds = getStepsTimeBounds(steps);
      if (bounds.maxMs <= 0 || bounds.maxMs < minCutoffMs || bounds.minMs > maxCutoffMs) {
        continue;
      }
    }
    const { cascadeId, isCurrentConv } = entry;
    const cidTrimmed = String(cascadeId || '').trim();
    const srcKey = entry.appSource || 'standalone';
    const srcName = USAGE_SOURCE_LABELS[srcKey] || `Antigravity (${srcKey})`;
    const normWs = normalizeWorkspaceBucket(entry.workspaceUri);
    let addedAcc = false;
    let addedSes = false;
    let eCalls = 0;
    let eIn = 0;
    let eCache = 0;
    let eResp = 0;
    let eThink = 0;
    let eTotal = 0;
    let eCost = 0;
    let eUnpriced = 0;
    let eMaxTs = 0;

    for (let sIdx = 0; sIdx < steps.length; sIdx++) {
      const st = steps[sIdx];
      if (!st || typeof st !== 'object') continue;
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
      if (canPruneByTime && (tMs <= 0 || tMs < minCutoffMs || tMs > maxCutoffMs)) {
        continue;
      }

      const mInfo = resolveStepModel(st);
      const inTok = safeTok(st.inputTokens);
      const cacheTok = safeTok(st.cacheReadTokens);
      const outTok = safeTok(st.outputTokens);
      const thinkTok = safeTok(st.thinkingTokens);
      const respTok =
        st.responseTokens !== undefined && st.responseTokens !== null
          ? safeTok(st.responseTokens)
          : Math.max(0, outTok - thinkTok);
      const stepTotalTokens = inTok + cacheTok + outTok;
      const effectivePricing = resolveStepPricing(st, mInfo.pricing);
      const stepCost = computeStepCost(st, effectivePricing);
      const resolvedCost = Number.isFinite(stepCost) ? stepCost : 0;
      const unpriced = stepCost === null ? 1 : 0;
      const savedCost = effectivePricing
        ? (cacheTok / 1_000_000) * Math.max(0, effectivePricing.input - effectivePricing.cache)
        : 0;
      const speedRate = uaSpeedRateForStep(st);

      if (!addedAcc && cascadeId) {
        selectedAccountBucket.conversationsSet.add(cascadeId);
        addedAcc = true;
      }
      accumulateStepScalarsIntoBucket(
        selectedAccountBucket,
        inTok,
        cacheTok,
        outTok,
        thinkTok,
        respTok,
        stepTotalTokens,
        resolvedCost,
        savedCost,
        unpriced,
        speedRate
      );
      if (isCurrentConv) {
        if (!addedSes && cascadeId) {
          selectedSessionBucket.conversationsSet.add(cascadeId);
          addedSes = true;
        }
        accumulateStepScalarsIntoBucket(
          selectedSessionBucket,
          inTok,
          cacheTok,
          outTok,
          thinkTok,
          respTok,
          stepTotalTokens,
          resolvedCost,
          savedCost,
          unpriced,
          speedRate
        );
      }

      if (tMs > 0) {
        if (tMs < earliestSelectedStepMs) earliestSelectedStepMs = tMs;
        if (tMs > latestSelectedStepMs && tMs <= MAX_TREND_TIMESTAMP_MS) latestSelectedStepMs = tMs;
        selectedWindowSteps.push({
          tMs,
          tokens: stepTotalTokens,
          inputTokens: inTok,
          cacheReadTokens: cacheTok,
          outputTokens: outTok,
          thinkingTokens: thinkTok,
          responseTokens: respTok,
          costUsd: resolvedCost,
          unpricedCalls: unpriced,
          mInfo,
          responseModel: st.responseModel || '',
        });
      }

      eCalls += 1;
      eIn += inTok;
      eCache += cacheTok;
      eResp += respTok;
      eThink += thinkTok;
      eTotal += stepTotalTokens;
      eCost += resolvedCost;
      eUnpriced += unpriced;
      if (tMs > eMaxTs) eMaxTs = tMs;
      accumulateStepIntoModelMap(
        perModelStats,
        st,
        mInfo,
        stepCost,
        inTok,
        cacheTok,
        outTok,
        thinkTok,
        respTok,
        stepTotalTokens
      );
    }

    if (eCalls > 0) {
      accumulateEntryScalarsIntoSourceMap(
        perSourceStats,
        srcKey,
        srcName,
        eCalls,
        eIn,
        eCache,
        eResp,
        eThink,
        eTotal,
        eCost,
        eUnpriced
      );
      accumulateEntryScalarsIntoConversationMap(
        perConvStats,
        entry,
        cidTrimmed,
        srcKey,
        srcName,
        eCalls,
        eIn,
        eCache,
        eResp,
        eThink,
        eTotal,
        eCost,
        eUnpriced,
        eMaxTs
      );
      accumulateEntryScalarsIntoWorkspaceMap(
        perWorkspaceStats,
        normWs,
        cidTrimmed,
        eCalls,
        eIn,
        eCache,
        eResp,
        eThink,
        eTotal,
        eCost,
        eUnpriced,
        eMaxTs
      );
    }
  }

  const { trend, trendStartMs, trendEndMs, trendSeries } = buildUsageTrendSeries(
    selectedWindow,
    selectedWindow,
    selectedWindowSteps,
    nowMs,
    earliestSelectedStepMs,
    latestSelectedStepMs
  );

  const finalizedSelectedSession = finalizeUsageBucket(selectedSessionBucket);
  const finalizedSelectedAccount = finalizeUsageBucket(selectedAccountBucket);
  const sourcesBreakdown = finalizeSourcesBreakdown(perSourceStats);
  const modelBreakdown = finalizeModelBreakdownMap(perModelStats);
  const topConversations = finalizeTopConversationsMap(perConvStats);
  const topWorkspaces = finalizeTopWorkspacesMap(perWorkspaceStats);

  const sliceResult = {
    usageRevision: sameSnapshot ? snapshot.revision : usageSnapshotRevisionSeq,
    selectedWindow,
    trendStartMs,
    trendEndMs,
    finalizedSelectedSession,
    finalizedSelectedAccount,
    trendSeries,
    sourcesBreakdown,
    modelBreakdown,
    topConversations,
    topWorkspaces,
  };

  if (sameSnapshot) {
    snapshot.selectedRanges ??= new Map();
    snapshot.selectedRanges.delete(selectedRangeCacheKey);
    snapshot.selectedRanges.set(selectedRangeCacheKey, {
      familySig,
      checkWindows: currentCheckWindows,
      selectedWindow,
      trend,
      result: sliceResult,
      earliest: earliestSelectedStepMs,
      latest: latestSelectedStepMs,
    });
    if (snapshot.selectedRanges.size > 16) {
      snapshot.selectedRanges.delete(snapshot.selectedRanges.keys().next().value);
    }
  }

  return sliceResult;
}

/**
 * 轻量级单会话家族用量汇总（专为 `scope=conversation` 瞬切服务）：
 * 仅遍历当前选中根会话及其子代理步骤，不触碰其余历史会话与全局账户聚合缓存。
 */
export function aggregateSessionUsageForFamily({
  filterOpts = {},
  activeCascadeId = null,
  activeFamilyCascadeIds = null,
  resolveStepModel,
  endpoint = null,
}) {
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const cacheStore = getEndpointCacheStore(endpoint);
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()).filter(Boolean));
  const nowMs = Date.now();
  const selectedWindow = resolveTimeWindow(
    filterOpts.range || 'all',
    filterOpts.startMs,
    filterOpts.endMs,
    nowMs
  );
  const presetKeys = CONSUMPTION_PRESET_RANGE_KEYS;
  const presetWindows = {};
  for (const k of presetKeys) {
    presetWindows[k] = resolveTimeWindow(k, 0, 0, nowMs);
  }

  const familyEntries = [];
  if (typeof cacheStore.getCachedTrajectoryEntryByLower === 'function') {
    for (const fidLower of familySet) {
      const hit = cacheStore.getCachedTrajectoryEntryByLower(fidLower);
      const entry = hit?.entry;
      if (!entry || !Array.isArray(entry.steps) || entry.steps.length === 0) continue;
      familyEntries.push({
        cascadeId: hit.id,
        appSource: isRemote ? 'ssh' : entry.appSource || 'standalone',
        steps: entry.steps,
        isCurrentConv: true,
      });
    }
  } else {
    for (const [cid, entry] of cacheStore.listCachedTrajectoryEntries()) {
      if (!entry || !Array.isArray(entry.steps) || entry.steps.length === 0) continue;
      const cidLower = String(cid || '').toLowerCase();
      if (!familySet.has(cidLower)) continue;
      familyEntries.push({
        cascadeId: cid,
        appSource: isRemote ? 'ssh' : entry.appSource || 'standalone',
        steps: entry.steps,
        isCurrentConv: true,
      });
    }
  }

  return computeFamilySessionBuckets({
    entries: familyEntries,
    familySet,
    presetKeys,
    presetWindows,
    selectedWindow,
    resolveStepModel,
  });
}

/**
 * 批量预聚合全部 6 个用量页预设区间（复用同一次条目收集和时间剪枝），供前端进入「用量统计」时静默预取实现 0ms 瞬切。
 */
export function aggregateConsumptionPresetBundle(params) {
  const {
    activeCascadeId = null,
    activeFamilyCascadeIds = null,
    resolveStepModel,
    modelInputs = null,
    endpoint = null,
  } = params || {};
  const isRemote = Boolean(endpoint && endpoint.isRemote);
  const endpointKey = isRemote ? String(endpoint.id || 'remote') : 'local';
  const rawFamilyIds =
    activeFamilyCascadeIds instanceof Set
      ? Array.from(activeFamilyCascadeIds)
      : activeCascadeId
        ? [activeCascadeId]
        : [];
  const familySet = new Set(rawFamilyIds.map((id) => String(id || '').toLowerCase()));
  const precollectedEntries = collectUsageEntriesToAggregate(familySet, endpoint);
  const familySig = buildFamilySig(familySet);
  const nowMs = Date.now();
  const timeZone = modelInputs ? resolveCachedLocalTimeZone() : '';

  const snapshot = lastUsageSnapshotsByEndpoint.get(endpointKey) || null;
  const sameSnapshot = Boolean(
    modelInputs &&
      snapshot &&
      timeZone === snapshot.timeZone &&
      modelInputs.catalogRevision === snapshot.modelInputs.catalogRevision &&
      modelInputs.phaseEpoch === snapshot.modelInputs.phaseEpoch &&
      (modelInputs.dynamicModelMap === snapshot.modelInputs.dynamicModelMap ||
        isDeepStrictEqual(modelInputs.dynamicModelMap, snapshot.modelInputs.dynamicModelMap)) &&
      sameUsageEntries(snapshot.entries, precollectedEntries)
  );

  const packSlice = (agg) => ({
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
    modelBreakdown: agg.modelBreakdown,
    topConversations: agg.topConversations || [],
    topWorkspaces: agg.topWorkspaces || [],
  });

  const ranges = {};
  let usageRevision = sameSnapshot ? snapshot.revision : usageSnapshotRevisionSeq;
  const uncachedStates = [];
  const presetWindowsByKey = new Map();
  let anyCachedRangeExpired = false;

  for (const rangeKey of CONSUMPTION_PRESET_RANGE_KEYS) {
    const selectedWindow = resolveTimeWindow(rangeKey, 0, 0, nowMs);
    presetWindowsByKey.set(rangeKey, selectedWindow);
    let cacheHit = null;
    if (sameSnapshot) {
      snapshot.selectedRanges ??= new Map();
      const candidate =
        snapshot.ranges.get(rangeKey) || snapshot.selectedRanges.get(rangeKey);
      if (candidate) {
        const prevWin = candidate.selectedWindow || candidate.windows?.[0] || selectedWindow;
        const trend = planUsageTrend(selectedWindow, nowMs, candidate.earliest, candidate.latest);
        const prevCheckWindows = candidate.checkWindows || [prevWin];
        if (
          trend.hourly === candidate.trend.hourly &&
          trend.stepMs === candidate.trend.stepMs &&
          trend.first === candidate.trend.first &&
          trend.last === candidate.trend.last &&
          sameUsageWindows(
            prevCheckWindows.length === 1 ? prevCheckWindows : [prevWin],
            [selectedWindow],
            (snapshot.dates ??= sortedUsageTimestamps(precollectedEntries))
          )
        ) {
          const res = candidate.result;
          const resolvedSelectedSession =
            candidate.familySig === familySig
              ? res.finalizedSelectedSession
              : computeFamilySessionBuckets({
                  entries: precollectedEntries,
                  familySet,
                  presetKeys: [],
                  presetWindows: {},
                  selectedWindow,
                  resolveStepModel,
                }).finalizedSelectedSession;
          cacheHit = {
            usageRevision: snapshot.revision,
            selectedWindow,
            trendStartMs: trend.start,
            trendEndMs: trend.end,
            finalizedSelectedSession: resolvedSelectedSession,
            finalizedSelectedAccount: res.finalizedSelectedAccount,
            trendSeries: res.trendSeries,
            sourcesBreakdown: res.sourcesBreakdown,
            modelBreakdown: res.modelBreakdown,
            topConversations: res.topConversations || [],
            topWorkspaces: res.topWorkspaces || [],
          };
        } else {
          anyCachedRangeExpired = true;
        }
      }
    }
    if (cacheHit) {
      ranges[rangeKey] = packSlice(cacheHit);
    } else {
      uncachedStates.push({
        rangeKey,
        selectedWindow,
        isAll: rangeKey === 'all',
        startMs: selectedWindow.startMs,
        endMs: selectedWindow.endMs,
        accountBucket: createUsageBucket(),
        sessionBucket: createUsageBucket(),
        perModelStats: new Map(),
        perSourceStats: new Map(),
        perConvStats: new Map(),
        perWorkspaceStats: new Map(),
        selectedWindowSteps: [],
        earliestMs: Infinity,
        latestMs: 0,
      });
    }
  }

  if (sameSnapshot && anyCachedRangeExpired) {
    snapshot.revision = ++usageSnapshotRevisionSeq;
    snapshot.ranges.clear();
    snapshot.selectedRanges.clear();
    usageRevision = snapshot.revision;
    uncachedStates.length = 0;
    for (const rangeKey of CONSUMPTION_PRESET_RANGE_KEYS) {
      delete ranges[rangeKey];
      const selectedWindow = presetWindowsByKey.get(rangeKey);
      uncachedStates.push({
        rangeKey,
        selectedWindow,
        isAll: rangeKey === 'all',
        startMs: selectedWindow.startMs,
        endMs: selectedWindow.endMs,
        accountBucket: createUsageBucket(),
        sessionBucket: createUsageBucket(),
        perModelStats: new Map(),
        perSourceStats: new Map(),
        perConvStats: new Map(),
        perWorkspaceStats: new Map(),
        selectedWindowSteps: [],
        earliestMs: Infinity,
        latestMs: 0,
      });
    }
  }

  if (uncachedStates.length > 0) {

    const uCount = uncachedStates.length;
    const sortedUncached = uncachedStates.slice().sort((a, b) => {
      if (a.isAll !== b.isAll) return a.isAll ? 1 : -1;
      if (b.startMs !== a.startMs) return b.startMs - a.startMs;
      return a.endMs - b.endMs;
    });
    let isNestedIntervals = uCount >= 2;
    for (let u = 0; u < uCount - 1; u++) {
      const cur = sortedUncached[u];
      const nxt = sortedUncached[u + 1];
      if (cur.isAll) {
        isNestedIntervals = false;
        break;
      }
      if (!nxt.isAll && (cur.startMs < nxt.startMs || cur.endMs > nxt.endMs)) {
        isNestedIntervals = false;
        break;
      }
    }

    if (isNestedIntervals) {
      const partCount = uCount;
      const parts = new Array(partCount);
      for (let p = 0; p < partCount; p++) {
        parts[p] = {
          accountBucket: createUsageBucket(),
          sessionBucket: createUsageBucket(),
          perModelStats: new Map(),
          perSourceStats: new Map(),
          perConvStats: new Map(),
          perWorkspaceStats: new Map(),
          trendCollector: uaCreateTrendStepCollector(),
          earliestMs: Infinity,
          latestMs: 0,
        };
      }
      const pIsAll = new Uint8Array(partCount);
      const pStart = new Float64Array(partCount);
      const pEnd = new Float64Array(partCount);
      for (let p = 0; p < partCount; p++) {
        pIsAll[p] = sortedUncached[p].isAll ? 1 : 0;
        pStart[p] = sortedUncached[p].startMs;
        pEnd[p] = sortedUncached[p].endMs;
      }
      const widestIsAll = pIsAll[partCount - 1] === 1;
      const widestStart = pStart[partCount - 1];
      const widestEnd = pEnd[partCount - 1];

      const pAddedAcc = new Uint8Array(partCount);
      const pAddedSes = new Uint8Array(partCount);
      const pCalls = new Int32Array(partCount);
      const pIn = new Float64Array(partCount);
      const pCache = new Float64Array(partCount);
      const pResp = new Float64Array(partCount);
      const pThink = new Float64Array(partCount);
      const pTotal = new Float64Array(partCount);
      const pCost = new Float64Array(partCount);
      const pUnpriced = new Int32Array(partCount);
      const pMaxTs = new Float64Array(partCount);

      for (let eIdx = 0; eIdx < precollectedEntries.length; eIdx++) {
        const entry = precollectedEntries[eIdx];
        const steps = entry.steps || [];
        if (steps.length === 0) continue;

        const bounds = getStepsTimeBounds(steps);
        let minActiveP = -1;
        for (let p = 0; p < partCount; p++) {
          if (pIsAll[p] || (bounds.maxMs > 0 && bounds.maxMs >= pStart[p] && bounds.minMs <= pEnd[p])) {
            minActiveP = p;
            break;
          }
        }
        if (minActiveP < 0) continue;

        const { cascadeId, isCurrentConv } = entry;
        const cidTrimmed = String(cascadeId || '').trim();
        const srcKey = entry.appSource || 'standalone';
        const srcName = USAGE_SOURCE_LABELS[srcKey] || `Antigravity (${srcKey})`;
        const normWs = normalizeWorkspaceBucket(entry.workspaceUri);

        for (let p = minActiveP; p < partCount; p++) {
          pAddedAcc[p] = 0;
          pAddedSes[p] = 0;
          pCalls[p] = 0;
          pIn[p] = 0;
          pCache[p] = 0;
          pResp[p] = 0;
          pThink[p] = 0;
          pTotal[p] = 0;
          pCost[p] = 0;
          pUnpriced[p] = 0;
          pMaxTs[p] = 0;
        }

        for (let sIdx = 0; sIdx < steps.length; sIdx++) {
          const st = steps[sIdx];
          if (!st || typeof st !== 'object') continue;
          const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
          if (!widestIsAll && (tMs <= 0 || tMs < widestStart || tMs > widestEnd)) continue;

          let targetP = -1;
          for (let p = minActiveP; p < partCount; p++) {
            if (pIsAll[p] || (tMs > 0 && tMs >= pStart[p] && tMs <= pEnd[p])) {
              targetP = p;
              break;
            }
          }
          if (targetP < 0) continue;

          const mInfo = resolveStepModel(st);
          const inTok = safeTok(st.inputTokens);
          const cacheTok = safeTok(st.cacheReadTokens);
          const outTok = safeTok(st.outputTokens);
          const thinkTok = safeTok(st.thinkingTokens);
          const respTok =
            st.responseTokens !== undefined && st.responseTokens !== null
              ? safeTok(st.responseTokens)
              : Math.max(0, outTok - thinkTok);
          const stepTotalTokens = inTok + cacheTok + outTok;
          const stepCost = uaComputeStepCostFast(st, mInfo.pricing, inTok, cacheTok, outTok);
          const resolvedCost = Number.isFinite(stepCost) ? stepCost : 0;
          const unpriced = stepCost === null ? 1 : 0;
          const savedCost = mInfo.pricing
            ? (cacheTok / 1_000_000) * Math.max(0, mInfo.pricing.input - mInfo.pricing.cache)
            : 0;
          const speedTtft = uaComputeStepSpeedAndTtft(st);
          const speedRate = speedTtft.speedRate;
          const formattedResp = st.responseModel ? uaFormatUpstreamCached(st.responseModel, mInfo) : '';

          const part = parts[targetP];
          if (!pAddedAcc[targetP] && cascadeId) {
            part.accountBucket.conversationsSet.add(cascadeId);
            pAddedAcc[targetP] = 1;
          }
          accumulateStepScalarsIntoBucket(
            part.accountBucket,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            stepTotalTokens,
            resolvedCost,
            savedCost,
            unpriced,
            speedRate
          );
          if (isCurrentConv) {
            if (!pAddedSes[targetP] && cascadeId) {
              part.sessionBucket.conversationsSet.add(cascadeId);
              pAddedSes[targetP] = 1;
            }
            accumulateStepScalarsIntoBucket(
              part.sessionBucket,
              inTok,
              cacheTok,
              outTok,
              thinkTok,
              respTok,
              stepTotalTokens,
              resolvedCost,
              savedCost,
              unpriced,
              speedRate
            );
          }
          if (tMs > 0) {
            if (tMs < part.earliestMs) part.earliestMs = tMs;
            if (tMs > part.latestMs && tMs <= MAX_TREND_TIMESTAMP_MS) part.latestMs = tMs;
            uaPushTrendStep(
              part.trendCollector,
              tMs,
              inTok,
              cacheTok,
              outTok,
              thinkTok,
              respTok,
              resolvedCost,
              unpriced,
              mInfo,
              formattedResp
            );
          }
          pCalls[targetP] += 1;
          pIn[targetP] += inTok;
          pCache[targetP] += cacheTok;
          pResp[targetP] += respTok;
          pThink[targetP] += thinkTok;
          pTotal[targetP] += stepTotalTokens;
          pCost[targetP] += resolvedCost;
          pUnpriced[targetP] += unpriced;
          if (tMs > pMaxTs[targetP]) pMaxTs[targetP] = tMs;
          accumulateStepIntoModelMap(
            part.perModelStats,
            st,
            mInfo,
            stepCost,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            stepTotalTokens,
            speedTtft,
            formattedResp
          );
        }

        for (let p = minActiveP; p < partCount; p++) {
          if (pCalls[p] <= 0) continue;
          const part = parts[p];
          accumulateEntryScalarsIntoSourceMap(
            part.perSourceStats,
            srcKey,
            srcName,
            pCalls[p],
            pIn[p],
            pCache[p],
            pResp[p],
            pThink[p],
            pTotal[p],
            pCost[p],
            pUnpriced[p]
          );
          accumulateEntryScalarsIntoConversationMap(
            part.perConvStats,
            entry,
            cidTrimmed,
            srcKey,
            srcName,
            pCalls[p],
            pIn[p],
            pCache[p],
            pResp[p],
            pThink[p],
            pTotal[p],
            pCost[p],
            pUnpriced[p],
            pMaxTs[p]
          );
          accumulateEntryScalarsIntoWorkspaceMap(
            part.perWorkspaceStats,
            normWs,
            cidTrimmed,
            pCalls[p],
            pIn[p],
            pCache[p],
            pResp[p],
            pThink[p],
            pTotal[p],
            pCost[p],
            pUnpriced[p],
            pMaxTs[p]
          );
        }
      }

      const mergeUsageBucketInto = (dst, src, speedChunks) => {
        dst.calls += src.calls;
        dst.inputTokens += src.inputTokens;
        dst.cacheReadTokens += src.cacheReadTokens;
        dst.outputTokens += src.outputTokens;
        dst.thinkingTokens += src.thinkingTokens;
        dst.responseTokens += src.responseTokens;
        dst.totalTokens += src.totalTokens;
        dst.costUsd += src.costUsd;
        dst.unpricedCalls += src.unpricedCalls;
        dst.savedCostUsd += src.savedCostUsd;
        for (const cid of src.conversationsSet) dst.conversationsSet.add(cid);
        if (src.speedRates.length > 0) speedChunks.push(src.speedRates);
      };

      const mergeSourceStatsInto = (dstMap, srcMap) => {
        for (const [k, s] of srcMap) {
          let dst = dstMap.get(k);
          if (!dst) {
            dst = { ...s };
            dstMap.set(k, dst);
          } else {
            dst.calls += s.calls;
            dst.inputTokens += s.inputTokens;
            dst.cacheReadTokens += s.cacheReadTokens;
            dst.responseTokens += s.responseTokens;
            dst.thinkingTokens += s.thinkingTokens;
            dst.totalTokens += s.totalTokens;
            dst.costUsd += s.costUsd;
            dst.unpricedCalls += s.unpricedCalls;
          }
        }
      };

      const mergeConvStatsInto = (dstMap, srcMap) => {
        for (const [k, s] of srcMap) {
          let dst = dstMap.get(k);
          if (!dst) {
            dst = { ...s };
            dstMap.set(k, dst);
          } else {
            if (!dst.title && s.title) dst.title = s.title;
            dst.calls += s.calls;
            dst.inputTokens += s.inputTokens;
            dst.cacheReadTokens += s.cacheReadTokens;
            dst.responseTokens += s.responseTokens;
            dst.thinkingTokens += s.thinkingTokens;
            dst.totalTokens += s.totalTokens;
            dst.costUsd += s.costUsd;
            dst.unpricedCalls += s.unpricedCalls;
            if (s.lastTimestampMs > dst.lastTimestampMs) dst.lastTimestampMs = s.lastTimestampMs;
          }
        }
      };

      const mergeWorkspaceStatsInto = (dstMap, srcMap) => {
        for (const [k, s] of srcMap) {
          let dst = dstMap.get(k);
          if (!dst) {
            dst = { ...s, sessionIds: new Set(s.sessionIds) };
            dstMap.set(k, dst);
          } else {
            for (const sid of s.sessionIds) dst.sessionIds.add(sid);
            dst.calls += s.calls;
            dst.inputTokens += s.inputTokens;
            dst.cacheReadTokens += s.cacheReadTokens;
            dst.responseTokens += s.responseTokens;
            dst.thinkingTokens += s.thinkingTokens;
            dst.totalTokens += s.totalTokens;
            dst.costUsd += s.costUsd;
            dst.unpricedCalls += s.unpricedCalls;
            if (s.lastTimestampMs >= dst.lastTimestampMs) {
              dst.lastTimestampMs = s.lastTimestampMs;
              if (s.latestCascadeId) dst.latestCascadeId = s.latestCascadeId;
            }
          }
        }
      };

      const mergeModelStatsInto = (dstMap, srcMap, rateChunksByModel) => {
        for (const [k, s] of srcMap) {
          let dst = dstMap.get(k);
          if (!dst) {
            dst = {
              label: s.label,
              shortName: s.shortName,
              fallbackModelId: s.fallbackModelId,
              upstreamModelCounts: new Map(s.upstreamModelCounts),
              family: s.family,
              calls: s.calls,
              inputTokens: s.inputTokens,
              cacheReadTokens: s.cacheReadTokens,
              outputTokens: s.outputTokens,
              thinkingTokens: s.thinkingTokens,
              responseTokens: s.responseTokens,
              totalTokens: s.totalTokens,
              costUsd: s.costUsd,
              unpricedCalls: s.unpricedCalls,
              ttftSumSec: s.ttftSumSec,
              ttftSampleCount: s.ttftSampleCount,
              speedTokens: s.speedTokens,
              speedSeconds: s.speedSeconds,
              speedSampleCount: s.speedSampleCount,
              speedExcludedCount: s.speedExcludedCount,
              speedExcludedReasons: { ...s.speedExcludedReasons },
              speedRates: [],
              anomalySteps: s.anomalySteps,
              anomalyCount: s.anomalyCount,
              anomalyDangerCount: s.anomalyDangerCount,
              anomalyTotalDelaySec: s.anomalyTotalDelaySec,
              anomalyByKind: { ...s.anomalyByKind },
            };
            dstMap.set(k, dst);
            rateChunksByModel.set(k, s.speedRates.length > 0 ? [s.speedRates] : []);
          } else {
            for (const [uName, uCnt] of s.upstreamModelCounts) {
              dst.upstreamModelCounts.set(uName, (dst.upstreamModelCounts.get(uName) || 0) + uCnt);
            }
            dst.calls += s.calls;
            dst.inputTokens += s.inputTokens;
            dst.cacheReadTokens += s.cacheReadTokens;
            dst.outputTokens += s.outputTokens;
            dst.thinkingTokens += s.thinkingTokens;
            dst.responseTokens += s.responseTokens;
            dst.totalTokens += s.totalTokens;
            dst.costUsd += s.costUsd;
            dst.unpricedCalls += s.unpricedCalls;
            dst.ttftSumSec += s.ttftSumSec;
            dst.ttftSampleCount += s.ttftSampleCount;
            dst.speedTokens += s.speedTokens;
            dst.speedSeconds += s.speedSeconds;
            dst.speedSampleCount += s.speedSampleCount;
            dst.speedExcludedCount += s.speedExcludedCount;
            for (const rk in s.speedExcludedReasons) {
              dst.speedExcludedReasons[rk] =
                (dst.speedExcludedReasons[rk] || 0) + s.speedExcludedReasons[rk];
            }
            if (s.speedRates.length > 0) rateChunksByModel.get(k).push(s.speedRates);
            dst.anomalySteps += s.anomalySteps;
            dst.anomalyCount += s.anomalyCount;
            dst.anomalyDangerCount += s.anomalyDangerCount;
            dst.anomalyTotalDelaySec += s.anomalyTotalDelaySec;
            for (const ak in s.anomalyByKind) {
              dst.anomalyByKind[ak] = (dst.anomalyByKind[ak] || 0) + s.anomalyByKind[ak];
            }
          }
        }
      };

      const cumAccount = createUsageBucket();
      const cumSession = createUsageBucket();
      const cumAccSpeedChunks = [];
      const cumSesSpeedChunks = [];
      const cumSources = new Map();
      const cumConvs = new Map();
      const cumWorkspaces = new Map();
      const cumModels = new Map();
      const cumModelRateChunks = new Map();
      const cumTrendChunks = [];
      let cumEarliest = Infinity;
      let cumLatest = 0;

      for (let p = 0; p < partCount; p++) {
        const part = parts[p];
        const sl = sortedUncached[p];
        mergeUsageBucketInto(cumAccount, part.accountBucket, cumAccSpeedChunks);
        mergeUsageBucketInto(cumSession, part.sessionBucket, cumSesSpeedChunks);
        mergeSourceStatsInto(cumSources, part.perSourceStats);
        mergeConvStatsInto(cumConvs, part.perConvStats);
        mergeWorkspaceStatsInto(cumWorkspaces, part.perWorkspaceStats);
        mergeModelStatsInto(cumModels, part.perModelStats, cumModelRateChunks);
        if (part.trendCollector.nums.length > 0) {
          cumTrendChunks.push(part.trendCollector);
        }
        if (part.earliestMs < cumEarliest) cumEarliest = part.earliestMs;
        if (part.latestMs > cumLatest) cumLatest = part.latestMs;

        const { trend, trendStartMs, trendEndMs, trendSeries } = buildUsageTrendSeries(
          sl.selectedWindow,
          sl.selectedWindow,
          { chunks: cumTrendChunks },
          nowMs,
          cumEarliest,
          cumLatest
        );
        const flatAccBucket = {
          ...cumAccount,
          speedRates: uaFlattenNumberChunks(cumAccSpeedChunks),
        };
        const flatSesBucket = {
          ...cumSession,
          speedRates: uaFlattenNumberChunks(cumSesSpeedChunks),
        };
        for (const [mKey, mObj] of cumModels) {
          const chunks = cumModelRateChunks.get(mKey);
          mObj.speedRates = chunks && chunks.length > 0 ? uaFlattenNumberChunks(chunks) : [];
        }
        const sliceResult = {
          usageRevision,
          selectedWindow: sl.selectedWindow,
          trendStartMs,
          trendEndMs,
          finalizedSelectedSession: finalizeUsageBucket(flatSesBucket),
          finalizedSelectedAccount: finalizeUsageBucket(flatAccBucket),
          trendSeries,
          sourcesBreakdown: finalizeSourcesBreakdown(cumSources),
          modelBreakdown: finalizeModelBreakdownMap(cumModels),
          topConversations: finalizeTopConversationsMap(cumConvs),
          topWorkspaces: finalizeTopWorkspacesMap(cumWorkspaces),
        };
        if (sameSnapshot) {
          snapshot.selectedRanges ??= new Map();
          snapshot.ranges.delete(sl.rangeKey);
          snapshot.selectedRanges.delete(sl.rangeKey);
          snapshot.selectedRanges.set(sl.rangeKey, {
            familySig,
            checkWindows: [sl.selectedWindow],
            selectedWindow: sl.selectedWindow,
            trend,
            result: sliceResult,
            earliest: cumEarliest,
            latest: cumLatest,
          });
          if (snapshot.selectedRanges.size > 16) {
            snapshot.selectedRanges.delete(snapshot.selectedRanges.keys().next().value);
          }
        }
        ranges[sl.rangeKey] = packSlice(sliceResult);
      }
      return { usageRevision, ranges };
    }

    const anyAllUncached = uncachedStates.some((u) => u.isAll);
    const matchingIdxs = new Array(uCount);
    const addedAcc = new Uint8Array(uCount);
    const addedSes = new Uint8Array(uCount);
    const eCalls = new Int32Array(uCount);
    const eIn = new Float64Array(uCount);
    const eCache = new Float64Array(uCount);
    const eResp = new Float64Array(uCount);
    const eThink = new Float64Array(uCount);
    const eTotal = new Float64Array(uCount);
    const eCost = new Float64Array(uCount);
    const eUnpriced = new Int32Array(uCount);
    const eMaxTs = new Float64Array(uCount);

    for (let eIdx = 0; eIdx < precollectedEntries.length; eIdx++) {
      const entry = precollectedEntries[eIdx];
      const steps = entry.steps || [];
      if (steps.length === 0) continue;

      const bounds = getStepsTimeBounds(steps);
      let matchLen = 0;
      let widestStartMs = Infinity;
      let widestEndMs = 0;
      for (let u = 0; u < uCount; u++) {
        const st = uncachedStates[u];
        if (st.isAll || (bounds.maxMs > 0 && bounds.maxMs >= st.startMs && bounds.minMs <= st.endMs)) {
          matchingIdxs[matchLen++] = u;
          if (!st.isAll) {
            if (st.startMs < widestStartMs) widestStartMs = st.startMs;
            if (st.endMs > widestEndMs) widestEndMs = st.endMs;
          }
        }
      }
      if (matchLen === 0) continue;

      const { cascadeId, isCurrentConv } = entry;
      const cidTrimmed = String(cascadeId || '').trim();
      const srcKey = entry.appSource || 'standalone';
      const srcName = USAGE_SOURCE_LABELS[srcKey] || `Antigravity (${srcKey})`;
      const normWs = normalizeWorkspaceBucket(entry.workspaceUri);

      for (let m = 0; m < matchLen; m++) {
        const u = matchingIdxs[m];
        addedAcc[u] = 0;
        addedSes[u] = 0;
        eCalls[u] = 0;
        eIn[u] = 0;
        eCache[u] = 0;
        eResp[u] = 0;
        eThink[u] = 0;
        eTotal[u] = 0;
        eCost[u] = 0;
        eUnpriced[u] = 0;
        eMaxTs[u] = 0;
      }

      for (let sIdx = 0; sIdx < steps.length; sIdx++) {
        const st = steps[sIdx];
        if (!st || typeof st !== 'object') continue;
        const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
        if (!anyAllUncached && (tMs <= 0 || tMs < widestStartMs || tMs > widestEndMs)) {
          continue;
        }

        const mInfo = resolveStepModel(st);
        const inTok = safeTok(st.inputTokens);
        const cacheTok = safeTok(st.cacheReadTokens);
        const outTok = safeTok(st.outputTokens);
        const thinkTok = safeTok(st.thinkingTokens);
        const respTok =
          st.responseTokens !== undefined && st.responseTokens !== null
            ? safeTok(st.responseTokens)
            : Math.max(0, outTok - thinkTok);
        const stepTotalTokens = inTok + cacheTok + outTok;
        const stepCost = uaComputeStepCostFast(st, mInfo.pricing, inTok, cacheTok, outTok);
        const resolvedCost = Number.isFinite(stepCost) ? stepCost : 0;
        const unpriced = stepCost === null ? 1 : 0;
        const savedCost = mInfo.pricing
          ? (cacheTok / 1_000_000) * Math.max(0, mInfo.pricing.input - mInfo.pricing.cache)
          : 0;
        const speedTtft = uaComputeStepSpeedAndTtft(st);
        const speedRate = speedTtft.speedRate;
        const formattedResp = st.responseModel ? uaFormatUpstreamCached(st.responseModel, mInfo) : '';

        let sharedTrendStep = null;
        for (let m = 0; m < matchLen; m++) {
          const u = matchingIdxs[m];
          const sl = uncachedStates[u];
          if (!sl.isAll && (tMs <= 0 || tMs < sl.startMs || tMs > sl.endMs)) continue;

          if (!addedAcc[u] && cascadeId) {
            sl.accountBucket.conversationsSet.add(cascadeId);
            addedAcc[u] = 1;
          }
          accumulateStepScalarsIntoBucket(
            sl.accountBucket,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            stepTotalTokens,
            resolvedCost,
            savedCost,
            unpriced,
            speedRate
          );
          if (isCurrentConv) {
            if (!addedSes[u] && cascadeId) {
              sl.sessionBucket.conversationsSet.add(cascadeId);
              addedSes[u] = 1;
            }
            accumulateStepScalarsIntoBucket(
              sl.sessionBucket,
              inTok,
              cacheTok,
              outTok,
              thinkTok,
              respTok,
              stepTotalTokens,
              resolvedCost,
              savedCost,
              unpriced,
              speedRate
            );
          }

          if (tMs > 0) {
            if (tMs < sl.earliestMs) sl.earliestMs = tMs;
            if (tMs > sl.latestMs && tMs <= MAX_TREND_TIMESTAMP_MS) sl.latestMs = tMs;
            if (!sharedTrendStep) {
              sharedTrendStep = {
                tMs,
                tokens: stepTotalTokens,
                inputTokens: inTok,
                cacheReadTokens: cacheTok,
                outputTokens: outTok,
                thinkingTokens: thinkTok,
                responseTokens: respTok,
                costUsd: resolvedCost,
                unpricedCalls: unpriced,
                mInfo,
                responseModel: st.responseModel || '',
              };
            }
            sl.selectedWindowSteps.push(sharedTrendStep);
          }

          eCalls[u] += 1;
          eIn[u] += inTok;
          eCache[u] += cacheTok;
          eResp[u] += respTok;
          eThink[u] += thinkTok;
          eTotal[u] += stepTotalTokens;
          eCost[u] += resolvedCost;
          eUnpriced[u] += unpriced;
          if (tMs > eMaxTs[u]) eMaxTs[u] = tMs;
          accumulateStepIntoModelMap(
            sl.perModelStats,
            st,
            mInfo,
            stepCost,
            inTok,
            cacheTok,
            outTok,
            thinkTok,
            respTok,
            stepTotalTokens,
            speedTtft,
            formattedResp
          );
        }
      }

      for (let m = 0; m < matchLen; m++) {
        const u = matchingIdxs[m];
        if (eCalls[u] <= 0) continue;
        const sl = uncachedStates[u];
        accumulateEntryScalarsIntoSourceMap(
          sl.perSourceStats,
          srcKey,
          srcName,
          eCalls[u],
          eIn[u],
          eCache[u],
          eResp[u],
          eThink[u],
          eTotal[u],
          eCost[u],
          eUnpriced[u]
        );
        accumulateEntryScalarsIntoConversationMap(
          sl.perConvStats,
          entry,
          cidTrimmed,
          srcKey,
          srcName,
          eCalls[u],
          eIn[u],
          eCache[u],
          eResp[u],
          eThink[u],
          eTotal[u],
          eCost[u],
          eUnpriced[u],
          eMaxTs[u]
        );
        accumulateEntryScalarsIntoWorkspaceMap(
          sl.perWorkspaceStats,
          normWs,
          cidTrimmed,
          eCalls[u],
          eIn[u],
          eCache[u],
          eResp[u],
          eThink[u],
          eTotal[u],
          eCost[u],
          eUnpriced[u],
          eMaxTs[u]
        );
      }
    }

    for (let u = 0; u < uCount; u++) {
      const sl = uncachedStates[u];
      const { trend, trendStartMs, trendEndMs, trendSeries } = buildUsageTrendSeries(
        sl.selectedWindow,
        sl.selectedWindow,
        sl.selectedWindowSteps,
        nowMs,
        sl.earliestMs,
        sl.latestMs
      );
      const sliceResult = {
        usageRevision,
        selectedWindow: sl.selectedWindow,
        trendStartMs,
        trendEndMs,
        finalizedSelectedSession: finalizeUsageBucket(sl.sessionBucket),
        finalizedSelectedAccount: finalizeUsageBucket(sl.accountBucket),
        trendSeries,
        sourcesBreakdown: finalizeSourcesBreakdown(sl.perSourceStats),
        modelBreakdown: finalizeModelBreakdownMap(sl.perModelStats),
        topConversations: finalizeTopConversationsMap(sl.perConvStats),
        topWorkspaces: finalizeTopWorkspacesMap(sl.perWorkspaceStats),
      };
      if (sameSnapshot) {
        snapshot.selectedRanges ??= new Map();
        snapshot.ranges.delete(sl.rangeKey);
        snapshot.selectedRanges.delete(sl.rangeKey);
        snapshot.selectedRanges.set(sl.rangeKey, {
          familySig,
          checkWindows: [sl.selectedWindow],
          selectedWindow: sl.selectedWindow,
          trend,
          result: sliceResult,
          earliest: sl.earliestMs,
          latest: sl.latestMs,
        });
        if (snapshot.selectedRanges.size > 16) {
          snapshot.selectedRanges.delete(snapshot.selectedRanges.keys().next().value);
        }
      }
      ranges[sl.rangeKey] = packSlice(sliceResult);
    }
  }

  return { usageRevision, ranges };
}
