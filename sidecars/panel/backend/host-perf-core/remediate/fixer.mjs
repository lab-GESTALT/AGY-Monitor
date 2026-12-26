import { execFileSync as nodeExecFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { round1, toArray, sanitizePath, sanitizeCommandLine } from '../monitor/schema.mjs';
import { ANTIGRAVITY_PRODUCT_DIRS, parseJsoncObject } from '../monitor/fs-collector.mjs';
import { resolveLockDir, purgeStaleLocks } from '../lock/resource-lock.mjs';

const MIB = 1024 * 1024;
const SAFE_TASK_CONV_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const STRICT_TASK_LOG_RE = /^task-[a-zA-Z0-9_-]+\.log$/i;

function isStrictlyInsidePath(candidate, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function lstatNonSymlinkDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory() ? st : null;
  } catch {
    return null;
  }
}

export const RECOMMENDED_VSCODE_SETTINGS = Object.freeze({
  'files.watcherExclude': Object.freeze({
    '**/node_modules/**': true,
    '**/dist/**': true,
    '**/.git/objects/**': true,
    '**/.git/subtree-cache/**': true,
    '**/tmp/**': true,
    '**/*.mp4': true,
    '**/*.webm': true,
  }),
  'search.exclude': Object.freeze({
    '**/node_modules/**': true,
    '**/dist/**': true,
    '**/.git/objects/**': true,
    '**/tmp/**': true,
  }),
  'workbench.reduceMotion': 'on',
  'terminal.integrated.gpuAcceleration': 'off',
});

export function ensureWorkspaceVscodeSettings(
  repoRoot = process.cwd(),
  { dryRun = false, homeDir = os.homedir() } = {}
) {
  const settingsPath = path.join(repoRoot, '.vscode', 'settings.json');
  const displayPath = sanitizePath(settingsPath, homeDir);
  let existing = {};
  let existed = false;
  let prevRaw = '';
  try {
    prevRaw = fs.readFileSync(settingsPath, 'utf8');
    existed = true;
  } catch {
    existed = false;
  }
  if (existed) {
    if (prevRaw.trim().length > 0) {
      const parsed = parseJsoncObject(prevRaw);
      if (!parsed.ok) {
        return {
          ok: false,
          step: 'ensure-vscode-settings',
          path: displayPath,
          existed,
          changed: false,
          dryRun,
          action: 'invalid-jsonc',
          error: parsed.error || 'Unable to parse existing .vscode/settings.json',
        };
      }
      existing = parsed.value;
    }
  }

  const merged = {
    ...existing,
    'files.watcherExclude': {
      ...(existing['files.watcherExclude'] || {}),
      ...RECOMMENDED_VSCODE_SETTINGS['files.watcherExclude'],
    },
    'search.exclude': {
      ...(existing['search.exclude'] || {}),
      ...RECOMMENDED_VSCODE_SETTINGS['search.exclude'],
    },
    'workbench.reduceMotion': RECOMMENDED_VSCODE_SETTINGS['workbench.reduceMotion'],
    'terminal.integrated.gpuAcceleration':
      existing['terminal.integrated.gpuAcceleration'] ||
      RECOMMENDED_VSCODE_SETTINGS['terminal.integrated.gpuAcceleration'],
  };

  const nextJson = `${JSON.stringify(merged, null, 2)}\n`;
  const prevNormalized = existed ? `${JSON.stringify(existing, null, 2)}\n` : '';
  const changed = !existed || prevNormalized !== nextJson;

  if (changed && !dryRun) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, nextJson, 'utf8');
  }

  return {
    ok: true,
    step: 'ensure-vscode-settings',
    path: displayPath,
    existed,
    changed,
    dryRun,
  };
}

