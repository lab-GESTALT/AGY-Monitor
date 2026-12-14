import { SCHEMA_VERSION, round1 } from '../monitor/schema.mjs';
import { analyzeSnapshot } from '../monitor/analyzer.mjs';
import { computeSnapshotDelta, createSessionCurvesAccumulator, indexProcesses } from './delta.mjs';

const MIB = 1024 * 1024;
const MAX_HOOK_SUMMARY_CACHE = 4;
const MAX_REPORT_CACHE = 4;
const SCRATCH_CAP = 16384;
const hookSummaryCache = [];
const reportCache = [];
const scratchDurations = new Float64Array(SCRATCH_CAP);

function round3(value) {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : 0;
}

function percentileIndex(length, p) {
  return Math.min(length - 1, Math.max(0, Math.ceil((p / 100) * length) - 1));
}

export function percentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return 0;
  return round3(sortedValues[percentileIndex(sortedValues.length, p)]);
}

function quickselect3Way(arr, k, leftInit, rightInit) {
  let left = leftInit;
  let right = rightInit;
  while (left < right) {
    if (right - left <= 16) {
      for (let i = left + 1; i <= right; i += 1) {
        const val = arr[i];
        let j = i - 1;
        while (j >= left && arr[j] > val) {
          arr[j + 1] = arr[j];
          j -= 1;
        }
        arr[j + 1] = val;
      }
      return arr[k];
    }

    const mid = (left + right) >> 1;
    const pivot = arr[mid];
    let lt = left;
    let i = left;
    let gt = right;
    while (i <= gt) {
      const v = arr[i];
      if (v < pivot) {
        arr[i] = arr[lt];
        arr[lt] = v;
        lt += 1;
        i += 1;
      } else if (v > pivot) {
        arr[i] = arr[gt];
        arr[gt] = v;
        gt -= 1;
      } else {
        i += 1;
      }
    }

    if (k < lt) {
      right = lt - 1;
    } else if (k > gt) {
      left = gt + 1;
    } else {
      return arr[k];
    }
  }
  return arr[k];
}

