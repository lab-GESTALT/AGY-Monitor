import { spawn, execFileSync as nodeExecFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectGpuTelemetry } from '../monitor/host-collector.mjs';

export const LOCK_CLASSES = Object.freeze({
  test: Object.freeze({ minFreeRamMb: 4608, defaultTimeoutSec: 180, requireGpu: false, serialize: false }),
  build: Object.freeze({ minFreeRamMb: 5632, defaultTimeoutSec: 180, requireGpu: false, serialize: true }),
  browser: Object.freeze({
    minFreeRamMb: 6144,
    defaultTimeoutSec: 300,
    requireGpu: true,
    minFreeVramMb: 2048,
    serialize: true,
  }),
  media: Object.freeze({
    minFreeRamMb: 5120,
    defaultTimeoutSec: 300,
    requireGpu: true,
    minFreeVramMb: 2048,
    serialize: true,
  }),
});

export function resolveLockDir(explicitDir, env = process.env, tmpdir = os.tmpdir()) {
  if (explicitDir && typeof explicitDir === 'string') {
    return path.resolve(explicitDir);
  }
  if (env?.AGY_PERF_LOCK_DIR) {
    return path.resolve(env.AGY_PERF_LOCK_DIR);
  }
  return path.join(tmpdir, 'agy-perf-guard-locks');
}

export function detectAgentHost(env = process.env) {
  const explicit = String(env?.AGY_PERF_AGENT_HOST || '').trim().toLowerCase();
  if (explicit) return explicit;
  if (env?.ANTIGRAVITY_CONVERSATION_ID || env?.ANTIGRAVITY_AGENT || env?.AGY_ACCOUNT) return 'antigravity';
  if (env?.CODEX_THREAD_ID || env?.CODEX_SANDBOX || env?.CODEX_HOME) return 'codex';
  if (env?.ORCA_WORKSPACE_ID || env?.ORCA_CHAT_SCRATCH_DIR || env?.ORCA_DAEMON_SOCKET) return 'orca';
  return 'manual';
}

const PID_LIVENESS_TTL_MS = 250;
const MAX_PID_CACHE = 512;
const MAX_LOCK_DIR_CACHE = 32;

const pidLivenessCache = new Map();
const lockDirCache = new Map();

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function isPidAliveCached(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const now = Date.now();
  const cached = pidLivenessCache.get(pid);
  if (cached && now < cached.expiresAt) {
    return cached.alive;
  }
  const alive = isPidAlive(pid);
  if (pidLivenessCache.has(pid)) {
    pidLivenessCache.delete(pid);
  } else if (pidLivenessCache.size >= MAX_PID_CACHE) {
    pidLivenessCache.delete(pidLivenessCache.keys().next().value);
  }
  pidLivenessCache.set(pid, { alive, expiresAt: now + PID_LIVENESS_TTL_MS });
  return alive;
}

function invalidateLockCaches(lockDir, ...pids) {
  if (lockDir) {
    lockDirCache.delete(path.resolve(lockDir));
  }
  for (let i = 0; i < pids.length; i += 1) {
    const pid = pids[i];
    if (Number.isInteger(pid) && pid > 0) {
      pidLivenessCache.delete(pid);
    }
  }
}

const STAT_OPTS = { bigint: true, throwIfNoEntry: false };

function safeStatMeta(targetPath) {
  try {
    const st = fs.statSync(targetPath, STAT_OPTS);
    if (!st) return null;
    return { size: Number(st.size), mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino };
  } catch {
    return null;
  }
}

function sameFileStat(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino;
}

function parseLockFile(lockPath, fileName) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return {
      corrupt: false,
      pid: parsed?.pid ?? null,
      host: parsed?.host || 'unknown',
      class: parsed?.class || fileName.replace(/\.lock$/, ''),
      startedAt: parsed?.startedAt || null,
    };
  } catch {
    return {
      corrupt: true,
      pid: null,
      host: 'unknown',
      class: fileName.replace(/\.lock$/, ''),
      startedAt: null,
    };
  }
}

