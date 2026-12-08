import { round1 } from '../monitor/schema.mjs';

function unwrapSnapshot(record) {
  return record?.snapshot ? record.snapshot : record;
}

function indexProcesses(snapshot) {
  const map = new Map();
  for (const list of [snapshot?.watched || [], snapshot?.topCpu || [], snapshot?.topRam || []]) {
    for (const p of list) {
      if (!p || typeof p.pid !== 'number') continue;
      const key = `${p.pid}:${String(p.name || '').toLowerCase()}`;
      if (!map.has(key)) {
        map.set(key, p);
      }
    }
  }
  return map;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function computeSnapshotDelta(prevRecord, currRecord) {
  const prev = unwrapSnapshot(prevRecord);
  const curr = unwrapSnapshot(currRecord);

  const prevMs = Date.parse(prev?.capturedAt || '') || 0;
  const currMs = Date.parse(curr?.capturedAt || '') || 0;
  const deltaSec = currMs > prevMs ? round1((currMs - prevMs) / 1000) : 0;

  const prevFree = num(prev?.memory?.freeRamMb);
  const currFree = num(curr?.memory?.freeRamMb);
  const prevUsed = num(prev?.memory?.totalRamMb) - prevFree;
  const currUsed = num(curr?.memory?.totalRamMb) - currFree;

  const deltaVramMb =
    prev?.gpu && curr?.gpu ? round1(num(curr.gpu.usedVramMb) - num(prev.gpu.usedVramMb)) : null;
  const deltaGpuUtilPct =
    prev?.gpu && curr?.gpu ? round1(num(curr.gpu.utilPct) - num(prev.gpu.utilPct)) : null;

  const prevBrainMb = num(prev?.filesystem?.brain?.largestConversation?.sizeMb);
  const currBrainMb = num(curr?.filesystem?.brain?.largestConversation?.sizeMb);
  const prevMagpieMb = num(prev?.filesystem?.magpie?.usageJsonlMb);
  const currMagpieMb = num(curr?.filesystem?.magpie?.usageJsonlMb);
  const prevCodexMb =
    num(prev?.filesystem?.codex?.threadHistoryMb) + num(prev?.filesystem?.codex?.logsDbMb);
  const currCodexMb =
    num(curr?.filesystem?.codex?.threadHistoryMb) + num(curr?.filesystem?.codex?.logsDbMb);

  const prevMap = indexProcesses(prev);
  const currMap = indexProcesses(curr);
  const processes = [];

  for (const [key, currProc] of currMap.entries()) {
    const prevProc = prevMap.get(key);
    if (!prevProc) continue;

    const rawCpu = num(currProc.cpuSec) - num(prevProc.cpuSec);
    const rawRead = num(currProc.readMb) - num(prevProc.readMb);
    const rawWrite = num(currProc.writeMb) - num(prevProc.writeMb);
    const rawFaults = num(currProc.pageFaults) - num(prevProc.pageFaults);

    const restarted = rawCpu < 0 || rawRead < 0 || rawWrite < 0 || rawFaults < 0;
    const deltaCpuSec = restarted ? 0 : round1(rawCpu);
    const deltaReadMb = restarted ? 0 : round1(rawRead);
    const deltaWriteMb = restarted ? 0 : round1(rawWrite);
    const deltaPageFaults = restarted ? 0 : Math.round(rawFaults);

    processes.push({
      pid: currProc.pid,
      name: currProc.name,
      deltaCpuSec,
      deltaRamMb: round1(num(currProc.ramMb) - num(prevProc.ramMb)),
      deltaReadMb,
      deltaWriteMb,
      deltaIoMb: round1(deltaReadMb + deltaWriteMb),
      deltaPageFaults,
      deltaHandles: Math.round(num(currProc.handles) - num(prevProc.handles)),
      currRamMb: round1(num(currProc.ramMb)),
      restarted,
    });
  }

  return {
    fromAt: prev?.capturedAt || null,
    toAt: curr?.capturedAt || null,
    deltaSec,
    host: {
      deltaFreeRamMb: round1(currFree - prevFree),
      deltaUsedRamMb: round1(currUsed - prevUsed),
      deltaVramMb,
      deltaGpuUtilPct,
      deltaBrainConvMb: round1(currBrainMb - prevBrainMb),
      deltaMagpieUsageMb: round1(currMagpieMb - prevMagpieMb),
      deltaCodexDbMb: round1(currCodexMb - prevCodexMb),
    },
    processes,
  };
}

export function computeSessionCurves(hookRecords = []) {
  const byConv = new Map();

  for (let seq = 0; seq < hookRecords.length; seq += 1) {
    const rec = hookRecords[seq];
    const convId = rec?.conversationId;
    if (!convId || typeof convId !== 'string') continue;
    let bucket = byConv.get(convId);
    if (!bucket) {
      bucket = {
        conversationId: convId,
        invocations: [],
        subagentPoints: [],
        subagentCalls: 0,
      };
      byConv.set(convId, bucket);
    }

    if (
      rec.event === 'PreInvocation' &&
      typeof rec.transcriptBytes === 'number' &&
      typeof rec.invocationNum === 'number'
    ) {
      const parsedTs = Date.parse(rec.ts || '');
      bucket.invocations.push({
        ts: rec.ts || null,
        tsMs: Number.isFinite(parsedTs) ? parsedTs : 0,
        seq,
        invocationNum: rec.invocationNum,
        transcriptBytes: rec.transcriptBytes,
      });
    }

    if (rec.event === 'PreToolUse' && rec.tool === 'invoke_subagent') {
      bucket.subagentCalls += 1;
      if (typeof rec.subagentCount === 'number') {
        bucket.subagentPoints.push({
          ts: rec.ts || null,
          count: rec.subagentCount,
        });
      }
    }
  }

  const conversations = [];
  let maxTranscriptKbPerTurn = 0;
  let maxSubagentCount = 0;

  for (const bucket of byConv.values()) {
    bucket.invocations.sort((a, b) => a.tsMs - b.tsMs || a.invocationNum - b.invocationNum || a.seq - b.seq);
    const firstInv = bucket.invocations[0] || null;
    const latestInv = bucket.invocations[bucket.invocations.length - 1] || null;

    let transcriptKbPerTurn = 0;
    let deltaBytes = 0;
    let deltaTurns = 0;
    if (firstInv && latestInv && bucket.invocations.length > 1) {
      const strictlyMonotonic = bucket.invocations.every(
        (item, idx) => idx === 0 || item.invocationNum > bucket.invocations[idx - 1].invocationNum
      );
      deltaTurns = strictlyMonotonic
        ? latestInv.invocationNum - firstInv.invocationNum
        : bucket.invocations.length - 1;
      if (deltaTurns > 0) {
        deltaBytes = Math.max(0, latestInv.transcriptBytes - firstInv.transcriptBytes);
        transcriptKbPerTurn = round1(deltaBytes / 1024 / deltaTurns);
      }
    }

    const subagentPeak = bucket.subagentPoints.reduce(
      (max, item) => Math.max(max, item.count),
      bucket.subagentCalls
    );

    if (transcriptKbPerTurn > maxTranscriptKbPerTurn) {
      maxTranscriptKbPerTurn = transcriptKbPerTurn;
    }
    if (subagentPeak > maxSubagentCount) {
      maxSubagentCount = subagentPeak;
    }

    conversations.push({
      conversationId: bucket.conversationId,
      invocationSamples: bucket.invocations.length,
      latestTranscriptBytes: latestInv ? latestInv.transcriptBytes : 0,
      deltaTurns,
      deltaBytes,
      transcriptKbPerTurn,
      subagentCalls: bucket.subagentCalls,
      subagentPeak,
      subagentCurve: bucket.subagentPoints.slice(-20),
    });
  }

  conversations.sort((a, b) => b.latestTranscriptBytes - a.latestTranscriptBytes);
  return {
    conversations,
    maxTranscriptKbPerTurn,
    maxSubagentCount,
  };
}
