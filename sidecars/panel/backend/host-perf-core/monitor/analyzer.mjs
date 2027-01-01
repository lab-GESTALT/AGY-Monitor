import {
  SCHEMA_VERSION,
  EXIT_CODES,
  DEFAULT_THRESHOLDS,
  round1,
  classifyAntigravityRoleLower,
  isLanguageServerName,
  isHeadlessBrowserProcess,
  summarizeAntigravityRender,
} from './schema.mjs';

const RUNAWAY_BG_CPU_EXCLUDED = new Set([
  'idle',
  'system',
  'memory compression',
  'antigravity',
  'dwm',
  'magpie',
  'gwctlsrv',
  'chrome-headless-shell',
]);

const VIRTUAL_DISPLAY_RE = /virtual|gameviewer|parsec|oray/i;
const MAGPIE_GUI_RE = /\bgui\b/i;

function lower(value) {
  return String(value || '').toLowerCase();
}

function insertTop6(arr, item, scoreKey) {
  const score = item[scoreKey];
  if (arr.length === 6 && score <= arr[5][scoreKey]) return;
  let pos = arr.length;
  while (pos > 0 && score > arr[pos - 1][scoreKey]) {
    pos -= 1;
  }
  if (pos >= 6) return;
  arr.splice(pos, 0, item);
  if (arr.length > 6) arr.pop();
}

function pushTopSpender(state, p) {
  if (!p || typeof p.pid !== 'number') return;
  if (state.seenPids.has(p.pid)) return;
  state.seenPids.add(p.pid);

  const oneCorePct = Number(p.oneCorePct) || 0;
  const ramMb = Number(p.ramMb) || 0;
  const readMb = Number(p.readMb) || 0;
  const writeMb = Number(p.writeMb) || 0;
  const totalIoMb = round1(readMb + writeMb);

  const byCpu = state.byCpu;
  if (byCpu.length < 6 || oneCorePct > byCpu[5].oneCorePct) {
    insertTop6(
      byCpu,
      {
        pid: p.pid,
        name: p.name,
        oneCorePct,
        allCoresPct: Number(p.allCoresPct) || 0,
        cpuSec: Number(p.cpuSec) || 0,
        ramMb,
      },
      'oneCorePct'
    );
  }

  const byRam = state.byRam;
  if (byRam.length < 6 || ramMb > byRam[5].ramMb) {
    insertTop6(
      byRam,
      {
        pid: p.pid,
        name: p.name,
        ramMb,
        oneCorePct,
        handles: Number(p.handles) || 0,
      },
      'ramMb'
    );
  }

  const byIo = state.byIo;
  if (byIo.length < 6 || totalIoMb > byIo[5].totalIoMb) {
    insertTop6(
      byIo,
      {
        pid: p.pid,
        name: p.name,
        readMb,
        writeMb,
        totalIoMb,
        pageFaults: Number(p.pageFaults) || 0,
      },
      'totalIoMb'
    );
  }

  const writeMbPerSec =
    typeof p.writeMbPerSec === 'number' && Number.isFinite(p.writeMbPerSec) ? p.writeMbPerSec : 0;
  if (writeMbPerSec > 0 || writeMb > 0) {
    const byWriteRate = state.byWriteRate;
    const score = writeMbPerSec > 0 ? writeMbPerSec : writeMb / 100_000;
    if (byWriteRate.length < 6 || score > byWriteRate[5]._score) {
      insertTop6(
        byWriteRate,
        {
          pid: p.pid,
          name: p.name,
          writeMbPerSec,
          writeMb,
          readMb,
          writeOpsPerSec:
            typeof p.writeOpsPerSec === 'number' && Number.isFinite(p.writeOpsPerSec)
              ? p.writeOpsPerSec
              : null,
          _score: score,
        },
        '_score'
      );
    }
  }
}

function isBetterMagpie(candidate, best, candidateCmdLower, bestCmdLower) {
  if (!best) return true;
  const cpuDiff = (Number(candidate.oneCorePct) || 0) - (Number(best.oneCorePct) || 0);
  if (cpuDiff !== 0) return cpuDiff > 0;
  const rateDiff =
    (Number(candidate.readMbPerSec ?? 0) || 0) - (Number(best.readMbPerSec ?? 0) || 0);
  if (rateDiff !== 0) return rateDiff > 0;
  const candPriority = candidateCmdLower.includes('tray') || Number(candidate.cpuSec) > 60 ? 1 : 0;
  const bestPriority = bestCmdLower.includes('tray') || Number(best.cpuSec) > 60 ? 1 : 0;
  if (candPriority !== bestPriority) return candPriority > bestPriority;
  return (Number(candidate.cpuSec) || 0) > (Number(best.cpuSec) || 0);
}

