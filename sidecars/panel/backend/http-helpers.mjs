/**
 * @fileoverview 零业务状态依赖的静态资源读取与本机回环请求来源校验工具。
 *
 * 独立于 `./config.mjs` 与 `./api-actions.mjs`，使宿主入口 `main.mjs` 在生产环境下无需加载完整后端图谱与轨迹缓存。
 */

import { readFileSync, promises as fsPromises } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function resolveHttpHelperPanelDir() {
  const modDir = dirname(fileURLToPath(import.meta.url));
  return /[\\/]backend$/i.test(modDir) ? dirname(modDir) : modDir;
}

/**
 * 判断输入值是否为非数组普通对象（Plain Object）。
 *
 * @param {unknown} v
 * @returns {boolean}
 */
export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 异步读取 `sidecars/panel` 目录下的静态资源文件（兼容单元测试同步沙箱）。
 *
 * @param {string} relPath 相对路径
 * @returns {Promise<string>}
 */
export const readLocalAsync = async (relPath) => {
  const fullPath = join(resolveHttpHelperPanelDir(), relPath);
  if (typeof fsPromises !== 'undefined' && fsPromises?.readFile) {
    return fsPromises.readFile(fullPath, 'utf8');
  }
  return readFileSync(fullPath, 'utf8');
};

const STRICT_IPV4_OCTET = '(?:0|[1-9]\\d?|1\\d\\d|2[0-4]\\d|25[0-5])';
const STRICT_LOOPBACK_IPV4_RE = new RegExp(
  `^127\\.${STRICT_IPV4_OCTET}\\.${STRICT_IPV4_OCTET}\\.${STRICT_IPV4_OCTET}$`
);
const STRICT_RFC1918_IPV4_RE = new RegExp(
  `^(?:10\\.${STRICT_IPV4_OCTET}|172\\.(?:1[6-9]|2\\d|3[0-1])|192\\.168)\\.${STRICT_IPV4_OCTET}\\.${STRICT_IPV4_OCTET}$`
);

function getRequestHeaderValue(headers, lowerName) {
  if (!headers || typeof headers !== 'object') return '';
  if (Object.prototype.hasOwnProperty.call(headers, lowerName)) {
    const val = headers[lowerName];
    return Array.isArray(val) ? String(val[0] || '') : String(val || '');
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) {
      const val = headers[key];
      return Array.isArray(val) ? String(val[0] || '') : String(val || '');
    }
  }
  return '';
}

function hasRequestHeaderKey(headers, lowerName) {
  if (!headers || typeof headers !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(headers, lowerName)) return true;
  return Object.keys(headers).some((key) => key.toLowerCase() === lowerName);
}

function isIpv6LoopbackAddress(addr) {
  if (!addr || !addr.includes(':')) return false;
  const parts = addr.split('::');
  if (parts.length > 2) return false;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const total = left.length + right.length;
  if (parts.length === 1 ? total !== 8 : total >= 8) return false;
  const missing = parts.length === 2 ? 8 - total : 0;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return false;
    const val = Number.parseInt(groups[i], 16);
    if (i < 7 ? val !== 0 : val !== 1) return false;
  }
  return true;
}

