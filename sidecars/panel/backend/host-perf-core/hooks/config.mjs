import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_FILENAME = 'config.json';
const MAX_CONFIG_CACHE_ENTRIES = 32;
const STAT_OPTS = { bigint: true, throwIfNoEntry: false };
const configCache = new Map();

export const DEFAULT_GUARD_CONFIG = Object.freeze({
  sessionLowRamGb: 4.5,
  criticalLowRamGb: 3.5,
  highRamUsedPctWarn: 88,
  highRamUsedPctCritical: 93,
  magpieUsageWarnMb: 20,
  transcriptWarn5Mb: 5,
  transcriptWarn10Mb: 10,
  transcriptSubagentAskMb: 8,
  subagentCountAskThreshold: 20,
  lowRamInvocationCooldown: 10,
  testConcurrency: 4,
  playwrightWorkers: 2,
  sessionStepsWarn: 800,
  sessionStepsCritical: 1500,
  sessionStepsSubagentAsk: 2000,
  conversationDbWarnMb: 50,
  conversationDbCriticalMb: 100,
  checkCrossHostLocks: true,
  guardSsdWriteAmp: true,
  rgMaxColumns: 500,
  taskLogWarnMb: 2,
  taskLogCriticalMb: 10,
  taskLogActiveWindowSec: 300,
  allowCommands: Object.freeze([]),
  disableSelfMetrics: false,
  autoLifecycleSweep: true,
  lifecycleCooldownMin: 60,
  headlessOrphanMinAgeMin: 15,
  scratchMinAgeHours: 6,
});

function positiveFinite(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max
    ? value
    : fallback;
}

function boundedInt(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function normalizeAllowCommands(value) {
  if (!Array.isArray(value)) return DEFAULT_GUARD_CONFIG.allowCommands;
  const cleaned = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) cleaned.push(trimmed);
    }
  }
  return Object.freeze(cleaned);
}

export function resolveConfigPath(env = process.env, explicitDataDir = null) {
  const baseDir = explicitDataDir || env?.PLUGIN_DATA || env?.AGY_PERF_DATA_DIR;
  if (!baseDir || typeof baseDir !== 'string') return null;
  return path.join(baseDir, CONFIG_FILENAME);
}