function getLockDirEntries(resolvedDir) {
  let entries;
  try {
    entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  } catch {
    lockDirCache.delete(resolvedDir);
    return null;
  }

  const now = Date.now();
  const cached = lockDirCache.get(resolvedDir);
  if (cached && now < cached.filesVerifiedUntil) {
    let lockCount = 0;
    let allPresent = true;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry.isFile() || !entry.name.endsWith('.lock')) continue;
      lockCount += 1;
      if (!cached.byName.has(entry.name)) {
        allPresent = false;
        break;
      }
    }
    if (allPresent && lockCount === cached.items.length) {
      return cached.items;
    }
  }

  const prevByName = cached ? cached.byName : null;
  const items = [];
  const byName = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry.isFile() || !entry.name.endsWith('.lock')) continue;
    const lockPath = path.join(resolvedDir, entry.name);
    const fileStat = safeStatMeta(lockPath);
    if (!fileStat) continue;
    const prev = prevByName?.get(entry.name);
    const meta = prev && sameFileStat(prev.stat, fileStat) ? prev.meta : parseLockFile(lockPath, entry.name);
    const item = { name: entry.name, lockPath, stat: fileStat, meta };
    items.push(item);
    byName.set(entry.name, item);
  }

  if (lockDirCache.has(resolvedDir)) {
    lockDirCache.delete(resolvedDir);
  } else if (lockDirCache.size >= MAX_LOCK_DIR_CACHE) {
    lockDirCache.delete(lockDirCache.keys().next().value);
  }
  lockDirCache.set(resolvedDir, {
    items,
    byName,
    filesVerifiedUntil: now + PID_LIVENESS_TTL_MS,
  });
  return items;
}

export function getFreeRamMb() {
  return Math.round(os.freemem() / (1024 * 1024));
}

export function injectTestConcurrency(cmd, args, concurrency = 4) {
  const base = path.basename(String(cmd || '')).toLowerCase();
  const isNode = base === 'node' || base === 'node.exe';
  if (!isNode) return [...args];
  const hasTestFlag = args.includes('--test');
  const hasConcurrency = args.some((a) => a === '--test-concurrency' || a.startsWith('--test-concurrency='));
  if (!hasTestFlag || hasConcurrency) return [...args];
  const idx = args.indexOf('--test');
  const next = [...args];
  next.splice(idx + 1, 0, `--test-concurrency=${concurrency}`);
  return next;
}

export function injectNodeHeapCap(env, maxOldSpaceMb = 2048) {
  const next = { ...env };
  const existing = String(next.NODE_OPTIONS || '');
  if (!existing.includes('--max-old-space-size')) {
    next.NODE_OPTIONS = `${existing} --max-old-space-size=${maxOldSpaceMb}`.trim();
  }
  return next;
}

