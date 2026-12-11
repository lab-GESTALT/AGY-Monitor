import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ARCHIVES = 5;
const MAX_LEDGER_CACHE_ENTRIES = 32;
const MAX_TAIL_CACHE_LIMITS = 8;

const ledgerCache = new Map();

const STAT_OPTS = { bigint: true, throwIfNoEntry: false };

function safeStatInfo(targetPath) {
  try {
    const st = fs.statSync(targetPath, STAT_OPTS);
    if (!st) return null;
    return { size: Number(st.size), mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino };
  } catch {
    return null;
  }
}

function sameStatInfo(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino;
}

function setLedgerCache(resolvedPath, entry) {
  if (ledgerCache.has(resolvedPath)) {
    ledgerCache.delete(resolvedPath);
  } else if (ledgerCache.size >= MAX_LEDGER_CACHE_ENTRIES) {
    const oldestKey = ledgerCache.keys().next().value;
    ledgerCache.delete(oldestKey);
  }
  ledgerCache.set(resolvedPath, entry);
}

function safeUnlink(targetPath) {
  try {
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function parseJsonlBufferForward(buf, outRecords) {
  let corrupt = 0;
  let pos = 0;
  const len = buf.length;
  while (pos < len) {
    let nl = buf.indexOf(10, pos);
    if (nl === -1) nl = len;
    const rawLine = buf.toString('utf8', pos, nl).trim();
    if (rawLine.length > 0) {
      try {
        outRecords.push(Object.freeze(JSON.parse(rawLine)));
      } catch {
        corrupt += 1;
      }
    }
    pos = nl + 1;
  }
  return corrupt;
}

function parseJsonlBufferReverse(buf, outRev, limit) {
  let corrupt = 0;
  let end = buf.length;
  while (end > 0 && outRev.length < limit) {
    const nl = buf.lastIndexOf(10, end - 1);
    const lineStart = nl >= 0 ? nl + 1 : 0;
    if (end > lineStart) {
      const rawLine = buf.toString('utf8', lineStart, end).trim();
      if (rawLine.length > 0) {
        try {
          outRev.push(Object.freeze(JSON.parse(rawLine)));
        } catch {
          corrupt += 1;
        }
      }
    }
    end = nl >= 0 ? nl : 0;
  }
  return corrupt;
}

function readTailJsonlFile(fullPath, fileSize, maxRecords) {
  const collectedRev = [];
  let corruptLines = 0;
  let bytesRead = 0;
  let fd;
  try {
    fd = fs.openSync(fullPath, 'r');
    let pos = fileSize;
    let tail = Buffer.alloc(0);
    const chunkSize = Math.min(fileSize, Math.max(8192, Math.min(65536, maxRecords * 1024)));
    const buf = Buffer.allocUnsafe(chunkSize);

    while (pos > 0 && collectedRev.length < maxRecords) {
      const toRead = Math.min(chunkSize, pos);
      pos -= toRead;
      const n = fs.readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      bytesRead += n;
      const chunkSlice = buf.subarray(0, n);
      const work = tail.length > 0 ? Buffer.concat([chunkSlice, tail]) : chunkSlice;

      let scanFrom = 0;
      if (pos > 0) {
        const firstNl = work.indexOf(10);
        if (firstNl === -1) {
          tail = Buffer.from(work);
          continue;
        }
        tail = Buffer.from(work.subarray(0, firstNl));
        scanFrom = firstNl + 1;
      } else {
        tail = Buffer.alloc(0);
      }

      let end = work.length;
      while (end > scanFrom && collectedRev.length < maxRecords) {
        const nl = work.lastIndexOf(10, end - 1);
        const lineStart = nl >= scanFrom ? nl + 1 : scanFrom;
        if (end > lineStart) {
          const rawLine = work.toString('utf8', lineStart, end).trim();
          if (rawLine.length > 0) {
            try {
              collectedRev.push(Object.freeze(JSON.parse(rawLine)));
            } catch {
              corruptLines += 1;
            }
          }
        }
        end = nl >= scanFrom ? nl : scanFrom;
      }
    }

    return { recordsRev: collectedRev, corruptLines, bytesRead, ok: true };
  } catch {
    return { recordsRev: [], corruptLines: 1, bytesRead, ok: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

export function createRotatingLedger({
  filePath,
  maxBytes = DEFAULT_MAX_BYTES,
  maxArchives = DEFAULT_MAX_ARCHIVES,
  compress = true,
} = {}) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('createRotatingLedger requires a non-empty filePath');
  }

  const resolvedPath = path.resolve(filePath);
  const dirPath = path.dirname(resolvedPath);
  const baseName = path.basename(resolvedPath);
  const effectiveMaxBytes = Math.max(1, Math.floor(maxBytes));
  const effectiveMaxArchives = Math.max(0, Math.floor(maxArchives));
  const ext = compress ? '.gz' : '';

  function archivePath(index, gz = compress) {
    return `${resolvedPath}.${index}${gz ? '.gz' : ''}`;
  }

  function getOrRefreshSnapshot() {
    const activeStat = safeStatInfo(resolvedPath);
    let entries = null;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      entries = null;
    }

    const prefix = `${baseName}.`;
    const archiveNames = [];
    if (entries) {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
        const suffix = entry.name.slice(prefix.length);
        const match = /^(\d+)(\.gz)?$/.exec(suffix);
        if (!match) continue;
        archiveNames.push({
          index: Number(match[1]),
          compressed: Boolean(match[2]),
          fullPath: path.join(dirPath, entry.name),
        });
      }
      archiveNames.sort((a, b) => b.index - a.index);
    }

    const existing = ledgerCache.get(resolvedPath);
    if (
      existing &&
      sameStatInfo(existing.activeStat, activeStat) &&
      existing.archives.length === archiveNames.length
    ) {
      let archivesValid = true;
      for (let i = 0; i < existing.archives.length; i += 1) {
        const arc = existing.archives[i];
        if (
          arc.fullPath !== archiveNames[i].fullPath ||
          !sameStatInfo(arc.stat, safeStatInfo(arc.fullPath))
        ) {
          archivesValid = false;
          break;
        }
      }
      if (archivesValid) {
        return existing;
      }
    }

    const archives = archiveNames.map((item) => ({
      ...item,
      stat: safeStatInfo(item.fullPath),
    }));
    const entry = {
      activeStat,
      archives,
      archiveBytes: archives.reduce((sum, a) => sum + (a.stat ? a.stat.size : 0), 0),
      fullRead: null,
      tailReads: new Map(),
    };
    setLedgerCache(resolvedPath, entry);
    return entry;
  }

  function rotateActiveFile() {
    let pruned = 0;
    if (effectiveMaxArchives === 0) {
      if (safeUnlink(resolvedPath)) pruned += 1;
      ledgerCache.delete(resolvedPath);
      return { rotated: true, pruned };
    }

    if (safeUnlink(archivePath(effectiveMaxArchives))) {
      pruned += 1;
    }

    for (let i = effectiveMaxArchives - 1; i >= 1; i -= 1) {
      const src = archivePath(i);
      const dst = archivePath(i + 1);
      if (fs.existsSync(src)) {
        fs.renameSync(src, dst);
      }
    }

    const firstArchive = `${resolvedPath}.1${ext}`;
    if (compress) {
      const raw = fs.readFileSync(resolvedPath);
      const compressed = zlib.gzipSync(raw);
      fs.writeFileSync(firstArchive, compressed);
      safeUnlink(resolvedPath);
    } else {
      fs.renameSync(resolvedPath, firstArchive);
    }

    ledgerCache.delete(resolvedPath);
    return { rotated: true, pruned };
  }

  function append(record) {
    ledgerCache.delete(resolvedPath);
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    fs.mkdirSync(dirPath, { recursive: true });

    let rotated = false;
    let pruned = 0;
    const preStat = safeStatInfo(resolvedPath);
    const currentSize = preStat ? preStat.size : 0;

    if (currentSize > 0 && currentSize + lineBytes > effectiveMaxBytes) {
      const res = rotateActiveFile();
      rotated = res.rotated;
      pruned = res.pruned;
    }

    fs.appendFileSync(resolvedPath, line, 'utf8');
    const postStat = safeStatInfo(resolvedPath);
    const bytes = postStat ? postStat.size : 0;
    ledgerCache.delete(resolvedPath);
    return { path: filePath, bytes, rotated, pruned };
  }

  function readRecords({ limit } = {}) {
    const snap = getOrRefreshSnapshot();
    const targetLimit =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;

    if (targetLimit === 0) {
      if (snap.fullRead) {
        return {
          records: snap.fullRead.records.slice(),
          corruptLines: snap.fullRead.corruptLines,
          filesRead: snap.fullRead.filesRead,
          totalBytes: snap.fullRead.totalBytes,
        };
      }

      const records = [];
      let corruptLines = 0;
      let totalBytes = 0;
      let filesRead = 0;

      const files = [...snap.archives];
      if (snap.activeStat) {
        files.push({ index: 0, compressed: false, fullPath: resolvedPath, stat: snap.activeStat });
      }

      for (const item of files) {
        let buf;
        try {
          const raw = fs.readFileSync(item.fullPath);
          totalBytes += raw.length;
          buf = item.compressed ? zlib.gunzipSync(raw) : raw;
          filesRead += 1;
        } catch {
          corruptLines += 1;
          continue;
        }
        corruptLines += parseJsonlBufferForward(buf, records);
      }

      snap.fullRead = { records, corruptLines, filesRead, totalBytes };
      return {
        records: records.slice(),
        corruptLines,
        filesRead,
        totalBytes,
      };
    }

    const cachedTail = snap.tailReads.get(targetLimit);
    if (cachedTail) {
      return {
        records: cachedTail.records.slice(),
        corruptLines: cachedTail.corruptLines,
        filesRead: cachedTail.filesRead,
        totalBytes: cachedTail.totalBytes,
      };
    }

    if (snap.fullRead) {
      const sliced = snap.fullRead.records.slice(-targetLimit);
      return {
        records: sliced,
        corruptLines: snap.fullRead.corruptLines,
        filesRead: snap.fullRead.filesRead,
        totalBytes: snap.fullRead.totalBytes,
      };
    }

    const recordsRev = [];
    let corruptLines = 0;
    let totalBytes = 0;
    let filesRead = 0;

    const newestFirst = [];
    if (snap.activeStat) {
      newestFirst.push({ index: 0, compressed: false, fullPath: resolvedPath, stat: snap.activeStat });
    }
    for (let i = snap.archives.length - 1; i >= 0; i -= 1) {
      newestFirst.push(snap.archives[i]);
    }

    for (const item of newestFirst) {
      if (recordsRev.length >= targetLimit) break;
      const needed = targetLimit - recordsRev.length;
      if (!item.compressed && item.stat && item.stat.size > 0) {
        const tailRes = readTailJsonlFile(item.fullPath, item.stat.size, needed);
        totalBytes += tailRes.bytesRead;
        corruptLines += tailRes.corruptLines;
        if (tailRes.ok) {
          filesRead += 1;
          for (let i = 0; i < tailRes.recordsRev.length; i += 1) {
            recordsRev.push(tailRes.recordsRev[i]);
          }
        }
      } else if (!item.compressed && item.stat && item.stat.size === 0) {
        filesRead += 1;
      } else {
        let buf;
        try {
          const raw = fs.readFileSync(item.fullPath);
          totalBytes += raw.length;
          buf = item.compressed ? zlib.gunzipSync(raw) : raw;
          filesRead += 1;
        } catch {
          corruptLines += 1;
          continue;
        }
        corruptLines += parseJsonlBufferReverse(buf, recordsRev, targetLimit);
      }
    }

    recordsRev.reverse();
    const tailResult = { records: recordsRev, corruptLines, filesRead, totalBytes };
    if (snap.tailReads.size >= MAX_TAIL_CACHE_LIMITS) {
      const oldestLimit = snap.tailReads.keys().next().value;
      snap.tailReads.delete(oldestLimit);
    }
    snap.tailReads.set(targetLimit, tailResult);
    return {
      records: recordsRev.slice(),
      corruptLines,
      filesRead,
      totalBytes,
    };
  }

  function stats() {
    const snap = getOrRefreshSnapshot();
    const activeBytes = snap.activeStat ? snap.activeStat.size : 0;
    return {
      filePath,
      activeBytes,
      archiveCount: snap.archives.length,
      totalBytes: activeBytes + snap.archiveBytes,
      maxBytes: effectiveMaxBytes,
      maxArchives: effectiveMaxArchives,
    };
  }

  return { append, readRecords, stats };
}