function isValidTcpPortDigits(rawPort) {
  if (!rawPort) return true;
  if (!/^[1-9]\d{0,4}$/.test(rawPort)) return false;
  const num = Number(rawPort);
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

function extractMappedIpv4FromIpv6(addr) {
  if (!addr || !addr.includes(':')) return '';
  const dottedIdx = addr.lastIndexOf(':');
  if (dottedIdx >= 0 && addr.slice(dottedIdx + 1).includes('.')) {
    const ipv4Part = addr.slice(dottedIdx + 1);
    if (!STRICT_LOOPBACK_IPV4_RE.test(ipv4Part) && !STRICT_RFC1918_IPV4_RE.test(ipv4Part)) {
      return '';
    }
    const prefix = addr.slice(0, dottedIdx);
    const parts = prefix.split('::');
    if (parts.length > 2) return '';
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
    const total = left.length + right.length;
    if (parts.length === 1 ? total !== 6 : total >= 6) return '';
    const groups = [...left, ...Array(parts.length === 2 ? 6 - total : 0).fill('0'), ...right];
    if (groups.length !== 6) return '';
    for (let i = 0; i < 6; i += 1) {
      if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return '';
      const val = Number.parseInt(groups[i], 16);
      if (i < 5 ? val !== 0 : val !== 0xffff) return '';
    }
    return ipv4Part;
  }
  const parts = addr.split('::');
  if (parts.length > 2) return '';
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const total = left.length + right.length;
  if (parts.length === 1 ? total !== 8 : total >= 8) return '';
  const groups = [...left, ...Array(parts.length === 2 ? 8 - total : 0).fill('0'), ...right];
  if (groups.length !== 8) return '';
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return '';
  }
  for (let i = 0; i < 5; i += 1) {
    if (Number.parseInt(groups[i], 16) !== 0) return '';
  }
  if (Number.parseInt(groups[5], 16) !== 0xffff) return '';
  const hi = Number.parseInt(groups[6], 16);
  const lo = Number.parseInt(groups[7], 16);
  const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  return STRICT_LOOPBACK_IPV4_RE.test(dotted) || STRICT_RFC1918_IPV4_RE.test(dotted) ? dotted : '';
}

function normalizeNetworkHostToken(rawHost) {
  const clean = String(rawHost || '').trim().toLowerCase();
  if (!clean) return '';
  let candidate = clean;
  if (clean.startsWith('[') && clean.endsWith(']')) {
    const inner = clean.slice(1, -1);
    // 拒绝用方括号包裹裸 IPv4（如 [127.0.0.1]、[10.0.0.1]）
    if (!inner.includes(':')) return '';
    candidate = inner;
  }
  if (isIpv6LoopbackAddress(candidate)) {
    return '::1';
  }
  const mappedIpv4 = extractMappedIpv4FromIpv6(candidate);
  if (mappedIpv4) {
    return mappedIpv4;
  }
  if (candidate.includes(':')) {
    return '';
  }
  return candidate;
}

function parseHostHeaderToken(rawHost) {
  const clean = String(rawHost || '').trim().toLowerCase();
  if (!clean) return null;
  const m = clean.match(/^(\[[^\]]+\]|[^:\s]+)(?::(\d+))?$/);
  if (!m || !isValidTcpPortDigits(m[2])) return null;
  const host = normalizeNetworkHostToken(m[1]);
  if (!host) return null;
  return { host, port: m[2] || '' };
}

export function isLoopbackBindHost(host) {
  const normalized = normalizeNetworkHostToken(host);
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized === '::1') {
    return true;
  }
  return STRICT_LOOPBACK_IPV4_RE.test(normalized);
}

function isPrivateRfc1918Host(host) {
  const normalized = normalizeNetworkHostToken(host);
  return Boolean(normalized && STRICT_RFC1918_IPV4_RE.test(normalized));
}

function isPrivateOrLoopbackHost(host) {
  return isLoopbackBindHost(host) || isPrivateRfc1918Host(host);
}

/**
 * 校验内置 SidecarApp 请求是否来自受信宿主（兼容 Remote-SSH 跨端口回环隧道转发及同主机 RFC1918 直连），
 * 同时拦截跨主机局域网请求、外部域名、DNS Rebinding 以及非 JSON Content-Type 的简单跨源 POST。
 *
 * @param {object} req
 * @param {{ method?: string }} [options]
 * @returns {boolean}
 */