export function killProcessTree(pid, { platform = process.platform, execFileSync = nodeExecFileSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  pidLivenessCache.delete(pid);
  if (platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', timeout: 8000 });
      return;
    } catch {
      // Fall through if already exited.
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

export function listLocks(lockDir = resolveLockDir(), { isPidAlive: checkAlive = isPidAlive } = {}) {
  const resolvedDir = path.resolve(lockDir);
  const items = getLockDirEntries(resolvedDir);
  if (!items) {
    return { lockDir, active: [], stale: [] };
  }
  const aliveFn = checkAlive === isPidAlive ? isPidAliveCached : checkAlive;
  const active = [];
  const stale = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const meta = item.meta;
    if (meta.corrupt) {
      stale.push({
        file: item.name,
        pid: null,
        host: 'unknown',
        reason: 'corrupt',
      });
    } else if (meta.pid && aliveFn(meta.pid)) {
      active.push({
        file: item.name,
        pid: meta.pid,
        host: meta.host,
        class: meta.class,
        startedAt: meta.startedAt,
      });
    } else {
      stale.push({
        file: item.name,
        pid: meta.pid,
        host: meta.host,
        reason: 'dead-pid',
      });
    }
  }
  return { lockDir, active, stale };
}

export function purgeStaleLocks(
  lockDir = resolveLockDir(),
  { dryRun = false, isPidAlive: checkAlive = isPidAlive } = {}
) {
  if (!dryRun) {
    invalidateLockCaches(lockDir);
  }
  const { active, stale } = listLocks(lockDir, { isPidAlive: checkAlive });
  const removed = [];
  for (const item of stale) {
    const lockPath = path.join(lockDir, item.file);
    if (!dryRun) {
      try {
        fs.unlinkSync(lockPath);
        removed.push(item.file);
        if (item.pid) pidLivenessCache.delete(item.pid);
      } catch {
        // Already removed concurrently.
      }
    } else {
      removed.push(item.file);
    }
  }
  if (!dryRun) {
    invalidateLockCaches(lockDir);
  }
  return { lockDir, dryRun, removed, active };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function acquireLock({
  workClass,
  cmdLabel = '',
  lockDir = resolveLockDir(),
  waitSec = 30,
  env = process.env,
  pid = process.pid,
  isPidAlive: checkAlive = isPidAlive,
  sleep = defaultSleep,
}) {
  fs.mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `${workClass}.lock`);
  const deadline = Date.now() + Math.max(0, waitSec) * 1000;
  const host = detectAgentHost(env);
  let evictedStale = false;

  while (true) {
    if (fs.existsSync(lockPath)) {
      let busyHolder = null;
      try {
        const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (lock?.pid && checkAlive(lock.pid)) {
          busyHolder = lock;
        }
      } catch {
        busyHolder = null;
      }

      if (busyHolder) {
        if (Date.now() >= deadline) {
          throw new Error(
            `Lock busy for class=${workClass} (held by host=${busyHolder.host || 'unknown'} PID ${busyHolder.pid})`
          );
        }
        await sleep(250);
        continue;
      }

      try {
        fs.unlinkSync(lockPath);
        evictedStale = true;
        invalidateLockCaches(lockDir);
      } catch {
        // ignore race
      }
    }

    try {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid,
          host,
          class: workClass,
          cmd: String(cmdLabel || '').slice(0, 120),
          startedAt: new Date().toISOString(),
        }),
        { flag: 'wx' }
      );
      invalidateLockCaches(lockDir, pid);
      return { lockPath, pid, host, workClass, evictedStale };
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
}

export function releaseLock(lockPath, ownerPid = process.pid) {
  if (!lockPath || !fs.existsSync(lockPath)) return false;
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (lock?.pid !== ownerPid) return false;
    fs.unlinkSync(lockPath);
    invalidateLockCaches(path.dirname(lockPath), ownerPid);
    return true;
  } catch {
    return false;
  }
}

function queryFreeVramInfo() {
  const gpu = collectGpuTelemetry();
  if (!gpu) return null;
  return {
    ...gpu,
    freeVramMb: Math.max(0, gpu.totalVramMb - gpu.usedVramMb),
  };
}

