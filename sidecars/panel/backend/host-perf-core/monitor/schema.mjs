import os from 'node:os';

export const SCHEMA_VERSION = 1;

export const EXIT_CODES = Object.freeze({
  HEALTHY: 0,
  WARNING: 1,
  CRITICAL: 2,
  ERROR: 3,
  RESOURCE_BLOCKED: 75,
});

export const DEFAULT_THRESHOLDS = Object.freeze({
  warnFreeRamMb: 4608,
  criticalFreeRamMb: 3584,
  antigravityGpuOneCorePct: 50,
  dwmOneCorePct: 50,
  antigravityRendererWriteMb: 50_000,
  antigravityRendererWriteMbPerSec: 15,
  antigravityRendererActiveOneCorePct: 35,
  externalProcessRamSpikeMb: 3072,
  antigravityRendererRamWarnMb: 1200,
  antigravityRendererRamCriticalMb: 2400,
  antigravityGpuVramWarnMb: 512,
  antigravityGpuVramCriticalMb: 1024,
  antigravityCacheWarnMb: 512,
  antigravityCacheCriticalMb: 1536,
  magpieOneCorePct: 25,
  magpieCriticalOneCorePct: 100,
  magpieReadMb: 50_000,
  magpieUsageJsonlWarnMb: 20,
  magpieUsageJsonlCriticalMb: 50,
  brainLargestConvMb: 100,
  brainLargestConvFiles: 2000,
  maxHeadlessChromium: 2,
  codexThreadHistoryMb: 200,
  codexLogsDbMb: 50,
  codexWalMb: 4,
  codexActiveWriterLocks: 3,
  orcaMaxStallMs: 3000,
  glasswireReadMb: 100_000,
  glasswireOneCorePct: 15,
  maxDisplayAdapters: 2,
  killedSubagentsWarnCount: 25,
  killedSubagentsWarnMb: 100,
  staleIdleSubagentsWarnCount: 20,
  orcaUnreleasedWorkersWarnCount: 1,
  antigravitySidecarReadMbPerSecWarn: 20,
  antigravitySidecarReadMbPerSecCritical: 50,
  antigravitySidecarOneCorePct: 35,
  pagefileUsedWarnMb: 3072,
  pagefileUsedCriticalMb: 6144,
  memoryCompressionWarnMb: 1024,
  memoryCompressionCriticalMb: 1536,
  runawayBgCpuOneCorePct: 100,
  runawayBgCpuMinSec: 300,
  magpieReadMbPerSec: 15,
});

export const WATCHED_PROCESS_REGEX_PS =
  '^(Antigravity|language_server|dwm|magpie|chrome|chrome-headless-shell|node|msedgewebview2|GWCtlSrv|everything|GameViewer|codex|ChatGPT|Memory Compression|Orca|ffmpeg|python|alma-server|Alma|ollama|vmmem|vmmemWSL)$';

