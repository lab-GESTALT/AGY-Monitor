export function formatHookSummary(summary, ledgerInfo = null) {
  const lines = [
    '=== Host Perf Guard 钩子自身开支摘要 ===',
    `总调用: ${summary.totalCalls} | 延迟预算 (< ${summary.budgetMs} ms p95): ${summary.withinBudget ? 'PASS' : 'BREACH'}`,
    `延迟分位: p50=${summary.p50Ms} ms | p95=${summary.p95Ms} ms | p99=${summary.p99Ms} ms | max=${summary.maxMs} ms | mean=${summary.meanMs} ms`,
  ];

  if (ledgerInfo) {
    lines.push(
      `账本占用: active=${ledgerInfo.activeBytes} B | archives=${ledgerInfo.archiveCount} | total=${ledgerInfo.totalBytes} B`
    );
  }

  const eventEntries = Object.entries(summary.byEvent || {});
  if (eventEntries.length > 0) {
    lines.push(`按事件分布: ${eventEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }

  const outcomeEntries = Object.entries(summary.byOutcome || {});
  if (outcomeEntries.length > 0) {
    lines.push(`按结果分布: ${outcomeEntries.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }

  const curves = summary.sessionCurves;
  if (curves && curves.conversations.length > 0) {
    lines.push(
      `会话曲线 (${curves.conversations.length} 会话): 峰值增长=${curves.maxTranscriptKbPerTurn} KB/turn | 子代理峰值=${curves.maxSubagentCount}`
    );
    for (const c of curves.conversations.slice(0, 5)) {
      lines.push(
        `  - ${c.conversationId}: transcript=${Math.round(c.latestTranscriptBytes / 1024)} KB (${c.transcriptKbPerTurn} KB/turn) | subagents=${c.subagentPeak}`
      );
    }
  }

  return lines.join('\n');
}

export function formatOverheadReport(report) {
  const lines = [
    `=== Antigravity 跨宿主性能开支与趋势归因报告 (${report.generatedAt}) ===`,
    `模式: ${report.mode} | 最新状态: ${String(report.latestStatus).toUpperCase()} | 快照数: ${report.window.snapshotCount} | 时间切片: ${report.window.sliceCount} (跨度 ${report.window.spanSec}s)`,
  ];

  if (report.latestMemory) {
    lines.push(
      `最新内存: 空闲 ${report.latestMemory.freeRamMb} MB / 总计 ${report.latestMemory.totalRamMb} MB (已用 ${report.latestMemory.usedPct}%)`
    );
  }
  if (report.latestGpu) {
    lines.push(
      `最新 GPU: ${report.latestGpu.name} | VRAM ${report.latestGpu.usedVramMb}/${report.latestGpu.totalVramMb} MiB | 利用率 ${report.latestGpu.utilPct}%`
    );
  }

  if (report.hostNetDelta) {
    const d = report.hostNetDelta;
    lines.push(
      `时间窗净变化: FreeRAM=${d.deltaFreeRamMb >= 0 ? '+' : ''}${d.deltaFreeRamMb} MB` +
        (d.deltaVramMb !== null ? ` | VRAM=${d.deltaVramMb >= 0 ? '+' : ''}${d.deltaVramMb} MiB` : '') +
        ` | Magpie=${d.deltaMagpieUsageMb >= 0 ? '+' : ''}${d.deltaMagpieUsageMb} MB | Codex=${d.deltaCodexDbMb >= 0 ? '+' : ''}${d.deltaCodexDbMb} MB`
    );
  }

  if (report.topSpenders?.byCpuDelta?.length > 0) {
    lines.push('时间窗 CPU 增量 Top 6:');
    for (const p of report.topSpenders.byCpuDelta) {
      lines.push(
        `  - ${p.name} (PID ${p.pid}): +${p.deltaCpuSec}s CPU | I/O +${p.deltaIoMb} MB (读 ${p.deltaReadMb} / 写 ${p.deltaWriteMb}) | RAM ${p.deltaRamMb >= 0 ? '+' : ''}${p.deltaRamMb} MB (峰值 ${p.peakRamMb} MB)`
      );
    }
  } else if (report.latestSpenders?.byCpu?.length > 0) {
    lines.push('单次快照实时单核 CPU Top 6:');
    for (const p of report.latestSpenders.byCpu) {
      lines.push(`  - ${p.name} (PID ${p.pid}): 单核 ${p.oneCorePct}% | RAM ${p.ramMb} MB | 累计 CPU ${p.cpuSec}s`);
    }
  }

  const h = report.hookOverhead;
  if (h) {
    lines.push(
      `插件自身开支: 调用=${h.totalCalls} | p50=${h.p50Ms} ms | p95=${h.p95Ms} ms | p99=${h.p99Ms} ms | 预算(<${h.budgetMs} ms)=${h.withinBudget ? 'PASS' : 'BREACH'}`
    );
  }

  if (report.deterioratingTrends.length === 0) {
    lines.push('趋势恶化项: 无明显恶化趋势。');
  } else {
    lines.push(`趋势恶化项 (${report.deterioratingTrends.length} 项):`);
    for (const t of report.deterioratingTrends) {
      lines.push(`  [${t.severity.toUpperCase()}] ${t.id}: ${t.summary}`);
    }
  }

  if (report.recommendations.length > 0) {
    lines.push(`可执行收敛建议 (${report.recommendations.length} 项):`);
    for (const r of report.recommendations) {
      lines.push(`  - [${r.severity.toUpperCase()}] (${r.source}) ${r.action}`);
    }
  }

  return lines.join('\n');
}
