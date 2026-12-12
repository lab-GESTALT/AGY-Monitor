/**
 * @fileoverview 零外部依赖的二进制 Protobuf Wire 跳读游标与 `prototext` 字符串反转义原语 (`proto-wire.mjs`)。
 *
 * 核心能力：
 * 1. 无需引入 `protobufjs`，以 `O(1)` 游标位移跳过大体积定长/变长/Group 载荷；
 * 2. 基于 `BigInt` 无损解码 64-bit Varint、`google.protobuf.Timestamp` 纳秒级时间戳与 `Duration`；
 * 3. 按原始 UTF-8 字节流无损反转义 `prototext` 的 `\ddd` 八进制、`\xHH` 十六进制与 `\uXXXX` 多字节字符。
 */

const protoUtf8Decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
const pwSmallBigInts = Array.from({ length: 128 }, (_, i) => BigInt(i));
const pwTwoDigits = Array.from({ length: 60 }, (_, i) => (i < 10 ? `0${i}` : String(i)));
let pwCachedDayNum = NaN;
let pwCachedDayStr = '';

function pwHexVal(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function pwFormatDayUtc(dayNum) {
  if (dayNum === pwCachedDayNum) return pwCachedDayStr;
  pwCachedDayNum = dayNum;
  pwCachedDayStr = new Date(dayNum * 86_400_000).toISOString().slice(0, 10);
  return pwCachedDayStr;
}

function pwFormatSubsecondNanos(nanos) {
  let digits = 9;
  let n = nanos;
  if (n % 1_000_000 === 0) {
    n /= 1_000_000;
    digits = 3;
  } else if (n % 1_000 === 0) {
    n /= 1_000;
    digits = 6;
  }
  while (n % 10 === 0) {
    n /= 10;
    digits -= 1;
  }
  const s = String(n);
  return s.length < digits ? s.padStart(digits, '0') : s;
}

function pwReadVarintU32(buf, state, limit) {
  let off = state.off;
  if (off >= limit) return 0;
  const b0 = buf[off++];
  if (b0 < 0x80) {
    state.off = off;
    return b0;
  }
  let res = b0 & 0x7f;
  if (off >= limit) {
    state.off = off;
    return res >>> 0;
  }
  const b1 = buf[off++];
  res |= (b1 & 0x7f) << 7;
  if (b1 < 0x80) {
    state.off = off;
    return res >>> 0;
  }
  if (off >= limit) {
    state.off = off;
    return res >>> 0;
  }
  const b2 = buf[off++];
  res |= (b2 & 0x7f) << 14;
  if (b2 < 0x80) {
    state.off = off;
    return res >>> 0;
  }
  if (off >= limit) {
    state.off = off;
    return res >>> 0;
  }
  const b3 = buf[off++];
  res |= (b3 & 0x7f) << 21;
  if (b3 < 0x80) {
    state.off = off;
    return res >>> 0;
  }
  if (off >= limit) {
    state.off = off;
    return res >>> 0;
  }
  const b4 = buf[off++];
  res |= (b4 & 0x0f) << 28;
  if (b4 >= 0x80) {
    let i = 5;
    while (i < 10 && off < limit && (buf[off++] & 0x80) !== 0) i++;
    while (off < limit && (buf[off - 1] & 0x80) !== 0) off++;
  }
  state.off = off;
  return res >>> 0;
}

function pwReadVarintU49OrMinus1(buf, state, limit) {
  const startOff = state.off;
  let off = startOff;
  if (off >= limit) return 0;
  const b0 = buf[off++];
  if (b0 < 0x80) {
    state.off = off;
    return b0;
  }
  let lo = b0 & 0x7f;
  if (off >= limit) { state.off = off; return lo; }
  const b1 = buf[off++];
  lo |= (b1 & 0x7f) << 7;
  if (b1 < 0x80) { state.off = off; return lo; }
  if (off >= limit) { state.off = off; return lo; }
  const b2 = buf[off++];
  lo |= (b2 & 0x7f) << 14;
  if (b2 < 0x80) { state.off = off; return lo; }
  if (off >= limit) { state.off = off; return lo; }
  const b3 = buf[off++];
  lo |= (b3 & 0x7f) << 21;
  if (b3 < 0x80) { state.off = off; return lo; }
  if (off >= limit) { state.off = off; return lo; }
  const b4 = buf[off++];
  let hi = b4 & 0x7f;
  if (b4 < 0x80) { state.off = off; return lo + hi * 268435456; }
  if (off >= limit) { state.off = off; return lo + hi * 268435456; }
  const b5 = buf[off++];
  hi |= (b5 & 0x7f) << 7;
  if (b5 < 0x80) { state.off = off; return lo + hi * 268435456; }
  if (off >= limit) { state.off = off; return lo + hi * 268435456; }
  const b6 = buf[off++];
  if (b6 < 0x80) {
    hi |= b6 << 14;
    state.off = off;
    return lo + hi * 268435456;
  }
  state.off = startOff;
  return -1;
}

/**
 * 解码 Protobuf Text Format (`prototext`) 字符串字面量，兼容 UTF-8 原文与 `\ddd` / `\xHH` 字节转义。
 *
 * @param {string} raw
 * @returns {string}
 */
export function unescapePbtxtString(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const firstSlash = raw.indexOf('\\');
  if (firstSlash === -1) return raw;
  const len = raw.length;
  const out = Buffer.allocUnsafe(Buffer.byteLength(raw, 'utf8') + 4);
  let pos = 0;
  let i = 0;
  if (firstSlash > 0) {
    pos += out.write(raw.slice(0, firstSlash), 0, 'utf8');
    i = firstSlash;
  }
  for (; i < len; i++) {
    const code = raw.charCodeAt(i);
    if (code !== 0x5c || i + 1 >= len) {
      if (code < 0x80) {
        out[pos++] = code;
        continue;
      }
      const nextEscape = raw.indexOf('\\', i + 1);
      const end = nextEscape === -1 ? len : nextEscape;
      pos += out.write(raw.slice(i, end), pos, 'utf8');
      i = end - 1;
      continue;
    }
    const nextCode = raw.charCodeAt(++i);
    if (nextCode >= 48 && nextCode <= 55) {
      let octVal = nextCode - 48;
      if (i + 1 < len) {
        const c1 = raw.charCodeAt(i + 1);
        if (c1 >= 48 && c1 <= 55) {
          octVal = (octVal << 3) | (c1 - 48);
          i++;
          if (i + 1 < len) {
            const c2 = raw.charCodeAt(i + 1);
            if (c2 >= 48 && c2 <= 55) {
              octVal = (octVal << 3) | (c2 - 48);
              i++;
            }
          }
        }
      }
      out[pos++] = octVal & 0xff;
    } else if ((nextCode === 120 || nextCode === 88) && i + 2 < len) {
      const h1 = pwHexVal(raw.charCodeAt(i + 1));
      const h2 = pwHexVal(raw.charCodeAt(i + 2));
      if (h1 >= 0 && h2 >= 0) {
        out[pos++] = (h1 << 4) | h2;
        i += 2;
      } else {
        out[pos++] = nextCode;
      }
    } else if (nextCode === 117 && i + 4 < len) {
      const h1 = pwHexVal(raw.charCodeAt(i + 1));
      const h2 = pwHexVal(raw.charCodeAt(i + 2));
      const h3 = pwHexVal(raw.charCodeAt(i + 3));
      const h4 = pwHexVal(raw.charCodeAt(i + 4));
      if (h1 >= 0 && h2 >= 0 && h3 >= 0 && h4 >= 0) {
        const cp = (h1 << 12) | (h2 << 8) | (h3 << 4) | h4;
        if (cp < 0x80) {
          out[pos++] = cp;
        } else if (cp < 0x800) {
          out[pos++] = 0xc0 | (cp >> 6);
          out[pos++] = 0x80 | (cp & 0x3f);
        } else {
          pos += out.write(String.fromCharCode(cp), pos, 'utf8');
        }
        i += 4;
      } else {
        out[pos++] = nextCode;
      }
    } else if (nextCode === 110) {
      out[pos++] = 0x0a;
    } else if (nextCode === 114) {
      out[pos++] = 0x0d;
    } else if (nextCode === 116) {
      out[pos++] = 0x09;
    } else if (nextCode < 0x80) {
      out[pos++] = nextCode;
    } else {
      pos += out.write(raw[i], pos, 'utf8');
    }
  }
  return out.toString('utf8', 0, pos);
}

export function toUint8Array(raw) {
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  return null;
}

export function decodeUtf8Slice(buf, start, end) {
  if (start >= end) return '';
  const len = end - start;
  if (len <= 64) {
    let ascii = true;
    for (let i = start; i < end; i++) {
      if (buf[i] >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      let s = '';
      for (let i = start; i < end; i++) s += String.fromCharCode(buf[i]);
      return s;
    }
  }
  if (protoUtf8Decoder) {
    return protoUtf8Decoder.decode(buf.subarray(start, end));
  }
  return Buffer.from(buf.buffer, buf.byteOffset + start, len).toString('utf8');
}

export function readProtoVarint(buf, state, limit = buf.length) {
  let off = state.off;
  if (off >= limit) return 0n;
  const b0 = buf[off++];
  if (b0 < 0x80) {
    state.off = off;
    return pwSmallBigInts[b0];
  }
  let fast = b0 & 0x7f;
  if (off < limit) {
    const b1 = buf[off++];
    fast |= (b1 & 0x7f) << 7;
    if (b1 < 0x80) {
      state.off = off;
      return BigInt(fast);
    }
    if (off < limit) {
      const b2 = buf[off++];
      fast |= (b2 & 0x7f) << 14;
      if (b2 < 0x80) {
        state.off = off;
        return BigInt(fast);
      }
      if (off < limit) {
        const b3 = buf[off++];
        fast |= (b3 & 0x7f) << 21;
        if (b3 < 0x80) {
          state.off = off;
          return BigInt(fast);
        }
      }
    }
  }
  let result = 0n;
  let shift = 0n;
  for (let i = 0; i < 10 && state.off < limit; i++) {
    const byte = buf[state.off++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return BigInt.asUintN(64, result);
    }
    shift += 7n;
  }
  while (state.off < limit && (buf[state.off++] & 0x80) !== 0) {
    // 安全排空超长 varint 延续字节
  }
  return BigInt.asUintN(64, result);
}

export function readSubEnd(buf, state, limit = buf.length) {
  const len = pwReadVarintU32(buf, state, limit);
  const next = state.off + len;
  return next < limit ? next : limit;
}

export function readProtoString(buf, state, limit = buf.length) {
  const end = readSubEnd(buf, state, limit);
  const str = decodeUtf8Slice(buf, state.off, end);
  state.off = end;
  return str;
}

export function skipProtoField(buf, state, wireType, limit = buf.length) {
  if (wireType === 0) {
    let off = state.off;
    while (off < limit) {
      if ((buf[off++] & 0x80) === 0) break;
    }
    state.off = off;
  } else if (wireType === 1) {
    const next = state.off + 8;
    state.off = next < limit ? next : limit;
  } else if (wireType === 2) {
    state.off = readSubEnd(buf, state, limit);
  } else if (wireType === 5) {
    const next = state.off + 4;
    state.off = next < limit ? next : limit;
  } else if (wireType === 3) {
    while (state.off < limit) {
      const innerTag = pwReadVarintU32(buf, state, limit);
      const innerWt = innerTag & 7;
      if (innerWt === 4) break;
      skipProtoField(buf, state, innerWt, limit);
    }
  } else if (wireType !== 4) {
    state.off = limit;
  }
}

export function decodeProtoTimestampSlice(buf, state, end) {
  let secondsNum = 0;
  let secondsBig = null;
  let nanosNum = 0;
  let nanosBig = null;
  while (state.off < end) {
    const tag = pwReadVarintU32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 0) {
      const fast = pwReadVarintU49OrMinus1(buf, state, end);
      if (fast >= 0) {
        secondsNum = fast;
        secondsBig = null;
      } else {
        secondsNum = 0;
        secondsBig = BigInt.asIntN(64, readProtoVarint(buf, state, end));
      }
    } else if (fn === 2 && wt === 0) {
      const fast = pwReadVarintU49OrMinus1(buf, state, end);
      if (fast >= 0 && fast <= 0x7fffffff) {
        nanosNum = fast;
        nanosBig = null;
      } else if (fast >= 0) {
        nanosNum = 0;
        nanosBig = BigInt.asIntN(32, BigInt(fast));
      } else {
        nanosNum = 0;
        nanosBig = BigInt.asIntN(32, readProtoVarint(buf, state, end));
      }
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  const sec = secondsBig !== null ? Number(secondsBig) : secondsNum;
  if (secondsBig !== null) {
    if (secondsBig <= 0n || secondsBig > 253402300799n) return '';
  } else if (sec <= 0 || sec > 253402300799) {
    return '';
  }
  const dayNum = Math.floor(sec / 86400);
  const secOfDay = sec - dayNum * 86400;
  const hh = (secOfDay / 3600) | 0;
  const rem = secOfDay - hh * 3600;
  const mm = (rem / 60) | 0;
  const ss = rem - mm * 60;
  const baseIso = `${pwFormatDayUtc(dayNum)}T${pwTwoDigits[hh]}:${pwTwoDigits[mm]}:${pwTwoDigits[ss]}`;
  const nan = nanosBig !== null ? Number(nanosBig) : nanosNum;
  if (nan > 0 && nan < 1_000_000_000) {
    return `${baseIso}.${pwFormatSubsecondNanos(nan)}Z`;
  }
  return `${baseIso}Z`;
}

export function decodeProtoDurationSlice(buf, state, end) {
  let secondsNum = 0;
  let secondsBig = null;
  let nanosNum = 0;
  let nanosBig = null;
  while (state.off < end) {
    const tag = pwReadVarintU32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 0) {
      const fast = pwReadVarintU49OrMinus1(buf, state, end);
      if (fast >= 0) {
        secondsNum = fast;
        secondsBig = null;
      } else {
        secondsNum = 0;
        secondsBig = BigInt.asIntN(64, readProtoVarint(buf, state, end));
      }
    } else if (fn === 2 && wt === 0) {
      const fast = pwReadVarintU49OrMinus1(buf, state, end);
      if (fast >= 0 && fast <= 0x7fffffff) {
        nanosNum = fast;
        nanosBig = null;
      } else if (fast >= 0) {
        nanosNum = 0;
        nanosBig = BigInt.asIntN(32, BigInt(fast));
      } else {
        nanosNum = 0;
        nanosBig = BigInt.asIntN(32, readProtoVarint(buf, state, end));
      }
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  if (
    secondsBig === null &&
    nanosBig === null &&
    secondsNum <= 9_000_000 &&
    nanosNum < 2_000_000_000
  ) {
    const totalNs = secondsNum * 1_000_000_000 + nanosNum;
    if (totalNs === 0) return '0s';
    const wholeSec = Math.floor(totalNs / 1_000_000_000);
    const remNs = totalNs - wholeSec * 1_000_000_000;
    if (remNs === 0) return `${wholeSec}s`;
    return `${wholeSec}.${pwFormatSubsecondNanos(remNs)}s`;
  }
  const secB = secondsBig !== null ? secondsBig : BigInt(secondsNum);
  const nanB = nanosBig !== null ? nanosBig : BigInt(nanosNum);
  const totalNs = secB * 1_000_000_000n + nanB;
  if (totalNs < 0n) return '';
  if (totalNs === 0n) return '0s';
  const wholeSec = totalNs / 1_000_000_000n;
  const remNs = Number(totalNs % 1_000_000_000n);
  if (remNs === 0) return `${wholeSec}s`;
  return `${wholeSec}.${pwFormatSubsecondNanos(remNs)}s`;
}

export function decodeProtoMapStringEntry(buf, state, end) {
  let key = '';
  let val = '';
  while (state.off < end) {
    const tag = pwReadVarintU32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      key = readProtoString(buf, state, end);
    } else if (fn === 2 && wt === 2) {
      val = readProtoString(buf, state, end);
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return [key, val];
}
