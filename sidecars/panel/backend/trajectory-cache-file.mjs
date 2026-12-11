import {
  closeSync, fstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writevSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

const MAX_TRACKED_CACHE_FILES = 16;
const lastWritesByPath = new Map();

function isSameFile(a, b) {
  return b.ino !== 0n && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function readReusableBytes(filePath, expected, expectedDigest) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const before = fstatSync(fd, { bigint: true });
    if (!isSameFile(before, expected) || before.ctimeNs !== expected.ctimeNs) return null;
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    if (
      !isSameFile(before, after) ||
      before.ctimeNs !== after.ctimeNs ||
      BigInt(bytes.length) !== after.size
    ) {
      return null;
    }
    const actualDigest = createHash('sha256').update(bytes).digest();
    return actualDigest.equals(expectedDigest) ? bytes : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// 只复用上次确认写入的步骤字节。扫描器用新数组替换变更步骤，每次仍重新序列化会话元数据。
export function writeTrajectoryCacheFile(filePath, data) {
  const previous = lastWritesByPath.get(filePath) || null;
  const bytes = previous ? readReusableBytes(filePath, previous.file, previous.digest) : null;
  const ranges = new WeakMap();
  const parts = [];
  let pendingStr = '{';
  let position = 0;

  function flushString() {
    if (!pendingStr) return;
    const buf = Buffer.from(pendingStr);
    parts.push(buf);
    position += buf.length;
    pendingStr = '';
  }

  function appendBuffer(buf) {
    flushString();
    parts.push(buf);
    position += buf.length;
  }

  let separator = '';
  for (const [id, entry] of Object.entries(data)) {
    const { steps, ...metadata } = entry;
    const header = JSON.stringify(metadata);
    pendingStr += `${separator}${JSON.stringify(id)}:${header.slice(0, -1)}${header === '{}' ? '' : ','}"steps":`;
    const range = bytes && previous.ranges.get(steps);
    if (range) {
      flushString();
      const start = position;
      appendBuffer(bytes.subarray(range.start, range.end));
      ranges.set(steps, { start, end: position });
    } else {
      if (pendingStr.length >= 4096) flushString();
      const prefixBytes = Buffer.byteLength(pendingStr);
      const stepsJson = JSON.stringify(steps);
      const start = position + prefixBytes;
      pendingStr += stepsJson;
      ranges.set(steps, { start, end: start + Buffer.byteLength(stepsJson) });
      if (pendingStr.length >= 8192) flushString();
    }
    pendingStr += '}';
    separator = ',';
  }
  pendingStr += '}';
  flushString();

  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  const hasher = createHash('sha256');
  for (let i = 0; i < parts.length; i++) hasher.update(parts[i]);
  const digest = hasher.digest();
  let renamed = false;
  try {
    const fd = openSync(temporaryPath, 'wx');
    try {
      // 按块写入，避免再复制一份完整缓存到连续缓冲区。
      const batchSize = 256;
      if (parts.length <= batchSize) {
        let length = 0;
        for (let i = 0; i < parts.length; i++) length += parts[i].length;
        if (writevSync(fd, parts) !== length) throw new Error('Incomplete cache write');
      } else {
        for (let i = 0; i < parts.length; i += batchSize) {
          const batch = parts.slice(i, i + batchSize);
          let length = 0;
          for (let j = 0; j < batch.length; j++) length += batch[j].length;
          if (writevSync(fd, batch) !== length) throw new Error('Incomplete cache write');
        }
      }
    } finally {
      closeSync(fd);
    }
    const written = statSync(temporaryPath, { bigint: true });
    renameSync(temporaryPath, filePath);
    renamed = true;
    const file = statSync(filePath, { bigint: true });
    lastWritesByPath.delete(filePath);
    if (isSameFile(written, file)) {
      if (lastWritesByPath.size >= MAX_TRACKED_CACHE_FILES) {
        const oldestPath = lastWritesByPath.keys().next().value;
        if (oldestPath !== undefined) lastWritesByPath.delete(oldestPath);
      }
      lastWritesByPath.set(filePath, { filePath, file, digest, ranges });
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temporaryPath); } catch {}
    }
  }
}
