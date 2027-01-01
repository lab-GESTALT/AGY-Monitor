import { execFileSync as nodeExecFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { round1, toArray, sanitizePath, sanitizeCommandLine } from '../monitor/schema.mjs';
import { createRotatingLedger } from '../ledger/rotating-ledger.mjs';
import { resolveLockDir, purgeStaleLocks } from '../lock/resource-lock.mjs';
import { rotateMagpieUsageJsonl, cleanStaleTaskLogs } from './fixer.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIB = 1024 * 1024;
const MAX_DIR_WALK_ENTRIES = 5000;
const MAX_DIR_WALK_DEPTH = 12;
const MAX_SCRATCH_SAMPLES = 50;

export const LIFECYCLE_STATES = Object.freeze({
  ACTIVE_OWNED: 'active-owned',
  ORPHAN_GRACE: 'orphan-grace',
  RECLAIMABLE: 'reclaimable',
  RECLAIMED: 'reclaimed',
  PROTECTED: 'protected',
  FAILED: 'failed',
});

export const HEADLESS_BROWSER_NAMES = Object.freeze([
  'chrome.exe',
  'msedge.exe',
  'chromium.exe',
  'chrome-headless-shell.exe',
]);

export const SCRATCH_EPHEMERAL_PREFIXES = Object.freeze([
  'ojsmoke-',
  'ojverify-',
  'ojv2-',
  'ojreal-',
  'cdp-prof-',
  'HeadlessChrome',
  'HeadlessEdge',
  'playwright_chromiumdev_profile',
  'puppeteer_dev_chrome_profile-',
  '.test-data-',
]);

export const LIFECYCLE_LEDGER_FILE = 'lifecycle-ledger.jsonl';
export const DEFAULT_SCHEDULE_TASK_NAME = 'AGY-HostPerfGuard-Lifecycle';

const HEADLESS_SHELL_NAME_SET = new Set(['chrome-headless-shell.exe', 'chrome-headless-shell']);
const STANDARD_BROWSER_NAME_SET = new Set([
  'chrome.exe',
  'chrome',
  'msedge.exe',
  'msedge',
  'chromium.exe',
  'chromium',
]);
const HEADLESS_FLAG_RE = /(?:^|\s)--headless(?:=(?:new|old|\S+))?(?=\s|$)/i;
const SUBPROCESS_TYPE_FLAG_RE = /(?:^|\s)--type=/i;
const SAFE_TASK_NAME_RE = /^[A-Za-z0-9._\\-]{1,120}$/;

const USER_DATA_DIR_PATTERNS = [
  /"--user-data-dir=([^"]+)"/i,
  /'--user-data-dir=([^']+)'/i,
  /(?:^|\s)--user-data-dir="([^"]+)"/i,
  /(?:^|\s)--user-data-dir='([^']+)'/i,
  /(?:^|\s)--user-data-dir=([^\s"']+)/i,
  /(?:^|\s)--user-data-dir\s+"([^"]+)"/i,
  /(?:^|\s)--user-data-dir\s+'([^']+)'/i,
  /(?:^|\s)--user-data-dir\s+([^\s"']+)/i,
];

function parseCreationDateMs(raw) {
  if (raw === null || raw === undefined || raw === '') return NaN;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const asNum = Number(raw);
  if (Number.isFinite(asNum)) return asNum;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function isParentNotNewer(parent, child) {
  if (!parent) return false;
  if (!Number.isFinite(parent.creationDateMs) || !Number.isFinite(child.creationDateMs)) {
    return true;
  }
  return parent.creationDateMs <= child.creationDateMs;
}

function isAnyHeadlessBrowserProc(proc) {
  if (!proc) return false;
  if (HEADLESS_SHELL_NAME_SET.has(proc.nameLower)) return true;
  return STANDARD_BROWSER_NAME_SET.has(proc.nameLower) && HEADLESS_FLAG_RE.test(proc.cmd);
}

function isBrowserExecutable(nameLower) {
  return HEADLESS_SHELL_NAME_SET.has(nameLower) || STANDARD_BROWSER_NAME_SET.has(nameLower);
}

export function extractUserDataDir(cmd) {
  if (!cmd || typeof cmd !== 'string') return '';
  for (let i = 0; i < USER_DATA_DIR_PATTERNS.length; i += 1) {
    const match = USER_DATA_DIR_PATTERNS[i].exec(cmd);
    if (match && match[1]) {
      return match[1].trim().replace(/^["']+|["']+$/g, '');
    }
  }
  return '';
}

function normalizePathForCompare(rawPath, caseInsensitive) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  let resolved = path.resolve(trimmed).replace(/[\\/]+$/, '');
  if (!resolved) resolved = path.sep;
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

function isSameOrAncestorPath(ancestorNorm, candidateNorm) {
  if (!ancestorNorm || !candidateNorm) return false;
  if (ancestorNorm === candidateNorm) return true;
  const prefix = ancestorNorm.endsWith(path.sep) ? ancestorNorm : `${ancestorNorm}${path.sep}`;
  return candidateNorm.startsWith(prefix);
}

function pathsOverlap(normA, normB) {
  return isSameOrAncestorPath(normA, normB) || isSameOrAncestorPath(normB, normA);
}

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

function matchesEphemeralScratchPrefix(dirName) {
  if (!dirName || typeof dirName !== 'string') return false;
  const lower = dirName.toLowerCase();
  for (let i = 0; i < SCRATCH_EPHEMERAL_PREFIXES.length; i += 1) {
    const prefix = SCRATCH_EPHEMERAL_PREFIXES[i];
    if (prefix === 'HeadlessChrome' || prefix === 'HeadlessEdge') {
      if (lower.startsWith(prefix.toLowerCase())) return true;
    } else if (dirName.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function measureDirBytesBounded(rootDir) {
  let bytes = 0;
  let files = 0;
  let visited = 0;
  const stack = [{ dir: rootDir, depth: 0 }];

  while (stack.length > 0 && visited < MAX_DIR_WALK_ENTRIES) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (let i = 0; i < entries.length && visited < MAX_DIR_WALK_ENTRIES; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      visited += 1;
      const full = path.join(current.dir, entry.name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isFile()) {
        bytes += st.size;
        files += 1;
      } else if (st.isDirectory() && current.depth < MAX_DIR_WALK_DEPTH) {
        stack.push({ dir: full, depth: current.depth + 1 });
      }
    }
  }

  return { bytes, files, truncated: visited >= MAX_DIR_WALK_ENTRIES };
}

function attachInternalMeta(target, meta) {
  Object.defineProperty(target, '_internal', {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return target;
}

export function classifyHeadlessBrowserTrees(
  processes,
  { nowMs = Date.now(), minAgeMinutes = 15, homeDir = os.homedir() } = {}
) {
  const rows = Array.isArray(processes) ? processes : [];
  const effectiveMinAgeMinutes = Math.max(
    0,
    Number.isFinite(Number(minAgeMinutes)) ? Number(minAgeMinutes) : 15
  );

  const byPid = new Map();
  const normalized = [];
  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i];
    if (!raw) continue;
    const pid = Number(raw.pid) || 0;
    if (pid <= 0) continue;
    const parentPidNum =
      raw.parentPid !== null && raw.parentPid !== undefined && Number.isFinite(Number(raw.parentPid))
        ? Number(raw.parentPid)
        : null;
    const name = String(raw.name || '');
    const proc = {
      pid,
      parentPid: parentPidNum,
      name,
      nameLower: name.toLowerCase(),
      creationDateMs: parseCreationDateMs(raw.creationDateMs),
      ramMb: round1(Number(raw.ramMb) || 0),
      cmd: String(raw.cmd || ''),
    };
    byPid.set(pid, proc);
    normalized.push(proc);
  }

  // Only link parent -> child when parent was not created after child to block Windows PID-reuse contamination.
  const childrenByParent = new Map();
  for (let i = 0; i < normalized.length; i += 1) {
    const proc = normalized[i];
    if (proc.parentPid === null || proc.parentPid <= 0 || proc.parentPid === proc.pid) continue;
    const parent = byPid.get(proc.parentPid);
    if (!parent || !isParentNotNewer(parent, proc)) continue;
    let kids = childrenByParent.get(parent.pid);
    if (!kids) {
      kids = [];
      childrenByParent.set(parent.pid, kids);
    }
    kids.push(proc);
  }

  const rootProcs = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const proc = normalized[i];
    if (HEADLESS_SHELL_NAME_SET.has(proc.nameLower)) {
      if (SUBPROCESS_TYPE_FLAG_RE.test(proc.cmd)) {
        const parent = proc.parentPid !== null ? byPid.get(proc.parentPid) : null;
        if (parent && isParentNotNewer(parent, proc) && isAnyHeadlessBrowserProc(parent)) {
          continue;
        }
      }
      rootProcs.push(proc);
    } else if (STANDARD_BROWSER_NAME_SET.has(proc.nameLower)) {
      if (HEADLESS_FLAG_RE.test(proc.cmd) && !SUBPROCESS_TYPE_FLAG_RE.test(proc.cmd)) {
        rootProcs.push(proc);
      }
    }
  }

  const roots = [];
  const reclaimable = [];
  const activeOwned = [];
  const orphanGrace = [];
  const reclaimableTreePids = new Set();
  const protectedTreePids = new Set();
  const liveUserDataDirs = new Set();
  const reclaimableUserDataDirsSet = new Set();

  for (let i = 0; i < rootProcs.length; i += 1) {
    const root = rootProcs[i];
    const visited = new Set([root.pid]);
    const queue = [root.pid];
    const childPids = [];
    let treeRamRaw = root.ramMb;

    while (queue.length > 0) {
      const currPid = queue.shift();
      const kids = childrenByParent.get(currPid);
      if (!kids) continue;
      for (let k = 0; k < kids.length; k += 1) {
        const kid = kids[k];
        if (visited.has(kid.pid)) continue;
        visited.add(kid.pid);
        childPids.push(kid.pid);
        treeRamRaw += kid.ramMb;
        queue.push(kid.pid);
      }
    }

    const parent = root.parentPid !== null && root.parentPid > 0 ? byPid.get(root.parentPid) : null;
    let parentAlive = false;
    let orphanReason = null;
    if (!parent) {
      parentAlive = false;
      orphanReason = 'parent-exited';
    } else if (
      Number.isFinite(parent.creationDateMs) &&
      Number.isFinite(root.creationDateMs) &&
      parent.creationDateMs > root.creationDateMs
    ) {
      parentAlive = false;
      orphanReason = 'parent-pid-reused';
    } else {
      parentAlive = true;
    }

    const rawAgeMinutes = Number.isFinite(root.creationDateMs)
      ? Math.max(0, (nowMs - root.creationDateMs) / 60_000)
      : Infinity;
    const ageMinutes = Number.isFinite(root.creationDateMs) ? round1(rawAgeMinutes) : null;

    let state;
    if (parentAlive) {
      state = LIFECYCLE_STATES.ACTIVE_OWNED;
    } else if (rawAgeMinutes < effectiveMinAgeMinutes) {
      state = LIFECYCLE_STATES.ORPHAN_GRACE;
    } else {
      state = LIFECYCLE_STATES.RECLAIMABLE;
    }

    const rawUserDataDir = extractUserDataDir(root.cmd);
    const treeItem = {
      pid: root.pid,
      parentPid: root.parentPid,
      name: root.name,
      state,
      orphanReason,
      ageMinutes,
      ramMb: root.ramMb,
      treeRamMb: round1(treeRamRaw),
      treeProcessCount: 1 + childPids.length,
      childPids,
      userDataDir: rawUserDataDir ? sanitizePath(rawUserDataDir, homeDir) : '',
      cmd: sanitizeCommandLine(root.cmd, homeDir, 180),
    };
    Object.defineProperty(treeItem, 'rawUserDataDir', {
      value: rawUserDataDir,
      enumerable: false,
      configurable: true,
    });

    roots.push(treeItem);
    if (state === LIFECYCLE_STATES.RECLAIMABLE) {
      reclaimable.push(treeItem);
      reclaimableTreePids.add(root.pid);
      for (let k = 0; k < childPids.length; k += 1) reclaimableTreePids.add(childPids[k]);
      if (rawUserDataDir) reclaimableUserDataDirsSet.add(rawUserDataDir);
    } else {
      if (state === LIFECYCLE_STATES.ACTIVE_OWNED) {
        activeOwned.push(treeItem);
      } else {
        orphanGrace.push(treeItem);
      }
      protectedTreePids.add(root.pid);
      for (let k = 0; k < childPids.length; k += 1) protectedTreePids.add(childPids[k]);
      if (rawUserDataDir) liveUserDataDirs.add(rawUserDataDir);
    }
  }

  let interactiveCount = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const proc = normalized[i];
    if (reclaimableTreePids.has(proc.pid)) continue;
    const isProtectedTreeMember = protectedTreePids.has(proc.pid);
    const isInteractiveBrowser =
      !isProtectedTreeMember &&
      STANDARD_BROWSER_NAME_SET.has(proc.nameLower) &&
      !HEADLESS_FLAG_RE.test(proc.cmd);
    if (isInteractiveBrowser) {
      interactiveCount += 1;
    }
    if (isProtectedTreeMember || isBrowserExecutable(proc.nameLower)) {
      const dir = extractUserDataDir(proc.cmd);
      if (dir) liveUserDataDirs.add(dir);
    }
  }

  reclaimable.sort((a, b) => b.treeRamMb - a.treeRamMb || a.pid - b.pid);
  activeOwned.sort((a, b) => b.treeRamMb - a.treeRamMb || a.pid - b.pid);
  orphanGrace.sort((a, b) => b.treeRamMb - a.treeRamMb || a.pid - b.pid);
  const protectedRoots = [...activeOwned, ...orphanGrace];
  const reclaimableTreeProcesses = reclaimable.reduce((sum, item) => sum + item.treeProcessCount, 0);
  const reclaimableRamMb = round1(reclaimable.reduce((sum, item) => sum + item.treeRamMb, 0));

  return {
    roots,
    reclaimable,
    activeOwned,
    orphanGrace,
    protectedRoots,
    interactiveCount,
    liveUserDataDirs,
    reclaimableUserDataDirs: [...reclaimableUserDataDirsSet],
    reclaimableTreeProcesses,
    reclaimableRamMb,
  };
}

function buildDiscoveryPsScript() {
  return [
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
    `$all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,WorkingSetSize,CommandLine -ErrorAction SilentlyContinue)`,
    `$byPid = @{}`,
    `foreach ($p in $all) { $byPid[[int]$p.ProcessId] = $p }`,
    `$keep = [System.Collections.Generic.HashSet[int]]::new()`,
    `$browserRe = '^(chrome|msedge|chromium|chrome-headless-shell)(\\.exe)?$'`,
    `foreach ($p in $all) {`,
    `  if ($p.Name -imatch $browserRe) {`,
    `    $null = $keep.Add([int]$p.ProcessId)`,
    `    $ppid = [int]$p.ParentProcessId`,
    `    if ($ppid -gt 0 -and $byPid.ContainsKey($ppid)) { $null = $keep.Add($ppid) }`,
    `  }`,
    `}`,
    `foreach ($p in $all) {`,
    `  $parentObj = $byPid[[int]$p.ParentProcessId]`,
    `  if ($null -ne $parentObj -and ($parentObj.Name -imatch $browserRe)) {`,
    `    $null = $keep.Add([int]$p.ProcessId)`,
    `  }`,
    `}`,
    `$out = @(foreach ($id in $keep) {`,
    `  $p = $byPid[$id]`,
    `  $tsMs = $null`,
    `  if ($null -ne $p.CreationDate) {`,
    `    try { $tsMs = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() } catch { $tsMs = $null }`,
    `  }`,
    `  $cmdText = if ($p.CommandLine -and ($p.Name -imatch $browserRe)) { $p.CommandLine.Substring(0, [Math]::Min(4096, $p.CommandLine.Length)) } else { '' }`,
    `  [PSCustomObject]@{`,
    `    pid = [int]$p.ProcessId`,
    `    parentPid = [int]$p.ParentProcessId`,
    `    name = [string]$p.Name`,
    `    creationDateMs = $tsMs`,
    `    ramMb = if ($null -ne $p.WorkingSetSize) { [math]::Round(([double]$p.WorkingSetSize) / 1MB, 1) } else { 0 }`,
    `    cmd = $cmdText`,
    `  }`,
    `})`,
    `$out | ConvertTo-Json -Depth 3 -Compress`,
  ].join('\n');
}

export function discoverHeadlessBrowserTrees({
  platform = process.platform,
  homeDir = os.homedir(),
  minAgeMinutes = 15,
  nowMs = Date.now(),
  execFileSync = nodeExecFileSync,
} = {}) {
  if (platform !== 'win32') {
    return {
      supported: false,
      platform,
      processes: [],
      roots: [],
      reclaimable: [],
      activeOwned: [],
      orphanGrace: [],
      protectedRoots: [],
      interactiveCount: 0,
      liveUserDataDirs: new Set(),
      reclaimableUserDataDirs: [],
      reclaimableTreeProcesses: 0,
      reclaimableRamMb: 0,
    };
  }

  let rawProcesses = [];
  try {
    const ps = buildDiscoveryPsScript();
    const raw = String(
      execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        encoding: 'utf8',
        timeout: 12_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    )
      .replace(/^\uFEFF/, '')
      .trim();

    if (raw) {
      rawProcesses = toArray(JSON.parse(raw)).map((item) => {
        const hasName = item?.name !== undefined && item?.name !== null && String(item.name).trim() !== '';
        // Preserve backward compatibility with legacy mocks returning { pid, ramMb, cmd } without name.
        const name = hasName ? String(item.name) : 'chrome-headless-shell.exe';
        return {
          pid: Number(item?.pid) || 0,
          parentPid:
            item?.parentPid !== undefined && item?.parentPid !== null ? Number(item.parentPid) : null,
          name,
          creationDateMs: item?.creationDateMs ?? null,
          ramMb: round1(Number(item?.ramMb) || 0),
          cmd: String(item?.cmd || ''),
        };
      });
    }
  } catch {
    rawProcesses = [];
  }

  const classified = classifyHeadlessBrowserTrees(rawProcesses, {
    nowMs,
    minAgeMinutes,
    homeDir,
  });

  return {
    supported: true,
    platform,
    ...classified,
  };
}

function isProcessAlreadyGoneError(err) {
  if (!err) return false;
  if (err.status === 128) return true;
  const text = `${String(err.stderr || '')} ${String(err.message || '')}`;
  return /not found|no running instance|找不到/i.test(text);
}

export function reapHeadlessBrowserTrees({
  dryRun = false,
  confirmKill = false,
  minAgeMinutes = 15,
  platform = process.platform,
  homeDir = os.homedir(),
  nowMs = Date.now(),
  execFileSync = nodeExecFileSync,
} = {}) {
  if (platform !== 'win32') {
    return attachInternalMeta(
      {
        step: 'reap-headless-chromium',
        status: 'unsupported-platform',
        dryRun,
        minAgeMinutes,
        found: [],
        protected: [],
        terminated: [],
        alreadyExited: [],
        failed: [],
        reapedUserDataDirs: [],
        reclaimableTreeProcesses: 0,
        reclaimableRamMb: 0,
        reclaimedProcesses: 0,
        reclaimedRamMb: 0,
      },
      { liveUserDataDirs: new Set(), reclaimableUserDataDirs: [] }
    );
  }

  const discovery = discoverHeadlessBrowserTrees({
    platform,
    homeDir,
    minAgeMinutes,
    nowMs,
    execFileSync,
  });

  const found = discovery.reclaimable;
  const protectedList = discovery.protectedRoots;
  const internalMeta = {
    liveUserDataDirs: discovery.liveUserDataDirs,
    reclaimableUserDataDirs: discovery.reclaimableUserDataDirs,
  };

  if (found.length === 0) {
    return attachInternalMeta(
      {
        step: 'reap-headless-chromium',
        status: 'none-found',
        dryRun,
        minAgeMinutes,
        found: [],
        protected: protectedList,
        terminated: [],
        alreadyExited: [],
        failed: [],
        reapedUserDataDirs: [],
        reclaimableTreeProcesses: 0,
        reclaimableRamMb: 0,
        reclaimedProcesses: 0,
        reclaimedRamMb: 0,
      },
      internalMeta
    );
  }

  if (dryRun) {
    return attachInternalMeta(
      {
        step: 'reap-headless-chromium',
        status: 'dry-run',
        dryRun: true,
        minAgeMinutes,
        found,
        protected: protectedList,
        terminated: [],
        alreadyExited: [],
        failed: [],
        reapedUserDataDirs: [],
        reclaimableTreeProcesses: discovery.reclaimableTreeProcesses,
        reclaimableRamMb: discovery.reclaimableRamMb,
        reclaimedProcesses: 0,
        reclaimedRamMb: 0,
      },
      internalMeta
    );
  }

  if (!confirmKill) {
    return attachInternalMeta(
      {
        step: 'reap-headless-chromium',
        status: 'confirmation-required',
        dryRun: false,
        minAgeMinutes,
        found,
        protected: protectedList,
        terminated: [],
        alreadyExited: [],
        failed: [],
        reapedUserDataDirs: [],
        reclaimableTreeProcesses: discovery.reclaimableTreeProcesses,
        reclaimableRamMb: discovery.reclaimableRamMb,
        reclaimedProcesses: 0,
        reclaimedRamMb: 0,
        hint: 'Pass --confirm-kill-browsers (or run agy-perf lifecycle --apply) after inspecting discovered orphan headless browser PIDs.',
      },
      internalMeta
    );
  }

  const terminated = [];
  const alreadyExited = [];
  const failed = [];
  const reapedDirsSet = new Set();
  let reclaimedProcesses = 0;
  let reclaimedRamRaw = 0;

  for (let i = 0; i < found.length; i += 1) {
    const proc = found[i];
    if (!proc.pid) continue;
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], {
        stdio: 'ignore',
        timeout: 8000,
        windowsHide: true,
      });
      terminated.push(proc.pid);
      reclaimedProcesses += proc.treeProcessCount;
      reclaimedRamRaw += proc.treeRamMb;
      if (proc.rawUserDataDir) reapedDirsSet.add(proc.rawUserDataDir);
    } catch (err) {
      if (isProcessAlreadyGoneError(err)) {
        alreadyExited.push(proc.pid);
        if (proc.rawUserDataDir) reapedDirsSet.add(proc.rawUserDataDir);
      } else {
        failed.push(proc.pid);
      }
    }
  }

  const status = failed.length > 0 && terminated.length === 0 && alreadyExited.length === 0 ? 'failed' : 'terminated';
  return attachInternalMeta(
    {
      step: 'reap-headless-chromium',
      status,
      dryRun: false,
      minAgeMinutes,
      found,
      protected: protectedList,
      terminated,
      alreadyExited,
      failed,
      reapedUserDataDirs: [...reapedDirsSet],
      reclaimableTreeProcesses: discovery.reclaimableTreeProcesses,
      reclaimableRamMb: discovery.reclaimableRamMb,
      reclaimedProcesses,
      reclaimedRamMb: round1(reclaimedRamRaw),
    },
    internalMeta
  );
}

export function cleanOrphanScratchDirs({
  homeDir = os.homedir(),
  tempDir = os.tmpdir(),
  extraRoots = [],
  minAgeHours = 6,
  reapedUserDataDirs = [],
  liveUserDataDirs = [],
  dryRun = false,
  confirmClean = false,
  nowMs = Date.now(),
  platform = process.platform,
} = {}) {
  const caseInsensitive = platform === 'win32';
  const effectiveMinAgeHours = Math.max(
    0,
    Number.isFinite(Number(minAgeHours)) ? Number(minAgeHours) : 6
  );
  const staleCutoffMs = nowMs - effectiveMinAgeHours * 3600_000;

  const rawRoots = [
    path.join(homeDir, '.config', 'alma', 'scratch'),
    tempDir || os.tmpdir(),
    ...(Array.isArray(extraRoots) ? extraRoots : []),
  ];

  const scanRoots = [];
  const seenRoots = new Set();
  for (let i = 0; i < rawRoots.length; i += 1) {
    const rawRoot = rawRoots[i];
    if (!rawRoot || typeof rawRoot !== 'string') continue;
    const resolved = path.resolve(rawRoot);
    const key = normalizePathForCompare(resolved, caseInsensitive);
    if (!key || seenRoots.has(key)) continue;
    seenRoots.add(key);
    if (!lstatNonSymlinkDir(resolved)) continue;
    scanRoots.push(resolved);
  }

  const liveNorms = [];
  if (liveUserDataDirs) {
    for (const dir of liveUserDataDirs) {
      const norm = normalizePathForCompare(dir, caseInsensitive);
      if (norm) liveNorms.push(norm);
    }
  }

  const reapedNorms = [];
  if (reapedUserDataDirs) {
    for (const dir of reapedUserDataDirs) {
      const norm = normalizePathForCompare(dir, caseInsensitive);
      if (norm) reapedNorms.push(norm);
    }
  }

  const eligible = [];
  let protectedCount = 0;
  let skippedRecentCount = 0;

  for (let r = 0; r < scanRoots.length; r += 1) {
    const rootDir = scanRoots[r];
    let entries;
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || !matchesEphemeralScratchPrefix(entry.name)) continue;
      const fullPath = path.join(rootDir, entry.name);
      if (!isStrictlyInsidePath(fullPath, rootDir)) continue;

      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;

      const candNorm = normalizePathForCompare(fullPath, caseInsensitive);
      let isProtected = false;
      for (let k = 0; k < liveNorms.length; k += 1) {
        if (pathsOverlap(candNorm, liveNorms[k])) {
          isProtected = true;
          break;
        }
      }
      if (isProtected) {
        protectedCount += 1;
        continue;
      }

      let isReapedOwner = false;
      for (let k = 0; k < reapedNorms.length; k += 1) {
        if (isSameOrAncestorPath(candNorm, reapedNorms[k])) {
          isReapedOwner = true;
          break;
        }
      }

      const isStale = st.mtimeMs <= staleCutoffMs;
      if (!isReapedOwner && !isStale) {
        skippedRecentCount += 1;
        continue;
      }

      const measured = measureDirBytesBounded(fullPath);
      eligible.push({
        name: entry.name,
        fullPath,
        path: sanitizePath(fullPath, homeDir),
        bytes: measured.bytes,
        sizeMb: round1(measured.bytes / MIB),
        files: measured.files,
        ageHours: round1(Math.max(0, (nowMs - st.mtimeMs) / 3600_000)),
        mtimeIso: new Date(st.mtimeMs).toISOString(),
        reason: isReapedOwner ? 'reaped-owner' : 'stale-age',
      });
    }
  }

  eligible.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  const reclaimableBytes = eligible.reduce((sum, item) => sum + item.bytes, 0);
  const reclaimableMb = round1(reclaimableBytes / MIB);
  const publicFound = eligible
    .slice(0, MAX_SCRATCH_SAMPLES)
    .map(({ fullPath: _raw, ...rest }) => rest);

  if (eligible.length === 0) {
    return {
      step: 'clean-orphan-scratch',
      status: 'none-found',
      dryRun,
      minAgeHours: effectiveMinAgeHours,
      eligibleCount: 0,
      reclaimableMb: 0,
      protectedCount,
      skippedRecentCount,
      found: [],
      removed: [],
      freedMb: 0,
      failed: [],
    };
  }

  if (dryRun) {
    return {
      step: 'clean-orphan-scratch',
      status: 'dry-run',
      dryRun: true,
      minAgeHours: effectiveMinAgeHours,
      eligibleCount: eligible.length,
      reclaimableMb,
      protectedCount,
      skippedRecentCount,
      found: publicFound,
      removed: [],
      freedMb: 0,
      failed: [],
    };
  }

  if (!confirmClean) {
    return {
      step: 'clean-orphan-scratch',
      status: 'confirmation-required',
      dryRun: false,
      minAgeHours: effectiveMinAgeHours,
      eligibleCount: eligible.length,
      reclaimableMb,
      protectedCount,
      skippedRecentCount,
      found: publicFound,
      removed: [],
      freedMb: 0,
      failed: [],
      hint: 'Pass --apply (or confirmClean: true) after inspecting orphan scratch directories.',
    };
  }

  const removed = [];
  const failed = [];
  let freedBytes = 0;

  for (let i = 0; i < eligible.length; i += 1) {
    const item = eligible[i];
    try {
      fs.rmSync(item.fullPath, { recursive: true, force: true });
      removed.push(item.path);
      freedBytes += item.bytes;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        removed.push(item.path);
      } else {
        failed.push({
          path: item.path,
          error: sanitizePath(err instanceof Error ? err.message : String(err), homeDir),
        });
      }
    }
  }

  return {
    step: 'clean-orphan-scratch',
    status: failed.length > 0 ? 'partial-error' : 'cleaned',
    dryRun: false,
    minAgeHours: effectiveMinAgeHours,
    eligibleCount: eligible.length,
    reclaimableMb,
    protectedCount,
    skippedRecentCount,
    found: publicFound,
    removed,
    freedMb: round1(freedBytes / MIB),
    failed,
  };
}

