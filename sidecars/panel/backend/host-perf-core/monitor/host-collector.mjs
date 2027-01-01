import { execFileSync as nodeExecFileSync } from 'node:child_process';
import os from 'node:os';
import {
  SCHEMA_VERSION,
  WATCHED_PROCESS_REGEX_PS,
  round1,
  toArray,
  sanitizeCommandLine,
  sanitizePath,
  summarizeAntigravityRender,
} from './schema.mjs';
import { collectFilesystemTelemetry } from './fs-collector.mjs';

const STATIC_META_TTL_MS = 5 * 60 * 1000;
const DEFAULT_DELTA_MAX_AGE_MS = 60 * 1000;
const MIB = 1024 * 1024;
const WATCHED_PROCESS_RE = new RegExp(WATCHED_PROCESS_REGEX_PS, 'i');
const HOST_EXEC_CACHE = new WeakMap();

function getExecCacheEntry(execFileSync) {
  let entry = HOST_EXEC_CACHE.get(execFileSync);
  if (!entry) {
    entry = { staticMeta: null, prevSample: null };
    HOST_EXEC_CACHE.set(execFileSync, entry);
  }
  return entry;
}

export function resetHostCollectorCache() {
  HOST_EXEC_CACHE.delete(nodeExecFileSync);
}

