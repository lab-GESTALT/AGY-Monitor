/**
 * @fileoverview 双栖模式（Window Overlay）本地回环桥接服务与 CDP 多窗口自动挂载调度器。
 *
 * 职责边界：
 * 1. 在 Sidecar 进程内维护仅绑定 `127.0.0.1` 随机端口的受保护 HTTP 桥接端点，
 *    通过一次性 256-bit 随机令牌 (`X-Usage-Monitor-Token`)、严格 `Origin` 校验与 Private Network CORS 头，
 *    为主窗口 Shadow DOM 内的悬浮面板提供与辅助栏完全一致的 `/api/*` 遥测与控制接口；
 * 2. 周期性探测本机 `Antigravity/DevToolsActivePort`，发现所有打开的主聊天窗口（支持多窗口并存），
 *    按需将最新的 `styles.css` 与 `app.js` 热挂载至窗口顶栏，并在用户关闭双栖开关时立即清理卸载；
 * 3. 完全不触碰宿主 `app.asar` 文件，客户端升级或无调试端口时静默回退至右侧辅助栏。
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeTextFileAtomicSync } from './fs-atomic.mjs';
import {
  BRIDGE_API_PATHS,
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  WINDOW_BRIDGE_KEY,
  WINDOW_BRIDGE_ROUTE_KEY,
  WINDOW_OVERLAY_KEY,
  WINDOW_OVERLAY_METHODS,
} from '../shared/window-bridge-protocol.mjs';
import {
  DATA_DIR,
  computeRuntimeCodeVersion,
  loadJson,
  loadSettings,
  lsRuntimeEndpoint,
  normalizeWindowMountMode,
  saveJson,
} from './config.mjs';
import {
  ensureDesktopLaunchEntriesConfigured,
  resolveDesktopHostExecutable,
} from './desktop-launcher-config.mjs';
import {
  getRegisteredRemoteEndpoint,
  getRemoteEndpointTargetWsUrls,
  normalizeEndpointId,
  pruneStaleRemoteEndpoints,
  registerRemoteEndpoint,
  setRemoteWindowRpcInvoker,
} from './endpoint-registry.mjs';
import { getLocalHubPorts } from './ls-discovery.mjs';
import { isReadOnlyLsMethod } from './ls-rpc.mjs';
import { compareSemver } from './pricing-catalog.mjs';

const windowBridgeRef = `window[${JSON.stringify(WINDOW_BRIDGE_KEY)}]`;
const windowOverlayRef = `window[${JSON.stringify(WINDOW_OVERLAY_KEY)}]`;
const windowBridgeRouteKey = JSON.stringify(WINDOW_BRIDGE_ROUTE_KEY);
const windowBridgeEndpointKey = JSON.stringify(WINDOW_BRIDGE_ENDPOINT_KEY);
const overlayMethods = Object.fromEntries(
  Object.entries(WINDOW_OVERLAY_METHODS).map(([method, key]) => [method, JSON.stringify(key)])
);

const BRIDGE_MAX_BODY_BYTES = 64 * 1024;
// 8 MiB 原始导出文件经 Base64 (4/3x) 编码和 JSON 封装后约 10.7 MiB，预留 12 MiB 请求体上限
const BRIDGE_MAX_EXPORT_BODY_BYTES = 12 * 1024 * 1024;
const ALLOWED_BRIDGE_PATHS = new Set(BRIDGE_API_PATHS);
const CASCADE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDE_ROUTE_PROBE_MAX_TIMEOUT_MS = 1000;

function sanitizeRouteCascadeId(raw) {
  const id = String(raw || '').trim();
  return CASCADE_UUID_RE.test(id) ? id : '';
}

const WINDOW_VISIBLE_EXPR = `Boolean(
  (window.innerWidth === undefined || Number(window.innerWidth) > 80) &&
  (window.innerHeight === undefined || Number(window.innerHeight) > 80) &&
  !(typeof document !== 'undefined' && document?.hidden === true)
)`;

/**
 * 构建单一事实来源的页面内会话路由提取 IIFE 片段，供常规保活探测与 IDE 聊天 iframe 路由探测共用：
 * 优先解析 `/c/<uuid>`，其次在非隐藏且非零尺寸的 `conversation-view` 中按聚焦态、选中行交集及首个可见视图裁决。
 *
 * @returns {string}
 */
function buildDomRouteCascadeIdSnippet() {
  return `(() => {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const m = String(window.location?.pathname || '').match(/^\\/c\\/([0-9a-f-]{36})(?:\\/|$)/i);
    if (m && uuidRe.test(m[1])) return m[1];
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return '';
    const selectedRow = document.querySelector(
      '[data-testid^="conversation-row-"][data-selected="true"][data-cascade-id]'
    );
    const selectedRowId = String(selectedRow?.getAttribute?.('data-cascade-id') || '').trim();
    if (typeof document.querySelectorAll === 'function') {
      const views = document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]');
      const visibleIds = [];
      let focusedId = '';
      const activeEl = document.activeElement || null;
      for (const viewEl of views) {
        const cid = String(viewEl?.getAttribute?.('data-cascade-id') || '').trim();
        if (!uuidRe.test(cid)) continue;
        if (viewEl.hasAttribute?.('hidden')) continue;
        if (viewEl.getBoundingClientRect) {
          const r = viewEl.getBoundingClientRect();
          if (r.width <= 0 && r.height <= 0) continue;
        }
        visibleIds.push(cid);
        if (activeEl && viewEl.contains?.(activeEl)) {
          focusedId = cid;
        }
      }
      if (focusedId) return focusedId;
      if (
        selectedRowId &&
        uuidRe.test(selectedRowId) &&
        visibleIds.some((id) => id.toLowerCase() === selectedRowId.toLowerCase())
      ) {
        return selectedRowId;
      }
      if (visibleIds.length > 0) return visibleIds[0];
    }
    const singleView = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
    const singleViewId = String(singleView?.getAttribute?.('data-cascade-id') || '').trim();
    if (uuidRe.test(singleViewId)) return singleViewId;
    if (uuidRe.test(selectedRowId)) return selectedRowId;
    return '';
  })()`;
}

/**
 * 解析各操作系统下 Antigravity 2.0 与 Antigravity IDE 写入 `DevToolsActivePort` 的候选路径列表。
 * Linux 额外兼容全小写目录名、自定义 `XDG_CONFIG_HOME` 回退以及 Flatpak / Snap 一级容器配置目录。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [platform=process.platform]
 * @param {string} [homeDir=homedir()]
 * @param {{ readdirFn?: typeof readdirSync }|null} [fsOps=null]
 * @returns {string[]}
 */