export function rotateMagpieUsageJsonl(
  homeDir = os.homedir(),
  { maxMb = 20, dryRun = false } = {}
) {
  const magpieDir = path.join(homeDir, '.config', 'magpie');
  const usagePath = path.join(magpieDir, 'usage.jsonl');
  const displayUsage = sanitizePath(usagePath, homeDir);
  const thresholdBytes = Math.max(0.001, Number(maxMb) || 20) * MIB;

  let sizeBytes;
  try {
    sizeBytes = fs.statSync(usagePath).size;
  } catch {
    return { step: 'rotate-magpie-usage', path: displayUsage, sizeMb: 0, action: 'noop', dryRun };
  }
  const sizeMb = round1(sizeBytes / MIB);
  if (sizeBytes <= thresholdBytes) {
    return { step: 'rotate-magpie-usage', path: displayUsage, sizeMb, action: 'noop', dryRun };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(magpieDir, 'backups', `usage-${stamp}.jsonl.gz`);
  const displayBackup = sanitizePath(backupPath, homeDir);

  if (dryRun) {
    return {
      step: 'rotate-magpie-usage',
      path: displayUsage,
      backupPath: displayBackup,
      sizeMb,
      action: 'would-archive',
      dryRun: true,
    };
  }

  const raw = fs.readFileSync(usagePath);
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.writeFileSync(backupPath, zlib.gzipSync(raw));
  fs.truncateSync(usagePath, 0);

  return {
    step: 'rotate-magpie-usage',
    path: displayUsage,
    backupPath: displayBackup,
    sizeMb,
    action: 'archived',
    dryRun: false,
  };
}

export function reapOrphanHeadlessBrowsers({
  dryRun = false,
  confirmKill = false,
  platform = process.platform,
  homeDir = os.homedir(),
  execFileSync = nodeExecFileSync,
} = {}) {
  if (platform !== 'win32') {
    return {
      step: 'reap-headless-chromium',
      status: 'unsupported-platform',
      found: [],
      terminated: [],
      dryRun,
    };
  }

  let found = [];
  try {
    const ps = [
      `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
      `$procs = @(Get-CimInstance Win32_Process -Filter 'Name=''chrome-headless-shell.exe''' -Property ProcessId,WorkingSetSize,CommandLine -ErrorAction SilentlyContinue | ForEach-Object {`,
      `  [PSCustomObject]@{ pid = [int]$_.ProcessId; ramMb = [math]::Round(([double]$_.WorkingSetSize) / 1MB, 1); cmd = if ($_.CommandLine) { $_.CommandLine.Substring(0, [Math]::Min(180, $_.CommandLine.Length)) } else { '' } }`,
      `})`,
      `$procs | ConvertTo-Json -Depth 3 -Compress`,
    ].join('\n');

    const raw = String(
      execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    )
      .replace(/^\uFEFF/, '')
      .trim();

    if (raw) {
      found = toArray(JSON.parse(raw)).map((item) => ({
        pid: Number(item?.pid) || 0,
        ramMb: round1(Number(item?.ramMb) || 0),
        cmd: sanitizeCommandLine(String(item?.cmd || ''), homeDir, 180),
      }));
    }
  } catch {
    found = [];
  }

  if (found.length === 0) {
    return {
      step: 'reap-headless-chromium',
      status: 'none-found',
      found: [],
      terminated: [],
      dryRun,
    };
  }

  if (dryRun) {
    return {
      step: 'reap-headless-chromium',
      status: 'dry-run',
      found,
      terminated: [],
      dryRun: true,
    };
  }

  if (!confirmKill) {
    return {
      step: 'reap-headless-chromium',
      status: 'confirmation-required',
      found,
      terminated: [],
      dryRun: false,
      hint: 'Pass --confirm-kill-browsers after inspecting discovered PIDs to terminate orphan chrome-headless-shell processes.',
    };
  }

  const terminated = [];
  const failed = [];
  for (const proc of found) {
    if (!proc.pid) continue;
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], {
        stdio: 'ignore',
        timeout: 8000,
        windowsHide: true,
      });
      terminated.push(proc.pid);
    } catch {
      failed.push(proc.pid);
    }
  }

  return {
    step: 'reap-headless-chromium',
    status: 'terminated',
    found,
    terminated,
    failed,
    dryRun: false,
  };
}

export function cleanStaleTaskLogs({
  homeDir = os.homedir(),
  minMb = 2,
  minAgeHours = 24,
  dryRun = false,
  confirmClean = false,
  excludeConversationIds = null,
  nowMs = Date.now(),
} = {}) {
  const effectiveMinMb = Math.max(0.5, Number.isFinite(Number(minMb)) ? Number(minMb) : 2);
  const effectiveMinAgeHours = Math.max(
    1,
    Number.isFinite(Number(minAgeHours)) ? Number(minAgeHours) : 24
  );
  const minBytes = effectiveMinMb * MIB;
  const staleCutoffMs = nowMs - effectiveMinAgeHours * 60 * 60 * 1000;
  const excluded = new Set();
  if (excludeConversationIds) {
    for (const id of excludeConversationIds) {
      const clean = String(id || '').trim().toLowerCase();
      if (clean) excluded.add(clean);
    }
  }

  const eligible = [];
  const skippedActiveSamples = [];
  let skippedActiveCount = 0;

  for (let p = 0; p < ANTIGRAVITY_PRODUCT_DIRS.length; p += 1) {
    const product = ANTIGRAVITY_PRODUCT_DIRS[p];
    const brainRoot = path.join(homeDir, '.gemini', product, 'brain');
    if (!lstatNonSymlinkDir(brainRoot)) continue;

    let convEntries;
    try {
      convEntries = fs.readdirSync(brainRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (let i = 0; i < convEntries.length; i += 1) {
      const conv = convEntries[i];
      if (!conv || !SAFE_TASK_CONV_ID_RE.test(conv.name)) continue;
      const convDir = path.join(brainRoot, conv.name);
      if (!isStrictlyInsidePath(convDir, brainRoot) || !lstatNonSymlinkDir(convDir)) continue;

      const sysGenDir = path.join(convDir, '.system_generated');
      if (!isStrictlyInsidePath(sysGenDir, convDir) || !lstatNonSymlinkDir(sysGenDir)) continue;

      const tasksDir = path.join(sysGenDir, 'tasks');
      if (!isStrictlyInsidePath(tasksDir, sysGenDir) || !lstatNonSymlinkDir(tasksDir)) continue;

      let taskEntries;
      try {
        taskEntries = fs.readdirSync(tasksDir, { withFileTypes: true });
      } catch {
        continue;
      }

      const convExcluded = excluded.has(conv.name.toLowerCase());
      for (let j = 0; j < taskEntries.length; j += 1) {
        const entry = taskEntries[j];
        if (!entry || !STRICT_TASK_LOG_RE.test(entry.name)) continue;
        const fullPath = path.join(tasksDir, entry.name);
        if (!isStrictlyInsidePath(fullPath, tasksDir)) continue;

        let st;
        try {
          st = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.size < minBytes) continue;

        const sizeMb = round1(st.size / MIB);
        const ageHours = round1(Math.max(0, (nowMs - st.mtimeMs) / (60 * 60 * 1000)));
        const item = {
          product,
          conversationId: conv.name,
          file: entry.name,
          fullPath,
          path: sanitizePath(fullPath, homeDir),
          bytes: st.size,
          sizeMb,
          ageHours,
          mtimeIso: new Date(st.mtimeMs).toISOString(),
        };

        if (convExcluded || st.mtimeMs > staleCutoffMs) {
          skippedActiveCount += 1;
          if (skippedActiveSamples.length < 10) {
            skippedActiveSamples.push({
              product: item.product,
              conversationId: item.conversationId,
              file: item.file,
              path: item.path,
              sizeMb: item.sizeMb,
              ageHours: item.ageHours,
              reason: convExcluded ? 'active-conversation' : 'recent-mtime',
            });
          }
          continue;
        }

        eligible.push(item);
      }
    }
  }

  eligible.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  const reclaimableBytes = eligible.reduce((sum, item) => sum + item.bytes, 0);
  const reclaimableMb = round1(reclaimableBytes / MIB);
  const publicFound = eligible.map(({ fullPath: _raw, ...rest }) => rest);

  if (eligible.length === 0) {
    return {
      step: 'clean-stale-task-logs',
      status: 'none-found',
      dryRun,
      minMb: effectiveMinMb,
      minAgeHours: effectiveMinAgeHours,
      found: [],
      eligibleCount: 0,
      reclaimableMb: 0,
      skippedActiveCount,
      skippedActiveSamples,
      removed: [],
      freedMb: 0,
      failed: [],
    };
  }

  if (dryRun) {
    return {
      step: 'clean-stale-task-logs',
      status: 'dry-run',
      dryRun: true,
      minMb: effectiveMinMb,
      minAgeHours: effectiveMinAgeHours,
      found: publicFound,
      eligibleCount: eligible.length,
      reclaimableMb,
      skippedActiveCount,
      skippedActiveSamples,
      removed: [],
      freedMb: 0,
      failed: [],
    };
  }

  if (!confirmClean) {
    return {
      step: 'clean-stale-task-logs',
      status: 'confirmation-required',
      dryRun: false,
      minMb: effectiveMinMb,
      minAgeHours: effectiveMinAgeHours,
      found: publicFound,
      eligibleCount: eligible.length,
      reclaimableMb,
      skippedActiveCount,
      skippedActiveSamples,
      removed: [],
      freedMb: 0,
      failed: [],
      hint: 'Pass --confirm-clean-task-logs after inspecting discovered files to remove stale oversized task-*.log files.',
    };
  }

  const removed = [];
  const failed = [];
  let freedBytes = 0;
  for (let i = 0; i < eligible.length; i += 1) {
    const item = eligible[i];
    try {
      fs.unlinkSync(item.fullPath);
      removed.push(item.path);
      freedBytes += item.bytes;
    } catch (err) {
      failed.push({
        path: item.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    step: 'clean-stale-task-logs',
    status: failed.length > 0 ? 'partial-error' : 'cleaned',
    dryRun: false,
    minMb: effectiveMinMb,
    minAgeHours: effectiveMinAgeHours,
    found: publicFound,
    eligibleCount: eligible.length,
    reclaimableMb,
    skippedActiveCount,
    skippedActiveSamples,
    removed,
    freedMb: round1(freedBytes / MIB),
    failed,
  };
}

export function collectHostManualDiagnostics({
  platform = process.platform,
  execFileSync = nodeExecFileSync,
} = {}) {
  const reversibleCommands = [
    'Pause GlassWire (reversible): Stop-Service -Name GlassWire -Force; Set-Service -Name GlassWire -StartupType Manual',
    'Restore GlassWire: Set-Service -Name GlassWire -StartupType Automatic; Start-Service -Name GlassWire',
    'Switch Magpie preset: & "$env:LOCALAPPDATA\\Programs\\magpie\\magpie.com" plugin preset essentials',
  ];

  if (platform !== 'win32') {
    return {
      glasswire: { installed: false, status: 'n/a', startType: 'n/a' },
      virtualDisplays: [],
      reversibleCommands,
    };
  }

  try {
    const ps = [
      `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
      `$svc = Get-Service -Name GlassWire -ErrorAction SilentlyContinue`,
      `$cimSvc = Get-CimInstance Win32_Service -Filter 'Name=''GlassWire''' -Property Name,StartMode -ErrorAction SilentlyContinue | Select-Object -First 1`,
      `$dispSeen = @{}`,
      `$displays = @(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | Where-Object { $_.DriverDesc } | ForEach-Object { $dn = [string]$_.DriverDesc; if (-not $dispSeen.ContainsKey($dn)) { $dispSeen[$dn] = $true; [PSCustomObject]@{ Name = $dn; CurrentRefreshRate = $null } } })`,
      `if ($displays.Count -eq 0) { $displays = @(Get-CimInstance Win32_VideoController -Property Name,CurrentRefreshRate -ErrorAction SilentlyContinue | Select-Object Name,CurrentRefreshRate) }`,
      `[PSCustomObject]@{`,
      `  glasswireStatus = if ($svc) { [string]$svc.Status } else { 'NotInstalled' }`,
      `  glasswireStartType = if ($cimSvc) { [string]$cimSvc.StartMode } else { 'n/a' }`,
      `  displays = $displays`,
      `} | ConvertTo-Json -Depth 3 -Compress`,
    ].join('\n');

    const raw = String(
      execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    )
      .replace(/^\uFEFF/, '')
      .trim();

    const parsed = raw ? JSON.parse(raw) : {};
    const displays = toArray(parsed.displays);
    const virtualDisplays = displays
      .filter((d) => /virtual|gameviewer|parsec|oray/i.test(String(d?.Name || '')))
      .map((d) => ({
        name: String(d.Name || ''),
        refreshRateHz: Number(d.CurrentRefreshRate) || null,
      }));

    return {
      glasswire: {
        installed: Boolean(parsed.glasswireStatus && parsed.glasswireStatus !== 'NotInstalled'),
        status: String(parsed.glasswireStatus || 'NotInstalled'),
        startType: String(parsed.glasswireStartType || 'n/a'),
      },
      virtualDisplays,
      reversibleCommands,
    };
  } catch {
    return {
      glasswire: { installed: false, status: 'unknown', startType: 'unknown' },
      virtualDisplays: [],
      reversibleCommands,
    };
  }
}

export function applyControlledRemediation({
  repoRoot = process.cwd(),
  homeDir = os.homedir(),
  lockDir = resolveLockDir(),
  magpieMaxMb = 20,
  dryRun = false,
  confirmKillBrowsers = false,
  confirmCleanTaskLogs = false,
  taskLogMinMb = 2,
  taskLogMinAgeHours = 24,
  excludeConversationIds = null,
  platform = process.platform,
  execFileSync = nodeExecFileSync,
} = {}) {
  const vscodeStep = ensureWorkspaceVscodeSettings(repoRoot, { dryRun, homeDir });
  const magpieStep = rotateMagpieUsageJsonl(homeDir, { maxMb: magpieMaxMb, dryRun });
  const lockRes = purgeStaleLocks(lockDir, { dryRun });
  const lockStep = {
    step: 'purge-stale-locks',
    lockDir: sanitizePath(lockRes.lockDir, homeDir),
    removed: lockRes.removed,
    activeCount: lockRes.active.length,
    dryRun,
  };
  const browserStep = reapOrphanHeadlessBrowsers({
    dryRun,
    confirmKill: confirmKillBrowsers,
    platform,
    homeDir,
    execFileSync,
  });
  const taskLogsStep = cleanStaleTaskLogs({
    homeDir,
    minMb: taskLogMinMb,
    minAgeHours: taskLogMinAgeHours,
    dryRun,
    confirmClean: confirmCleanTaskLogs,
    excludeConversationIds,
  });
  const diagnostics = collectHostManualDiagnostics({ platform, execFileSync });

  return {
    ok: true,
    dryRun,
    confirmKillBrowsers,
    confirmCleanTaskLogs,
    actions: [vscodeStep, magpieStep, lockStep, browserStep, taskLogsStep],
    diagnostics,
  };
}

export function formatRemediationReport(result) {
  const lines = [
    `=== Antigravity 受控自愈报告 (${result.dryRun ? 'DRY-RUN' : 'APPLIED'}) ===`,
  ];

  for (const action of result.actions || []) {
    if (action.step === 'ensure-vscode-settings') {
      lines.push(
        `  - [vscode-settings] ${action.path}: ${action.changed ? (action.dryRun ? '将补齐 Watcher 排除与降动效配置' : '已补齐配置') : '已是最新（幂等跳过）'}`
      );
    } else if (action.step === 'rotate-magpie-usage') {
      lines.push(
        `  - [magpie-usage] ${action.path} (${action.sizeMb} MB): ${action.action}` +
          (action.backupPath ? ` -> ${action.backupPath}` : '')
      );
    } else if (action.step === 'purge-stale-locks') {
      lines.push(
        `  - [resource-locks] ${action.lockDir}: 清理过期锁 ${action.removed.length} 项，保留活跃锁 ${action.activeCount} 项`
      );
    } else if (action.step === 'reap-headless-chromium') {
      lines.push(
        `  - [headless-chromium] 状态=${action.status} | 发现=${action.found.length} | 已终止=${action.terminated.length}`
      );
      if (action.hint) {
        lines.push(`    提示: ${action.hint}`);
      }
    } else if (action.step === 'clean-stale-task-logs') {
      lines.push(
        `  - [stale-task-logs] 状态=${action.status} | 可清理=${action.eligibleCount} (${action.reclaimableMb} MB) | 已删除=${action.removed.length} (释放 ${action.freedMb} MB) | 跳过活跃=${action.skippedActiveCount}`
      );
      if (action.hint) {
        lines.push(`    提示: ${action.hint}`);
      }
    }
  }

  const diag = result.diagnostics;
  if (diag) {
    lines.push(
      `宿主机只读诊断: GlassWire=${diag.glasswire.status} (${diag.glasswire.startType}) | 虚拟显示器=${diag.virtualDisplays.length} 个`
    );
    if (diag.virtualDisplays.length > 0) {
      lines.push(
        `  虚拟显示器列表: ${diag.virtualDisplays.map((d) => `${d.name}${d.refreshRateHz ? ` @${d.refreshRateHz}Hz` : ''}`).join(' | ')}`
      );
    }
    lines.push('可逆人工确认命令:');
    for (const cmd of diag.reversibleCommands || []) {
      lines.push(`  * ${cmd}`);
    }
  }

  return lines.join('\n');
}