export function collectGpuTelemetry({ execFileSync = nodeExecFileSync } = {}) {
  try {
    const out = String(
      execFileSync(
        'nvidia-smi',
        [
          '--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw',
          '--format=csv,noheader,nounits',
        ],
        { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      )
    ).trim();
    if (!out) return null;
    const firstLine = out.split(/\r?\n/)[0];
    const [name, usedMb, totalMb, utilPct, tempC, powerW] = firstLine.split(',').map((s) => s.trim());
    return {
      name,
      usedVramMb: Number(usedMb) || 0,
      totalVramMb: Number(totalMb) || 0,
      utilPct: Number(utilPct) || 0,
      tempC: Number(tempC) || 0,
      powerW: Number(powerW) || 0,
    };
  } catch {
    return null;
  }
}

function sanitizeProcessRow(row, homeDir) {
  const out = {
    pid: Number(row?.pid) || 0,
    name: String(row?.name || ''),
    oneCorePct: round1(Number(row?.oneCorePct) || 0),
    allCoresPct: round1(Number(row?.allCoresPct) || 0),
    cpuSec: round1(Number(row?.cpuSec) || 0),
    ramMb: round1(Number(row?.ramMb) || 0),
    privateMb: round1(Number(row?.privateMb) || 0),
    dedicatedVramMb: round1(Number(row?.dedicatedVramMb) || 0),
    sharedGpuMb: round1(Number(row?.sharedGpuMb) || 0),
    handles: Number(row?.handles) || 0,
    readMb: round1(Number(row?.readMb) || 0),
    writeMb: round1(Number(row?.writeMb) || 0),
    readMbPerSec:
      row?.readMbPerSec !== null &&
      row?.readMbPerSec !== undefined &&
      Number.isFinite(Number(row.readMbPerSec))
        ? round1(Number(row.readMbPerSec))
        : null,
    writeMbPerSec:
      row?.writeMbPerSec !== null &&
      row?.writeMbPerSec !== undefined &&
      Number.isFinite(Number(row.writeMbPerSec))
        ? round1(Number(row.writeMbPerSec))
        : null,
    writeOpsPerSec:
      row?.writeOpsPerSec !== null &&
      row?.writeOpsPerSec !== undefined &&
      Number.isFinite(Number(row.writeOpsPerSec))
        ? round1(Number(row.writeOpsPerSec))
        : null,
    pageFaults: Number(row?.pageFaults) || 0,
    cmd: sanitizeCommandLine(String(row?.cmd || ''), homeDir),
  };
  if (
    row?.parentPid !== null &&
    row?.parentPid !== undefined &&
    Number.isFinite(Number(row.parentPid))
  ) {
    out.parentPid = Number(row.parentPid);
  }
  if (
    row?.creationDateMs !== null &&
    row?.creationDateMs !== undefined &&
    Number.isFinite(Number(row.creationDateMs))
  ) {
    out.creationDateMs = Number(row.creationDateMs);
  }
  return out;
}

function insertTop12(list, item, scoreKey) {
  const val = item[scoreKey];
  if (list.length === 12 && val <= list[11][scoreKey]) return;
  let pos = list.length;
  while (pos > 0 && val > list[pos - 1][scoreKey]) {
    pos -= 1;
  }
  if (pos >= 12) return;
  list.splice(pos, 0, item);
  if (list.length > 12) list.pop();
}

function insertTop12Write(list, item) {
  const rate = Number(item.writeMbPerSec) || 0;
  const total = Number(item.writeMb) || 0;
  if (list.length === 12) {
    const lastRate = Number(list[11].writeMbPerSec) || 0;
    const lastTotal = Number(list[11].writeMb) || 0;
    if (rate < lastRate || (rate === lastRate && total <= lastTotal)) return;
  }
  let pos = list.length;
  while (pos > 0) {
    const prevRate = Number(list[pos - 1].writeMbPerSec) || 0;
    const prevTotal = Number(list[pos - 1].writeMb) || 0;
    if (rate > prevRate || (rate === prevRate && total > prevTotal)) {
      pos -= 1;
    } else {
      break;
    }
  }
  if (pos >= 12) return;
  list.splice(pos, 0, item);
  if (list.length > 12) list.pop();
}

function buildDisplayEnumLines(includeDisplays) {
  if (!includeDisplays) return [`$displays = @()`];
  return [
    `$displays = @(Get-CimInstance Win32_PnPEntity -Filter 'PNPClass=''Display'' AND ConfigManagerErrorCode=0' -Property Name,Status -OperationTimeoutSec 4 -ErrorAction SilentlyContinue | ForEach-Object { [PSCustomObject]@{ Name = [string]$_.Name; CurrentRefreshRate = $null; Status = if ($_.Status) { [string]$_.Status } else { 'OK' } } })`,
    `if ($displays.Count -eq 0) { $displays = @(Get-CimInstance Win32_VideoController -Filter 'ConfigManagerErrorCode=0 OR ConfigManagerErrorCode IS NULL' -Property Name,CurrentRefreshRate,Status -OperationTimeoutSec 3 -ErrorAction SilentlyContinue | Select-Object Name,CurrentRefreshRate,Status) }`,
  ];
}

function buildColdPsScript(safeSample, includeDisplays) {
  const displayLines = buildDisplayEnumLines(includeDisplays);

  return [
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
    `$os = Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory,TotalVisibleMemorySize,FreeVirtualMemory,TotalVirtualMemorySize`,
    `$cores = [Environment]::ProcessorCount`,
    `$p1 = @(Get-Process -ErrorAction SilentlyContinue | Select-Object Id,Name,CPU,WorkingSet64,Handles)`,
    `$cim1 = @(Get-CimInstance Win32_Process -Property ProcessId,ReadTransferCount,WriteTransferCount,WriteOperationCount -ErrorAction SilentlyContinue)`,
    `$cm1 = @{}; foreach ($c1 in $cim1) { $cm1[[int]$c1.ProcessId] = $c1 }`,
    `$pd1 = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter 'Name=''_Total''' -Property DiskWriteBytesPersec,DiskWritesPersec,DiskReadBytesPersec,DiskReadsPersec -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `Start-Sleep -Seconds ${safeSample}`,
    `$p2 = @(Get-Process -ErrorAction SilentlyContinue | Select-Object Id,Name,CPU,WorkingSet64,PrivateMemorySize64,Handles)`,
    `$sampleTsMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()`,
    `$m = @{}; foreach ($x in $p1) { $m[[int]$x.Id] = $x }`,
    `$agyPids = @($p2 | Where-Object { $_.Name -ieq 'Antigravity' } | ForEach-Object { [int]$_.Id })`,
    `$gpuPidMap = @{}`,
    `if ($agyPids.Count -gt 0) {`,
    `  try {`,
    `    $gpuRaw = @(Get-CimInstance Win32_PerfRawData_GPUPerformanceCounters_GPUProcessMemory -Property Name,DedicatedUsage,SharedUsage -ErrorAction SilentlyContinue)`,
    `    foreach ($s in $gpuRaw) {`,
    `      if ($s.Name -match '^pid_(\\d+)_') {`,
    `        $gpid = [int]$Matches[1]`,
    `        if ($agyPids -contains $gpid) {`,
    `          if (-not $gpuPidMap.ContainsKey($gpid)) { $gpuPidMap[$gpid] = @{ ded = 0.0; shr = 0.0 } }`,
    `          $gpuPidMap[$gpid].ded += [double]$s.DedicatedUsage`,
    `          $gpuPidMap[$gpid].shr += [double]$s.SharedUsage`,
    `        }`,
    `      }`,
    `    }`,
    `  } catch {}`,
    `}`,
    `$cim = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ReadTransferCount,WriteTransferCount,WriteOperationCount,PageFaults,CommandLine -ErrorAction SilentlyContinue)`,
    `$cm = @{}; foreach ($c in $cim) { $cm[[int]$c.ProcessId] = $c }`,
    `$pd2 = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter 'Name=''_Total''' -Property DiskWriteBytesPersec,DiskWritesPersec,DiskReadBytesPersec,DiskReadsPersec -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `$browserRe = '^(chrome|msedge|chromium|chrome-headless-shell)$'`,
    `$raw = [System.Collections.Generic.List[object]]::new($p2.Count)`,
    `$rows = @(foreach ($y in $p2) {`,
    `  $pidInt = [int]$y.Id`,
    `  $prev = $m[$pidInt]`,
    `  $yCpu = if ($null -ne $y.CPU) { [double]$y.CPU } else { 0.0 }`,
    `  $d = if ($null -ne $prev -and $null -ne $y.CPU -and $null -ne $prev.CPU) { $yCpu - [double]$prev.CPU } else { 0.0 }`,
    `  if ($d -lt 0) { $d = 0.0 }`,
    `  $ci = $cm[$pidInt]`,
    `  $ci1 = $cm1[$pidInt]`,
    `  $gmem = $gpuPidMap[$pidInt]`,
    `  $isBrowser = $y.Name -imatch $browserRe`,
    `  $ciPpid = if ($isBrowser -and $null -ne $ci -and $null -ne $ci.ParentProcessId) { [int]$ci.ParentProcessId } else { $null }`,
    `  $ciCts = if ($isBrowser -and $null -ne $ci -and $null -ne $ci.CreationDate) { try { ([DateTimeOffset]$ci.CreationDate).ToUnixTimeMilliseconds() } catch { $null } } else { $null }`,
    `  $ciRead = if ($null -ne $ci -and $null -ne $ci.ReadTransferCount) { [double]$ci.ReadTransferCount } else { 0.0 }`,
    `  $ciWrite = if ($null -ne $ci -and $null -ne $ci.WriteTransferCount) { [double]$ci.WriteTransferCount } else { 0.0 }`,
    `  $ciWriteOps = if ($null -ne $ci -and $null -ne $ci.WriteOperationCount) { [double]$ci.WriteOperationCount } else { 0.0 }`,
    `  $dRead = if ($null -ne $ci1 -and $null -ne $ci1.ReadTransferCount) { [math]::Max(0.0, $ciRead - [double]$ci1.ReadTransferCount) } else { 0.0 }`,
    `  $dWrite = if ($null -ne $ci1 -and $null -ne $ci1.WriteTransferCount) { [math]::Max(0.0, $ciWrite - [double]$ci1.WriteTransferCount) } else { 0.0 }`,
    `  $dWriteOps = if ($null -ne $ci1 -and $null -ne $ci1.WriteOperationCount) { [math]::Max(0.0, $ciWriteOps - [double]$ci1.WriteOperationCount) } else { 0.0 }`,
    `  $null = $raw.Add(@($pidInt, $yCpu, $ciRead, $ciWrite, $ciWriteOps))`,
    `  [PSCustomObject]@{`,
    `    pid = $pidInt`,
    `    parentPid = $ciPpid`,
    `    creationDateMs = $ciCts`,
    `    name = [string]$y.Name`,
    `    oneCorePct = [math]::Round(($d / ${safeSample}.0) * 100, 1)`,
    `    allCoresPct = [math]::Round(($d / ${safeSample}.0 / [math]::Max(1, $cores)) * 100, 1)`,
    `    cpuSec = if ($null -ne $y.CPU) { [math]::Round($yCpu, 1) } else { 0 }`,
    `    ramMb = if ($null -ne $y.WorkingSet64) { [math]::Round(([double]$y.WorkingSet64) / 1MB, 1) } else { 0 }`,
    `    privateMb = if ($null -ne $y.PrivateMemorySize64) { [math]::Round(([double]$y.PrivateMemorySize64) / 1MB, 1) } else { 0 }`,
    `    dedicatedVramMb = if ($null -ne $gmem) { [math]::Round(($gmem.ded) / 1MB, 1) } else { 0 }`,
    `    sharedGpuMb = if ($null -ne $gmem) { [math]::Round(($gmem.shr) / 1MB, 1) } else { 0 }`,
    `    handles = if ($null -ne $y.Handles) { [int]$y.Handles } else { 0 }`,
    `    readMb = [math]::Round($ciRead / 1MB, 1)`,
    `    writeMb = [math]::Round($ciWrite / 1MB, 1)`,
    `    readMbPerSec = [math]::Round($dRead / 1MB / ${safeSample}.0, 2)`,
    `    writeMbPerSec = [math]::Round($dWrite / 1MB / ${safeSample}.0, 2)`,
    `    writeOpsPerSec = [math]::Round($dWriteOps / ${safeSample}.0, 1)`,
    `    pageFaults = if ($null -ne $ci -and $null -ne $ci.PageFaults) { [int64]$ci.PageFaults } else { 0 }`,
    `    cmd = if ($null -ne $ci -and $ci.CommandLine) { $ci.CommandLine.Substring(0, [Math]::Min(320, $ci.CommandLine.Length)) } else { '' }`,
    `  }`,
    `})`,
    `$pf = @(Get-CimInstance Win32_PageFileUsage -Property Name,AllocatedBaseSize,CurrentUsage,PeakUsage -ErrorAction SilentlyContinue | Select-Object Name,AllocatedBaseSize,CurrentUsage,PeakUsage)`,
    `$disk = $null`,
    `$pdRaw = $null`,
    `if ($null -ne $pd2) {`,
    `  $pdRaw = @([double]$pd2.DiskWriteBytesPersec, [double]$pd2.DiskWritesPersec, [double]$pd2.DiskReadBytesPersec, [double]$pd2.DiskReadsPersec)`,
    `  if ($null -ne $pd1) {`,
    `    $pdW = [math]::Max(0.0, [double]$pd2.DiskWriteBytesPersec - [double]$pd1.DiskWriteBytesPersec)`,
    `    $pdWO = [math]::Max(0.0, [double]$pd2.DiskWritesPersec - [double]$pd1.DiskWritesPersec)`,
    `    $pdR = [math]::Max(0.0, [double]$pd2.DiskReadBytesPersec - [double]$pd1.DiskReadBytesPersec)`,
    `    $pdRO = [math]::Max(0.0, [double]$pd2.DiskReadsPersec - [double]$pd1.DiskReadsPersec)`,
    `    $disk = [PSCustomObject]@{ physicalWriteMbPerSec = [math]::Round($pdW / 1MB / ${safeSample}.0, 2); physicalWriteIops = [math]::Round($pdWO / ${safeSample}.0, 1); physicalReadMbPerSec = [math]::Round($pdR / 1MB / ${safeSample}.0, 2); physicalReadIops = [math]::Round($pdRO / ${safeSample}.0, 1) }`,
    `  }`,
    `}`,
    ...displayLines,
    `$watch = @($rows | Where-Object { $_.name -imatch '${WATCHED_PROCESS_REGEX_PS}' } | Sort-Object oneCorePct,ramMb -Descending)`,
    `$topCpu = @($rows | Sort-Object oneCorePct -Descending | Select-Object -First 12)`,
    `$topRam = @($rows | Sort-Object ramMb -Descending | Select-Object -First 12)`,
    `$topWrite = @($rows | Sort-Object writeMbPerSec,writeMb -Descending | Select-Object -First 12)`,
    `[PSCustomObject]@{`,
    `  sampleTsMs = $sampleTsMs`,
    `  logicalCores = [int]$cores`,
    `  totalProcessCount = $rows.Count`,
    `  freeRamMb = [math]::Round($os.FreePhysicalMemory / 1024, 1)`,
    `  totalRamMb = [math]::Round($os.TotalVisibleMemorySize / 1024, 1)`,
    `  freeVirtualMb = [math]::Round($os.FreeVirtualMemory / 1024, 1)`,
    `  totalVirtualMb = [math]::Round($os.TotalVirtualMemorySize / 1024, 1)`,
    `  pagefiles = $pf`,
    `  displays = $displays`,
    `  disk = $disk`,
    `  watched = $watch`,
    `  topCpu = $topCpu`,
    `  topRam = $topRam`,
    `  topWrite = $topWrite`,
    `  _raw = $raw`,
    `  _pdRaw = $pdRaw`,
    `} | ConvertTo-Json -Depth 4 -Compress`,
  ].join('\n');
}