export function resolveDevToolsPortCandidates(
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  fsOps = null
) {
  const explicitFile = String(env?.ANTIGRAVITY_DEVTOOLS_PORT_FILE || '').trim();
  if (explicitFile) {
    return [explicitFile];
  }
  const out = [];
  const seen = new Set();
  const pushUnique = (p) => {
    const clean = String(p || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  const portableRoot = String(env?.VSCODE_PORTABLE || '').trim();

  if (platform === 'win32') {
    const appData = env?.APPDATA || join(homeDir, 'AppData', 'Roaming');
    const localAppData = env?.LOCALAPPDATA || join(homeDir, 'AppData', 'Local');
    pushUnique(join(appData, 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(localAppData, 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(appData, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUnique(join(localAppData, 'Antigravity IDE', 'DevToolsActivePort'));
    if (portableRoot) {
      pushUnique(join(portableRoot, 'user-data', 'DevToolsActivePort'));
    }
    return out;
  }
  if (platform === 'darwin') {
    pushUnique(join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
    pushUnique(
      join(homeDir, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort')
    );
    pushUnique(join(homeDir, 'Library', 'Application Support', 'antigravity', 'DevToolsActivePort'));
    pushUnique(
      join(homeDir, 'Library', 'Application Support', 'antigravity-ide', 'DevToolsActivePort')
    );
    pushUnique(join(homeDir, '.config', 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(homeDir, '.config', 'Antigravity IDE', 'DevToolsActivePort'));
    if (portableRoot) {
      pushUnique(join(portableRoot, 'user-data', 'DevToolsActivePort'));
    }
    return out;
  }

  const defaultConfigHome = join(homeDir, '.config');
  const configHome = env?.XDG_CONFIG_HOME || defaultConfigHome;
  pushUnique(join(configHome, 'Antigravity', 'DevToolsActivePort'));
  pushUnique(join(configHome, 'Antigravity IDE', 'DevToolsActivePort'));
  pushUnique(join(configHome, 'antigravity', 'DevToolsActivePort'));
  pushUnique(join(configHome, 'antigravity-ide', 'DevToolsActivePort'));
  if (configHome !== defaultConfigHome) {
    pushUnique(join(defaultConfigHome, 'Antigravity', 'DevToolsActivePort'));
    pushUnique(join(defaultConfigHome, 'Antigravity IDE', 'DevToolsActivePort'));
    pushUnique(join(defaultConfigHome, 'antigravity', 'DevToolsActivePort'));
    pushUnique(join(defaultConfigHome, 'antigravity-ide', 'DevToolsActivePort'));
  }
  if (portableRoot) {
    pushUnique(join(portableRoot, 'user-data', 'DevToolsActivePort'));
  }

  const readdirFn = fsOps?.readdirFn || readdirSync;
  const flatpakRoot = join(homeDir, '.var', 'app');
  try {
    for (const rawEntry of readdirFn(flatpakRoot) || []) {
      const appId = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.name || '');
      if (!appId || !/antigravity/i.test(appId)) continue;
      pushUnique(join(flatpakRoot, appId, 'config', 'Antigravity', 'DevToolsActivePort'));
      pushUnique(join(flatpakRoot, appId, 'config', 'antigravity', 'DevToolsActivePort'));
      pushUnique(join(flatpakRoot, appId, 'config', 'Antigravity IDE', 'DevToolsActivePort'));
    }
  } catch {
    // 宿主机未安装 Flatpak 或目录不可读时静默忽略
  }

  const snapRoot = join(homeDir, 'snap');
  try {
    for (const rawEntry of readdirFn(snapRoot) || []) {
      const snapName = typeof rawEntry === 'string' ? rawEntry : String(rawEntry?.name || '');
      if (!snapName || !/antigravity/i.test(snapName)) continue;
      pushUnique(join(snapRoot, snapName, 'current', '.config', 'Antigravity', 'DevToolsActivePort'));
      pushUnique(join(snapRoot, snapName, 'current', '.config', 'antigravity', 'DevToolsActivePort'));
      pushUnique(
        join(snapRoot, snapName, 'current', '.config', 'Antigravity IDE', 'DevToolsActivePort')
      );
    }
  } catch {
    // 宿主机未安装 Snap 或目录不可读时静默忽略
  }

  return out;
}

/**
 * 解析 Antigravity IDE 启动参数文件 `argv.json` 路径（兼容便携模式 `VSCODE_PORTABLE`）。
 *
 * @param {Record<string, string|undefined>} [env=process.env]
 * @param {string} [homeDir=homedir()]
 * @returns {string}
 */
export function resolveIdeArgvPath(env = process.env, homeDir = homedir()) {
  const portableRoot = String(env?.VSCODE_PORTABLE || '').trim();
  if (portableRoot) {
    return join(portableRoot, 'argv.json');
  }
  return join(homeDir, '.antigravity-ide', 'argv.json');
}

/**
 * 词法扫描 JSONC 文本（支持 `//`、`/* ... * /` 注释与尾随逗号），提取纯 JSON 字符串及顶层键值坐标。
 *
 * @param {string} rawText
 */
function scanJsoncObject(rawText) {
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const offsetDelta = rawText.length - text.length;
  const tokens = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      if (closeIdx < 0) return null;
      i = closeIdx + 2;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      const rawToken = text.slice(start, i);
      let strVal = null;
      try {
        strVal = JSON.parse(rawToken);
      } catch {
        return null;
      }
      tokens.push({
        type: 'string',
        value: strVal,
        raw: rawToken,
        start: start + offsetDelta,
        end: i + offsetDelta,
      });
      continue;
    }
    if ('{}[]:,'.includes(ch)) {
      tokens.push({
        type: 'punct',
        raw: ch,
        start: i + offsetDelta,
        end: i + 1 + offsetDelta,
      });
      i += 1;
      continue;
    }
    const start = i;
    while (
      i < len &&
      !' \t\r\n{}[]:,"'.includes(text[i]) &&
      !(text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*'))
    ) {
      i += 1;
    }
    tokens.push({
      type: 'primitive',
      raw: text.slice(start, i),
      start: start + offsetDelta,
      end: i + offsetDelta,
    });
  }

  if (tokens.length < 2 || tokens[0].raw !== '{' || tokens[tokens.length - 1].raw !== '}') {
    return null;
  }

  const cleanParts = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    const nextTok = tokens[idx + 1];
    if (tok.raw === ',' && nextTok && (nextTok.raw === '}' || nextTok.raw === ']')) {
      continue;
    }
    cleanParts.push(tok.raw);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(cleanParts.join(''));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const topProps = new Map();
  let depth = 0;
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok.raw === '{' || tok.raw === '[') {
      depth += 1;
      continue;
    }
    if (tok.raw === '}' || tok.raw === ']') {
      depth -= 1;
      continue;
    }
    if (depth === 1 && tok.type === 'string' && tokens[idx + 1]?.raw === ':') {
      const valFirst = tokens[idx + 2];
      if (!valFirst) break;
      let valLastIdx = idx + 2;
      if (valFirst.raw === '{' || valFirst.raw === '[') {
        let subDepth = 1;
        valLastIdx += 1;
        while (valLastIdx < tokens.length && subDepth > 0) {
          if (tokens[valLastIdx].raw === '{' || tokens[valLastIdx].raw === '[') subDepth += 1;
          else if (tokens[valLastIdx].raw === '}' || tokens[valLastIdx].raw === ']') subDepth -= 1;
          if (subDepth > 0) valLastIdx += 1;
        }
      }
      const valLast = tokens[valLastIdx] || valFirst;
      topProps.set(tok.value, {
        keyStart: tok.start,
        valStart: valFirst.start,
        valEnd: valLast.end,
      });
      idx = valLastIdx;
    }
  }

  const closeTok = tokens[tokens.length - 1];
  const prevTok = tokens[tokens.length - 2];
  return {
    parsed,
    topProps,
    closeBraceIdx: closeTok.start,
    lastSigEndIdx: prevTok.end,
    lastSigRaw: prevTok.raw,
  };
}

/**
 * 在保留全部 JSONC 注释、缩进与既有键的前提下，确保 `argv.json` 包含字符串类型的
 * `"remote-debugging-port"`（Antigravity IDE 主进程仅接受非空字符串值，数值 `0` 会被忽略）。
 *
 * @param {string} rawText
 * @returns {{ changed: boolean, valid: boolean, alreadyConfigured?: boolean, portValue?: string, reason?: string, text: string }}
 */
export function ensureRemoteDebuggingInArgvText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    // 新建文件使用纯 JSON（无注释），同时兼容 VS Code/IDE JSONC 解析器与 Electron 严格 JSON.parse()
    const fresh = '{\n\t"remote-debugging-port": "0"\n}\n';
    return { changed: true, valid: true, portValue: '0', text: fresh };
  }

  const scanned = scanJsoncObject(rawText);
  if (!scanned) {
    return { changed: false, valid: false, reason: 'invalid_jsonc', text: rawText };
  }

  const existingVal = scanned.parsed['remote-debugging-port'];
  if (typeof existingVal === 'string' && existingVal.trim().length > 0) {
    return {
      changed: false,
      valid: true,
      alreadyConfigured: true,
      portValue: existingVal.trim(),
      text: rawText,
    };
  }

  const desiredPortStr =
    typeof existingVal === 'number' &&
    Number.isInteger(existingVal) &&
    existingVal >= 0 &&
    existingVal <= 65535
      ? String(existingVal)
      : '0';

  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const indentMatch = rawText.match(/^[ \t]+(?=")/m);
  const indent = indentMatch ? indentMatch[0] : '\t';

  let nextText = '';
  const propSpan = scanned.topProps.get('remote-debugging-port');
  if (propSpan) {
    nextText =
      rawText.slice(0, propSpan.valStart) +
      JSON.stringify(desiredPortStr) +
      rawText.slice(propSpan.valEnd);
  } else {
    let working = rawText;
    let closeIdx = scanned.closeBraceIdx;
    if (scanned.lastSigRaw !== '{' && scanned.lastSigRaw !== ',') {
      working =
        working.slice(0, scanned.lastSigEndIdx) + ',' + working.slice(scanned.lastSigEndIdx);
      closeIdx += 1;
    }
    let insertPos = closeIdx;
    while (insertPos > 0 && (working[insertPos - 1] === ' ' || working[insertPos - 1] === '\t')) {
      insertPos -= 1;
    }
    const hasNewlineBeforeClose =
      insertPos > 0 && (working[insertPos - 1] === '\n' || working[insertPos - 1] === '\r');
    const insertion = hasNewlineBeforeClose
      ? `${indent}"remote-debugging-port": ${JSON.stringify(desiredPortStr)}${eol}`
      : `${eol}${indent}"remote-debugging-port": ${JSON.stringify(desiredPortStr)}${eol}`;
    nextText = working.slice(0, insertPos) + insertion + working.slice(insertPos);
  }

  const verifyScan = scanJsoncObject(nextText);
  if (!verifyScan || verifyScan.parsed['remote-debugging-port'] !== desiredPortStr) {
    return { changed: false, valid: false, reason: 'post_check_failed', text: rawText };
  }

  return {
    changed: true,
    valid: true,
    portValue: desiredPortStr,
    text: nextText,
  };
}

function patchSingleHostArgvFile(argvPath, { createDir = false, missingReason = 'dir_missing' } = {}) {
  try {
    const dirPath = dirname(argvPath);
    if (!existsSync(dirPath)) {
      if (!createDir) {
        return { checked: true, updated: false, reason: missingReason, argvPath };
      }
      mkdirSync(dirPath, { recursive: true });
    }
    const rawText = existsSync(argvPath) ? readFileSync(argvPath, 'utf8') : '';
    const patched = ensureRemoteDebuggingInArgvText(rawText);
    if (!patched.valid) {
      return { checked: true, updated: false, reason: patched.reason || 'invalid_jsonc', argvPath };
    }
    if (!patched.changed) {
      return {
        checked: true,
        updated: false,
        alreadyConfigured: true,
        portValue: patched.portValue,
        argvPath,
      };
    }
    writeTextFileAtomicSync(argvPath, patched.text);
    return {
      checked: true,
      updated: true,
      portValue: patched.portValue,
      argvPath,
    };
  } catch (err) {
    return {
      checked: true,
      updated: false,
      reason: err?.code || 'io_error',
      argvPath,
    };
  }
}

/**
 * 当本机存在 `~/.antigravity-ide` 配置目录且开启双栖模式时，自动补齐 `argv.json` 中的
 * `"remote-debugging-port": "0"`，使 Antigravity IDE 下次启动时自动生成 `DevToolsActivePort`。
 *
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, enabled?: boolean }} [options]
 */
export function ensureIdeRemoteDebuggingArgv({
  env = process.env,
  homeDir = homedir(),
  enabled = true,
} = {}) {
  if (!enabled) {
    return { checked: false, updated: false, reason: 'disabled' };
  }
  const argvPath = resolveIdeArgvPath(env, homeDir);
  return patchSingleHostArgvFile(argvPath, {
    createDir: false,
    missingReason: 'ide_dir_missing',
  });
}

/**
 * 从 `DevToolsActivePort` 文件文本首行提取合法的本地调试端口号。
 *
 * @param {string} rawText
 * @returns {number|null}
 */
export function parseDevToolsPortFile(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const firstLine = rawText.split(/\r?\n/)[0]?.trim() || '';
  if (!/^\d+$/.test(firstLine)) return null;
  const port = Number(firstLine);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

const IDE_WORKBENCH_URL_RE =
  /^vscode-file:\/\/vscode-app\/.+\/workbench(?:\.esm|-jetski-agent)?\.html(?:[?#]|$)/i;
const LOOPBACK_HTTP_AUTHORITY_RE =
  /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d+)(?:[/?#]|$)/i;
const LOOPBACK_WS_AUTHORITY_RE =
  /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d+)\//i;

function parseLoopbackHttpUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return null;
  const authMatch = text.match(LOOPBACK_HTTP_AUTHORITY_RE);
  if (!authMatch) return null;
  const portNum = Number(authMatch[3]);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const hostLower = parsed.hostname.toLowerCase();
    if (hostLower !== '127.0.0.1' && hostLower !== 'localhost' && hostLower !== '[::1]') {
      return null;
    }
    return {
      url: text,
      origin: parsed.origin,
      protocol: parsed.protocol,
      hostname: hostLower,
      portNum,
      pathname: parsed.pathname || '/',
      search: parsed.search || '',
    };
  } catch {
    return null;
  }
}

function isLoopbackWsUrl(rawWsUrl) {
  const text = String(rawWsUrl || '').trim();
  const m = text.match(LOOPBACK_WS_AUTHORITY_RE);
  if (!m) return false;
  const portNum = Number(m[2]);
  return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
}

/**
 * 判断 CDP `/json/list` 返回的目标是否为 Antigravity 2.0（含 2.40.0+ HTTP 回环）或 Antigravity IDE 主窗口页面，
 * 严格排除 IDE 扩展聊天参数 (`extensionView`/`extensionVariant`)、`vscode-webview://` 子视图、
 * `sharedProcess.html`、`data:` 启动页、DevTools 面板与非本机回环地址。
 *
 * @param {object} target
 * @returns {boolean}
 */
export function isAntigravityMainPageTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.type !== 'page') return false;
  const url = String(target.url || '').trim();
  const wsUrl = String(target.webSocketDebuggerUrl || '').trim();
  const parsedLoopback = parseLoopbackHttpUrl(url);
  const isLoopbackAppPage = Boolean(
    parsedLoopback && !/[?&]extension(?:View|Variant)=/i.test(parsedLoopback.search)
  );
  const isIdeWorkbenchPage = IDE_WORKBENCH_URL_RE.test(url);
  if (!isLoopbackAppPage && !isIdeWorkbenchPage) {
    return false;
  }
  if (!isLoopbackWsUrl(wsUrl)) {
    return false;
  }
  return true;
}

/**
 * 从 Antigravity IDE 内嵌扩展聊天 iframe 地址（如 `http://127.0.0.1:41362/c/<uuid>?extensionView=true`）
 * 中提取当前正在查看的会话 UUID。
 *
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function extractIdeExtensionCascadeId(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return '';
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(url)) {
    return '';
  }
  if (!/[?&]extension(?:View|Variant)=/i.test(url)) {
    return '';
  }
  const m = url.match(
    /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i
  );
  return m ? m[1] : '';
}

/**
 * 判断 CDP 目标是否为 Antigravity IDE 内嵌扩展聊天视图（OOPIF `iframe`），
 * 严格限定本机回环地址并校验 `extensionView`/`extensionVariant` 参数、`/c/<uuid>` 路由或已发现的 LS Hub 端口。
 *
 * @param {object} target
 * @param {string} [lsAddr='']
 * @returns {boolean}
 */
export function isIdeExtensionChatTarget(target, lsAddr = '', options = undefined) {
  if (!target || typeof target !== 'object') return false;
  if (!options?.allowMainPageShape && isAntigravityMainPageTarget(target)) return false;
  const type = String(target.type || '').trim().toLowerCase();
  if (type !== 'iframe' && type !== 'webview' && type !== 'page') return false;
  const url = String(target.url || '').trim();
  if (!parseLoopbackHttpUrl(url)) {
    return false;
  }
  if (/[?&]extension(?:View|Variant)=/i.test(url)) {
    return true;
  }
  if (
    /\/c\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[/?#]|$)/i.test(url)
  ) {
    return true;
  }
  const cleanLsAddr = String(lsAddr || '').trim().toLowerCase();
  if (cleanLsAddr) {
    try {
      const parsed = new URL(url);
      if (parsed.host.toLowerCase() === cleanLsAddr) {
        return true;
      }
    } catch {
      // 忽略非法 URL
    }
  }
  return false;
}

/**
 * 将同一调试端口下的扩展聊天子视图会话路由与可注入聊天目标（按 `parentId` 树隔离，单窗口缺省时安全兜底）
 * 关联到对应的 Antigravity IDE `workbench.html` 主窗口目标上。
 * 显式挂载在 IDE `workbench.html` 祖先链下的 HTTP 子页面优先归属 IDE 聊天视图，不误归为独立 Desktop 窗口。
 *
 * @param {Array<object>} rawTargets
 * @param {Array<object>} mainTargets
 * @param {{ lsAddr?: string, cdpPort?: number }} [options]
 * @returns {Array<object>}
 */
export function associateIdeIframeRoutes(rawTargets, mainTargets, options = undefined) {
  if (!Array.isArray(mainTargets) || mainTargets.length === 0) return [];
  const lsAddr = String(options?.lsAddr || '').trim();
  const cdpPort = Number(options?.cdpPort || 0);
  const allList = Array.isArray(rawTargets) ? rawTargets : mainTargets;
  const byId = new Map();
  for (const t of allList) {
    if (t && typeof t === 'object' && t.id) {
      byId.set(String(t.id), t);
    }
  }

  const ideTargets = mainTargets.filter((t) =>
    IDE_WORKBENCH_URL_RE.test(String(t?.url || '').trim())
  );
  const mainIdeIds = new Set(ideTargets.map((t) => String(t?.id || '')).filter(Boolean));
  const resolveAncestorIdeWorkbenchId = (target) => {
    let curId = String(target?.parentId || '').trim();
    const visited = new Set();
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      if (mainIdeIds.has(curId)) {
        return curId;
      }
      const parentTarget = byId.get(curId);
      curId = parentTarget ? String(parentTarget.parentId || '').trim() : '';
    }
    return '';
  };

  // 若非 workbench 的 page 目标具有明确的 IDE workbench 祖先链，则归属 IDE 子视图而非独立 Desktop 主窗口
  const ideOwnedMainIds = new Set();
  for (const t of mainTargets) {
    if (!t || typeof t !== 'object') continue;
    if (IDE_WORKBENCH_URL_RE.test(String(t.url || '').trim())) continue;
    if (resolveAncestorIdeWorkbenchId(t)) {
      if (t.id) ideOwnedMainIds.add(String(t.id));
    }
  }
  const effectiveMainTargets = mainTargets.filter((t) => {
    if (!t || typeof t !== 'object') return false;
    if (IDE_WORKBENCH_URL_RE.test(String(t.url || '').trim())) return true;
    return !resolveAncestorIdeWorkbenchId(t) && (!t.id || !ideOwnedMainIds.has(String(t.id)));
  });

  const routeByMainId = new Map();
  const unanchoredRoutes = [];
  const chatTargetsByMainId = new Map();
  const unanchoredChatTargets = [];

  for (const t of allList) {
    if (!t || typeof t !== 'object') continue;
    if (IDE_WORKBENCH_URL_RE.test(String(t.url || '').trim())) continue;

    const matchedMainId = resolveAncestorIdeWorkbenchId(t);
    const hasVerifiedIdeAncestry = Boolean(matchedMainId);
    if (!hasVerifiedIdeAncestry && t.type !== 'iframe' && isAntigravityMainPageTarget(t)) {
      continue;
    }

    const isChatFrame = isIdeExtensionChatTarget(t, lsAddr, {
      allowMainPageShape: hasVerifiedIdeAncestry,
    });
    const cascadeId = extractIdeExtensionCascadeId(t.url);
    if (!cascadeId && !isChatFrame) continue;

    if (cascadeId) {
      if (matchedMainId) {
        if (!routeByMainId.has(matchedMainId)) {
          routeByMainId.set(matchedMainId, cascadeId);
        }
      } else {
        unanchoredRoutes.push(cascadeId);
      }
    }

    if (isChatFrame) {
      const rawUrl = String(t.url || '').trim();
      const rawWs = String(t.webSocketDebuggerUrl || '').trim();
      let wsUrl = '';
      if (isLoopbackWsUrl(rawWs)) {
        wsUrl = rawWs;
      } else if (cdpPort > 0 && t.id) {
        wsUrl = `ws://127.0.0.1:${cdpPort}/devtools/page/${encodeURIComponent(String(t.id))}`;
      }
      const parsedChatUrl = parseLoopbackHttpUrl(rawUrl);
      const origin = parsedChatUrl?.origin || '';
      const fallbackUuidMatch = rawUrl.match(
        /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i
      );
      const chatEntry = {
        id: String(t.id || ''),
        url: rawUrl,
        origin,
        cascadeId: cascadeId || (fallbackUuidMatch ? fallbackUuidMatch[1] : ''),
        webSocketDebuggerUrl: wsUrl,
        isIdeChatFrame: true,
        hasVerifiedIdeAncestry,
        targetType: String(t.type || '').trim().toLowerCase(),
        cdpPort: cdpPort > 0 ? cdpPort : 0,
      };
      if (matchedMainId) {
        if (!chatTargetsByMainId.has(matchedMainId)) {
          chatTargetsByMainId.set(matchedMainId, []);
        }
        chatTargetsByMainId.get(matchedMainId).push(chatEntry);
      } else {
        unanchoredChatTargets.push(chatEntry);
      }
    }
  }

  return effectiveMainTargets.map((t) => {
    const isIde = IDE_WORKBENCH_URL_RE.test(String(t?.url || '').trim());
    const targetCdpPort = cdpPort > 0 ? cdpPort : Number(t?.cdpPort || 0);
    if (!isIde) {
      return {
        ...t,
        cdpPort: targetCdpPort,
        isIdeWorkbench: false,
        ideRouteCascadeId: '',
        ideChatTargets: [],
      };
    }
    const tid = String(t?.id || '');
    const verifiedRouteId = (tid && routeByMainId.get(tid)) || '';
    let routeId = verifiedRouteId;
    if (!routeId && ideTargets.length === 1 && unanchoredRoutes.length > 0) {
      routeId = unanchoredRoutes[0];
    }
    let chatTargets = tid && chatTargetsByMainId.has(tid) ? [...chatTargetsByMainId.get(tid)] : [];
    if (chatTargets.length === 0 && ideTargets.length === 1 && unanchoredChatTargets.length > 0) {
      chatTargets = [...unanchoredChatTargets];
    }
    return {
      ...t,
      cdpPort: targetCdpPort,
      isIdeWorkbench: true,
      ideRouteCascadeId: routeId,
      verifiedRouteCascadeId: verifiedRouteId,
      ideChatTargets: chatTargets,
    };
  });
}

/**
 * 从窗口内的 `window.__APP_CONFIG__` 与标题提取远端 / SSH 主机标识元数据。
 *
 * @param {object|null|undefined} appConfig
 * @param {string} [title='']
 * @returns {{ hasExplicitRemoteFlag: boolean, stableHostKey: string, hostLabel: string }}
 */
export function extractRemoteHostMetadata(appConfig, title = '') {
  const cfg = appConfig && typeof appConfig === 'object' ? appConfig : {};
  const rawHost = String(
    cfg.sshHost ||
      cfg.sshHostName ||
      cfg.sshAlias ||
      cfg.sshTarget ||
      cfg.remoteHost ||
      cfg.remoteAuthority ||
      cfg.remoteName ||
      ''
  ).trim();
  const cleanHost = rawHost.replace(/^ssh(?:-remote)?\+/i, '').trim();

  let bracketedTitleHost = '';
  let hasRemoteTitleTag = false;
  const titleText = String(title || '').trim();
  if (titleText) {
    // 仅采信锚定在窗口标题末尾（可选 `- Antigravity` 后缀）的 SSH 标签，
    // 防止普通对话/文件名中的 `(SSH: ...)` 片段被误作 stableHostKey 导致不同远端主机端点与缓存碰撞。
    const anchoredMatch = titleText.match(
      /(?:\[SSH:\s*([^\]\r\n]+)\]|\(SSH:\s*([^)\r\n]+)\))\s*(?:[-—·]\s*Antigravity\b)?\s*$/i
    );
    if (anchoredMatch && (anchoredMatch[1] || anchoredMatch[2])) {
      bracketedTitleHost = String(anchoredMatch[1] || anchoredMatch[2]).trim();
      hasRemoteTitleTag = Boolean(bracketedTitleHost);
    }
  }

  // 仅依据显式 appConfig 远端字段置位 hasExplicitRemoteFlag，
  // 避免本机窗口的对话标题或工作区名含 `(SSH: ...)` 时覆盖本机 Hub 端口/CSRF 强证据。
  const hasExplicitRemoteFlag = Boolean(
    cfg.isRemoteControl === true ||
      cfg.isRemote === true ||
      cfg.isSsh === true ||
      /^ssh/i.test(String(cfg.connectionType || cfg.windowMode || '').trim()) ||
      cleanHost
  );

  const stableHostKey = cleanHost || bracketedTitleHost || '';
  const hostLabel = cleanHost || bracketedTitleHost || '';
  return {
    hasExplicitRemoteFlag,
    hasRemoteTitleTag,
    stableHostKey,
    hostLabel,
    bracketedTitleHost,
  };
}

/**
 * 第二阶段桌面窗口身份确认：防止放宽 HTTP 回环目标后把内置浏览器预览、本地开发服务或独立面板误判为
 * Antigravity Desktop 主窗口并向其写入桥接令牌与首帧遥测。
 *
 * @param {{
 *   target: object,
 *   probedInfo?: {
 *     origin?: string,
 *     search?: string,
 *     title?: string,
 *     csrfToken?: string,
 *     appConfig?: object|null,
 *     hostDom?: {
 *       hasTitlebar?: boolean,
 *       hasAgentInputBox?: boolean,
 *       hasAppLogoMenu?: boolean,
 *       hasConversationView?: boolean,
 *     }|null,
 *   }|null,
 *   localHubInfo?: {
 *     allPorts?: Set<number>,
 *     httpPorts?: Set<number>,
 *     httpsPorts?: Set<number>,
 *     csrfTokens?: Set<string>,
 *   }|null,
 * }} params
 * @returns {boolean}
 */
export function isConfirmedDesktopTarget({
  target,
  probedInfo = null,
  localHubInfo = null,
} = {}) {
  if (!target || typeof target !== 'object' || target.isIdeWorkbench) {
    return false;
  }
  const targetParsed = parseLoopbackHttpUrl(target.url);
  if (!targetParsed) return false;
  if (/[?&]extension(?:View|Variant)=/i.test(targetParsed.search)) {
    return false;
  }

  const liveOriginRaw = String(probedInfo?.origin || '').trim();
  const liveSearch = String(probedInfo?.search || '').trim();
  if (liveSearch && /[?&]extension(?:View|Variant)=/i.test(liveSearch)) {
    return false;
  }
  if (liveOriginRaw) {
    const liveParsed = parseLoopbackHttpUrl(liveOriginRaw);
    if (!liveParsed || liveParsed.origin !== targetParsed.origin) {
      return false;
    }
  }

  // 兼容旧版 HTTPS Desktop 客户端（含缺少 __APP_CONFIG__ 字段的历史构建）
  if (targetParsed.protocol === 'https:') {
    return true;
  }

  // HTTP 回环目标必须通过实时页面探测确认同源与 Antigravity 宿主身份
  if (!probedInfo || typeof probedInfo !== 'object' || !liveOriginRaw) {
    return false;
  }

  const cfg =
    probedInfo.appConfig && typeof probedInfo.appConfig === 'object' ? probedInfo.appConfig : null;
  const hostDom =
    probedInfo.hostDom && typeof probedInfo.hostDom === 'object' ? probedInfo.hostDom : null;
  const hostDomSignalCount = [
    hostDom?.hasTitlebar,
    hostDom?.hasAgentInputBox,
    hostDom?.hasAppLogoMenu,
    hostDom?.hasConversationView,
  ].filter(Boolean).length;
  const hasHostDomSignal = hostDomSignalCount > 0;
  const csrfToken = String(probedInfo.csrfToken || '').trim();
  const productName = String(cfg?.productName || '').trim();
  const appVersion = String(cfg?.appVersion || '').trim();
  const hasKnownProductName = /antigravity/i.test(productName);
  const hasSemverAppVersion = /^\d+\.\d+/.test(appVersion);

  const localHttpPorts = localHubInfo?.httpPorts instanceof Set ? localHubInfo.httpPorts : new Set();
  const localCsrfTokens = localHubInfo?.csrfTokens instanceof Set ? localHubInfo.csrfTokens : new Set();

  const matchesLocalHttpPort = localHttpPorts.has(targetParsed.portNum);
  const matchesLocalCsrf = Boolean(csrfToken && localCsrfTokens.has(csrfToken));

  // 1. 本地强证据：端口严格命中存活本地 Hub 的 httpPorts，且具备匹配的 CSRF / 宿主 DOM / Antigravity productName 之一
  if (matchesLocalHttpPort && (matchesLocalCsrf || hasHostDomSignal || (Boolean(cfg) && hasKnownProductName))) {
    return true;
  }

  // 2. 未知端口（无本地 Hub 或远端 SSH HTTP 窗口）：必须具备 Antigravity 专属交叉印证，
  //    拒绝通用 { isRemote: true }、非 Antigravity productName 或任意版本号 + 任意 CSRF 组合。
  if (productName && !hasKnownProductName) {
    return false;
  }
  const effectiveTitle = String(probedInfo.title || target.title || '').trim();
  const remoteMeta = extractRemoteHostMetadata(cfg, effectiveTitle);
  if (cfg && hasKnownProductName && (hasHostDomSignal || hasSemverAppVersion || matchesLocalCsrf)) {
    return true;
  }
  if (hasHostDomSignal && (remoteMeta.hasExplicitRemoteFlag || (Boolean(cfg) && hasSemverAppVersion))) {
    return true;
  }
  // 3. Antigravity 2.40+ Remote-SSH HTTP 窗口可能缺少 window.__APP_CONFIG__（appConfig === null）：
  //    要求至少 2 个独立 Antigravity 宿主 DOM 信号 + 锚定 SSH 后缀 + Antigravity 标题标识共同交叉印证。
  if (
    hostDomSignalCount >= 2 &&
    remoteMeta.hasRemoteTitleTag &&
    /\bantigravity\b/i.test(effectiveTitle)
  ) {
    return true;
  }

  return false;
}

/**
 * 校验无 `parentId` 祖先链的 IDE 聊天候选目标是否具备独立可信的 Antigravity 身份，
 * 避免通过伪造 `?extensionView=true` 的普通回环页面绕过第二阶段验证。
 *
 * @param {{
 *   chatTarget: object,
 *   probedInfo?: object|null,
 *   localHubInfo?: { httpPorts?: Set<number>, csrfTokens?: Set<string> }|null,
 *   lsAddr?: string,
 * }} params
 * @returns {boolean}
 */
export function isConfirmedIdeChatTarget({
  chatTarget,
  probedInfo = null,
  localHubInfo = null,
  lsAddr = '',
} = {}) {
  if (!chatTarget || typeof chatTarget !== 'object') return false;
  if (chatTarget.hasVerifiedIdeAncestry === true) return true;
  const parsed = parseLoopbackHttpUrl(chatTarget.url || chatTarget.origin);
  if (!parsed) return false;
  if (!probedInfo || typeof probedInfo !== 'object') return false;
  const liveOriginRaw = String(probedInfo.origin || '').trim();
  const liveParsed = parseLoopbackHttpUrl(liveOriginRaw);
  if (!liveParsed || liveParsed.origin !== parsed.origin) return false;

  const cfg =
    probedInfo.appConfig && typeof probedInfo.appConfig === 'object' ? probedInfo.appConfig : null;
  const hostDom =
    probedInfo.hostDom && typeof probedInfo.hostDom === 'object' ? probedInfo.hostDom : null;
  const hasHostDomSignal = Boolean(
    hostDom?.hasTitlebar ||
      hostDom?.hasAgentInputBox ||
      hostDom?.hasAppLogoMenu ||
      hostDom?.hasConversationView
  );
  const csrfToken = String(probedInfo.csrfToken || '').trim();
  const productName = String(cfg?.productName || '').trim();
  const appVersion = String(cfg?.appVersion || '').trim();
  const hasKnownProductName = /antigravity/i.test(productName);
  const hasSemverAppVersion = /^\d+\.\d+/.test(appVersion);

  const localHttpPorts = localHubInfo?.httpPorts instanceof Set ? localHubInfo.httpPorts : new Set();
  const localCsrfTokens = localHubInfo?.csrfTokens instanceof Set ? localHubInfo.csrfTokens : new Set();
  const cleanLsAddr = String(lsAddr || '').trim().toLowerCase();
  const matchesKnownLocalPort =
    localHttpPorts.has(parsed.portNum) ||
    Boolean(cleanLsAddr && `${parsed.hostname}:${parsed.portNum}` === cleanLsAddr);
  const matchesLocalCsrf = Boolean(csrfToken && localCsrfTokens.has(csrfToken));

  if (matchesKnownLocalPort && (matchesLocalCsrf || hasHostDomSignal || (Boolean(cfg) && hasKnownProductName))) {
    return true;
  }
  if (productName && !hasKnownProductName) {
    return false;
  }
  if (cfg && hasKnownProductName && (hasHostDomSignal || hasSemverAppVersion || matchesLocalCsrf)) {
    return true;
  }
  return false;
}

/**
 * 依据三级优先级严格区分本地窗口与 SSH / 远端窗口，避免 2.33.0+ 无 `csrfToken` 或无 `hub_*.json` 时误判本地桌面窗口。
 *
 * @param {{
 *   target: object,
 *   probedInfo?: { origin?: string, csrfToken?: string, appConfig?: object, title?: string }|null,
 *   localHubInfo?: { allPorts?: Set<number>, httpPorts?: Set<number>, httpsPorts?: Set<number>, csrfTokens?: Set<string> }|null,
 *   confirmedLocalPorts?: Set<number>|null,
 * }} params
 */
export function classifyWindowTargetEndpoint({
  target,
  probedInfo = null,
  localHubInfo = null,
  confirmedLocalPorts = null,
}) {
  if (!target || target.isIdeWorkbench) {
    return { isRemote: false, endpointId: LOCAL_ENDPOINT_ID, label: '', origin: '', csrfToken: '' };
  }

  let origin = String(probedInfo?.origin || '').trim();
  if (!origin) {
    try {
      const parsed = new URL(String(target.url || ''));
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        origin = parsed.origin;
      }
    } catch {
      origin = '';
    }
  }

  let originPort = 0;
  let originProtocol = '';
  if (origin) {
    try {
      const parsedOrigin = new URL(origin);
      originPort = Number(parsedOrigin.port || 0);
      originProtocol = parsedOrigin.protocol;
    } catch {
      originPort = 0;
      originProtocol = '';
    }
  }

  const allLocalPorts = localHubInfo?.allPorts instanceof Set ? localHubInfo.allPorts : new Set();
  const localHttpPorts = localHubInfo?.httpPorts instanceof Set ? localHubInfo.httpPorts : new Set();
  const localHttpsPorts = localHubInfo?.httpsPorts instanceof Set ? localHubInfo.httpsPorts : new Set();
  const localCsrfTokens = localHubInfo?.csrfTokens instanceof Set ? localHubInfo.csrfTokens : new Set();
  const knownLocalPorts = confirmedLocalPorts instanceof Set ? confirmedLocalPorts : new Set();

  const csrfToken = String(probedInfo?.csrfToken || '').trim();
  const remoteMeta = extractRemoteHostMetadata(probedInfo?.appConfig, probedInfo?.title || target.title || '');

  // 1. 明确命中本机特征（端口或 CSRF 令牌匹配本机 Hub）且无显式远程标记 -> 本地窗口
  const matchesLocalPort = originPort > 0 && (allLocalPorts.has(originPort) || knownLocalPorts.has(originPort));
  const matchesLocalCsrf = Boolean(csrfToken && localCsrfTokens.has(csrfToken));
  if ((matchesLocalPort || matchesLocalCsrf) && !remoteMeta.hasExplicitRemoteFlag) {
    return {
      isRemote: false,
      endpointId: LOCAL_ENDPOINT_ID,
      label: '',
      origin,
      originPort,
      csrfToken,
    };
  }

  // 2. 明确命中远端 / SSH 特征（显式 SSH/Remote 标记、携带与本机不同的非空 CSRF 令牌，或未命中本机 Hub 时的锚定 SSH 窗口标题）
  const hasDifferentCsrf = Boolean(csrfToken && localCsrfTokens.size > 0 && !localCsrfTokens.has(csrfToken));
  if (remoteMeta.hasExplicitRemoteFlag || hasDifferentCsrf || remoteMeta.hasRemoteTitleTag) {
    return {
      isRemote: true,
      origin,
      originPort,
      csrfToken,
      stableHostKey: remoteMeta.stableHostKey,
      hostLabel: remoteMeta.hostLabel || (originPort > 0 ? `SSH:${originPort}` : 'SSH'),
    };
  }

  // 3. 2.33.0+ 省略 csrfToken 时的端口不匹配兜底：按协议匹配本机已确认端口，保留对仅 httpPort 时旧 HTTPS 桌面窗口的防误判保护
  const hasConfirmedLocalDesktopPort =
    knownLocalPorts.size > 0 ||
    localHttpsPorts.size > 0 ||
    (originProtocol === 'http:' && localHttpPorts.size > 0);
  if (originPort > 0 && hasConfirmedLocalDesktopPort && !matchesLocalPort) {
    return {
      isRemote: true,
      origin,
      originPort,
      csrfToken,
      stableHostKey: remoteMeta.stableHostKey,
      hostLabel: remoteMeta.hostLabel || `SSH:${originPort}`,
    };
  }

  return {
    isRemote: false,
    endpointId: LOCAL_ENDPOINT_ID,
    label: '',
    origin,
    originPort,
    csrfToken,
  };
}

/**
 * 构建无状态、按需执行的窗口内同源 LS RPC 表达式（Tier-2 传输，不常驻修改 `window.fetch`）。
 * 优先使用同源 `window.fetch` (`credentials: 'same-origin'`)；若被鉴权或协议阻断，防御性回退至同源 `/connect-websocket`。
 *
 * @param {string} method
 * @param {object} [body={}]
 * @param {number} [timeoutMs=5000]
 * @returns {string}
 */
export function buildWindowRemoteRpcExpression(
  method,
  body = {},
  timeoutMs = 5000,
  expectedOrigin = ''
) {
  if (!isReadOnlyLsMethod(method)) {
    throw new Error(`RPC method ${method} is not allowed on remote endpoints`);
  }
  const safeTimeout = Math.max(150, Math.min(30000, Number(timeoutMs) || 5000));
  const cleanExpectedOrigin = String(expectedOrigin || '').trim().replace(/\/+$/, '');
  return `(async () => {
    const methodName = ${JSON.stringify(method)};
    const payloadObj = ${JSON.stringify(body && typeof body === 'object' ? body : {})};
    const timeoutMs = ${JSON.stringify(safeTimeout)};
    const expectedOrigin = ${JSON.stringify(cleanExpectedOrigin)};
    const servicePath = '/exa.language_server_pb.LanguageServerService/';
    const procedure = servicePath + methodName;
    const origin = String(window.location?.origin || '').replace(/\\/+$/, '');
    if (!origin || !/^https?:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\]):\\d+$/i.test(origin)) {
      return { ok: false, status: 0, error: 'Non-loopback window origin' };
    }
    if (expectedOrigin && origin !== expectedOrigin) {
      return { ok: false, status: 0, error: 'Window origin mismatch' };
    }
    const csrfToken = String(window.__APP_CONFIG__?.csrfToken || '').trim();
    const deadlineMs = Date.now() + timeoutMs;
    const hasFetch = typeof window.fetch === 'function';
    const hasWs = typeof window.WebSocket === 'function' && Boolean(window.location?.host);

    let fetchErrMsg = '';
    let fetchStatus = 0;
    let wsErrMsg = '';

    const tryFetch = async (budgetMs) => {
      if (!hasFetch) return null;
      let fetchTimer = null;
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (csrfToken) headers['x-codeium-csrf-token'] = csrfToken;
        const init = {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'error',
          headers,
          body: JSON.stringify(payloadObj),
        };
        const safeBudgetMs = Math.max(120, budgetMs);
        if (typeof AbortController === 'function') {
          const ctrl = new AbortController();
          init.signal = ctrl.signal;
          fetchTimer = setTimeout(() => {
            try { ctrl.abort(); } catch {}
          }, safeBudgetMs);
        } else if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          init.signal = AbortSignal.timeout(safeBudgetMs);
        }
        const res = await window.fetch(origin + procedure, init);
        fetchStatus = Number(res?.status || 0);
        if (res?.ok) {
          const data = await res.json();
          return { ok: true, status: fetchStatus, transport: 'fetch', data };
        }
        fetchErrMsg = (await res?.text?.().catch(() => '')) || ('HTTP ' + fetchStatus);
      } catch (err) {
        fetchErrMsg = err?.message || 'fetch failed';
      } finally {
        if (fetchTimer) clearTimeout(fetchTimer);
      }
      return null;
    };

    const minWsBudgetMs = Math.min(300, Math.max(120, Math.floor(timeoutMs * 0.4)));
    const tryWs = async (budgetMs) => {
      if (!hasWs || budgetMs < minWsBudgetMs) return null;
      try {
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = wsProto + '//' + window.location.host + '/connect-websocket';
        const streamId = 'um_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        const wsResult = await new Promise((resolve, reject) => {
          let ws = null;
          let timer = null;
          let done = false;
          const finish = (ok, val) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            try { ws?.close?.(); } catch {}
            if (ok) resolve(val);
            else reject(val instanceof Error ? val : new Error(String(val || 'ws failed')));
          };
          timer = setTimeout(() => finish(false, new Error('connect-websocket timeout')), budgetMs);
          try {
            ws = new window.WebSocket(wsUrl);
          } catch (err) {
            finish(false, err);
            return;
          }
          ws.addEventListener('open', () => {
            try {
              ws.send(JSON.stringify({
                type: 'start',
                stream: false,
                procedure,
                streamId,
                payload: payloadObj,
              }));
            } catch (err) {
              finish(false, err);
            }
          }, { once: true });
          ws.addEventListener('message', (ev) => {
            try {
              const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
              const frame = JSON.parse(raw);
              if (!frame || typeof frame !== 'object') return;
              if (frame.streamId && frame.streamId !== streamId) return;
              if (frame.type === 'error' || frame.error) {
                const msg = typeof frame.error === 'string'
                  ? frame.error
                  : frame.error?.message || frame.message || 'connect-websocket error';
                const appErr = new Error(msg);
                appErr.isWsApplicationError = true;
                finish(false, appErr);
                return;
              }
              if (frame.payload !== undefined) {
                finish(true, frame.payload);
                return;
              }
              if (frame.response !== undefined) {
                finish(true, frame.response);
                return;
              }
              if (frame.data !== undefined && frame.type !== 'ping' && frame.type !== 'pong') {
                finish(true, frame.data);
                return;
              }
              if (frame.type === 'end') {
                finish(true, {});
              }
            } catch {
              // 忽略非 JSON 或无关帧
            }
          });
          ws.addEventListener('error', () => finish(false, new Error('connect-websocket error')), { once: true });
          ws.addEventListener('close', () => finish(false, new Error('connect-websocket closed')), { once: true });
        });
        return { ok: true, status: 200, transport: 'ws', data: wsResult };
      } catch (wsErr) {
        wsErrMsg = wsErr?.message || 'connect-websocket failed';
        if (wsErr?.isWsApplicationError) {
          return { ok: false, appError: true, status: 0, error: wsErrMsg };
        }
        return null;
      }
    };

    const preferWs = window.__agUmRemoteRpcTransport === 'ws' && hasWs;
    if (preferWs) {
      const remainingBeforeWs = Math.max(0, deadlineMs - Date.now());
      const fetchReserveMs = hasFetch
        ? Math.min(2000, Math.max(minWsBudgetMs, Math.floor(timeoutMs * 0.25)))
        : 0;
      const wsBudgetMs = Math.min(
        remainingBeforeWs,
        Math.max(minWsBudgetMs, remainingBeforeWs - fetchReserveMs)
      );
      const wsOut = await tryWs(wsBudgetMs);
      if (wsOut?.ok) return wsOut;
      if (wsOut?.appError) {
        return { ok: false, appError: true, status: 0, error: wsOut.error };
      }
      window.__agUmRemoteRpcTransport = '';
      const remainingForFetch = deadlineMs - Date.now();
      if (hasFetch && remainingForFetch >= minWsBudgetMs) {
        const fetchOut = await tryFetch(remainingForFetch);
        if (fetchOut) {
          window.__agUmRemoteRpcTransport = 'fetch';
          return fetchOut;
        }
      }
    } else {
      if (hasFetch) {
        const remainingBeforeFetch = Math.max(0, deadlineMs - Date.now());
        const wsReserveMs = hasWs
          ? Math.min(3500, Math.max(minWsBudgetMs, Math.floor(timeoutMs * 0.5)))
          : 0;
        const fetchBudgetMs = Math.min(
          remainingBeforeFetch,
          Math.max(minWsBudgetMs, remainingBeforeFetch - wsReserveMs)
        );
        const fetchOut = await tryFetch(fetchBudgetMs);
        if (fetchOut) {
          window.__agUmRemoteRpcTransport = 'fetch';
          return fetchOut;
        }
      }
      const remainingForWs = deadlineMs - Date.now();
      if (hasWs && remainingForWs >= minWsBudgetMs) {
        const wsOut = await tryWs(remainingForWs);
        if (wsOut?.ok) {
          window.__agUmRemoteRpcTransport = 'ws';
          return wsOut;
        }
        if (wsOut?.appError) {
          window.__agUmRemoteRpcTransport = 'ws';
          return {
            ok: false,
            appError: true,
            status: 0,
            error: wsOut.error,
            ...(fetchErrMsg ? { secondaryError: fetchErrMsg } : {}),
          };
        }
      }
    }

    const primaryErr = preferWs ? (wsErrMsg || fetchErrMsg) : (fetchErrMsg || wsErrMsg);
    return {
      ok: false,
      status: fetchStatus,
      error: primaryErr || 'Remote window RPC failed',
      ...(wsErrMsg && fetchErrMsg && wsErrMsg !== fetchErrMsg
        ? { secondaryError: preferWs ? fetchErrMsg : wsErrMsg }
        : {}),
    };
  })()`;
}

/**
 * 校验桥接请求的静态 `Origin` 是否来自本机 Antigravity HTTPS 回环源或 Antigravity IDE `vscode-file` 源。
 * Antigravity 2.40.0+ Desktop HTTP 回环源与 IDE 聊天子视图 HTTP 源由运行时动态精确白名单按已验证 CDP 目标授权。
 *
 * @param {unknown} origin
 * @returns {boolean}
 */
export function isAllowedBridgeOrigin(origin) {
  const text = String(origin || '').trim();
  return (
    /^https:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(text) ||
    /^vscode-file:\/\/vscode-app$/i.test(text)
  );
}

/**
 * 固定时间比较两个等长 ASCII 令牌字符串，避免时序侧信道泄露。
 *
 * @param {string} actual
 * @param {string} expected
 * @param {typeof import('node:crypto').timingSafeEqual|null} [timingSafeEqualFn=null]
 * @returns {boolean}
 */
function verifyBridgeToken(actual, expected, timingSafeEqualFn = null) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  if (actual.length !== expected.length) return false;
  if (typeof timingSafeEqualFn === 'function') {
    const actualBytes = Buffer.from(actual, 'utf8');
    const expectedBytes = Buffer.from(expected, 'utf8');
    return actualBytes.length === expectedBytes.length && timingSafeEqualFn(actualBytes, expectedBytes);
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 解析运行时 `bundleVersion` 字符串（支持 `"semver:mtimeMs"` 与旧版纯 `"mtimeMs"` 两种格式）。
 *
 * @param {unknown} raw
 * @returns {{ semver: string, mtimeMs: number }}
 */
export function parseBundleVersion(raw) {
  const str = String(raw || '').trim();
  if (!str) return { semver: '', mtimeMs: 0 };
  const taggedMatch = str.match(
    /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?):(\d+)$/
  );
  if (taggedMatch) {
    return {
      semver: taggedMatch[1],
      mtimeMs: Number(taggedMatch[2]) || 0,
    };
  }
  if (/^\d+$/.test(str)) {
    return { semver: '', mtimeMs: Number(str) || 0 };
  }
  return { semver: '', mtimeMs: 0 };
}

/**
 * 比较两个 `bundleVersion`：优先按 SemVer 2.0 语义化版本裁决，同版本再比较 mtime；
 * 带 SemVer 标签的新格式始终高于旧版纯时间戳格式，避免跨时区解压导致时间戳倒退误判。
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {-1 | 0 | 1}
 */
export function compareBundleVersions(a, b) {
  const pa = parseBundleVersion(a);
  const pb = parseBundleVersion(b);
  if (pa.semver && pb.semver) {
    const semCmp = compareSemver(pa.semver, pb.semver);
    if (semCmp !== 0) return semCmp;
    if (pa.mtimeMs === pb.mtimeMs) return 0;
    return pa.mtimeMs > pb.mtimeMs ? 1 : -1;
  }
  if (pa.semver && !pb.semver && pb.mtimeMs > 0) return 1;
  if (!pa.semver && pa.mtimeMs > 0 && pb.semver) return -1;
  if (!pa.semver && !pb.semver && pa.mtimeMs > 0 && pb.mtimeMs > 0) {
    if (pa.mtimeMs === pb.mtimeMs) return 0;
    return pa.mtimeMs > pb.mtimeMs ? 1 : -1;
  }
  return 0;
}

/**
 * 创建双栖模式桥接与 CDP 热挂载控制器实例。
 *
 * @param {{
 *   handleApiRequest: (pathname: string, method: string, data: Record<string, any>) => Promise<{ status: number, contentType?: string, headers?: Record<string, string>, body: string }>,
 *   readAssetFn: (relPath: string) => Promise<string>,
 *   getSettingsFn?: () => { enableWindowOverlay?: boolean },
 *   getBundleVersionFn?: () => string,
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   pollIntervalMs?: number,
 *   cdpTimeoutMs?: number,
 *   WebSocketImpl?: typeof WebSocket,
 * }} options
 */
export function createWindowBridgeController(options) {
  const {
    handleApiRequest,
    readAssetFn,
    getSettingsFn = loadSettings,
    getBundleVersionFn = computeRuntimeCodeVersion,
    env = process.env,
    platform = process.platform,
    homeDir = homedir(),
    pollIntervalMs = 3000,
    fastPollIntervalMs = 1500,
    cdpTimeoutMs = 3500,
    bootBundleVersion = '',
    onVersionDrift = null,
    leaseFilePath = '',
    autoConfigureIdeArgv = options?.env === undefined && options?.homeDir === undefined,
    launcherRecheckIntervalMs = 15 * 60 * 1000,
    launcherExecFileFn = null,
    launcherFsOps = null,
    allowDesktopLauncherInTest = false,
    existsHostFn = existsSync,
    WebSocketImpl = globalThis.WebSocket,
    bindRemoteRpcInvoker = false,
    getLocalHubPortsFn = getLocalHubPorts,
  } = options || {};

  function hasDiskVersionDrifted() {
    if (!bootBundleVersion) return false;
    const latestDiskVer = String(getBundleVersionFn({ force: true }) || '');
    return Boolean(latestDiskVer && latestDiskVer !== String(bootBundleVersion));
  }

  function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  }

  let server = null;
  let serverStartPromise = null;
  let bridgePort = 0;
  let bridgeToken = '';
  let pollTimer = null;
  let initialTimer = null;
  let stopped = false;
  let syncInFlight = null;
  let hadInjectedTargets = false;
  let hadInjectedChatFrames = false;
  let cdpFallbackActive = false;
  let lastLauncherProvisionAtMs = 0;
  let hostLauncherPromise = null;
  let argvUpdatedThisBoot = false;
  let argvConfigured = false;
  let launcherConfigured = false;
  let hasReadOnlyShortcuts = false;
  const hostExecInfo = resolveDesktopHostExecutable({
    env,
    platform,
    homeDir,
    existsFn: existsHostFn,
  });
  // Windows / macOS / Linux 均支持从运行中宿主进程动态反查路径（含自定义盘符与 AppImage），自定义安装路径亦可一键重拉
  const canRelaunch = Boolean(
    hostExecInfo.found ||
      ((platform === 'win32' || platform === 'darwin' || platform === 'linux') &&
        options?.existsHostFn === undefined)
  );
  const LEASE_STALE_MS = 30_000;
  const LEASE_HEARTBEAT_MS = 15_000;
  let lastPersistedLeaseSig = '';
  let lastLeaseWriteAtMs = 0;
  let lastBridgeStatus = {
    state: 'pending',
    enabled: true,
    aliveCount: 0,
    targets: 0,
    argvUpdatedThisBoot: false,
    argvConfigured: false,
    launcherConfigured: false,
    hasReadOnlyShortcuts: false,
    canRelaunch,
    updatedAtMs: 0,
  };
  const targetClassifyCache = new Map();
  let nodeDepsPromise = null;
  const BRIDGE_LEASE_TTL_MS = 30_000;
  const BRIDGE_LEASE_CLOCK_SKEW_MS = 5_000;
  const DYNAMIC_ORIGIN_GRACE_MS = 15_000;
  const HUB_SEED_ORIGIN_TTL_MS = 15_000;
  const INITIAL_ORIGIN_RECOVERY_TIMEOUT_MS = 3600;
  const REMOTE_ENDPOINT_RECOVERY_COOLDOWN_MS = 5_000;
  let activeLeaseHeartbeat = null;
  let leaseHeartbeatRefCount = 0;
  const remoteEndpointRecoveryCooldown = new Map();

  function stopLeaseHeartbeat({ force = false } = {}) {
    if (force) {
      leaseHeartbeatRefCount = 0;
    } else if (leaseHeartbeatRefCount > 0) {
      leaseHeartbeatRefCount -= 1;
    }
    if (leaseHeartbeatRefCount === 0 && activeLeaseHeartbeat) {
      clearInterval(activeLeaseHeartbeat);
      activeLeaseHeartbeat = null;
    }
  }

  function startLeaseHeartbeat({ runGen, runSettingGen, bundleVersion }) {
    if (!leaseFilePath || stopped) return false;
    leaseHeartbeatRefCount += 1;
    if (activeLeaseHeartbeat) return true;
    activeLeaseHeartbeat = setInterval(() => {
      if (stopped || runGen !== lifecycleGen || runSettingGen !== settingGen) {
        stopLeaseHeartbeat({ force: true });
        return;
      }
      try {
        const liveLease = loadJson(leaseFilePath, null);
        if (isLeaseOwnedByOtherLiveLeader(liveLease, bundleVersion)) {
          stopLeaseHeartbeat({ force: true });
          return;
        }
        const livePid = Number(liveLease?.pid || 0);
        if (livePid > 0 && livePid !== process.pid && isPidAlive(livePid)) {
          stopLeaseHeartbeat({ force: true });
          return;
        }
        saveJson(leaseFilePath, {
          ...(liveLease && typeof liveLease === 'object' ? liveLease : {}),
          pid: process.pid,
          bundleVersion,
          bridgePort: bridgePort > 0 ? bridgePort : Number(liveLease?.bridgePort || 0) || undefined,
          bridgeToken: bridgeToken || String(liveLease?.bridgeToken || '') || undefined,
          updatedAtMs: Date.now(),
        });
      } catch {
        // 忽略租约心跳刷新异常
      }
    }, 5000);
    activeLeaseHeartbeat.unref?.();
    return true;
  }

  function isLeaseOwnedByOtherLiveLeader(lease, currentBundleVer = String(getBundleVersionFn() || '')) {
    if (!lease || typeof lease !== 'object') return false;
    const leasePid = Number(lease.pid || 0);
    const updatedAtMs = Number(lease.updatedAtMs || 0);
    if (!(updatedAtMs > 0)) return false;
    const leaseAgeMs = Date.now() - updatedAtMs;
    if (
      !(
        leasePid > 0 &&
        leasePid !== process.pid &&
        leaseAgeMs >= -BRIDGE_LEASE_CLOCK_SKEW_MS &&
        leaseAgeMs < BRIDGE_LEASE_TTL_MS &&
        isPidAlive(leasePid)
      )
    ) {
      return false;
    }
    const leaseCmp = compareBundleVersions(lease.bundleVersion, currentBundleVer);
    return (
      leaseCmp > 0 ||
      (leaseCmp === 0 &&
        (String(lease.bundleVersion || '') === currentBundleVer ||
          (parseBundleVersion(lease.bundleVersion).mtimeMs > 0 &&
            parseBundleVersion(currentBundleVer).mtimeMs > 0)))
    );
  }
  const dynamicOriginEntries = new Map();
  let lifecycleGen = 0;
  let settingGen = 0;
  let currentSyncAbortCtrl = null;
  let started = false;
  let completedInitialSync = false;
  let initialOriginReconciled = false;
  let originReconcileWaiters = [];

  function notifyOriginReconciled() {
    initialOriginReconciled = true;
    if (originReconcileWaiters.length > 0) {
      const waiters = originReconcileWaiters;
      originReconcileWaiters = [];
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {
          // 忽略唤醒异常
        }
      }
    }
  }

  function isDynamicOriginAllowed(origin, nowMs = Date.now()) {
    const entry = dynamicOriginEntries.get(origin);
    if (!entry) return false;
    if (entry.expiresAtMs > 0 && nowMs > entry.expiresAtMs) {
      dynamicOriginEntries.delete(origin);
      return false;
    }
    return true;
  }

  function seedLocalHubHttpOrigins() {
    if (typeof getLocalHubPortsFn !== 'function') return;
    try {
      const hubInfo = getLocalHubPortsFn();
      const httpPorts = hubInfo?.httpPorts instanceof Set ? hubInfo.httpPorts : null;
      if (!httpPorts || httpPorts.size === 0) return;
      const nowMs = Date.now();
      for (const p of httpPorts) {
        const portNum = Number(p);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) continue;
        for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
          const candOrigin = `http://${host}:${portNum}`;
          if (!dynamicOriginEntries.has(candOrigin)) {
            dynamicOriginEntries.set(candOrigin, {
              source: 'hub-seed',
              ports: new Set(),
              lastSeenMs: nowMs,
              expiresAtMs: nowMs + HUB_SEED_ORIGIN_TTL_MS,
            });
          }
        }
      }
    } catch {
      // 忽略本机 Hub 预置读取异常
    }
  }

  function reconcileDynamicOrigins(
    nextOriginsByPort,
    { reachablePorts = new Set(), unreachablePorts = new Set(), nowMs = Date.now() } = {}
  ) {
    const confirmedMap =
      nextOriginsByPort instanceof Map ? nextOriginsByPort : new Map();

    for (const [origin, seenPorts] of confirmedMap.entries()) {
      const parsed = parseLoopbackHttpUrl(origin);
      if (!parsed || parsed.protocol !== 'http:') continue;
      const existing = dynamicOriginEntries.get(parsed.origin);
      const nextPorts = new Set();
      if (existing?.ports instanceof Set) {
        for (const p of existing.ports) {
          if (unreachablePorts.has(p)) nextPorts.add(p);
        }
      }
      if (seenPorts instanceof Set) {
        for (const p of seenPorts) {
          if (Number.isInteger(p) && p > 0) nextPorts.add(p);
        }
      }
      dynamicOriginEntries.set(parsed.origin, {
        source: 'cdp',
        ports: nextPorts,
        lastSeenMs: nowMs,
        expiresAtMs: 0,
      });
    }

    for (const [origin, entry] of dynamicOriginEntries.entries()) {
      if (confirmedMap.has(origin)) continue;
      if (entry.source === 'hub-seed') {
        if ((reachablePorts.size > 0 && unreachablePorts.size === 0) || nowMs > entry.expiresAtMs) {
          dynamicOriginEntries.delete(origin);
        }
        continue;
      }
      const remainingPorts = new Set();
      if (entry.ports instanceof Set) {
        for (const p of entry.ports) {
          if (!reachablePorts.has(p) && unreachablePorts.has(p)) {
            remainingPorts.add(p);
          }
        }
      }
      if (remainingPorts.size === 0) {
        dynamicOriginEntries.delete(origin);
        continue;
      }
      entry.ports = remainingPorts;
      if (!entry.expiresAtMs) {
        entry.expiresAtMs = nowMs + DYNAMIC_ORIGIN_GRACE_MS;
      }
      if (nowMs > entry.expiresAtMs) {
        dynamicOriginEntries.delete(origin);
      }
    }
  }

  async function ensureInitialSyncSettled(timeoutMs = INITIAL_ORIGIN_RECOVERY_TIMEOUT_MS) {
    if (initialOriginReconciled || completedInitialSync || stopped) return;
    let resolveWaiter = null;
    const waitReconciled = new Promise((resolve) => {
      resolveWaiter = resolve;
      originReconcileWaiters.push(resolve);
    });
    const pendingSync = (syncInFlight || syncAllWindows()).catch(() => {});
    let timer = null;
    try {
      await Promise.race([
        waitReconciled,
        pendingSync,
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(100, Number(timeoutMs) || INITIAL_ORIGIN_RECOVERY_TIMEOUT_MS));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (resolveWaiter) {
        const idx = originReconcileWaiters.indexOf(resolveWaiter);
        if (idx >= 0) originReconcileWaiters.splice(idx, 1);
      }
    }
  }

  async function waitForRemoteEndpointRegistration(
    endpointId,
    timeoutMs = INITIAL_ORIGIN_RECOVERY_TIMEOUT_MS
  ) {
    if (!endpointId || endpointId === LOCAL_ENDPOINT_ID || stopped) return;
    if (getRegisteredRemoteEndpoint(endpointId)) return;
    const nowMs = Date.now();
    const lastAttemptMs = Number(remoteEndpointRecoveryCooldown.get(endpointId) || 0);
    if (completedInitialSync && lastAttemptMs > 0 && nowMs - lastAttemptMs < REMOTE_ENDPOINT_RECOVERY_COOLDOWN_MS) {
      return;
    }
    if (remoteEndpointRecoveryCooldown.size >= 64 && !remoteEndpointRecoveryCooldown.has(endpointId)) {
      remoteEndpointRecoveryCooldown.delete(remoteEndpointRecoveryCooldown.keys().next().value);
    }
    remoteEndpointRecoveryCooldown.set(endpointId, nowMs);

    let resolveWaiter = null;
    const waitReconciled = new Promise((resolve) => {
      resolveWaiter = resolve;
      originReconcileWaiters.push(resolve);
    });
    const pendingSync = (syncInFlight || syncAllWindows()).catch(() => {});
    let timer = null;
    try {
      await Promise.race([
        waitReconciled,
        pendingSync,
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(100, Number(timeoutMs) || INITIAL_ORIGIN_RECOVERY_TIMEOUT_MS));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (resolveWaiter) {
        const idx = originReconcileWaiters.indexOf(resolveWaiter);
        if (idx >= 0) originReconcileWaiters.splice(idx, 1);
      }
      if (getRegisteredRemoteEndpoint(endpointId)) {
        remoteEndpointRecoveryCooldown.delete(endpointId);
      }
    }
  }

  async function loadNodeDeps() {
    if (!nodeDepsPromise) {
      nodeDepsPromise = Promise.all([import('node:http'), import('node:crypto')]).then(
        ([httpMod, cryptoMod]) => ({
          http: httpMod.default || httpMod,
          crypto: cryptoMod.default || cryptoMod,
        })
      );
    }
    return nodeDepsPromise;
  }

  function applyCorsHeaders(res, origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      `Content-Type, X-Usage-Monitor-Token, ${WINDOW_BRIDGE_ENDPOINT_HEADER}`
    );
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');
  }

  function invokeApiHandler(pathname, method, data, endpointId) {
    const authoritativeEndpointId = endpointId || LOCAL_ENDPOINT_ID;
    return handleApiRequest(pathname, method, data, { endpointId: authoritativeEndpointId });
  }

  async function executeSingleRpcItem(item, authoritativeEndpointId = LOCAL_ENDPOINT_ID) {
    const reqId = String(item?.id || '');
    if (!reqId) return null;
    try {
      const parsedUrl = new URL(String(item.path || '/'), 'http://127.0.0.1');
      if (!ALLOWED_BRIDGE_PATHS.has(parsedUrl.pathname)) {
        return { id: reqId, ok: false, status: 404, error: 'Not found' };
      }
      const method = String(item.method || 'GET').toUpperCase();
      const reqData =
        method === 'GET'
          ? Object.fromEntries(parsedUrl.searchParams.entries())
          : item.body && typeof item.body === 'object'
            ? item.body
            : {};
      const out = await invokeApiHandler(
        parsedUrl.pathname,
        method,
        reqData,
        authoritativeEndpointId
      );
      const status = Number(out?.status || 200);
      const parsedBody = out?.body ? JSON.parse(out.body) : {};
      if (status >= 200 && status < 300) {
        return { id: reqId, ok: true, status, data: parsedBody };
      }
      return {
        id: reqId,
        ok: false,
        status,
        ...(parsedBody?.retryable ? { retryable: true } : {}),
        error: parsedBody?.error || `HTTP ${status}`,
      };
    } catch (err) {
      return {
        id: reqId,
        ok: false,
        status: 500,
        error: err?.message || 'Internal bridge error',
      };
    }
  }

  async function executeRpcBatch(
    rpcBatch,
    authoritativeEndpointId = LOCAL_ENDPOINT_ID,
    { onItemResult = null, isAborted = null } = {}
  ) {
    const responses = [];
    const emitResult = async (result) => {
      if (!result) return true;
      responses.push(result);
      if (typeof onItemResult === 'function') {
        const keepGoing = await onItemResult(result);
        return keepGoing !== false;
      }
      return true;
    };

    // 将连续的只读 GET 合并为并发分组并就绪即刻投递，避免多个慢速远端遥测请求在同批内串行累加超时；
    // 写请求（POST 等）仍严格按队列顺序串行执行，保持状态变更确定性。
    let idx = 0;
    while (idx < rpcBatch.length) {
      if (isAborted?.()) break;
      const item = rpcBatch[idx];
      const method = String(item?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        const getGroup = [];
        while (
          idx < rpcBatch.length &&
          String(rpcBatch[idx]?.method || 'GET').toUpperCase() === 'GET'
        ) {
          getGroup.push(rpcBatch[idx]);
          idx += 1;
        }
        let deliverChain = Promise.resolve(true);
        let deliveryFailed = false;
        await Promise.all(
          getGroup.map((getItem) =>
            executeSingleRpcItem(getItem, authoritativeEndpointId).then((resItem) => {
              if (!resItem || deliveryFailed || isAborted?.()) return;
              deliverChain = deliverChain.then(async (ok) => {
                if (!ok || isAborted?.()) {
                  deliveryFailed = true;
                  return false;
                }
                const nextOk = await emitResult(resItem);
                if (!nextOk) deliveryFailed = true;
                return nextOk;
              });
              return deliverChain;
            })
          )
        );
        await deliverChain;
        if (deliveryFailed || isAborted?.()) break;
        continue;
      }
      idx += 1;
      const resItem = await executeSingleRpcItem(item, authoritativeEndpointId);
      if (isAborted?.()) break;
      const ok = await emitResult(resItem);
      if (!ok) break;
    }
    return responses;
  }

  async function ensureBridgeServer() {
    if (stopped) {
      return { port: 0, token: '' };
    }
    if (server && bridgePort > 0) {
      return { port: bridgePort, token: bridgeToken };
    }
    if (serverStartPromise) {
      return serverStartPromise;
    }
    const startGen = lifecycleGen;
    serverStartPromise = (async () => {
      const { http, crypto } = await loadNodeDeps();
      if (stopped || startGen !== lifecycleGen) {
        return { port: 0, token: '' };
      }
      const persistedLease = leaseFilePath ? loadJson(leaseFilePath, null) : null;
      if (leaseFilePath && isLeaseOwnedByOtherLiveLeader(persistedLease)) {
        return { port: 0, token: '' };
      }
      const persistedToken = String(persistedLease?.bridgeToken || '').trim();
      const persistedPort = Number(persistedLease?.bridgePort || 0);
      if (!bridgeToken) {
        bridgeToken = /^[0-9a-f]{64}$/i.test(persistedToken)
          ? persistedToken
          : crypto.randomBytes(32).toString('hex');
      }

      const srv = http.createServer(async (req, res) => {
        try {
          // 注意：旧版主窗口为 https://127.0.0.1、2.40.0+ 主窗口为 http://127.0.0.1，桥接为 http://127.0.0.1；
          // 跨协议请求在 Chromium 中携带 Sec-Fetch-Site: cross-site，此处通过严格静态/动态 Origin 白名单 +
          // Host 校验 + 256-bit 随机令牌保障回环安全。
          const origin = String(req.headers.origin || '').trim();
          let originAllowed = isAllowedBridgeOrigin(origin) || isDynamicOriginAllowed(origin);
          if (
            !originAllowed &&
            !stopped &&
            !initialOriginReconciled &&
            !completedInitialSync &&
            (started || Boolean(leaseFilePath)) &&
            parseLoopbackHttpUrl(origin)?.protocol === 'http:'
          ) {
            await ensureInitialSyncSettled();
            originAllowed = isAllowedBridgeOrigin(origin) || isDynamicOriginAllowed(origin);
          }
          if (!originAllowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden origin' }));
            return;
          }

          const hostHeader = String(req.headers.host || '').trim().toLowerCase();
          if (
            hostHeader &&
            hostHeader !== `127.0.0.1:${bridgePort}` &&
            hostHeader !== `localhost:${bridgePort}` &&
            hostHeader !== `[::1]:${bridgePort}`
          ) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden host' }));
            return;
          }

          applyCorsHeaders(res, origin);

          const method = String(req.method || 'GET').toUpperCase();
          if (method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
          }

          let parsedUrl;
          try {
            parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${bridgePort}`);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Malformed URL' }));
            return;
          }

          if (!ALLOWED_BRIDGE_PATHS.has(parsedUrl.pathname)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }

          const headerToken = String(req.headers['x-usage-monitor-token'] || '');
          if (!verifyBridgeToken(headerToken, bridgeToken, crypto.timingSafeEqual)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid bridge token' }));
            return;
          }

          const headerEndpointRaw = String(
            req.headers[WINDOW_BRIDGE_ENDPOINT_HEADER.toLowerCase()] || ''
          ).trim();
          const queryEndpointRaw = String(parsedUrl.searchParams.get('endpointId') || '').trim();
          const requestedEndpointRaw = headerEndpointRaw || queryEndpointRaw;
          const normalizedReqEndpoint = requestedEndpointRaw
            ? normalizeEndpointId(requestedEndpointRaw)
            : LOCAL_ENDPOINT_ID;
          if (normalizedReqEndpoint === null) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid endpointId' }));
            return;
          }
          if (method !== 'GET' && method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Method not allowed' }));
            return;
          }

          let data;
          if (method === 'GET') {
            data = Object.fromEntries(parsedUrl.searchParams.entries());
          } else {
            let maxBodyBytes =
              parsedUrl.pathname === '/api/export-file'
                ? BRIDGE_MAX_EXPORT_BODY_BYTES
                : BRIDGE_MAX_BODY_BYTES;
            const chunks = [];
            let totalBytes = 0;
            let checkedSettingsExportPrefix = false;
            for await (const chunk of req) {
              const nextTotal = totalBytes + chunk.length;
              if (
                nextTotal > maxBodyBytes &&
                !checkedSettingsExportPrefix &&
                parsedUrl.pathname === '/api/settings' &&
                nextTotal <= BRIDGE_MAX_EXPORT_BODY_BYTES
              ) {
                checkedSettingsExportPrefix = true;
                const sampleParts = chunks.length > 0 ? [...chunks, chunk] : [chunk];
                const headBuf = Buffer.concat(sampleParts, Math.min(nextTotal, 512));
                const headStr = headBuf.toString('utf8').trimStart();
                if (/^\{\s*"__exportFileAction"\s*:\s*"(?:save|reveal)"/.test(headStr)) {
                  maxBodyBytes = BRIDGE_MAX_EXPORT_BODY_BYTES;
                }
              }
              totalBytes = nextTotal;
              if (totalBytes > maxBodyBytes) {
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Payload too large' }));
                req.destroy();
                return;
              }
              chunks.push(chunk);
            }
            try {
              const raw = Buffer.concat(chunks).toString('utf8').trim();
              data = raw ? JSON.parse(raw) : {};
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Invalid JSON body' }));
              return;
            }
            if (
              totalBytes > BRIDGE_MAX_BODY_BYTES &&
              parsedUrl.pathname === '/api/settings' &&
              (!data ||
                typeof data !== 'object' ||
                Array.isArray(data) ||
                typeof data.__exportFileAction !== 'string')
            ) {
              res.writeHead(413, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Payload too large' }));
              return;
            }
          }

          if (
            normalizedReqEndpoint &&
            normalizedReqEndpoint !== LOCAL_ENDPOINT_ID &&
            !getRegisteredRemoteEndpoint(normalizedReqEndpoint) &&
            !stopped
          ) {
            await waitForRemoteEndpointRegistration(normalizedReqEndpoint);
          }

          const out = await invokeApiHandler(parsedUrl.pathname, method, data, normalizedReqEndpoint);
          res.writeHead(out.status || 200, {
            'Content-Type': out.contentType || 'application/json',
            ...(out.headers || {}),
          });
          res.end(out.body);
        } catch (err) {
          if (res.destroyed || res.writableEnded) return;
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: 'Internal bridge error',
              detail: String(err?.message || err || ''),
            }));
          } else {
            res.end();
          }
        }
      });

      const listenOnLoopback = (targetPort) =>
        new Promise((resolve, reject) => {
          const onErr = (err) => {
            srv.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            srv.removeListener('error', onErr);
            resolve();
          };
          srv.once('error', onErr);
          srv.once('listening', onListening);
          srv.listen(targetPort, '127.0.0.1');
        });

      const preferredPort =
        Number.isInteger(persistedPort) && persistedPort >= 1024 && persistedPort <= 65535
          ? persistedPort
          : 0;
      if (preferredPort > 0) {
        try {
          await listenOnLoopback(preferredPort);
        } catch {
          await listenOnLoopback(0);
        }
      } else {
        await listenOnLoopback(0);
      }
      if (
        stopped ||
        startGen !== lifecycleGen ||
        (leaseFilePath && isLeaseOwnedByOtherLiveLeader(loadJson(leaseFilePath, null)))
      ) {
        await new Promise((resolve) => {
          srv.close(() => resolve());
          srv.closeIdleConnections?.();
        });
        return { port: 0, token: '' };
      }
      srv.unref?.();
      const addr = srv.address();
      bridgePort = typeof addr === 'object' && addr ? Number(addr.port || 0) : 0;
      server = srv;
      if ((started || Boolean(leaseFilePath)) && !initialOriginReconciled && !completedInitialSync) {
        seedLocalHubHttpOrigins();
      }
      if (leaseFilePath && bridgePort > 0) {
        saveJson(leaseFilePath, {
          pid: process.pid,
          bundleVersion: String(getBundleVersionFn() || ''),
          bridgePort,
          bridgeToken,
          updatedAtMs: Date.now(),
        });
      }
      return { port: bridgePort, token: bridgeToken };
    })().finally(() => {
      serverStartPromise = null;
    });

    return serverStartPromise;
  }

  function findActiveDevToolsPorts() {
    const candidates = resolveDevToolsPortCandidates(env, platform, homeDir);
    const ports = [];
    const seen = new Set();
    for (const filePath of candidates) {
      try {
        if (!existsSync(filePath)) continue;
        const port = parseDevToolsPortFile(readFileSync(filePath, 'utf8'));
        if (port && !seen.has(port)) {
          seen.add(port);
          ports.push(port);
        }
      } catch {
        // 忽略不可读候选文件
      }
    }
    const rawExplicitPorts = String(env?.ANTIGRAVITY_DEVTOOLS_PORT || '').trim();
    if (rawExplicitPorts) {
      for (const token of rawExplicitPorts.split(/[\s,]+/)) {
        if (!/^\d+$/.test(token)) continue;
        const p = Number(token);
        if (Number.isInteger(p) && p > 0 && p <= 65535 && !seen.has(p)) {
          seen.add(p);
          ports.push(p);
        }
      }
    }
    return ports;
  }

  async function listMainWindowTargets(cdpPort) {
    const { http } = await loadNodeDeps();
    const rawBody = await new Promise((resolve, reject) => {
      const url = `http://127.0.0.1:${cdpPort}/json/list`;
      const req = http.get(url, { signal: AbortSignal.timeout(1500) }, (res) => {
        res.on('error', reject);
        res.on('close', () => {
          if (!res.complete) reject(new Error('Incomplete CDP target list'));
        });
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`CDP HTTP ${res.statusCode}`));
          return;
        }
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve(text));
      });
      req.on('error', reject);
    });
    const parsed = JSON.parse(rawBody);
    if (!Array.isArray(parsed)) return [];
    return associateIdeIframeRoutes(
      parsed,
      parsed.filter(isAntigravityMainPageTarget),
      { lsAddr: lsRuntimeEndpoint.addr, cdpPort }
    );
  }

  function collectAllChatDebuggerUrls(mainTargets) {
    const urls = [];
    const seen = new Set();
    for (const t of mainTargets) {
      if (!Array.isArray(t?.ideChatTargets)) continue;
      for (const ct of t.ideChatTargets) {
        const wsUrl = String(ct?.webSocketDebuggerUrl || '').trim();
        if (wsUrl && !seen.has(wsUrl)) {
          seen.add(wsUrl);
          urls.push(wsUrl);
        }
      }
    }
    return urls;
  }

  async function collectAllMainWindowTargets(cdpPorts) {
    const settled = await Promise.allSettled(cdpPorts.map((p) => listMainWindowTargets(p)));
    let reachableCount = 0;
    let unreachableCount = 0;
    const reachablePorts = new Set();
    const unreachablePorts = new Set();
    const merged = [];
    const seenWs = new Set();
    for (let i = 0; i < settled.length; i += 1) {
      const item = settled[i];
      const port = cdpPorts[i];
      if (item.status === 'fulfilled') {
        reachableCount += 1;
        reachablePorts.add(port);
        for (const target of item.value) {
          const wsKey = String(target.webSocketDebuggerUrl || '');
          if (wsKey && !seenWs.has(wsKey)) {
            seenWs.add(wsKey);
            merged.push(target);
          }
        }
      } else {
        unreachableCount += 1;
        unreachablePorts.add(port);
      }
    }
    return { reachableCount, unreachableCount, reachablePorts, unreachablePorts, targets: merged };
  }

  async function evaluateOnTarget(wsUrl, expression, timeoutMsOverride = 0, signal = null) {
    const WS = WebSocketImpl || globalThis.WebSocket;
    if (typeof WS !== 'function') {
      throw new Error('WebSocket runtime unavailable');
    }
    if (signal?.aborted) {
      throw new Error('CDP Runtime.evaluate aborted');
    }
    const effectiveTimeoutMs = Math.max(150, Number(timeoutMsOverride) || cdpTimeoutMs);
    let ws = null;
    let timer = null;
    let onAbort = null;
    try {
      ws = new WS(wsUrl);
      const evalResult = await new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('CDP Runtime.evaluate timeout'));
        }, effectiveTimeoutMs);

        if (signal && typeof signal.addEventListener === 'function') {
          onAbort = () => {
            try {
              ws?.close?.();
            } catch {
              // 忽略中止关闭异常
            }
            reject(new Error('CDP Runtime.evaluate aborted'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const onOpen = () => {
          if (signal?.aborted) {
            try {
              ws?.close?.();
            } catch {
              // 忽略中止关闭异常
            }
            reject(new Error('CDP Runtime.evaluate aborted'));
            return;
          }
          try {
            ws.send(
              JSON.stringify({
                id: 1,
                method: 'Runtime.evaluate',
                params: {
                  expression,
                  returnByValue: true,
                  awaitPromise: true,
                },
              })
            );
          } catch (err) {
            reject(err);
          }
        };

        const onMessage = (ev) => {
          try {
            const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data || '');
            const msg = JSON.parse(raw);
            if (msg && msg.id === 1) {
              resolve(msg);
            }
          } catch {
            // 忽略无关事件帧
          }
        };

        const onError = (err) => {
          reject(err instanceof Error ? err : new Error('CDP WebSocket error'));
        };

        ws.addEventListener('open', onOpen, { once: true });
        ws.addEventListener('message', onMessage);
        ws.addEventListener('error', onError, { once: true });
      });
      return evalResult;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }

  function updateBridgeStatus(nextState, { enabled = true, aliveCount = 0, targets = 0, leasedBySelf = false, bundleVersion = '', prevLease = null } = {}) {
    lastBridgeStatus = {
      state: nextState,
      enabled: Boolean(enabled),
      aliveCount: Number(aliveCount || 0),
      targets: Number(targets || 0),
      argvUpdatedThisBoot: Boolean(argvUpdatedThisBoot),
      argvConfigured: Boolean(argvConfigured || launcherConfigured),
      launcherConfigured: Boolean(launcherConfigured || argvConfigured),
      hasReadOnlyShortcuts: Boolean(hasReadOnlyShortcuts),
      canRelaunch: Boolean(canRelaunch),
      updatedAtMs: Date.now(),
    };
    if (
      !stopped &&
      leasedBySelf &&
      leaseFilePath &&
      !isLeaseOwnedByOtherLiveLeader(loadJson(leaseFilePath, null), bundleVersion)
    ) {
      const effectivePort = bridgePort > 0 ? bridgePort : Number(prevLease?.bridgePort || 0) || 0;
      const effectiveToken = bridgeToken || String(prevLease?.bridgeToken || '');
      const sig = `${bundleVersion}:${effectivePort}:${effectiveToken}:${nextState}:${lastBridgeStatus.aliveCount}:${lastBridgeStatus.targets}:${lastBridgeStatus.argvUpdatedThisBoot ? 1 : 0}:${lastBridgeStatus.launcherConfigured ? 1 : 0}:${lastBridgeStatus.hasReadOnlyShortcuts ? 1 : 0}:${lastBridgeStatus.canRelaunch ? 1 : 0}`;
      if (sig !== lastPersistedLeaseSig) {
        const writeNowMs = Date.now();
        if (
          saveJson(leaseFilePath, {
            pid: process.pid,
            bundleVersion,
            bridgePort: effectivePort || undefined,
            bridgeToken: effectiveToken || undefined,
            syncState: lastBridgeStatus.state,
            aliveCount: lastBridgeStatus.aliveCount,
            targets: lastBridgeStatus.targets,
            argvUpdatedThisBoot: lastBridgeStatus.argvUpdatedThisBoot,
            argvConfigured: lastBridgeStatus.argvConfigured,
            launcherConfigured: lastBridgeStatus.launcherConfigured,
            hasReadOnlyShortcuts: lastBridgeStatus.hasReadOnlyShortcuts,
            canRelaunch: lastBridgeStatus.canRelaunch,
            updatedAtMs: writeNowMs,
          })
        ) {
          lastPersistedLeaseSig = sig;
          lastLeaseWriteAtMs = writeNowMs;
        }
      }
    }
  }

  function provisionHostLaunchersOnce({ fastCheckIfActive = false } = {}) {
    if (hostLauncherPromise) return hostLauncherPromise;
    hostLauncherPromise = (async () => {
      const ideRes = ensureIdeRemoteDebuggingArgv({ env, homeDir, enabled: true });
      const desktopRes = await ensureDesktopLaunchEntriesConfigured({
        enabled: true,
        fastCheckIfActive,
        env,
        platform,
        homeDir,
        execFileFn: launcherExecFileFn,
        fsOps: launcherFsOps,
        allowInTest: allowDesktopLauncherInTest,
      });
      if (ideRes.updated || desktopRes.updated) {
        argvUpdatedThisBoot = true;
      }
      if (ideRes.updated || ideRes.alreadyConfigured) {
        argvConfigured = true;
      }
      launcherConfigured = Boolean(
        desktopRes.updated || desktopRes.alreadyConfigured || desktopRes.configured
      );
      if (!desktopRes.fastPath) {
        hasReadOnlyShortcuts = Boolean(desktopRes.hasReadOnlyShortcuts);
      }
      lastLauncherProvisionAtMs = Date.now();
    })().finally(() => {
      hostLauncherPromise = null;
    });
    return hostLauncherPromise;
  }

  async function runSyncInternal({ forceReinject = false } = {}) {
    const runGen = lifecycleGen;
    const runSettingGen = settingGen;
    const curSettings = getSettingsFn() || {};
    const mountMode = normalizeWindowMountMode(
      curSettings.windowMountMode,
      curSettings.enableWindowOverlay
    );
    const enabled = Boolean(curSettings.enableWindowOverlay !== false && mountMode !== 'sidebar');
    const isStaleRun = () =>
      stopped || runGen !== lifecycleGen || (enabled && runSettingGen !== settingGen);
    if (isStaleRun()) return { ok: false, reason: 'stopped' };

    const runAbortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
    const runSignal = runAbortCtrl?.signal || null;
    currentSyncAbortCtrl = runAbortCtrl;
    const evalActive = (wsUrl, expr, timeoutOverride = 0, extraSignal = null) =>
      evaluateOnTarget(wsUrl, expr, timeoutOverride, extraSignal || runSignal);

    try {
      const bundleVersion = String(getBundleVersionFn() || '');
      if (bootBundleVersion && bundleVersion && bundleVersion !== String(bootBundleVersion)) {
        onVersionDrift?.();
        return { ok: false, reason: 'version_drift_restarting', injected: 0 };
      }

      if (!enabled) {
        dynamicOriginEntries.clear();
      }
    let leasedBySelf = false;
    let currentLease = null;
    if (enabled && leaseFilePath && !forceReinject) {
      const lease = loadJson(leaseFilePath, null);
      currentLease = lease;
      const leasePid = Number(lease?.pid || 0);
      const leaseUpdatedAtMs = Number(lease?.updatedAtMs || 0);
      const leaseAgeMs = leaseUpdatedAtMs > 0 ? Date.now() - leaseUpdatedAtMs : Number.POSITIVE_INFINITY;
      if (
        leasePid > 0 &&
        leasePid !== process.pid &&
        leaseAgeMs >= -BRIDGE_LEASE_CLOCK_SKEW_MS &&
        leaseAgeMs < BRIDGE_LEASE_TTL_MS &&
        isPidAlive(leasePid)
      ) {
        const leaseCmp = compareBundleVersions(lease?.bundleVersion, bundleVersion);
        if (leaseCmp > 0 && hasDiskVersionDrifted()) {
          onVersionDrift?.();
          return { ok: false, enabled: true, reason: 'older_than_leader', injected: 0 };
        }
        if (
          leaseCmp > 0 ||
          (leaseCmp === 0 &&
            (String(lease?.bundleVersion || '') === bundleVersion ||
              (parseBundleVersion(lease?.bundleVersion).mtimeMs > 0 &&
                parseBundleVersion(bundleVersion).mtimeMs > 0)))
        ) {
          const mergedConfigured = Boolean(
            lease?.launcherConfigured || lease?.argvConfigured || launcherConfigured || argvConfigured
          );
          lastBridgeStatus = {
            state: String(lease?.syncState || 'active'),
            enabled: Boolean(enabled),
            aliveCount: Number(lease?.aliveCount || 0),
            targets: Number(lease?.targets || 0),
            argvUpdatedThisBoot: Boolean(lease?.argvUpdatedThisBoot || argvUpdatedThisBoot),
            argvConfigured: mergedConfigured,
            launcherConfigured: mergedConfigured,
            hasReadOnlyShortcuts: Boolean(lease?.hasReadOnlyShortcuts || hasReadOnlyShortcuts),
            canRelaunch: Boolean(lease?.canRelaunch ?? canRelaunch),
            updatedAtMs: Date.now(),
          };
          return { ok: true, enabled: true, reason: 'follower_yield', leaderPid: leasePid, injected: 0 };
        }
      }
      leasedBySelf = true;
      const mergedLauncherConfigured = Boolean(argvConfigured || launcherConfigured);
      const effectivePort = bridgePort > 0 ? bridgePort : Number(lease?.bridgePort || 0) || 0;
      const effectiveToken = bridgeToken || String(lease?.bridgeToken || '');
      const nextLeaseSig = `${bundleVersion}:${effectivePort}:${effectiveToken}:${lastBridgeStatus.state}:${lastBridgeStatus.aliveCount}:${lastBridgeStatus.targets}:${Boolean(argvUpdatedThisBoot) ? 1 : 0}:${mergedLauncherConfigured ? 1 : 0}:${Boolean(hasReadOnlyShortcuts) ? 1 : 0}:${Boolean(canRelaunch) ? 1 : 0}`;
      const writeNowMs = Date.now();
      const shouldPersistLease =
        !lease ||
        leasePid !== process.pid ||
        nextLeaseSig !== lastPersistedLeaseSig ||
        writeNowMs - lastLeaseWriteAtMs >= LEASE_HEARTBEAT_MS;
      if (shouldPersistLease) {
        if (
          saveJson(leaseFilePath, {
            pid: process.pid,
            bundleVersion,
            bridgePort: effectivePort || undefined,
            bridgeToken: effectiveToken || undefined,
            syncState: lastBridgeStatus.state,
            aliveCount: lastBridgeStatus.aliveCount,
            targets: lastBridgeStatus.targets,
            argvUpdatedThisBoot: Boolean(argvUpdatedThisBoot),
            argvConfigured: mergedLauncherConfigured,
            launcherConfigured: mergedLauncherConfigured,
            hasReadOnlyShortcuts: Boolean(hasReadOnlyShortcuts),
            canRelaunch: Boolean(canRelaunch),
            updatedAtMs: writeNowMs,
          })
        ) {
          lastPersistedLeaseSig = nextLeaseSig;
          lastLeaseWriteAtMs = writeNowMs;
        }
      }
    }

    const shouldCheckLaunchers =
      enabled &&
      autoConfigureIdeArgv &&
      (lastLauncherProvisionAtMs === 0 ||
        Date.now() - lastLauncherProvisionAtMs >= launcherRecheckIntervalMs);
    const isInitialLauncherPass = lastLauncherProvisionAtMs === 0;

    const cdpPorts = findActiveDevToolsPorts();
    if (!cdpPorts.length) {
      if (isStaleRun()) return { ok: false, reason: 'stopped' };
      dynamicOriginEntries.clear();
      completedInitialSync = true;
      notifyOriginReconciled();
      pruneStaleRemoteEndpoints(new Set());
      const provPending = shouldCheckLaunchers
        ? provisionHostLaunchersOnce({ fastCheckIfActive: !isInitialLauncherPass })
        : hostLauncherPromise;
      if (provPending) {
        await provPending.catch(() => {});
      }
      if (isStaleRun()) return { ok: false, reason: 'stopped' };
      updateBridgeStatus(
        enabled ? 'no_devtools_port' : 'disabled',
        {
          enabled,
          leasedBySelf,
          bundleVersion,
          prevLease: currentLease,
        }
      );
      return { ok: false, enabled, reason: 'no_devtools_port', injected: 0 };
    }

    const { reachableCount, reachablePorts, unreachablePorts, targets } =
      await collectAllMainWindowTargets(cdpPorts);
    if (isStaleRun()) return { ok: false, reason: 'stopped' };
    if (reachableCount === 0) {
      if (!enabled) {
        dynamicOriginEntries.clear();
      } else {
        reconcileDynamicOrigins(new Map(), { reachablePorts, unreachablePorts });
      }
      completedInitialSync = true;
      notifyOriginReconciled();
      pruneStaleRemoteEndpoints(new Set());
      const provPending = shouldCheckLaunchers
        ? provisionHostLaunchersOnce({ fastCheckIfActive: !isInitialLauncherPass })
        : hostLauncherPromise;
      if (provPending) {
        await provPending.catch(() => {});
      }
      if (isStaleRun()) return { ok: false, reason: 'stopped' };
      updateBridgeStatus(
        enabled ? 'cdp_unreachable' : 'disabled',
        {
          enabled,
          leasedBySelf,
          bundleVersion,
          prevLease: currentLease,
        }
      );
      return { ok: false, enabled, reason: 'cdp_unreachable', injected: 0 };
    }

    if (shouldCheckLaunchers) {
      // 调试端口已正常连通时走纯 Node.js 零子进程快检（<2ms），仅在发现未配参快捷方式时才拉起 PowerShell
      void provisionHostLaunchersOnce({ fastCheckIfActive: true }).catch(() => {});
    }
    if (!targets.length) {
      if (!enabled) {
        dynamicOriginEntries.clear();
      } else {
        reconcileDynamicOrigins(new Map(), { reachablePorts, unreachablePorts });
      }
      completedInitialSync = true;
      notifyOriginReconciled();
      pruneStaleRemoteEndpoints(new Set());
      updateBridgeStatus(enabled ? 'no_targets' : 'disabled', {
        enabled,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled, reason: 'no_targets', injected: 0 };
    }

    if (!enabled && !hadInjectedTargets && !hadInjectedChatFrames && !forceReinject) {
      dynamicOriginEntries.clear();
      completedInitialSync = true;
      notifyOriginReconciled();
      pruneStaleRemoteEndpoints(new Set());
      updateBridgeStatus('disabled', {
        enabled: false,
        targets: targets.length,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled: false, removed: 0 };
    }

    const classifyExpr = `(() => {
      try {
        const cfg = typeof window !== 'undefined' && window.__APP_CONFIG__ && typeof window.__APP_CONFIG__ === 'object'
          ? window.__APP_CONFIG__
          : null;
        const q = typeof document !== 'undefined' && typeof document.querySelector === 'function'
          ? (sel) => { try { return Boolean(document.querySelector(sel)); } catch { return false; } }
          : () => false;
        return {
          origin: String((typeof window !== 'undefined' && window.location?.origin) || '').trim(),
          search: String((typeof window !== 'undefined' && window.location?.search) || '').trim(),
          title: String((typeof document !== 'undefined' && document?.title) || '').trim(),
          csrfToken: String(cfg?.csrfToken || '').trim(),
          appConfig: cfg ? {
            productName: String(cfg.productName || ''),
            appVersion: String(cfg.appVersion || ''),
            releaseChannel: String(cfg.releaseChannel || ''),
            isRemoteControl: cfg.isRemoteControl === true,
            isRemote: cfg.isRemote === true,
            isSsh: cfg.isSsh === true,
            connectionType: String(cfg.connectionType || ''),
            windowMode: String(cfg.windowMode || ''),
            sshHost: String(cfg.sshHost || ''),
            sshHostName: String(cfg.sshHostName || ''),
            sshAlias: String(cfg.sshAlias || ''),
            sshTarget: String(cfg.sshTarget || ''),
            remoteHost: String(cfg.remoteHost || ''),
            remoteAuthority: String(cfg.remoteAuthority || ''),
            remoteName: String(cfg.remoteName || ''),
          } : null,
          hostDom: {
            hasTitlebar: q('[class*="@container/titlebar"]'),
            hasAgentInputBox: q('[data-testid="agent-input-box"]'),
            hasAppLogoMenu: q('[data-testid="app-logo-menu-trigger"]'),
            hasConversationView: q('[data-testid="conversation-view"]'),
          },
        };
      } catch {
        return { origin: '', search: '', title: '', csrfToken: '', appConfig: null, hostDom: null };
      }
    })()`;

    const nowClassifyMs = Date.now();
    const localHubInfo =
      typeof getLocalHubPortsFn === 'function'
        ? getLocalHubPortsFn()
        : { allPorts: new Set(), httpPorts: new Set(), httpsPorts: new Set(), csrfTokens: new Set() };
    const probedByWsUrl = new Map();
    const desktopTargets = targets.filter((t) => !t.isIdeWorkbench && t.webSocketDebuggerUrl);
    const unanchoredIdeChats = [];
    const seenUnanchoredWs = new Set();
    for (const t of targets) {
      if (!t.isIdeWorkbench || !Array.isArray(t.ideChatTargets)) continue;
      for (const ct of t.ideChatTargets) {
        if (ct.hasVerifiedIdeAncestry === true) continue;
        const chatWs = String(ct.webSocketDebuggerUrl || '').trim();
        if (chatWs && !seenUnanchoredWs.has(chatWs)) {
          seenUnanchoredWs.add(chatWs);
          unanchoredIdeChats.push(ct);
        }
      }
    }

    const probeCandidate = async (candidate) => {
      const wsUrl = String(candidate.webSocketDebuggerUrl || '');
      const parsedTarget = parseLoopbackHttpUrl(candidate.url);
      const isHttpTarget = parsedTarget?.protocol === 'http:';
      const targetOriginKey = parsedTarget?.origin || String(candidate.url || '');
      const cacheKey = `${wsUrl}::${targetOriginKey}`;
      const cached = targetClassifyCache.get(cacheKey);
      if (cached && nowClassifyMs - cached.ts < 4000) {
        probedByWsUrl.set(wsUrl, cached.info);
        return;
      }
      try {
        const res = await evalActive(wsUrl, classifyExpr, 1800);
        const info = res?.result?.result?.value;
        if (info && typeof info === 'object') {
          probedByWsUrl.set(wsUrl, info);
          targetClassifyCache.set(cacheKey, { ts: nowClassifyMs, info });
        }
      } catch {
        // HTTP 目标探测失败时严格 fail-closed，不沿用过期身份缓存
        if (!isHttpTarget && cached?.info) {
          probedByWsUrl.set(wsUrl, cached.info);
        }
      }
    };

    await Promise.allSettled([
      ...desktopTargets.map(probeCandidate),
      ...unanchoredIdeChats.map(probeCandidate),
    ]);
    if (isStaleRun()) return { ok: false, reason: 'stopped' };

    if (targetClassifyCache.size > 64) {
      for (const [k, rec] of targetClassifyCache.entries()) {
        if (nowClassifyMs - rec.ts > 30_000) targetClassifyCache.delete(k);
      }
    }

    // 第二阶段身份过滤：仅放行通过 Antigravity Desktop 身份确认的桌面目标与 IDE Workbench 目标
    // 无 parentId 祖先链的 IDE 聊天目标同样必须通过独立身份印证，才具备 Origin 授权与注入资格
    const verifiedDesktopTargets = [];
    const verifiedTargets = [];
    for (const target of targets) {
      if (target.isIdeWorkbench) {
        const rawChatList = Array.isArray(target.ideChatTargets) ? target.ideChatTargets : [];
        target.verifiedIdeChatTargets = rawChatList.filter((ct) => {
          if (ct.hasVerifiedIdeAncestry === true) return true;
          const chatProbed = probedByWsUrl.get(String(ct.webSocketDebuggerUrl || '')) || null;
          return isConfirmedIdeChatTarget({
            chatTarget: ct,
            probedInfo: chatProbed,
            localHubInfo,
            lsAddr: lsRuntimeEndpoint.addr,
          });
        });
        target.verifiedIdeRouteCascadeId =
          target.verifiedRouteCascadeId ||
          target.verifiedIdeChatTargets.find((ct) => sanitizeRouteCascadeId(ct?.cascadeId))?.cascadeId ||
          '';
        verifiedTargets.push(target);
        continue;
      }
      const wsUrl = String(target.webSocketDebuggerUrl || '');
      const probedInfo = probedByWsUrl.get(wsUrl) || null;
      if (!isConfirmedDesktopTarget({ target, probedInfo, localHubInfo })) {
        continue;
      }
      const verifiedOrigin =
        parseLoopbackHttpUrl(probedInfo?.origin)?.origin ||
        parseLoopbackHttpUrl(target.url)?.origin ||
        '';
      target.verifiedOrigin = verifiedOrigin;
      verifiedDesktopTargets.push(target);
      verifiedTargets.push(target);
    }

    if (!verifiedTargets.length) {
      if (!enabled) {
        dynamicOriginEntries.clear();
      } else {
        reconcileDynamicOrigins(new Map(), { reachablePorts, unreachablePorts });
      }
      completedInitialSync = true;
      notifyOriginReconciled();
      pruneStaleRemoteEndpoints(new Set());
      updateBridgeStatus(enabled ? 'no_targets' : 'disabled', {
        enabled,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled, reason: 'no_targets', injected: 0 };
    }

    // 两趟分类：第一趟确认明确归属本机的 Desktop 窗口端口，第二趟据此精准识别 SSH 远端窗口
    const confirmedLocalPorts = new Set();
    for (const target of verifiedDesktopTargets) {
      const probedInfo = probedByWsUrl.get(String(target.webSocketDebuggerUrl || '')) || null;
      const firstPass = classifyWindowTargetEndpoint({
        target,
        probedInfo,
        localHubInfo,
        confirmedLocalPorts: null,
      });
      if (
        !firstPass.isRemote &&
        firstPass.originPort > 0 &&
        (localHubInfo?.allPorts?.has(firstPass.originPort) ||
          (firstPass.csrfToken && localHubInfo?.csrfTokens?.has(firstPass.csrfToken)))
      ) {
        confirmedLocalPorts.add(firstPass.originPort);
      }
    }

    const activeRemoteWsUrls = new Set();
    for (const target of verifiedTargets) {
      const wsUrl = String(target.webSocketDebuggerUrl || '');
      const probedInfo = probedByWsUrl.get(wsUrl) || null;
      const cls = classifyWindowTargetEndpoint({
        target,
        probedInfo,
        localHubInfo,
        confirmedLocalPorts,
      });
      if (cls.isRemote && wsUrl) {
        const ep = registerRemoteEndpoint({
          origin: cls.origin,
          baseUrl: cls.origin,
          csrfToken: cls.csrfToken,
          wsUrl,
          label: cls.hostLabel,
          stableHostKey: cls.stableHostKey,
        });
        target.endpointId = ep.id;
        target.isRemoteEndpoint = true;
        target.endpointLabel = ep.label;
        activeRemoteWsUrls.add(wsUrl);
      } else {
        target.endpointId = LOCAL_ENDPOINT_ID;
        target.isRemoteEndpoint = false;
        target.endpointLabel = '';
      }
    }

    const disposeExpr = `(() => {
      try {
        const existed = Boolean(${windowOverlayRef} || ${windowBridgeRef});
        ${windowOverlayRef}?.[${overlayMethods.dispose}]?.();
        delete ${windowOverlayRef};
        delete ${windowBridgeRef};
        return existed;
      } catch {
        return false;
      }
    })()`;

    async function disposeSingleTarget(wsUrl) {
      if (!wsUrl) return false;
      try {
        const res = await evaluateOnTarget(wsUrl, disposeExpr);
        return res?.result?.result?.value === true;
      } catch {
        return false;
      }
    }

    if (!enabled) {
      dynamicOriginEntries.clear();
      completedInitialSync = true;
      notifyOriginReconciled();
      pruneStaleRemoteEndpoints(activeRemoteWsUrls);
      if (!hadInjectedTargets && !hadInjectedChatFrames && !forceReinject) {
        updateBridgeStatus('disabled', {
          enabled: false,
          targets: verifiedTargets.length,
          leasedBySelf,
          bundleVersion,
          prevLease: currentLease,
        });
        return { ok: true, enabled: false, removed: 0 };
      }
      let removed = 0;
      const allDisposeUrls = [
        ...verifiedTargets.map((t) => String(t.webSocketDebuggerUrl || '')).filter(Boolean),
        ...collectAllChatDebuggerUrls(verifiedTargets),
      ];
      for (const wsUrl of new Set(allDisposeUrls)) {
        if (isStaleRun()) return { ok: false, reason: 'stopped' };
        if (await disposeSingleTarget(wsUrl)) removed += 1;
      }
      if (isStaleRun()) return { ok: false, reason: 'stopped' };
      hadInjectedTargets = false;
      hadInjectedChatFrames = false;
      updateBridgeStatus('disabled', {
        enabled: false,
        targets: verifiedTargets.length,
        leasedBySelf,
        bundleVersion,
        prevLease: currentLease,
      });
      return { ok: true, enabled: false, removed };
    }

    // 注入前更新精确动态 HTTP Origin 白名单（按 CDP 端口归属记录，仅含已验证的 HTTP Desktop 窗口与 IDE 聊天子视图）
    const nextOriginsByPort = new Map();
    const recordVerifiedHttpOrigin = (rawOriginOrUrl, ownerPort) => {
      const parsed = parseLoopbackHttpUrl(rawOriginOrUrl);
      if (!parsed || parsed.protocol !== 'http:') return;
      let portsSet = nextOriginsByPort.get(parsed.origin);
      if (!portsSet) {
        portsSet = new Set();
        nextOriginsByPort.set(parsed.origin, portsSet);
      }
      if (Number.isInteger(ownerPort) && ownerPort > 0) {
        portsSet.add(ownerPort);
      }
    };
    for (const target of verifiedTargets) {
      if (target.isIdeWorkbench) {
        const verifiedChats = Array.isArray(target.verifiedIdeChatTargets)
          ? target.verifiedIdeChatTargets
          : [];
        for (const ct of verifiedChats) {
          recordVerifiedHttpOrigin(ct?.origin || ct?.url, Number(ct?.cdpPort || target.cdpPort || 0));
        }
      } else {
        recordVerifiedHttpOrigin(target.verifiedOrigin || target.url, Number(target.cdpPort || 0));
      }
    }
    if (isStaleRun()) return { ok: false, reason: 'stopped' };
    reconcileDynamicOrigins(nextOriginsByPort, { reachablePorts, unreachablePorts });
    notifyOriginReconciled();

    const { port, token } = await ensureBridgeServer();
    if (isStaleRun() || !port || !token) return { ok: false, reason: 'stopped' };
    const domRouteExpr = buildDomRouteCascadeIdSnippet();
    const buildProbeExpr = (liveIdentityCheckJs) => `(() => {
      try {
        const liveOrigin = String((typeof window !== 'undefined' && window.location?.origin) || '').trim();
        const liveHref = String((typeof window !== 'undefined' && window.location?.href) || '').trim();
        if (!${liveIdentityCheckJs}) {
          return { identityMismatch: true, origin: liveOrigin, href: liveHref, alive: false, dockKind: '', visible: false, bundleVersion: '', bridgePort: 0, hasToken: false, transportMode: 'http', endpointId: ${JSON.stringify(LOCAL_ENDPOINT_ID)}, endpointLabel: '', hostRouteCascadeId: '', routeCascadeId: '', rpcBatch: [] };
        }
        const ov = ${windowOverlayRef};
        const br = ${windowBridgeRef};
        const alive = Boolean(ov && typeof ov[${overlayMethods.ensureAlive}] === 'function' && ov[${overlayMethods.ensureAlive}]());
        const dockKind = String(ov?.[${overlayMethods.getDockKind}]?.() || '');
        const clientMountMode = String(ov?.[${overlayMethods.getMountMode}]?.() || '');
        const visible = ${WINDOW_VISIBLE_EXPR};
        const rpcBatch = Array.isArray(br?.rpcQueue) && br.rpcQueue.length > 0
          ? br.rpcQueue.splice(0, 8)
          : [];
        const routeCascadeId = !alive || br?.isIdeChatFrame ? ${domRouteExpr} : null;
        return {
          identityMismatch: false,
          origin: liveOrigin,
          href: liveHref,
          alive,
          dockKind,
          clientMountMode,
          visible,
          bundleVersion: String(ov?.bundleVersion || ''),
          bridgePort: Number(br?.port || 0),
          hasToken: Boolean(br?.token),
          transportMode: String(br?.transportMode || 'http'),
          endpointId: String(br?.[${windowBridgeEndpointKey}] || ${JSON.stringify(LOCAL_ENDPOINT_ID)}),
          endpointLabel: String(br?.endpointLabel || ''),
          hostRouteCascadeId: String(br?.[${windowBridgeRouteKey}] || ''),
          routeCascadeId,
          rpcBatch,
        };
      } catch {
        return { identityMismatch: false, origin: '', href: '', alive: false, dockKind: '', visible: true, bundleVersion: '', bridgePort: 0, hasToken: false, transportMode: 'http', endpointId: ${JSON.stringify(LOCAL_ENDPOINT_ID)}, endpointLabel: '', hostRouteCascadeId: '', routeCascadeId: '', rpcBatch: [] };
      }
    })()`;

    const ideChatRouteProbeExpr = `(() => {
      try {
        const visible = ${WINDOW_VISIBLE_EXPR};
        const focused = Boolean(
          typeof document !== 'undefined' && typeof document.hasFocus === 'function' && document.hasFocus()
        );
        const routeCascadeId = ${domRouteExpr};
        return { routeCascadeId, visible, focused };
      } catch {
        return null;
      }
    })()`;

    const ideRouteProbeTimeoutMs = Math.max(
      500,
      Math.min(Number(cdpTimeoutMs) || IDE_ROUTE_PROBE_MAX_TIMEOUT_MS, IDE_ROUTE_PROBE_MAX_TIMEOUT_MS)
    );

    async function resolveIdeWorkbenchRouteId(targetObj) {
      const staticRouteId = sanitizeRouteCascadeId(
        targetObj?.verifiedIdeRouteCascadeId !== undefined
          ? targetObj.verifiedIdeRouteCascadeId
          : targetObj?.ideRouteCascadeId
      );
      const chatList = Array.isArray(targetObj?.verifiedIdeChatTargets)
        ? targetObj.verifiedIdeChatTargets
        : Array.isArray(targetObj?.ideChatTargets)
          ? targetObj.ideChatTargets
          : [];
      const probeUrls = chatList
        .map((chatTarget) => String(chatTarget?.webSocketDebuggerUrl || '').trim())
        .filter(Boolean);
      if (probeUrls.length === 0) return staticRouteId || (chatList.length ? null : '');

      const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      const onRunAbort = abortCtrl ? () => abortCtrl.abort() : null;
      if (runSignal && onRunAbort) {
        if (runSignal.aborted) abortCtrl.abort();
        else runSignal.addEventListener('abort', onRunAbort, { once: true });
      }
      const results = new Array(probeUrls.length).fill(null);
      let settledCount = 0;
      let resolved = false;

      return new Promise((resolve) => {
        const cleanupRunAbort = () => {
          if (runSignal && onRunAbort) {
            runSignal.removeEventListener('abort', onRunAbort);
          }
        };
        const pickBest = () => {
          let bestRouteId = '';
          let bestRank = 0;
          for (const item of results) {
            if (!item || !item.cid) continue;
            if (item.rank > bestRank) {
              bestRank = item.rank;
              bestRouteId = item.cid;
              if (bestRank === 3) break;
            }
          }
          if (bestRouteId) return bestRouteId;
          // An empty route is authoritative only after the views reported no open chat.
          return results.every((item) => item?.cid === '') ? '' : staticRouteId || null;
        };

        const finishEarly = (routeId) => {
          if (resolved) return;
          resolved = true;
          cleanupRunAbort();
          try {
            abortCtrl?.abort();
          } catch {
            // 忽略中止异常
          }
          resolve(routeId);
        };

        probeUrls.forEach((chatWsUrl, idx) => {
          evalActive(
            chatWsUrl,
            ideChatRouteProbeExpr,
            ideRouteProbeTimeoutMs,
            abortCtrl?.signal || null
          )
            .then((res) => {
              const val = res?.result?.result?.value;
              const cid = sanitizeRouteCascadeId(val?.routeCascadeId);
              if (cid || val?.routeCascadeId === '') {
                const rank = val?.focused && val?.visible ? 3 : val?.visible ? 2 : 1;
                results[idx] = { cid, rank };
                if (cid && rank === 3) {
                  finishEarly(cid);
                }
              }
            })
            .catch(() => {
              // 单个聊天子视图探测异常、超时或提前中止均不阻断其他视图及静态路由兜底
            })
            .finally(() => {
              settledCount += 1;
              if (!resolved && settledCount === probeUrls.length) {
                resolved = true;
                cleanupRunAbort();
                resolve(pickBest());
              }
            });
        });
      });
    }

    let cachedAssetsPromise = null;
    const getCachedAssets = () => {
      if (!cachedAssetsPromise) {
        cachedAssetsPromise = Promise.all([readAssetFn('styles.css'), readAssetFn('app.js')]).then(
          ([stylesCss, appJs]) => ({ stylesCss, appJs })
        );
      }
      return cachedAssetsPromise;
    };
    let injected = 0;
    let aliveCount = 0;
    let relayedRpcCount = 0;
    let sawCdpTransport = false;

    async function syncSingleTarget(targetObj, { ideRouteOverride = null, isIdeChatFrame = false } = {}) {
      if (isStaleRun()) return { alive: false, dockKind: '', visible: false };
      const wsUrl = String(targetObj?.webSocketDebuggerUrl || '').trim();
      if (!wsUrl) return { alive: false, dockKind: '', visible: false };
      let probedRouteId = '';
      let ideRouteId = ideRouteOverride == null ? null : sanitizeRouteCascadeId(ideRouteOverride);
      const targetEndpointId = String(targetObj.endpointId || LOCAL_ENDPOINT_ID);
      const targetIsRemote = Boolean(targetObj.isRemoteEndpoint && targetEndpointId !== LOCAL_ENDPOINT_ID);
      const targetEndpointLabel = targetIsRemote ? String(targetObj.endpointLabel || 'SSH') : '';
      const isWorkbenchTarget = Boolean(targetObj.isIdeWorkbench && !isIdeChatFrame);
      const expectedOrigin = isWorkbenchTarget
        ? ''
        : parseLoopbackHttpUrl(targetObj?.verifiedOrigin || targetObj?.origin || targetObj?.url)?.origin || '';
      const liveIdentityCheckJs = isWorkbenchTarget
        ? `(typeof window === 'undefined' || !window.location?.href || ${IDE_WORKBENCH_URL_RE.toString()}.test(String(window.location.href)))`
        : `(!${JSON.stringify(expectedOrigin)} || typeof window === 'undefined' || !window.location?.origin || window.location.origin === ${JSON.stringify(expectedOrigin)})`;

      if (!forceReinject) {
        const probeRes = await evalActive(wsUrl, buildProbeExpr(liveIdentityCheckJs));
        if (isStaleRun()) return { alive: false, dockKind: '', visible: false };
        const snap = probeRes?.result?.result?.value;
        const liveOrigin = String(snap?.origin || '').trim();
        const liveHref = String(snap?.href || '').trim();
        if (snap?.identityMismatch === true) {
          return { alive: false, dockKind: '', visible: false };
        }
        if (isWorkbenchTarget && liveHref && !IDE_WORKBENCH_URL_RE.test(liveHref)) {
          return { alive: false, dockKind: '', visible: false };
        }
        if (expectedOrigin && liveOrigin && liveOrigin !== expectedOrigin) {
          return { alive: false, dockKind: '', visible: false };
        }
        probedRouteId = sanitizeRouteCascadeId(snap?.routeCascadeId);
        if (snap && snap.alive === true) {
          if (isIdeChatFrame && typeof snap.routeCascadeId === 'string') ideRouteId = probedRouteId;
          const snapCmp = compareBundleVersions(snap.bundleVersion, bundleVersion);
          if (snapCmp > 0 && hasDiskVersionDrifted()) {
            onVersionDrift?.();
            aliveCount += 1;
            return {
              alive: true,
              dockKind: String(snap.dockKind || ''),
              visible: snap.visible !== false,
            };
          }
          if (snap.bundleVersion === bundleVersion) {
            const snapEndpointId = String(snap.endpointId || LOCAL_ENDPOINT_ID);
            const snapEndpointLabel = String(snap.endpointLabel || '');
            if (
              snap.bridgePort !== port ||
              snap.hasToken !== true ||
              snapEndpointId !== targetEndpointId ||
              snapEndpointLabel !== targetEndpointLabel
            ) {
              const rebindExpr = `(() => {
                if (!${liveIdentityCheckJs}) {
                  return { ok: false, identityMismatch: true };
                }
                const ov = ${windowOverlayRef};
                if (!ov || typeof ov[${overlayMethods.updateBridge}] !== 'function') {
                  return { ok: false };
                }
                ov[${overlayMethods.updateBridge}](${JSON.stringify({
                  port,
                  token,
                  [WINDOW_BRIDGE_ENDPOINT_KEY]: targetEndpointId,
                  isRemoteEndpoint: targetIsRemote,
                  endpointLabel: targetEndpointLabel,
                })});
                return { ok: true };
              })()`;
              const rebindRes = await evalActive(wsUrl, rebindExpr);
              if (isStaleRun() || rebindRes?.result?.result?.value?.ok !== true) {
                return { alive: false, dockKind: '', visible: false };
              }
            }
            let effectiveDockKind = String(snap.dockKind || '');
            if (snap.clientMountMode && snap.clientMountMode !== mountMode) {
              const modeSyncExpr = `(() => {
                if (!${liveIdentityCheckJs}) return null;
                const overlay = ${windowOverlayRef};
                overlay?.[${overlayMethods.applyMountMode}]?.(${JSON.stringify(mountMode)});
                return String(overlay?.[${overlayMethods.getDockKind}]?.() || '');
              })()`;
              const modeRes = await evalActive(wsUrl, modeSyncExpr);
              if (isStaleRun()) return { alive: false, dockKind: '', visible: false };
              if (modeRes?.result?.result?.value === null) {
                return { alive: false, dockKind: '', visible: false };
              }
              if (typeof modeRes?.result?.result?.value === 'string') {
                effectiveDockKind = modeRes.result.result.value;
              }
            }
            if (
              (targetObj.isIdeWorkbench || isIdeChatFrame) &&
              ideRouteId !== null &&
              String(snap.hostRouteCascadeId || '') !== ideRouteId
            ) {
              const routeSyncExpr = `(() => {
                if (!${liveIdentityCheckJs}) return false;
                const bridge = ${windowBridgeRef};
                if (bridge) bridge[${windowBridgeRouteKey}] = ${JSON.stringify(ideRouteId)};
                ${windowOverlayRef}?.[${overlayMethods.syncHostRoute}]?.();
                return true;
              })()`;
              const routeRes = await evalActive(wsUrl, routeSyncExpr);
              if (isStaleRun() || routeRes?.result?.result?.value === false) {
                return { alive: false, dockKind: '', visible: false };
              }
            }
            if (snapEndpointId === targetEndpointId && Array.isArray(snap.rpcBatch) && snap.rpcBatch.length > 0) {
              sawCdpTransport = true;
              const heartbeatAcquired =
                leasedBySelf && leaseFilePath && !isStaleRun()
                  ? startLeaseHeartbeat({ runGen, runSettingGen, bundleVersion })
                  : false;
              let deliverFailed = false;
              let deliveredInBatch = 0;
              const deliverSingleResult = async (resultItem) => {
                if (isStaleRun()) return false;
                const deliverExpr = `(() => {
                  if (!${liveIdentityCheckJs}) return false;
                  ${windowOverlayRef}?.[${overlayMethods.deliverRpc}]?.(${JSON.stringify([resultItem])});
                  return true;
                })()`;
                const deliverRes = await evalActive(wsUrl, deliverExpr);
                if (isStaleRun() || deliverRes?.result?.result?.value !== true) {
                  deliverFailed = true;
                  return false;
                }
                deliveredInBatch += 1;
                return true;
              };
              try {
                await executeRpcBatch(snap.rpcBatch, targetEndpointId, {
                  onItemResult: deliverSingleResult,
                  isAborted: () => deliverFailed || isStaleRun(),
                });
              } finally {
                if (heartbeatAcquired) stopLeaseHeartbeat();
              }
              if (isStaleRun() || deliverFailed) {
                return { alive: false, dockKind: '', visible: false };
              }
              relayedRpcCount += deliveredInBatch;
            }
            aliveCount += 1;
            if (isIdeChatFrame) {
              hadInjectedChatFrames = true;
            } else {
              hadInjectedTargets = true;
            }
            if (snap.transportMode === 'cdp') {
              sawCdpTransport = true;
            }
            return {
              alive: true,
              dockKind: effectiveDockKind,
              visible: snap.visible !== false,
            };
          }
        }
      }

      if (isStaleRun()) return { alive: false, dockKind: '', visible: false };
      // Only verified targets reach this point. Don't hold a window behind a slow LS.
      const routeMatch = String(targetObj.url || '').match(/\/c\/([a-f0-9-]{36})(?:[/?#]|$)/i);
      const targetConvId = routeMatch ? routeMatch[1] : ideRouteId || probedRouteId || '';
      const prefetch = Promise.resolve().then(() => {
        if (isStaleRun()) return null;
        return invokeApiHandler('/api/telemetry', 'GET', {
          conversationId: targetConvId,
          range: 'today',
          scope: 'capsule',
          stepDetails: 'display',
          stepRevision: '',
        }, targetEndpointId);
      }).then((out) => {
        if (Number(out?.status || 200) !== 200 || !out?.body) return null;
        return JSON.parse(out.body);
      }).catch(() => null);
      let deadline;
      let loadedAssets;
      let initialTelemetry;
      try {
        const budget = new Promise((resolve) => {
          deadline = setTimeout(resolve, 120, null);
        });
        [loadedAssets, initialTelemetry] = await Promise.all([
          getCachedAssets(),
          Promise.race([prefetch, budget]),
        ]);
      } finally {
        clearTimeout(deadline);
      }
      if (isStaleRun()) return { alive: false, dockKind: '', visible: false };

      const bridgeConfigJson = JSON.stringify({
        port,
        token,
        bundleVersion,
        platform: String(platform || ''),
        mountMode,
        [WINDOW_BRIDGE_ENDPOINT_KEY]: targetEndpointId,
        isRemoteEndpoint: targetIsRemote,
        endpointLabel: targetEndpointLabel,
        [WINDOW_BRIDGE_ROUTE_KEY]: ideRouteId || probedRouteId || '',
        isIdeChatFrame: Boolean(isIdeChatFrame),
        stylesCss: loadedAssets.stylesCss,
        initialTelemetry,
      });
      const injectionScript = `(() => {
        if (!${liveIdentityCheckJs}) {
          return { alive: false, dockKind: '', visible: false, originMismatch: true };
        }
        ${windowBridgeRef} = ${bridgeConfigJson};
        ${loadedAssets.appJs}
        const ov = ${windowOverlayRef};
        const alive = Boolean(ov?.[${overlayMethods.ensureAlive}]?.());
        const visible = Boolean(
          (window.innerWidth === undefined || Number(window.innerWidth) > 80) &&
          (window.innerHeight === undefined || Number(window.innerHeight) > 80) &&
          !(typeof document !== 'undefined' && document?.hidden === true)
        );
        return { alive, dockKind: String(ov?.[${overlayMethods.getDockKind}]?.() || ''), visible };
      })();`;

      if (isIdeChatFrame) {
        hadInjectedChatFrames = true;
      } else {
        hadInjectedTargets = true;
      }
      const evalRes = await evalActive(wsUrl, injectionScript);
      if (isStaleRun()) return { alive: false, dockKind: '', visible: false };
      const evalVal = evalRes?.result?.result?.value;
      const isInjectedAlive =
        Boolean(evalRes && !evalRes.error && !evalRes.result?.exceptionDetails) &&
        (evalVal === true || evalVal?.alive === true);
      if (isInjectedAlive) {
        injected += 1;
        aliveCount += 1;
        return {
          alive: true,
          dockKind: typeof evalVal === 'object' && evalVal ? String(evalVal.dockKind || '') : '',
          visible: typeof evalVal === 'object' && evalVal ? evalVal.visible !== false : true,
        };
      }
      return { alive: false, dockKind: '', visible: false };
    }

    if (mountMode !== 'composer' && (hadInjectedChatFrames || forceReinject)) {
      for (const chatWsUrl of collectAllChatDebuggerUrls(verifiedTargets)) {
        if (isStaleRun()) return { ok: false, reason: 'stopped' };
        await disposeSingleTarget(chatWsUrl);
      }
      hadInjectedChatFrames = false;
    }

    // 各已验证窗口相互独立，并发巡检与投递 CDP RPC，防止单个慢速 SSH 窗口阻塞其他本地/IDE 窗口。
    await Promise.allSettled(
      verifiedTargets.map(async (target) => {
        if (isStaleRun()) return;
        try {
          if (mountMode === 'composer' && target.isIdeWorkbench) {
            const chatList = Array.isArray(target.verifiedIdeChatTargets)
              ? target.verifiedIdeChatTargets
              : [];
            let chatComposerActive = false;
            for (const chatTarget of chatList) {
              if (isStaleRun()) return;
              if (!chatTarget.webSocketDebuggerUrl) continue;
              try {
                const chatState = await syncSingleTarget(chatTarget, {
                  ideRouteOverride: chatTarget.cascadeId || target.verifiedIdeRouteCascadeId,
                  isIdeChatFrame: true,
                });
                if (chatState.alive && chatState.visible && chatState.dockKind === 'composer') {
                  chatComposerActive = true;
                }
              } catch {
                // 单个聊天子视图异常不阻断主窗口兜底
              }
            }
            if (isStaleRun()) return;
            if (chatComposerActive) {
              await disposeSingleTarget(target.webSocketDebuggerUrl);
            } else {
              const ideRouteOverride = await resolveIdeWorkbenchRouteId(target);
              await syncSingleTarget(target, { ideRouteOverride });
            }
            return;
          }

          const ideRouteOverride = target.isIdeWorkbench
            ? await resolveIdeWorkbenchRouteId(target)
            : '';
          await syncSingleTarget(target, { ideRouteOverride });
        } catch {
          // 单个窗口注入异常不阻断其他窗口
        }
      })
    );

    if (isStaleRun()) return { ok: false, reason: 'stopped' };
    completedInitialSync = true;
    pruneStaleRemoteEndpoints(activeRemoteWsUrls);
    cdpFallbackActive = sawCdpTransport;
    updateBridgeStatus(aliveCount > 0 ? 'active' : 'no_targets', {
      enabled: true,
      aliveCount,
      targets: verifiedTargets.length,
      leasedBySelf,
      bundleVersion,
      prevLease: currentLease,
    });
    return {
      ok: true,
      enabled: true,
      port,
      targets: verifiedTargets.length,
      injected,
      aliveCount,
      relayedRpcCount,
    };
    } finally {
      if (currentSyncAbortCtrl === runAbortCtrl) {
        currentSyncAbortCtrl = null;
      }
    }
  }

  async function invokeRemoteWindowRpc(endpoint, method, body, timeoutMs = 5000) {
    const wsUrls = getRemoteEndpointTargetWsUrls(endpoint);
    if (wsUrls.length === 0) {
      throw new Error(`No live CDP target for remote endpoint ${endpoint?.id || ''}`);
    }
    const totalTimeoutMs = Math.max(300, Math.min(30000, Number(timeoutMs) || 5000));
    const deadlineMs = Date.now() + totalTimeoutMs;
    let lastError = null;
    for (let i = 0; i < wsUrls.length; i += 1) {
      const wsUrl = wsUrls[i];
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs < 180) {
        break;
      }
      const remainingTargets = wsUrls.length - i;
      const targetBudgetMs =
        remainingTargets > 1
          ? Math.min(remainingMs, Math.max(180, Math.floor(remainingMs / remainingTargets)))
          : remainingMs;
      const evalTimeoutMs = Math.max(150, Math.min(remainingMs, targetBudgetMs));
      const attemptTimeoutMs = Math.max(
        150,
        evalTimeoutMs - Math.min(500, Math.floor(evalTimeoutMs * 0.2))
      );
      const targetRec = endpoint?.targets instanceof Map ? endpoint.targets.get(wsUrl) : null;
      const expectedOrigin = String(
        targetRec?.origin || targetRec?.baseUrl || endpoint?.origin || endpoint?.baseUrl || ''
      ).trim();
      const expr = buildWindowRemoteRpcExpression(method, body, attemptTimeoutMs, expectedOrigin);
      try {
        const res = await evaluateOnTarget(wsUrl, expr, evalTimeoutMs);
        if (res?.error || res?.result?.exceptionDetails) {
          lastError = new Error(
            res?.error?.message ||
              res?.result?.exceptionDetails?.text ||
              'CDP remote RPC evaluation exception'
          );
          continue;
        }
        const val = res?.result?.result?.value;
        if (val && val.ok === true) {
          return val.data ?? {};
        }
        lastError = new Error(val?.error || `Remote window RPC ${method} failed (${val?.status || 0})`);
        if (val?.appError) {
          lastError.isRemoteAppError = true;
          throw lastError;
        }
      } catch (err) {
        lastError = err;
        if (err?.isRemoteAppError) {
          throw err;
        }
      }
    }
    throw lastError || new Error(`Remote window RPC ${method} failed`);
  }

  if (bindRemoteRpcInvoker) {
    setRemoteWindowRpcInvoker(invokeRemoteWindowRpc);
  }

  function syncAllWindows(opts = {}) {
    const prev = syncInFlight || Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => runSyncInternal(opts));
    const tracked = run.finally(() => {
      if (syncInFlight === tracked) {
        syncInFlight = null;
      }
    });
    syncInFlight = tracked;
    return tracked;
  }

  function scheduleNextPoll() {
    if (stopped) return;
    if (pollTimer) clearTimeout(pollTimer);
    const delayMs = cdpFallbackActive ? fastPollIntervalMs : pollIntervalMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      syncAllWindows()
        .catch(() => {})
        .finally(() => {
          scheduleNextPoll();
        });
    }, delayMs);
    pollTimer.unref?.();
  }

  function start() {
    lifecycleGen += 1;
    stopped = false;
    started = true;
    completedInitialSync = false;
    initialOriginReconciled = false;
    if (bindRemoteRpcInvoker) {
      setRemoteWindowRpcInvoker(invokeRemoteWindowRpc);
    }
    if (initialTimer) clearTimeout(initialTimer);
    if (pollTimer) clearTimeout(pollTimer);

    if (leaseFilePath) {
      const curSettings = getSettingsFn() || {};
      const mountMode = normalizeWindowMountMode(
        curSettings.windowMountMode,
        curSettings.enableWindowOverlay
      );
      if (
        curSettings.enableWindowOverlay !== false &&
        mountMode !== 'sidebar' &&
        !isLeaseOwnedByOtherLiveLeader(loadJson(leaseFilePath, null))
      ) {
        ensureBridgeServer().catch(() => {});
      }
    }

    initialTimer = setTimeout(() => {
      initialTimer = null;
      syncAllWindows()
        .catch(() => {})
        .finally(() => {
          scheduleNextPoll();
        });
    }, 120);
    initialTimer.unref?.();
  }

  async function stop({ disposeWindows = false } = {}) {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    lifecycleGen += 1;
    stopped = true;
    started = false;
    completedInitialSync = false;
    stopLeaseHeartbeat({ force: true });
    remoteEndpointRecoveryCooldown.clear();
    dynamicOriginEntries.clear();
    notifyOriginReconciled();
    initialOriginReconciled = false;

    const releaseOwnedLease = (stickyPort = bridgePort) => {
      if (!leaseFilePath) return;
      try {
        const curLease = loadJson(leaseFilePath, null);
        if (curLease && Number(curLease.pid || 0) === process.pid) {
          saveJson(leaseFilePath, {
            ...curLease,
            pid: 0,
            updatedAtMs: 0,
            bridgePort: stickyPort > 0 ? stickyPort : curLease.bridgePort,
            bridgeToken: bridgeToken || curLease.bridgeToken,
          });
        }
      } catch {
        // 忽略停止时释放租约异常
      }
    };
    // 在排空在途请求与关闭监听之前立即释放租约所有权，
    // 防止慢速 HTTP 请求拖住 stop() 超过 Worker 1200ms 优雅退出上限导致残留活租约。
    releaseOwnedLease(bridgePort);
    try {
      currentSyncAbortCtrl?.abort();
    } catch {
      // 忽略中止异常
    }
    if (syncInFlight) {
      let waitTimer = null;
      try {
        await Promise.race([
          syncInFlight.catch(() => {}),
          new Promise((resolve) => {
            waitTimer = setTimeout(resolve, 250);
            waitTimer.unref?.();
          }),
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
    }

    if (disposeWindows && (hadInjectedTargets || hadInjectedChatFrames)) {
      try {
        const cdpPorts = findActiveDevToolsPorts();
        if (cdpPorts.length) {
          const { targets } = await collectAllMainWindowTargets(cdpPorts).catch(() => ({
            targets: [],
          }));
          const disposeExpr = `(() => {
            try {
              ${windowOverlayRef}?.[${overlayMethods.dispose}]?.();
              delete ${windowOverlayRef};
              delete ${windowBridgeRef};
              return true;
            } catch {
              return false;
            }
          })()`;
          const allUrls = [
            ...targets.map((t) => String(t.webSocketDebuggerUrl || '')).filter(Boolean),
            ...collectAllChatDebuggerUrls(targets),
          ];
          for (const wsUrl of new Set(allUrls)) {
            await evaluateOnTarget(wsUrl, disposeExpr).catch(() => {});
          }
        }
      } catch {
        // 忽略退出清理异常
      }
    }
    hadInjectedTargets = false;
    hadInjectedChatFrames = false;
    if (bindRemoteRpcInvoker) {
      setRemoteWindowRpcInvoker(null);
    }
    if (serverStartPromise) {
      await serverStartPromise.catch(() => {});
    }
    const prevBridgePort = bridgePort;
    if (server) {
      const srv = server;
      server = null;
      bridgePort = 0;
      let closeDrainTimer = null;
      let forceResolveTimer = null;
      try {
        await Promise.race([
          new Promise((resolve) => {
            srv.close(() => resolve());
            srv.closeIdleConnections?.();
          }),
          new Promise((resolve) => {
            closeDrainTimer = setTimeout(() => {
              srv.closeAllConnections?.();
              forceResolveTimer = setTimeout(resolve, 100);
              forceResolveTimer.unref?.();
            }, 350);
            closeDrainTimer.unref?.();
          }),
        ]);
      } finally {
        if (closeDrainTimer) clearTimeout(closeDrainTimer);
        if (forceResolveTimer) clearTimeout(forceResolveTimer);
      }
    }
    releaseOwnedLease(prevBridgePort);
  }

  function notifySettingChanged(enabled) {
    if (!enabled) {
      settingGen += 1;
      dynamicOriginEntries.clear();
      try {
        currentSyncAbortCtrl?.abort();
      } catch {
        // 忽略中止异常
      }
      hadInjectedTargets = true;
      hadInjectedChatFrames = true;
      if (autoConfigureIdeArgv) {
        launcherConfigured = false;
        hasReadOnlyShortcuts = false;
        lastLauncherProvisionAtMs = 0;
        void ensureDesktopLaunchEntriesConfigured({
          enabled: false,
          env,
          platform,
          homeDir,
          execFileFn: launcherExecFileFn,
          fsOps: launcherFsOps,
          allowInTest: allowDesktopLauncherInTest,
        }).catch(() => {});
      }
    } else {
      lastLauncherProvisionAtMs = 0;
      hadInjectedChatFrames = true;
    }
    return syncAllWindows({ forceReinject: false }).catch(() => ({ ok: false }));
  }

  return {
    ensureBridgeServer,
    syncAllWindows,
    invokeRemoteWindowRpc,
    notifySettingChanged,
    start,
    stop,
    getBridgeInfo: () => ({ port: bridgePort, token: bridgeToken, running: Boolean(server) }),
    getBridgeStatus: () => ({
      ...lastBridgeStatus,
    }),
  };
}

let defaultBridgeController = null;

/**
 * 读取进程级默认双栖桥接器的最新同步健康度快照（供 `/api/telemetry` 与偏好设置面板诊断使用）。
 */
export function getDefaultWindowBridgeStatus() {
  if (!defaultBridgeController) {
    return {
      state: 'pending',
      enabled: true,
      aliveCount: 0,
      targets: 0,
      argvUpdatedThisBoot: false,
      argvConfigured: false,
      launcherConfigured: false,
      hasReadOnlyShortcuts: false,
      canRelaunch: false,
      updatedAtMs: 0,
    };
  }
  return defaultBridgeController.getBridgeStatus();
}

/**
 * 启动进程级默认的双栖窗口桥接控制器（幂等）。
 *
 * @param {Parameters<typeof createWindowBridgeController>[0]} options
 */
export function startDefaultWindowBridge(options) {
  if (!defaultBridgeController) {
    defaultBridgeController = createWindowBridgeController({
      leaseFilePath: join(DATA_DIR, 'window-bridge-lease.json'),
      bindRemoteRpcInvoker: true,
      ...options,
    });
    defaultBridgeController.start();
  }
  return defaultBridgeController;
}

/**
 * 在用户保存设置切换 `enableWindowOverlay` 时立即同步所有打开的主窗口挂载状态。
 *
 * @param {boolean} enabled
 */
export function notifyWindowOverlaySetting(enabled) {
  if (!defaultBridgeController) return Promise.resolve({ ok: false });
  return defaultBridgeController.notifySettingChanged(enabled);
}
