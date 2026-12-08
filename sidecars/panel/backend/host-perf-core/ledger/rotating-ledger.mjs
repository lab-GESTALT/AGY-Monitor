import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ARCHIVES = 5;

function safeStatSize(targetPath) {
  try {
    return fs.statSync(targetPath).size;
  } catch {
    return 0;
  }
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

export function createRotatingLedger({
  filePath,
  maxBytes = DEFAULT_MAX_BYTES,
  maxArchives = DEFAULT_MAX_ARCHIVES,
  compress = true,
} = {}) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('createRotatingLedger requires a non-empty filePath');
  }

  const effectiveMaxBytes = Math.max(1, Math.floor(maxBytes));
  const effectiveMaxArchives = Math.max(0, Math.floor(maxArchives));
  const ext = compress ? '.gz' : '';

  function archivePath(index, gz = compress) {
    return `${filePath}.${index}${gz ? '.gz' : ''}`;
  }

  function listArchivePathsOldestFirst() {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    if (!fs.existsSync(dir)) return [];
    const found = [];
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const prefix = `${base}.`;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
      const suffix = entry.name.slice(prefix.length);
      const match = /^(\d+)(\.gz)?$/.exec(suffix);
      if (!match) continue;
      found.push({
        index: Number(match[1]),
        compressed: Boolean(match[2]),
        fullPath: path.join(dir, entry.name),
      });
    }
    found.sort((a, b) => b.index - a.index);
    return found;
  }

  function rotateActiveFile() {
    let pruned = 0;
    if (effectiveMaxArchives === 0) {
      if (safeUnlink(filePath)) pruned += 1;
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

    const firstArchive = `${filePath}.1${ext}`;
    if (compress) {
      const raw = fs.readFileSync(filePath);
      const compressed = zlib.gzipSync(raw);
      fs.writeFileSync(firstArchive, compressed);
      safeUnlink(filePath);
    } else {
      fs.renameSync(filePath, firstArchive);
    }

    return { rotated: true, pruned };
  }

  function append(record) {
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    let rotated = false;
    let pruned = 0;
    const currentSize = fs.existsSync(filePath) ? safeStatSize(filePath) : 0;

    if (currentSize > 0 && currentSize + lineBytes > effectiveMaxBytes) {
      const res = rotateActiveFile();
      rotated = res.rotated;
      pruned = res.pruned;
    }

    fs.appendFileSync(filePath, line, 'utf8');
    const bytes = safeStatSize(filePath);
    return { path: filePath, bytes, rotated, pruned };
  }

  function readRecords({ limit } = {}) {
    const files = listArchivePathsOldestFirst();
    if (fs.existsSync(filePath)) {
      files.push({ index: 0, compressed: false, fullPath: filePath });
    }

    const records = [];
    let corruptLines = 0;
    let totalBytes = 0;
    let filesRead = 0;

    for (const item of files) {
      let text;
      try {
        const raw = fs.readFileSync(item.fullPath);
        totalBytes += raw.length;
        text = item.compressed ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
        filesRead += 1;
      } catch {
        corruptLines += 1;
        continue;
      }

      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          records.push(JSON.parse(trimmed));
        } catch {
          corruptLines += 1;
        }
      }
    }

    const sliced =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? records.slice(-Math.floor(limit))
        : records;

    return {
      records: sliced,
      corruptLines,
      filesRead,
      totalBytes,
    };
  }

  function stats() {
    const activeBytes = fs.existsSync(filePath) ? safeStatSize(filePath) : 0;
    const archives = listArchivePathsOldestFirst();
    let archiveBytes = 0;
    for (const item of archives) {
      archiveBytes += safeStatSize(item.fullPath);
    }
    return {
      filePath,
      activeBytes,
      archiveCount: archives.length,
      totalBytes: activeBytes + archiveBytes,
      maxBytes: effectiveMaxBytes,
      maxArchives: effectiveMaxArchives,
    };
  }

  return { append, readRecords, stats };
}
