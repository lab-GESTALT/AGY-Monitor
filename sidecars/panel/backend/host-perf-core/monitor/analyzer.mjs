import {
  SCHEMA_VERSION,
  EXIT_CODES,
  DEFAULT_THRESHOLDS,
  round1,
  classifyAntigravityRole,
  summarizeAntigravityRender,
} from './schema.mjs';

const RUNAWAY_BG_CPU_EXCLUDED = new Set([
  'idle',
  'system',
  'memory compression',
  'antigravity',
  'language_server',
  'dwm',
  'magpie',
  'gwctlsrv',
  'chrome-headless-shell',
]);

function lower(value) {
  return String(value || '').toLowerCase();
}

function buildTopSpenders(snapshot) {
  const pool = new Map();
  for (const list of [snapshot.watched || [], snapshot.topCpu || [], snapshot.topRam || []]) {
    for (const p of list) {
      if (!p || typeof p.pid !== 'number') continue;
      if (!pool.has(p.pid)) {
        pool.set(p.pid, p);
      }
    }
  }
  const unique = [...pool.values()];

  const byCpu = [...unique]
    .sort((a, b) => (Number(b.oneCorePct) || 0) - (Number(a.oneCorePct) || 0))
    .slice(0, 6)
    .map((p) => ({
      pid: p.pid,
      name: p.name,
      oneCorePct: Number(p.oneCorePct) || 0,
      allCoresPct: Number(p.allCoresPct) || 0,
      cpuSec: Number(p.cpuSec) || 0,
      ramMb: Number(p.ramMb) || 0,
    }));

  const byRam = [...unique]
    .sort((a, b) => (Number(b.ramMb) || 0) - (Number(a.ramMb) || 0))
    .slice(0, 6)
    .map((p) => ({
      pid: p.pid,
      name: p.name,
      ramMb: Number(p.ramMb) || 0,
      oneCorePct: Number(p.oneCorePct) || 0,
      handles: Number(p.handles) || 0,
    }));

  const byIo = [...unique]
    .map((p) => ({
      pid: p.pid,
      name: p.name,
      readMb: Number(p.readMb) || 0,
      writeMb: Number(p.writeMb) || 0,
      totalIoMb: round1((Number(p.readMb) || 0) + (Number(p.writeMb) || 0)),
      pageFaults: Number(p.pageFaults) || 0,
    }))
    .sort((a, b) => b.totalIoMb - a.totalIoMb)
    .slice(0, 6);

  return { byCpu, byRam, byIo };
}