export function normalizeGuardConfig(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return DEFAULT_GUARD_CONFIG;
  }

  const warn5 = positiveFinite(parsed.transcriptWarn5Mb, DEFAULT_GUARD_CONFIG.transcriptWarn5Mb, 1024);
  const warn10Raw = positiveFinite(parsed.transcriptWarn10Mb, DEFAULT_GUARD_CONFIG.transcriptWarn10Mb, 2048);
  const warn10 = warn10Raw > warn5 ? warn10Raw : Math.max(DEFAULT_GUARD_CONFIG.transcriptWarn10Mb, warn5 * 2);

  const stepsWarn = boundedInt(parsed.sessionStepsWarn, DEFAULT_GUARD_CONFIG.sessionStepsWarn, 50, 20000);
  const stepsCritRaw = boundedInt(parsed.sessionStepsCritical, DEFAULT_GUARD_CONFIG.sessionStepsCritical, 100, 50000);
  const stepsCrit =
    stepsCritRaw > stepsWarn ? stepsCritRaw : Math.min(50000, Math.max(DEFAULT_GUARD_CONFIG.sessionStepsCritical, stepsWarn * 2));

  const dbWarn = positiveFinite(parsed.conversationDbWarnMb, DEFAULT_GUARD_CONFIG.conversationDbWarnMb, 4096);
  const dbCritRaw = positiveFinite(parsed.conversationDbCriticalMb, DEFAULT_GUARD_CONFIG.conversationDbCriticalMb, 8192);
  const dbCrit = dbCritRaw > dbWarn ? dbCritRaw : Math.min(8192, Math.max(DEFAULT_GUARD_CONFIG.conversationDbCriticalMb, dbWarn * 2));

  const pctWarn = boundedInt(parsed.highRamUsedPctWarn, DEFAULT_GUARD_CONFIG.highRamUsedPctWarn, 50, 98);
  const pctCritRaw = boundedInt(parsed.highRamUsedPctCritical, DEFAULT_GUARD_CONFIG.highRamUsedPctCritical, 55, 99);
  const pctCrit =
    pctCritRaw > pctWarn ? pctCritRaw : Math.min(99, Math.max(DEFAULT_GUARD_CONFIG.highRamUsedPctCritical, pctWarn + 5));

  const taskLogWarn = positiveFinite(parsed.taskLogWarnMb, DEFAULT_GUARD_CONFIG.taskLogWarnMb, 512);
  const taskLogCritRaw = positiveFinite(
    parsed.taskLogCriticalMb,
    DEFAULT_GUARD_CONFIG.taskLogCriticalMb,
    2048
  );
  const taskLogCrit =
    taskLogCritRaw > taskLogWarn
      ? taskLogCritRaw
      : Math.min(2048, Math.max(DEFAULT_GUARD_CONFIG.taskLogCriticalMb, taskLogWarn * 2));

  return Object.freeze({
    sessionLowRamGb: positiveFinite(parsed.sessionLowRamGb, DEFAULT_GUARD_CONFIG.sessionLowRamGb, 512),
    criticalLowRamGb: positiveFinite(parsed.criticalLowRamGb, DEFAULT_GUARD_CONFIG.criticalLowRamGb, 512),
    highRamUsedPctWarn: pctWarn,
    highRamUsedPctCritical: pctCrit,
    magpieUsageWarnMb: positiveFinite(parsed.magpieUsageWarnMb, DEFAULT_GUARD_CONFIG.magpieUsageWarnMb, 10240),
    transcriptWarn5Mb: warn5,
    transcriptWarn10Mb: warn10,
    transcriptSubagentAskMb: positiveFinite(
      parsed.transcriptSubagentAskMb,
      DEFAULT_GUARD_CONFIG.transcriptSubagentAskMb,
      1024
    ),
    subagentCountAskThreshold: boundedInt(
      parsed.subagentCountAskThreshold,
      DEFAULT_GUARD_CONFIG.subagentCountAskThreshold,
      1,
      1000
    ),
    lowRamInvocationCooldown: boundedInt(
      parsed.lowRamInvocationCooldown,
      DEFAULT_GUARD_CONFIG.lowRamInvocationCooldown,
      1,
      1000
    ),
    testConcurrency: boundedInt(parsed.testConcurrency, DEFAULT_GUARD_CONFIG.testConcurrency, 1, 16),
    playwrightWorkers: boundedInt(parsed.playwrightWorkers, DEFAULT_GUARD_CONFIG.playwrightWorkers, 1, 8),
    sessionStepsWarn: stepsWarn,
    sessionStepsCritical: stepsCrit,
    sessionStepsSubagentAsk: boundedInt(
      parsed.sessionStepsSubagentAsk,
      DEFAULT_GUARD_CONFIG.sessionStepsSubagentAsk,
      100,
      50000
    ),
    conversationDbWarnMb: dbWarn,
    conversationDbCriticalMb: dbCrit,
    checkCrossHostLocks:
      typeof parsed.checkCrossHostLocks === 'boolean'
        ? parsed.checkCrossHostLocks
        : DEFAULT_GUARD_CONFIG.checkCrossHostLocks,
    guardSsdWriteAmp:
      typeof parsed.guardSsdWriteAmp === 'boolean'
        ? parsed.guardSsdWriteAmp
        : DEFAULT_GUARD_CONFIG.guardSsdWriteAmp,
    rgMaxColumns: boundedInt(parsed.rgMaxColumns, DEFAULT_GUARD_CONFIG.rgMaxColumns, 120, 4096),
    taskLogWarnMb: taskLogWarn,
    taskLogCriticalMb: taskLogCrit,
    taskLogActiveWindowSec: boundedInt(
      parsed.taskLogActiveWindowSec,
      DEFAULT_GUARD_CONFIG.taskLogActiveWindowSec,
      30,
      3600
    ),
    allowCommands: normalizeAllowCommands(parsed.allowCommands),
    disableSelfMetrics:
      typeof parsed.disableSelfMetrics === 'boolean'
        ? parsed.disableSelfMetrics
        : DEFAULT_GUARD_CONFIG.disableSelfMetrics,
    autoLifecycleSweep:
      typeof parsed.autoLifecycleSweep === 'boolean'
        ? parsed.autoLifecycleSweep
        : DEFAULT_GUARD_CONFIG.autoLifecycleSweep,
    lifecycleCooldownMin: boundedInt(
      parsed.lifecycleCooldownMin,
      DEFAULT_GUARD_CONFIG.lifecycleCooldownMin,
      5,
      1440
    ),
    headlessOrphanMinAgeMin: boundedInt(
      parsed.headlessOrphanMinAgeMin,
      DEFAULT_GUARD_CONFIG.headlessOrphanMinAgeMin,
      1,
      1440
    ),
    scratchMinAgeHours: boundedInt(
      parsed.scratchMinAgeHours,
      DEFAULT_GUARD_CONFIG.scratchMinAgeHours,
      1,
      720
    ),
  });
}