export async function runGuardedCommand({
  workClass = 'test',
  cmd,
  args = [],
  timeoutSec = null,
  stallSec = 90,
  waitSec = 30,
  skipRamCheck = false,
  serialize = null,
  lockDir = resolveLockDir(),
  env = process.env,
  stdout = (chunk) => process.stdout.write(chunk),
  stderr = (chunk) => process.stderr.write(chunk),
  getFreeRamMb: readFreeRamMb = getFreeRamMb,
  queryGpuTelemetry: readGpu = queryFreeVramInfo,
}) {
  const spec = LOCK_CLASSES[workClass];
  if (!spec) {
    throw new Error(`Invalid work class "${workClass}". Expected one of: ${Object.keys(LOCK_CLASSES).join(', ')}`);
  }
  if (!cmd) {
    throw new Error('Missing command to execute.');
  }

  const effectiveTimeout =
    typeof timeoutSec === 'number' && Number.isFinite(timeoutSec) && timeoutSec > 0
      ? timeoutSec
      : spec.defaultTimeoutSec;
  const effectiveStall =
    typeof stallSec === 'number' && Number.isFinite(stallSec) && stallSec > 0 ? stallSec : 90;

  if (!skipRamCheck) {
    const freeRamMb = readFreeRamMb();
    if (freeRamMb < spec.minFreeRamMb) {
      stderr(
        `[agy-perf run] BLOCKED (exit 75): Free RAM ${freeRamMb} MB < required ${spec.minFreeRamMb} MB for class=${workClass}.\n`
      );
      return 75;
    }
  }

  const allowSwiftshader = env?.AGY_PERF_ALLOW_SWIFTSHADER === '1' || env?.VWI_ALLOW_SWIFTSHADER === '1';
  if (spec.requireGpu && !allowSwiftshader) {
    const gpu = readGpu();
    if (gpu && typeof gpu.freeVramMb === 'number' && gpu.freeVramMb < (spec.minFreeVramMb || 2048)) {
      stderr(
        `[agy-perf run] BLOCKED (exit 75): GPU ${gpu.name} free VRAM ${gpu.freeVramMb} MiB < ${spec.minFreeVramMb} MiB.\n`
      );
      return 75;
    }
  }

  const shouldSerialize = typeof serialize === 'boolean' ? serialize : spec.serialize;
  let acquired = null;
  if (shouldSerialize) {
    try {
      acquired = await acquireLock({
        workClass,
        cmdLabel: [cmd, ...args].join(' '),
        lockDir,
        waitSec,
        env,
      });
    } catch (err) {
      stderr(`[agy-perf run] BLOCKED (exit 75): ${err instanceof Error ? err.message : String(err)}\n`);
      return 75;
    }
  }

  const finalArgs = injectTestConcurrency(cmd, args, 4);
  const finalEnv = injectNodeHeapCap(env, 2048);
  finalEnv.AGY_PERF_AGENT_HOST = detectAgentHost(finalEnv);

  return new Promise((resolve) => {
    const child = spawn(cmd, finalArgs, {
      stdio: ['inherit', 'pipe', 'pipe'],
      env: finalEnv,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
    });

    let lastOutputAt = Date.now();
    let timedOutReason = null;
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(wallTimer);
      clearInterval(stallTimer);
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      if (child.pid && isPidAlive(child.pid)) {
        killProcessTree(child.pid);
      }
      if (acquired) {
        releaseLock(acquired.lockPath, acquired.pid);
      }
    };

    const onSigInt = () => {
      cleanup();
      resolve(130);
    };
    const onSigTerm = () => {
      cleanup();
      resolve(143);
    };

    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    child.stdout?.on('data', (chunk) => {
      lastOutputAt = Date.now();
      stdout(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      lastOutputAt = Date.now();
      stderr(chunk);
    });

    const wallTimer = setTimeout(() => {
      timedOutReason = `wall-clock timeout (${effectiveTimeout}s)`;
      stderr(`[agy-perf run] KILLING PID ${child.pid}: ${timedOutReason}\n`);
      if (child.pid) killProcessTree(child.pid);
    }, effectiveTimeout * 1000);

    const stallTimer = setInterval(() => {
      if (Date.now() - lastOutputAt >= effectiveStall * 1000) {
        timedOutReason = `no output stall (${effectiveStall}s)`;
        stderr(`[agy-perf run] KILLING PID ${child.pid}: ${timedOutReason}\n`);
        if (child.pid) killProcessTree(child.pid);
      }
    }, Math.min(5000, Math.max(500, Math.floor((effectiveStall * 1000) / 4))));

    child.on('error', (err) => {
      cleanup();
      stderr(`[agy-perf run] Failed to spawn "${cmd}": ${err.message}\n`);
      resolve(3);
    });

    child.on('close', (code, signal) => {
      cleanup();
      if (timedOutReason) {
        resolve(124);
      } else if (typeof code === 'number') {
        resolve(code);
      } else {
        resolve(signal ? 1 : 0);
      }
    });
  });
}
