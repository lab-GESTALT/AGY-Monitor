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
  return {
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
    pageFaults: Number(row?.pageFaults) || 0,
    cmd: sanitizeCommandLine(String(row?.cmd || ''), homeDir),
  };
}

export function collectWindowsProcessTelemetry(
  sampleSec = 2,
  { execFileSync = nodeExecFileSync, homeDir = os.homedir() } = {}
) {
  const safeSample = Math.max(1, Math.min(10, Math.round(sampleSec)));
  const psScript = [
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
    `$os = Get-CimInstance Win32_OperatingSystem`,
    `$cores = (Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors`,
    `$p1 = @(Get-Process -ErrorAction SilentlyContinue | Select-Object Id,Name,CPU,WorkingSet64,Handles)`,
    `$cim1 = @(Get-CimInstance Win32_Process -Property ProcessId,ReadTransferCount,WriteTransferCount -ErrorAction SilentlyContinue)`,
    `$cm1 = @{}; foreach ($c1 in $cim1) { $cm1[[int]$c1.ProcessId] = $c1 }`,
    `Start-Sleep -Seconds ${safeSample}`,
    `$p2 = @(Get-Process -ErrorAction SilentlyContinue | Select-Object Id,Name,CPU,WorkingSet64,PrivateMemorySize64,Handles)`,
    `$m = @{}; foreach ($x in $p1) { $m[[int]$x.Id] = $x }`,
    `$agyPids = @($p2 | Where-Object { $_.Name -ieq 'Antigravity' } | ForEach-Object { [int]$_.Id })`,
    `$gpuPidMap = @{}`,
    `if ($agyPids.Count -gt 0) {`,
    `  try {`,
    `    $gpuCtr = Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage','\\GPU Process Memory(*)\\Shared Usage' -ErrorAction SilentlyContinue`,
    `    if ($gpuCtr) {`,
    `      foreach ($s in $gpuCtr.CounterSamples) {`,
    `        if ($s.InstanceName -match '^pid_(\\d+)_') {`,
    `          $gpid = [int]$Matches[1]`,
    `          if ($agyPids -contains $gpid) {`,
    `            if (-not $gpuPidMap.ContainsKey($gpid)) { $gpuPidMap[$gpid] = @{ ded = 0.0; shr = 0.0 } }`,
    `            if ($s.Path -like '*Dedicated Usage') { $gpuPidMap[$gpid].ded += [double]$s.CookedValue }`,
    `            elseif ($s.Path -like '*Shared Usage') { $gpuPidMap[$gpid].shr += [double]$s.CookedValue }`,
    `          }`,
    `        }`,
    `      }`,
    `    }`,
    `  } catch {}`,
    `}`,
    `$cim = @(Get-CimInstance Win32_Process -Property ProcessId,Name,ReadTransferCount,WriteTransferCount,PageFaults,CommandLine -ErrorAction SilentlyContinue)`,
    `$cm = @{}; foreach ($c in $cim) { $cm[[int]$c.ProcessId] = $c }`,
    `$rows = @(foreach ($y in $p2) {`,
    `  $prev = $m[[int]$y.Id]`,
    `  $d = if ($null -ne $prev -and $null -ne $y.CPU -and $null -ne $prev.CPU) { [double]$y.CPU - [double]$prev.CPU } else { 0.0 }`,
    `  if ($d -lt 0) { $d = 0.0 }`,
    `  $ci = $cm[[int]$y.Id]`,
    `  $ci1 = $cm1[[int]$y.Id]`,
    `  $gmem = $gpuPidMap[[int]$y.Id]`,
    `  $dRead = if ($null -ne $ci -and $null -ne $ci1 -and $null -ne $ci.ReadTransferCount -and $null -ne $ci1.ReadTransferCount) { [math]::Max(0.0, [double]$ci.ReadTransferCount - [double]$ci1.ReadTransferCount) } else { 0.0 }`,
    `  $dWrite = if ($null -ne $ci -and $null -ne $ci1 -and $null -ne $ci.WriteTransferCount -and $null -ne $ci1.WriteTransferCount) { [math]::Max(0.0, [double]$ci.WriteTransferCount - [double]$ci1.WriteTransferCount) } else { 0.0 }`,
    `  [PSCustomObject]@{`,
    `    pid = [int]$y.Id`,
    `    name = [string]$y.Name`,
    `    oneCorePct = [math]::Round(($d / ${safeSample}.0) * 100, 1)`,
    `    allCoresPct = [math]::Round(($d / ${safeSample}.0 / [math]::Max(1, $cores)) * 100, 1)`,
    `    cpuSec = if ($null -ne $y.CPU) { [math]::Round([double]$y.CPU, 1) } else { 0 }`,
    `    ramMb = if ($null -ne $y.WorkingSet64) { [math]::Round(([double]$y.WorkingSet64) / 1MB, 1) } else { 0 }`,
    `    privateMb = if ($null -ne $y.PrivateMemorySize64) { [math]::Round(([double]$y.PrivateMemorySize64) / 1MB, 1) } else { 0 }`,
    `    dedicatedVramMb = if ($null -ne $gmem) { [math]::Round(($gmem.ded) / 1MB, 1) } else { 0 }`,
    `    sharedGpuMb = if ($null -ne $gmem) { [math]::Round(($gmem.shr) / 1MB, 1) } else { 0 }`,
    `    handles = if ($null -ne $y.Handles) { [int]$y.Handles } else { 0 }`,
    `    readMb = if ($null -ne $ci -and $null -ne $ci.ReadTransferCount) { [math]::Round(([double]$ci.ReadTransferCount) / 1MB, 1) } else { 0 }`,
    `    writeMb = if ($null -ne $ci -and $null -ne $ci.WriteTransferCount) { [math]::Round(([double]$ci.WriteTransferCount) / 1MB, 1) } else { 0 }`,
    `    readMbPerSec = [math]::Round($dRead / 1MB / ${safeSample}.0, 2)`,
    `    writeMbPerSec = [math]::Round($dWrite / 1MB / ${safeSample}.0, 2)`,
    `    pageFaults = if ($null -ne $ci -and $null -ne $ci.PageFaults) { [int64]$ci.PageFaults } else { 0 }`,
    `    cmd = if ($null -ne $ci -and $ci.CommandLine) { $ci.CommandLine.Substring(0, [Math]::Min(320, $ci.CommandLine.Length)) } else { '' }`,
    `  }`,
    `})`,
    `$pf = @(Get-CimInstance Win32_PageFileUsage -ErrorAction SilentlyContinue | Select-Object Name,AllocatedBaseSize,CurrentUsage,PeakUsage)`,
    `$displays = @(Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue | Select-Object Name,CurrentRefreshRate,Status)`,
    `$watch = @($rows | Where-Object { $_.name -imatch '${WATCHED_PROCESS_REGEX_PS}' } | Sort-Object oneCorePct,ramMb -Descending)`,
    `$topCpu = @($rows | Sort-Object oneCorePct -Descending | Select-Object -First 12)`,
    `$topRam = @($rows | Sort-Object ramMb -Descending | Select-Object -First 12)`,
    `[PSCustomObject]@{`,
    `  logicalCores = [int]$cores`,
    `  totalProcessCount = $rows.Count`,
    `  freeRamMb = [math]::Round($os.FreePhysicalMemory / 1024, 1)`,
    `  totalRamMb = [math]::Round($os.TotalVisibleMemorySize / 1024, 1)`,
    `  freeVirtualMb = [math]::Round($os.FreeVirtualMemory / 1024, 1)`,
    `  totalVirtualMb = [math]::Round($os.TotalVirtualMemorySize / 1024, 1)`,
    `  pagefiles = $pf`,
    `  displays = $displays`,
    `  watched = $watch`,
    `  topCpu = $topCpu`,
    `  topRam = $topRam`,
    `} | ConvertTo-Json -Depth 4 -Compress`,
  ].join('\n');

  const out = String(
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
      encoding: 'utf8',
      timeout: (safeSample + 15) * 1000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  );

  const parsed = JSON.parse(out.replace(/^\uFEFF/, '').trim());
  const pagefiles = toArray(parsed.pagefiles).map((pf) => ({
    ...pf,
    Name: pf?.Name ? sanitizePath(String(pf.Name), homeDir) : '',
    AllocatedBaseSize: Number(pf?.AllocatedBaseSize) || 0,
    CurrentUsage: Number(pf?.CurrentUsage) || 0,
    PeakUsage: Number(pf?.PeakUsage) || 0,
  }));

  return {
    logicalCores: Number(parsed.logicalCores) || os.cpus().length,
    totalProcessCount: Number(parsed.totalProcessCount) || 0,
    freeRamMb: round1(Number(parsed.freeRamMb) || 0),
    totalRamMb: round1(Number(parsed.totalRamMb) || 0),
    freeVirtualMb: round1(Number(parsed.freeVirtualMb) || 0),
    totalVirtualMb: round1(Number(parsed.totalVirtualMb) || 0),
    pagefiles,
    displays: toArray(parsed.displays),
    watched: toArray(parsed.watched).map((r) => sanitizeProcessRow(r, homeDir)),
    topCpu: toArray(parsed.topCpu).map((r) => sanitizeProcessRow(r, homeDir)),
    topRam: toArray(parsed.topRam).map((r) => sanitizeProcessRow(r, homeDir)),
  };
}

export function collectHostSnapshot({
  sampleSec = 2,
  homeDir = os.homedir(),
  repoRoot = process.cwd(),
  platform = process.platform,
  execFileSync = nodeExecFileSync,
} = {}) {
  const safeSample = Math.max(1, Math.min(10, Math.round(sampleSec)));
  const filesystem = collectFilesystemTelemetry(homeDir, repoRoot, {
    platform,
    execFileSync,
    includeOrcaCli: true,
  });
  const gpu = collectGpuTelemetry({ execFileSync });

  if (platform === 'win32') {
    const win = collectWindowsProcessTelemetry(safeSample, { execFileSync, homeDir });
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
      gpu,
      antigravityRender: summarizeAntigravityRender(win.watched, filesystem.antigravityCache),
      filesystem,
      watched: win.watched,
      topCpu: win.topCpu,
      topRam: win.topRam,
    };
  }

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
    gpu,
    antigravityRender: summarizeAntigravityRender([], filesystem.antigravityCache),
    filesystem,
    watched: [],
    topCpu: [],
    topRam: [],
  };
}
