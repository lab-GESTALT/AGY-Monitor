/**
 * @fileoverview Persistent / one-shot Worker thread for non-blocking host telemetry sampling.
 *
 * Isolates PowerShell / nvidia-smi subprocess execution away from `sidecar-worker.mjs`
 * so AGY Monitor's 2-second LLM telemetry loop is never stalled during host auto-refresh.
 * In pooled mode (no initial `workerData.task`), stays resident across requests using
 * message-id multiplexing to avoid ~150-300ms V8 isolate cold-start per poll.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { collectHostSnapshot } from './host-perf-core/monitor/host-collector.mjs';
import {
  applyControlledRemediation,
  cleanStaleTaskLogs,
  reapOrphanHeadlessBrowsers,
} from './host-perf-core/remediate/fixer.mjs';
import { cleanAntigravityCache } from './host-perf-core/remediate/cache-cleaner.mjs';

function executeWorkerTask(rawPayload = {}) {
  const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const task = String(payload.task || 'snapshot');
  if (task === 'ping') {
    return { pong: true };
  }
  if (task === 'snapshot') {
    return collectHostSnapshot({
      sampleSec: payload.sampleSec,
      homeDir: payload.homeDir,
      repoRoot: payload.repoRoot,
      platform: payload.platform,
    });
  }
  if (task === 'fix-preview') {
    return applyControlledRemediation({
      repoRoot: payload.repoRoot,
      homeDir: payload.homeDir,
      lockDir: payload.lockDir,
      magpieMaxMb: payload.magpieMaxMb,
      dryRun: true,
      confirmKillBrowsers: false,
      platform: payload.platform,
    });
  }
  if (task === 'fix-apply') {
    return applyControlledRemediation({
      repoRoot: payload.repoRoot,
      homeDir: payload.homeDir,
      lockDir: payload.lockDir,
      magpieMaxMb: payload.magpieMaxMb,
      dryRun: false,
      confirmKillBrowsers: Boolean(payload.confirmKillBrowsers),
      platform: payload.platform,
    });
  }
  if (task === 'cache-preview') {
    return cleanAntigravityCache({
      homeDir: payload.homeDir,
      userDataDir: null,
      dryRun: true,
      platform: payload.platform,
    });
  }
  if (task === 'kill-orphan-browsers') {
    return reapOrphanHeadlessBrowsers({
      dryRun: false,
      confirmKill: true,
      platform: payload.platform,
      homeDir: payload.homeDir,
    });
  }
  if (task === 'audit-task-logs') {
    return cleanStaleTaskLogs({
      homeDir: payload.homeDir,
      dryRun: true,
      confirmClean: false,
      minMb: payload.minMb,
      minAgeHours: payload.minAgeHours,
      excludeConversationIds: payload.excludeConversationIds,
    });
  }
  if (task === 'clean-stale-task-logs') {
    return cleanStaleTaskLogs({
      homeDir: payload.homeDir,
      dryRun: false,
      confirmClean: true,
      minMb: payload.minMb,
      minAgeHours: payload.minAgeHours,
      excludeConversationIds: payload.excludeConversationIds,
    });
  }
  throw new Error(`Unsupported host perf worker task: ${task}`);
}

if (workerData && typeof workerData === 'object' && workerData.task) {
  try {
    const result = executeWorkerTask(workerData);
    const task = String(workerData.task || 'snapshot');
    parentPort?.postMessage({
      ok: true,
      result,
      ...(task === 'snapshot' ? { snapshot: result } : {}),
    });
  } catch (err) {
    parentPort?.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
} else if (parentPort) {
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'shutdown') {
      parentPort.close();
      return;
    }
    const id = msg.id;
    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : msg;
    const task = String(payload.task || 'snapshot');
    try {
      const result = executeWorkerTask(payload);
      parentPort.postMessage({
        id,
        ok: true,
        result,
        ...(task === 'snapshot' ? { snapshot: result } : {}),
      });
    } catch (err) {
      parentPort.postMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
