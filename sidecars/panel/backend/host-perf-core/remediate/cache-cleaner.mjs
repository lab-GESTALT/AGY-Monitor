import { execFileSync as nodeExecFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANTIGRAVITY_CACHE_SUBDIRS,
  resolveAntigravityUserDataDir,
} from '../monitor/fs-collector.mjs';
import { EXIT_CODES, round1, toArray, sanitizePath } from '../monitor/schema.mjs';

const MIB = 1024 * 1024;

export const PRESERVED_DATA_NOTE =
  '仅清理允许列表内的可重建磁盘缓存（Cache / Code Cache / GPUCache / GrShaderCache / ShaderCache / Dawn*Cache 及 Partitions 分区缓存），完整保留登录态、Cookies、Local Storage、Preferences 与 ~/.gemini/antigravity 会话数据。';

export const LIVE_RENDER_MITIGATION_STEPS = Object.freeze([
  '用 Ctrl+W 关闭不再使用的侧栏标签（内置浏览器、大 diff、artifact 预览），不用时用 Ctrl+Shift+B 收起侧栏、Ctrl+Alt+O 收起 Overview。',
  '对超长会话直接交接开新会话 (Ctrl+N) 并关闭/归档旧会话 (Ctrl+Alt+A)，促使前端卸载大 DOM 树与合成层（/compact 仅减云端上下文，不减本地 DOM）。',
  '在内置浏览器地址栏安全图标内执行 Delete cookies and site data，并在 Settings > Browser > Browsing History 点击 Clear。',
  '非远程桌面期间停用闲置虚拟显示器，减少多刷新率混合合成对 GPU 与 DWM 的放大开销。',
  '请勿在运行中强删被锁缓存或外部强杀 gpu-process（连续触发将迫使 Chromium 降级到 SwiftShader 软渲染）；如需彻底清盘缓存，请先完全退出 Antigravity 再执行 agy-perf clean-cache。',
]);

function isStrictlyInside(candidate, baseDir) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function measureDirFull(rootDir) {
  let files = 0;
  let bytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // transient file
        }
      }
    }
  }
  return { files, bytes, sizeMb: round1(bytes / MIB) };
}