export function analyzeSnapshot(snapshot, customThresholds = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...customThresholds };
  const findings = [];
  const watched = Array.isArray(snapshot?.watched) ? snapshot.watched : [];
  const displays = Array.isArray(snapshot?.displays) ? snapshot.displays : [];

  const freeRamMb = snapshot?.memory?.freeRamMb;
  if (typeof freeRamMb === 'number') {
    if (freeRamMb < thresholds.criticalFreeRamMb) {
      findings.push({
        id: 'low-free-ram',
        severity: 'critical',
        category: 'memory',
        summary: `可用物理内存严重不足（剩余 ${freeRamMb} MB，严重阈值 ${thresholds.criticalFreeRamMb} MB）`,
        action: '立即通过 manage_subagents 回收已完工子代理，结束孤儿无头浏览器与冗余构建进程，再继续高负载任务。',
        evidence: { freeRamMb, thresholdMb: thresholds.criticalFreeRamMb },
      });
    } else if (freeRamMb < thresholds.warnFreeRamMb) {
      findings.push({
        id: 'low-free-ram',
        severity: 'warning',
        category: 'memory',
        summary: `可用物理内存偏低（剩余 ${freeRamMb} MB，预警阈值 ${thresholds.warnFreeRamMb} MB）`,
        action: '避免并行启动浏览器自动化或全核测试，及时关闭闲置标签页与已完成子代理。',
        evidence: { freeRamMb, thresholdMb: thresholds.warnFreeRamMb },
      });
    }

    if (freeRamMb < thresholds.warnFreeRamMb) {
      const extPool = new Map();
      for (const list of [snapshot?.topRam || [], watched]) {
        for (const p of list) {
          if (!p || typeof p.pid !== 'number') continue;
          const pname = lower(p.name);
          if (
            !pname ||
            pname === 'antigravity' ||
            pname === 'language_server' ||
            pname === 'memory compression'
          ) {
            continue;
          }
          const prev = extPool.get(p.pid);
          if (!prev || Number(p.ramMb || 0) > Number(prev.ramMb || 0)) {
            extPool.set(p.pid, p);
          }
        }
      }
      let topExt = null;
      for (const candidate of extPool.values()) {
        if (!topExt || Number(candidate.ramMb || 0) > Number(topExt.ramMb || 0)) {
          topExt = candidate;
        }
      }
      if (topExt && Number(topExt.ramMb || 0) >= thresholds.externalProcessRamSpikeMb) {
        const totalRamMb = Number(snapshot?.memory?.totalRamMb || 0);
        const ramMb = round1(Number(topExt.ramMb || 0));
        const ramPctOfTotal = totalRamMb > 0 ? round1((ramMb / totalRamMb) * 100) : 0;
        findings.push({
          id: 'external-memory-pressure-spike',
          severity: freeRamMb < thresholds.criticalFreeRamMb ? 'critical' : 'warning',
          category: 'memory',
          summary: `外部进程 ${topExt.name} (PID ${topExt.pid}) 占用 ${ramMb} MB 内存（约 ${ramPctOfTotal}%），导致宿主机可用内存降至 ${freeRamMb} MB`,
          action:
            '当前低内存主因来自外部进程瞬时高占用；Antigravity 守卫已自动收紧本地并发与子代理派生。待外部任务结束或空闲回收后内存会自动回落，期间请避免并行启动重测试或构建。',
          evidence: {
            processName: String(topExt.name || 'process'),
            pid: Number(topExt.pid || 0),
            ramMb,
            ramPctOfTotal,
            freeRamMb,
          },
        });
      }
    }
  }

  const pagefiles = Array.isArray(snapshot?.pagefiles) ? snapshot.pagefiles : [];
  const pagefileUsedMb = round1(
    pagefiles.reduce((sum, pf) => sum + Math.max(0, Number(pf?.CurrentUsage) || 0), 0)
  );
  let compressionRamMb = 0;
  for (const p of [...watched, ...(Array.isArray(snapshot?.topRam) ? snapshot.topRam : [])]) {
    if (lower(p?.name) === 'memory compression') {
      compressionRamMb = Math.max(compressionRamMb, Number(p?.ramMb) || 0);
    }
  }
  compressionRamMb = round1(compressionRamMb);
  if (
    pagefileUsedMb >= thresholds.pagefileUsedWarnMb ||
    compressionRamMb >= thresholds.memoryCompressionWarnMb
  ) {
    const swapCritical =
      pagefileUsedMb >= thresholds.pagefileUsedCriticalMb ||
      compressionRamMb >= thresholds.memoryCompressionCriticalMb ||
      (pagefileUsedMb >= thresholds.pagefileUsedWarnMb &&
        compressionRamMb >= thresholds.memoryCompressionWarnMb);
    findings.push({
      id: 'memory-compression-swap-thrash',
      severity: swapCritical ? 'critical' : 'warning',
      category: 'memory',
      summary: `检测到 Windows 内存压缩与页面文件换页压力升高（页面文件已用 ${pagefileUsedMb} MB，Memory Compression=${compressionRamMb} MB，物理空闲 ${snapshot?.memory?.freeRamMb ?? 0} MB）`,
      action:
        '宿主机已开始重度内存压缩与磁盘换页，建议立即关闭闲置高内存桌面应用或多余 IDE/浏览器标签，并回收已完工子代理。',
      evidence: {
        pagefileUsedMb,
        compressionRamMb,
        freeRamMb: snapshot?.memory?.freeRamMb ?? null,
        usedPct: snapshot?.memory?.usedPct ?? null,
      },
    });
  }

  const agyGpu = watched.find(
    (p) => lower(p.name) === 'antigravity' && lower(p.cmd).includes('--type=gpu-process')
  );
  const agyRenderers = watched.filter(
    (p) => lower(p.name) === 'antigravity' && lower(p.cmd).includes('--type=renderer')
  );
  const maxRendererWriteMb = agyRenderers.reduce((max, p) => Math.max(max, Number(p.writeMb) || 0), 0);
  const maxRendererOneCorePct = agyRenderers.reduce(
    (max, p) => Math.max(max, Number(p.oneCorePct) || 0),
    0
  );
  const hasLiveWriteRate = agyRenderers.some(
    (p) => typeof p.writeMbPerSec === 'number' && Number.isFinite(p.writeMbPerSec)
  );
  const maxRendererWriteMbPerSec = hasLiveWriteRate
    ? round1(
        agyRenderers.reduce(
          (max, p) => Math.max(max, Number.isFinite(Number(p.writeMbPerSec)) ? Number(p.writeMbPerSec) : 0),
          0
        )
      )
    : null;
  const dwm = watched.find((p) => lower(p.name) === 'dwm');
  const occlusionDisabled = Boolean(agyGpu && lower(agyGpu.cmd).includes('calculatenativewinocclusion'));

  const gpuAndDwmLockstep = Boolean(
    agyGpu &&
      dwm &&
      Number(agyGpu.oneCorePct) >= thresholds.antigravityGpuOneCorePct &&
      Number(dwm.oneCorePct) >= thresholds.dwmOneCorePct
  );
  const rendererStorm = hasLiveWriteRate
    ? maxRendererWriteMbPerSec >= thresholds.antigravityRendererWriteMbPerSec ||
      (maxRendererWriteMb >= thresholds.antigravityRendererWriteMb &&
        maxRendererOneCorePct >= thresholds.antigravityRendererActiveOneCorePct)
    : maxRendererWriteMb >= thresholds.antigravityRendererWriteMb &&
      maxRendererOneCorePct >= thresholds.antigravityRendererActiveOneCorePct;

  if (gpuAndDwmLockstep || rendererStorm) {
    const gpuOrDwmActive =
      Number(agyGpu?.oneCorePct || 0) >= 30 ||
      Number(dwm?.oneCorePct || 0) >= 20 ||
      maxRendererOneCorePct >= thresholds.antigravityRendererActiveOneCorePct;
    const isCriticalStorm = gpuAndDwmLockstep || gpuOrDwmActive;
    const ipcOnly = !isCriticalStorm;
    const rateNote =
      maxRendererWriteMbPerSec !== null ? `，实时写入 ${maxRendererWriteMbPerSec} MB/s` : '';
    findings.push({
      id: 'antigravity-gpu-dwm-repaint-storm',
      severity: isCriticalStorm ? 'critical' : 'warning',
      category: 'gpu-dwm',
      summary: ipcOnly
        ? `检测到 Antigravity Renderer 高频本地写入（实时写入 ${maxRendererWriteMbPerSec ?? 0} MB/s，累计写入 ${maxRendererWriteMb} MB，单核=${maxRendererOneCorePct}%；GPU=${agyGpu?.oneCorePct ?? 0}% 与 DWM=${dwm?.oneCorePct ?? 0}% 未联动，属纯 IPC/状态落盘负载）`
        : `检测到 Antigravity GPU/Renderer 与 DWM 重绘风暴（GPU=${agyGpu?.oneCorePct ?? 0}% 单核，DWM=${dwm?.oneCorePct ?? 0}% 单核${rateNote}，Renderer 累计写入 ${maxRendererWriteMb} MB` +
          (occlusionDisabled ? '，且宿主禁用了 CalculateNativeWinOcclusion' : '') +
          '）',
      action: ipcOnly
        ? '当前为 Renderer 本地状态/IPC 高频写盘而非 GPU/DWM 重绘锁死，建议排查是否有内置页面或扩展持续写盘；长会话累积明显时可择机交接开新会话。'
        : '立即通过「交接开新会话」切到干净对话并关闭旧会话页签，释放累积 DOM 与 GPU 缓冲，同时保持 .vscode/settings.json 开启 workbench.reduceMotion（注意：/compact 仅压缩云端上下文，不会卸载本地 DOM）。',
      evidence: {
        gpuOneCorePct: agyGpu?.oneCorePct ?? 0,
        dwmOneCorePct: dwm?.oneCorePct ?? 0,
        maxRendererWriteMb,
        maxRendererWriteMbPerSec,
        maxRendererOneCorePct,
        occlusionDisabled,
        ipcOnly,
      },
    });
  }

  const agySidecars = watched
    .filter((p) => lower(p.name) === 'antigravity' && classifyAntigravityRole(p.cmd) === 'sidecar')
    .sort(
      (a, b) =>
        (Number(b.readMbPerSec ?? 0) || 0) - (Number(a.readMbPerSec ?? 0) || 0) ||
        (Number(b.oneCorePct) || 0) - (Number(a.oneCorePct) || 0)
    );
  if (agySidecars.length > 0) {
    const s = agySidecars[0];
    const hasSidecarLiveRate =
      typeof s.readMbPerSec === 'number' && Number.isFinite(s.readMbPerSec);
    const sidecarTriggered =
      (hasSidecarLiveRate && s.readMbPerSec >= thresholds.antigravitySidecarReadMbPerSecWarn) ||
      (Number(s.oneCorePct) >= thresholds.antigravitySidecarOneCorePct && Number(s.readMb) >= 5000);
    if (sidecarTriggered) {
      const sidecarCritical =
        Number(s.readMbPerSec || 0) >= thresholds.antigravitySidecarReadMbPerSecCritical ||
        Number(s.oneCorePct || 0) >= 75;
      const readMbPerSec = hasSidecarLiveRate ? s.readMbPerSec : null;
      findings.push({
        id: 'antigravity-sidecar-io-storm',
        severity: sidecarCritical ? 'critical' : 'warning',
        category: 'antigravity-sidecar',
        summary: `检测到 Antigravity Sidecar 持续读盘风暴（PID ${Number(s.pid) || 0}：实时读取 ${readMbPerSec ?? 0} MB/s，累计读取 ${Number(s.readMb) || 0} MB，单核=${Number(s.oneCorePct) || 0}%，RAM ${Number(s.ramMb) || 0} MB）`,
        action:
          '检查是否存在高频全量扫描 SQLite/WAL 或工作区文件的插件 Sidecar（如面板监控/索引进程），降低轮询频率或重启异常 Sidecar。',
        evidence: {
          pid: Number(s.pid) || 0,
          readMbPerSec,
          readMb: Number(s.readMb) || 0,
          oneCorePct: Number(s.oneCorePct) || 0,
          ramMb: Number(s.ramMb) || 0,
        },
      });
    }
  }

  const agyRender =
    snapshot?.antigravityRender ||
    summarizeAntigravityRender(watched, snapshot?.filesystem?.antigravityCache);

  if (agyRender.rendererTotalRamMb >= thresholds.antigravityRendererRamWarnMb) {
    const isCritical = agyRender.rendererTotalRamMb >= thresholds.antigravityRendererRamCriticalMb;
    findings.push({
      id: 'antigravity-renderer-ram-bloat',
      severity: isCritical ? 'critical' : 'warning',
      category: 'antigravity-render',
      summary: `Antigravity Renderer 进程内存占用偏高（${agyRender.rendererCount} 个渲染进程合计 ${agyRender.rendererTotalRamMb} MB，单进程峰值 ${agyRender.rendererPeakRamMb} MB）`,
      action: '免重启减压：用 Ctrl+W 关闭闲置侧栏/内置浏览器标签、Ctrl+Shift+B 收起侧栏，并用「交接开新会话」(Ctrl+N) 切离超长对话或归档旧会话（/compact 不释放本地 Renderer 内存）。',
      evidence: {
        rendererCount: agyRender.rendererCount,
        rendererTotalRamMb: agyRender.rendererTotalRamMb,
        rendererPeakRamMb: agyRender.rendererPeakRamMb,
      },
    });
  }

  if (agyRender.totalDedicatedVramMb >= thresholds.antigravityGpuVramWarnMb) {
    const isCritical = agyRender.totalDedicatedVramMb >= thresholds.antigravityGpuVramCriticalMb;
    findings.push({
      id: 'antigravity-gpu-vram-bloat',
      severity: isCritical ? 'critical' : 'warning',
      category: 'antigravity-render',
      summary: `Antigravity GPU 专用显存占用偏高（总计 ${agyRender.totalDedicatedVramMb} MB，GPU 进程专用 ${agyRender.gpuProcessDedicatedVramMb} MB，共享 ${agyRender.totalSharedGpuMb} MB）`,
      action: '关闭内置浏览器、大 diff 与 WebGL 侧栏页签并停用闲置虚拟显示器；严禁外部强杀 gpu-process，以免触发 Chromium SwiftShader 软渲染降级。',
      evidence: {
        gpuProcessPid: agyRender.gpuProcessPid,
        gpuProcessDedicatedVramMb: agyRender.gpuProcessDedicatedVramMb,
        totalDedicatedVramMb: agyRender.totalDedicatedVramMb,
        totalSharedGpuMb: agyRender.totalSharedGpuMb,
      },
    });
  }

  const agyCacheMb = Number(
    snapshot?.filesystem?.antigravityCache?.totalMb ?? agyRender.diskCacheMb ?? 0
  );
  if (agyCacheMb >= thresholds.antigravityCacheWarnMb) {
    const isCritical = agyCacheMb >= thresholds.antigravityCacheCriticalMb;
    findings.push({
      id: 'antigravity-disk-cache-bloat',
      severity: isCritical ? 'critical' : 'warning',
      category: 'antigravity-render',
      summary: `Antigravity 磁盘缓存体积偏大（${agyCacheMb} MB，含 Cache / GPUCache / GrShaderCache / 内置浏览器分区缓存）`,
      action: '请勿在运行中强删锁死缓存；待完全退出 Antigravity 后运行 agy-perf clean-cache --dry-run 预览并执行 agy-perf clean-cache 安全冷清理。',
      evidence: {
        diskCacheMb: agyCacheMb,
        userDataDir: snapshot?.filesystem?.antigravityCache?.userDataDir ?? null,
      },
    });
  }

  const virtualDisplays = displays.filter((d) =>
    /virtual|gameviewer|parsec|oray/i.test(String(d?.Name || d?.name || ''))
  );
  if (displays.length > thresholds.maxDisplayAdapters && (gpuAndDwmLockstep || virtualDisplays.length > 0)) {
    findings.push({
      id: 'multi-virtual-display-compositor-amplification',
      severity: 'warning',
      category: 'display',
      summary: `检测到 ${displays.length} 个并存显示适配器（含 ${virtualDisplays.length} 个虚拟显示器：${virtualDisplays.map((d) => d.Name || d.name).join(', ')}），混合刷新率会放大 DWM 与 Electron 合成开销`,
      action: '非远程串流期间停用闲置虚拟显示驱动或服务（GameViewer / Parsec / Oray），减少多刷新率合成负载。',
      evidence: {
        displayCount: displays.length,
        virtualDisplayCount: virtualDisplays.length,
      },
    });
  }

  const gw = watched.find((p) => lower(p.name) === 'gwctlsrv');
  if (
    gw &&
    (Number(gw.readMb) >= thresholds.glasswireReadMb ||
      Number(gw.oneCorePct) >= thresholds.glasswireOneCorePct)
  ) {
    findings.push({
      id: 'host-network-inspector-amplification',
      severity: 'warning',
      category: 'network',
      summary: `检测到 GlassWire 服务（GWCtlSrv）高回环检测开销（累计读取 ${gw.readMb} MB，单核=${gw.oneCorePct}%）`,
      action: '本地 Agent/MCP/代理在 127.0.0.1 产生高频回环流量；建议可逆暂停 GlassWire 服务并设为 Manual，需要时再恢复。',
      evidence: {
        readMb: gw.readMb,
        oneCorePct: gw.oneCorePct,
      },
    });
  }

  const magpiePool = new Map();
  for (const p of [...watched, ...(Array.isArray(snapshot?.topCpu) ? snapshot.topCpu : [])]) {
    if (!p || typeof p.pid !== 'number' || lower(p.name) !== 'magpie') continue;
    const prev = magpiePool.get(p.pid);
    if (!prev || (Number(p.oneCorePct) || 0) > (Number(prev.oneCorePct) || 0)) {
      magpiePool.set(p.pid, p);
    }
  }
  const magpieRows = [...magpiePool.values()].sort((a, b) => {
    const cpuDiff = (Number(b.oneCorePct) || 0) - (Number(a.oneCorePct) || 0);
    if (cpuDiff !== 0) return cpuDiff;
    const rateDiff = (Number(b.readMbPerSec ?? 0) || 0) - (Number(a.readMbPerSec ?? 0) || 0);
    if (rateDiff !== 0) return rateDiff;
    const aPriority = lower(a.cmd).includes('tray') || Number(a.cpuSec) > 60 ? 1 : 0;
    const bPriority = lower(b.cmd).includes('tray') || Number(b.cpuSec) > 60 ? 1 : 0;
    if (bPriority !== aPriority) return bPriority - aPriority;
    return (Number(b.cpuSec) || 0) - (Number(a.cpuSec) || 0);
  });
  const hotMagpie = magpieRows[0] || null;
  const isGui = Boolean(hotMagpie && /\bgui\b/i.test(String(hotMagpie.cmd || '')));
  const hasLiveRate = Boolean(
    hotMagpie &&
      typeof hotMagpie.readMbPerSec === 'number' &&
      Number.isFinite(hotMagpie.readMbPerSec)
  );
  const magpieFs = snapshot?.filesystem?.magpie;
  const usageJsonlMb = Number(magpieFs?.usageJsonlMb) || 0;
  const magpiePresetAll = magpieFs?.preset === 'all';
  const magpieCpuCritical = Boolean(
    hotMagpie && Number(hotMagpie.oneCorePct) >= thresholds.magpieCriticalOneCorePct
  );
  const magpieCpuWarn = Boolean(
    hotMagpie && Number(hotMagpie.oneCorePct) >= thresholds.magpieOneCorePct
  );
  const magpieIoTriggered = Boolean(
    hotMagpie &&
      (hasLiveRate
        ? hotMagpie.readMbPerSec >= thresholds.magpieReadMbPerSec
        : Number(hotMagpie.readMb) >= thresholds.magpieReadMb &&
          (Number(hotMagpie.cpuSec) > 60 || lower(hotMagpie.cmd).includes('tray')))
  );
  const magpieCritical =
    magpieCpuCritical || usageJsonlMb >= thresholds.magpieUsageJsonlCriticalMb;
  const magpieWarn =
    magpieCpuWarn ||
    magpieIoTriggered ||
    usageJsonlMb >= thresholds.magpieUsageJsonlWarnMb ||
    magpiePresetAll;

  if (magpieCritical || magpieWarn) {
    const mode =
      (magpieCpuCritical || magpieCpuWarn) &&
      isGui &&
      !magpiePresetAll &&
      usageJsonlMb < thresholds.magpieUsageJsonlWarnMb
        ? 'gui-cpu'
        : magpiePresetAll || usageJsonlMb >= thresholds.magpieUsageJsonlWarnMb
          ? 'config-bloat'
          : 'tray-load';
    const magpieReadMbPerSec = hasLiveRate ? hotMagpie.readMbPerSec : null;
    findings.push({
      id: 'magpie-background-io-burn',
      severity: magpieCritical ? 'critical' : 'warning',
      category: 'magpie',
      summary:
        mode === 'gui-cpu'
          ? `检测到 Magpie GUI 窗口高 CPU 占用（PID ${hotMagpie?.pid ?? 0}，单核=${hotMagpie?.oneCorePct ?? 0}%，实时读取 ${magpieReadMbPerSec ?? 0} MB/s，累计读取 ${hotMagpie?.readMb ?? 0} MB）`
          : `检测到 Magpie 后台高负载或配置膨胀（PID ${hotMagpie?.pid ?? 0}，单核=${hotMagpie?.oneCorePct ?? 0}%，实时读取 ${magpieReadMbPerSec ?? 0} MB/s，累计读取 ${hotMagpie?.readMb ?? 0} MB，usage.jsonl=${usageJsonlMb} MB，preset=${magpieFs?.preset ?? 'unknown'}）`,
      action:
        mode === 'gui-cpu'
          ? '关闭或重启当前 Magpie GUI 窗口以释放前台渲染与轮询 CPU 占用；日常无需打开可视化界面时可仅保留托盘进程。'
          : '将 ~/.config/magpie/plugins.yml 切换为 preset: essentials，将超大 ~/.config/magpie/usage.jsonl 归档至 ~/.config/magpie/backups/，并重启一次 magpie.exe tray。',
      evidence: {
        pid: hotMagpie?.pid ?? null,
        oneCorePct: hotMagpie?.oneCorePct ?? 0,
        readMb: hotMagpie?.readMb ?? 0,
        readMbPerSec: magpieReadMbPerSec,
        usageJsonlMb,
        preset: magpieFs?.preset ?? null,
        mode,
        isGui,
      },
    });
  }

  const bgCpuPool = new Map();
  for (const p of [...(Array.isArray(snapshot?.topCpu) ? snapshot.topCpu : []), ...watched]) {
    if (!p || typeof p.pid !== 'number') continue;
    const prev = bgCpuPool.get(p.pid);
    if (!prev || (Number(p.oneCorePct) || 0) > (Number(prev.oneCorePct) || 0)) {
      bgCpuPool.set(p.pid, p);
    }
  }
  const bgCpuOffenders = [...bgCpuPool.values()]
    .filter((p) => {
      const pname = lower(p.name);
      if (!pname || RUNAWAY_BG_CPU_EXCLUDED.has(pname)) return false;
      return (
        Number(p.oneCorePct) >= thresholds.runawayBgCpuOneCorePct &&
        Number(p.cpuSec) >= thresholds.runawayBgCpuMinSec
      );
    })
    .sort((a, b) => (Number(b.oneCorePct) || 0) - (Number(a.oneCorePct) || 0));

  if (bgCpuOffenders.length > 0) {
    const topBg = bgCpuOffenders[0];
    const totalOneCorePct = round1(
      bgCpuOffenders.reduce((sum, p) => sum + (Number(p.oneCorePct) || 0), 0)
    );
    const bgCritical = Number(topBg.oneCorePct) >= 200 || totalOneCorePct >= 250;
    const isCodexDesktop = lower(topBg.name) === 'chatgpt';
    findings.push({
      id: 'runaway-background-cpu-burn',
      severity: bgCritical ? 'critical' : 'warning',
      category: 'cpu',
      summary: `检测到后台进程长期高 CPU 空转：${topBg.name} (PID ${topBg.pid}) 单核=${topBg.oneCorePct}%（累计 CPU ${topBg.cpuSec}s，RAM ${topBg.ramMb} MB${bgCpuOffenders.length > 1 ? `，共 ${bgCpuOffenders.length} 个异常进程合计 ${totalOneCorePct}%` : ''}）`,
      action: isCodexDesktop
        ? '检测到 Codex Desktop (ChatGPT) 后台子进程长时间持续满核占用，建议排查是否卡在后台轮询或渲染循环并适时重启 Codex Desktop 窗口。'
        : '排查该高占用后台进程是否陷入死循环或失控后台任务，确认无关键任务后适时重启或限制并发。',
      evidence: {
        processName: String(topBg.name || 'process'),
        pid: Number(topBg.pid) || 0,
        oneCorePct: Number(topBg.oneCorePct) || 0,
        cpuSec: Number(topBg.cpuSec) || 0,
        ramMb: Number(topBg.ramMb) || 0,
        offenderCount: bgCpuOffenders.length,
        isCodexDesktop,
      },
    });
  }

  const codex = snapshot?.filesystem?.codex;
  if (
    codex?.installed &&
    (Number(codex.threadHistoryMb) >= thresholds.codexThreadHistoryMb ||
      Number(codex.logsDbMb) >= thresholds.codexLogsDbMb ||
      Number(codex.codexWalMb) >= thresholds.codexWalMb ||
      Number(codex.activeWriterLocks) >= thresholds.codexActiveWriterLocks)
  ) {
    findings.push({
      id: 'codex-storage-wal-contention',
      severity: 'warning',
      category: 'codex',
      summary: `检测到 Codex 本地状态库体积或锁竞争偏高（thread_history=${codex.threadHistoryMb} MB，logs_2=${codex.logsDbMb} MB，WAL=${codex.codexWalMb} MB，写锁=${codex.activeWriterLocks}）`,
      action: '错峰执行跨宿主重构建/重测试，避免 Codex 与 Antigravity 同时高并发写盘，并定期清理或归档过期历史线程。',
      evidence: {
        threadHistoryMb: codex.threadHistoryMb,
        logsDbMb: codex.logsDbMb,
        codexWalMb: codex.codexWalMb,
        activeWriterLocks: codex.activeWriterLocks,
      },
    });
  }

  const orca = snapshot?.filesystem?.orca;
  if (orca?.installed && Number(orca.maxStallMs) >= thresholds.orcaMaxStallMs) {
    findings.push({
      id: 'orca-main-thread-stall',
      severity: 'warning',
      category: 'orca',
      summary: `检测到 Orca 主线程卡顿记录（共 ${orca.stallCount} 次，最长阻塞 ${orca.maxStallMs} ms）`,
      action: '避免同时在 Orca、Codex 与 Antigravity 中触发重 Git/测试任务，并控制测试并发度（--test-concurrency=4）。',
      evidence: {
        stallCount: orca.stallCount,
        maxStallMs: orca.maxStallMs,
      },
    });
  }

  const repoWatcher = snapshot?.filesystem?.workspaceWatchers?.repo;
  if (repoWatcher && repoWatcher.isParentWithoutGit) {
    findings.push({
      id: 'parent-workspace-watcher-churn',
      severity: 'warning',
      category: 'workspace',
      summary: `当前工作目录不含 .git 但包含子仓库（${(repoWatcher.childRepos || []).join(', ')}），父目录监听易引发海量文件句柄抖动`,
      action: '直接打开单个仓库根目录而非多仓父目录，避免文件监听与索引器扫描无关产物目录。',
      evidence: { childRepos: repoWatcher.childRepos || [] },
    });
  }

  if (repoWatcher && !repoWatcher.configured) {
    findings.push({
      id: 'missing-workspace-watcher-excludes',
      severity: 'warning',
      category: 'workspace',
      summary: '目标仓库缺少或未完整配置 .vscode/settings.json 的 files.watcherExclude 与 workbench.reduceMotion',
      action: '在仓库根目录 .vscode/settings.json 中排除 **/node_modules/**、**/dist/**、**/.git/objects/** 并设置 workbench.reduceMotion 为 on。',
      evidence: { path: repoWatcher.path, exists: repoWatcher.exists },
    });
  }

  const headlessBrowsers = watched.filter((p) => lower(p.name) === 'chrome-headless-shell');
  if (headlessBrowsers.length > thresholds.maxHeadlessChromium) {
    findings.push({
      id: 'headless-chromium-leak',
      severity: 'critical',
      category: 'browser',
      summary: `检测到 ${headlessBrowsers.length} 个残留 chrome-headless-shell 进程（阈值 <= ${thresholds.maxHeadlessChromium}）`,
      action: '核查并终止无主 chrome-headless-shell 进程，防止内存耗尽与渲染崩溃。',
      evidence: {
        count: headlessBrowsers.length,
        pids: headlessBrowsers.map((p) => p.pid),
      },
    });
  }

  const largestConv = snapshot?.filesystem?.brain?.largestConversation;
  if (
    largestConv &&
    (largestConv.sizeMb >= thresholds.brainLargestConvMb ||
      largestConv.files >= thresholds.brainLargestConvFiles)
  ) {
    findings.push({
      id: 'antigravity-brain-conversation-bloat',
      severity: 'warning',
      category: 'antigravity',
      summary: `检测到超大 Antigravity 会话目录（${largestConv.id}：${largestConv.sizeMb} MB，${largestConv.files} 个文件；总会话数 ${snapshot.filesystem.brain.conversationCount}）`,
      action: '及时通过 manage_subagents 清理已完成子代理；在步数超过 800 步或 transcript 接近 5 MiB 时直接交接开新会话并归档旧会话（/compact 不会缩小本地 .db 与 brain/ 目录）。',
      evidence: {
        conversationId: largestConv.id,
        sizeMb: largestConv.sizeMb,
        files: largestConv.files,
        conversationCount: snapshot.filesystem.brain.conversationCount,
      },
    });
  }

  const agyWorkers = snapshot?.filesystem?.workers?.antigravity;
  if (
    agyWorkers?.sqliteAvailable &&
    (Number(agyWorkers.killedCount || 0) >= thresholds.killedSubagentsWarnCount ||
      Number(agyWorkers.killedDiskMb || 0) >= thresholds.killedSubagentsWarnMb ||
      Number(agyWorkers.staleIdleCount || 0) >= thresholds.staleIdleSubagentsWarnCount)
  ) {
    const isCritical =
      Number(agyWorkers.killedDiskMb || 0) >= 500 || Number(agyWorkers.killedCount || 0) >= 150;
    findings.push({
      id: 'killed-orphan-subagents-bloat',
      severity: isCritical ? 'critical' : 'warning',
      category: 'workers',
      summary: `检测到 ${agyWorkers.killedCount} 个已终止子代理残留（占 ${agyWorkers.killedDiskMb} MB）与 ${agyWorkers.staleIdleCount} 个闲置旧子代理（占 ${agyWorkers.staleIdleDiskMb} MB）`,
      action: '仅针对已终止（killed）子代理分批清理残留目录与索引，并将闲置超 24 小时的旧子代理归档，减少 conversation_summaries.db 与 brain/ 扫描开销。',
      evidence: {
        killedCount: agyWorkers.killedCount,
        killedDiskMb: agyWorkers.killedDiskMb,
        staleIdleCount: agyWorkers.staleIdleCount,
        staleIdleDiskMb: agyWorkers.staleIdleDiskMb,
        orphanParentCount: agyWorkers.orphanParentCount || 0,
        swarmEventFiles: agyWorkers.swarmEventFiles || 0,
      },
    });
  }

  const orcaWorkers = snapshot?.filesystem?.workers?.orca;
  if (
    orcaWorkers?.available &&
    Number(orcaWorkers.unreleasedCount || 0) >= thresholds.orcaUnreleasedWorkersWarnCount
  ) {
    findings.push({
      id: 'orca-unreleased-workers',
      severity: 'warning',
      category: 'workers',
      summary: `检测到 ${orcaWorkers.unreleasedCount} 个已完工但未释放终端的 Orca Orchestration Worker`,
      action: '执行 orca orchestration worker-release 释放已完工 Worker 占用的托管终端与内存。',
      evidence: {
        unreleasedCount: orcaWorkers.unreleasedCount,
        dispatchIds: (orcaWorkers.unreleasedDispatches || []).map((d) => d.dispatchId),
      },
    });
  }

  const status = findings.some((f) => f.severity === 'critical')
    ? 'critical'
    : findings.some((f) => f.severity === 'warning')
      ? 'warning'
      : 'healthy';

  const exitCode =
    status === 'critical'
      ? EXIT_CODES.CRITICAL
      : status === 'warning'
        ? EXIT_CODES.WARNING
        : EXIT_CODES.HEALTHY;

  return {
    schemaVersion: SCHEMA_VERSION,
    status,
    exitCode,
    findings,
    topSpenders: buildTopSpenders(snapshot),
  };
}