export function isTrustedSidecarRequest(req, { method = '' } = {}) {
  if (!req?.headers) return true;
  const hasHostHeader = hasRequestHeaderKey(req.headers, 'host');
  const rawHost = getRequestHeaderValue(req.headers, 'host').trim();
  const parsedHost = rawHost ? parseHostHeaderToken(rawHost) : null;
  if (hasHostHeader && (!parsedHost || !isPrivateOrLoopbackHost(parsedHost.host))) {
    return false;
  }

  const origin = getRequestHeaderValue(req.headers, 'origin').trim().toLowerCase();
  const secFetchSite = getRequestHeaderValue(req.headers, 'sec-fetch-site').trim().toLowerCase();
  const effectiveMethod = String(method || req.method || '').trim().toUpperCase();
  const isMutatingMethod =
    Boolean(effectiveMethod) &&
    effectiveMethod !== 'GET' &&
    effectiveMethod !== 'HEAD' &&
    effectiveMethod !== 'OPTIONS';

  // 对通过浏览器发起的写请求（携带 Origin/Sec-Fetch-Site 或显式 Content-Type）强制要求 application/json，
  // 确保任何跨端口回环/同主机私网页面都必须触发 CORS 预检（简单 POST 直接被拦截）；
  // 仅当无浏览器来源头且未传 Content-Type（如 sidecar_sdk 内部直调或无头测试请求）时兼容放行。
  if (isMutatingMethod) {
    const contentType = getRequestHeaderValue(req.headers, 'content-type').trim().toLowerCase();
    if (contentType) {
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
        return false;
      }
    } else if (origin || secFetchSite) {
      return false;
    }
  }

  if (origin) {
    if (
      /^vscode-webview:\/\/[a-z0-9._-]+$/.test(origin) ||
      /^vscode-file:\/\/vscode-app$/.test(origin)
    ) {
      return true;
    }
    const originMatch = origin.match(
      /^(https?):\/\/(\[[^\]]+\]|[^:/?#\s]+)(?::(\d+))?$/
    );
    if (!originMatch || !isValidTcpPortDigits(originMatch[3])) {
      return false;
    }
    const originHost = normalizeNetworkHostToken(originMatch[2]);
    if (!originHost) return false;
    if (isLoopbackBindHost(originHost)) {
      return true;
    }
    // 仅允许与当前请求 Host 同主机的 RFC1918 Origin（兼容内网直连跨端口/跨协议），
    // 阻止局域网内其他主机（如 192.168.1.99）跨主机访问本机或另一私网目标。
    if (isPrivateRfc1918Host(originHost)) {
      return Boolean(parsedHost && parsedHost.host === originHost);
    }
    return false;
  }
  if (secFetchSite === 'cross-site') {
    return false;
  }
  return true;
}

/**
 * 校验请求是否来自本机回环同端口地址或受信 Webview Origin，
 * 阻止跨端口本地服务（如本地其他端口的开发服务器）或跨站 DNS Rebinding 访问 API。
 *
 * @param {object} req
 * @returns {boolean}
 */
export function isLocalHostRequest(req) {
  if (!req?.headers) return true;
  const hasHostHeader = hasRequestHeaderKey(req.headers, 'host');
  const rawHost = getRequestHeaderValue(req.headers, 'host').trim();
  const parsedHost = rawHost ? parseHostHeaderToken(rawHost) : null;
  if (hasHostHeader && (!parsedHost || !isLoopbackBindHost(parsedHost.host))) {
    return false;
  }
  const origin = getRequestHeaderValue(req.headers, 'origin').trim().toLowerCase();
  if (origin && /^vscode-webview:\/\/[a-z0-9._-]+$/.test(origin)) {
    return true;
  }
  const secFetchSite = getRequestHeaderValue(req.headers, 'sec-fetch-site').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }
  if (origin) {
    const originMatch = origin.match(
      /^(https?):\/\/(\[[^\]]+\]|[^:/?#\s]+)(?::(\d+))?$/
    );
    if (!originMatch || !isValidTcpPortDigits(originMatch[3])) {
      return false;
    }
    const originHost = normalizeNetworkHostToken(originMatch[2]);
    if (!originHost || !isLoopbackBindHost(originHost)) {
      return false;
    }
    if (parsedHost) {
      const defaultPort = originMatch[1] === 'https' ? '443' : '80';
      const originPort = originMatch[3] || defaultPort;
      const hostPort = parsedHost.port || defaultPort;
      if (originPort !== hostPort) {
        return false;
      }
    }
  }
  return true;
}