export function loadGuardConfig(customDeps = {}) {
  try {
    const env = customDeps.env !== undefined ? customDeps.env : process.env;
    const configPath = resolveConfigPath(env, customDeps.dataDir || null);
    if (!configPath) return DEFAULT_GUARD_CONFIG;

    const useNativeFs = !customDeps.readFileSync && !customDeps.statSync;
    if (useNativeFs) {
      const resolved = path.resolve(configPath);
      const st = fs.statSync(resolved, STAT_OPTS);
      if (!st) {
        configCache.delete(resolved);
        return DEFAULT_GUARD_CONFIG;
      }
      const cached = configCache.get(resolved);
      if (
        cached &&
        cached.mtimeNs === st.mtimeNs &&
        cached.ctimeNs === st.ctimeNs &&
        cached.size === st.size &&
        cached.ino === st.ino
      ) {
        return cached.config;
      }
      const raw = fs.readFileSync(resolved, 'utf8');
      const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
      const normalized = normalizeGuardConfig(parsed);
      if (configCache.has(resolved)) {
        configCache.delete(resolved);
      } else if (configCache.size >= MAX_CONFIG_CACHE_ENTRIES) {
        configCache.delete(configCache.keys().next().value);
      }
      configCache.set(resolved, {
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
        ino: st.ino,
        config: normalized,
      });
      return normalized;
    }

    const readFileSync = customDeps.readFileSync || fs.readFileSync;
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    return normalizeGuardConfig(parsed);
  } catch {
    return DEFAULT_GUARD_CONFIG;
  }
}

export function saveGuardConfig(patch, customDeps = {}) {
  const env = customDeps.env !== undefined ? customDeps.env : process.env;
  const configPath = resolveConfigPath(env, customDeps.dataDir || null);
  if (!configPath) {
    throw new Error('Cannot resolve config.json path: dataDir / PLUGIN_DATA is unset.');
  }
  const resolved = path.resolve(configPath);
  configCache.delete(resolved);

  const mkdirSync = customDeps.mkdirSync || fs.mkdirSync;
  const writeFileSync = customDeps.writeFileSync || fs.writeFileSync;
  const readFileSync = customDeps.readFileSync || fs.readFileSync;
  const renameSync = customDeps.renameSync || fs.renameSync;
  const rmSync = customDeps.rmSync || fs.rmSync;
  const existsSync = customDeps.existsSync || fs.existsSync;

  if (customDeps.reset === true) {
    if (existsSync(configPath)) {
      rmSync(configPath, { force: true });
    }
    configCache.delete(resolved);
    return { ok: true, reset: true, configPath, config: DEFAULT_GUARD_CONFIG };
  }

  let base = {};
  if (customDeps.replace !== true && existsSync(configPath)) {
    try {
      const existingRaw = readFileSync(configPath, 'utf8');
      const existingParsed = JSON.parse(String(existingRaw).replace(/^\uFEFF/, ''));
      if (existingParsed && typeof existingParsed === 'object' && !Array.isArray(existingParsed)) {
        base = existingParsed;
      }
    } catch {
      base = {};
    }
  }

  const mergedInput =
    patch && typeof patch === 'object' && !Array.isArray(patch) ? { ...base, ...patch } : base;
  const normalized = normalizeGuardConfig(mergedInput);
  const plain = {
    ...normalized,
    allowCommands: [...normalized.allowCommands],
  };
  const serialized = `${JSON.stringify(plain, null, 2)}\n`;
  mkdirSync(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  if (typeof renameSync === 'function' && !customDeps.writeFileSync) {
    try {
      writeFileSync(tmpPath, serialized, 'utf8');
      renameSync(tmpPath, configPath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore orphan temp cleanup failure
      }
      throw err;
    }
  } else {
    writeFileSync(configPath, serialized, 'utf8');
  }
  configCache.delete(resolved);
  return { ok: true, reset: false, configPath, config: normalized };
}
