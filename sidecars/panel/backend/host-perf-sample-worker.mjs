/**
 * @fileoverview Short-lived Worker thread for non-blocking host telemetry sampling.
 *
 * Isolates PowerShell / nvidia-smi subprocess execution away from `sidecar-worker.mjs`
 * so AGY Monitor's 2-second LLM telemetry loop is never stalled during host auto-refresh.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { collectHostSnapshot } from './host-perf-core/monitor/host-collector.mjs';

try {
  const { sampleSec, homeDir, repoRoot, platform } = workerData || {};
  const snapshot = collectHostSnapshot({
    sampleSec,
    homeDir,
    repoRoot,
    platform,
  });
  parentPort?.postMessage({ ok: true, snapshot });
} catch (err) {
  parentPort?.postMessage({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  });
}