export function runResourceLifecycle({
  dryRun = false,
  apply = false,
  repoRoot = process.cwd(),
  homeDir = os.homedir(),
  dataDir = null,
  lockDir = resolveLockDir(),
  tempDir = os.tmpdir(),
  extraScratchRoots = [],
  minAgeMinutes = 15,
  scratchMinAgeHours = 6,
  magpieMaxMb = 20,
  taskLogMinMb = 2,
  taskLogMinAgeHours = 24,
  excludeConversationIds = null,
  recordLedger = true,
  platform = process.platform,
  nowMs = Date.now(),
  execFileSync = nodeExecFileSync,
} = {}) {
  const effectiveDryRun = dryRun === true || apply !== true;
  const mode = effectiveDryRun ? 'dry-run' : 'applied';
  const capturedAt = new Date(nowMs).toISOString();

  const browserRaw = reapHeadlessBrowserTrees({
    dryRun: effectiveDryRun,
    confirmKill: !effectiveDryRun,
    minAgeMinutes,
    platform,
    homeDir,
    nowMs,
    execFileSync,
  });

  const internalMeta = browserRaw._internal || {
    liveUserDataDirs: new Set(),
    reclaimableUserDataDirs: [],
  };
  const effectiveLiveDirs = new Set(internalMeta.liveUserDataDirs);
  if (!effectiveDryRun && browserRaw.failed.length > 0) {
    const failedSet = new Set(browserRaw.failed);
    for (let i = 0; i < browserRaw.found.length; i += 1) {
      const root = browserRaw.found[i];
      if (failedSet.has(root.pid) && root.rawUserDataDir) {
        effectiveLiveDirs.add(root.rawUserDataDir);
      }
    }
  }

  const reapedDirsForScratch = effectiveDryRun
    ? internalMeta.reclaimableUserDataDirs
    : browserRaw.reapedUserDataDirs;

  const browsersStep = {
    ...browserRaw,
    reapedUserDataDirs: (browserRaw.reapedUserDataDirs || []).map((dir) => sanitizePath(dir, homeDir)),
  };

  const scratchStep = cleanOrphanScratchDirs({
    homeDir,
    tempDir,
    extraRoots: extraScratchRoots,
    minAgeHours: scratchMinAgeHours,
    reapedUserDataDirs: reapedDirsForScratch,
    liveUserDataDirs: effectiveLiveDirs,
    dryRun: effectiveDryRun,
    confirmClean: !effectiveDryRun,
    nowMs,
    platform,
  });

  const lockRes = purgeStaleLocks(lockDir, { dryRun: effectiveDryRun });
  const locksStep = {
    step: 'purge-stale-locks',
    lockDir: sanitizePath(lockRes.lockDir, homeDir),
    removed: lockRes.removed,
    activeCount: lockRes.active.length,
    dryRun: effectiveDryRun,
  };

  const magpieStep = rotateMagpieUsageJsonl(homeDir, {
    maxMb: magpieMaxMb,
    dryRun: effectiveDryRun,
  });

  const taskLogsStep = cleanStaleTaskLogs({
    homeDir,
    minMb: taskLogMinMb,
    minAgeHours: taskLogMinAgeHours,
    dryRun: effectiveDryRun,
    confirmClean: !effectiveDryRun,
    excludeConversationIds,
    nowMs,
  });

  const summary = {
    orphanRootsFound: browsersStep.found.length,
    orphanProcessesFound: browsersStep.reclaimableTreeProcesses,
    orphanRamFoundMb: browsersStep.reclaimableRamMb,
    orphanRootsReclaimed: effectiveDryRun ? 0 : browsersStep.terminated.length,
    orphanProcessesReclaimed: effectiveDryRun ? 0 : browsersStep.reclaimedProcesses,
    orphanRamReclaimedMb: effectiveDryRun ? 0 : browsersStep.reclaimedRamMb,
    scratchDirsFound: scratchStep.eligibleCount,
    scratchReclaimableMb: scratchStep.reclaimableMb,
    scratchDirsRemoved: effectiveDryRun ? 0 : scratchStep.removed.length,
    scratchFreedMb: effectiveDryRun ? 0 : scratchStep.freedMb,
    staleLocksFound: locksStep.removed.length,
    staleLocksRemoved: effectiveDryRun ? 0 : locksStep.removed.length,
    magpieAction: magpieStep.action,
    taskLogsFound: taskLogsStep.eligibleCount,
    taskLogsReclaimableMb: taskLogsStep.reclaimableMb,
    taskLogsRemoved: effectiveDryRun ? 0 : taskLogsStep.removed.length,
    taskLogsFreedMb: effectiveDryRun ? 0 : taskLogsStep.freedMb,
    protectedBrowsers: browsersStep.protected.length,
    protectedScratchDirs: scratchStep.protectedCount,
  };

  let ledger = null;
  if (recordLedger !== false && !effectiveDryRun && dataDir) {
    try {
      const ledgerPath = path.join(path.resolve(dataDir), LIFECYCLE_LEDGER_FILE);
      const rotating = createRotatingLedger({
        filePath: ledgerPath,
        maxBytes: 1024 * 1024,
        maxArchives: 3,
        compress: true,
      });
      const rec = rotating.append({
        v: 1,
        capturedAt,
        mode,
        repoRoot: sanitizePath(path.resolve(repoRoot), homeDir),
        minAgeMinutes,
        scratchMinAgeHours,
        summary,
      });
      ledger = {
        path: sanitizePath(rec.path, homeDir),
        bytes: rec.bytes,
        rotated: rec.rotated,
        pruned: rec.pruned,
      };
    } catch {
      ledger = null;
    }
  }

  return {
    ok: true,
    mode,
    capturedAt,
    summary,
    steps: {
      browsers: browsersStep,
      scratch: scratchStep,
      locks: locksStep,
      magpie: magpieStep,
      taskLogs: taskLogsStep,
    },
    ledger,
  };
}