function buildIncrementalPsScript(includeDisplays) {
  const osProps = includeDisplays
    ? 'FreePhysicalMemory,TotalVisibleMemorySize,FreeVirtualMemory,TotalVirtualMemorySize'
    : 'FreePhysicalMemory,FreeVirtualMemory,TotalVirtualMemorySize';
  const displayLines = buildDisplayEnumLines(includeDisplays);

  return [
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
    `$os = Get-CimInstance Win32_OperatingSystem -Property ${osProps}`,
    `$cores = [Environment]::ProcessorCount`,
    `$p2 = @(Get-Process -ErrorAction SilentlyContinue | Select-Object Id,Name,CPU,WorkingSet64,PrivateMemorySize64,Handles)`,
    `$sampleTsMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()`,
    `$agyPids = @($p2 | Where-Object { $_.Name -ieq 'Antigravity' } | ForEach-Object { [int]$_.Id })`,
    `$gpuPidMap = @{}`,
    `if ($agyPids.Count -gt 0) {`,
    `  try {`,
    `    $gpuRaw = @(Get-CimInstance Win32_PerfRawData_GPUPerformanceCounters_GPUProcessMemory -Property Name,DedicatedUsage,SharedUsage -ErrorAction SilentlyContinue)`,
    `    foreach ($s in $gpuRaw) {`,
    `      if ($s.Name -match '^pid_(\\d+)_') {`,
    `        $gpid = [int]$Matches[1]`,
    `        if ($agyPids -contains $gpid) {`,
    `          if (-not $gpuPidMap.ContainsKey($gpid)) { $gpuPidMap[$gpid] = @{ ded = 0.0; shr = 0.0 } }`,
    `          $gpuPidMap[$gpid].ded += [double]$s.DedicatedUsage`,
    `          $gpuPidMap[$gpid].shr += [double]$s.SharedUsage`,
    `        }`,
    `      }`,
    `    }`,
    `  } catch {}`,
    `}`,
    `$cim = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ReadTransferCount,WriteTransferCount,WriteOperationCount,PageFaults,CommandLine -ErrorAction SilentlyContinue)`,
    `$cm = @{}; foreach ($c in $cim) { $cm[[int]$c.ProcessId] = $c }`,
    `$pd = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Filter 'Name=''_Total''' -Property DiskWriteBytesPersec,DiskWritesPersec,DiskReadBytesPersec,DiskReadsPersec -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `$pdRaw = if ($null -ne $pd) { @([double]$pd.DiskWriteBytesPersec, [double]$pd.DiskWritesPersec, [double]$pd.DiskReadBytesPersec, [double]$pd.DiskReadsPersec) } else { $null }`,
    `$browserRe = '^(chrome|msedge|chromium|chrome-headless-shell)$'`,
    `$rawRows = [System.Collections.Generic.List[object]]::new($p2.Count)`,
    `foreach ($y in $p2) {`,
    `  $pidInt = [int]$y.Id`,
    `  $ci = $cm[$pidInt]`,
    `  $gmem = $gpuPidMap[$pidInt]`,
    `  $yName = [string]$y.Name`,
    `  $isBrowser = $yName -imatch $browserRe`,
    `  $cPpid = if ($isBrowser -and $null -ne $ci -and $null -ne $ci.ParentProcessId) { [int]$ci.ParentProcessId } else { $null }`,
    `  $cCts = if ($isBrowser -and $null -ne $ci -and $null -ne $ci.CreationDate) { try { ([DateTimeOffset]$ci.CreationDate).ToUnixTimeMilliseconds() } catch { $null } } else { $null }`,
    `  $yCpu = if ($null -ne $y.CPU) { [double]$y.CPU } else { 0.0 }`,
    `  $yWs = if ($null -ne $y.WorkingSet64) { [double]$y.WorkingSet64 } else { 0.0 }`,
    `  $yPm = if ($null -ne $y.PrivateMemorySize64) { [double]$y.PrivateMemorySize64 } else { 0.0 }`,
    `  $gDed = if ($null -ne $gmem) { [double]$gmem.ded } else { 0.0 }`,
    `  $gShr = if ($null -ne $gmem) { [double]$gmem.shr } else { 0.0 }`,
    `  $yH = if ($null -ne $y.Handles) { [int]$y.Handles } else { 0 }`,
    `  $cRead = if ($null -ne $ci -and $null -ne $ci.ReadTransferCount) { [double]$ci.ReadTransferCount } else { 0.0 }`,
    `  $cWrite = if ($null -ne $ci -and $null -ne $ci.WriteTransferCount) { [double]$ci.WriteTransferCount } else { 0.0 }`,
    `  $cWriteOps = if ($null -ne $ci -and $null -ne $ci.WriteOperationCount) { [double]$ci.WriteOperationCount } else { 0.0 }`,
    `  $cPf = if ($null -ne $ci -and $null -ne $ci.PageFaults) { [int64]$ci.PageFaults } else { 0 }`,
    `  $cCmd = if ($null -ne $ci -and $ci.CommandLine -and ($yWs -ge 67108864 -or $yCpu -ge 2.0 -or $cWrite -ge 10485760 -or $isBrowser -or $yName -imatch '${WATCHED_PROCESS_REGEX_PS}')) { $ci.CommandLine.Substring(0, [Math]::Min(320, $ci.CommandLine.Length)) } else { '' }`,
    `  $null = $rawRows.Add(@($pidInt, $yName, $yCpu, $yWs, $yPm, $gDed, $gShr, $yH, $cRead, $cWrite, $cPf, $cCmd, $cWriteOps, $cPpid, $cCts))`,
    `}`,
    `$pf = @(Get-CimInstance Win32_PageFileUsage -Property Name,AllocatedBaseSize,CurrentUsage,PeakUsage -ErrorAction SilentlyContinue | Select-Object Name,AllocatedBaseSize,CurrentUsage,PeakUsage)`,
    ...displayLines,
    `[PSCustomObject]@{`,
    `  sampleTsMs = $sampleTsMs`,
    `  logicalCores = [int]$cores`,
    `  totalProcessCount = $rawRows.Count`,
    `  freeRamMb = [math]::Round($os.FreePhysicalMemory / 1024, 1)`,
    `  totalRamMb = if ($os.TotalVisibleMemorySize) { [math]::Round($os.TotalVisibleMemorySize / 1024, 1) } else { 0 }`,
    `  freeVirtualMb = [math]::Round($os.FreeVirtualMemory / 1024, 1)`,
    `  totalVirtualMb = [math]::Round($os.TotalVirtualMemorySize / 1024, 1)`,
    `  pagefiles = $pf`,
    `  displays = $displays`,
    `  rawRows = $rawRows`,
    `  _pdRaw = $pdRaw`,
    `} | ConvertTo-Json -Depth 4 -Compress`,
  ].join('\n');
}

export function collectWindowsProcessTelemetry(
  sampleSec = 2,
  {
    execFileSync = nodeExecFileSync,
    homeDir = os.homedir(),
    incremental = true,
    maxDeltaAgeMs = DEFAULT_DELTA_MAX_AGE_MS,
    nowMs = Date.now(),
  } = {}
) {
  const safeSample = Math.max(1, Math.min(10, Math.round(sampleSec)));
  const cacheEntry = getExecCacheEntry(execFileSync);
  const hasFreshStatic = Boolean(
    cacheEntry.staticMeta && nowMs - cacheEntry.staticMeta.cachedAtMs < STATIC_META_TTL_MS
  );
  const canDelta = Boolean(
    incremental !== false &&
      cacheEntry.prevSample &&
      nowMs - cacheEntry.prevSample.capturedAtMs >= 0 &&
      nowMs - cacheEntry.prevSample.capturedAtMs <= maxDeltaAgeMs
  );

  const psScript = canDelta
    ? buildIncrementalPsScript(!hasFreshStatic)
    : buildColdPsScript(safeSample, !hasFreshStatic);

  const out = String(
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
      encoding: 'utf8',
      timeout: (canDelta ? 18 : safeSample + 20) * 1000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  );

  const parsed = JSON.parse(out.replace(/^\uFEFF/, '').trim());
  const sampleTsMs = Number(parsed.sampleTsMs) || nowMs;
  const logicalCores =
    Number(parsed.logicalCores) || cacheEntry.staticMeta?.logicalCores || os.cpus().length;
  const totalRamMb =
    round1(Number(parsed.totalRamMb) || cacheEntry.staticMeta?.totalRamMb || 0);
  const displays =
    !hasFreshStatic || (Array.isArray(parsed.displays) && parsed.displays.length > 0)
      ? toArray(parsed.displays)
      : cacheEntry.staticMeta.displays;

  if (!hasFreshStatic || !cacheEntry.staticMeta) {
    cacheEntry.staticMeta = {
      logicalCores,
      totalRamMb,
      displays,
      cachedAtMs: nowMs,
    };
  }

  const pagefiles = toArray(parsed.pagefiles).map((pf) => ({
    ...pf,
    Name: pf?.Name ? sanitizePath(String(pf.Name), homeDir) : '',
    AllocatedBaseSize: Number(pf?.AllocatedBaseSize) || 0,
    CurrentUsage: Number(pf?.CurrentUsage) || 0,
    PeakUsage: Number(pf?.PeakUsage) || 0,
  }));

  if (Array.isArray(parsed.rawRows)) {
    const rawRows = parsed.rawRows;
    const prevSample = cacheEntry.prevSample;
    const prevProcs = prevSample?.procs || new Map();
    const dtSec = Math.max(
      0.1,
      prevSample?.sampleTsMs
        ? (sampleTsMs - prevSample.sampleTsMs) / 1000
        : (nowMs - (prevSample?.capturedAtMs || nowMs - safeSample * 1000)) / 1000
    );

    const nextProcs = new Map();
    const watchedRaw = [];
    const topCpuRaw = [];
    const topRamRaw = [];
    const topWriteRaw = [];

    for (let i = 0; i < rawRows.length; i += 1) {
      const r = rawRows[i];
      if (!r) continue;
      const isTuple = Array.isArray(r);
      const pid = Number(isTuple ? r[0] : r.pid) || 0;
      const name = String((isTuple ? r[1] : r.name) || '');
      const cpu = Number(isTuple ? r[2] : r.cpu) || 0;
      const ws = Number(isTuple ? r[3] : r.ws) || 0;
      const pm = Number(isTuple ? r[4] : r.pm) || 0;
      const ded = Number(isTuple ? r[5] : r.ded) || 0;
      const shr = Number(isTuple ? r[6] : r.shr) || 0;
      const handles = Number(isTuple ? r[7] : r.handles) || 0;
      const read = Number(isTuple ? r[8] : r.read) || 0;
      const write = Number(isTuple ? r[9] : r.write) || 0;
      const pf = Number(isTuple ? r[10] : r.pf) || 0;
      const cmd = String((isTuple ? r[11] : r.cmd) || '');
      const writeOps = Number(isTuple ? r[12] : r.writeOps) || 0;
      const parentPid = isTuple
        ? r.length >= 14 && r[13] !== null && r[13] !== undefined
          ? Number(r[13])
          : null
        : r.parentPid !== null && r.parentPid !== undefined
          ? Number(r.parentPid)
          : null;
      const creationDateMs = isTuple
        ? r.length >= 15 && r[14] !== null && r[14] !== undefined
          ? Number(r[14])
          : null
        : r.creationDateMs !== null && r.creationDateMs !== undefined
          ? Number(r.creationDateMs)
          : null;
      nextProcs.set(pid, { cpu, read, write, writeOps });

      const prev = prevProcs.get(pid);
      const dCpu = prev ? Math.max(0, cpu - prev.cpu) : 0;
      const dRead = prev ? Math.max(0, read - prev.read) : 0;
      const dWrite = prev ? Math.max(0, write - prev.write) : 0;
      const dWriteOps =
        prev && typeof prev.writeOps === 'number' ? Math.max(0, writeOps - prev.writeOps) : null;

      const row = {
        pid,
        parentPid,
        creationDateMs,
        name,
        oneCorePct: round1((dCpu / dtSec) * 100),
        allCoresPct: round1((dCpu / dtSec / Math.max(1, logicalCores)) * 100),
        cpuSec: round1(cpu),
        ramMb: round1(ws / MIB),
        privateMb: round1(pm / MIB),
        dedicatedVramMb: round1(ded / MIB),
        sharedGpuMb: round1(shr / MIB),
        handles,
        readMb: round1(read / MIB),
        writeMb: round1(write / MIB),
        readMbPerSec: Math.round((dRead / MIB / dtSec) * 100) / 100,
        writeMbPerSec: Math.round((dWrite / MIB / dtSec) * 100) / 100,
        writeOpsPerSec: dWriteOps !== null ? round1(dWriteOps / dtSec) : null,
        pageFaults: pf,
        cmd,
      };

      if (WATCHED_PROCESS_RE.test(name)) {
        watchedRaw.push(row);
      }
      insertTop12(topCpuRaw, row, 'oneCorePct');
      insertTop12(topRamRaw, row, 'ramMb');
      insertTop12Write(topWriteRaw, row);
    }

    watchedRaw.sort((a, b) => b.oneCorePct - a.oneCorePct || b.ramMb - a.ramMb);

    let disk = null;
    const currPd = Array.isArray(parsed._pdRaw) && parsed._pdRaw.length >= 4 ? parsed._pdRaw : null;
    const prevPd = prevSample?.disk || null;
    if (currPd && prevPd) {
      const dW = Math.max(0, Number(currPd[0]) - Number(prevPd[0]));
      const dWO = Math.max(0, Number(currPd[1]) - Number(prevPd[1]));
      const dR = Math.max(0, Number(currPd[2]) - Number(prevPd[2]));
      const dRO = Math.max(0, Number(currPd[3]) - Number(prevPd[3]));
      disk = {
        physicalWriteMbPerSec: Math.round((dW / MIB / dtSec) * 100) / 100,
        physicalWriteIops: round1(dWO / dtSec),
        physicalReadMbPerSec: Math.round((dR / MIB / dtSec) * 100) / 100,
        physicalReadIops: round1(dRO / dtSec),
      };
    }

    const sanitizedByPid = new Map();
    const getSanitized = (r) => {
      let s = sanitizedByPid.get(r.pid);
      if (!s) {
        s = sanitizeProcessRow(r, homeDir);
        sanitizedByPid.set(r.pid, s);
      }
      return s;
    };

    cacheEntry.prevSample = {
      capturedAtMs: nowMs,
      sampleTsMs,
      procs: nextProcs,
      disk: currPd,
    };

    return {
      logicalCores,
      totalProcessCount: Number(parsed.totalProcessCount) || rawRows.length,
      freeRamMb: round1(Number(parsed.freeRamMb) || 0),
      totalRamMb,
      freeVirtualMb: round1(Number(parsed.freeVirtualMb) || 0),
      totalVirtualMb: round1(Number(parsed.totalVirtualMb) || 0),
      pagefiles,
      displays,
      disk,
      watched: watchedRaw.map(getSanitized),
      topCpu: topCpuRaw.map(getSanitized),
      topRam: topRamRaw.map(getSanitized),
      topWrite: topWriteRaw.map(getSanitized),
    };
  }

  const watched = toArray(parsed.watched).map((r) => sanitizeProcessRow(r, homeDir));
  const topCpu = toArray(parsed.topCpu).map((r) => sanitizeProcessRow(r, homeDir));
  const topRam = toArray(parsed.topRam).map((r) => sanitizeProcessRow(r, homeDir));
  const topWrite = toArray(parsed.topWrite).map((r) => sanitizeProcessRow(r, homeDir));
  const disk =
    parsed.disk && typeof parsed.disk === 'object'
      ? {
          physicalWriteMbPerSec:
            Math.round((Number(parsed.disk.physicalWriteMbPerSec) || 0) * 100) / 100,
          physicalWriteIops: round1(Number(parsed.disk.physicalWriteIops) || 0),
          physicalReadMbPerSec:
            Math.round((Number(parsed.disk.physicalReadMbPerSec) || 0) * 100) / 100,
          physicalReadIops: round1(Number(parsed.disk.physicalReadIops) || 0),
        }
      : null;

  const nextProcs = new Map();
  if (Array.isArray(parsed._raw)) {
    for (let i = 0; i < parsed._raw.length; i += 1) {
      const tuple = parsed._raw[i];
      if (!Array.isArray(tuple)) continue;
      nextProcs.set(Number(tuple[0]) || 0, {
        cpu: Number(tuple[1]) || 0,
        read: Number(tuple[2]) || 0,
        write: Number(tuple[3]) || 0,
        writeOps: tuple.length >= 5 ? Number(tuple[4]) || 0 : undefined,
      });
    }
  } else {
    for (const list of [watched, topCpu, topRam, topWrite]) {
      for (let i = 0; i < list.length; i += 1) {
        const r = list[i];
        if (!nextProcs.has(r.pid)) {
          nextProcs.set(r.pid, {
            cpu: Number(r.cpuSec) || 0,
            read: (Number(r.readMb) || 0) * MIB,
            write: (Number(r.writeMb) || 0) * MIB,
          });
        }
      }
    }
  }
  cacheEntry.prevSample = {
    capturedAtMs: nowMs,
    sampleTsMs,
    procs: nextProcs,
    disk: Array.isArray(parsed._pdRaw) && parsed._pdRaw.length >= 4 ? parsed._pdRaw : null,
  };

  return {
    logicalCores,
    totalProcessCount: Number(parsed.totalProcessCount) || 0,
    freeRamMb: round1(Number(parsed.freeRamMb) || 0),
    totalRamMb,
    freeVirtualMb: round1(Number(parsed.freeVirtualMb) || 0),
    totalVirtualMb: round1(Number(parsed.totalVirtualMb) || 0),
    pagefiles,
    displays,
    disk,
    watched,
    topCpu,
    topRam,
    topWrite,
  };
}

export function collectHostSnapshot({
  sampleSec = 2,
  homeDir = os.homedir(),
  repoRoot = process.cwd(),
  platform = process.platform,
  execFileSync = nodeExecFileSync,
  incremental = true,
  maxDeltaAgeMs = DEFAULT_DELTA_MAX_AGE_MS,
  nowMs = Date.now(),
} = {}) {
  const safeSample = Math.max(1, Math.min(10, Math.round(sampleSec)));
  const gpu = collectGpuTelemetry({ execFileSync });

  if (platform === 'win32') {
    const win = collectWindowsProcessTelemetry(safeSample, {
      execFileSync,
      homeDir,
      incremental,
      maxDeltaAgeMs,
      nowMs,
    });
    const orcaRunning = win.watched.some(
      (p) => String(p?.name || '').toLowerCase() === 'orca'
    );
    const filesystem = collectFilesystemTelemetry(homeDir, repoRoot, {
      platform,
      execFileSync,
      includeOrcaCli: orcaRunning,
    });
    const usedPct =
      win.totalRamMb > 0 ? round1(((win.totalRamMb - win.freeRamMb) / win.totalRamMb) * 100) : 0;

    return {
      schemaVersion: SCHEMA_VERSION,
      capturedAt: new Date().toISOString(),
      platform,
      sampleSec: safeSample,
      logicalCores: win.logicalCores,
      totalProcessCount: win.totalProcessCount,
      memory: {
        freeRamMb: win.freeRamMb,
        totalRamMb: win.totalRamMb,
        usedPct,
        freeVirtualMb: win.freeVirtualMb,
        totalVirtualMb: win.totalVirtualMb,
      },
      pagefiles: win.pagefiles,
      displays: win.displays,
      disk: win.disk,
      gpu,
      antigravityRender: summarizeAntigravityRender(win.watched, filesystem.antigravityCache),
      filesystem,
      watched: win.watched,
      topCpu: win.topCpu,
      topRam: win.topRam,
      topWrite: win.topWrite,
    };
  }

  const filesystem = collectFilesystemTelemetry(homeDir, repoRoot, {
    platform,
    execFileSync,
    includeOrcaCli: true,
  });

  const freeRamMb = round1(os.freemem() / (1024 * 1024));
  const totalRamMb = round1(os.totalmem() / (1024 * 1024));
  return {
    schemaVersion: SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    platform,
    sampleSec: safeSample,
    logicalCores: os.cpus().length,
    totalProcessCount: 0,
    memory: {
      freeRamMb,
      totalRamMb,
      usedPct: totalRamMb > 0 ? round1(((totalRamMb - freeRamMb) / totalRamMb) * 100) : 0,
      freeVirtualMb: null,
      totalVirtualMb: null,
    },
    pagefiles: [],
    displays: [],
    disk: null,
    gpu,
    antigravityRender: summarizeAntigravityRender([], filesystem.antigravityCache),
    filesystem,
    watched: [],
    topCpu: [],
    topRam: [],
    topWrite: [],
  };
}
