import { SCHEMA_VERSION, round1 } from '../monitor/schema.mjs';
import { analyzeSnapshot } from '../monitor/analyzer.mjs';
import { computeSnapshotDelta, computeSessionCurves } from './delta.mjs';

const MIB = 1024 * 1024;

function round3(value) {
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : 0;
}

export function percentile(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return round3(sortedValues[idx]);
}

export function summarizeHookOverhead(hookRecords = [], { budgetMs = 25 } = {}) {
  const valid = Array.isArray(hookRecords) ? hookRecords : [];
  const durations = [];
  const byEvent = {};
  const byDecision = {};
  const byOutcome = {};

  for (const rec of valid) {
    const ev = String(rec?.event || 'unknown');
    byEvent[ev] = (byEvent[ev] || 0) + 1;
    const dec = String(rec?.decision || 'unknown');
    byDecision[dec] = (byDecision[dec] || 0) + 1;
    const out = String(rec?.outcome || 'unknown');
    byOutcome[out] = (byOutcome[out] || 0) + 1;
    if (typeof rec?.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs >= 0) {
      durations.push(rec.durationMs);
    }
  }

  durations.sort((a, b) => a - b);
  const sum = durations.reduce((acc, v) => acc + v, 0);
  const p50Ms = percentile(durations, 50);
  const p95Ms = percentile(durations, 95);
  const p99Ms = percentile(durations, 99);
  const maxMs = durations.length > 0 ? round3(durations[durations.length - 1]) : 0;
  const meanMs = durations.length > 0 ? round3(sum / durations.length) : 0;
  const withinBudget = durations.length === 0 ? true : p95Ms < budgetMs;

  return {
    totalCalls: valid.length,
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
    sessionCurves: computeSessionCurves(valid),
  };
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
  const recentSnapshots = (Array.isArray(snapshotRecords) ? snapshotRecords : [])
    .slice(-safeWindow)
    .map(unwrapSnapshot)
    .filter(Boolean);

  const slices = [];
  for (let i = 1; i < recentSnapshots.length; i += 1) {
    slices.push(computeSnapshotDelta(recentSnapshots[i - 1], recentSnapshots[i]));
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

  for (const slice of slices) {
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

    for (const proc of slice.processes) {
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
      agg.peakRamMb = Math.max(agg.peakRamMb, proc.currRamMb);
      if (proc.restarted) agg.restartedCount += 1;
    }
  }

  const aggregated = [...aggMap.values()];
  const topSpenders = {
    byCpuDelta: [...aggregated]
      .sort((a, b) => b.deltaCpuSec - a.deltaCpuSec)
      .slice(0, 6),
    byRamDelta: [...aggregated]
      .filter((p) => p.deltaRamMb > 0)
      .sort((a, b) => b.deltaRamMb - a.deltaRamMb)
      .slice(0, 6),
    byIoDelta: [...aggregated]
      .sort((a, b) => b.deltaIoMb - a.deltaIoMb)
      .slice(0, 6),
  };

  const latestSnap = recentSnapshots[recentSnapshots.length - 1] || null;
  const latestAnalysis = latestSnap ? analyzeSnapshot(latestSnap) : null;
  const hookOverhead = summarizeHookOverhead(hookRecords, { budgetMs: hookBudgetMs });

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
      summary: `进程 ${topIoProc.name} (PID ${topIoProc.pid}) 在时间窗内产生 ${topIoProc.deltaIoMb} MB 磁盘 I/O（${topIoRateMbPerSec} MB/s）`,
      action: '核查该进程是否存在未轮转日志、全目录扫描或跨宿主 SQLite 写放大。',
      evidence: {
        pid: topIoProc.pid,
        name: topIoProc.name,
        deltaIoMb: topIoProc.deltaIoMb,
        rateMbPerSec: topIoRateMbPerSec,
      },
    });
  }

  const maxKbPerTurn = hookOverhead.sessionCurves.maxTranscriptKbPerTurn;
  const maxTranscriptBytes = hookOverhead.sessionCurves.conversations.reduce(
    (max, c) => Math.max(max, c.latestTranscriptBytes),
    0
  );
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
  for (const item of [...deterioratingTrends, ...(latestAnalysis?.findings || [])]) {
    if (!item?.action || seenActions.has(item.action)) continue;
    seenActions.add(item.action);
    recommendations.push({
      source: item.id,
      severity: item.severity,
      action: item.action,
    });
  }

  const mode =
    slices.length > 0
      ? 'window'
      : recentSnapshots.length === 1
        ? 'single-snapshot'
        : 'hooks-only';

  return {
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
    latestSpenders: latestAnalysis?.topSpenders || { byCpu: [], byRam: [], byIo: [] },
    latestFindings: latestAnalysis?.findings || [],
    deterioratingTrends,
    hookOverhead,
    recommendations,
  };
}