export function formatLifecycleReport(result) {
  const s = result.summary || {};
  const isDry = result.mode !== 'applied';
  const lines = [
    `=== Antigravity 资源生命周期治理报告 (${isDry ? 'DRY-RUN' : 'APPLIED'} | ${result.capturedAt || ''}) ===`,
    isDry
      ? `无头浏览器树: 发现可回收孤儿根进程 ${s.orphanRootsFound ?? 0} 个 (进程树 ${s.orphanProcessesFound ?? 0} 个, ${s.orphanRamFoundMb ?? 0} MB) | 受保护 ${s.protectedBrowsers ?? 0} 个`
      : `无头浏览器树: 已终止孤儿根进程 ${s.orphanRootsReclaimed ?? 0} 个 (回收进程 ${s.orphanProcessesReclaimed ?? 0} 个, ${s.orphanRamReclaimedMb ?? 0} MB) | 受保护 ${s.protectedBrowsers ?? 0} 个`,
    isDry
      ? `临时 Scratch 目录: 可清理 ${s.scratchDirsFound ?? 0} 个 (${s.scratchReclaimableMb ?? 0} MB) | 受保护 ${s.protectedScratchDirs ?? 0} 个`
      : `临时 Scratch 目录: 已删除 ${s.scratchDirsRemoved ?? 0} 个 (释放 ${s.scratchFreedMb ?? 0} MB) | 受保护 ${s.protectedScratchDirs ?? 0} 个`,
    `跨宿主资源锁: ${isDry ? '可清理过期锁' : '已清理过期锁'} ${isDry ? (s.staleLocksFound ?? 0) : (s.staleLocksRemoved ?? 0)} 项 | 保留活跃 ${result.steps?.locks?.activeCount ?? 0} 项`,
    `Magpie 账本: ${s.magpieAction || 'noop'} (${result.steps?.magpie?.sizeMb ?? 0} MB)`,
    isDry
      ? `陈旧超大 task 日志: 可清理 ${s.taskLogsFound ?? 0} 个 (${s.taskLogsReclaimableMb ?? 0} MB)`
      : `陈旧超大 task 日志: 已删除 ${s.taskLogsRemoved ?? 0} 个 (释放 ${s.taskLogsFreedMb ?? 0} MB)`,
  ];

  const foundBrowsers = result.steps?.browsers?.found || [];
  if (foundBrowsers.length > 0) {
    lines.push('待回收/已处理无头浏览器树摘要:');
    for (let i = 0; i < Math.min(10, foundBrowsers.length); i += 1) {
      const b = foundBrowsers[i];
      lines.push(
        `  - PID ${b.pid} (${b.name}, ${b.orphanReason || b.state}, age=${b.ageMinutes ?? 'n/a'}m): 树进程 ${b.treeProcessCount} 个, RAM ${b.treeRamMb} MB${b.userDataDir ? `, profile=${b.userDataDir}` : ''}`
      );
    }
    if (foundBrowsers.length > 10) {
      lines.push(`  ... 其余 ${foundBrowsers.length - 10} 棵浏览器树已省略`);
    }
  }

  if (result.ledger) {
    lines.push(
      `生命周期账本已记录: ${result.ledger.path} (${result.ledger.bytes} bytes, rotated=${result.ledger.rotated})`
    );
  }

  return lines.join('\n');
}

