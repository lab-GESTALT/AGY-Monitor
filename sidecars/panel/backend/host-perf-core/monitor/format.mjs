import { isHeadlessBrowserProcess, round1 } from './schema.mjs';

export function formatSnapshotReport(snapshot, analysis) {
  const lines = [
    `=== Antigravity 跨宿主性能快照报告 (${snapshot.capturedAt}) ===`,
    `健康状态: ${analysis.status.toUpperCase()} | 逻辑核心: ${snapshot.logicalCores} | 进程数: ${snapshot.totalProcessCount ?? 0} | 内存: 空闲 ${snapshot.memory.freeRamMb} MB / 总计 ${snapshot.memory.totalRamMb} MB (已用 ${snapshot.memory.usedPct}%)`,
  ];

  if (snapshot.gpu) {
    lines.push(
      `GPU: ${snapshot.gpu.name} | VRAM ${snapshot.gpu.usedVramMb}/${snapshot.gpu.totalVramMb} MiB | 利用率 ${snapshot.gpu.utilPct}% | 温度 ${snapshot.gpu.tempC} C | 功耗 ${snapshot.gpu.powerW} W`
    );
  }

  if (snapshot.disk) {
    lines.push(
      `物理磁盘 I/O: 写 ${snapshot.disk.physicalWriteMbPerSec} MB/s (${snapshot.disk.physicalWriteIops} IOPS) | 读 ${snapshot.disk.physicalReadMbPerSec} MB/s (${snapshot.disk.physicalReadIops} IOPS)`
    );
  }

  const agyRender = snapshot.antigravityRender;
  if (agyRender && (agyRender.processCount > 0 || agyRender.diskCacheMb > 0)) {
    lines.push(
      `Antigravity 渲染面: Renderer ${agyRender.rendererCount} 个 (RAM ${agyRender.rendererTotalRamMb} MB, 峰值 ${agyRender.rendererPeakRamMb} MB) | ` +
        `GPU 进程专用 VRAM ${agyRender.gpuProcessDedicatedVramMb} MB (总计 ${agyRender.totalDedicatedVramMb} MB, 共享 ${agyRender.totalSharedGpuMb} MB) | ` +
        `磁盘缓存 ${agyRender.diskCacheMb} MB`
    );
  }

  if (Array.isArray(snapshot.watched) && snapshot.watched.length > 0) {
    let headlessCount = 0;
    let headlessRamRaw = 0;
    for (let i = 0; i < snapshot.watched.length; i += 1) {
      const p = snapshot.watched[i];
      if (p && isHeadlessBrowserProcess(p.name, p.cmd)) {
        headlessCount += 1;
        headlessRamRaw += Number(p.ramMb) || 0;
      }
    }
    if (headlessCount > 0) {
      lines.push(`无头浏览器进程: ${headlessCount} 个 (合计 RAM ${round1(headlessRamRaw)} MB)`);
    }
  }

  if (Array.isArray(snapshot.displays) && snapshot.displays.length > 0) {
    const displayText = snapshot.displays
      .map((d) => `${d.Name || d.name}${d.CurrentRefreshRate ? ` @${d.CurrentRefreshRate}Hz` : ''}`)
      .join(' | ');
    lines.push(`显示适配器 (${snapshot.displays.length}): ${displayText}`);
  }

  if (snapshot.filesystem) {
    const brain = snapshot.filesystem.brain;
    const codex = snapshot.filesystem.codex;
    const orca = snapshot.filesystem.orca;
    const magpie = snapshot.filesystem.magpie;
    const largest = brain?.largestConversation;
    const taskLogs = brain?.taskLogs;
    lines.push(
      `宿主状态: Antigravity 会话=${brain?.conversationCount ?? 0}` +
        (largest ? ` (最大 ${largest.sizeMb} MB/${largest.files} 文件)` : '') +
        (taskLogs && taskLogs.totalFiles > 0
          ? ` | task 日志=${taskLogs.totalFiles} 个 (${taskLogs.totalMb} MB，超大 ${taskLogs.oversizedCount} 个)`
          : '') +
        ` | Codex DB=${codex?.threadHistoryMb ?? 0} MB / logs=${codex?.logsDbMb ?? 0} MB / WAL=${codex?.codexWalMb ?? 0} MB` +
        ` | Orca 最大阻塞=${orca?.maxStallMs ?? 0} ms` +
        ` | Magpie usage.jsonl=${magpie?.usageJsonlMb ?? 0} MB (preset=${magpie?.preset ?? 'n/a'})`
    );
    const workers = snapshot.filesystem.workers;
    if (workers?.antigravity?.sqliteAvailable || workers?.orca?.available) {
      const aw = workers.antigravity || {};
      const ow = workers.orca || {};
      lines.push(
        `孤儿代理与旧 Worker: AGY 已终止=${aw.killedCount ?? 0} (${aw.killedDiskMb ?? 0} MB) / 闲置旧子代理=${aw.staleIdleCount ?? 0} (${aw.staleIdleDiskMb ?? 0} MB) / Swarm 事件=${aw.swarmEventFiles ?? 0}` +
          (ow.available ? ` | Orca 未释放=${ow.unreleasedCount ?? 0} / 已释放=${ow.releasedCount ?? 0}` : '')
      );
    }
  }

  const topCpu = analysis?.topSpenders?.byCpu || [];
  if (topCpu.length > 0) {
    lines.push('实时单核 CPU 开支 Top 6:');
    for (const p of topCpu) {
      lines.push(
        `  - ${p.name} (PID ${p.pid}): 单核 ${p.oneCorePct}% | RAM ${p.ramMb} MB | 累计 CPU ${p.cpuSec}s`
      );
    }
  }

  const topIo = analysis?.topSpenders?.byIo || [];
  if (topIo.length > 0) {
    lines.push('累计磁盘 I/O 开支 Top 6:');
    for (const p of topIo) {
      lines.push(
        `  - ${p.name} (PID ${p.pid}): 总计 ${p.totalIoMb} MB (读 ${p.readMb} MB / 写 ${p.writeMb} MB) | 页错误 ${p.pageFaults}`
      );
    }
  }

  const topWriteRate = (analysis?.topSpenders?.byWriteRate || []).filter(
    (p) => Number(p.writeMbPerSec) >= 0.1
  );
  if (topWriteRate.length > 0) {
    lines.push('实时写入速率 Top 6:');
    for (const p of topWriteRate) {
      lines.push(
        `  - ${p.name} (PID ${p.pid}): 实时写 ${p.writeMbPerSec} MB/s | 累计写 ${p.writeMb} MB${p.writeOpsPerSec !== null && p.writeOpsPerSec !== undefined ? ` | 写操作 ${p.writeOpsPerSec}/s` : ''}`
      );
    }
  }

  if (!analysis.findings || analysis.findings.length === 0) {
    lines.push('异常检测: 无异常（宿主机运行健康）。');
  } else {
    lines.push(`异常检测 (${analysis.findings.length} 项):`);
    for (const f of analysis.findings) {
      lines.push(`  [${f.severity.toUpperCase()}] ${f.id}: ${f.summary}`);
      lines.push(`    建议: ${f.action}`);
    }
  }

  return lines.join('\n');
}
