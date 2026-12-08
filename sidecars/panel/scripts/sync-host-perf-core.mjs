#!/usr/bin/env node
/**
 * @fileoverview Deterministically syncs Plane B telemetry/remediation/lock core modules
 * and guard config helpers from the sibling `antigravity-perf-guard` repository into
 * `sidecars/panel/backend/host-perf-core/` so the fused `AGY-Monitor` release bundle
 * remains self-contained and zero-dependency.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PANEL_DIR = dirname(__dirname);
const REPO_ROOT = resolve(PANEL_DIR, '..', '..');
const DEFAULT_SOURCE_REPO = resolve(
  process.env.AGY_PERF_GUARD_REPO || join(REPO_ROOT, '..', 'antigravity-perf-guard')
);
const TARGET_ROOT = join(PANEL_DIR, 'backend', 'host-perf-core');

const SRC_SUBDIRS = Object.freeze([
  'monitor',
  'overhead',
  'ledger',
  'lock',
  'remediate',
]);

function copyMjsTree(srcDir, dstDir, copied) {
  if (!existsSync(srcDir)) {
    throw new Error(`Missing source directory: ${srcDir}`);
  }
  mkdirSync(dstDir, { recursive: true });
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyMjsTree(srcPath, dstPath, copied);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      copyFileSync(srcPath, dstPath);
      copied.push(dstPath);
    }
  }
}

function parseSourceArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--source' && argv[i + 1]) {
      return resolve(argv[i + 1]);
    }
    if (arg.startsWith('--source=')) {
      return resolve(arg.slice(9));
    }
  }
  return DEFAULT_SOURCE_REPO;
}

export function syncHostPerfCore(sourceRepo = DEFAULT_SOURCE_REPO, targetRoot = TARGET_ROOT) {
  const srcRoot = join(sourceRepo, 'src');
  const hookConfigSrc = join(sourceRepo, 'plugin', 'hooks', 'config.mjs');
  if (!existsSync(srcRoot) || !statSync(srcRoot).isDirectory()) {
    throw new Error(`Source repo missing src/: ${srcRoot}`);
  }
  if (!existsSync(hookConfigSrc) || !statSync(hookConfigSrc).isFile()) {
    throw new Error(`Source repo missing plugin/hooks/config.mjs: ${hookConfigSrc}`);
  }

  rmSync(targetRoot, { recursive: true, force: true });
  mkdirSync(targetRoot, { recursive: true });

  const copied = [];
  for (const subdir of SRC_SUBDIRS) {
    copyMjsTree(join(srcRoot, subdir), join(targetRoot, subdir), copied);
  }

  const hooksDir = join(targetRoot, 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const hookConfigDst = join(hooksDir, 'config.mjs');
  copyFileSync(hookConfigSrc, hookConfigDst);
  copied.push(hookConfigDst);

  return { sourceRepo, targetRoot, fileCount: copied.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sourceRepo = parseSourceArg(process.argv.slice(2));
  const res = syncHostPerfCore(sourceRepo);
  console.log(`Synced ${res.fileCount} host-perf-core files into ${res.targetRoot}`);
}
