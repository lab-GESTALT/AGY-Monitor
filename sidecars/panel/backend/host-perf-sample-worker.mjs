/**
 * @fileoverview Short-lived Worker thread for non-blocking host telemetry sampling.
 *
 * Isolates PowerShell / nvidia-smi subprocess execution away from `sidecar-worker.mjs`
 * so AGY Monitor's 2-second LLM telemetry loop is never stalled during host auto-refresh.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { collectHostSnapshot } from './host-perf-core/monitor/host-collector.mjs';
import {
  applyControlledRemediation,
  reapOrphanHeadlessBrowsers,
} from './host-perf-core/remediate/fixer.mjs';
import { cleanAntigravityCache } from './host-perf-core/remediate/cache-cleaner.mjs';

try {
  const payload = workerData || {};
  const task = String(payload.task || 'snapshot');
  if (task === 'snapshot') {
    const snapshot = collectHostSnapshot({
      sampleSec: payload.sampleSec,
      homeDir: payload.homeDir,
      repoRoot: payload.repoRoot,
      platform: payload.platform,
    });
    parentPort?.postMessage({ ok: true, result: snapshot, snapshot });
  } else if (task === 'fix-preview') {
    const result = applyControlledRemediation({
      repoRoot: payload.repoRoot,
      homeDir: payload.homeDir,
      lockDir: payload.lockDir,
      magpieMaxMb: payload.magpieMaxMb,
      dryRun: true,
      confirmKillBrowsers: false,
      platform: payload.platform,
    });
    parentPort?.postMessage({ ok: true, result });
  } else if (task === 'fix-apply') {
    const result = applyControlledRemediation({
      repoRoot: payload.repoRoot,
      homeDir: payload.homeDir,
      lockDir: payload.lockDir,
      magpieMaxMb: payload.magpieMaxMb,
      dryRun: false,
      confirmKillBrowsers: Boolean(payload.confirmKillBrowsers),
      platform: payload.platform,
    });
    parentPort?.postMessage({ ok: true, result });
  } else if (task === 'cache-preview') {
    const result = cleanAntigravityCache({
      homeDir: payload.homeDir,
      userDataDir: null,
      dryRun: true,
      platform: payload.platform,
    });
    parentPort?.postMessage({ ok: true, result });
  } else if (task === 'kill-orphan-browsers') {
    const result = reapOrphanHeadlessBrowsers({
      dryRun: false,
      confirmKill: true,
      platform: payload.platform,
      homeDir: payload.homeDir,
    });
    parentPort?.postMessage({ ok: true, result });
  } else {
    parentPort?.postMessage({ ok: false, error: `Unsupported host perf worker task: ${task}` });
  }
} catch (err) {
  parentPort?.postMessage({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  });
}