function refsMatch(a, b) {
  const len = a.length;
  if (len !== b.length) return false;
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function cloneSummary(summary) {
  return {
    ...summary,
    byEvent: { ...summary.byEvent },
    byDecision: { ...summary.byDecision },
    byOutcome: { ...summary.byOutcome },
  };
}

export function summarizeHookOverhead(hookRecords = [], { budgetMs = 25 } = {}) {
  const valid = Array.isArray(hookRecords) ? hookRecords : [];
  const len = valid.length;

  if (len > 0) {
    for (let c = hookSummaryCache.length - 1; c >= 0; c -= 1) {
      const entry = hookSummaryCache[c];
      if (entry.budgetMs === budgetMs && refsMatch(valid, entry.refs)) {
        return cloneSummary(entry.result);
      }
    }
  }

  const durations = len === 0 ? null : len <= SCRATCH_CAP ? scratchDurations : new Float64Array(len);
  let durCount = 0;
  let sum = 0;
  let maxDuration = 0;

  let evPreToolUse = 0;
  let evPreInvocation = 0;
  let evSessionStart = 0;
  let decAllow = 0;
  let decNoop = 0;
  let decAsk = 0;
  let decDeny = 0;
  let decInject = 0;
  let outPass = 0;
  let outNoop = 0;
  let outRewrite = 0;
  let outAlert = 0;
  let outAsk = 0;
  let outDeny = 0;
  let extraEvents = null;
  let extraDecisions = null;
  let extraOutcomes = null;

  const curvesAcc = createSessionCurvesAccumulator(valid);
  let allFrozen = len > 0;

  for (let i = 0; i < len; i += 1) {
    const rec = valid[i];
    if (allFrozen && rec !== null && typeof rec === 'object' && !Object.isFrozen(rec)) {
      allFrozen = false;
    }

    const ev = rec?.event;
    if (ev === 'PreToolUse') evPreToolUse += 1;
    else if (ev === 'PreInvocation') evPreInvocation += 1;
    else if (ev === 'SessionStart') evSessionStart += 1;
    else {
      if (!extraEvents) extraEvents = {};
      const k = ev ? String(ev) : 'unknown';
      extraEvents[k] = (extraEvents[k] || 0) + 1;
    }

    const dec = rec?.decision;
    if (dec === 'allow') decAllow += 1;
    else if (dec === 'noop') decNoop += 1;
    else if (dec === 'ask') decAsk += 1;
    else if (dec === 'deny') decDeny += 1;
    else if (dec === 'inject') decInject += 1;
    else {
      if (!extraDecisions) extraDecisions = {};
      const k = dec ? String(dec) : 'unknown';
      extraDecisions[k] = (extraDecisions[k] || 0) + 1;
    }

    const out = rec?.outcome;
    if (out === 'pass') outPass += 1;
    else if (out === 'noop') outNoop += 1;
    else if (out === 'rewrite') outRewrite += 1;
    else if (out === 'alert') outAlert += 1;
    else if (out === 'ask') outAsk += 1;
    else if (out === 'deny') outDeny += 1;
    else {
      if (!extraOutcomes) extraOutcomes = {};
      const k = out ? String(out) : 'unknown';
      extraOutcomes[k] = (extraOutcomes[k] || 0) + 1;
    }

    const d = rec?.durationMs;
    if (typeof d === 'number' && Number.isFinite(d) && d >= 0) {
      durations[durCount] = d;
      durCount += 1;
      sum += d;
      if (d > maxDuration) maxDuration = d;
    }
    curvesAcc.ingest(rec);
  }

  const byEvent = extraEvents || {};
  if (evPreToolUse) byEvent.PreToolUse = (byEvent.PreToolUse || 0) + evPreToolUse;
  if (evPreInvocation) byEvent.PreInvocation = (byEvent.PreInvocation || 0) + evPreInvocation;
  if (evSessionStart) byEvent.SessionStart = (byEvent.SessionStart || 0) + evSessionStart;

  const byDecision = extraDecisions || {};
  if (decAllow) byDecision.allow = (byDecision.allow || 0) + decAllow;
  if (decNoop) byDecision.noop = (byDecision.noop || 0) + decNoop;
  if (decAsk) byDecision.ask = (byDecision.ask || 0) + decAsk;
  if (decDeny) byDecision.deny = (byDecision.deny || 0) + decDeny;
  if (decInject) byDecision.inject = (byDecision.inject || 0) + decInject;

  const byOutcome = extraOutcomes || {};
  if (outPass) byOutcome.pass = (byOutcome.pass || 0) + outPass;
  if (outNoop) byOutcome.noop = (byOutcome.noop || 0) + outNoop;
  if (outRewrite) byOutcome.rewrite = (byOutcome.rewrite || 0) + outRewrite;
  if (outAlert) byOutcome.alert = (byOutcome.alert || 0) + outAlert;
  if (outAsk) byOutcome.ask = (byOutcome.ask || 0) + outAsk;
  if (outDeny) byOutcome.deny = (byOutcome.deny || 0) + outDeny;

  let p50Ms = 0;
  let p95Ms = 0;
  let p99Ms = 0;
  let maxMs = 0;
  let meanMs = 0;
  let withinBudget = true;

  if (durCount > 0) {
    const idx50 = percentileIndex(durCount, 50);
    const idx95 = percentileIndex(durCount, 95);
    const idx99 = percentileIndex(durCount, 99);
    p50Ms = round3(quickselect3Way(durations, idx50, 0, durCount - 1));
    p95Ms =
      idx95 === idx50
        ? p50Ms
        : round3(quickselect3Way(durations, idx95, idx50 + 1, durCount - 1));
    p99Ms =
      idx99 === idx95
        ? p95Ms
        : round3(quickselect3Way(durations, idx99, idx95 + 1, durCount - 1));
    maxMs = round3(maxDuration);
    meanMs = round3(sum / durCount);
    withinBudget = p95Ms < budgetMs;
  }

  const result = {
    totalCalls: len,
    byEvent,
    byDecision,
    byOutcome,
    p50Ms,
    p95Ms,
    p99Ms,
    maxMs,
    meanMs,
    budgetMs,
    withinBudget,
    sessionCurves: curvesAcc.finalize(),
  };

  if (allFrozen) {
    if (hookSummaryCache.length >= MAX_HOOK_SUMMARY_CACHE) {
      hookSummaryCache.shift();
    }
    hookSummaryCache.push({ budgetMs, refs: valid.slice(), result });
    return cloneSummary(result);
  }

  return result;
}

function unwrapSnapshot(record) {
  return record?.snapshot ? record.snapshot : record;
}

export function buildOverheadReport({
  snapshotRecords = [],
  hookRecords = [],
  window = 20,
  hookBudgetMs = 25,
} = {}) {
  const safeWindow = Math.max(1, Math.floor(window || 20));
  const rawSnapshots = Array.isArray(snapshotRecords) ? snapshotRecords : [];
  const rawHooks = Array.isArray(hookRecords) ? hookRecords : [];
  const slicedRawSnapshots = rawSnapshots.slice(-safeWindow);

  if (slicedRawSnapshots.length > 0 || rawHooks.length > 0) {
    for (let c = reportCache.length - 1; c >= 0; c -= 1) {
      const entry = reportCache[c];
      if (
        entry.safeWindow === safeWindow &&
        entry.hookBudgetMs === hookBudgetMs &&
        refsMatch(slicedRawSnapshots, entry.snapshotRefs) &&
        refsMatch(rawHooks, entry.hookRefs)
      ) {
        return {
          ...entry.report,
          generatedAt: new Date().toISOString(),
          hookOverhead: cloneSummary(entry.report.hookOverhead),
        };
      }
    }
  }

  const recentSnapshots = [];
  let allSnapshotsFrozen = true;
  for (let i = 0; i < slicedRawSnapshots.length; i += 1) {
    const rec = slicedRawSnapshots[i];
    if (allSnapshotsFrozen && rec !== null && typeof rec === 'object' && !Object.isFrozen(rec)) {
      allSnapshotsFrozen = false;
    }
    const unwrapped = unwrapSnapshot(rec);
    if (unwrapped) recentSnapshots.push(unwrapped);
  }

  const slices = [];
  if (recentSnapshots.length > 1) {
    let prevMap = indexProcesses(recentSnapshots[0]);
    for (let i = 1; i < recentSnapshots.length; i += 1) {
      const currMap = indexProcesses(recentSnapshots[i]);
      slices.push(computeSnapshotDelta(recentSnapshots[i - 1], recentSnapshots[i], { prevMap, currMap }));
      prevMap = currMap;
    }
  }

  const aggMap = new Map();
  let spanSec = 0;
  let netFreeRamMb = 0;
  let netVramMb = null;
  let netMagpieMb = 0;
  let netCodexMb = 0;
  let netBrainConvMb = 0;
  let consecutiveRamDrops = 0;
  let maxConsecutiveRamDrops = 0;

  for (let s = 0; s < slices.length; s += 1) {
    const slice = slices[s];
    spanSec = round1(spanSec + slice.deltaSec);
    netFreeRamMb = round1(netFreeRamMb + slice.host.deltaFreeRamMb);
    if (slice.host.deltaVramMb !== null) {
      netVramMb = round1((netVramMb ?? 0) + slice.host.deltaVramMb);
    }
    netMagpieMb = round1(netMagpieMb + slice.host.deltaMagpieUsageMb);
    netCodexMb = round1(netCodexMb + slice.host.deltaCodexDbMb);
    netBrainConvMb = round1(netBrainConvMb + slice.host.deltaBrainConvMb);

    if (slice.host.deltaFreeRamMb < -10) {
      consecutiveRamDrops += 1;
      if (consecutiveRamDrops > maxConsecutiveRamDrops) {
        maxConsecutiveRamDrops = consecutiveRamDrops;
      }
    } else {
      consecutiveRamDrops = 0;
    }

    const procs = slice.processes;
    for (let pIdx = 0; pIdx < procs.length; pIdx += 1) {
      const proc = procs[pIdx];
      const key = `${proc.pid}:${String(proc.name || '').toLowerCase()}`;
      let agg = aggMap.get(key);
      if (!agg) {
        agg = {
          pid: proc.pid,
          name: proc.name,
          deltaCpuSec: 0,
          deltaRamMb: 0,
          deltaReadMb: 0,
          deltaWriteMb: 0,
          deltaIoMb: 0,
          deltaPageFaults: 0,
          deltaHandles: 0,
          peakRamMb: proc.currRamMb,
          restartedCount: 0,
        };
        aggMap.set(key, agg);
      }
      agg.deltaCpuSec = round1(agg.deltaCpuSec + proc.deltaCpuSec);
      agg.deltaRamMb = round1(agg.deltaRamMb + proc.deltaRamMb);
      agg.deltaReadMb = round1(agg.deltaReadMb + proc.deltaReadMb);
      agg.deltaWriteMb = round1(agg.deltaWriteMb + proc.deltaWriteMb);
      agg.deltaIoMb = round1(agg.deltaReadMb + agg.deltaWriteMb);
      agg.deltaPageFaults += proc.deltaPageFaults;
      agg.deltaHandles += proc.deltaHandles;
      if (proc.currRamMb > agg.peakRamMb) agg.peakRamMb = proc.currRamMb;
      if (proc.restarted) agg.restartedCount += 1;
    }
  }

  const aggregated = [...aggMap.values()];
  const topSpenders = {
    byCpuDelta: [...aggregated]
      .sort((a, b) => b.deltaCpuSec - a.deltaCpuSec)
      .slice(0, 6),
    byRamDelta: aggregated
      .filter((p) => p.deltaRamMb > 0)
      .sort((a, b) => b.deltaRamMb - a.deltaRamMb)
      .slice(0, 6),
    byIoDelta: [...aggregated]
      .sort((a, b) => b.deltaIoMb - a.deltaIoMb)
      .slice(0, 6),
    byWriteDelta: [...aggregated]
      .filter((p) => p.deltaWriteMb > 0)
      .sort((a, b) => b.deltaWriteMb - a.deltaWriteMb)
      .slice(0, 6),
  };

  const latestSnap = recentSnapshots[recentSnapshots.length - 1] || null;
  const latestAnalysis = latestSnap ? analyzeSnapshot(latestSnap) : null;
  const hookOverhead = summarizeHookOverhead(rawHooks, { budgetMs: hookBudgetMs });

  const deterioratingTrends = [];

  if (slices.length > 0 && (netFreeRamMb <= -512 || maxConsecutiveRamDrops >= 3)) {
    deterioratingTrends.push({
      id: 'ram-drain',
      severity: netFreeRamMb <= -1536 ? 'critical' : 'warning',
      summary: `时间窗内可用物理内存净下降 ${Math.abs(netFreeRamMb)} MB（连续下降切片=${maxConsecutiveRamDrops}）`,
      action: '排查 Top RAM 增量进程，回收已完工子代理并关闭闲置浏览器或重复构建任务。',
      evidence: { netFreeRamMb, maxConsecutiveRamDrops },
    });
  }

  if (slices.length > 0 && netVramMb !== null && netVramMb >= 512) {
    deterioratingTrends.push({
      id: 'vram-growth',
      severity: 'warning',
      summary: `时间窗内 GPU 显存净增长 ${netVramMb} MiB`,
      action: '检查 Electron/浏览器 WebGL 合成窗口与多虚拟屏状态，必要时重启重绘异常窗口。',
      evidence: { netVramMb },
    });
  }

  const topIoProc = topSpenders.byIoDelta[0];
  const topIoRateMbPerSec = topIoProc && spanSec > 0 ? round1(topIoProc.deltaIoMb / spanSec) : 0;
  if (topIoProc && (topIoProc.deltaIoMb >= 200 || topIoRateMbPerSec >= 5)) {
    deterioratingTrends.push({
      id: 'high-io-burn',
      severity: topIoProc.deltaIoMb >= 1024 ? 'critical' : 'warning',
      summary: `进程 ${topIoProc.name} (PID ${topIoProc.pid}) 在时间窗内产生 ${topIoProc.deltaIoMb} MB 磁盘 I/O（读 ${topIoProc.deltaReadMb} MB / 写 ${topIoProc.deltaWriteMb} MB，${topIoRateMbPerSec} MB/s）`,
      action: '核查该进程是否存在未轮转日志、全目录扫描或跨宿主 SQLite 写放大。',
      evidence: {
        pid: topIoProc.pid,
        name: topIoProc.name,
        deltaIoMb: topIoProc.deltaIoMb,
        deltaReadMb: topIoProc.deltaReadMb,
        deltaWriteMb: topIoProc.deltaWriteMb,
        rateMbPerSec: topIoRateMbPerSec,
      },
    });
  }

  const maxKbPerTurn = hookOverhead.sessionCurves.maxTranscriptKbPerTurn;
  const convs = hookOverhead.sessionCurves.conversations;
  let maxTranscriptBytes = 0;
  for (let i = 0; i < convs.length; i += 1) {
    if (convs[i].latestTranscriptBytes > maxTranscriptBytes) {
      maxTranscriptBytes = convs[i].latestTranscriptBytes;
    }
  }
  if (maxKbPerTurn >= 100 || maxTranscriptBytes >= 5 * MIB) {
    deterioratingTrends.push({
      id: 'transcript-growth-rate',
      severity: maxTranscriptBytes >= 10 * MIB ? 'critical' : 'warning',
      summary: `会话 transcript 增长速率偏高（峰值 ${maxKbPerTurn} KB/turn，最大体积 ${round1(maxTranscriptBytes / MIB)} MiB）`,
      action: '在里程碑节点直接交接开新会话并关闭旧会话页签，防止 Electron DOM/GPU 重绘风暴（/compact 不缩减本地状态）。',
      evidence: { maxKbPerTurn, maxTranscriptMb: round1(maxTranscriptBytes / MIB) },
    });
  }

  if (hookOverhead.sessionCurves.maxSubagentCount >= 15) {
    deterioratingTrends.push({
      id: 'subagent-accumulation',
      severity: hookOverhead.sessionCurves.maxSubagentCount >= 20 ? 'critical' : 'warning',
      summary: `单会话累计子代理峰值达 ${hookOverhead.sessionCurves.maxSubagentCount} 个`,
      action: '立即通过 manage_subagents kill 回收已完工非复用子代理。',
      evidence: { maxSubagentCount: hookOverhead.sessionCurves.maxSubagentCount },
    });
  }

  if (hookOverhead.totalCalls > 0 && !hookOverhead.withinBudget) {
    deterioratingTrends.push({
      id: 'hook-latency-budget-breach',
      severity: 'critical',
      summary: `插件热路径钩子 p95 延迟超预算（实测 ${hookOverhead.p95Ms} ms >= 预算 ${hookOverhead.budgetMs} ms）`,
      action: '运行 npm run bench:guard 定位热路径瓶颈并检查是否存在超大 transcript 同步扫描。',
      evidence: { p95Ms: hookOverhead.p95Ms, budgetMs: hookOverhead.budgetMs },
    });
  }

  if (slices.length > 0 && (netMagpieMb >= 2 || netCodexMb >= 20)) {
    deterioratingTrends.push({
      id: 'storage-bloat-growth',
      severity: 'warning',
      summary: `时间窗内本地持久化日志或状态库快速膨胀（Magpie +${netMagpieMb} MB，Codex +${netCodexMb} MB）`,
      action: '检查 Magpie preset 与 usage.jsonl 归档策略，并定期清理或归档 Codex 历史线程库。',
      evidence: { netMagpieMb, netCodexMb, netBrainConvMb },
    });
  }

  const recommendations = [];
  const seenActions = new Set();
  for (const item of deterioratingTrends) {
    if (!item?.action || seenActions.has(item.action)) continue;
    seenActions.add(item.action);
    recommendations.push({
      source: item.id,
      severity: item.severity,
      action: item.action,
    });
  }
  if (latestAnalysis?.findings) {
    for (const item of latestAnalysis.findings) {
      if (!item?.action || seenActions.has(item.action)) continue;
      seenActions.add(item.action);
      recommendations.push({
        source: item.id,
        severity: item.severity,
        action: item.action,
      });
    }
  }

  const mode =
    slices.length > 0
      ? 'window'
      : recentSnapshots.length === 1
        ? 'single-snapshot'
        : 'hooks-only';

  const report = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    mode,
    window: {
      snapshotCount: recentSnapshots.length,
      sliceCount: slices.length,
      spanSec,
      startAt: recentSnapshots[0]?.capturedAt || null,
      endAt: latestSnap?.capturedAt || null,
    },
    latestStatus: latestAnalysis?.status || (hookOverhead.withinBudget ? 'healthy' : 'critical'),
    latestMemory: latestSnap?.memory || null,
    latestGpu: latestSnap?.gpu || null,
    hostNetDelta:
      slices.length > 0
        ? {
            deltaFreeRamMb: netFreeRamMb,
            deltaVramMb: netVramMb,
            deltaMagpieUsageMb: netMagpieMb,
            deltaCodexDbMb: netCodexMb,
            deltaBrainConvMb: netBrainConvMb,
          }
        : null,
    topSpenders,
    latestSpenders: latestAnalysis?.topSpenders || { byCpu: [], byRam: [], byIo: [], byWriteRate: [] },
    latestFindings: latestAnalysis?.findings || [],
    deterioratingTrends,
    hookOverhead,
    recommendations,
  };

  if (allSnapshotsFrozen && (slicedRawSnapshots.length > 0 || rawHooks.length > 0)) {
    let allHooksFrozen = true;
    for (let i = 0; i < rawHooks.length; i += 1) {
      const h = rawHooks[i];
      if (h !== null && typeof h === 'object' && !Object.isFrozen(h)) {
        allHooksFrozen = false;
        break;
      }
    }
    if (allHooksFrozen) {
      if (reportCache.length >= MAX_REPORT_CACHE) {
        reportCache.shift();
      }
      reportCache.push({
        safeWindow,
        hookBudgetMs,
        snapshotRefs: slicedRawSnapshots.slice(),
        hookRefs: rawHooks.slice(),
        report,
      });
    }
  }

  return report;
}