function escapeVbsString(str) {
  const raw = String(str || '');
  if (/[\r\n]/.test(raw)) {
    throw new Error('Path contains invalid newline characters for VBScript wrapper.');
  }
  return raw.replace(/"/g, '""');
}

function parseSchtasksList(rawText) {
  const info = {
    status: null,
    nextRunTime: null,
    lastRunTime: null,
    lastResult: null,
    taskToRun: null,
  };
  const lines = String(rawText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const idx = lines[i].indexOf(':');
    if (idx === -1) continue;
    const key = lines[i].slice(0, idx).trim().toLowerCase();
    const val = lines[i].slice(idx + 1).trim();
    if (!val) continue;
    if (key === 'status' || key === '状态') info.status = val;
    else if (key === 'next run time' || key === '下次运行时间') info.nextRunTime = val;
    else if (key === 'last run time' || key === '上次运行时间') info.lastRunTime = val;
    else if (key === 'last result' || key === '上次结果') info.lastResult = val;
    else if (key === 'task to run' || key === '要运行的任务') info.taskToRun = val;
  }
  return info;
}

function isSchtasksMissingError(err) {
  if (!err) return false;
  const text = `${String(err.stderr || '')} ${String(err.stdout || '')} ${String(err.message || '')}`;
  return /cannot find|does not exist|cannot be found|找不到|不存在/i.test(text) || err.status === 1;
}

export function manageLifecycleSchedule({
  action = 'status',
  intervalHours = 2,
  minAgeMinutes = 15,
  scratchMinAgeHours = 6,
  dataDir = null,
  runnerPath = null,
  nodePath = process.execPath,
  taskName = DEFAULT_SCHEDULE_TASK_NAME,
  platform = process.platform,
  homeDir = os.homedir(),
  execFileSync = nodeExecFileSync,
} = {}) {
  if (!['install', 'status', 'uninstall'].includes(action)) {
    throw new Error(`Invalid schedule action "${action}". Expected install, status, or uninstall.`);
  }
  if (!SAFE_TASK_NAME_RE.test(String(taskName || ''))) {
    throw new Error(`Invalid scheduled task name "${taskName}".`);
  }

  if (platform !== 'win32') {
    return {
      ok: false,
      action,
      status: 'unsupported-platform',
      platform,
      taskName,
    };
  }

  const effectiveDataDir = dataDir
    ? path.resolve(dataDir)
    : path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'host-perf-guard');
  const effectiveRunnerPath = runnerPath
    ? path.resolve(runnerPath)
    : path.resolve(MODULE_DIR, 'lifecycle-runner.mjs');
  const vbsPath = path.join(effectiveDataDir, 'run-lifecycle-hidden.vbs');

  const safeInterval = Math.max(1, Math.min(24, Math.round(Number(intervalHours) || 2)));
  const safeMinAgeMin = Math.max(1, Math.min(1440, Math.round(Number(minAgeMinutes) || 15)));
  const safeScratchHours = Math.max(1, Math.min(720, Math.round(Number(scratchMinAgeHours) || 6)));

  if (action === 'install') {
    const escapedNode = escapeVbsString(nodePath);
    const escapedRunner = escapeVbsString(effectiveRunnerPath);
    const escapedDataDir = escapeVbsString(effectiveDataDir);
    const vbsContent = [
      'Set shell = CreateObject("WScript.Shell")',
      `cmd = """${escapedNode}"" ""${escapedRunner}"" --apply --quiet --min-age-min ${safeMinAgeMin} --scratch-min-age-hours ${safeScratchHours} --data-dir ""${escapedDataDir}"""`,
      'shell.Run cmd, 0, False',
      '',
    ].join('\r\n');

    fs.mkdirSync(effectiveDataDir, { recursive: true });
    fs.writeFileSync(vbsPath, vbsContent, 'utf8');

    try {
      execFileSync(
        'schtasks.exe',
        [
          '/Create',
          '/TN',
          taskName,
          '/SC',
          'HOURLY',
          '/MO',
          String(safeInterval),
          '/TR',
          `wscript.exe //B //Nologo "${vbsPath}"`,
          '/F',
        ],
        {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      return {
        ok: true,
        action: 'install',
        status: 'installed',
        taskName,
        intervalHours: safeInterval,
        minAgeMinutes: safeMinAgeMin,
        scratchMinAgeHours: safeScratchHours,
        wrapperPath: sanitizePath(vbsPath, homeDir),
        runnerPath: sanitizePath(effectiveRunnerPath, homeDir),
      };
    } catch (err) {
      return {
        ok: false,
        action: 'install',
        status: 'error',
        taskName,
        wrapperPath: sanitizePath(vbsPath, homeDir),
        error: sanitizePath(err instanceof Error ? err.message : String(err), homeDir),
      };
    }
  }

  if (action === 'status') {
    try {
      const raw = String(
        execFileSync('schtasks.exe', ['/Query', '/TN', taskName, '/FO', 'LIST', '/V'], {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      );
      const parsed = parseSchtasksList(raw);
      return {
        ok: true,
        action: 'status',
        installed: true,
        status: parsed.status || 'Ready',
        taskName,
        nextRunTime: parsed.nextRunTime,
        lastRunTime: parsed.lastRunTime,
        lastResult: parsed.lastResult,
        taskToRun: parsed.taskToRun ? sanitizePath(parsed.taskToRun, homeDir) : null,
        wrapperPath: sanitizePath(vbsPath, homeDir),
        wrapperExists: fs.existsSync(vbsPath),
      };
    } catch {
      return {
        ok: true,
        action: 'status',
        installed: false,
        status: 'not-installed',
        taskName,
        nextRunTime: null,
        lastRunTime: null,
        lastResult: null,
        taskToRun: null,
        wrapperPath: sanitizePath(vbsPath, homeDir),
        wrapperExists: fs.existsSync(vbsPath),
      };
    }
  }

  let taskRemoved = false;
  try {
    execFileSync('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    taskRemoved = true;
  } catch (err) {
    if (!isSchtasksMissingError(err)) {
      return {
        ok: false,
        action: 'uninstall',
        status: 'error',
        taskName,
        error: sanitizePath(err instanceof Error ? err.message : String(err), homeDir),
      };
    }
  }

  const wrapperExisted = fs.existsSync(vbsPath);
  try {
    fs.rmSync(vbsPath, { force: true });
  } catch {
    // ignore cleanup failure if absent
  }

  return {
    ok: true,
    action: 'uninstall',
    status: taskRemoved || wrapperExisted ? 'uninstalled' : 'already-absent',
    taskName,
    taskRemoved,
    wrapperRemoved: wrapperExisted,
    wrapperPath: sanitizePath(vbsPath, homeDir),
  };
}

export function readLifecycleStatus({
  dataDir,
  homeDir = os.homedir(),
  limit = 10,
  taskName = DEFAULT_SCHEDULE_TASK_NAME,
  platform = process.platform,
  execFileSync = nodeExecFileSync,
} = {}) {
  const effectiveDataDir = dataDir
    ? path.resolve(dataDir)
    : path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'host-perf-guard');

  const ledgerFilePath = path.join(effectiveDataDir, LIFECYCLE_LEDGER_FILE);
  const ledger = createRotatingLedger({
    filePath: ledgerFilePath,
    maxBytes: 1024 * 1024,
    maxArchives: 3,
    compress: true,
  });
  const read = ledger.readRecords({ limit });
  const stats = ledger.stats();

  let lastHookTrigger = null;
  const stampPath = path.join(effectiveDataDir, 'lifecycle-last-run.json');
  try {
    if (fs.existsSync(stampPath)) {
      const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      lastHookTrigger = {
        path: sanitizePath(stampPath, homeDir),
        triggeredAt: parsed?.triggeredAt || null,
        pid: Number(parsed?.pid) || null,
      };
    }
  } catch {
    lastHookTrigger = null;
  }

  const schedule = manageLifecycleSchedule({
    action: 'status',
    dataDir: effectiveDataDir,
    taskName,
    platform,
    homeDir,
    execFileSync,
  });

  const latestRun = read.records.length > 0 ? read.records[read.records.length - 1] : null;
  return {
    ok: true,
    dataDir: sanitizePath(effectiveDataDir, homeDir),
    ledger: {
      ...stats,
      filePath: sanitizePath(stats.filePath, homeDir),
      corruptLines: read.corruptLines,
      runsReturned: read.records.length,
      latestRun,
      recentRuns: read.records,
    },
    lastHookTrigger,
    schedule,
  };
}

export function formatLifecycleStatus(statusResult) {
  const lines = [
    `=== Antigravity 资源生命周期状态 (${statusResult.dataDir}) ===`,
    `定时任务 (${statusResult.schedule?.taskName || DEFAULT_SCHEDULE_TASK_NAME}): ${statusResult.schedule?.installed ? `已安装 (${statusResult.schedule.status})` : statusResult.schedule?.status || '未安装'}`,
  ];
  if (statusResult.schedule?.installed) {
    lines.push(
      `  下次运行: ${statusResult.schedule.nextRunTime || 'n/a'} | 上次运行: ${statusResult.schedule.lastRunTime || 'n/a'} | 上次结果: ${statusResult.schedule.lastResult || 'n/a'}`
    );
  }
  if (statusResult.lastHookTrigger) {
    lines.push(
      `最近 SessionStart 触发: ${statusResult.lastHookTrigger.triggeredAt || 'n/a'} (PID ${statusResult.lastHookTrigger.pid ?? 'n/a'})`
    );
  }
  lines.push(
    `生命周期账本: ${statusResult.ledger.filePath} (${statusResult.ledger.activeBytes} bytes, 归档 ${statusResult.ledger.archiveCount} 个, 最近记录 ${statusResult.ledger.runsReturned} 条)`
  );
  const latest = statusResult.ledger.latestRun;
  if (latest && latest.summary) {
    const s = latest.summary;
    lines.push(
      `最近一次巡检 (${latest.capturedAt}): 回收浏览器根进程 ${s.orphanRootsReclaimed ?? 0} 个 (${s.orphanRamReclaimedMb ?? 0} MB) | 清理 scratch ${s.scratchDirsRemoved ?? 0} 个 (${s.scratchFreedMb ?? 0} MB) | 清理锁 ${s.staleLocksRemoved ?? 0} 项 | 清理 task 日志 ${s.taskLogsRemoved ?? 0} 个 (${s.taskLogsFreedMb ?? 0} MB)`
    );
  }
  return lines.join('\n');
}

export function formatLifecycleScheduleReport(res) {
  if (res.status === 'unsupported-platform') {
    return `生命周期定时任务: 当前平台 (${res.platform}) 暂不支持 Windows schtasks 注册。`;
  }
  if (res.action === 'install') {
    return res.ok
      ? `生命周期定时任务已注册: ${res.taskName} (每 ${res.intervalHours} 小时执行，无头孤儿宽限 ${res.minAgeMinutes}m，scratch 过期 ${res.scratchMinAgeHours}h，隐藏包装器 ${res.wrapperPath})`
      : `生命周期定时任务注册失败: ${res.error || 'unknown error'}`;
  }
  if (res.action === 'uninstall') {
    return res.ok
      ? `生命周期定时任务已处理: ${res.taskName} (状态=${res.status}, 清理包装器=${res.wrapperRemoved})`
      : `生命周期定时任务卸载失败: ${res.error || 'unknown error'}`;
  }
  if (!res.installed) {
    return `生命周期定时任务 (${res.taskName}): 未安装 (包装器存在=${res.wrapperExists})`;
  }
  return [
    `生命周期定时任务 (${res.taskName}): 已安装 (状态=${res.status})`,
    `  下次运行: ${res.nextRunTime || 'n/a'} | 上次运行: ${res.lastRunTime || 'n/a'} | 上次结果: ${res.lastResult || 'n/a'}`,
    `  包装器: ${res.wrapperPath} (存在=${res.wrapperExists})`,
  ].join('\n');
}
