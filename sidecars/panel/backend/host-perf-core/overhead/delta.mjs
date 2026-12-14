import { round1 } from '../monitor/schema.mjs';

const SUBAGENT_CURVE_WINDOW = 20;
const processIndexCache = new WeakMap();
const snapshotDeltaCache = new WeakMap();

function unwrapSnapshot(record) {
  return record?.snapshot ? record.snapshot : record;
}

function parseIsoTimestampMs(ts) {
  if (typeof ts !== 'string' || ts.length === 0) return 0;
  const len = ts.length;
  if (
    (len === 24 || len === 20) &&
    ts.charCodeAt(4) === 45 &&
    ts.charCodeAt(7) === 45 &&
    ts.charCodeAt(10) === 84 &&
    ts.charCodeAt(13) === 58 &&
    ts.charCodeAt(16) === 58 &&
    ts.charCodeAt(len - 1) === 90 &&
    (len === 20 || ts.charCodeAt(19) === 46)
  ) {
    const y =
      (ts.charCodeAt(0) - 48) * 1000 +
      (ts.charCodeAt(1) - 48) * 100 +
      (ts.charCodeAt(2) - 48) * 10 +
      (ts.charCodeAt(3) - 48);
    const m = (ts.charCodeAt(5) - 48) * 10 + (ts.charCodeAt(6) - 48) - 1;
    const d = (ts.charCodeAt(8) - 48) * 10 + (ts.charCodeAt(9) - 48);
    const hh = (ts.charCodeAt(11) - 48) * 10 + (ts.charCodeAt(12) - 48);
    const mm = (ts.charCodeAt(14) - 48) * 10 + (ts.charCodeAt(15) - 48);
    const ss = (ts.charCodeAt(17) - 48) * 10 + (ts.charCodeAt(18) - 48);
    const ms =
      len === 24
        ? (ts.charCodeAt(20) - 48) * 100 + (ts.charCodeAt(21) - 48) * 10 + (ts.charCodeAt(22) - 48)
        : 0;
    if (
      y >= 0 &&
      m >= 0 &&
      m <= 11 &&
      d >= 1 &&
      d <= 31 &&
      hh >= 0 &&
      hh <= 23 &&
      mm >= 0 &&
      mm <= 59 &&
      ss >= 0 &&
      ss <= 59 &&
      ms >= 0 &&
      ms <= 999
    ) {
      return Date.UTC(y, m, d, hh, mm, ss, ms);
    }
  }
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function indexProcesses(snapshot) {
  if (snapshot && typeof snapshot === 'object' && Object.isFrozen(snapshot)) {
    const cached = processIndexCache.get(snapshot);
    if (cached) return cached;
  }
  const map = new Map();
  const lists = [snapshot?.watched, snapshot?.topCpu, snapshot?.topRam, snapshot?.topWrite];
  for (let l = 0; l < lists.length; l += 1) {
    const list = lists[l];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i += 1) {
      const p = list[i];
      if (!p || typeof p.pid !== 'number') continue;
      const key = `${p.pid}:${String(p.name || '').toLowerCase()}`;
      if (!map.has(key)) {
        map.set(key, p);
      }
    }
  }
  if (snapshot && typeof snapshot === 'object' && Object.isFrozen(snapshot)) {
    processIndexCache.set(snapshot, map);
  }
  return map;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function computeSnapshotDelta(prevRecord, currRecord, precomputed = null) {
  const prev = unwrapSnapshot(prevRecord);
  const curr = unwrapSnapshot(currRecord);

  const canMemoize =
    !precomputed &&
    prev &&
    curr &&
    typeof prev === 'object' &&
    typeof curr === 'object' &&
    Object.isFrozen(prev) &&
    Object.isFrozen(curr);
  if (canMemoize) {
    const inner = snapshotDeltaCache.get(prev);
    const cached = inner?.get(curr);
    if (cached) {
      return {
        fromAt: cached.fromAt,
        toAt: cached.toAt,
        deltaSec: cached.deltaSec,
        host: { ...cached.host },
        processes: cached.processes.slice(),
      };
    }
  }

  const prevMs = parseIsoTimestampMs(prev?.capturedAt || '');
  const currMs = parseIsoTimestampMs(curr?.capturedAt || '');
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
  const prevTaskLogsMb = num(prev?.filesystem?.brain?.taskLogs?.totalMb);
  const currTaskLogsMb = num(curr?.filesystem?.brain?.taskLogs?.totalMb);
  const prevMagpieMb = num(prev?.filesystem?.magpie?.usageJsonlMb);
  const currMagpieMb = num(curr?.filesystem?.magpie?.usageJsonlMb);
  const prevCodexMb =
    num(prev?.filesystem?.codex?.threadHistoryMb) + num(prev?.filesystem?.codex?.logsDbMb);
  const currCodexMb =
    num(curr?.filesystem?.codex?.threadHistoryMb) + num(curr?.filesystem?.codex?.logsDbMb);

  const prevMap = precomputed?.prevMap || indexProcesses(prev);
  const currMap = precomputed?.currMap || indexProcesses(curr);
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

  const result = {
    fromAt: prev?.capturedAt || null,
    toAt: curr?.capturedAt || null,
    deltaSec,
    host: {
      deltaFreeRamMb: round1(currFree - prevFree),
      deltaUsedRamMb: round1(currUsed - prevUsed),
      deltaVramMb,
      deltaGpuUtilPct,
      deltaBrainConvMb: round1(currBrainMb - prevBrainMb),
      deltaTaskLogsMb: round1(currTaskLogsMb - prevTaskLogsMb),
      deltaMagpieUsageMb: round1(currMagpieMb - prevMagpieMb),
      deltaCodexDbMb: round1(currCodexMb - prevCodexMb),
    },
    processes,
  };

  if (canMemoize) {
    let inner = snapshotDeltaCache.get(prev);
    if (!inner) {
      inner = new WeakMap();
      snapshotDeltaCache.set(prev, inner);
    }
    inner.set(curr, result);
  }

  return result;
}

export function createSessionCurvesAccumulator(sourceRecords = null) {
  const byConv = new Map();
  let lastConvId = null;
  let lastBucket = null;
  let lastTsStr = '';
  let lastTsMs = 0;
  let hasUnsortedBucket = false;

  function ingest(rec) {
    const convId = rec?.conversationId;
    if (!convId || typeof convId !== 'string') return;
    let bucket;
    if (convId === lastConvId) {
      bucket = lastBucket;
    } else {
      bucket = byConv.get(convId);
      if (!bucket) {
        bucket = {
          conversationId: convId,
          invCount: 0,
          firstInvNum: 0,
          firstBytes: 0,
          lastTsMs: -Infinity,
          lastInvNum: -Infinity,
          lastBytes: 0,
          isSorted: true,
          strictlyMonotonic: true,
          subagentPoints: [],
          subagentPointHead: 0,
          subagentMaxPoint: 0,
          subagentCalls: 0,
        };
        byConv.set(convId, bucket);
      }
      lastConvId = convId;
      lastBucket = bucket;
    }

    if (
      rec.event === 'PreInvocation' &&
      typeof rec.transcriptBytes === 'number' &&
      typeof rec.invocationNum === 'number'
    ) {
      const tsStr = typeof rec.ts === 'string' ? rec.ts : '';
      let tsMs;
      if (tsStr === lastTsStr) {
        tsMs = lastTsMs;
      } else {
        tsMs = parseIsoTimestampMs(tsStr);
        lastTsStr = tsStr;
        lastTsMs = tsMs;
      }

      const invNum = rec.invocationNum;
      const bytes = rec.transcriptBytes;
      if (bucket.invCount === 0) {
        bucket.firstInvNum = invNum;
        bucket.firstBytes = bytes;
      } else {
        if (tsMs < bucket.lastTsMs || (tsMs === bucket.lastTsMs && invNum < bucket.lastInvNum)) {
          bucket.isSorted = false;
          hasUnsortedBucket = true;
        } else if (invNum <= bucket.lastInvNum) {
          bucket.strictlyMonotonic = false;
        }
      }
      bucket.lastTsMs = tsMs;
      bucket.lastInvNum = invNum;
      bucket.lastBytes = bytes;
      bucket.invCount += 1;
    }

    if (rec.event === 'PreToolUse' && rec.tool === 'invoke_subagent') {
      bucket.subagentCalls += 1;
      if (typeof rec.subagentCount === 'number') {
        if (rec.subagentCount > bucket.subagentMaxPoint) {
          bucket.subagentMaxPoint = rec.subagentCount;
        }
        const pt = { ts: rec.ts || null, count: rec.subagentCount };
        if (bucket.subagentPoints.length < SUBAGENT_CURVE_WINDOW) {
          bucket.subagentPoints.push(pt);
        } else {
          bucket.subagentPoints[bucket.subagentPointHead] = pt;
          bucket.subagentPointHead = (bucket.subagentPointHead + 1) % SUBAGENT_CURVE_WINDOW;
        }
      }
    }
  }

  function resolveUnsortedInvocations() {
    if (!hasUnsortedBucket || !Array.isArray(sourceRecords)) return null;
    const perConv = new Map();
    for (const bucket of byConv.values()) {
      if (!bucket.isSorted) {
        perConv.set(bucket.conversationId, []);
      }
    }
    for (let seq = 0; seq < sourceRecords.length; seq += 1) {
      const rec = sourceRecords[seq];
      const list = rec?.conversationId ? perConv.get(rec.conversationId) : null;
      if (
        list &&
        rec.event === 'PreInvocation' &&
        typeof rec.transcriptBytes === 'number' &&
        typeof rec.invocationNum === 'number'
      ) {
        list.push({
          tsMs: parseIsoTimestampMs(rec.ts || ''),
          seq,
          invocationNum: rec.invocationNum,
          transcriptBytes: rec.transcriptBytes,
        });
      }
    }
    return perConv;
  }

  function finalize() {
    const unsortedMap = resolveUnsortedInvocations();
    const conversations = [];
    let maxTranscriptKbPerTurn = 0;
    let maxSubagentCount = 0;

    for (const bucket of byConv.values()) {
      const count = bucket.invCount;
      let latestTranscriptBytes = 0;
      let deltaTurns = 0;
      let deltaBytes = 0;
      let transcriptKbPerTurn = 0;

      if (count > 0) {
        if (bucket.isSorted || !unsortedMap) {
          latestTranscriptBytes = bucket.lastBytes;
          if (count > 1) {
            deltaTurns = bucket.strictlyMonotonic
              ? bucket.lastInvNum - bucket.firstInvNum
              : count - 1;
            if (deltaTurns > 0) {
              deltaBytes = Math.max(0, bucket.lastBytes - bucket.firstBytes);
              transcriptKbPerTurn = round1(deltaBytes / 1024 / deltaTurns);
            }
          }
        } else {
          const list = unsortedMap.get(bucket.conversationId) || [];
          list.sort((a, b) => a.tsMs - b.tsMs || a.invocationNum - b.invocationNum || a.seq - b.seq);
          const firstInv = list[0];
          const latestInv = list[list.length - 1];
          latestTranscriptBytes = latestInv ? latestInv.transcriptBytes : 0;
          if (firstInv && latestInv && list.length > 1) {
            let monotonic = true;
            for (let i = 1; i < list.length; i += 1) {
              if (list[i].invocationNum <= list[i - 1].invocationNum) {
                monotonic = false;
                break;
              }
            }
            deltaTurns = monotonic ? latestInv.invocationNum - firstInv.invocationNum : list.length - 1;
            if (deltaTurns > 0) {
              deltaBytes = Math.max(0, latestInv.transcriptBytes - firstInv.transcriptBytes);
              transcriptKbPerTurn = round1(deltaBytes / 1024 / deltaTurns);
            }
          }
        }
      }

      const subagentPeak =
        bucket.subagentMaxPoint > bucket.subagentCalls ? bucket.subagentMaxPoint : bucket.subagentCalls;

      if (transcriptKbPerTurn > maxTranscriptKbPerTurn) {
        maxTranscriptKbPerTurn = transcriptKbPerTurn;
      }
      if (subagentPeak > maxSubagentCount) {
        maxSubagentCount = subagentPeak;
      }

      let subagentCurve;
      if (bucket.subagentPoints.length < SUBAGENT_CURVE_WINDOW || bucket.subagentPointHead === 0) {
        subagentCurve = bucket.subagentPoints;
      } else {
        subagentCurve = [
          ...bucket.subagentPoints.slice(bucket.subagentPointHead),
          ...bucket.subagentPoints.slice(0, bucket.subagentPointHead),
        ];
      }

      conversations.push({
        conversationId: bucket.conversationId,
        invocationSamples: count,
        latestTranscriptBytes,
        deltaTurns,
        deltaBytes,
        transcriptKbPerTurn,
        subagentCalls: bucket.subagentCalls,
        subagentPeak,
        subagentCurve,
      });
    }

    conversations.sort((a, b) => b.latestTranscriptBytes - a.latestTranscriptBytes);
    return {
      conversations,
      maxTranscriptKbPerTurn,
      maxSubagentCount,
    };
  }

  return { ingest, finalize };
}

export function computeSessionCurves(hookRecords = []) {
  const valid = Array.isArray(hookRecords) ? hookRecords : [];
  const acc = createSessionCurvesAccumulator(valid);
  for (let i = 0; i < valid.length; i += 1) {
    acc.ingest(valid[i]);
  }
  return acc.finalize();
}