export function detectRunningAntigravityProcesses({
  platform = process.platform,
  execFileSync = nodeExecFileSync,
} = {}) {
  try {
    if (platform === 'win32') {
      const ps = [
        `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
        `$p = @(Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Select-Object Id)`,
        `$p | ConvertTo-Json -Compress`,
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

      if (!raw || raw === 'null') {
        return { ok: true, pids: [] };
      }
      const parsed = toArray(JSON.parse(raw));
      const pids = parsed
        .map((item) => Number(item?.Id ?? item?.id ?? item))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      return { ok: true, pids: [...new Set(pids)] };
    }

    const raw = String(
      execFileSync('ps', ['-eo', 'pid=,comm='], {
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    );
    const pids = [];
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const base = path.basename(match[2].trim()).toLowerCase();
      if (pid > 0 && pid !== process.pid && base === 'antigravity') {
        pids.push(pid);
      }
    }
    return { ok: true, pids: [...new Set(pids)] };
  } catch (err) {
    return {
      ok: false,
      pids: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function probeLockedCacheFiles(
  targetDirs = [],
  { platform = process.platform, execFileSync = nodeExecFileSync } = {}
) {
  const dirs = Array.isArray(targetDirs) ? targetDirs.filter(Boolean) : [];
  if (dirs.length === 0) {
    return { ok: true, lockedCount: 0, lockedMb: 0, samples: [] };
  }

  if (platform !== 'win32') {
    return { ok: true, lockedCount: 0, lockedMb: 0, samples: [] };
  }

  try {
    const encodedDirs = Buffer.from(JSON.stringify(dirs), 'utf8').toString('base64');
    const ps = [
      `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
      `$raw = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedDirs}'))`,
      `$dirs = @($raw | ConvertFrom-Json)`,
      `$lockedCount = 0`,
      `$lockedBytes = [int64]0`,
      `$samples = @()`,
      `foreach ($d in $dirs) {`,
      `  if (-not (Test-Path -LiteralPath $d)) { continue }`,
      `  $files = @(Get-ChildItem -LiteralPath $d -Recurse -File -Force -ErrorAction SilentlyContinue)`,
      `  foreach ($f in $files) {`,
      `    try {`,
      `      $fs = [System.IO.File]::Open($f.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)`,
      `      $fs.Close()`,
      `    } catch {`,
      `      $lockedCount++`,
      `      $lockedBytes += [int64]$f.Length`,
      `      if ($samples.Count -lt 5) { $samples += $f.Name }`,
      `    }`,
      `  }`,
      `}`,
      `[PSCustomObject]@{ lockedCount = $lockedCount; lockedBytes = $lockedBytes; samples = $samples } | ConvertTo-Json -Depth 3 -Compress`,
    ].join('\n');

    const out = String(
      execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    )
      .replace(/^\uFEFF/, '')
      .trim();

    const parsed = out ? JSON.parse(out) : {};
    return {
      ok: true,
      lockedCount: Number(parsed?.lockedCount) || 0,
      lockedMb: round1((Number(parsed?.lockedBytes) || 0) / MIB),
      samples: toArray(parsed?.samples).map((s) => String(s)).slice(0, 5),
    };
  } catch (err) {
    return {
      ok: false,
      lockedCount: -1,
      lockedMb: 0,
      samples: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function discoverAntigravityCacheTargets(userDataDir, homeDir = os.homedir()) {
  const resolvedBase = path.resolve(userDataDir);
  if (!fs.existsSync(resolvedBase)) {
    return [];
  }

  const candidates = [];
  for (const name of ANTIGRAVITY_CACHE_SUBDIRS) {
    candidates.push({ label: name, fullPath: path.join(resolvedBase, name) });
  }

  const partitionsDir = path.join(resolvedBase, 'Partitions');
  if (fs.existsSync(partitionsDir)) {
    try {
      const partEntries = fs
        .readdirSync(partitionsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.isSymbolicLink());
      for (const part of partEntries) {
        for (const name of ANTIGRAVITY_CACHE_SUBDIRS) {
          candidates.push({
            label: `Partitions/${part.name}/${name}`,
            fullPath: path.join(partitionsDir, part.name, name),
          });
        }
      }
    } catch {
      // ignore unreadable Partitions dir
    }
  }

  const targets = [];
  for (const item of candidates) {
    if (!fs.existsSync(item.fullPath)) continue;
    let lstat;
    try {
      lstat = fs.lstatSync(item.fullPath);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) continue;
    if (!isStrictlyInside(item.fullPath, resolvedBase)) continue;
    const stats = measureDirFull(item.fullPath);
    targets.push({
      label: item.label,
      path: item.fullPath,
      displayPath: sanitizePath(item.fullPath, homeDir),
      files: stats.files,
      bytes: stats.bytes,
      sizeMb: stats.sizeMb,
    });
  }

  targets.sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label));
  return targets;
}

function stripRawTargetPaths(targets) {
  return targets.map(({ label, displayPath, files, sizeMb }) => ({
    label,
    displayPath,
    files,
    sizeMb,
  }));
}

export function cleanAntigravityCache({
  homeDir = os.homedir(),
  userDataDir = null,
  dryRun = false,
  platform = process.platform,
  execFileSync = nodeExecFileSync,
  detectRunning = detectRunningAntigravityProcesses,
  probeLocked = probeLockedCacheFiles,
} = {}) {
  const resolvedBase = path.resolve(userDataDir || resolveAntigravityUserDataDir(homeDir, platform));
  const displayBase = sanitizePath(resolvedBase, homeDir);
  const targets = discoverAntigravityCacheTargets(resolvedBase, homeDir);
  const totalBytes = targets.reduce((sum, t) => sum + t.bytes, 0);
  const totalMb = round1(totalBytes / MIB);
  const totalFiles = targets.reduce((sum, t) => sum + t.files, 0);
  const publicTargets = stripRawTargetPaths(targets);

  const running = detectRunning({ platform, execFileSync });
  if (!running || !running.ok) {
    return {
      ok: false,
      status: 'error-process-check',
      exitCode: EXIT_CODES.ERROR,
      dryRun,
      userDataDir: displayBase,
      runningPids: [],
      targets: publicTargets,
      totalMb,
      totalFiles,
      freedMb: 0,
      removedTargets: [],
      failedTargets: [],
      lockedFiles: null,
      preservedNote: PRESERVED_DATA_NOTE,
      liveMitigationSteps: [...LIVE_RENDER_MITIGATION_STEPS],
      error: running?.error || 'Failed to detect running Antigravity processes.',
    };
  }

  if (running.pids.length > 0) {
    return {
      ok: dryRun,
      status: 'blocked-running',
      exitCode: dryRun ? EXIT_CODES.HEALTHY : EXIT_CODES.RESOURCE_BLOCKED,
      dryRun,
      userDataDir: displayBase,
      runningPids: running.pids,
      targets: publicTargets,
      totalMb,
      totalFiles,
      freedMb: 0,
      removedTargets: [],
      failedTargets: [],
      lockedFiles: null,
      preservedNote: PRESERVED_DATA_NOTE,
      liveMitigationSteps: [...LIVE_RENDER_MITIGATION_STEPS],
    };
  }

  if (targets.length === 0) {
    return {
      ok: true,
      status: 'nothing-to-clean',
      exitCode: EXIT_CODES.HEALTHY,
      dryRun,
      userDataDir: displayBase,
      runningPids: [],
      targets: [],
      totalMb: 0,
      totalFiles: 0,
      freedMb: 0,
      removedTargets: [],
      failedTargets: [],
      lockedFiles: { lockedCount: 0, lockedMb: 0, samples: [] },
      preservedNote: PRESERVED_DATA_NOTE,
      liveMitigationSteps: [],
    };
  }

  if (platform !== 'win32' && fs.existsSync(path.join(resolvedBase, 'SingletonLock'))) {
    return {
      ok: dryRun,
      status: 'blocked-locked',
      exitCode: dryRun ? EXIT_CODES.HEALTHY : EXIT_CODES.RESOURCE_BLOCKED,
      dryRun,
      userDataDir: displayBase,
      runningPids: [],
      targets: publicTargets,
      totalMb,
      totalFiles,
      freedMb: 0,
      removedTargets: [],
      failedTargets: [],
      lockedFiles: { lockedCount: 1, lockedMb: 0, samples: ['SingletonLock'] },
      preservedNote: PRESERVED_DATA_NOTE,
      liveMitigationSteps: [...LIVE_RENDER_MITIGATION_STEPS],
    };
  }

  const lockCheck = probeLocked(
    targets.map((t) => t.path),
    { platform, execFileSync }
  );
  if (!lockCheck || !lockCheck.ok) {
    return {
      ok: false,
      status: 'error-lock-check',
      exitCode: EXIT_CODES.ERROR,
      dryRun,
      userDataDir: displayBase,
      runningPids: [],
      targets: publicTargets,
      totalMb,
      totalFiles,
      freedMb: 0,
      removedTargets: [],
      failedTargets: [],
      lockedFiles: null,
      preservedNote: PRESERVED_DATA_NOTE,
      liveMitigationSteps: [...LIVE_RENDER_MITIGATION_STEPS],
      error: lockCheck?.error || 'Failed to verify cache file lock state.',
    };
  }

  if (lockCheck.lockedCount > 0) {
    return {
      ok: dryRun,
      status: 'blocked-locked',
      exitCode: dryRun ? EXIT_CODES.HEALTHY : EXIT_CODES.RESOURCE_BLOCKED,
      dryRun,
      userDataDir: displayBase,
      runningPids: [],
      targets: publicTargets,
      totalMb,
      totalFiles,
      freedMb: 0,
      removedTargets: [],
      failedTargets: [],
      lockedFiles: {
        lockedCount: lockCheck.lockedCount,
        lockedMb: lockCheck.lockedMb,
        samples: lockCheck.samples,
      },
      preservedNote: PRESERVED_DATA_NOTE,
      liveMitigationSteps: [...LIVE_RENDER_MITIGATION_STEPS],
    };
  }

  if (dryRun) {
    return {
      ok: true,
      status: 'dry-run-ready',
      exitCode: EXIT_CODES.HEALTHY,
      dryRun: true,
      userDataDir: displayBase,
      runningPids: [],
      targets: publicTargets,
      totalMb,
      totalFiles,
      freedMb: 0,
      removedTargets: [],
      failedTargets: [],
      lockedFiles: { lockedCount: 0, lockedMb: 0, samples: [] },
      preservedNote: PRESERVED_DATA_NOTE,
      liveMitigationSteps: [],
    };
  }

  const removedTargets = [];
  const failedTargets = [];
  let freedBytes = 0;

  for (const target of targets) {
    if (!isStrictlyInside(target.path, resolvedBase)) {
      failedTargets.push({ label: target.label, error: 'Refused path outside userDataDir.' });
      continue;
    }
    try {
      fs.rmSync(target.path, { recursive: true, force: false });
      removedTargets.push({
        label: target.label,
        displayPath: target.displayPath,
        files: target.files,
        sizeMb: target.sizeMb,
      });
      freedBytes += target.bytes;
    } catch (err) {
      failedTargets.push({
        label: target.label,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const allClean = failedTargets.length === 0;
  return {
    ok: allClean,
    status: allClean ? 'cleaned' : 'partial-error',
    exitCode: allClean ? EXIT_CODES.HEALTHY : EXIT_CODES.ERROR,
    dryRun: false,
    userDataDir: displayBase,
    runningPids: [],
    targets: publicTargets,
    totalMb,
    totalFiles,
    freedMb: round1(freedBytes / MIB),
    removedTargets,
    failedTargets,
    lockedFiles: { lockedCount: 0, lockedMb: 0, samples: [] },
    preservedNote: PRESERVED_DATA_NOTE,
    liveMitigationSteps: [],
  };
}

export function formatCacheCleanReport(result) {
  const lines = [
    `=== Antigravity 磁盘缓存安全冷清理 (${result.dryRun ? 'DRY-RUN' : result.status.toUpperCase()}) ===`,
    `目标目录: ${result.userDataDir} | 状态: ${result.status} | 可清理缓存: ${result.totalMb} MB (${result.totalFiles} 文件)`,
  ];

  if (result.status === 'blocked-running') {
    lines.push(
      `已阻止清理: 检测到 ${result.runningPids.length} 个运行中的 Antigravity 进程 (PID: ${result.runningPids.join(', ')})。`
    );
  } else if (result.status === 'blocked-locked') {
    const lf = result.lockedFiles || {};
    lines.push(
      `已阻止清理: 检测到 ${lf.lockedCount ?? 0} 个被占用文件 (${lf.lockedMb ?? 0} MB${lf.samples?.length ? `，示例: ${lf.samples.join(', ')}` : ''})。`
    );
  } else if (result.status === 'cleaned') {
    lines.push(`清理完成: 已安全删除 ${result.removedTargets.length} 个缓存目录，释放约 ${result.freedMb} MB。`);
  } else if (result.status === 'dry-run-ready') {
    lines.push('预检通过: Antigravity 未运行且零文件锁，去掉 --dry-run 即可执行安全清理。');
  } else if (result.status === 'nothing-to-clean') {
    lines.push('当前没有发现可清理的 Antigravity 磁盘缓存目录。');
  } else if (result.error) {
    lines.push(`错误: ${result.error}`);
  }

  if (Array.isArray(result.targets) && result.targets.length > 0) {
    lines.push('缓存明细:');
    for (const t of result.targets) {
      lines.push(`  - ${t.label}: ${t.sizeMb} MB (${t.files} 文件)`);
    }
  }

  if (Array.isArray(result.failedTargets) && result.failedTargets.length > 0) {
    lines.push('清理失败项:');
    for (const f of result.failedTargets) {
      lines.push(`  - ${f.label}: ${f.error}`);
    }
  }

  lines.push(`数据保护范围: ${result.preservedNote}`);

  if (Array.isArray(result.liveMitigationSteps) && result.liveMitigationSteps.length > 0) {
    lines.push('运行时免重启减压建议:');
    for (let i = 0; i < result.liveMitigationSteps.length; i += 1) {
      lines.push(`  ${i + 1}. ${result.liveMitigationSteps[i]}`);
    }
  }

  return lines.join('\n');
}