const SECRET_ASSIGN_RE =
  /((?:--)?(?:token|secret|apikey|api_key|api-key|password|passwd|authorization|access_token|refresh_token))([=:]\s*|\s+)([^\s"']+)/gi;
const BEARER_RE = /\b(Bearer)(\s+)([^\s"']+)/gi;

export function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

export function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sanitizePath(inputPath, homeDir = os.homedir()) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  let out = inputPath;
  if (homeDir && typeof homeDir === 'string') {
    const trimmedHome = homeDir.replace(/[\\/]+$/, '');
    if (trimmedHome) {
      const variants = new Set([trimmedHome, trimmedHome.replace(/\\/g, '/'), trimmedHome.replace(/\//g, '\\')]);
      for (const variant of variants) {
        const re = new RegExp(escapeRegExp(variant), 'gi');
        out = out.replace(re, '~');
      }
    }
  }
  return out;
}

export function sanitizeCommandLine(cmd, homeDir = os.homedir(), maxLen = 220) {
  if (!cmd || typeof cmd !== 'string') return '';
  let out = sanitizePath(cmd, homeDir);
  out = out.replace(BEARER_RE, '$1$2[REDACTED]');
  out = out.replace(SECRET_ASSIGN_RE, '$1$2[REDACTED]');
  if (out.length > maxLen) {
    out = out.slice(0, maxLen);
  }
  return out;
}

export function classifyAntigravityRole(cmd) {
  const lower = String(cmd || '').toLowerCase();
  if (lower.includes('--type=gpu-process')) return 'gpu-process';
  if (lower.includes('--type=renderer')) return 'renderer';
  if (lower.includes('--type=utility')) return 'utility';
  if (lower.includes('--type=crashpad-handler')) return 'crashpad';
  if (lower.includes('sidecar_sdk') || lower.includes('register_loader.js')) return 'sidecar';
  return 'main';
}

export function summarizeAntigravityRender(watched = [], antigravityCache = null) {
  const rows = Array.isArray(watched) ? watched : [];
  const processes = [];
  let rendererCount = 0;
  let rendererTotalRamMb = 0;
  let rendererPeakRamMb = 0;
  let rendererTotalPrivateMb = 0;
  let sidecarCount = 0;
  let sidecarTotalRamMb = 0;
  let sidecarMaxReadMbPerSec = 0;
  let sidecarMaxOneCorePct = 0;
  let gpuProcessPid = null;
  let gpuProcessRamMb = 0;
  let gpuProcessPrivateMb = 0;
  let gpuProcessDedicatedVramMb = 0;
  let gpuProcessSharedGpuMb = 0;
  let totalDedicatedVramMb = 0;
  let totalSharedGpuMb = 0;

  for (const p of rows) {
    if (String(p?.name || '').toLowerCase() !== 'antigravity') continue;
    const role = classifyAntigravityRole(p.cmd);
    const ramMb = round1(Number(p.ramMb) || 0);
    const privateMb = round1(Number(p.privateMb) || 0);
    const dedicatedVramMb = round1(Number(p.dedicatedVramMb) || 0);
    const sharedGpuMb = round1(Number(p.sharedGpuMb) || 0);
    const oneCorePct = round1(Number(p.oneCorePct) || 0);
    const writeMb = round1(Number(p.writeMb) || 0);
    const readMbPerSec = round1(Number(p.readMbPerSec) || 0);

    totalDedicatedVramMb = round1(totalDedicatedVramMb + dedicatedVramMb);
    totalSharedGpuMb = round1(totalSharedGpuMb + sharedGpuMb);

    if (role === 'renderer') {
      rendererCount += 1;
      rendererTotalRamMb = round1(rendererTotalRamMb + ramMb);
      rendererPeakRamMb = Math.max(rendererPeakRamMb, ramMb);
      rendererTotalPrivateMb = round1(rendererTotalPrivateMb + privateMb);
    } else if (role === 'sidecar') {
      sidecarCount += 1;
      sidecarTotalRamMb = round1(sidecarTotalRamMb + ramMb);
      sidecarMaxReadMbPerSec = round1(Math.max(sidecarMaxReadMbPerSec, readMbPerSec));
      sidecarMaxOneCorePct = round1(Math.max(sidecarMaxOneCorePct, oneCorePct));
    } else if (role === 'gpu-process') {
      if (gpuProcessPid === null || dedicatedVramMb > gpuProcessDedicatedVramMb || ramMb > gpuProcessRamMb) {
        gpuProcessPid = Number(p.pid) || 0;
        gpuProcessRamMb = ramMb;
        gpuProcessPrivateMb = privateMb;
        gpuProcessDedicatedVramMb = dedicatedVramMb;
        gpuProcessSharedGpuMb = sharedGpuMb;
      }
    }

    processes.push({
      pid: Number(p.pid) || 0,
      role,
      ramMb,
      privateMb,
      dedicatedVramMb,
      sharedGpuMb,
      oneCorePct,
      writeMb,
      readMbPerSec,
    });
  }

  processes.sort((a, b) => b.dedicatedVramMb - a.dedicatedVramMb || b.ramMb - a.ramMb);

  return {
    processCount: processes.length,
    rendererCount,
    rendererTotalRamMb,
    rendererPeakRamMb,
    rendererTotalPrivateMb,
    sidecarCount,
    sidecarTotalRamMb,
    sidecarMaxReadMbPerSec,
    sidecarMaxOneCorePct,
    gpuProcessPid,
    gpuProcessRamMb,
    gpuProcessPrivateMb,
    gpuProcessDedicatedVramMb,
    gpuProcessSharedGpuMb,
    totalDedicatedVramMb,
    totalSharedGpuMb,
    diskCacheMb: round1(Number(antigravityCache?.totalMb) || 0),
    processes,
  };
}
