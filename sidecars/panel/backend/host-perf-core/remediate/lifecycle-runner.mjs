#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveLockDir } from '../lock/resource-lock.mjs';
import { runResourceLifecycle, formatLifecycleReport } from './lifecycle.mjs';

function resolveDefaultDataDir(explicitDir, env = process.env, homeDir = os.homedir()) {
  if (explicitDir && typeof explicitDir === 'string') {
    return path.resolve(explicitDir);
  }
  if (env?.AGY_PERF_DATA_DIR) {
    return path.resolve(env.AGY_PERF_DATA_DIR);
  }
  if (env?.PLUGIN_DATA) {
    return path.resolve(env.PLUGIN_DATA);
  }
  return path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'host-perf-guard');
}

function parseBoundedInt(raw, flagName, min, max) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected an integer between ${min} and ${max}.`);
  }
  return num;
}

export function parseRunnerArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    apply: false,
    dryRun: false,
    quiet: false,
    json: false,
    minAgeMinutes: 15,
    scratchMinAgeHours: 6,
    dataDir: null,
    lockDir: null,
    repoRoot: process.cwd(),
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--quiet') opts.quiet = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--min-age-min' || arg.startsWith('--min-age-min=')) {
      const raw = arg.includes('=') ? arg.slice('--min-age-min='.length) : args[++i];
      opts.minAgeMinutes = parseBoundedInt(raw, '--min-age-min', 0, 1440);
    } else if (arg === '--scratch-min-age-hours' || arg.startsWith('--scratch-min-age-hours=')) {
      const raw = arg.includes('=') ? arg.slice('--scratch-min-age-hours='.length) : args[++i];
      opts.scratchMinAgeHours = parseBoundedInt(raw, '--scratch-min-age-hours', 0, 720);
    } else if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const val = arg.includes('=') ? arg.slice('--data-dir='.length) : args[++i];
      if (!val) throw new Error('Missing value for --data-dir.');
      opts.dataDir = val;
    } else if (arg === '--lock-dir' || arg.startsWith('--lock-dir=')) {
      const val = arg.includes('=') ? arg.slice('--lock-dir='.length) : args[++i];
      if (!val) throw new Error('Missing value for --lock-dir.');
      opts.lockDir = val;
    } else if (arg === '--repo' || arg.startsWith('--repo=')) {
      const val = arg.includes('=') ? arg.slice('--repo='.length) : args[++i];
      if (!val) throw new Error('Missing value for --repo.');
      opts.repoRoot = path.resolve(val);
    } else {
      throw new Error(`Unknown option "${arg}".`);
    }
  }

  return opts;
}

export function runLifecycleRunner(argv, customDeps = {}) {
  const stdout = customDeps.stdout || ((text) => process.stdout.write(text));
  const stderr = customDeps.stderr || ((text) => process.stderr.write(text));
  const env = customDeps.env || process.env;
  const homeDir = customDeps.homeDir || os.homedir();

  let quiet = false;
  try {
    const opts = parseRunnerArgs(argv);
    quiet = opts.quiet;
    const dataDir = resolveDefaultDataDir(opts.dataDir, env, homeDir);
    const lockDir = resolveLockDir(opts.lockDir, env);

    const result = runResourceLifecycle({
      dryRun: opts.dryRun,
      apply: opts.apply,
      repoRoot: opts.repoRoot,
      homeDir,
      dataDir,
      lockDir,
      tempDir: customDeps.tempDir,
      extraScratchRoots: customDeps.extraScratchRoots,
      minAgeMinutes: opts.minAgeMinutes,
      scratchMinAgeHours: opts.scratchMinAgeHours,
      platform: customDeps.platform,
      nowMs: customDeps.nowMs,
      execFileSync: customDeps.execFileSync,
    });

    if (!quiet) {
      if (opts.json) {
        stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout(`${formatLifecycleReport(result)}\n`);
      }
    }
    return 0;
  } catch (err) {
    if (!quiet) {
      stderr(`[lifecycle-runner] ${err instanceof Error ? err.message : String(err)}\n`);
    }
    return 1;
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  process.exitCode = runLifecycleRunner(process.argv.slice(2));
}