export function analyzeSnapshot(snapshot, customThresholds = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...customThresholds };
  const findings = [];
  const watched = Array.isArray(snapshot?.watched) ? snapshot.watched : [];
  const topCpu = Array.isArray(snapshot?.topCpu) ? snapshot.topCpu : [];
  const topRam = Array.isArray(snapshot?.topRam) ? snapshot.topRam : [];
  const topWrite = Array.isArray(snapshot?.topWrite) ? snapshot.topWrite : [];
  const displays = Array.isArray(snapshot?.displays) ? snapshot.displays : [];

  const freeRamMb = snapshot?.memory?.freeRamMb;
  const needExtRam = typeof freeRamMb === 'number' && freeRamMb < thresholds.warnFreeRamMb;

  const topSpendersState = {
    seenPids: new Set(),
    byCpu: [],
    byRam: [],
    byIo: [],
    byWriteRate: [],
  };

  let agyGpu = null;
  let occlusionDisabled = false;
  let maxRendererWriteMb = 0;
  let maxRendererOneCorePct = 0;
  let hasLiveWriteRate = false;
  let maxRendererWriteMbPerSecRaw = 0;
  let topSidecar = null;
  let topLangServer = null;
  let topNonAgyWriter = null;
  let dwm = null;
  let gw = null;
  let compressionRamMb = 0;
  let topExtWatched = null;
  let topExtTopRam = null;
  const headlessBrowserPids = [];
  const headlessSeenPids = new Set();
  let headlessChromeCount = 0;
  let headlessShellCount = 0;
  let headlessTotalRamRaw = 0;
  const magpiePool = new Map();
  const bgCpuMap = new Map();

  const considerHeadlessBrowser = (p, pname) => {
    if (!p || typeof p.pid !== 'number' || headlessSeenPids.has(p.pid)) return;
    const baseName = pname.replace(/\.exe$/, '');
    if (baseName === 'chrome-headless-shell') {
      headlessSeenPids.add(p.pid);
      headlessBrowserPids.push(p.pid);
      headlessShellCount += 1;
      headlessTotalRamRaw += Number(p.ramMb) || 0;
    } else if (
      (baseName === 'chrome' || baseName === 'msedge' || baseName === 'chromium') &&
      isHeadlessBrowserProcess(baseName, p.cmd)
    ) {
      headlessSeenPids.add(p.pid);
      headlessBrowserPids.push(p.pid);
      headlessChromeCount += 1;
      headlessTotalRamRaw += Number(p.ramMb) || 0;
    }
  };

  for (let i = 0; i < watched.length; i += 1) {
    const p = watched[i];
    if (!p) continue;
    pushTopSpender(topSpendersState, p);

    const pname = lower(p.name);
    if (!pname) continue;

    if (pname === 'antigravity') {
      const pcmd = lower(p.cmd);
      const role = classifyAntigravityRoleLower(pcmd);
      if (role === 'gpu-process' && !agyGpu) {
        agyGpu = p;
        occlusionDisabled = pcmd.includes('calculatenativewinocclusion');
      } else if (role === 'renderer') {
        const wMb = Number(p.writeMb) || 0;
        if (wMb > maxRendererWriteMb) maxRendererWriteMb = wMb;
        const cPct = Number(p.oneCorePct) || 0;
        if (cPct > maxRendererOneCorePct) maxRendererOneCorePct = cPct;
        if (typeof p.writeMbPerSec === 'number' && Number.isFinite(p.writeMbPerSec)) {
          hasLiveWriteRate = true;
          if (p.writeMbPerSec > maxRendererWriteMbPerSecRaw) {
            maxRendererWriteMbPerSecRaw = p.writeMbPerSec;
          }
        }
      } else if (role === 'sidecar') {
        if (
          !topSidecar ||
          (Number(p.readMbPerSec ?? 0) || 0) > (Number(topSidecar.readMbPerSec ?? 0) || 0) ||
          ((Number(p.readMbPerSec ?? 0) || 0) === (Number(topSidecar.readMbPerSec ?? 0) || 0) &&
            (Number(p.oneCorePct) || 0) > (Number(topSidecar.oneCorePct) || 0))
        ) {
          topSidecar = p;
        }
      }
    } else if (isLanguageServerName(pname)) {
      const candRate = Number(p.writeMbPerSec ?? -1);
      const bestRate = Number(topLangServer?.writeMbPerSec ?? -1);
      if (
        !topLangServer ||
        candRate > bestRate ||
        (candRate === bestRate && (Number(p.writeMb) || 0) > (Number(topLangServer.writeMb) || 0))
      ) {
        topLangServer = p;
      }
    } else if (pname === 'dwm') {
      if (!dwm) dwm = p;
    } else if (pname === 'gwctlsrv') {
      if (!gw) gw = p;
    } else if (
      pname === 'chrome-headless-shell' ||
      pname === 'chrome-headless-shell.exe' ||
      pname === 'chrome' ||
      pname === 'chrome.exe' ||
      pname === 'msedge' ||
      pname === 'msedge.exe' ||
      pname === 'chromium' ||
      pname === 'chromium.exe'
    ) {
      considerHeadlessBrowser(p, pname);
    } else if (pname === 'memory compression') {
      const rMb = Number(p.ramMb) || 0;
      if (rMb > compressionRamMb) compressionRamMb = rMb;
    } else if (pname === 'magpie' && typeof p.pid === 'number') {
      const prev = magpiePool.get(p.pid);
      if (!prev || (Number(p.oneCorePct) || 0) > (Number(prev.oneCorePct) || 0)) {
        magpiePool.set(p.pid, p);
      }
    }

    if (
      needExtRam &&
      typeof p.pid === 'number' &&
      pname !== 'antigravity' &&
      !isLanguageServerName(pname) &&
      pname !== 'memory compression'
    ) {
      if (!topExtWatched || (Number(p.ramMb) || 0) > (Number(topExtWatched.ramMb) || 0)) {
        topExtWatched = p;
      }
    }

    if (
      typeof p.pid === 'number' &&
      !RUNAWAY_BG_CPU_EXCLUDED.has(pname) &&
      !isLanguageServerName(pname) &&
      Number(p.oneCorePct) >= thresholds.runawayBgCpuOneCorePct &&
      Number(p.cpuSec) >= thresholds.runawayBgCpuMinSec
    ) {
      const prev = bgCpuMap.get(p.pid);
      if (!prev || (Number(p.oneCorePct) || 0) > (Number(prev.oneCorePct) || 0)) {
        bgCpuMap.set(p.pid, p);
      }
    }
  }

  for (let i = 0; i < topCpu.length; i += 1) {
    const p = topCpu[i];
    if (!p) continue;
    pushTopSpender(topSpendersState, p);

    const pname = lower(p.name);
    if (!pname || typeof p.pid !== 'number') continue;
    considerHeadlessBrowser(p, pname);

    if (pname === 'magpie') {
      const prev = magpiePool.get(p.pid);
      if (!prev || (Number(p.oneCorePct) || 0) > (Number(prev.oneCorePct) || 0)) {
        magpiePool.set(p.pid, p);
      }
    }

    if (
      !RUNAWAY_BG_CPU_EXCLUDED.has(pname) &&
      !isLanguageServerName(pname) &&
      Number(p.oneCorePct) >= thresholds.runawayBgCpuOneCorePct &&
      Number(p.cpuSec) >= thresholds.runawayBgCpuMinSec
    ) {
      const prev = bgCpuMap.get(p.pid);
      if (!prev || (Number(p.oneCorePct) || 0) >= (Number(prev.oneCorePct) || 0)) {
        bgCpuMap.set(p.pid, p);
      }
    }
  }

  for (let i = 0; i < topRam.length; i += 1) {
    const p = topRam[i];
    if (!p) continue;
    pushTopSpender(topSpendersState, p);

    const pname = lower(p.name);
    if (!pname) continue;
    considerHeadlessBrowser(p, pname);

    if (pname === 'memory compression') {
      const rMb = Number(p.ramMb) || 0;
      if (rMb > compressionRamMb) compressionRamMb = rMb;
    } else if (
      needExtRam &&
      typeof p.pid === 'number' &&
      pname !== 'antigravity' &&
      !isLanguageServerName(pname)
    ) {
      if (!topExtTopRam || (Number(p.ramMb) || 0) > (Number(topExtTopRam.ramMb) || 0)) {
        topExtTopRam = p;
      }
    }
  }

  const considerNonAgyWriter = (p) => {
    if (!p || typeof p.pid !== 'number') return;
    const pname = lower(p.name);
    if (!pname || pname === 'antigravity' || isLanguageServerName(pname) || pname === 'system') {
      return;
    }
    const rate = Number(p.writeMbPerSec) || 0;
    if (rate <= 0) return;
    if (
      !topNonAgyWriter ||
      rate > (Number(topNonAgyWriter.writeMbPerSec) || 0) ||
      (rate === (Number(topNonAgyWriter.writeMbPerSec) || 0) &&
        (Number(p.writeMb) || 0) > (Number(topNonAgyWriter.writeMb) || 0))
    ) {
      topNonAgyWriter = p;
    }
  };

  for (let i = 0; i < watched.length; i += 1) {
    considerNonAgyWriter(watched[i]);
  }
  for (let i = 0; i < topWrite.length; i += 1) {
    const p = topWrite[i];
    if (!p) continue;
    pushTopSpender(topSpendersState, p);
    const pname = lower(p.name);
    if (isLanguageServerName(pname)) {
      const candRate = Number(p.writeMbPerSec ?? -1);
      const bestRate = Number(topLangServer?.writeMbPerSec ?? -1);
      if (
        !topLangServer ||
        candRate > bestRate ||
        (candRate === bestRate && (Number(p.writeMb) || 0) > (Number(topLangServer.writeMb) || 0))
      ) {
        topLangServer = p;
      }
    } else {
      considerNonAgyWriter(p);
    }
  }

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

    if (needExtRam) {
      let topExt = null;
      if (topExtTopRam && topExtWatched) {
        topExt =
          (Number(topExtTopRam.ramMb) || 0) >= (Number(topExtWatched.ramMb) || 0)
            ? topExtTopRam
            : topExtWatched;
      } else {
        topExt = topExtTopRam || topExtWatched;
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
  let pagefileUsedRaw = 0;
  for (let i = 0; i < pagefiles.length; i += 1) {
    pagefileUsedRaw += Math.max(0, Number(pagefiles[i]?.CurrentUsage) || 0);
  }
  const pagefileUsedMb = round1(pagefileUsedRaw);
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

  const maxRendererWriteMbPerSec = hasLiveWriteRate ? round1(maxRendererWriteMbPerSecRaw) : null;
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

  if (topSidecar) {
    const s = topSidecar;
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

  if (displays.length > thresholds.maxDisplayAdapters) {
    const virtualDisplayNames = [];
    for (let i = 0; i < displays.length; i += 1) {
      const dispName = String(displays[i]?.Name || displays[i]?.name || '');
      if (VIRTUAL_DISPLAY_RE.test(dispName)) {
        virtualDisplayNames.push(dispName);
      }
    }
    if (gpuAndDwmLockstep || virtualDisplayNames.length > 0) {
      findings.push({
        id: 'multi-virtual-display-compositor-amplification',
        severity: 'warning',
        category: 'display',
        summary: `检测到 ${displays.length} 个并存显示适配器（含 ${virtualDisplayNames.length} 个虚拟显示器：${virtualDisplayNames.join(', ')}），混合刷新率会放大 DWM 与 Electron 合成开销`,
        action: '非远程串流期间停用闲置虚拟显示驱动或服务（GameViewer / Parsec / Oray），减少多刷新率合成负载。',
        evidence: {
          displayCount: displays.length,
          virtualDisplayCount: virtualDisplayNames.length,
        },
      });
    }
  }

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

  let hotMagpie = null;
  let hotMagpieCmdLower = '';
  for (const candidate of magpiePool.values()) {
    const candCmdLower = lower(candidate.cmd);
    if (isBetterMagpie(candidate, hotMagpie, candCmdLower, hotMagpieCmdLower)) {
      hotMagpie = candidate;
      hotMagpieCmdLower = candCmdLower;
    }
  }
  const isGui = Boolean(hotMagpie && MAGPIE_GUI_RE.test(String(hotMagpie.cmd || '')));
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
          (Number(hotMagpie.cpuSec) > 60 || hotMagpieCmdLower.includes('tray')))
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

  if (bgCpuMap.size > 0) {
    let topBg = null;
    let totalOneCoreRaw = 0;
    for (const p of bgCpuMap.values()) {
      const cpu = Number(p.oneCorePct) || 0;
      totalOneCoreRaw += cpu;
      if (!topBg || cpu > (Number(topBg.oneCorePct) || 0)) {
        topBg = p;
      }
    }
    const totalOneCorePct = round1(totalOneCoreRaw);
    const bgCritical = Number(topBg.oneCorePct) >= 200 || totalOneCorePct >= 250;
    const isCodexDesktop = lower(topBg.name) === 'chatgpt';
    findings.push({
      id: 'runaway-background-cpu-burn',
      severity: bgCritical ? 'critical' : 'warning',
      category: 'cpu',
      summary: `检测到后台进程长期高 CPU 空转：${topBg.name} (PID ${topBg.pid}) 单核=${topBg.oneCorePct}%（累计 CPU ${topBg.cpuSec}s，RAM ${topBg.ramMb} MB${bgCpuMap.size > 1 ? `，共 ${bgCpuMap.size} 个异常进程合计 ${totalOneCorePct}%` : ''}）`,
      action: isCodexDesktop
        ? '检测到 Codex Desktop (ChatGPT) 后台子进程长时间持续满核占用，建议排查是否卡在后台轮询或渲染循环并适时重启 Codex Desktop 窗口。'
        : '排查该高占用后台进程是否陷入死循环或失控后台任务，确认无关键任务后适时重启或限制并发。',
      evidence: {
        processName: String(topBg.name || 'process'),
        pid: Number(topBg.pid) || 0,
        oneCorePct: Number(topBg.oneCorePct) || 0,
        cpuSec: Number(topBg.cpuSec) || 0,
        ramMb: Number(topBg.ramMb) || 0,
        offenderCount: bgCpuMap.size,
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

  if (headlessBrowserPids.length > thresholds.maxHeadlessChromium) {
    const totalRamMb = round1(headlessTotalRamRaw);
    const breakdownParts = [];
    if (headlessChromeCount > 0) breakdownParts.push(`无头浏览器 ${headlessChromeCount} 个`);
    if (headlessShellCount > 0) breakdownParts.push(`chrome-headless-shell ${headlessShellCount} 个`);
    const breakdownText =
      breakdownParts.length > 0 ? `（${breakdownParts.join('，')}，合计 RAM ${totalRamMb} MB）` : '';
    findings.push({
      id: 'headless-chromium-leak',
      severity: 'critical',
      category: 'browser',
      summary: `检测到 ${headlessBrowserPids.length} 个无头浏览器进程${breakdownText}（阈值 <= ${thresholds.maxHeadlessChromium}）`,
      action:
        '运行 agy-perf lifecycle --dry-run 核查活跃归属与无主孤儿树，确认后执行 agy-perf lifecycle --apply 回收孤儿无头浏览器与临时 scratch 目录（绝不误杀交互式浏览器）。',
      evidence: {
        count: headlessBrowserPids.length,
        headlessChromeCount,
        headlessShellCount,
        totalRamMb,
        pids: headlessBrowserPids,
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

  const physicalDisk = snapshot?.disk && typeof snapshot.disk === 'object' ? snapshot.disk : null;
  const physicalWriteMbPerSec =
    physicalDisk && Number.isFinite(Number(physicalDisk.physicalWriteMbPerSec))
      ? Number(physicalDisk.physicalWriteMbPerSec)
      : null;

  const taskLogs = snapshot?.filesystem?.brain?.taskLogs || null;
  const lsLiveWriteMbPerSec =
    topLangServer &&
    typeof topLangServer.writeMbPerSec === 'number' &&
    Number.isFinite(topLangServer.writeMbPerSec)
      ? topLangServer.writeMbPerSec
      : null;

  if (taskLogs && taskLogs.largest) {
    const largest = taskLogs.largest;
    const totalMb = Number(taskLogs.totalMb) || 0;
    if (largest.sizeMb >= thresholds.taskLogWarnMb || totalMb >= thresholds.taskLogTotalWarnMb) {
      const isCrit =
        (largest.isActive && largest.sizeMb >= thresholds.taskLogCriticalMb) ||
        (largest.isActive &&
          largest.sizeMb >= thresholds.taskLogWarnMb &&
          lsLiveWriteMbPerSec !== null &&
          lsLiveWriteMbPerSec >= thresholds.languageServerWriteMbPerSecWarn);
      findings.push({
        id: 'antigravity-task-log-write-amplification',
        severity: isCrit ? 'critical' : 'warning',
        category: 'ssd-wear',
        summary:
          `检测到超大 Antigravity task 日志（最大 ${largest.file} 占 ${largest.sizeMb} MB${largest.isActive ? '，活跃增长中' : ''}；共 ${taskLogs.oversizedCount} 个超大日志，总计 ${totalMb} MB，可回收陈旧 ${taskLogs.reclaimableStaleMb ?? 0} MB）`,
        action: largest.isActive
          ? 'Antigravity LogProgress 会在后台任务每次输出时每秒全量 O_TRUNC 重写整个 task-*.log（O(T^2) SSD 写放大）；立即通过 manage_task kill 终止高噪后台任务、改用 rg --max-columns=500 并重定向守护进程 stdout。'
          : '先运行 agy-perf fix --dry-run 预览已结束的陈旧超大 task-*.log，确认后再执行 agy-perf fix --confirm-clean-task-logs 安全清理（绝不触碰活跃任务与 conversations/*.db）。',
        evidence: {
          totalFiles: taskLogs.totalFiles,
          totalMb,
          oversizedCount: taskLogs.oversizedCount,
          activeOversizedCount: taskLogs.activeOversizedCount || 0,
          staleOversizedCount: taskLogs.staleOversizedCount || 0,
          reclaimableStaleMb: taskLogs.reclaimableStaleMb || 0,
          maxFileMb: largest.sizeMb,
          largestFile: largest.file,
          largestProduct: largest.product,
          largestConversationId: largest.conversationId,
          largestIsActive: Boolean(largest.isActive),
          lsWriteMbPerSec: lsLiveWriteMbPerSec,
        },
      });
    }
  }

  if (topLangServer) {
    const lsWriteMb = Number(topLangServer.writeMb) || 0;
    const lsWriteGb = round1(lsWriteMb / 1024);
    const lsReadGb = round1((Number(topLangServer.readMb) || 0) / 1024);
    const lsOneCorePct = Number(topLangServer.oneCorePct) || 0;
    const lsTriggered =
      (lsLiveWriteMbPerSec !== null &&
        lsLiveWriteMbPerSec >= thresholds.languageServerWriteMbPerSecWarn) ||
      (lsLiveWriteMbPerSec === null &&
        lsWriteMb >= thresholds.languageServerCumulativeWriteMbWarn &&
        lsOneCorePct >= 15);
    if (lsTriggered) {
      const ipcLikely = physicalWriteMbPerSec !== null && physicalWriteMbPerSec < 1.0;
      const isCrit =
        !ipcLikely &&
        lsLiveWriteMbPerSec !== null &&
        lsLiveWriteMbPerSec >= thresholds.languageServerWriteMbPerSecCritical;
      const physNote =
        physicalWriteMbPerSec !== null
          ? `，物理盘写 ${physicalWriteMbPerSec} MB/s${ipcLikely ? '（偏向 IPC/缓存写）' : ''}`
          : '';
      findings.push({
        id: 'language-server-ssd-write-burn',
        severity: isCrit ? 'critical' : 'warning',
        category: 'ssd-wear',
        summary: `检测到 ${topLangServer.name} (PID ${topLangServer.pid}) 高频写盘（实时 ${lsLiveWriteMbPerSec ?? 0} MB/s，累计写 ${lsWriteGb} GB${physNote}，单核=${lsOneCorePct}%）`,
        action:
          '排查是否触发后台 task-*.log 每秒 O_TRUNC 全量重写或 32 KB SQLite WAL 高频流式落盘：终止高噪后台任务、为 rg 添加 --max-columns=500、重定向守护进程 stdout，并及时清理陈旧超大 task-*.log。',
        evidence: {
          processName: String(topLangServer.name || 'language_server'),
          pid: Number(topLangServer.pid) || 0,
          writeMbPerSec: lsLiveWriteMbPerSec,
          writeMb: lsWriteMb,
          writeGb: lsWriteGb,
          readGb: lsReadGb,
          oneCorePct: lsOneCorePct,
          physicalWriteMbPerSec,
          ipcLikely,
          oversizedTaskLogCount: taskLogs?.oversizedCount ?? 0,
          maxTaskLogMb: taskLogs?.largest?.sizeMb ?? 0,
        },
      });
    }
  }

  const nonAgyRate = Number(topNonAgyWriter?.writeMbPerSec || 0);
  const unexplainedPhysWrite =
    physicalWriteMbPerSec !== null
      ? physicalWriteMbPerSec - Math.max(0, lsLiveWriteMbPerSec || 0)
      : 0;
  const hostWriteStorm =
    (physicalWriteMbPerSec !== null &&
      physicalWriteMbPerSec >= thresholds.hostPhysicalWriteMbPerSecWarn &&
      (unexplainedPhysWrite >= 15 || nonAgyRate >= 15)) ||
    (topNonAgyWriter &&
      nonAgyRate >= thresholds.runawayProcessWriteMbPerSecWarn &&
      (physicalWriteMbPerSec === null || physicalWriteMbPerSec >= 5.0));

  if (hostWriteStorm) {
    const isCrit =
      (physicalWriteMbPerSec !== null &&
        physicalWriteMbPerSec >= thresholds.hostPhysicalWriteMbPerSecCritical) ||
      (nonAgyRate >= thresholds.runawayProcessWriteMbPerSecCritical &&
        (physicalWriteMbPerSec === null || physicalWriteMbPerSec >= 10.0));
    const culpritName = topNonAgyWriter ? String(topNonAgyWriter.name || 'process') : 'PhysicalDisk';
    const culpritPid = topNonAgyWriter ? Number(topNonAgyWriter.pid) || 0 : 0;
    const culpritWriteGb = topNonAgyWriter ? round1((Number(topNonAgyWriter.writeMb) || 0) / 1024) : 0;
    findings.push({
      id: 'host-ssd-write-storm',
      severity: isCrit ? 'critical' : 'warning',
      category: 'ssd-wear',
      summary: topNonAgyWriter
        ? `检测到宿主机持续高写盘风暴：${culpritName} (PID ${culpritPid}：实时写 ${nonAgyRate} MB/s，累计写 ${culpritWriteGb} GB${physicalWriteMbPerSec !== null ? `，物理盘写 ${physicalWriteMbPerSec} MB/s` : ''})`
        : `检测到宿主机物理磁盘高写盘风暴（物理盘写 ${physicalWriteMbPerSec} MB/s，IOPS ${physicalDisk?.physicalWriteIops ?? 0}）`,
      action:
        '排查高频写盘进程的打开句柄，确认是否存在未轮转日志、反复整文件重写、失控构建产物或大文件持续写入。',
      evidence: {
        processName: culpritName,
        pid: culpritPid,
        writeMbPerSec: nonAgyRate,
        writeGb: culpritWriteGb,
        physicalWriteMbPerSec,
        physicalWriteIops: physicalDisk?.physicalWriteIops ?? null,
      },
    });
  }

  let hasCritical = false;
  let hasWarning = false;
  for (let i = 0; i < findings.length; i += 1) {
    const sev = findings[i].severity;
    if (sev === 'critical') {
      hasCritical = true;
      break;
    }
    if (sev === 'warning') {
      hasWarning = true;
    }
  }
  const status = hasCritical ? 'critical' : hasWarning ? 'warning' : 'healthy';

  const exitCode =
    status === 'critical'
      ? EXIT_CODES.CRITICAL
      : status === 'warning'
        ? EXIT_CODES.WARNING
        : EXIT_CODES.HEALTHY;

  const cleanByWriteRate = topSpendersState.byWriteRate.map(({ _score, ...rest }) => rest);

  return {
    schemaVersion: SCHEMA_VERSION,
    status,
    exitCode,
    findings,
    topSpenders: {
      byCpu: topSpendersState.byCpu,
      byRam: topSpendersState.byRam,
      byIo: topSpendersState.byIo,
      byWriteRate: cleanByWriteRate,
    },
  };
}
