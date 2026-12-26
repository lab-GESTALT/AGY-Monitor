import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { MockMutationObserver, createMockDom } from './mock-dom.mjs';
import {
  associateIdeIframeRoutes,
  buildWindowRemoteRpcExpression,
  compareBundleVersions,
  createWindowBridgeController,
  ensureIdeRemoteDebuggingArgv,
  ensureRemoteDebuggingInArgvText,
  extractIdeExtensionCascadeId,
  isAllowedBridgeOrigin,
  isAntigravityMainPageTarget,
  isConfirmedDesktopTarget,
  isConfirmedIdeChatTarget,
  isIdeExtensionChatTarget,
  parseDevToolsPortFile,
  resolveDevToolsPortCandidates,
  resolveIdeArgvPath,
} from '../backend/window-bridge.mjs';
import {
  buildSanitizedDesktopRelaunchEnv,
  buildWindowsRelaunchInnerScript,
  ensureDesktopLaunchEntriesConfigured,
  ensureRemoteDebugFlagInArgs,
  inspectWindowsLnkBuffer,
  patchLinuxDesktopEntryText,
  probeWindowsShortcutsFast,
  resolveDesktopHostExecutable,
  resolveWindowsPowerShellExecutable,
  triggerDesktopHostRelaunch,
} from '../backend/desktop-launcher-config.mjs';
import {
  discoverAntigravityLsEndpoint,
  parseLinuxProcNetTcpPorts,
  parseLsArgsFromCommandLine,
  parseSsListeningPorts,
} from '../backend/ls-discovery.mjs';
import {
  createStandaloneWebServer,
  isLoopbackBindHost,
  parseStandaloneCliArgs,
} from '../backend/standalone-server.mjs';
import { handleMcpJsonRpcMessage } from '../mcp-entry.mjs';
import { computeCapsuleLayoutMode } from '../src/components/layout/WindowOverlayShell.js';
import { callSidecarApi, deliverCdpBridgeResponses } from '../src/core/httpClient.js';
import { isLocalHostRequest, isTrustedSidecarRequest } from '../backend/http-helpers.mjs';
import {
  getCacheToneClass,
  getSpeedToneClass,
  getStepCostToneClass,
  getTtftToneClass,
} from '../src/core/formatters.js';
import { setI18nLanguage } from '../src/i18n/index.js';
import {
  resolveCapsuleMetricPresentation,
  resolveOverviewMetricCell,
} from '../src/registries/metricRegistry.js';
import { backendHarness } from './backend-harness.mjs';

test('Bridge transport protects non-idempotent POST from ambiguous replay while keeping idempotent settings fallback seamless', async (t) => {
  const originalWindow = globalThis.window;
  t.after(() => { globalThis.window = originalWindow; });
  const bridge = { port: 12345, token: 'fixture-token', transportMode: 'cdp' };
  let httpCalls = 0;
  const httpSuccess = async () => {
    httpCalls += 1;
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  globalThis.window = { __AGUsageMonitorBridge: bridge, fetch: httpSuccess };

  const exportPost = () => callSidecarApi('/api/export-file', {
    method: 'POST', body: { filename: 'report.xlsx' }, cdpTimeoutMs: 20,
  });
  const settingsPost = () => callSidecarApi('/api/settings', {
    method: 'POST', body: { language: 'en-US' }, cdpTimeoutMs: 20,
  });

  // Non-idempotent POST: once picked up by CDP relay, timeout must NOT replay over HTTP.
  const consumed = exportPost();
  assert.equal(bridge.rpcQueue.shift().method, 'POST');
  await assert.rejects(consumed, /CDP bridge timeout/);
  assert.equal(httpCalls, 0);

  // Any backend HTTP 500 over CDP must NOT replay over HTTP.
  const rejected = settingsPost();
  const { id } = bridge.rpcQueue.shift();
  deliverCdpBridgeResponses([{ id, ok: false, status: 500, error: 'Backend error' }]);
  await assert.rejects(rejected, { message: 'Backend error', httpStatus: 500 });
  assert.equal(httpCalls, 0);

  // A queued non-idempotent request that times out before the relay picks it up can use HTTP.
  assert.deepEqual(await exportPost(), { ok: true });
  assert.equal(httpCalls, 1);
  assert.equal(bridge.rpcQueue.length, 0);

  // Network TypeError on non-idempotent POST refuses ambiguous HTTP->CDP replay.
  globalThis.window.fetch = async () => { throw new TypeError('Disconnected'); };
  await assert.rejects(exportPost(), /Disconnected/);
  assert.equal(bridge.rpcQueue.length, 0);

  // Network TypeError on idempotent POST /api/settings seamlessly falls back to CDP.
  const idempotentFallback = settingsPost();
  await new Promise((resolve) => setImmediate(resolve));
  const queuedSettings = bridge.rpcQueue.shift();
  assert.equal(queuedSettings.path, '/api/settings');
  deliverCdpBridgeResponses([{ id: queuedSettings.id, ok: true, data: { ok: true } }]);
  assert.deepEqual(await idempotentFallback, { ok: true });

  // Explicit 403 Invalid bridge token on non-idempotent POST still safely falls back to CDP.
  bridge.transportMode = 'http';
  globalThis.window.fetch = async () => ({
    ok: false, status: 403, json: async () => ({ error: 'Invalid bridge token' }),
  });
  const tokenRejected = exportPost();
  await new Promise((resolve) => setImmediate(resolve));
  const retried = bridge.rpcQueue.shift();
  assert.equal(retried.path, '/api/export-file');
  deliverCdpBridgeResponses([{ id: retried.id, ok: true, data: { ok: true } }]);
  assert.deepEqual(await tokenRejected, { ok: true });
});

test('DevToolsActivePort parsing, cross-platform discovery (2.0 + IDE), and strict target/origin filtering', () => {
  assert.equal(parseDevToolsPortFile('9222\n/devtools/browser/abc-123\n'), 9222);
  assert.equal(parseDevToolsPortFile('54321\r\n/devtools/browser/win'), 54321);
  assert.equal(parseDevToolsPortFile('0\n/devtools'), null);
  assert.equal(parseDevToolsPortFile('70000\n/devtools'), null);
  assert.equal(parseDevToolsPortFile('not-a-port'), null);

  const explicit = resolveDevToolsPortCandidates(
    { ANTIGRAVITY_DEVTOOLS_PORT_FILE: '/tmp/custom-port' },
    'win32',
    'C:\\Users\\Dev'
  );
  assert.deepEqual(explicit, ['/tmp/custom-port']);

  const winPaths = resolveDevToolsPortCandidates(
    { APPDATA: 'C:\\Roaming', LOCALAPPDATA: 'C:\\Local' },
    'win32',
    'C:\\Users\\Dev'
  );
  assert.equal(winPaths.length, 4);
  assert.equal(winPaths[0], path.join('C:\\Roaming', 'Antigravity', 'DevToolsActivePort'));
  assert.equal(winPaths[1], path.join('C:\\Local', 'Antigravity', 'DevToolsActivePort'));
  assert.equal(winPaths[2], path.join('C:\\Roaming', 'Antigravity IDE', 'DevToolsActivePort'));
  assert.equal(winPaths[3], path.join('C:\\Local', 'Antigravity IDE', 'DevToolsActivePort'));

  const macPaths = resolveDevToolsPortCandidates({}, 'darwin', '/Users/dev');
  assert.equal(macPaths.length, 6);
  assert.equal(
    macPaths[0],
    path.join('/Users/dev', 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
  );
  assert.equal(
    macPaths[1],
    path.join('/Users/dev', 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort')
  );
  assert.equal(
    macPaths[2],
    path.join('/Users/dev', 'Library', 'Application Support', 'antigravity', 'DevToolsActivePort')
  );
  assert.equal(
    macPaths[3],
    path.join('/Users/dev', 'Library', 'Application Support', 'antigravity-ide', 'DevToolsActivePort')
  );
  assert.equal(
    macPaths[4],
    path.join('/Users/dev', '.config', 'Antigravity', 'DevToolsActivePort')
  );
  assert.equal(
    macPaths[5],
    path.join('/Users/dev', '.config', 'Antigravity IDE', 'DevToolsActivePort')
  );

  const linuxPaths = resolveDevToolsPortCandidates({ XDG_CONFIG_HOME: '/home/dev/.config' }, 'linux', '/home/dev');
  assert.equal(linuxPaths.length, 4);
  assert.equal(linuxPaths[0], path.join('/home/dev/.config', 'Antigravity', 'DevToolsActivePort'));
  assert.equal(linuxPaths[1], path.join('/home/dev/.config', 'Antigravity IDE', 'DevToolsActivePort'));
  assert.equal(linuxPaths[2], path.join('/home/dev/.config', 'antigravity', 'DevToolsActivePort'));
  assert.equal(linuxPaths[3], path.join('/home/dev/.config', 'antigravity-ide', 'DevToolsActivePort'));

  const linuxContainerPaths = resolveDevToolsPortCandidates(
    { XDG_CONFIG_HOME: '/home/dev/.custom-cfg', VSCODE_PORTABLE: '/opt/ag-portable' },
    'linux',
    '/home/dev',
    {
      readdirFn: (dir) => {
        if (dir === path.join('/home/dev', '.var', 'app')) {
          return ['org.mozilla.firefox', 'com.google.Antigravity'];
        }
        if (dir === path.join('/home/dev', 'snap')) {
          return ['firefox', 'antigravity'];
        }
        return [];
      },
    }
  );
  assert.ok(linuxContainerPaths.includes(path.join('/home/dev/.config', 'Antigravity', 'DevToolsActivePort')));
  assert.ok(linuxContainerPaths.includes(path.join('/opt/ag-portable', 'user-data', 'DevToolsActivePort')));
  assert.ok(
    linuxContainerPaths.includes(
      path.join('/home/dev', '.var', 'app', 'com.google.Antigravity', 'config', 'Antigravity', 'DevToolsActivePort')
    )
  );
  assert.ok(
    linuxContainerPaths.includes(
      path.join('/home/dev', 'snap', 'antigravity', 'current', '.config', 'antigravity', 'DevToolsActivePort')
    )
  );

  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'https://127.0.0.1:51234/c/12345678-1234-1234-1234-123456789abc',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/main1',
    }),
    true
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'vscode-file://vscode-app/c:/Users/Admin/AppData/Local/Programs/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ide-main',
    }),
    true
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'vscode-file://vscode-app/Applications/Antigravity%20IDE.app/Contents/Resources/app/out/vs/code/electron-browser/workbench/workbench.esm.html?ew=1',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ide-esm',
    }),
    true
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'vscode-file://vscode-app/c:/Users/Admin/AppData/Local/Programs/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench-jetski-agent.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ide-jetski',
    }),
    true
  );

  // Antigravity 2.40.0+ HTTP loopback desktop pages (Home, Conversation, localhost, IPv6)
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'http://127.0.0.1:56117/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/http-home',
    }),
    true
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'http://127.0.0.1:56117/c/d284914f-586d-4a77-bffa-a0078e1c3f20?project=928641ca-fd2a-44b1-a163-d198d832b1c3',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/http-conv',
    }),
    true
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'http://localhost:56117/',
      webSocketDebuggerUrl: 'ws://localhost:9222/devtools/page/http-local',
    }),
    true
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'http://[::1]:56117/c/12345678-1234-1234-1234-123456789abc',
      webSocketDebuggerUrl: 'ws://[::1]:9222/devtools/page/http-v6',
    }),
    true
  );

  // Reject IDE extension chat targets (both HTTP & HTTPS) from main-page matching so they stay in isIdeExtensionChatTarget
  const httpExtChat = {
    type: 'page',
    url: 'http://127.0.0.1:41362/c/12345678-1234-1234-1234-123456789abc?extensionView=true',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ide-chat-http',
  };
  const httpsExtChat = {
    type: 'page',
    url: 'https://127.0.0.1:41362/c/12345678-1234-1234-1234-123456789abc?extensionVariant=vs-code',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/ide-chat-https',
  };
  assert.equal(isAntigravityMainPageTarget(httpExtChat), false);
  assert.equal(isIdeExtensionChatTarget(httpExtChat), true);
  assert.equal(isAntigravityMainPageTarget(httpsExtChat), false);
  assert.equal(isIdeExtensionChatTarget(httpsExtChat), true);
  assert.equal(
    isIdeExtensionChatTarget({
      type: 'page',
      url: 'http://127.0.0.1:56117/c/12345678-1234-1234-1234-123456789abc',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/desktop-http',
    }),
    false
  );

  // Reject auxiliary webviews, sharedProcess, data: splash, sidecar, invalid ports, and non-loopback sockets
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'iframe',
      url: 'vscode-webview://panel/index.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/wv1',
    }),
    false
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'vscode-webview://panel/index.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/wv-page',
    }),
    false
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'vscode-file://vscode-app/c:/App/out/vs/code/electron-browser/sharedProcess/sharedProcess.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/shared',
    }),
    false
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'data:text/html,<html>loading</html>',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/splash',
    }),
    false
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'sidecar://agy-monitor/panel/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sidecar',
    }),
    false
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'http://127.0.0.1:0/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/port0',
    }),
    false
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'http://127.0.0.1:70000/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/port70k',
    }),
    false
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'http://127.0.0.1/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/noport',
    }),
    false
  );
  assert.equal(
    isAntigravityMainPageTarget({
      type: 'page',
      url: 'https://127.0.0.1:51234/',
      webSocketDebuggerUrl: 'ws://evil.example.com:9222/devtools/page/remote',
    }),
    false
  );

  // Static bridge origin remains strict (HTTP loopback origins are granted dynamically per verified target)
  assert.equal(isAllowedBridgeOrigin('https://127.0.0.1:58123'), true);
  assert.equal(isAllowedBridgeOrigin('https://localhost:58123'), true);
  assert.equal(isAllowedBridgeOrigin('vscode-file://vscode-app'), true);
  assert.equal(isAllowedBridgeOrigin('vscode-file://evil-host'), false);
  assert.equal(isAllowedBridgeOrigin('http://127.0.0.1:58123'), false);
  assert.equal(isAllowedBridgeOrigin('https://example.com:58123'), false);
  assert.equal(isAllowedBridgeOrigin('vscode-webview://panel'), false);
});

test('Bridge token validation compares buffers only when their byte widths match', () => {
  const { verifyBridgeToken } = backendHarness();
  const expected = 'a'.repeat(64);
  let comparisons = 0;
  const compare = (actualBytes, expectedBytes) => {
    comparisons += 1;
    assert.equal(actualBytes.length, expectedBytes.length);
    return actualBytes.equals(expectedBytes);
  };

  assert.equal(verifyBridgeToken(expected, expected, compare), true);
  assert.equal(verifyBridgeToken(expected.replace('a', 'é'), expected, compare), false);
  assert.equal(comparisons, 1);
});

test('Loopback HTTP bridge enforces Origin, Private Network CORS, token auth, and body limits', async () => {
  const receivedCalls = [];
  const controller = createWindowBridgeController({
    handleApiRequest: (pathname, method, data) => {
      if (data?.conversationId === 'handler-error') throw new Error('Fixture handler error');
      receivedCalls.push({ pathname, method, data });
      return {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, echoPath: pathname, echoData: data }),
      };
    },
    readAssetFn: async () => '',
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
    getBundleVersionFn: () => 'v1',
  });

  try {
    const { port, token } = await controller.ensureBridgeServer();
    assert.ok(port > 0);
    assert.equal(token.length, 64);

    const validOrigin = 'https://127.0.0.1:60123';

    // 1. Disallowed origin -> 403
    const badOriginRes = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
      headers: { Origin: 'https://evil.example', 'X-Usage-Monitor-Token': token },
    });
    assert.equal(badOriginRes.status, 403);

    // 2. OPTIONS preflight -> 204 with Private Network header (including Chromium cross-scheme Sec-Fetch-Site: cross-site)
    const rawCrossSchemePreflight = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/telemetry',
          method: 'OPTIONS',
          headers: {
            Origin: validOrigin,
            'Sec-Fetch-Site': 'cross-site',
            'Access-Control-Request-Method': 'GET',
            'Access-Control-Request-Headers': 'x-usage-monitor-token',
          },
        },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode, headers: res.headers });
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawCrossSchemePreflight.status, 204);
    assert.equal(rawCrossSchemePreflight.headers['access-control-allow-origin'], validOrigin);
    assert.equal(rawCrossSchemePreflight.headers['access-control-allow-private-network'], 'true');

    const rawCrossSchemeGetStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/telemetry?conversationId=conv-sec&range=today',
          method: 'GET',
          headers: {
            Origin: validOrigin,
            'Sec-Fetch-Site': 'cross-site',
            'X-Usage-Monitor-Token': token,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawCrossSchemeGetStatus, 200);

    // 3. Invalid token -> 403
    const badTokenRes = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
      headers: { Origin: validOrigin, 'X-Usage-Monitor-Token': 'wrong-token' },
    });
    assert.equal(badTokenRes.status, 403);

    // 4. Valid GET /api/telemetry -> 200
    const okGetRes = await fetch(
      `http://127.0.0.1:${port}/api/telemetry?conversationId=conv-1&range=today`,
      {
        headers: { Origin: validOrigin, 'X-Usage-Monitor-Token': token },
      }
    );
    assert.equal(okGetRes.status, 200);
    const getBody = await okGetRes.json();
    assert.equal(getBody.ok, true);
    assert.equal(getBody.echoData.conversationId, 'conv-1');
    assert.equal(getBody.echoData.range, 'today');

    const handlerErrorRes = await fetch(`http://127.0.0.1:${port}/api/telemetry?conversationId=handler-error`, {
      headers: { Origin: validOrigin, 'X-Usage-Monitor-Token': token },
    });
    assert.equal(handlerErrorRes.status, 500);
    assert.equal((await handlerErrorRes.json()).error, 'Internal bridge error');

    // 5. Valid POST /api/settings -> 200
    const okPostRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: {
        Origin: validOrigin,
        'Content-Type': 'application/json',
        'X-Usage-Monitor-Token': token,
      },
      body: JSON.stringify({ enableWindowOverlay: false }),
    });
    assert.equal(okPostRes.status, 200);
    const postBody = await okPostRes.json();
    assert.equal(postBody.echoData.enableWindowOverlay, false);
    assert.equal(receivedCalls.length, 3);

    // 6. Oversized POST body -> 413 for regular /api/settings (including spoofed nested strings),
    //    while legitimate __exportFileAction fallback (>64 KiB) and 8 MiB Base64 /api/export-file (~10.7 MiB JSON) succeed
    const hugePayload = JSON.stringify({ pad: 'x'.repeat(70 * 1024) });
    const hugeRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: {
        Origin: validOrigin,
        'Content-Type': 'application/json',
        'X-Usage-Monitor-Token': token,
      },
      body: hugePayload,
    }).catch(() => ({ status: 413 }));
    assert.equal(hugeRes.status, 413);

    const spoofedSettingsPayload = JSON.stringify({
      note: '{"__exportFileAction":"save"}',
      pad: 'y'.repeat(70 * 1024),
    });
    const spoofedRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: {
        Origin: validOrigin,
        'Content-Type': 'application/json',
        'X-Usage-Monitor-Token': token,
      },
      body: spoofedSettingsPayload,
    }).catch(() => ({ status: 413 }));
    assert.equal(spoofedRes.status, 413);

    const fallbackExportRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: {
        Origin: validOrigin,
        'Content-Type': 'application/json',
        'X-Usage-Monitor-Token': token,
      },
      body: JSON.stringify({
        __exportFileAction: 'save',
        payload: { filename: 'fallback.xlsx', encoding: 'base64', content: 'A'.repeat(200 * 1024) },
      }),
    });
    assert.equal(fallbackExportRes.status, 200);

    // 8 MiB binary encoded as Base64 (~10.67 MiB) fits within 12 MiB BRIDGE_MAX_EXPORT_BODY_BYTES
    const eightMibBase64 = Buffer.alloc(8 * 1024 * 1024, 0x50).toString('base64');
    const maxExportRes = await fetch(`http://127.0.0.1:${port}/api/export-file`, {
      method: 'POST',
      headers: {
        Origin: validOrigin,
        'Content-Type': 'application/json',
        'X-Usage-Monitor-Token': token,
      },
      body: JSON.stringify({
        filename: 'max-8mib.xlsx',
        encoding: 'base64',
        content: eightMibBase64,
      }),
    });
    assert.equal(maxExportRes.status, 200);
  } finally {
    await controller.stop();
  }
});

test('CDP multi-window sync injects, skips healthy windows, hot-upgrades on version bump, and cleans up on disable', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-cdp-test-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');

  // Simulated VM contexts for two open Antigravity windows
  const windowContexts = new Map();
  for (const id of ['win1', 'win2']) {
    const winObj = {};
    winObj.window = winObj;
    winObj.globalThis = winObj;
    windowContexts.set(id, vm.createContext(winObj));
  }

  let injectEvalCount = 0;

  class MockCdpWebSocket {
    constructor(url) {
      this.url = url;
      this.targetId = url.split('/').pop();
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate') {
        const expr = msg.params.expression;
        const ctx = windowContexts.get(this.targetId);
        const previousBridge = ctx.__AGUsageMonitorBridge;
        const value = vm.runInContext(expr, ctx);
        if (ctx.__AGUsageMonitorBridge && ctx.__AGUsageMonitorBridge !== previousBridge) {
          injectEvalCount += 1;
        }
        Promise.resolve(value).then((result) =>
          this._emit('message', {
            data: JSON.stringify({ id: msg.id, result: { result: { value: result } } }),
          })
        );
      }
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpHttpServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const cdpPort = cdpHttpServer.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'win1',
            type: 'page',
            url: 'https://127.0.0.1:61001/c/11111111-1111-1111-1111-111111111111',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win1`,
          },
          {
            id: 'win2',
            type: 'page',
            url: 'https://127.0.0.1:61002/c/22222222-2222-2222-2222-222222222222',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win2`,
          },
          {
            type: 'iframe',
            url: 'vscode-webview://aux-pane/index.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/ignored`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => cdpHttpServer.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${cdpHttpServer.address().port}\n/devtools/browser/mock`, 'utf8');

  let overlayEnabled = true;
  let currentVer = 'bundle-v1';

  const mockAppJs = `
    (() => {
      window.__AGUsageMonitorOverlay?.dispose?.();
      const br = window.__AGUsageMonitorBridge;
      let alive = true;
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => alive,
        dispose: () => { alive = false; },
      };
    })();
  `;

  const requestedScopes = [];
  let releaseSlowSeed;
  const controller = createWindowBridgeController({
    handleApiRequest: async (_path, _method, data) => {
      requestedScopes.push(data.scope);
      if (requestedScopes.length === 1) {
        await new Promise(resolve => { releaseSlowSeed = resolve; });
      }
      return { status: 200, body: '{"scope":"capsule"}' };
    },
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
    getSettingsFn: () => ({ enableWindowOverlay: overlayEnabled }),
    getBundleVersionFn: () => currentVer,
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
    WebSocketImpl: MockCdpWebSocket,
  });

  try {
    // 1. Initial sync mounts onto both main windows and ignores the webview
    const first = await controller.syncAllWindows();
    assert.equal(first.ok, true);
    assert.equal(first.targets, 2);
    assert.equal(first.injected, 2);
    assert.equal(first.aliveCount, 2);
    assert.equal(injectEvalCount, 2);

    assert.deepEqual(requestedScopes, ['capsule', 'capsule']);
    assert.equal(windowContexts.get('win1').__AGUsageMonitorBridge.initialTelemetry, null);
    assert.equal(windowContexts.get('win2').__AGUsageMonitorBridge.initialTelemetry.scope, 'capsule');
    releaseSlowSeed();

    // 2. Subsequent poll sees matching bundleVersion & port -> 0 re-injections
    const second = await controller.syncAllWindows();
    assert.equal(second.injected, 0);
    assert.equal(second.aliveCount, 2);
    assert.equal(injectEvalCount, 2);

    // 3. Hot bundle update triggers seamless re-injection on both windows
    currentVer = 'bundle-v2';
    const upgraded = await controller.syncAllWindows();
    assert.equal(upgraded.injected, 2);
    assert.equal(upgraded.aliveCount, 2);
    assert.equal(windowContexts.get('win1').__AGUsageMonitorOverlay.bundleVersion, 'bundle-v2');
    assert.equal(windowContexts.get('win2').__AGUsageMonitorOverlay.bundleVersion, 'bundle-v2');

    // 4. Disabling enableWindowOverlay disposes and removes globals from all windows
    overlayEnabled = false;
    const disabled = await controller.notifySettingChanged(false);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, 2);
    assert.equal(windowContexts.get('win1').__AGUsageMonitorOverlay, undefined);
    assert.equal(windowContexts.get('win1').__AGUsageMonitorBridge, undefined);
  } finally {
    await controller.stop();
    await new Promise((resolve) => cdpHttpServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Capsule 4-stage responsive hysteresis and backend settings default/override', async () => {
  // Hysteresis stability check for dual-capsule topbar layout (multiBtn + capsuleBtn)
  let mode = computeCapsuleLayoutMode(300, 'wide');
  assert.equal(mode, 'wide');
  mode = computeCapsuleLayoutMode(240, mode);
  assert.equal(mode, 'compact');
  // At 265px (< 272px restore threshold), stays compact instead of flickering back to wide
  mode = computeCapsuleLayoutMode(265, mode);
  assert.equal(mode, 'compact');
  mode = computeCapsuleLayoutMode(280, mode);
  assert.equal(mode, 'wide');
  mode = computeCapsuleLayoutMode(150, mode);
  assert.equal(mode, 'minimal');
  mode = computeCapsuleLayoutMode(70, mode);
  assert.equal(mode, 'ring-only');
  mode = computeCapsuleLayoutMode(85, mode);
  assert.equal(mode, 'ring-only');
  mode = computeCapsuleLayoutMode(96, mode);
  assert.equal(mode, 'minimal');

  // Single-capsule mode (showMulti: false) grants ~76px extra breathing room before collapsing
  assert.equal(computeCapsuleLayoutMode(200, 'wide', { showMulti: false }), 'wide');
  assert.equal(computeCapsuleLayoutMode(150, 'wide', { showMulti: false }), 'compact');

  // Backend harness verifies windowMountMode, enableWindowOverlay, showTopbarMultiSession, and topbarCapsuleSlots defaults & normalization
  const defaultEnv = backendHarness({ settings: {} });
  const defaultPayload = await defaultEnv.buildTelemetryPayloadInternal('', false, {});
  assert.equal(defaultPayload.settings.windowMountMode, 'composer');
  assert.equal(defaultPayload.settings.enableWindowOverlay, true);
  assert.equal(defaultPayload.settings.showTopbarMultiSession, true);
  assert.deepEqual(Array.from(defaultPayload.settings.topbarCapsuleSlots), [
    'tps',
    'ttft',
    'context',
  ]);

  const disabledEnv = backendHarness({
    settings: {
      enableWindowOverlay: false,
      showTopbarMultiSession: false,
      topbarCapsuleSlots: ['avg_tps', 'ttft', 'cache_hit'],
    },
  });
  const disabledPayload = await disabledEnv.buildTelemetryPayloadInternal('', false, {});
  assert.equal(disabledPayload.settings.windowMountMode, 'sidebar');
  assert.equal(disabledPayload.settings.enableWindowOverlay, false);
  assert.equal(disabledPayload.settings.showTopbarMultiSession, false);
  assert.deepEqual(Array.from(disabledPayload.settings.topbarCapsuleSlots), [
    'avg_tps',
    'ttft',
    'cache_hit',
  ]);

  const composerEnv = backendHarness({
    settings: {
      windowMountMode: 'composer',
      enableWindowOverlay: false,
    },
  });
  const composerPayload = await composerEnv.buildTelemetryPayloadInternal('', false, {});
  assert.equal(composerPayload.settings.windowMountMode, 'composer');
  assert.equal(composerPayload.settings.enableWindowOverlay, true);

  const allNoneEnv = backendHarness({
    settings: { topbarCapsuleSlots: ['none', 'none', 'none'] },
  });
  const allNonePayload = await allNoneEnv.buildTelemetryPayloadInternal('', false, {});
  assert.deepEqual(Array.from(allNonePayload.settings.topbarCapsuleSlots), ['context']);

  // Dynamic 5-slot configuration & hysteresis width threshold scaling (+58px per slot beyond 3)
  const fiveSlotEnv = backendHarness({
    settings: {
      topbarCapsuleSlots: ['context', 'tps', 'ttft', 'session_cost', 'cache_hit'],
    },
  });
  const fiveSlotPayload = await fiveSlotEnv.buildTelemetryPayloadInternal('', false, {});
  assert.deepEqual(Array.from(fiveSlotPayload.settings.topbarCapsuleSlots), [
    'context',
    'tps',
    'ttft',
    'session_cost',
    'cache_hit',
  ]);
  assert.equal(computeCapsuleLayoutMode(340, 'wide', { slotCount: 5 }), 'compact');
  assert.equal(computeCapsuleLayoutMode(400, 'compact', { slotCount: 5 }), 'wide');
});

test('Compiled app.js mounts dual Shadow DOM hosts, tracks /c/<uuid> routes, protects host reload, and supports composedPath()', async () => {
  const appJsPath = new URL('../app.js', import.meta.url);
  const stylesCssPath = new URL('../styles.css', import.meta.url);
  const appJs = fs.readFileSync(appJsPath, 'utf8');
  const stylesCss = fs.readFileSync(stylesCssPath, 'utf8');

  let reloadCalled = false;
  let currentBundleVer = 'ver-100';
  let currentAccountEmail = 'test@example.com';
  let liveSubagentPollActive = false;
  const fetchedUrls = [];
  const fetchedHeaders = [];
  const createdForms = [];
  const winListeners = new Map();

  const {
    docRoot,
    body,
    document: mockDocument,
    docListeners,
    makeElement,
  } = createMockDom({
    defaultRect: { left: 900, right: 1080, top: 6, bottom: 32, width: 180, height: 26 },
    onCreateElement: (node, tag) => {
      if (tag === 'form') createdForms.push(node);
    },
  });

  // Build simulated Antigravity titlebar
  const titlebar = makeElement('div');
  titlebar.className = 'flex items-center @container/titlebar';
  const titleLeft = makeElement('div');
  titleLeft.textContent = 'Chat Title';
  const titleRight = makeElement('div');
  titleRight.className = 'shrink-0 flex items-center';
  const nativeBtn = makeElement('button');
  titleRight.appendChild(nativeBtn);
  titlebar.appendChild(titleLeft);
  titlebar.appendChild(titleRight);
  body.appendChild(titlebar);

  const mockLocation = {
    pathname: '/c/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',
    reload() {
      reloadCalled = true;
    },
  };

  const defaultMockSettings = {
    language: 'zh-CN',
    themeAccent: 'host',
    fontScale: 'md',
    pluginUpdateMode: 'manual',
    autoUpdatePlugin: false,
    windowMountMode: 'dual',
    enableWindowOverlay: true,
    showTopbarMultiSession: true,
    contextAgentMode: 'main',
    enableCliStatusLine: true,
    topbarCapsuleSlots: ['tps', 'ttft', 'context'],
    hoverModules: ['metrics', 'context', 'quotas'],
    overviewModules: ['metrics', 'context', 'quotas', 'live_tasks'],
    overviewMetrics: ['tps', 'ttft', 'avg_tps', 'step_cost'],
    stepTableColumns: ['time', 'model', 'tps', 'ttft', 'cache', 'cost'],
    showStepTurnRail: false,
    showStepAgentBadge: true,
    showStepSpeedColor: false,
    showUpstreamModel: false,
    orchestratorIdMode: 'compact',
    weeklyLimitMode: 'official',
    weeklyTokenBudget: 150000000,
    weeklyCostBudget: 100,
  };
  const mockSettings = { ...defaultMockSettings };
  let cacheRebuildCalls = 0;

  const mockWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    location: mockLocation,
    document: mockDocument,
    __AGUsageMonitorBridge: {
      port: 49152,
      token: 'secret-bridge-token-123',
      bundleVersion: 'ver-100',
      stylesCss,
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    getComputedStyle: () => ({ paddingRight: '8px', getPropertyValue: () => '' }),
    fetch: async (url, opts = {}) => {
      const urlStr = String(url);
      fetchedUrls.push(urlStr);
      fetchedHeaders.push(opts.headers || {});
      if (urlStr.includes('/api/settings/reset') && String(opts.method || '').toUpperCase() === 'POST') {
        for (const k of Object.keys(mockSettings)) delete mockSettings[k];
        Object.assign(mockSettings, {
          ...defaultMockSettings,
          topbarCapsuleSlots: [...defaultMockSettings.topbarCapsuleSlots],
          hoverModules: [...defaultMockSettings.hoverModules],
          overviewModules: [...defaultMockSettings.overviewModules],
          overviewMetrics: [...defaultMockSettings.overviewMetrics],
          stepTableColumns: [...defaultMockSettings.stepTableColumns],
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, settings: { ...mockSettings } }),
        };
      }
      if (urlStr.includes('/api/cache/rebuild') && String(opts.method || '').toUpperCase() === 'POST') {
        cacheRebuildCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, clearedEntries: 12 }),
        };
      }
      if (urlStr.includes('/api/settings') && String(opts.method || '').toUpperCase() === 'POST') {
        const patch = opts.body ? JSON.parse(opts.body) : {};
        Object.assign(mockSettings, patch);
        if (patch.windowMountMode !== undefined && patch.enableWindowOverlay === undefined) {
          mockSettings.enableWindowOverlay = patch.windowMountMode !== 'sidebar';
        }
        if (patch.pluginUpdateMode !== undefined && patch.autoUpdatePlugin === undefined) {
          mockSettings.autoUpdatePlugin = patch.pluginUpdateMode === 'auto';
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ...mockSettings }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          uiBundleVersion: currentBundleVer,
          settings: { ...mockSettings },
          cloudStatus: { updateAvailable: true, currentPluginVersion: '1.4.2', latestPluginVersion: '1.5.0' },
          account: { status: 'signedIn', email: currentAccountEmail, tierName: 'Google AI Ultra', planName: 'Pro', totalConversations: 5 },
          runningConversations: [
            {
              cascadeId: 'bbbbbbbb-2222-3333-4444-cccccccccccc',
              title: 'Background Security Audit',
              isCurrentSelected: false,
              isMainRunning: true,
              isRunning: true,
              stepCount: 24,
              totalStepCount: 38,
              latestTokPerSec: 64.2,
              contextUsedPct: 48.4,
              mainActivity: {
                phase: 'tool',
                label: '执行命令',
                detail: 'rg -n ProtectedURLFilter',
                stepProgress: '1/2',
                startedAtMs: Date.now() - 12000,
                signature: 'tool:rg:1',
              },
              subagentCount: 1,
              runningSubagentCount: 1,
              subagents: [
                {
                  cascadeId: 'bbbbbbbb-2222-3333-4444-cccccccccccc:sub1',
                  index: 1,
                  badgeText: '子1',
                  shortLabel: '子代理 #1',
                  role: 'Auth Researcher',
                  isRunning: true,
                  stepCount: 14,
                  lastModifiedMs: Date.now() - 8000,
                  liveActivity: {
                    phase: 'thinking',
                    label: '读取文件',
                    detail: 'MastLoginFilter.java',
                    stepProgress: '',
                    startedAtMs: Date.now() - 8000,
                    signature: 'sub1:read',
                  },
                },
              ],
            },
            {
              cascadeId: 'eeeeeeee-5555-6666-7777-ffffffffffff',
              title: 'Solo Refactor Task',
              isCurrentSelected: false,
              isMainRunning: true,
              isRunning: true,
              stepCount: 9,
              totalStepCount: 9,
              latestTokPerSec: 72.1,
              contextUsedPct: 21.0,
              mainActivity: {
                phase: 'thinking',
                label: '推理中',
                detail: '',
                stepProgress: '',
                startedAtMs: Date.now() - 4000,
                signature: 'solo:think',
              },
              subagentCount: 0,
              runningSubagentCount: 0,
              subagents: [],
            },
          ],
          conversations: [
            {
              cascadeId: 'bbbbbbbb-2222-3333-4444-cccccccccccc',
              title: 'Background Security Audit',
              stepCount: 24,
              subagentCount: 1,
              runningSubagentCount: 1,
              totalStepCount: 38,
              isRunning: true,
              contextUsedPct: 48.4,
              sessionCostUsd: 1.85,
              lastModifiedMs: Date.now() - 2000,
            },
            {
              cascadeId: 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',
              title: 'Dual Mode Session',
              stepCount: 6,
              subagentCount: 0,
              totalStepCount: 6,
              isRunning: false,
              contextUsedPct: 50,
              sessionCostUsd: 7.3,
              lastModifiedMs: Date.now() - 180000,
            },
          ],
          activeConversation: (() => {
            const mainSteps = [
              {
                stepIndex: 35,
                createdAtMs: 2000,
                turnIndex: 1,
                isTurnStart: false,
                isLatestTurn: true,
                turnPrompt: '请优化调用明细与轮次导轨',
                rootTurnIndex: 1,
                isRootTurnStart: false,
                isRootLatestTurn: true,
                rootTurnPrompt: '请优化调用明细与轮次导轨',
                modelLabel: 'Gemini 4 Hydrogen',
                modelShort: 'gemini-4-hydrogen',
                modelUpstream: 'gemini-4-hydrogen',
                tokPerSec: 92.3,
                ttftSec: 5.6,
                contextTokens: 37800,
                inputTokens: 2500,
                cacheReadTokens: 34615,
                outputTokens: 685,
                thinkingTokens: 420,
                responseTokens: 265,
                cacheHitPct: 93.6,
                costUsd: 0.014,
              },
              {
                stepIndex: 20,
                createdAtMs: 1000,
                turnIndex: 1,
                isTurnStart: true,
                isLatestTurn: true,
                turnPrompt: '请优化调用明细与轮次导轨',
                rootTurnIndex: 1,
                isRootTurnStart: true,
                isRootLatestTurn: true,
                rootTurnPrompt: '请优化调用明细与轮次导轨',
                modelLabel: 'Claude Opus 4.6',
                modelShort: 'claude-opus-4.6',
                modelUpstream: 'claude-opus-4-6',
                tokPerSec: 52.2,
                ttftSec: 14.8,
                contextTokens: 117746,
                inputTokens: 4492,
                cacheReadTokens: 98713,
                outputTokens: 14541,
                thinkingTokens: 14484,
                cacheHitPct: 95.6,
                costUsd: 0.032,
              },
            ];
            const mainModels = [
              {
                label: 'Gemini 4 Hydrogen',
                shortName: 'gemini-4-hydrogen',
                upstreamName: 'gemini-4-hydrogen',
                calls: 1,
                avgTokPerSec: 92.3,
                avgTtftSec: 5.6,
                cacheHitPct: 93.3,
                inputTokens: 2500,
                cacheReadTokens: 34615,
                outputTokens: 685,
                thinkingTokens: 420,
                responseTokens: 265,
                totalTokens: 37800,
                costUsd: 0.014,
              },
              {
                label: 'Claude Opus 4.6',
                shortName: 'claude-opus-4.6',
                upstreamName: 'claude-opus-4-6',
                calls: 1,
                avgTokPerSec: 52.2,
                avgTtftSec: 14.8,
                cacheHitPct: 95.6,
                inputTokens: 4492,
                cacheReadTokens: 98713,
                outputTokens: 14541,
                thinkingTokens: 14484,
                responseTokens: 57,
                totalTokens: 117746,
                costUsd: 0.032,
              },
            ];
            if (!liveSubagentPollActive) {
              return {
                cascadeId: 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',
                title: 'Dual Mode Session',
                isRunning: false,
                stepCount: 6,
                latestTokPerSec: 92.4,
                latestTtftSec: 0.85,
                avgTokPerSec: 88.2,
                latestStepCostUsd: 0.04,
                latestCacheHitPct: 98.7,
                sessionCostUsd: 7.3,
                activeModelLabel: 'Gemini 4 Hydrogen',
                activeModelShort: 'gemini-4-hydrogen',
                context: {
                  totalTokens: 128000,
                  compactionLimitTokens: 256000,
                  limitTokens: 256000,
                  toolResultsTokens: 76000,
                  assistantTokens: 42000,
                  userRulesTokens: 10000,
                },
                recentSteps: mainSteps,
                modelBreakdown: mainModels,
              };
            }
            const subStep = {
              agentId: 'sub-fast-1',
              agentCascadeId: 'sub-fast-1',
              agentIndex: 1,
              agentBadge: '子1',
              agentLabel: '子代理 #1 · Flash Researcher',
              isSubagent: true,
              stepIndex: 4,
              createdAtMs: 3500,
              turnIndex: 1,
              isTurnStart: true,
              isLatestTurn: true,
              turnPrompt: '审计子代理任务',
              rootTurnIndex: 1,
              isRootTurnStart: false,
              isRootLatestTurn: true,
              rootTurnPrompt: '请优化调用明细与轮次导轨',
              modelLabel: 'Gemini 3 Flash',
              modelShort: 'gemini-3-flash',
              modelUpstream: 'gemini-3-flash',
              tokPerSec: 145.0,
              ttftSec: 1.2,
              contextTokens: 18400,
              inputTokens: 1800,
              cacheReadTokens: 16200,
              outputTokens: 400,
              thinkingTokens: 80,
              responseTokens: 320,
              cacheHitPct: 90.0,
              costUsd: 0.004,
            };
            const subModel = {
              label: 'Gemini 3 Flash',
              shortName: 'gemini-3-flash',
              upstreamName: 'gemini-3-flash',
              calls: 1,
              avgTokPerSec: 145.0,
              avgTtftSec: 1.2,
              cacheHitPct: 90.0,
              inputTokens: 1800,
              cacheReadTokens: 16200,
              outputTokens: 400,
              thinkingTokens: 80,
              responseTokens: 320,
              totalTokens: 18400,
              costUsd: 0.004,
            };
            return {
              cascadeId: 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb',
              title: 'Dual Mode Session',
              isRunning: true,
              hasSubagents: true,
              subagentCount: 1,
              stepCount: 6,
              latestTokPerSec: 145.0,
              latestTtftSec: 1.2,
              avgTokPerSec: 96.5,
              latestStepCostUsd: 0.004,
              latestCacheHitPct: 90.0,
              sessionCostUsd: 7.304,
              activeModelLabel: 'Gemini 3 Flash',
              activeModelShort: 'gemini-3-flash',
              context: {
                totalTokens: 128000,
                compactionLimitTokens: 256000,
                limitTokens: 256000,
                toolResultsTokens: 76000,
                assistantTokens: 42000,
                userRulesTokens: 10000,
              },
              recentSteps: mainSteps.map((s) => ({
                ...s,
                agentId: 'main',
                agentBadge: '主',
                isSubagent: false,
              })),
              modelBreakdown: mainModels,
              agents: [
                {
                  agentId: 'main',
                  isMain: true,
                  index: 0,
                  shortLabel: '主代理',
                  badgeText: '主',
                  stepCount: 2,
                  activeModelLabel: 'Gemini 4 Hydrogen',
                  activeModelShort: 'gemini-4-hydrogen',
                  recentSteps: mainSteps.map((s) => ({
                    ...s,
                    agentId: 'main',
                    agentBadge: '主',
                    isSubagent: false,
                  })),
                  modelBreakdown: mainModels,
                },
                {
                  agentId: 'sub-fast-1',
                  isMain: false,
                  index: 1,
                  shortLabel: '子代理 #1',
                  badgeText: '子1',
                  role: 'Flash Researcher',
                  isRunning: true,
                  stepCount: 1,
                  activeModelLabel: 'Gemini 3 Flash',
                  activeModelShort: 'gemini-3-flash',
                  recentSteps: [subStep],
                  modelBreakdown: [subModel],
                },
              ],
              aggregated: {
                agentId: 'all',
                shortLabel: '全部汇总',
                badgeText: '全部',
                stepCount: 3,
                activeAgentId: 'sub-fast-1',
                activeModelLabel: 'Gemini 3 Flash',
                activeModelShort: 'gemini-3-flash',
                recentSteps: [
                  subStep,
                  ...mainSteps.map((s) => ({
                    ...s,
                    agentId: 'main',
                    agentBadge: '主',
                    isSubagent: false,
                  })),
                ],
                modelBreakdown: [...mainModels, subModel],
              },
            };
          })(),
          consumption: (() => {
            const isAllRange = String(url).includes('range=all');
            const dayCount = isAllRange ? 120 : 30;
            const baseDayMs = Date.UTC(2026, 6, 18, 0, 0, 0);
            const trendSeries = Array.from({ length: dayCount }, (_, idx) => {
              const sMs = baseDayMs + idx * 86400_000;
              const d = new Date(sMs);
              const tokens = idx % 3 === 0 ? (idx + 1) * 100_000 : 0;
              return {
                index: idx,
                startMs: sMs,
                endMs: sMs + 86400_000,
                granularity: 'day',
                label: `${d.getMonth() + 1}/${String(d.getDate()).padStart(2, '0')}`,
                fullLabel: `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 (周六)`,
                tokens,
                inputTokens: tokens > 0 ? 20_000 : 0,
                cacheReadTokens: tokens > 0 ? tokens - 25_000 : 0,
                outputTokens: tokens > 0 ? 5_000 : 0,
                costUsd: tokens > 0 ? 0.12 : 0,
                calls: tokens > 0 ? 4 : 0,
              };
            });
            return {
              selectedRange: {
                key: isAllRange ? 'all' : 'today',
                label: isAllRange ? '全部时间' : '今天',
                startMs: baseDayMs,
                endMs: baseDayMs + dayCount * 86400_000,
              },
              session: { totalTokens: 128000, costUsd: 0.42, unpricedCalls: 12 },
              account: { totalTokens: 500000, costUsd: 1.5, unpricedCalls: 3993 },
              trendSeries,
            };
          })(),
          quotas: {
            meta: { hasOfficialData: true },
            activePool: { family: 'Carbon', poolLabel: 'Carbon', remainingPct: 68, weeklyRemainingPct: 81 },
            pools: [
              {
                poolKey: 'Gemini',
                poolLabel: 'Gemini',
                usedPct: 56,
                remainingPct: currentAccountEmail === 'test@example.com' ? 44 : 0,
                resetTime: new Date(Date.now() + 2 * 3600_000).toISOString(),
                weeklyUsedPct: 74,
                weeklyRemainingPct: 26,
                weeklyResetTime: new Date(Date.now() + 4 * 24 * 3600_000).toISOString(),
                cycle5h: { tokens: 3_100_000, costUsd: 0.92, calls: 18 },
                cycleWeekly: { tokens: 18_200_000, costUsd: 5.4, calls: 112 },
              },
              {
                poolKey: 'Claude & GPT',
                poolLabel: 'Claude & GPT',
                usedPct: 0,
                remainingPct: 100,
                resetTime: new Date(Date.now() + 5 * 3600_000).toISOString(),
                weeklyUsedPct: 9,
                weeklyRemainingPct: 91,
                weeklyResetTime: new Date(Date.now() + 6 * 24 * 3600_000).toISOString(),
                cycle5h: { tokens: 0, costUsd: 0, calls: 0 },
                cycleWeekly: { tokens: 7_300_000, costUsd: 3.82, calls: 48 },
              },
            ],
            weekly: {
              isOfficial: true,
              remainingPct: 81,
              tokens: 25_500_000,
              costUsd: 9.22,
              calls: 160,
            },
          },
          modelBreakdown: [],
        }),
      };
    },
  };
  mockWindow.window = mockWindow;
  mockWindow.globalThis = mockWindow;

  const sandbox = vm.createContext({
    window: mockWindow,
    globalThis: mockWindow,
    document: mockDocument,
    location: mockLocation,
    navigator: {},
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    fetch: mockWindow.fetch,
    console,
  });

  vm.runInContext(appJs, sandbox);
  await new Promise((r) => setTimeout(r, 40));

  try {
    const ov = mockWindow.__AGUsageMonitorOverlay;
    assert.ok(ov, 'Overlay handle should be registered on window');
    assert.equal(ov.ensureAlive(), true);

    const capsuleHost = mockDocument.getElementById('ag-usage-monitor-capsule');
    const portalHost = mockDocument.getElementById('ag-usage-monitor-portal');
    assert.ok(capsuleHost, 'Capsule host mounted');
    assert.ok(portalHost, 'Portal host mounted');
    assert.equal(capsuleHost.getAttribute('data-dock'), 'flow');
    assert.equal(capsuleHost.parentNode, titleRight);
    assert.equal(titleRight.firstChild, capsuleHost, 'Capsule inserted before native right buttons');

    // Verify authenticated bridge call & automatic /c/<uuid> route tracking
    assert.ok(fetchedUrls.length >= 1);
    assert.ok(fetchedUrls[0].startsWith('http://127.0.0.1:49152/api/telemetry?'));
    assert.ok(fetchedUrls[0].includes('conversationId=aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb'));
    assert.equal(fetchedHeaders[0]['X-Usage-Monitor-Token'], 'secret-bridge-token-123');

    // Verify dual topbar buttons: left multi-session button (.wm-multi-btn) before right telemetry capsule (.wm-capsule-btn)
    const multiBtn = capsuleHost.shadowRoot.querySelector('.wm-multi-btn');
    const capsuleBtn = capsuleHost.shadowRoot.querySelector('.wm-capsule-btn');
    assert.ok(multiBtn, 'Left multi-session button mounted');
    assert.ok(capsuleBtn, 'Right telemetry capsule button mounted');
    assert.ok(
      capsuleHost.shadowRoot.children.indexOf(multiBtn) <
        capsuleHost.shadowRoot.children.indexOf(capsuleBtn),
      'Multi-session button sits immediately to the left of telemetry capsule'
    );
    assert.equal(capsuleHost.getAttribute('data-modern-ui'), 'true', 'Modern UI enabled out-of-the-box');
    const readCapVal = (el) => el.getAttribute('data-od-value') ?? el.textContent;
    assert.equal(multiBtn.querySelector('.svg-icon'), null, 'Multi-session button has zero SVG clutter');
    assert.equal(multiBtn.classList.contains('is-running'), true);
    const multiLabelEl = multiBtn.querySelector('.wm-multi-label');
    assert.equal(readCapVal(multiLabelEl), '2 运行 · 1 子');

    // Verify capsule reactive text (default order: 92.4 t/s without bolt SVG, 0.85s TTFT, cache_hit, 50% context)
    const defaultCapSlots = capsuleHost.shadowRoot
      .querySelectorAll('.wm-cap-slot')
      .filter((el) => !el.hasAttribute('hidden'));
    const ctxPctEl = capsuleHost.shadowRoot.querySelector('.wm-ctx-pct');
    const speedSegEl = capsuleHost.shadowRoot.querySelector('.wm-seg-speed');
    assert.equal(defaultCapSlots.length, 4);
    assert.equal(defaultCapSlots[0].getAttribute('data-metric'), 'tps');
    assert.equal(defaultCapSlots[1].getAttribute('data-metric'), 'ttft');
    assert.equal(defaultCapSlots[2].getAttribute('data-metric'), 'cache_hit');
    assert.equal(defaultCapSlots[3].getAttribute('data-metric'), 'context');
    assert.equal(speedSegEl.children.length, 1, 'Speed segment has no lightning bolt SVG');
    assert.equal(speedSegEl.querySelector('.svg-icon'), null);
    assert.ok(readCapVal(speedSegEl.children[0]).includes('92.4 t/s'));
    assert.equal(readCapVal(defaultCapSlots[1].children[0]), '0.85s');
    assert.equal(readCapVal(ctxPctEl), '50%');

    // Verify hovering left multi-session button opens .wm-multi-panel with live tasks, subagents, and recent sessions
    const multiPanelEl = portalHost.shadowRoot.querySelector('.wm-multi-panel');
    const hoverTipEl = portalHost.shadowRoot.querySelector('.wm-hover-tip');
    assert.ok(multiPanelEl, 'Multi-session floating panel mounted in portal shadow root');
    assert.equal(multiPanelEl.children.length, 3, 'Single-layer online sessions panel (header + empty state + running list)');

    multiBtn.dispatchEvent({ type: 'mouseenter', clientX: 930, clientY: 18 });
    assert.equal(ov.isMultiOpen(), true);
    assert.equal(ov.isMultiHoverOpen(), true);
    assert.equal(multiPanelEl.hasAttribute('hidden'), false);

    // Stationary pointer inside multiBtn prevents synthetic mouseleave blink
    multiBtn.dispatchEvent({ type: 'mouseleave', clientX: 930, clientY: 18 });
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(ov.isMultiOpen(), true, 'Stationary pointer inside multi button prevents synthetic mouseleave blink');

    const runningListEl = multiPanelEl.querySelector('.live-activity-list');
    assert.equal(runningListEl.children.length, 2, 'Both running session cards rendered');
    const liveTaskCard = runningListEl.children[0];
    const soloTaskCard = runningListEl.children[1];
    assert.equal(liveTaskCard.querySelector('.live-task-title').textContent, 'Background Security Audit');
    assert.equal(liveTaskCard.querySelector('.badge-main').hasAttribute('hidden'), false, 'Session with subagents shows 主 badge');
    assert.equal(liveTaskCard.querySelector('.live-activity-phase').textContent, '执行命令');
    assert.equal(liveTaskCard.querySelector('.live-sub-list').hasAttribute('hidden'), false, 'Active subagents auto-expanded');
    assert.equal(liveTaskCard.querySelector('.live-sub-role').textContent, 'Auth Researcher');
    assert.equal(soloTaskCard.querySelector('.live-task-title').textContent, 'Solo Refactor Task');
    assert.equal(soloTaskCard.querySelector('.badge-main').hasAttribute('hidden'), true, 'Session without subagents hides 主 badge');
    const liveDotSvg = liveTaskCard.querySelector('.live-activity-dot').children[0];
    assert.equal(liveDotSvg.attributes.get('width'), '11', 'Enlarged live activity SVG dot size is 11');
    assert.equal(liveDotSvg.children[0].attributes.get('r'), '5', 'Enlarged dot circle radius is 5');
    assert.match(stylesCss, /\.wm-multi-dot\s*\{\s*width:\s*8px;\s*height:\s*8px;/, 'Topbar multi-session dot enlarged to 8px');
    assert.match(
      stylesCss,
      /\.wm-hover-tip\s*\{[^}]*width:\s*min\(calc\(522px \* var\(--ui-panel-scale, 1\)\),\s*calc\(100vw - 24px\)\);/,
      'Hover floating card base width is 522px and scales with --ui-panel-scale'
    );
    assert.equal(multiPanelEl.querySelector('.wm-recent-list'), null, 'Recent sessions list removed so panel shows online sessions only');
    assert.equal(multiPanelEl.querySelector('.panel'), null, 'Single-layer multi-session panel without nested .panel box');

    // Verify hovering right capsule closes unpinned multi-session panel and opens decoupled 3-widget hover HUD (.wm-hover-tip)
    assert.ok(hoverTipEl, 'Hover overview HUD mounted in portal shadow root');
    assert.equal(
      hoverTipEl.children.length,
      2,
      'Hover HUD has optional update banner + decoupled .wm-hover-widgets host'
    );
    const hoverWidgetsHost = hoverTipEl.querySelector('.wm-hover-widgets');
    assert.equal(hoverWidgetsHost.children.length, 0, 'Preview is lazy until first hover');
    assert.equal(
      multiPanelEl.querySelector('.wm-multi-empty-hint'),
      null,
      'Redundant hover/pin hint copy removed from multi-session empty state'
    );

    capsuleBtn.dispatchEvent({ type: 'mouseenter', clientX: 960, clientY: 18 });
    assert.equal(ov.isMultiOpen(), false, 'Mutual exclusion closes unpinned multi-session panel');
    assert.equal(ov.isHoverOpen(), true);
    assert.equal(hoverTipEl.hasAttribute('hidden'), false);
    assert.equal(hoverWidgetsHost.children.length, 2, 'First hover mounts metrics and context');

    // Transient mouseleave while pointer remains inside capsule rect (900..1080 x 6..32) must NOT close hover HUD
    capsuleBtn.dispatchEvent({ type: 'mouseleave', clientX: 960, clientY: 18 });
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(ov.isHoverOpen(), true, 'Stationary pointer inside capsule prevents synthetic mouseleave blink');

    const hoverMatrix = hoverTipEl.querySelector('.telemetry-matrix');
    const hoverLegendGrid = hoverTipEl.querySelector('.ctx-legend-grid');
    assert.equal(hoverTipEl.querySelector('.wm-hover-quota-pools'), null, 'Legacy 可用额度 removed from hover HUD');
    assert.equal(hoverMatrix.children.length, 4);
    assert.deepEqual(
      hoverMatrix.querySelectorAll('.cell-label').map((el) => el.textContent),
      ['实时速度', '首字延迟', '实时缓存', '本次费用']
    );
    assert.equal(hoverMatrix.children[0].children[1].textContent, '92.4 tok/s');
    assert.equal(hoverMatrix.children[3].children[1].textContent, '$0.040');
    assert.equal(hoverLegendGrid.children.length, 10, 'All 10 context legend slots pre-reserved');
    assert.equal(hoverLegendGrid.hasAttribute('hidden'), true, 'Context legend defaults collapsed');
    const firstLegendSlotBefore = hoverLegendGrid.children[0];
    assert.equal(firstLegendSlotBefore.children[0].children[1].textContent, '工具结果');
    assert.equal(firstLegendSlotBefore.children[1].textContent, '76.0k');
    assert.equal(
      hoverTipEl.querySelector('.wm-hover-quota-foot'),
      null,
      'Redundant quota cycle summary footer removed'
    );

    // Verify clicking multi-session button pins open multi-session panel, and clicking capsule switches to 4-tab panel
    multiBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(ov.isMultiPinnedOpen(), true);
    assert.equal(ov.isHoverOpen(), false);
    assert.equal(multiBtn.classList.contains('is-open'), true);

    ov.open();
    assert.equal(ov.isMultiOpen(), false);
    assert.equal(ov.isHoverOpen(), false);
    assert.equal(hoverTipEl.hasAttribute('hidden'), true);
    assert.equal(ov.isOpen(), true);
    const popoverEl = portalHost.shadowRoot.querySelector('.wm-popover-panel');
    assert.equal(popoverEl.hasAttribute('hidden'), false);
    assert.equal(popoverEl.querySelectorAll('.quota-win-usage').length, 0, 'Cluttered inline quota usage spans removed');
    assert.equal(popoverEl.querySelectorAll('.quota-pool-row').length, 0, 'LiveOverviewView removes redundant 可用额度 preview');
    const overviewCtxMeta = popoverEl.querySelector('.ctx-summary-meta');
    assert.ok(overviewCtxMeta, 'Context window renders structured summary meta');
    assert.equal(overviewCtxMeta.querySelector('.ctx-summary-pct')?.textContent, '50%');
    assert.match(overviewCtxMeta.querySelector('.ctx-summary-ratio')?.textContent || '', /^\(.+\)$/);
    const sessionSummaryPanel = popoverEl.querySelector('.session-summary-panel');
    assert.ok(sessionSummaryPanel, 'LiveOverviewView wraps session metrics inside 会话总览 panel');
    assert.equal(sessionSummaryPanel.querySelector('.panel-title')?.textContent, '会话总览');
    assert.deepEqual(
      sessionSummaryPanel.querySelectorAll('.cell-label').map((el) => el.textContent),
      ['速度', '首字', '缓存', '费用']
    );

    // Verify Shadow DOM retargeted click inside CustomSelect does NOT close select or popover
    const selectRoot = portalHost.shadowRoot.querySelector('.custom-select');
    const selectTrigger = selectRoot.querySelector('.select-trigger');
    selectTrigger.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(selectRoot.classList.contains('is-open'), true);

    // Simulate document capture-phase click retargeted to portalHost while composedPath includes selectRoot
    for (const fn of docListeners.get('click') || []) {
      fn({
        target: portalHost,
        composedPath: () => [selectTrigger, selectRoot, popoverEl, portalHost.shadowRoot, portalHost, body, docRoot],
      });
    }
    assert.equal(selectRoot.classList.contains('is-open'), true, 'CustomSelect stays open via composedPath');
    selectTrigger.dispatchEvent({ type: 'click', stopPropagation() {} });

    // Verify unified 4-tab shell (实时监控 / 用量统计 / 宿主机性能 / 偏好设置) and single-page SettingsView without 账号 tab.
    const pillTabs = popoverEl.querySelectorAll('.pill-tab');
    assert.deepEqual(
      pillTabs.map((tab) => tab.querySelector('.pill-tab-label').textContent),
      ['实时监控', '用量统计', '宿主机性能', '偏好设置']
    );
    pillTabs[pillTabs.length - 1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));

    const allPanes = popoverEl.querySelectorAll('.view-pane');
    assert.equal(allPanes.length, 4, 'Merged 4 top-level view panes (overview+steps, consumption, host_perf, settings)');
    const settingsRoot = popoverEl.querySelector('.settings-view-root');
    assert.equal(settingsRoot.querySelector('.settings-subnav-bar'), null, 'Settings sub-navigation bar removed');
    assert.equal(settingsRoot.querySelector('.settings-thirdnav-bar'), null, 'Streamlined SettingsView removes 3rd-level structure menu bar');
    assert.equal(settingsRoot.querySelector('.settings-account-risk-mask'), null, 'Account risk prompt removed from SettingsView');
    const generalPane = settingsRoot.querySelector('.settings-tab-stack');
    assert.ok(generalPane && !generalPane.hasAttribute('hidden'), 'Single-page SettingsView general stack visible');

    // --- Tab 0: 常规 (languageSwitch, uiThemeSwitch, themeAccent, fontScaleSwitch, stepModelSelect, windowMountSelect, sync/update, rebuild/reset) ---
    const generalSegControls = generalPane.querySelectorAll('.segmented');
    assert.equal(
      generalSegControls.length,
      3,
      'Streamlined General tab has Language, UI Style, and FontScale segmented controls'
    );
    const langBtns = generalSegControls[0].querySelectorAll('.seg-btn');
    const uiThemeBtns = generalSegControls[1].querySelectorAll('.seg-btn');
    const fontScaleBtns = generalSegControls[2].querySelectorAll('.seg-btn');
    assert.equal(langBtns.length, 3, 'Language switch has 跟随系统 / 简体中文 / English');
    assert.equal(langBtns[0].textContent, '跟随系统');
    assert.equal(langBtns[1].textContent, '简体中文');
    assert.equal(langBtns[2].textContent, 'English');
    assert.equal(langBtns[1].classList.contains('is-active'), true, 'mockSettings language zh-CN selects index 1');

    // UI Style switch: defaults to liquid_glass (left), toggles cleanly to classic/default (right) and back across both hosts & portals
    assert.equal(uiThemeBtns.length, 2, 'UI Style switch has 液态玻璃 / 经典');
    assert.equal(uiThemeBtns[0].textContent, '液态玻璃');
    assert.equal(uiThemeBtns[1].textContent, '经典');
    assert.equal(portalHost.getAttribute('data-ui-theme'), 'liquid-glass');
    assert.equal(capsuleHost.getAttribute('data-ui-theme'), 'liquid-glass');
    assert.equal(popoverEl.getAttribute('data-ui-theme'), 'liquid-glass');
    uiThemeBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.uiTheme, 'default');
    assert.equal(portalHost.getAttribute('data-ui-theme'), 'default', 'Portal host switches to classic (default) theme');
    assert.equal(capsuleHost.getAttribute('data-ui-theme'), 'default', 'Capsule host switches to classic (default) theme');
    assert.equal(popoverEl.getAttribute('data-ui-theme'), 'default', 'Popover panel switches to classic (default) theme');
    uiThemeBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.uiTheme, 'liquid_glass');
    assert.equal(portalHost.getAttribute('data-ui-theme'), 'liquid-glass', 'Restores liquid-glass theme cleanly');

    const generalSelects = generalPane.querySelectorAll('.custom-select');
    assert.equal(generalSelects.length, 2, 'General tab has Model Display Format and Mount Mode selects');
    const modelFormatSelectEl = generalSelects[0];
    const mountSelectEl = generalSelects[1];

    // Theme accent picker: switch to emerald, verify CSS vars injected on both hosts, then restore host
    const swatchBtns = generalPane.querySelectorAll('.theme-swatch-btn');
    assert.equal(swatchBtns.length, 6, '6 curated theme swatches rendered');
    const emeraldBtn = swatchBtns.find((b) => b.getAttribute('data-accent-key') === 'emerald');
    emeraldBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.themeAccent, 'emerald');
    assert.equal(portalHost.style.getPropertyValue('--user-accent-primary'), 'hsl(152 66% 39%)', 'Portal host gets emerald accent');
    assert.equal(capsuleHost.style.getPropertyValue('--user-accent-primary'), 'hsl(152 66% 39%)', 'Capsule host gets emerald accent');
    const hostChipBtn = generalPane.querySelector('.theme-host-chip');
    hostChipBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.themeAccent, 'host');
    assert.equal(portalHost.style.getPropertyValue('--user-accent-primary'), '', 'Host accent clears override');

    // Font scale: switch to xl (1.28), verify portalHost and inner panels scale while capsuleHost NEVER scales
    assert.equal(fontScaleBtns.length, 4, 'Font scale segmented control has sm / md / lg / xl');
    fontScaleBtns[3].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.fontScale, 'xl');
    assert.equal(portalHost.style.getPropertyValue('--ui-font-scale'), '1.28', 'Portal host scales to 1.28');
    assert.equal(portalHost.style.getPropertyValue('--ui-panel-scale'), '1.18', 'Portal host panel width scales to 1.18');
    assert.equal(popoverEl.getAttribute('data-font-scale'), 'xl', 'Popover panel receives data-font-scale');
    assert.equal(hoverTipEl.getAttribute('data-font-scale'), 'xl', 'Hover card receives data-font-scale');
    assert.equal(multiPanelEl.getAttribute('data-font-scale'), 'xl', 'Multi-session panel receives data-font-scale');
    assert.equal(capsuleHost.style.getPropertyValue('--ui-font-scale'), '', 'Capsule host strictly excludes font scale');
    assert.equal(capsuleHost.hasAttribute('data-font-scale'), false);
    fontScaleBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.fontScale, 'md');
    assert.equal(portalHost.style.getPropertyValue('--ui-font-scale'), '');
    assert.equal(portalHost.style.getPropertyValue('--ui-panel-scale'), '');
    assert.equal(portalHost.getAttribute('data-font-scale'), 'md');
    assert.equal(popoverEl.getAttribute('data-font-scale'), 'md');

    // Live i18n switch: zh-CN -> en-US (index 2) -> auto (index 0) -> zh-CN (index 1) without page reload
    langBtns[2].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.language, 'en-US');
    assert.deepEqual(
      pillTabs.map((tab) => tab.querySelector('.pill-tab-label').textContent),
      ['Live', 'Usage', 'Host Perf', 'Settings']
    );
    langBtns[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.language, 'auto');
    langBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.language, 'zh-CN');
    assert.deepEqual(
      pillTabs.map((tab) => tab.querySelector('.pill-tab-label').textContent),
      ['实时监控', '用量统计', '宿主机性能', '偏好设置']
    );

    // Toggle stepModelSelect: short -> upstream -> short (2-way concise/full selector)
    assert.ok(modelFormatSelectEl.querySelector('.select-label').textContent.includes('简洁 (如 neon high)'));
    modelFormatSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(modelFormatSelectEl.querySelectorAll('.select-option').length, 2);
    modelFormatSelectEl.querySelectorAll('.select-option')[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.modelDisplayMode, 'upstream');
    assert.equal(mockSettings.showUpstreamModel, true);
    assert.ok(modelFormatSelectEl.querySelector('.select-label').textContent.includes('完整 (如 gemini-neon high)'));
    modelFormatSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    modelFormatSelectEl.querySelectorAll('.select-option')[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.modelDisplayMode, 'short');
    assert.equal(mockSettings.showUpstreamModel, false);

    // Exercise each mount mode through the settings control in the compiled bundle.
    assert.ok(mountSelectEl.querySelector('.select-label').textContent.includes('顶部栏胶囊'));
    mountSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.deepEqual(
      mountSelectEl.querySelectorAll('.select-option').map((option) => option.getAttribute('data-value')),
      ['composer', 'dual', 'floating', 'sidebar']
    );
    mountSelectEl.querySelector('[data-value="composer"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.windowMountMode, 'composer', 'windowMountMode persisted as composer');
    assert.equal(mockSettings.enableWindowOverlay, true);
    assert.ok(mountSelectEl.querySelector('.select-label').textContent.includes('输入框胶囊'));
    mountSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    mountSelectEl.querySelector('[data-value="floating"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.windowMountMode, 'floating');
    assert.equal(mockSettings.enableWindowOverlay, true);
    assert.ok(mountSelectEl.querySelector('.select-label').textContent.includes('页内悬浮窗'));
    assert.equal(popoverEl.classList.contains('is-floating'), true);
    assert.equal(ov.isOpen(), true);
    mountSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    mountSelectEl.querySelector('[data-value="sidebar"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.windowMountMode, 'sidebar', 'windowMountMode persisted as sidebar');
    assert.equal(mockSettings.enableWindowOverlay, false);
    mountSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    mountSelectEl.querySelector('[data-value="dual"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mockSettings.windowMountMode, 'dual', 'windowMountMode persisted back to dual');
    assert.equal(mockSettings.enableWindowOverlay, true);
    ov.open();

    // Topbar/hover update prompt still renders in default manual mode
    const topbarUpdateBtn = capsuleHost.shadowRoot.querySelector('.wm-update-btn');
    const hoverUpdateBar = hoverTipEl.querySelector('.wm-hover-update-bar');
    const headerUpdateBtn = popoverEl.querySelector('.update-badge-btn');
    assert.ok(topbarUpdateBtn && hoverUpdateBar && headerUpdateBtn);
    assert.equal(topbarUpdateBtn.hasAttribute('hidden'), false);
    assert.equal(topbarUpdateBtn.querySelector('.wm-update-label').textContent, 'v1.5.0');

    // Maintenance row in General tab: rebuild trajectory cache & 2-step reset confirm
    const maintBtns = generalPane.querySelectorAll('.btn-secondary');
    const rebuildBtn = maintBtns.find((b) => /重建缓存/.test(b.textContent));
    const resetAllBtn = maintBtns.find((b) => /恢复默认/.test(b.textContent));
    rebuildBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cacheRebuildCalls, 1, 'POST /api/cache/rebuild invoked cleanly');

    mockSettings.themeAccent = 'emerald';
    resetAllBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(resetAllBtn.classList.contains('btn-danger-confirm'), true, '1st click arms confirmation state');
    assert.equal(mockSettings.themeAccent, 'emerald', 'Not yet reset on 1st click');
    resetAllBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(mockSettings.themeAccent, 'host', '2nd click resets themeAccent to default');

    // Verify ConsumptionView omits "+ 待定" / "3993 步费用待定" and StepsDetailView protects header title
    pillTabs[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    const heroCostEl = popoverEl.querySelector('.cons-hero-cost');
    assert.equal(heroCostEl.textContent, '$1.50', 'Consumption hero cost omits + 待定');
    const heroCostBaseline = heroCostEl.parentElement;
    assert.equal(
      heroCostBaseline.children.length,
      1,
      'Consumption hero cost omits redundant CNY approx subtext'
    );
    assert.ok(popoverEl.querySelector('.steps-panel-header'), 'Steps header flex wrapper present');
    assert.equal(popoverEl.querySelector('.steps-panel-title'), null, 'Redundant steps header title removed');

    // Verify <=90d renders flush edge-to-edge SVG line chart, while >90d ('all' = 120 days) switches to GitHub-style daily heatmap grid
    const plotStageEl = popoverEl.querySelector('.trend-plot-stage');
    const heatmapStageEl = popoverEl.querySelector('.trend-heatmap-stage');
    assert.equal(plotStageEl.hasAttribute('hidden'), false, 'Line chart visible for <=90 days');
    assert.equal(heatmapStageEl.hasAttribute('hidden'), true, 'Heatmap hidden for <=90 days');
    const consTrendTicks = popoverEl.querySelector('.trend-x-axis').querySelectorAll('.trend-x-tick');
    assert.equal(consTrendTicks[0].classList.contains('is-start'), true);
    assert.equal(consTrendTicks[0].style.getPropertyValue('--tick-x'), '0.00%', 'Consumption trend start tick flush left');
    assert.equal(consTrendTicks[consTrendTicks.length - 1].classList.contains('is-end'), true);
    assert.equal(
      consTrendTicks[consTrendTicks.length - 1].style.getPropertyValue('--tick-x'),
      '100.00%',
      'Consumption trend end tick flush right'
    );
    assert.equal(
      plotStageEl.querySelector('.trend-svg').getAttribute('viewBox'),
      '0 0 180 184',
      'TrendAreaChart dynamically adapts viewBox width to measured container width (180px in MockNode)'
    );
    assert.match(
      plotStageEl.querySelector('.trend-line').getAttribute('d') || '',
      /^M 1\.0 .* 179\.0 \d+\.\d$/,
      'Consumption trend curve spans flush edge-to-edge (1.0..179.0) across measured 180px viewBox'
    );
    assert.match(stylesCss, /\.app-shell\s*\{[^}]*max-width:\s*none;/, 'Sidecar .app-shell removes 560px width cap');
    assert.doesNotMatch(
      stylesCss,
      /hsl\(145\s+78%\s+60%\)/,
      'Heatmap palette uses unified project blue tokens instead of hardcoded green'
    );

    // Click '全部' ('all' in ConsumptionView timeFilterSwitch) to load 120-day series
    const consPane = popoverEl.querySelectorAll('.view-pane')[1];
    const consTimeSegBtns = consPane.querySelectorAll('.seg-btn');
    const allRangeBtn =
      consTimeSegBtns.find((btn) => btn.getAttribute('data-seg-value') === 'all') ||
      consTimeSegBtns[6];
    allRangeBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 35));

    assert.equal(plotStageEl.hasAttribute('hidden'), true, 'Line chart hidden when trend exceeds 90 days');
    assert.equal(heatmapStageEl.hasAttribute('hidden'), false, 'GitHub heatmap shown when trend exceeds 90 days');
    const hmGridEl = heatmapStageEl.querySelector('.trend-hm-grid');
    const realDayCells = hmGridEl.children.filter((c) => !c.classList.contains('is-pad'));
    assert.equal(realDayCells.length, 120, 'Renders exactly 1 cell per day for 120-day span');
    assert.ok(
      realDayCells.some((c) => c.classList.contains('lv-0')) &&
        realDayCells.some((c) => c.classList.contains('lv-4')),
      'Assigns empty lv-0 and peak lv-4 intensity classes across daily squares'
    );
    assert.match(
      heatmapStageEl.querySelector('.trend-hm-summary').textContent,
      /^活跃 40\/120 天 · 峰值 /
    );

    // Hovering a heatmap day square populates shared tooltip and docks away from hovered row
    const chartWrapEl = heatmapStageEl.parentElement;
    const savedHeatmapContainerRects = [];
    for (let node = chartWrapEl; node && node.nodeType === 1; node = node.parentNode) {
      savedHeatmapContainerRects.push([
        node,
        Object.getOwnPropertyDescriptor(node, 'getBoundingClientRect'),
      ]);
      node.getBoundingClientRect = () => ({
        left: 80,
        top: 120,
        right: 560,
        bottom: 640,
        width: 480,
        height: 520,
      });
      if (node === popoverEl) break;
    }
    const activeCell = realDayCells[0];
    hmGridEl.dispatchEvent({ type: 'mouseover', target: activeCell });
    const trendTooltipEl = popoverEl.querySelector('.trend-tooltip');
    assert.equal(trendTooltipEl.hasAttribute('hidden'), false, 'Tooltip opens on heatmap cell hover');
    assert.equal(activeCell.classList.contains('is-hovered'), true);
    assert.match(trendTooltipEl.querySelector('.trend-tip-tokens').textContent, /100\.0k TOKEN/);

    // Crossing 2px inter-cell gaps keeps highlight/tooltip steady without flickering, and fast jumps snap to nearest cell
    const hmBodyEl = heatmapStageEl.querySelector('.trend-heatmap-body');
    const hmTotalWeeks = Number(hmBodyEl.style.getPropertyValue('--hm-weeks'));
    const origGridRectFn = hmGridEl.getBoundingClientRect;
    hmGridEl.getBoundingClientRect = () => ({
      left: 100,
      top: 200,
      width: hmTotalWeeks * 10 - 2,
      height: 7 * 10 - 2,
      right: 100 + hmTotalWeeks * 10 - 2,
      bottom: 200 + 7 * 10 - 2,
    });
    const activeCol = Number(activeCell.getAttribute('data-hm-col'));
    const activeRow = Number(activeCell.getAttribute('data-hm-row'));
    hmGridEl.dispatchEvent({ type: 'mouseover', target: hmGridEl });
    assert.equal(trendTooltipEl.hasAttribute('hidden'), false, 'Container mouseover in gap does not blink tooltip');
    hmGridEl.dispatchEvent({
      type: 'mousemove',
      target: hmGridEl,
      clientX: 100 + activeCol * 10 + 9,
      clientY: 200 + activeRow * 10 + 4,
    });
    assert.equal(trendTooltipEl.hasAttribute('hidden'), false, 'Tooltip stays visible in 2px gap beside active cell');
    assert.equal(activeCell.classList.contains('is-hovered'), true, 'Active cell stays highlighted across bordering gap');

    const snappedCol5Cell = realDayCells.find(
      (c) => c.getAttribute('data-hm-col') === '5' && c.getAttribute('data-hm-row') === '2'
    );
    assert.ok(snappedCol5Cell, 'Target cell at col=5,row=2 exists');
    hmGridEl.dispatchEvent({
      type: 'mousemove',
      target: hmGridEl,
      clientX: 100 + 5 * 10 + 8.4,
      clientY: 200 + 2 * 10 + 4,
    });
    assert.equal(trendTooltipEl.hasAttribute('hidden'), false, 'Tooltip stays visible when snapping across distant gap');
    assert.equal(activeCell.classList.contains('is-hovered'), false);
    assert.equal(snappedCol5Cell.classList.contains('is-hovered'), true, 'Fast pointer jump into distant gap snaps to nearest cell');
    hmGridEl.getBoundingClientRect = origGridRectFn;

    hmGridEl.dispatchEvent({ type: 'mouseleave' });
    assert.equal(trendTooltipEl.hasAttribute('hidden'), true, 'Tooltip hides on mouseleave');
    for (const [node, desc] of savedHeatmapContainerRects) {
      if (desc) Object.defineProperty(node, 'getBoundingClientRect', desc);
      else delete node.getBoundingClientRect;
    }

    // Verify embedded StepsDetailView in 实时监控 renders the 6 streamlined default columns ('时间', '模型', '速度', '首字', '缓存命中率', '费用')
    pillTabs[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    const stepsPane = allPanes[0];
    assert.ok(stepsPane.querySelector('.steps-embedded-panel'), 'StepsDetailView embedded cleanly inside LiveOverviewView');
    const stepHeaders = stepsPane.querySelectorAll('.data-table')[0].children[0].children[0].children;
    assert.deepEqual(
      Array.from(stepHeaders, (th) => th.textContent),
      ['时间', '模型', '速度', '首字', '缓存命中率', '费用']
    );
    const stepRows = stepsPane.querySelectorAll('.data-table')[0].children[1].children;
    assert.equal(stepRows.length, 2);

    // Verify minimalist Turn Rail (.has-turn-rail, cap & origin dots) is off by default and activates cleanly when enabled
    const stepsDataTable = stepsPane.querySelectorAll('.data-table')[0];
    assert.equal(stepsDataTable.classList.contains('has-turn-rail'), false, 'Turn rail off by default after full reset');
    assert.equal(
      Array.from(stepRows).every(
        (tr) => tr.children[2].querySelector('.cell-value')?.getAttribute('class') === 'cell-value'
      ),
      true,
      'Speed column monochrome by default after full reset'
    );
    mockSettings.showStepTurnRail = true;
    popoverEl.querySelector('.app-shell').dispatchEvent({
      type: 'keydown',
      key: 'r',
      defaultPrevented: false,
      preventDefault() {},
    });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(stepsDataTable.classList.contains('has-turn-rail'), true, 'Turn rail active when showStepTurnRail=true');
    const row0Rail = stepRows[0].children[0].querySelector('.turn-rail');
    const row1Rail = stepRows[1].children[0].querySelector('.turn-rail');
    assert.equal(row0Rail.hasAttribute('hidden'), false);
    assert.equal(row0Rail.classList.contains('is-latest'), true);
    assert.equal(row0Rail.classList.contains('is-cap'), true, 'Newest step in turn renders cap dot');
    assert.equal(row1Rail.classList.contains('is-origin'), true, 'First step of user turn renders hollow origin dot');

    const turnPromptTipEl = stepsPane.querySelector('.turn-prompt-tip');
    assert.equal(turnPromptTipEl.hasAttribute('hidden'), true, 'Prompt preview tooltip hidden initially');
    stepRows[0].children[0].onmouseenter({ target: stepRows[0].children[0] });
    assert.equal(turnPromptTipEl.hasAttribute('hidden'), false, 'Hovering first cell opens turn prompt preview');
    assert.equal(turnPromptTipEl.textContent, '请优化调用明细与轮次导轨');
    stepRows[0].children[0].onmouseleave();
    assert.equal(turnPromptTipEl.hasAttribute('hidden'), true, 'Leaving cell hides turn prompt preview');

    // Verify embedded header removes 汇总/按步查看 toggle and shows '明细' + inline multi-select model filter
    assert.equal(stepsPane.querySelector('.steps-panel-header .segmented'), null, 'Embedded StepsDetailView removes 汇总 toggle');
    assert.equal(stepsPane.querySelector('.models-analytics-pane'), null, 'Embedded StepsDetailView omits 汇总 analytics pane');
    assert.equal(stepsPane.querySelector('.steps-panel-header .panel-title')?.textContent, '明细');

    const stepsModelSelectEl = stepsPane.querySelector('.steps-inline-model-select');
    assert.ok(stepsModelSelectEl, 'Inline model multi-select mounted in 明细 header');
    assert.equal(
      stepsModelSelectEl.hasAttribute('hidden'),
      false,
      'Steps model dropdown visible when >1 model exists in 明细'
    );
    assert.equal(stepsModelSelectEl.classList.contains('is-multi'), true);
    stepsModelSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    const hydroStepOpt = stepsModelSelectEl
      .querySelectorAll('.select-option')
      .find((o) => o.getAttribute('data-value') === 'Gemini Hydrogen');
    assert.ok(hydroStepOpt, 'Gemini Hydrogen option present in 明细 model filter');
    hydroStepOpt.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(
      stepsPane.querySelectorAll('.data-table')[0].children[1].children.length,
      1,
      'Filtering 明细 by Gemini Hydrogen narrows table to 1 matching row'
    );
    // Reset 明细 model filter back to 全部模型
    stepsModelSelectEl
      .querySelectorAll('.select-option')
      .find((o) => o.getAttribute('data-value') === '__all__')
      .dispatchEvent({ type: 'click', stopPropagation() {} });
    stepsModelSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(stepsPane.querySelectorAll('.data-table')[0].children[1].children.length, 2);

    // Simulate live telemetry poll where a subagent spawns on 'Gemini 3 Flash'
    liveSubagentPollActive = true;
    const headerRefreshBtn = popoverEl.querySelector('.session-header').querySelector('.icon-btn');
    headerRefreshBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 260));

    const inlineScopeSelectEl = stepsPane.querySelector('.steps-inline-scope-select');
    assert.equal(inlineScopeSelectEl.hasAttribute('hidden'), false, 'Inline agent scope selector visible when subagents exist');
    assert.equal(inlineScopeSelectEl.classList.contains('is-multi'), true);
    inlineScopeSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    const subScopeOpt = inlineScopeSelectEl
      .querySelectorAll('.select-option')
      .find((o) => o.getAttribute('data-value') === 'sub-fast-1');
    assert.ok(subScopeOpt, 'Subagent scope option rendered');
    subScopeOpt.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      stepsPane.querySelectorAll('.data-table')[0].children[1].children.length,
      1,
      'Scoped to subagent #1 steps'
    );

    // Reset scope to 'all', and verify multi-agent rootTurnIndex rail + decoupled [主]/[子] badge toggle
    inlineScopeSelectEl
      .querySelectorAll('.select-option')
      .find((o) => o.getAttribute('data-value') === 'all')
      .dispatchEvent({ type: 'click', stopPropagation() {} });
    inlineScopeSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));

    const multiStepRows = stepsPane.querySelectorAll('.data-table')[0].children[1].children;
    assert.equal(multiStepRows.length, 3, 'All 3 interleaved main + subagent steps rendered in 全部代理');
    assert.equal(
      multiStepRows[0].children[0].querySelector('.agent-badge').hasAttribute('hidden'),
      false,
      '[子1] badge visible when showStepAgentBadge is true'
    );
    assert.equal(multiStepRows[0].children[0].querySelector('.agent-badge').textContent, '子1');
    assert.equal(multiStepRows[1].children[0].querySelector('.agent-badge').textContent, '主');
    assert.equal(
      multiStepRows[0].children[0].querySelector('.turn-rail').classList.contains('is-cap'),
      true,
      'Interleaved subagent step at top joins unified rootTurnIndex rail as cap'
    );
    assert.equal(
      multiStepRows[1].children[0].querySelector('.turn-rail').classList.contains('is-cap') ||
        multiStepRows[1].children[0].querySelector('.turn-rail').classList.contains('is-origin'),
      false,
      'Middle main step connects continuously along unified rootTurnIndex rail'
    );
    assert.equal(
      multiStepRows[2].children[0].querySelector('.turn-rail').classList.contains('is-origin'),
      true,
      'Earliest main step anchors unified rootTurnIndex rail origin'
    );

    // Hide [主]/[子] badge independently via settings while keeping step numbers (#4, #35, #20) and turn rail intact
    mockSettings.showStepAgentBadge = false;
    popoverEl.querySelector('.app-shell').dispatchEvent({
      type: 'keydown',
      key: 'r',
      defaultPrevented: false,
      preventDefault() {},
    });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(
      multiStepRows[0].children[0].querySelector('.agent-badge').hasAttribute('hidden'),
      true,
      '[子1] badge hidden when showStepAgentBadge=false'
    );
    assert.equal(
      multiStepRows[1].children[0].querySelector('.agent-badge').hasAttribute('hidden'),
      true,
      '[主] badge hidden when showStepAgentBadge=false'
    );
    const pad2 = (n) => String(n).padStart(2, '0');
    const subStepDate = new Date(3500);
    const expectedSubTime = `${pad2(subStepDate.getHours())}:${pad2(subStepDate.getMinutes())}:${pad2(subStepDate.getSeconds())}`;
    assert.equal(
      multiStepRows[0].children[0].children.at(-1).textContent,
      expectedSubTime,
      'Step time remains intact when [主]/[子] badge is hidden'
    );
    assert.equal(
      multiStepRows[0].children[0].querySelector('.turn-rail').hasAttribute('hidden'),
      false,
      'Turn rail remains visible independently of [主]/[子] badge switch'
    );

    // Restore showStepAgentBadge=true and verify [主]/[子] badge + Turn Rail still render in col 0 even when 'step' (步序) column is replaced!
    mockSettings.showStepAgentBadge = true;
    mockSettings.stepTableColumns = ['model', 'tps', 'ttft', 'cache', 'cost'];
    popoverEl.querySelector('.app-shell').dispatchEvent({
      type: 'keydown',
      key: 'r',
      defaultPrevented: false,
      preventDefault() {},
    });
    await new Promise((r) => setTimeout(r, 260));
    const headerCellsNoStep = stepsPane.querySelectorAll('.data-table')[0].children[0].children[0].children;
    assert.equal(headerCellsNoStep[0].textContent, '模型', 'First column is now 模型 after removing 步序');
    assert.equal(
      multiStepRows[0].children[0].querySelector('.agent-badge').hasAttribute('hidden'),
      false,
      '[子1] badge stays visible in leading 模型 column even when 步序 (step) column is absent!'
    );
    assert.equal(multiStepRows[0].children[0].querySelector('.agent-badge').textContent, '子1');
    assert.equal(multiStepRows[1].children[0].querySelector('.agent-badge').textContent, '主');
    assert.equal(
      multiStepRows[0].children[0].querySelector('.turn-rail').hasAttribute('hidden'),
      false,
      'Turn rail also stays visible in leading 模型 column'
    );

    // Reset columns back to default before subsequent route tests
    mockSettings.stepTableColumns = ['time', 'model', 'tps', 'ttft', 'cache', 'cost'];
    popoverEl.querySelector('.app-shell').dispatchEvent({
      type: 'keydown',
      key: 'r',
      defaultPrevented: false,
      preventDefault() {},
    });
    await new Promise((r) => setTimeout(r, 260));
    liveSubagentPollActive = false;

    // Verify bundle version bump NEVER calls window.location.reload() in overlay mode
    currentBundleVer = 'ver-200';
    currentAccountEmail = 'next@example.com';
    mockLocation.pathname = '/c/cccccccc-4444-5555-6666-dddddddddddd';
    for (const fn of winListeners.get('popstate') || []) fn({});
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(reloadCalled, false, 'Host window must never reload on bundle version change');
    assert.ok(
      fetchedUrls.some((u) => u.includes('conversationId=cccccccc-4444-5555-6666-dddddddddddd')),
      'Navigated host route immediately tracked'
    );
    // Verify fallback to CDP RPC relay when browser fetch fails (e.g. CSP connect-src or proxy block)
    let fetchShouldFail = true;
    const origFetch = mockWindow.fetch;
    mockWindow.fetch = async (url, opts) => {
      if (fetchShouldFail) {
        throw new TypeError('Failed to fetch');
      }
      return origFetch(url, opts);
    };
    mockLocation.pathname = '/c/dddddddd-7777-8888-9999-eeeeeeeeeeee';
    for (const fn of winListeners.get('popstate') || []) fn({});
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(mockWindow.__AGUsageMonitorBridge.transportMode, 'cdp');
    assert.equal(Array.isArray(mockWindow.__AGUsageMonitorBridge.rpcQueue), true);
    assert.equal(mockWindow.__AGUsageMonitorBridge.rpcQueue.length, 1);
    const queuedItem = mockWindow.__AGUsageMonitorBridge.rpcQueue.shift();
    const delivered = ov.deliverRpc([
      {
        id: queuedItem.id,
        ok: true,
        status: 200,
        data: {
          uiBundleVersion: 'ver-200',
          settings: { weeklyLimitMode: 'official', weeklyTokenBudget: 150000000, weeklyCostBudget: 100, enableWindowOverlay: true },
          activeConversation: {
            cascadeId: 'dddddddd-7777-8888-9999-eeeeeeeeeeee',
            title: 'CDP Relay Session',
            isRunning: false,
            stepCount: 8,
            latestTokPerSec: 120.5,
            context: { totalTokens: 64000, compactionLimitTokens: 256000, limitTokens: 256000 },
            recentSteps: [],
          },
          consumption: { selectedRange: { key: 'today', label: '今天', startMs: 1, endMs: 2 }, session: {}, account: {}, trendSeries: [] },
          quotas: null,
          modelBreakdown: [],
        },
      },
    ]);
    assert.equal(delivered, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      readCapVal(defaultCapSlots[3].querySelector('.wm-ctx-pct')),
      '25%',
      'CDP relay delivered live telemetry without HTTP'
    );
    assert.equal(readCapVal(defaultCapSlots[0].children[0]), '121 t/s');
    assert.equal(defaultCapSlots[1].hasAttribute('hidden'), false, 'TTFT slot stays pre-reserved even when latestTtftSec is absent');
    assert.equal(readCapVal(defaultCapSlots[1].children[0]), '--s');
    assert.equal(
      hoverLegendGrid.children[0],
      firstLegendSlotBefore,
      'Hover legend updates strictly in-place without DOM node replacement or appendChild'
    );

    assert.equal(createdForms.some((form) => form.className.includes('settings-account-form')), false, 'SettingsView omits account form');
    assert.equal(fetchedUrls.some((url) => url.includes('/api/accounts')), false, 'Account endpoints not polled when account tab removed');

    // Verify in-place bridge port rotation preserves exact DOM host nodes without remount
    fetchShouldFail = false;
    assert.equal(ov.updateBridge({ port: 51234, token: 'rotated-token-456' }), true);
    assert.equal(mockWindow.__AGUsageMonitorBridge.port, 51234);
    assert.equal(mockDocument.getElementById('ag-usage-monitor-capsule'), capsuleHost);
  } finally {
    mockWindow.__AGUsageMonitorOverlay?.dispose?.();
    assert.equal(mockDocument.getElementById('ag-usage-monitor-capsule'), null);
    assert.equal(mockDocument.getElementById('ag-usage-monitor-portal'), null);
  }
});

test('Antigravity IDE argv.json JSONC auto-provisioning preserves comments, upgrades numeric ports to string, and rejects invalid JSONC', () => {
  assert.equal(
    resolveIdeArgvPath({ VSCODE_PORTABLE: 'D:\\PortableIDE' }, 'C:\\Users\\Dev'),
    path.join('D:\\PortableIDE', 'argv.json')
  );
  assert.equal(
    resolveIdeArgvPath({}, 'C:\\Users\\Dev'),
    path.join('C:\\Users\\Dev', '.antigravity-ide', 'argv.json')
  );

  // 1. Empty / missing file produces valid commented JSONC with string "0"
  const fromEmpty = ensureRemoteDebuggingInArgvText('');
  assert.equal(fromEmpty.valid, true);
  assert.equal(fromEmpty.changed, true);
  assert.equal(fromEmpty.portValue, '0');
  assert.match(fromEmpty.text, /"remote-debugging-port":\s*"0"/);

  // 2. Realistic commented VS Code / Antigravity IDE argv.json with inline & trailing comments + CRLF
  const sampleJsonc = [
    '// This configuration file allows you to pass permanent command line arguments to Antigravity IDE.',
    '{',
    '\t/* Hardware acceleration toggle */',
    '\t// "disable-hardware-acceleration": true,',
    '\t"enable-crash-reporter": true,',
    '\t"crash-reporter-id": "12345678-1234-1234-1234-123456789abc" // keep crash id',
    '\t// bottom comment before closing brace',
    '}',
    '',
  ].join('\r\n');

  const patched = ensureRemoteDebuggingInArgvText(sampleJsonc);
  assert.equal(patched.valid, true);
  assert.equal(patched.changed, true);
  assert.equal(patched.portValue, '0');
  assert.ok(
    patched.text.includes('"crash-reporter-id": "12345678-1234-1234-1234-123456789abc", // keep crash id'),
    'Comma inserted right after property value before inline comment'
  );
  assert.ok(patched.text.includes('// bottom comment before closing brace'), 'Bottom comment preserved');
  assert.ok(patched.text.includes('\t"remote-debugging-port": "0"\r\n}'), 'String port inserted with matching tab indent and CRLF');

  // Idempotent on second pass
  const secondPass = ensureRemoteDebuggingInArgvText(patched.text);
  assert.equal(secondPass.valid, true);
  assert.equal(secondPass.changed, false);
  assert.equal(secondPass.alreadyConfigured, true);
  assert.equal(secondPass.text, patched.text);

  // 3. Upgrades numeric 0 or 9222 (which IDE silently ignores!) to string "0" / "9222"
  const numericZero = '{\n\t// user wrote number\n\t"remote-debugging-port": 0,\n\t"enable-crash-reporter": true\n}\n';
  const upgradedZero = ensureRemoteDebuggingInArgvText(numericZero);
  assert.equal(upgradedZero.valid, true);
  assert.equal(upgradedZero.changed, true);
  assert.equal(upgradedZero.portValue, '0');
  assert.ok(upgradedZero.text.includes('"remote-debugging-port": "0",'));
  assert.ok(upgradedZero.text.includes('// user wrote number'));

  const numericCustom = '{\n\t"remote-debugging-port": 9229\n}\n';
  const upgradedCustom = ensureRemoteDebuggingInArgvText(numericCustom);
  assert.equal(upgradedCustom.valid, true);
  assert.equal(upgradedCustom.changed, true);
  assert.equal(upgradedCustom.portValue, '9229');
  assert.ok(upgradedCustom.text.includes('"remote-debugging-port": "9229"'));

  // 4. Malformed JSONC is never overwritten
  const broken = '{\n\t"enable-crash-reporter": \n}';
  const brokenRes = ensureRemoteDebuggingInArgvText(broken);
  assert.equal(brokenRes.valid, false);
  assert.equal(brokenRes.changed, false);
  assert.equal(brokenRes.text, broken);

  // 5. Filesystem helper skips missing ~/.antigravity-ide and updates existing ~/.antigravity-ide/argv.json
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ide-argv-test-'));
  try {
    const missingRes = ensureIdeRemoteDebuggingArgv({ env: {}, homeDir: tmpHome, enabled: true });
    assert.equal(missingRes.updated, false);
    assert.equal(missingRes.reason, 'ide_dir_missing');
    assert.equal(fs.existsSync(path.join(tmpHome, '.antigravity-ide')), false, 'Never creates .antigravity-ide if IDE is not installed');

    const ideDir = path.join(tmpHome, '.antigravity-ide');
    fs.mkdirSync(ideDir, { recursive: true });
    const argvFile = path.join(ideDir, 'argv.json');
    fs.writeFileSync(argvFile, sampleJsonc, 'utf8');

    const writeRes = ensureIdeRemoteDebuggingArgv({ env: {}, homeDir: tmpHome, enabled: true });
    assert.equal(writeRes.updated, true);
    assert.equal(writeRes.portValue, '0');
    const diskText = fs.readFileSync(argvFile, 'utf8');
    assert.ok(diskText.includes('"remote-debugging-port": "0"'));

    const noopRes = ensureIdeRemoteDebuggingArgv({ env: {}, homeDir: tmpHome, enabled: true });
    assert.equal(noopRes.updated, false);
    assert.equal(noopRes.alreadyConfigured, true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('CDP discovery recovers after an incomplete response and bounds a slowly streaming response', { timeout: 8000 }, async (t) => {
  let mode = 'incomplete';
  const server = http.createServer((_req, res) => {
    if (mode === 'ready') return res.end('[]');
    res.write('[');
    if (mode === 'incomplete') return setImmediate(() => res.destroy());
    const timer = setInterval(() => res.write(' '), 150);
    const finish = setTimeout(() => res.end(']'), 3500);
    res.once('close', () => { clearInterval(timer); clearTimeout(finish); });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const controller = createWindowBridgeController({
    env: { ANTIGRAVITY_DEVTOOLS_PORT: String(server.address().port), ANTIGRAVITY_DEVTOOLS_PORT_FILE: 'unused' },
    getSettingsFn: () => ({ enableWindowOverlay: false }),
  });
  t.after(async () => {
    await controller.stop();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  assert.equal((await controller.syncAllWindows()).reason, 'cdp_unreachable');
  mode = 'streaming';
  assert.equal((await controller.syncAllWindows()).reason, 'cdp_unreachable');
  mode = 'ready';
  assert.equal((await controller.syncAllWindows()).reason, 'no_targets');
});

test('Multi-port CDP discovery tolerates stale 2.0 DevToolsActivePort while injecting Antigravity IDE workbench and allowing vscode-file://vscode-app origin', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-multiport-'));
  const roamingDir = path.join(tmpDir, 'Roaming');
  const localDir = path.join(tmpDir, 'Local');
  fs.mkdirSync(path.join(roamingDir, 'Antigravity'), { recursive: true });
  fs.mkdirSync(path.join(roamingDir, 'Antigravity IDE'), { recursive: true });

  // Reserve and immediately close a port to simulate a stale Antigravity 2.0 DevToolsActivePort file
  const deadServer = http.createServer();
  await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
  const stalePort = deadServer.address().port;
  await new Promise((resolve) => deadServer.close(resolve));
  fs.writeFileSync(
    path.join(roamingDir, 'Antigravity', 'DevToolsActivePort'),
    `${stalePort}\n/devtools/browser/stale-20`,
    'utf8'
  );

  // Live Antigravity IDE CDP server exposing workbench.html + workbench-jetski-agent.html + ignored sharedProcess.html
  const ideContextObj = {
    location: { pathname: '/out/vs/code/electron-browser/workbench/workbench.html' },
    setTimeout,
    document: {
      querySelector(sel) {
        if (sel.includes('conversation-view')) {
          return {
            getAttribute(k) {
              return k === 'data-cascade-id' ? '99999999-aaaa-bbbb-cccc-888888888888' : null;
            },
          };
        }
        return null;
      },
    },
  };
  ideContextObj.window = ideContextObj;
  ideContextObj.globalThis = ideContextObj;
  const ideVm = vm.createContext(ideContextObj);

  const jetskiObj = { location: { pathname: '/out/vs/code/electron-browser/workbench/workbench-jetski-agent.html' } };
  jetskiObj.window = jetskiObj;
  jetskiObj.globalThis = jetskiObj;
  const jetskiVm = vm.createContext(jetskiObj);

  const chatFetch = async () => ({ ok: true });
  const chat = {
    location: new URL('http://127.0.0.1:50234/?extensionView=true'),
    fetch: chatFetch,
  };
  chat.window = chat;
  const chatVm = vm.createContext({ ...chat, window: chat, TextEncoder, TextDecoder, AbortSignal, setTimeout, clearTimeout });
  const vmMap = new Map([
    ['ide-main', ideVm],
    ['ide-jetski', jetskiVm],
    ['ide-chat', chatVm],
  ]);

  class MockIdeWebSocket {
    constructor(url) {
      this.targetId = url.split('/').pop();
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate') {
        const ctx = vmMap.get(this.targetId);
        const value = vm.runInContext(msg.params.expression, ctx);
        Promise.resolve(value).then((result) =>
          this._emit('message', {
            data: JSON.stringify({ id: msg.id, result: { result: { value: result } } }),
          })
        );
      }
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const ideCdpServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const p = ideCdpServer.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'ide-main',
            type: 'page',
            url: 'vscode-file://vscode-app/c:/Program%20Files/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/ide-main`,
          },
          {
            type: 'page',
            url: 'vscode-file://vscode-app/c:/Program%20Files/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench-jetski-agent.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/ide-jetski`,
          },
          {
            type: 'page',
            url: 'vscode-file://vscode-app/c:/Program%20Files/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/sharedProcess/sharedProcess.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/shared`,
          },
          {
            type: 'iframe',
            parentId: 'ide-main',
            url: chat.location.href,
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/ide-chat`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => ideCdpServer.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(
    path.join(roamingDir, 'Antigravity IDE', 'DevToolsActivePort'),
    `${ideCdpServer.address().port}\n/devtools/browser/live-ide`,
    'utf8'
  );

  const prefetchedConvIds = [];
  const mockAppJs = `
    (() => {
      const br = window.__AGUsageMonitorBridge;
      let alive = true;
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => alive,
        dispose: () => { alive = false; },
      };
    })();
  `;

  const controller = createWindowBridgeController({
    handleApiRequest: async (pathname, _method, data) => {
      if (pathname === '/api/telemetry') {
        prefetchedConvIds.push(data.conversationId || '');
      }
      return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) };
    },
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
    getBundleVersionFn: () => 'ide-v1',
    env: { APPDATA: roamingDir, LOCALAPPDATA: localDir },
    platform: 'win32',
    homeDir: tmpDir,
    WebSocketImpl: MockIdeWebSocket,
  });

  try {
    const syncRes = await controller.syncAllWindows();
    assert.equal(syncRes.ok, true, 'Stale 2.0 port did not block live Antigravity IDE port');
    assert.equal(syncRes.targets, 2, 'Matched workbench.html and workbench-jetski-agent.html while excluding sharedProcess.html');
    assert.equal(syncRes.injected, 2);
    assert.equal(chat.fetch, chatFetch);
    assert.ok(
      prefetchedConvIds.includes('99999999-aaaa-bbbb-cccc-888888888888'),
      'Initial telemetry prefetch extracted active IDE conversation UUID from DOM'
    );

    // Verify loopback HTTP bridge accepts Origin: vscode-file://vscode-app
    const { port, token } = controller.getBridgeInfo();
    const ideOriginRes = await fetch(`http://127.0.0.1:${port}/api/telemetry?range=today`, {
      headers: {
        Origin: 'vscode-file://vscode-app',
        'X-Usage-Monitor-Token': token,
      },
    });
    assert.equal(ideOriginRes.status, 200);
  } finally {
    await controller.stop({ disposeWindows: true });
    await new Promise((resolve) => ideCdpServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Compiled app.js in Antigravity IDE workbench.html docks into .part.titlebar, manages .action-toolbar-container margin, tracks DOM cascade IDs, and mirrors --vscode-* theme tokens', async () => {
  const appJs = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  const {
    docRoot,
    body,
    document: mockDocument,
    makeElement: makeIdeNode,
  } = createMockDom({
    defaultRect: { left: 0, right: 1440, top: 0, bottom: 35, width: 1440, height: 35 },
    inheritAncestorRect: true,
  });

  // Build Antigravity IDE .monaco-workbench with BOTH top window .part.titlebar AND inner chat @container/titlebar
  const workbench = makeIdeNode('div');
  workbench.className = 'monaco-workbench vs-dark';

  const partTitlebar = makeIdeNode('div');
  partTitlebar.className = 'part titlebar';
  const tbContainer = makeIdeNode('div');
  tbContainer.className = 'titlebar-container has-center';
  const tbLeft = makeIdeNode('div', { left: 0, right: 60, top: 0, bottom: 35, width: 60, height: 35 });
  tbLeft.className = 'titlebar-left';
  const tbCenter = makeIdeNode('div', { left: 540, right: 900, top: 0, bottom: 35, width: 360, height: 35 });
  tbCenter.className = 'titlebar-center';
  const tbRight = makeIdeNode('div', { left: 900, right: 1440, top: 0, bottom: 35, width: 540, height: 35 });
  tbRight.className = 'titlebar-right';

  const actionToolbar = makeIdeNode('div', { left: 1170, right: 1300, top: 0, bottom: 35, width: 130, height: 35 });
  actionToolbar.className = 'action-toolbar-container';
  actionToolbar.style.marginLeft = 'auto';

  const winControls = makeIdeNode('div', { left: 1300, right: 1440, top: 0, bottom: 35, width: 140, height: 35 });
  winControls.className = 'window-controls-container';

  tbRight.appendChild(actionToolbar);
  tbRight.appendChild(winControls);
  tbContainer.appendChild(tbLeft);
  tbContainer.appendChild(tbCenter);
  tbContainer.appendChild(tbRight);
  partTitlebar.appendChild(tbContainer);
  workbench.appendChild(partTitlebar);

  // Inner chat pane header + conversation view
  const innerChatHeader = makeIdeNode('div');
  innerChatHeader.className = 'flex items-center @container/titlebar';
  const innerChatRight = makeIdeNode('div');
  innerChatRight.className = 'shrink-0 flex items-center';
  innerChatHeader.appendChild(makeIdeNode('div'));
  innerChatHeader.appendChild(innerChatRight);
  workbench.appendChild(innerChatHeader);

  const convView = makeIdeNode('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', '12345678-aaaa-bbbb-cccc-1234567890ab');
  workbench.appendChild(convView);

  body.appendChild(workbench);

  const vscodeVars = new Map([
    ['--vscode-sideBar-background', '#181818'],
    ['--vscode-editorWidget-background', '#202020'],
    ['--vscode-foreground', '#cccccc'],
    ['--vscode-descriptionForeground', '#9d9d9d'],
    ['--vscode-widget-border', '#303031'],
    ['--vscode-textLink-foreground', '#4daafc'],
    ['--vscode-errorForeground', '#f14c4c'],
  ]);

  const mutationObservers = [];
  class IdeMutationObserver extends MockMutationObserver {
    constructor(cb) {
      super(cb, mutationObservers);
    }
  }
  const fetchedUrls = [];

  const mockWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    location: {
      pathname: '/out/vs/code/electron-browser/workbench/workbench.html',
      reload() {},
    },
    document: mockDocument,
    __AGUsageMonitorBridge: {
      port: 49200,
      token: 'ide-bridge-token',
      bundleVersion: 'ide-ver-1',
      stylesCss,
    },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle(el) {
      if (el === workbench) {
        return {
          paddingLeft: '0px',
          paddingRight: '0px',
          getPropertyValue: (k) => vscodeVars.get(k) || '',
        };
      }
      return {
        paddingLeft: '0px',
        paddingRight: '0px',
        getPropertyValue: () => '',
      };
    },
    fetch: async (url) => {
      fetchedUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          uiBundleVersion: 'ide-ver-1',
          settings: {
            enableWindowOverlay: true,
            showTopbarMultiSession: true,
            topbarCapsuleSlots: ['context', 'tps', 'quota_auto'],
          },
          activeConversation: {
            cascadeId: convView.getAttribute('data-cascade-id'),
            title: 'IDE Session',
            isRunning: false,
            stepCount: 3,
            latestTokPerSec: 84.5,
            context: { totalTokens: 64000, compactionLimitTokens: 256000, limitTokens: 256000 },
            recentSteps: [],
          },
          consumption: { selectedRange: { key: 'today', label: '今天', startMs: 1, endMs: 2 }, session: {}, account: {}, trendSeries: [] },
          quotas: null,
          modelBreakdown: [],
        }),
      };
    },
  };
  mockWindow.window = mockWindow;
  mockWindow.globalThis = mockWindow;

  const sandbox = vm.createContext({
    window: mockWindow,
    globalThis: mockWindow,
    document: mockDocument,
    location: mockWindow.location,
    navigator: {},
    MutationObserver: IdeMutationObserver,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    fetch: mockWindow.fetch,
    console,
  });

  vm.runInContext(appJs, sandbox);
  await new Promise((r) => setTimeout(r, 35));

  try {
    const ov = mockWindow.__AGUsageMonitorOverlay;
    assert.ok(ov, 'Overlay mounted in Antigravity IDE');
    const capsuleHost = mockDocument.getElementById('ag-usage-monitor-capsule');
    const portalHost = mockDocument.getElementById('ag-usage-monitor-portal');

    // 1. Prioritizes IDE window .part.titlebar > .titlebar-right over inner chat @container/titlebar
    assert.equal(capsuleHost.getAttribute('data-dock'), 'ide-titlebar');
    assert.equal(capsuleHost.parentNode, tbRight);
    assert.equal(tbRight.firstChild, capsuleHost, 'Capsule inserted before .action-toolbar-container');
    assert.equal(innerChatRight.children.includes(capsuleHost), false, 'Does not dock into narrower inner chat header when IDE titlebar is visible');
    assert.equal(actionToolbar.style.marginLeft, '0px', 'Transfers margin-left:auto to capsuleHost while docked');
    assert.equal(ov.getLayoutMode(), 'wide');

    // 2. Mirrors --vscode-* theme variables onto body portalHost when :root lacks --background
    assert.equal(portalHost.style.getPropertyValue('--background'), '#181818');
    assert.equal(portalHost.style.getPropertyValue('--card'), '#202020');
    assert.equal(portalHost.style.getPropertyValue('--foreground'), '#cccccc');
    assert.equal(portalHost.style.getPropertyValue('--muted-foreground'), '#9d9d9d');
    assert.equal(portalHost.style.getPropertyValue('--border'), '#303031');
    assert.equal(portalHost.style.getPropertyValue('--primary'), '#4daafc');
    assert.equal(portalHost.style.getPropertyValue('--destructive'), '#f14c4c');

    // Live theme switch updates portalHost variables
    vscodeVars.set('--vscode-sideBar-background', '#f8f8f8');
    vscodeVars.set('--vscode-foreground', '#1f1f1f');
    for (const mo of mutationObservers) {
      if (mo.targets.some((t) => t.target === workbench)) {
        mo.cb([{ target: workbench, type: 'attributes', attributeName: 'class' }]);
      }
    }
    assert.equal(portalHost.style.getPropertyValue('--background'), '#f8f8f8');
    assert.equal(portalHost.style.getPropertyValue('--foreground'), '#1f1f1f');

    // 3. Extracts active conversation UUID from [data-testid="conversation-view"][data-cascade-id] and reacts to session switch
    assert.ok(
      fetchedUrls.some((u) => u.includes('conversationId=12345678-aaaa-bbbb-cccc-1234567890ab')),
      'Initial IDE conversation UUID tracked from DOM'
    );
    convView.setAttribute('data-cascade-id', '87654321-dddd-eeee-ffff-0987654321fe');
    for (const mo of mutationObservers) {
      if (mo.targets.some((t) => t.target === body)) {
        mo.cb([{ target: convView, type: 'attributes', attributeName: 'data-cascade-id' }]);
      }
    }
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(
      fetchedUrls.some((u) => u.includes('conversationId=87654321-dddd-eeee-ffff-0987654321fe')),
      'Switching conversation in IDE immediately fetches new conversation telemetry'
    );

    // 4. Fullscreen / hidden .part.titlebar gracefully falls back to inner chat @container/titlebar and restores .action-toolbar-container margin
    partTitlebar._rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    ov.ensureAlive();
    assert.equal(capsuleHost.getAttribute('data-dock'), 'flow');
    assert.equal(capsuleHost.parentNode, innerChatRight);
    assert.equal(actionToolbar.style.marginLeft, 'auto', 'Restored original marginLeft when undocking from IDE titlebar');

    // Re-showing .part.titlebar re-docks into IDE titlebar
    partTitlebar._rect = { left: 0, right: 1440, top: 0, bottom: 35, width: 1440, height: 35 };
    ov.ensureAlive();
    assert.equal(capsuleHost.getAttribute('data-dock'), 'ide-titlebar');
    assert.equal(actionToolbar.style.marginLeft, '0px');

    // 5. Tracks external IDE child iframe route updates pushed via window.__AGUsageMonitorBridge.hostRouteCascadeId
    mockWindow.__AGUsageMonitorBridge.hostRouteCascadeId =
      'a4206937-54dd-4d4e-a161-813719bf7107';
    ov.syncHostRoute();
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(
      fetchedUrls.some((u) =>
        u.includes('conversationId=a4206937-54dd-4d4e-a161-813719bf7107')
      ),
      'External IDE iframe route sync immediately fetches matching conversation telemetry'
    );
  } finally {
    mockWindow.__AGUsageMonitorOverlay?.dispose?.();
    assert.equal(actionToolbar.style.marginLeft, 'auto', 'dispose() cleanly restores .action-toolbar-container marginLeft');
  }
});

test('Antigravity IDE iframe route association, LS process discovery, and 0-tool MCP stdio protocol', async () => {
  // 1. IDE extensionView iframe route extraction & parentId multi-window isolation
  assert.equal(
    extractIdeExtensionCascadeId(
      'http://127.0.0.1:41362/c/a4206937-54dd-4d4e-a161-813719bf7107?extensionView=true&extensionVariant=vs-code'
    ),
    'a4206937-54dd-4d4e-a161-813719bf7107'
  );
  assert.equal(
    extractIdeExtensionCascadeId('http://127.0.0.1:41362/?extensionView=true'),
    ''
  );

  const rawTargets = [
    {
      id: 'WB-1',
      type: 'page',
      url: 'vscode-file://vscode-app/c:/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:1648/devtools/page/WB-1',
    },
    {
      id: 'WB-2',
      type: 'page',
      url: 'vscode-file://vscode-app/c:/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html?windowId=2',
      webSocketDebuggerUrl: 'ws://127.0.0.1:1648/devtools/page/WB-2',
    },
    {
      id: 'WV-1',
      parentId: 'WB-1',
      type: 'iframe',
      url: 'vscode-webview://1234/index.html?purpose=webviewView',
    },
    {
      id: 'CHAT-1',
      parentId: 'WV-1',
      type: 'iframe',
      url: 'http://127.0.0.1:41362/c/11111111-2222-3333-4444-555555555555?extensionView=true',
    },
    {
      id: 'WV-2',
      parentId: 'WB-2',
      type: 'iframe',
      url: 'vscode-webview://5678/index.html?purpose=webviewView',
    },
    {
      id: 'CHAT-2',
      parentId: 'WV-2',
      type: 'iframe',
      url: 'http://127.0.0.1:41999/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee?extensionView=true',
    },
  ];
  const mainTargets = rawTargets.filter(isAntigravityMainPageTarget);
  const associated = associateIdeIframeRoutes(rawTargets, mainTargets);
  assert.equal(associated.length, 2);
  assert.equal(associated[0].isIdeWorkbench, true);
  assert.equal(associated[0].ideRouteCascadeId, '11111111-2222-3333-4444-555555555555');
  assert.equal(associated[1].ideRouteCascadeId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');

  // Single IDE window fallback when parentId is absent
  const noParentRaw = [
    rawTargets[0],
    {
      id: 'CHAT-SOLO',
      type: 'iframe',
      url: 'http://127.0.0.1:41362/c/a4206937-54dd-4d4e-a161-813719bf7107?extensionView=true',
    },
  ];
  const soloAssoc = associateIdeIframeRoutes(
    noParentRaw,
    noParentRaw.filter(isAntigravityMainPageTarget)
  );
  assert.equal(soloAssoc[0].ideRouteCascadeId, 'a4206937-54dd-4d4e-a161-813719bf7107');

  // 2. Language Server / Hub CLI parsing & ancestor PID prioritization
  const parsedWinHub = parseLsArgsFromCommandLine(
    '"C:\\Users\\Admin\\.gemini\\bin\\agy.exe" --hub --hub-port=41362 --app_data_dir=antigravity --csrf_token=0759efca-5597-49d9-bcc1-347cfbca99c2'
  );
  assert.equal(parsedWinHub.isHub, true);
  assert.equal(parsedWinHub.hubPort, 41362);
  assert.equal(parsedWinHub.csrfToken, '0759efca-5597-49d9-bcc1-347cfbca99c2');

  const discovered = await discoverAntigravityLsEndpoint({
    ppid: 6832,
    platform: 'win32',
    execCmdFn: async () =>
      JSON.stringify([
        {
          ProcessId: 5100,
          ParentProcessId: 1000,
          CommandLine: 'agy.exe --hub --hub-port=39000 --csrf_token=other-tok',
        },
        {
          ProcessId: 6832,
          ParentProcessId: 2000,
          CommandLine:
            '"C:\\Users\\Admin\\.gemini\\bin\\agy.exe" --hub --hub-port=41362 --csrf_token=parent-tok',
        },
      ]),
    fetchFn: async (url, opts) => ({
      ok:
        String(url).startsWith('http://127.0.0.1:41362/') &&
        opts?.headers?.['x-codeium-csrf-token'] === 'parent-tok',
    }),
  });
  assert.deepEqual(discovered, {
    addr: '127.0.0.1:41362',
    baseUrl: 'http://127.0.0.1:41362',
    csrfToken: 'parent-tok',
    pid: 6832,
  });

  // 3. Zero-tool MCP JSON-RPC 2.0 protocol responses
  const initResp = handleMcpJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    },
    '1.4.4'
  );
  assert.equal(initResp.result.protocolVersion, '2025-03-26');
  assert.equal(initResp.result.serverInfo.name, 'agy-monitor-host');

  assert.equal(
    handleMcpJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    null
  );

  const toolsResp = handleMcpJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
  });
  assert.deepEqual(toolsResp.result, { tools: [] });

  const unknownResp = handleMcpJsonRpcMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
  });
  assert.equal(unknownResp.error.code, -32601);

  // 4. End-to-end child process stdio framing & clean shutdown on stdin EOF
  const mcpEntryPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    '../mcp-entry.mjs'
  );
  const child = spawn(process.execPath, [mcpEntryPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
    },
  });

  const stdoutLines = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const parts = buf.split(/\r?\n/);
    buf = parts.pop() || '';
    for (const line of parts) {
      if (line.trim()) stdoutLines.push(JSON.parse(line));
    }
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    })}\n`
  );
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} })}\n`);

  const waitDeadline = Date.now() + 3000;
  while (stdoutLines.length < 2 && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(stdoutLines.length, 2, 'Received initialize and tools/list responses with zero stray stdout noise');
  assert.equal(stdoutLines[0].id, 10);
  assert.equal(stdoutLines[0].result.protocolVersion, '2025-03-26');
  assert.equal(stdoutLines[1].id, 11);
  assert.deepEqual(stdoutLines[1].result, { tools: [] });

  const exitCode = await new Promise((resolve) => {
    child.once('exit', (code) => resolve(code));
    child.stdin.end();
  });
  assert.equal(exitCode, 0, 'mcp-entry exits cleanly with code 0 when host closes stdin');
});

test('resolveActiveDockTarget never picks capsuleHost itself when titlebar has no .shrink-0 group and capsuleHost is lastElementChild', async () => {
  const { resolveActiveDockTarget } = await import('../src/components/layout/overlayHostAnchors.js');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const { body, document: mockDoc, makeElement } = createMockDom({
    rootRect: { left: 0, right: 1280, top: 0, bottom: 800, width: 1280, height: 800 },
    defaultRect: { left: 0, right: 1280, top: 0, bottom: 38, width: 1280, height: 38 },
  });
  globalThis.document = mockDoc;
  globalThis.window = { innerWidth: 1280, innerHeight: 800, document: mockDoc };
  try {
    const titlebar = makeElement('div');
    titlebar.className = 'flex items-center @container/titlebar';
    const onlyNativeChild = makeElement('div');
    onlyNativeChild.className = 'flex items-center gap-1';
    const capsuleHost = makeElement('div');
    capsuleHost.id = 'ag-usage-monitor-capsule';
    titlebar.appendChild(onlyNativeChild);
    titlebar.appendChild(capsuleHost);
    body.appendChild(titlebar);

    const dock = resolveActiveDockTarget({ mountMode: 'dual', capsuleNode: capsuleHost });
    assert.ok(dock && dock.kind === 'flow');
    assert.notEqual(dock.targetContainer, capsuleHost, 'never self-mounts capsuleHost into itself');
    assert.equal(dock.targetContainer, titlebar, 'falls back to titlebar when only one native child exists');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('Composer mount mode (输入框挂载) docks capsule immediately left of Auto button, opens popups upward, and hot-switches cleanly', async () => {
  const appJs = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  const {
    body,
    document: mockDocument,
    makeElement: makeCompNode,
  } = createMockDom({
    rootRect: { left: 0, right: 1440, top: 0, bottom: 900, width: 1440, height: 900 },
    defaultRect: { left: 820, right: 946, top: 810, bottom: 836, width: 126, height: 26 },
    inheritAncestorRect: true,
  });

  // 1. Topbar
  const titlebar = makeCompNode('div', { left: 0, right: 1440, top: 0, bottom: 38, width: 1440, height: 38 });
  titlebar.className = 'flex items-center @container/titlebar';
  const titleLeft = makeCompNode('div', { left: 16, right: 220, top: 6, bottom: 32, width: 204, height: 26 });
  titleLeft.textContent = 'Chat Title';
  const titleRight = makeCompNode('div', { left: 1200, right: 1420, top: 6, bottom: 32, width: 220, height: 26 });
  titleRight.className = 'shrink-0 flex items-center';
  titleRight.appendChild(makeCompNode('button', { left: 1380, right: 1412, top: 6, bottom: 32, width: 32, height: 26 }));
  titlebar.appendChild(titleLeft);
  titlebar.appendChild(titleRight);
  body.appendChild(titlebar);

  // 2. Chat composer card at bottom: [+] [Gemini 4 Carbon High ^]  ...  [🛡️ Auto ^] [🎤] [→]
  const composerCard = makeCompNode('div', { left: 220, right: 1120, top: 700, bottom: 848, width: 900, height: 148 });
  composerCard.className = 'rounded-2xl border p-3';
  const editorEl = makeCompNode('textarea', { left: 236, right: 1104, top: 712, bottom: 796, width: 868, height: 84 });
  editorEl.setAttribute('role', 'textbox');
  const toolbarRow = makeCompNode('div', { left: 236, right: 1104, top: 808, bottom: 838, width: 868, height: 30 });
  toolbarRow.className = 'flex items-center justify-between';

  const leftCluster = makeCompNode('div', { left: 236, right: 446, top: 808, bottom: 838, width: 210, height: 30 });
  leftCluster.className = 'flex items-center gap-1';
  const plusBtn = makeCompNode('button', { left: 236, right: 264, top: 810, bottom: 836, width: 28, height: 26 });
  plusBtn.textContent = '+';
  const modelBtn = makeCompNode('button', { left: 270, right: 446, top: 810, bottom: 836, width: 176, height: 26 });
  modelBtn.textContent = 'Gemini 4 Carbon High ^';
  leftCluster.appendChild(plusBtn);
  leftCluster.appendChild(modelBtn);

  const rightCluster = makeCompNode('div', { left: 950, right: 1104, top: 808, bottom: 838, width: 154, height: 30 });
  rightCluster.className = 'flex items-center gap-1.5';
  const autoWrap = makeCompNode('div', { left: 950, right: 1028, top: 810, bottom: 836, width: 78, height: 26 });
  autoWrap.className = 'relative';
  const autoBtn = makeCompNode('button', { left: 950, right: 1028, top: 810, bottom: 836, width: 78, height: 26 });
  const shieldSvg = makeCompNode('svg');
  const shieldTitle = makeCompNode('title');
  shieldTitle.textContent = 'Shield Icon';
  shieldSvg.appendChild(shieldTitle);
  const autoLabel = makeCompNode('span');
  autoLabel.textContent = 'Auto';
  const chevronSvg = makeCompNode('svg');
  autoBtn.appendChild(shieldSvg);
  autoBtn.appendChild(autoLabel);
  autoBtn.appendChild(chevronSvg);
  autoWrap.appendChild(autoBtn);

  const micBtn = makeCompNode('button', { left: 1034, right: 1062, top: 810, bottom: 836, width: 28, height: 26 });
  micBtn.setAttribute('aria-label', 'Voice input');
  const sendBtn = makeCompNode('button', { left: 1068, right: 1100, top: 808, bottom: 838, width: 32, height: 30 });
  sendBtn.setAttribute('aria-label', 'Send message');

  rightCluster.appendChild(autoWrap);
  rightCluster.appendChild(micBtn);
  rightCluster.appendChild(sendBtn);
  toolbarRow.appendChild(leftCluster);
  toolbarRow.appendChild(rightCluster);
  composerCard.appendChild(editorEl);
  composerCard.appendChild(toolbarRow);
  body.appendChild(composerCard);

  const mockSettings = {
    weeklyLimitMode: 'official',
    weeklyTokenBudget: 150000000,
    weeklyCostBudget: 100,
    showUpstreamModel: false,
    orchestratorIdMode: 'compact',
    pluginUpdateMode: 'manual',
    autoUpdatePlugin: false,
    windowMountMode: 'composer',
    enableWindowOverlay: true,
    showTopbarMultiSession: true,
    topbarCapsuleSlots: ['context', 'tps', 'quota_auto'],
  };

  const mockWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { pathname: '/c/cccccccc-1111-2222-3333-dddddddddddd', reload() {} },
    document: mockDocument,
    __AGUsageMonitorBridge: {
      port: 49152,
      token: 'composer-token-456',
      bundleVersion: 'ver-composer-1',
      stylesCss,
      initialTelemetry: {
        uiBundleVersion: 'ver-composer-1',
        settings: { ...mockSettings },
        cloudStatus: { updateAvailable: false, currentPluginVersion: '1.4.5' },
        account: { tierName: 'Google AI Ultra', planName: 'Pro' },
        runningConversations: [],
        conversations: [],
        activeConversation: {
          cascadeId: 'cccccccc-1111-2222-3333-dddddddddddd',
          title: 'Composer Test',
          isRunning: false,
          stepCount: 2,
          latestTokPerSec: 61.5,
          latestTtftSec: 1.4,
          context: { totalTokens: 64000, limitTokens: 256000 },
          recentSteps: [],
          modelBreakdown: [],
        },
        consumption: { session: {}, account: {}, trendSeries: [] },
        quotas: { pools: [], weekly: {} },
        modelBreakdown: [],
      },
    },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', justifyContent: 'flex-start', getPropertyValue: () => '' }),
    fetch: async (url, opts = {}) => {
      if (String(url).includes('/api/settings') && String(opts.method || '').toUpperCase() === 'POST') {
        Object.assign(mockSettings, JSON.parse(opts.body || '{}'));
        return { ok: true, status: 200, json: async () => ({ ...mockSettings }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          uiBundleVersion: 'ver-composer-1',
          settings: { ...mockSettings },
          cloudStatus: { updateAvailable: false, currentPluginVersion: '1.4.5' },
          account: { tierName: 'Google AI Ultra', planName: 'Pro' },
          runningConversations: [],
          conversations: [],
          activeConversation: {
            cascadeId: 'cccccccc-1111-2222-3333-dddddddddddd',
            title: 'Composer Test',
            isRunning: false,
            stepCount: 2,
            latestTokPerSec: 61.5,
            latestTtftSec: 1.4,
            context: { totalTokens: 64000, limitTokens: 256000 },
            recentSteps: [],
            modelBreakdown: [],
          },
          consumption: { session: {}, account: {}, trendSeries: [] },
          quotas: { pools: [], weekly: {} },
          modelBreakdown: [],
        }),
      };
    },
  };
  mockWindow.window = mockWindow;
  mockWindow.globalThis = mockWindow;

  const sandbox = vm.createContext({
    window: mockWindow,
    globalThis: mockWindow,
    document: mockDocument,
    location: mockWindow.location,
    navigator: {},
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    fetch: mockWindow.fetch,
    console,
  });

  vm.runInContext(appJs, sandbox);
  await new Promise((r) => setTimeout(r, 30));

  try {
    const ov = mockWindow.__AGUsageMonitorOverlay;
    assert.ok(ov, 'Overlay registered');
    const capsuleHost = mockDocument.getElementById('ag-usage-monitor-capsule');
    const portalHost = mockDocument.getElementById('ag-usage-monitor-portal');

    // 1. Capsule docks inside rightCluster immediately before autoWrap (to the left of Auto), ignoring SVG <title>
    assert.equal(capsuleHost.getAttribute('data-dock'), 'composer');
    assert.equal(capsuleHost.parentNode, rightCluster);
    assert.equal(capsuleHost.nextElementSibling, autoWrap, 'Capsule sits immediately to the left of Auto wrapper');

    // 2. Switching mode label from "Auto" to "Ask" preserves composer docking next to that mode button
    autoLabel.textContent = 'Ask';
    assert.equal(ov.ensureAlive(), true);
    assert.equal(capsuleHost.getAttribute('data-dock'), 'composer');
    assert.equal(capsuleHost.nextElementSibling, autoWrap);

    // 3. Opening popover when docked at bottom opens UPWARD (.is-above) above capsuleBtn.top (810)
    ov.open();
    const popoverEl = portalHost.shadowRoot.querySelector('.wm-popover-panel');
    assert.ok(popoverEl.classList.contains('is-above'), 'Popover gets upward is-above class');
    const popTop = parseInt(popoverEl.style.top, 10);
    assert.ok(Number.isFinite(popTop) && popTop < 810 - 200, `Popover opens above composer (top=${popTop})`);

    // 4. Live hot-switch inside SettingsView (常规 sub-tab) from composer -> dual moves capsule back to topbar immediately
    const pillTabs = popoverEl.querySelectorAll('.pill-tab');
    pillTabs[pillTabs.length - 1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    const settingsRoot = popoverEl.querySelector('.settings-view-root');
    const generalPane = settingsRoot.querySelectorAll('.settings-tab-stack')[0];
    const mountSelectEl = generalPane.querySelectorAll('.custom-select')[1];
    mountSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    mountSelectEl.querySelector('[data-value="dual"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(mockSettings.windowMountMode, 'dual');
    assert.equal(capsuleHost.getAttribute('data-dock'), 'flow');
    assert.equal(capsuleHost.parentNode, titleRight, 'Capsule immediately hot-switched back to topbar');
    assert.equal(popoverEl.classList.contains('is-above'), false, 'Popover returns to downward mode in topbar');

    // 5. Also verify flat ml-auto toolbar layout transfers margin-left: auto to capsuleHost and restores on switch
    toolbarRow.removeChild(rightCluster);
    autoWrap.className = 'relative ml-auto';
    autoWrap.style.marginLeft = 'auto';
    toolbarRow.appendChild(autoWrap);
    toolbarRow.appendChild(micBtn);
    toolbarRow.appendChild(sendBtn);

    mountSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    mountSelectEl.querySelector('[data-value="composer"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(mockSettings.windowMountMode, 'composer');
    assert.equal(capsuleHost.getAttribute('data-dock'), 'composer');
    assert.equal(capsuleHost.getAttribute('data-composer-push'), '1', 'ml-auto transferred to capsuleHost');
    assert.equal(autoWrap.style.marginLeft, '0px', 'Host Auto wrapper marginLeft zeroed while capsule absorbs auto push');
    assert.equal(capsuleHost.nextElementSibling, autoWrap);

    mountSelectEl.querySelector('.select-trigger').dispatchEvent({ type: 'click', stopPropagation() {} });
    mountSelectEl.querySelector('[data-value="dual"]').dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(autoWrap.style.marginLeft, 'auto', 'Host Auto wrapper marginLeft cleanly restored when switching back to dual');
  } finally {
    mockWindow.__AGUsageMonitorOverlay?.dispose();
  }
});

test('Antigravity IDE composer mount mode (输入框挂载) docks inside extensionView iframe (without Auto button) and coordinates workbench.html disposal', async () => {
  // 1. Verify strict target classification for IDE extension chat iframes vs unrelated localhost iframes
  assert.equal(
    isIdeExtensionChatTarget({
      type: 'iframe',
      url: 'http://127.0.0.1:41362/c/a4206937-54dd-4d4e-a161-813719bf7107?extensionView=true',
    }),
    true
  );
  assert.equal(
    isIdeExtensionChatTarget(
      { type: 'iframe', url: 'http://127.0.0.1:41362/?panel=chat' },
      '127.0.0.1:41362'
    ),
    true
  );
  assert.equal(
    isIdeExtensionChatTarget(
      { type: 'iframe', url: 'http://127.0.0.1:53199/sidecar/panel' },
      '127.0.0.1:41362'
    ),
    false,
    'Unrelated localhost sidecar/preview iframe without extensionView or LS hub port must be excluded'
  );

  // 2. Verify compiled app.js inside Antigravity IDE extensionView chat iframe (NO Auto button, only [+] [Model] ... [->])
  const appJs = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

  const {
    body,
    document: mockDoc,
    makeElement: makeChatNode,
  } = createMockDom({
    rootRect: { left: 0, right: 980, top: 0, bottom: 900, width: 980, height: 900 },
    defaultRect: { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 },
    resolveRect: (node) =>
      node.id === 'ag-usage-monitor-capsule' || node.classList.contains('wm-capsule-btn')
        ? { left: 680, right: 830, top: 824, bottom: 850, width: 150, height: 26 }
        : null,
  });

  // Header inside IDE chat pane (must NEVER be docked into inside extensionView iframe!)
  const paneHeader = makeChatNode('header', { left: 0, right: 980, top: 0, bottom: 36, width: 980, height: 36 });
  paneHeader.className = '@container/titlebar flex h-9 w-full items-center justify-between';
  body.appendChild(paneHeader);

  // Antigravity IDE Composer Card: outer role="button" focus wrapper + Lexical/Monaco editor + [+] [Gemini 4 Carbon High ^] ... [->]
  const outerFocusCard = makeChatNode('div', { left: 130, right: 882, top: 770, bottom: 862, width: 752, height: 92 });
  outerFocusCard.setAttribute('role', 'button');
  const editorEl = makeChatNode('div', { left: 146, right: 866, top: 782, bottom: 816, width: 720, height: 34 });
  editorEl.setAttribute('contenteditable', 'true');
  editorEl.setAttribute('data-lexical-editor', 'true');

  const toolbarRow = makeChatNode('div', { left: 146, right: 866, top: 822, bottom: 852, width: 720, height: 30 });
  toolbarRow.className = 'flex items-center justify-between';
  const leftCluster = makeChatNode('div', { left: 146, right: 340, top: 822, bottom: 852, width: 194, height: 30 });
  const plusBtn = makeChatNode('button', { left: 146, right: 172, top: 824, bottom: 850, width: 26, height: 26 });
  plusBtn.textContent = '+';
  const modelBtn = makeChatNode('div', { left: 178, right: 336, top: 824, bottom: 850, width: 158, height: 26 });
  modelBtn.setAttribute('aria-haspopup', 'menu');
  modelBtn.textContent = 'Gemini 4 Carbon High';
  leftCluster.appendChild(plusBtn);
  leftCluster.appendChild(modelBtn);

  const rightCluster = makeChatNode('div', { left: 836, right: 866, top: 822, bottom: 852, width: 30, height: 30 });
  const sendBtn = makeChatNode('button', { left: 838, right: 866, top: 823, bottom: 851, width: 28, height: 28 });
  const arrowIcon = makeChatNode('span');
  arrowIcon.className = 'codicon codicon-arrow-right';
  arrowIcon.textContent = 'arrow_forward';
  sendBtn.appendChild(arrowIcon);
  rightCluster.appendChild(sendBtn);

  toolbarRow.appendChild(leftCluster);
  toolbarRow.appendChild(rightCluster);
  outerFocusCard.appendChild(editorEl);
  outerFocusCard.appendChild(toolbarRow);
  body.appendChild(outerFocusCard);

  const ideChatSettings = {
    windowMountMode: 'composer',
    enableWindowOverlay: true,
    showTopbarMultiSession: true,
    topbarCapsuleSlots: ['context', 'tps', 'quota_auto'],
  };

  const chatConvId = 'a4206937-54dd-4d4e-a161-813719bf7107';
  const buildIdeChatTelemetry = () => ({
    uiBundleVersion: 'ver-ide-comp-1',
    settings: { ...ideChatSettings },
    cloudStatus: { updateAvailable: false, currentPluginVersion: '1.4.5' },
    account: { tierName: 'Google AI Ultra', planName: 'Pro' },
    runningConversations: [],
    conversations: [],
    activeConversation: {
      cascadeId: chatConvId,
      title: 'IDE Composer Chat',
      isRunning: false,
      stepCount: 4,
      latestTokPerSec: 55.2,
      latestTtftSec: 1.1,
      context: { totalTokens: 48000, limitTokens: 256000 },
      recentSteps: [],
      modelBreakdown: [],
    },
    consumption: { session: {}, account: {}, trendSeries: [] },
    quotas: { pools: [], weekly: {} },
    modelBreakdown: [],
  });
  const mockWin = {
    innerWidth: 980,
    innerHeight: 900,
    location: {
      pathname: `/c/${chatConvId}`,
      search: '?extensionView=true&extensionVariant=vs-code',
      reload() {},
    },
    document: mockDoc,
    __AGUsageMonitorBridge: {
      port: 49153,
      token: 'ide-chat-tok',
      bundleVersion: 'ver-ide-comp-1',
      mountMode: 'composer',
      hostRouteCascadeId: chatConvId,
      isIdeChatFrame: true,
      stylesCss,
      initialTelemetry: buildIdeChatTelemetry(),
    },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({
      display: 'flex',
      flexDirection: 'row',
      justifyContent: 'space-between',
      getPropertyValue: (k) => (k === '--background' ? '0 0% 9%' : ''),
    }),
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => buildIdeChatTelemetry(),
    }),
  };
  mockWin.window = mockWin;
  mockWin.globalThis = mockWin;

  const chatSandbox = vm.createContext({
    window: mockWin,
    globalThis: mockWin,
    document: mockDoc,
    location: mockWin.location,
    navigator: {},
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    fetch: mockWin.fetch,
    console,
  });

  vm.runInContext(appJs, chatSandbox);
  await new Promise((r) => setTimeout(r, 30));

  try {
    const ov = mockWin.__AGUsageMonitorOverlay;
    assert.ok(ov, 'Overlay initialized inside IDE extensionView iframe');
    const capsuleHost = mockDoc.getElementById('ag-usage-monitor-capsule');

    // Tier 3: Docks inside rightCluster immediately to the left of [->] send button even with outer role="button" card and no Auto button!
    assert.equal(ov.getDockKind(), 'composer');
    assert.equal(capsuleHost.parentNode, rightCluster);
    assert.equal(capsuleHost.nextElementSibling, sendBtn, 'Capsule docks immediately left of IDE send button');
    assert.equal(capsuleHost.style.display, '');

    // Tier 4: When input is cleared and sendBtn unmounts temporarily, capsule docks cleanly into empty rightCluster
    rightCluster.removeChild(sendBtn);
    assert.equal(ov.ensureAlive(), true);
    assert.equal(ov.getDockKind(), 'composer');
    assert.equal(capsuleHost.parentNode, rightCluster, 'Stays right-aligned in composer toolbar when send button unmounts');

    // Re-adding sendBtn re-anchors capsule immediately before sendBtn
    rightCluster.appendChild(sendBtn);
    assert.equal(ov.ensureAlive(), true);
    assert.equal(capsuleHost.nextElementSibling, sendBtn);

    // Switching mount mode to 'dual' inside extensionView iframe hides iframe capsule immediately (no header/fixed fallback!)
    ov.applyMountMode('dual');
    assert.equal(ov.getDockKind(), 'pending-composer');
    assert.equal(capsuleHost.style.display, 'none');
    assert.notEqual(capsuleHost.parentNode, paneHeader);

    ov.applyMountMode('floating');
    assert.equal(ov.getDockKind(), 'pending-composer');
    assert.equal(capsuleHost.style.display, 'none');
    assert.equal(mockDoc.getElementById('ag-usage-monitor-portal').shadowRoot.querySelector('.wm-floating-pill'), null);

    // Switching back to 'composer' restores capsule inside composer immediately
    ov.applyMountMode('composer');
    assert.equal(ov.getDockKind(), 'composer');
    assert.equal(capsuleHost.style.display, '');
    assert.equal(capsuleHost.nextElementSibling, sendBtn);
  } finally {
    mockWin.__AGUsageMonitorOverlay?.dispose();
  }

  // 3. Verify coordinated WB-1 (workbench.html) <-> CHAT-1 (extensionView iframe) orchestration in window-bridge.mjs
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ide-comp-bridge-'));
  const roamingDir = path.join(tmpDir, 'Roaming');
  fs.mkdirSync(path.join(roamingDir, 'Antigravity IDE'), { recursive: true });

  const wbCtx = vm.createContext({
    window: { innerWidth: 1440, innerHeight: 900, location: { pathname: '/' } },
    document: { hidden: false, querySelector: () => null },
  });
  wbCtx.window.window = wbCtx.window;
  wbCtx.window.document = wbCtx.document;

  const chatFrameCtx = vm.createContext({
    window: {
      innerWidth: 960,
      innerHeight: 880,
      location: { pathname: `/c/${chatConvId}`, search: '?extensionView=true' },
    },
    document: { hidden: false, querySelector: () => null },
  });
  chatFrameCtx.window.window = chatFrameCtx.window;
  chatFrameCtx.window.document = chatFrameCtx.document;

  const ctxByTarget = new Map([
    ['WB-1', wbCtx],
    ['CHAT-1', chatFrameCtx],
  ]);

  class CoordinatedMockWS {
    constructor(url) {
      this.targetId = decodeURIComponent(url.split('/').pop());
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate') {
        const ctx = ctxByTarget.get(this.targetId);
        const value = vm.runInContext(msg.params.expression, ctx);
        queueMicrotask(() =>
          this._emit('message', {
            data: JSON.stringify({ id: msg.id, result: { result: { value } } }),
          })
        );
      }
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpSrv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const p = cdpSrv.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'WB-1',
            type: 'page',
            url: 'vscode-file://vscode-app/c:/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/WB-1`,
          },
          {
            id: 'WV-1',
            parentId: 'WB-1',
            type: 'iframe',
            url: 'vscode-webview://1234/index.html?purpose=webviewView',
          },
          {
            id: 'CHAT-1',
            parentId: 'WV-1',
            type: 'iframe',
            url: `http://127.0.0.1:41362/c/${chatConvId}?extensionView=true`,
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/CHAT-1`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => cdpSrv.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(
    path.join(roamingDir, 'Antigravity IDE', 'DevToolsActivePort'),
    `${cdpSrv.address().port}\n/devtools/browser/ide-comp`,
    'utf8'
  );

  let activeMountMode = 'dual';
  const mockCoordAppJs = `
    (() => {
      const br = window.__AGUsageMonitorBridge;
      let alive = true;
      let mode = br.initialTelemetry?.settings?.windowMountMode || 'dual';
      const computeDock = () => {
        if (br.isIdeChatFrame) {
          return mode === 'composer' && window.innerWidth > 80 ? 'composer' : 'pending-composer';
        }
        return mode === 'floating' ? 'floating' : 'ide-titlebar';
      };
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => alive,
        getDockKind: () => computeDock(),
        getMountMode: () => mode,
        applyMountMode: (next) => { mode = next; return alive; },
        dispose: () => { alive = false; },
      };
    })();
  `;

  const bridgeCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        settings: {
          windowMountMode: activeMountMode,
          enableWindowOverlay: activeMountMode !== 'sidebar',
        },
      }),
    }),
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockCoordAppJs),
    getSettingsFn: () => ({
      windowMountMode: activeMountMode,
      enableWindowOverlay: activeMountMode !== 'sidebar',
    }),
    getBundleVersionFn: () => 'coord-v1',
    env: { APPDATA: roamingDir, LOCALAPPDATA: tmpDir },
    platform: 'win32',
    homeDir: tmpDir,
    WebSocketImpl: CoordinatedMockWS,
  });

  try {
    // Phase A: 'dual' mode -> WB-1 injected, CHAT-1 NOT injected
    await bridgeCtrl.syncAllWindows();
    assert.equal(Boolean(wbCtx.window.__AGUsageMonitorOverlay), true, 'WB-1 mounted in dual mode');
    assert.equal(Boolean(chatFrameCtx.window.__AGUsageMonitorOverlay), false, 'CHAT-1 untouched in dual mode');

    // Phase B: Switch to 'composer' mode -> CHAT-1 mounted in composer, WB-1 disposed (zero duplicate capsules!)
    activeMountMode = 'composer';
    await bridgeCtrl.notifySettingChanged(true);
    assert.equal(Boolean(chatFrameCtx.window.__AGUsageMonitorOverlay), true, 'CHAT-1 mounted in composer mode');
    assert.equal(chatFrameCtx.window.__AGUsageMonitorOverlay.getDockKind(), 'composer');
    assert.equal(Boolean(wbCtx.window.__AGUsageMonitorOverlay), false, 'WB-1 titlebar capsule disposed while CHAT-1 composer is active');

    // Verify dynamic Origin whitelist allows CHAT-1's http://127.0.0.1:41362 origin while rejecting unassociated http://127.0.0.1:59999
    const { port, token } = bridgeCtrl.getBridgeInfo();
    const chatOriginOk = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
      headers: { Origin: 'http://127.0.0.1:41362', 'X-Usage-Monitor-Token': token },
    });
    assert.equal(chatOriginOk.status, 200);
    const randomHttpOrigin = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
      headers: { Origin: 'http://127.0.0.1:59999', 'X-Usage-Monitor-Token': token },
    });
    assert.equal(randomHttpOrigin.status, 403);

    // Phase C: Chat pane collapsed (innerWidth = 0) -> WB-1 automatically mounts back as fallback!
    chatFrameCtx.window.innerWidth = 0;
    await bridgeCtrl.syncAllWindows();
    assert.equal(Boolean(wbCtx.window.__AGUsageMonitorOverlay), true, 'WB-1 mounts as fallback when IDE chat pane is collapsed');

    // Chat pane reopened -> WB-1 disposed again
    chatFrameCtx.window.innerWidth = 960;
    await bridgeCtrl.syncAllWindows();
    assert.equal(Boolean(wbCtx.window.__AGUsageMonitorOverlay), false);

    activeMountMode = 'floating';
    await bridgeCtrl.notifySettingChanged(true);
    assert.equal(Boolean(chatFrameCtx.window.__AGUsageMonitorOverlay), false, 'Floating disposes the IDE chat overlay');
    const floatingWorkbench = wbCtx.window.__AGUsageMonitorOverlay;
    assert.equal(floatingWorkbench.getDockKind(), 'floating');

    // Phase D: Switch back to 'dual' mode -> CHAT-1 disposed, WB-1 mounted
    activeMountMode = 'dual';
    await bridgeCtrl.notifySettingChanged(true);
    assert.equal(Boolean(chatFrameCtx.window.__AGUsageMonitorOverlay), false, 'CHAT-1 disposed on switch back to dual');
    assert.equal(Boolean(wbCtx.window.__AGUsageMonitorOverlay), true, 'WB-1 mounted on switch back to dual');
    assert.equal(wbCtx.window.__AGUsageMonitorOverlay, floatingWorkbench, 'The bridge applies mount changes in place');
    assert.equal(floatingWorkbench.getMountMode(), 'dual');

    // Phase E: Switch to 'sidebar' -> both disposed
    activeMountMode = 'sidebar';
    await bridgeCtrl.notifySettingChanged(false);
    assert.equal(Boolean(chatFrameCtx.window.__AGUsageMonitorOverlay), false);
    assert.equal(Boolean(wbCtx.window.__AGUsageMonitorOverlay), false);
  } finally {
    await bridgeCtrl.stop({ disposeWindows: true });
    await new Promise((resolve) => cdpSrv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Step table semantic tone classes (speed/cache/ttft/cost) and domain-aligned overview metric subtexts', () => {
  // 1. Speed 4-tier + muted semantic grading
  assert.equal(getSpeedToneClass(null), 'tone-muted');
  assert.equal(getSpeedToneClass(0), 'tone-muted');
  assert.equal(getSpeedToneClass(86.1), 'tone-good');
  assert.equal(getSpeedToneClass(54.9), 'tone-info');
  assert.equal(getSpeedToneClass(24.3), 'tone-warn');
  assert.equal(getSpeedToneClass(7.6), 'tone-danger');

  // 2. Cache hit 4-tier + 0-prompt muted grading
  assert.equal(getCacheToneClass(null), 'tone-muted');
  assert.equal(getCacheToneClass(0, 0), 'tone-muted');
  assert.equal(getCacheToneClass(0, 208700), 'tone-danger');
  assert.equal(getCacheToneClass(59.8, 75400), 'tone-warn');
  assert.equal(getCacheToneClass(77.6, 96400), 'tone-info');
  assert.equal(getCacheToneClass(96.8, 155212), 'tone-good');

  // 3. Step cost & TTFT alert grading
  assert.equal(getStepCostToneClass(0.056), '');
  assert.equal(getStepCostToneClass(0.18), 'tone-warn');
  assert.equal(getStepCostToneClass(0.421), 'tone-danger');
  assert.equal(getTtftToneClass(12.1), '');
  assert.equal(getTtftToneClass(22.3), 'tone-warn');
  assert.equal(getTtftToneClass(34.0), 'tone-danger');

  // 4. Overview metric cells: current step in primary value, strictly domain-aligned subtexts
  setI18nLanguage('zh-CN');
  const mockActive = {
    stepCount: 787,
    isRunning: false,
    activeAgentBadge: '主',
    activeModelShort: 'gemini-4-carbon',
    latestTokPerSec: 54.9,
    latestTtftSec: 12.1,
    ttftSummary: { avgSec: 14.4 },
    avgTokPerSec: 57.3,
    speedSummary: { sampleCount: 787, excludedCount: 0 },
    latestStepCostUsd: 0.056,
    sessionCostUsd: 46.9,
    sessionUnpricedCalls: 0,
    latestCacheHitPct: 96.8,
    sessionCacheHitPct: 92.4,
    latestPromptTokens: 155212,
    inputTokens: 1_200_000,
    cacheReadTokens: 23_900_000,
    outputTokens: 400_000,
    totalTokens: 25_500_000,
    context: { totalTokens: 158328, compactionLimitTokens: 256000, limitTokens: 256000 },
  };

  const stepCostCell = resolveOverviewMetricCell('step_cost', {
    active: mockActive,
    hasSubagents: true,
  });
  assert.equal(stepCostCell.valueText, '$0.056');
  assert.equal(stepCostCell.subText, '累计 $46.90', 'No unrelated cache % inside 本次费用');
  assert.equal(stepCostCell.subClass, 'cell-sub', 'Neutral subtext color instead of green accent-ok');

  const sessCostCell = resolveOverviewMetricCell('session_cost', {
    active: mockActive,
    hasSubagents: true,
  });
  assert.equal(sessCostCell.valueText, '$46.90');
  assert.equal(sessCostCell.subText, '本次 $0.056', 'No unrelated cache % inside 累计费用');
  assert.equal(sessCostCell.subClass, 'cell-sub');

  const cacheCell = resolveOverviewMetricCell('cache_hit', {
    active: mockActive,
    hasSubagents: true,
  });
  assert.equal(cacheCell.valueText, '96.8%', 'Current step cache hit shown as primary big value');
  assert.equal(cacheCell.valueClass, 'cell-value tone-good');
  assert.equal(cacheCell.subText, '均值 92.4%', 'Session average shown cleanly in subtext without repetition');

  const coldCacheCell = resolveOverviewMetricCell('cache_hit', {
    active: { ...mockActive, latestCacheHitPct: 0, latestPromptTokens: 208700 },
  });
  assert.equal(coldCacheCell.valueText, '0%');
  assert.equal(coldCacheCell.valueClass, 'cell-value tone-danger', '0% cold cache miss turns danger red');

  const tokCell = resolveOverviewMetricCell('session_tokens', { active: mockActive });
  assert.equal(tokCell.valueText, '25.5M');
  assert.equal(tokCell.subText, '入 25.1M · 出 400.0k');

  const ctxCell = resolveOverviewMetricCell('context_usage', { active: mockActive });
  assert.equal(ctxCell.valueText, '61.8%');
  assert.equal(ctxCell.subText, '158.3k / 256.0k');

  const avgTpsCell = resolveOverviewMetricCell('avg_tps', { active: mockActive });
  assert.equal(avgTpsCell.valueClass, 'cell-value tone-info', 'avg_tps 57.3 tok/s uses same speed tone-info');

  // 5. Capsule metric slots strictly match overview/hover/steps semantic tones
  const capBaseCtx = {
    hasTelemetry: true,
    usedPct: 55.8,
    dashOffset: 14,
    isRunning: false,
    tps: 43.7,
    avgTps: 57.3,
    ttft: 22.3,
    stepCost: 0.198,
    sessionCost: 46.9,
    cacheHitPct: 98.5,
    latestPromptTokens: 155212,
    sessionTokens: 25_500_000,
  };
  assert.equal(
    resolveCapsuleMetricPresentation('tps', capBaseCtx, 32.67).toneClass,
    'tone-info',
    'Idle capsule 43.7 t/s matches hover card tone-info cyan'
  );
  assert.equal(
    resolveCapsuleMetricPresentation('tps', { ...capBaseCtx, isRunning: true, tps: 68.4 }, 32.67).toneClass,
    'tone-good',
    'Running capsule 68.4 t/s matches overview/hover tone-good green instead of legacy orange'
  );
  assert.equal(
    resolveCapsuleMetricPresentation('avg_tps', capBaseCtx, 32.67).toneClass,
    'tone-info'
  );
  assert.equal(
    resolveCapsuleMetricPresentation('cache_hit', capBaseCtx, 32.67).toneClass,
    'tone-good',
    'Capsule cache_hit 98.5% matches hover card tone-good green'
  );
  assert.equal(
    resolveCapsuleMetricPresentation('cache_hit', { ...capBaseCtx, cacheHitPct: 77.6 }, 32.67).toneClass,
    'tone-info'
  );
  assert.equal(
    resolveCapsuleMetricPresentation('ttft', capBaseCtx, 32.67).toneClass,
    'tone-warn',
    'Capsule ttft 22.3s uses unified >=18s tone-warn threshold'
  );
  assert.equal(
    resolveCapsuleMetricPresentation('ttft', { ...capBaseCtx, ttft: 16.0 }, 32.67).toneClass,
    '',
    'Capsule ttft 16.0s stays neutral (<18s) matching overview/step table'
  );
  assert.equal(
    resolveCapsuleMetricPresentation('cost', capBaseCtx, 32.67).toneClass,
    'tone-warn',
    'Capsule step cost $0.198 matches tone-warn'
  );
});

test('Headless CLI LS discovery reads daemon/hub_*.json without subprocesses and falls back to Linux /proc + ss without lsof', async () => {
  // 1. CLI command line parsing covers agy remote-control serve & antigravity-cli
  const rcParsed = parseLsArgsFromCommandLine(
    '/home/ubuntu/.local/bin/agy remote-control serve --http-port=43120 --csrf-token rc-token-99'
  );
  assert.equal(rcParsed.isHub, true);
  assert.equal(rcParsed.hubPort, 43120);
  assert.equal(rcParsed.csrfToken, 'rc-token-99');

  const cliBinParsed = parseLsArgsFromCommandLine(
    '/usr/local/bin/antigravity-cli --hub --hub-port 51200 --csrf_token=cli-tok'
  );
  assert.equal(cliBinParsed.isHub, true);
  assert.equal(cliBinParsed.hubPort, 51200);
  assert.equal(cliBinParsed.csrfToken, 'cli-tok');

  // 2. Stage 1: daemon/hub_*.json zero-subprocess discovery skips dead PIDs and prefers plain HTTP port
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-um-daemon-test-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'hub_dead.json'),
      JSON.stringify({
        pid: 99991,
        httpPort: 19001,
        httpsPort: 19000,
        csrfToken: 'dead-token',
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'hub_13019.json'),
      JSON.stringify({
        pid: 42424,
        httpPort: 13019,
        httpsPort: 13018,
        lsVersion: '2.32.1',
        csrfToken: 'live-hub-token',
      }),
      'utf8'
    );

    let subprocessCalled = false;
    const probedUrls = [];
    let cancelledBodies = 0;
    const foundViaDaemon = await discoverAntigravityLsEndpoint({
      platform: 'linux',
      daemonDirs: [tmpDir],
      isPidAliveFn: (pid) => pid === 42424,
      execCmdFn: async () => {
        subprocessCalled = true;
        return '';
      },
      fetchFn: async (url, init) => {
        probedUrls.push({ url, redirect: init.redirect });
        return {
          ok: url.startsWith('http://127.0.0.1:13019/'),
          body: { async cancel() { cancelledBodies++; } },
        };
      },
    });

    assert.equal(subprocessCalled, false, 'daemon/hub_*.json hits without spawning ps/ss/lsof');
    assert.equal(probedUrls.length, 1, 'Dead PID hub_dead.json skipped; httpPort probed first');
    assert.equal(probedUrls[0].redirect, 'error');
    assert.equal(cancelledBodies, 1);
    assert.equal(foundViaDaemon?.addr, '127.0.0.1:13019');
    assert.equal(foundViaDaemon?.baseUrl, 'http://127.0.0.1:13019');
    assert.equal(foundViaDaemon?.csrfToken, 'live-hub-token');
    assert.equal(foundViaDaemon?.pid, 42424);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. Linux /proc/<pid>/fd + /proc/net/tcp parser (0xA4D3 = 42195, state 0A = LISTEN)
  const tcpSample = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:A4D3 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 554433 1 0 100 0',
    '   1: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 554434 1 0 100 0',
  ].join('\n');
  assert.deepEqual(parseLinuxProcNetTcpPorts(tcpSample, new Set(['554433', '554434'])), [42195]);

  const foundViaProcFs = await discoverAntigravityLsEndpoint({
    platform: 'linux',
    daemonDirs: [],
    procFs: {
      existsSync: (p) => p === '/proc/7788/fd' || p === '/proc/7788/net/tcp',
      readdirSync: (p) => (p === '/proc/7788/fd' ? ['3', '4'] : []),
      readlinkSync: (p) => (p === '/proc/7788/fd/4' ? 'socket:[554433]' : '/dev/null'),
      readFileSync: () => tcpSample,
    },
    execCmdFn: async (cmd) => {
      if (cmd === 'ps') {
        return '7788 1 /opt/agy/language_server_linux_x64 --csrf_token proc-tok-1\n';
      }
      throw new Error(`Unexpected command ${cmd}`);
    },
    fetchFn: async (url, init) => ({
      ok:
        url.startsWith('http://127.0.0.1:42195/') &&
        init?.headers?.['x-codeium-csrf-token'] === 'proc-tok-1',
    }),
  });
  assert.equal(foundViaProcFs?.addr, '127.0.0.1:42195');
  assert.equal(foundViaProcFs?.csrfToken, 'proc-tok-1');

  // 3b. Pure virtual /proc discovery enumerates processes & sockets without touching host /proc or spawning ps
  const foundPureVirtualProc = await discoverAntigravityLsEndpoint({
    platform: 'linux',
    daemonDirs: [],
    procFs: {
      existsSync: (p) =>
        p === '/proc' || p === '/proc/7799/fd' || p === '/proc/7799/net/tcp',
      readdirSync: (p) => {
        if (p === '/proc') return ['1', '7799', 'self'];
        if (p === '/proc/7799/fd') return ['3', '4'];
        return [];
      },
      readlinkSync: (p) => (p === '/proc/7799/fd/4' ? 'socket:[554433]' : '/dev/null'),
      readFileSync: (p) => {
        if (p === '/proc/7799/cmdline') {
          return '/opt/agy/language_server_linux_x64\0--csrf_token\0pure-proc-tok\0';
        }
        if (p === '/proc/7799/stat') return '7799 (language_server) S 1 7799 7799 0';
        if (p === '/proc/7799/net/tcp') return tcpSample;
        throw new Error(`Unexpected proc read: ${p}`);
      },
    },
    execCmdFn: async (cmd) => {
      throw new Error(`Pure virtual /proc discovery should not invoke ${cmd}`);
    },
    fetchFn: async (url, init) => ({
      ok:
        url.startsWith('http://127.0.0.1:42195/') &&
        init?.headers?.['x-codeium-csrf-token'] === 'pure-proc-tok',
    }),
  });
  assert.equal(foundPureVirtualProc?.addr, '127.0.0.1:42195');
  assert.equal(foundPureVirtualProc?.csrfToken, 'pure-proc-tok');
  assert.equal(foundPureVirtualProc?.pid, 7799);

  // 4. Linux ss -H -lntp fallback when /proc net is restricted and lsof is not installed
  const ssSample =
    'LISTEN 0 4096 127.0.0.1:38899 0.0.0.0:* users:(("language_server",pid=8899,fd=7))\n';
  assert.deepEqual(parseSsListeningPorts(ssSample, 8899), [38899]);

  // 4b. Mocked execCmdFn without procFs or with partial procFs must never touch real host /proc
  const foundWithoutProcFs = await discoverAntigravityLsEndpoint({
    platform: 'linux',
    daemonDirs: [],
    execCmdFn: async (cmd) => {
      if (cmd === 'ps') {
        return '8899 1 /opt/agy/language_server_linux_x64 --csrf_token ss-only-tok\n';
      }
      if (cmd === 'ss') return ssSample;
      throw new Error(`Unexpected command ${cmd}`);
    },
    fetchFn: async (url, init) => ({
      ok:
        url.startsWith('http://127.0.0.1:38899/') &&
        init?.headers?.['x-codeium-csrf-token'] === 'ss-only-tok',
    }),
  });
  assert.equal(foundWithoutProcFs?.addr, '127.0.0.1:38899');
  assert.equal(foundWithoutProcFs?.csrfToken, 'ss-only-tok');

  const foundWithPartialProcFs = await discoverAntigravityLsEndpoint({
    platform: 'linux',
    daemonDirs: [],
    procFs: { existsSync: () => true },
    execCmdFn: async (cmd) => {
      if (cmd === 'ps') {
        return '8899 1 /opt/agy/language_server_linux_x64 --csrf_token partial-proc-tok\n';
      }
      if (cmd === 'ss') return ssSample;
      throw new Error(`Unexpected command ${cmd}`);
    },
    fetchFn: async (url, init) => ({
      ok:
        url.startsWith('http://127.0.0.1:38899/') &&
        init?.headers?.['x-codeium-csrf-token'] === 'partial-proc-tok',
    }),
  });
  assert.equal(foundWithPartialProcFs?.addr, '127.0.0.1:38899');
  assert.equal(foundWithPartialProcFs?.csrfToken, 'partial-proc-tok');
});

test('Standalone Web server enforces loopback/non-loopback security boundaries, serves full assets, and supports token cookie/Bearer auth', async () => {
  // 1. CLI arg & host boundary validation
  assert.equal(isLoopbackBindHost('127.0.0.1'), true);
  assert.equal(isLoopbackBindHost('localhost'), true);
  assert.equal(isLoopbackBindHost('::1'), true);
  assert.equal(isLoopbackBindHost('[::1]'), true);
  assert.equal(isLoopbackBindHost('0.0.0.0'), false);
  assert.equal(isLoopbackBindHost('192.168.1.25'), false);
  for (const host of ['127.0.0.2', '[0:0:0:0:0:0:0:1]']) {
    assert.equal(isLoopbackBindHost(host), true);
    assert.equal(isLocalHostRequest({
      headers: { host: `${host}:9090`, origin: `http://${host}:9090` },
    }), true);
    assert.equal(isLocalHostRequest({
      headers: { host: `${host}:9090`, origin: `http://${host}:9000` },
    }), false);
  }
  // Built-in SidecarApp trust boundary: allow cross-port loopback & same-host RFC1918, reject cross-host LAN, public origins/hosts, and simple non-JSON POSTs
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '127.0.0.1:41892', origin: 'http://127.0.0.1:52341', 'sec-fetch-site': 'cross-site' },
    }),
    true
  );
  assert.equal(
    isLocalHostRequest({
      headers: { host: '127.0.0.1:41892', origin: 'http://127.0.0.1:52341', 'sec-fetch-site': 'cross-site' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '10.11.98.15:41892', origin: 'http://127.0.0.1:52341', 'sec-fetch-site': 'cross-site' },
    }),
    true
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '10.11.98.15:41892', origin: 'http://10.11.98.15:52341', 'sec-fetch-site': 'cross-site' },
    }),
    true
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '127.0.0.1:41892', origin: 'http://192.168.1.99:8080', 'sec-fetch-site': 'cross-site' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '10.11.98.15:41892', origin: 'http://192.168.1.99:8080', 'sec-fetch-site': 'cross-site' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { origin: 'http://10.11.98.15:52341' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '192.168.1.25:41892', origin: 'vscode-webview://abc123' },
    }),
    true
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '127.0.0.1:41892', origin: 'vscode-file://vscode-app' },
    }),
    true
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '[::ffff:127.0.0.1]:41892', origin: 'http://[::ffff:7f00:1]:52341' },
    }),
    true
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '[0:0:0:0:0:ffff:7f00:1]:41892', origin: 'http://[0:0:0:0:0:ffff:127.0.0.1]:52341' },
    }),
    true
  );
  // SDK internal / headless calls with Host only (no browser Origin/Sec-Fetch-Site) remain compatible
  assert.equal(
    isTrustedSidecarRequest({ headers: { host: '127.0.0.1:41892' } }, { method: 'POST' }),
    true
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '[0::1]:41892', origin: 'http://[::1]:52341' },
    }),
    true
  );
  assert.equal(
    isTrustedSidecarRequest(
      {
        headers: {
          host: '127.0.0.1:41892',
          origin: 'http://127.0.0.1:52341',
          'content-type': 'application/json; charset=utf-8',
        },
      },
      { method: 'POST' }
    ),
    true
  );
  assert.equal(
    isTrustedSidecarRequest(
      {
        headers: {
          host: '127.0.0.1:41892',
          origin: 'http://127.0.0.1:52341',
          'content-type': 'text/plain',
        },
      },
      { method: 'POST' }
    ),
    false
  );
  assert.equal(
    isTrustedSidecarRequest(
      {
        headers: {
          host: '127.0.0.1:41892',
          origin: 'http://127.0.0.1:52341',
        },
      },
      { method: 'POST' }
    ),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '127.0.0.1:41892', origin: 'https://evil.com', 'sec-fetch-site': 'cross-site' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: 'evil.com:41892' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '10.01.02.03:41892' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '[10.0.0.1]:41892' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '127.0.0.1:99999' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '   ' },
    }),
    false
  );
  assert.equal(
    isTrustedSidecarRequest({
      headers: { host: '127.0.0.1:41892', 'sec-fetch-site': 'cross-site' },
    }),
    false
  );
  for (const args of [['--port'], ['--port='], ['-p', ' ']]) {
    assert.throws(() => parseStandaloneCliArgs(args, {}), /Invalid --port value/);
  }
  assert.equal(parseStandaloneCliArgs(['--port=0'], {}).port, 0);

  const parsedArgs = parseStandaloneCliArgs(
    ['--port', '9090', '--host=0.0.0.0', '--token', 's3cr3t'],
    {}
  );
  assert.equal(parsedArgs.port, 9090);
  assert.equal(parsedArgs.host, '0.0.0.0');
  assert.equal(parsedArgs.token, 's3cr3t');

  // Refuse non-loopback bind without --token
  assert.throws(
    () => createStandaloneWebServer({ host: '0.0.0.0', port: 0, skipStartupDiscovery: true }),
    /Refusing to bind standalone server to non-loopback host "0\.0\.0\.0" without --token/
  );

  // 2. Default 127.0.0.1 loopback server (ssh -L friendly, blocks cross-site & DNS rebinding)
  const loopSrv = createStandaloneWebServer({
    host: '127.0.0.1',
    port: 0,
    skipStartupDiscovery: true,
    readAssetFn: async (rel) => `ASSET:${rel}`,
    handleApiRequest: async (pathname, method, data) => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, pathname, method, data }),
    }),
  });

  try {
    const st = await loopSrv.start();
    assert.equal(st.running, true);
    assert.ok(st.port > 0);
    assert.equal(st.loopbackOnly, true);
    assert.equal(st.tokenProtected, false);

    const indexRes = await fetch(`${st.url}/`);
    assert.equal(indexRes.status, 200);
    assert.equal(await indexRes.text(), 'ASSET:index.html');

    const preloadRes = await fetch(`${st.url}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.match(await preloadRes.text(), /standalone web mode/);

    const apiRes = await fetch(`${st.url}/api/telemetry?range=today`);
    assert.equal(apiRes.status, 200);
    const apiJson = await apiRes.json();
    assert.deepEqual(apiJson, {
      ok: true,
      pathname: '/api/telemetry',
      method: 'GET',
      data: { range: 'today' },
    });

    // Loopback ssh -L / reverse-proxy requests to /api/export-file, /api/reveal-file, and __exportFileAction return 403 fallbackBrowser
    const blockedExport = await fetch(`${st.url}/api/export-file`, {
      method: 'POST',
      headers: { Origin: st.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'leak.json', content: '{}' }),
    });
    assert.equal(blockedExport.status, 403);
    assert.equal((await blockedExport.json()).fallbackBrowser, true);

    const blockedReveal = await fetch(`${st.url}/api/reveal-file`, {
      method: 'POST',
      headers: { Origin: st.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: '/tmp/leak.json' }),
    });
    assert.equal(blockedReveal.status, 403);
    assert.equal((await blockedReveal.json()).fallbackBrowser, true);

    const blockedSettingsExport = await fetch(`${st.url}/api/settings`, {
      method: 'POST',
      headers: { Origin: st.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ __exportFileAction: 'save', payload: { filename: 'leak.json', content: '{}' } }),
    });
    assert.equal(blockedSettingsExport.status, 403);
    assert.equal((await blockedSettingsExport.json()).fallbackBrowser, true);

    // Cross-site Origin blocked with 403
    const crossSiteRes = await fetch(`${st.url}/api/telemetry`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossSiteRes.status, 403);

    // DNS rebinding Host header blocked with 403
    const rebindStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: st.port,
          path: '/api/telemetry',
          method: 'GET',
          headers: { Host: `attacker.rebind.test:${st.port}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rebindStatus, 403);
  } finally {
    await loopSrv.stop();
  }

  // 3. Token-protected mode (--token): 401 prompt, ?token= 302 -> HttpOnly cookie, Bearer header, and cross-origin POST block
  const tokenSrv = createStandaloneWebServer({
    host: '127.0.0.1',
    port: 0,
    token: 'cli-remote-secret',
    skipStartupDiscovery: true,
    readAssetFn: async (rel) => `PROTECTED:${rel}`,
    handleApiRequest: async (pathname, method, data) => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, pathname, method, data }),
    }),
  });

  try {
    const st = await tokenSrv.start();
    assert.equal(st.tokenProtected, true);

    // Unauthenticated browser GET / -> 401 HTML login form
    const unauthPage = await fetch(`${st.url}/`);
    assert.equal(unauthPage.status, 401);
    assert.match(await unauthPage.text(), /standalone-auth/);

    // Unauthenticated API -> 401 JSON
    const unauthApi = await fetch(`${st.url}/api/telemetry`);
    assert.equal(unauthApi.status, 401);
    for (const [route, method] of [
      ['/api/telemetry', 'GET'], ['/api/settings', 'POST'], ['/app.js', 'GET'], ['/', 'HEAD'],
    ]) {
      const queryAuth = await fetch(`${st.url}${route}?token=cli-remote-secret`, { method });
      assert.equal(queryAuth.status, 401);
      assert.equal(queryAuth.headers.get('set-cookie'), null);
    }

    // Bearer header works directly
    const bearerApi = await fetch(`${st.url}/api/telemetry?range=week`, {
      headers: { Authorization: 'Bearer cli-remote-secret' },
    });
    assert.equal(bearerApi.status, 200);

    // Browser GET /?token=cli-remote-secret sets HttpOnly cookie and 302 redirects to clean /
    const loginRedirect = await fetch(`${st.url}/?token=cli-remote-secret`, {
      redirect: 'manual',
    });
    assert.equal(loginRedirect.status, 302);
    assert.equal(loginRedirect.headers.get('location'), '/');
    const setCookie = loginRedirect.headers.get('set-cookie') || '';
    assert.match(setCookie, /ag_um_token=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\//);
    assert.doesNotMatch(setCookie, /; Secure/);
    const cookiePair = setCookie.split(';')[0];

    const proxiedRedirect = await fetch(`${st.url}/index.html?token=cli-remote-secret&range=today`, {
      headers: { Cookie: cookiePair, 'X-Forwarded-Proto': 'https' },
      redirect: 'manual',
    });
    assert.equal(proxiedRedirect.status, 302);
    assert.equal(proxiedRedirect.headers.get('location'), '/?range=today');
    assert.match(proxiedRedirect.headers.get('set-cookie'), /; Secure$/);

    for (const [proto, expectSecure] of [
      ['http', false],
      ['https', true],
      ['https, http', true],
      ['http, https', false],
    ]) {
      const formLogin = await fetch(`${st.url}/api/standalone-auth`, {
        method: 'POST',
        headers: { 'X-Forwarded-Proto': proto },
        body: new URLSearchParams({ token: 'cli-remote-secret' }),
        redirect: 'manual',
      });
      assert.equal(formLogin.status, 303);
      assert.equal(/; Secure$/.test(formLogin.headers.get('set-cookie')), expectSecure);
    }

    // Cookie authenticates same-origin GET and POST, but blocks cross-origin POST CSRF
    const authedPage = await fetch(`${st.url}/`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(authedPage.status, 200);
    assert.equal(await authedPage.text(), 'PROTECTED:index.html');

    const csrfPost = await fetch(`${st.url}/api/settings`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ language: 'en-US' }),
    });
    assert.equal(csrfPost.status, 403);

    const validPost = await fetch(`${st.url}/api/settings`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: st.url,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ language: 'en-US' }),
    });
    assert.equal(validPost.status, 200);
  } finally {
    await tokenSrv.stop();
  }
});

test('v1.5 feedback E2E: sticky bridge port/token across hot-reloads, CDP->HTTP self-healing, trimmed raw model IDs, non-truncating compaction suffix, custom token combo DSL, and adaptive popover width', async () => {
  const stickyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-sticky-'));
  const leaseFile = path.join(stickyDir, 'window-bridge-lease.json');

  // 1. Verify sticky port + token across window-bridge restarts & /api/cache/rebuild support
  const makeCtrl = () =>
    createWindowBridgeController({
      leaseFilePath: leaseFile,
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: () => 'v-sticky-1',
      readAssetFn: async () => '',
      handleApiRequest: async (pathname, method) => ({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, pathname, method }),
      }),
    });

  const ctrl1 = makeCtrl();
  let ctrl2 = null;
  try {
    const info1 = await ctrl1.ensureBridgeServer();
    assert.ok(info1.port >= 1024 && info1.token.length === 64);

    // /api/cache/rebuild is allowed over loopback bridge
    const rebuildRes = await fetch(`http://127.0.0.1:${info1.port}/api/cache/rebuild`, {
      method: 'POST',
      headers: {
        Origin: 'https://127.0.0.1:55111',
        'Content-Type': 'application/json',
        'X-Usage-Monitor-Token': info1.token,
      },
      body: '{}',
    });
    assert.equal(rebuildRes.status, 200);
    assert.equal((await rebuildRes.json()).pathname, '/api/cache/rebuild');

    // Stop ctrl1 (simulating hot-reload) and start ctrl2 -> rebinds exact same port & token!
    await ctrl1.stop();
    ctrl2 = makeCtrl();
    const info2 = await ctrl2.ensureBridgeServer();
    assert.equal(info2.port, info1.port, 'Hot-reloaded bridge reuses exact previous port');
    assert.equal(info2.token, info1.token, 'Hot-reloaded bridge reuses exact previous token');
  } finally {
    await ctrl1.stop().catch(() => {});
    if (ctrl2) await ctrl2.stop().catch(() => {});
    fs.rmSync(stickyDir, { recursive: true, force: true });
  }

  // 2. Verify frontend formatters, non-truncating compaction cell, custom token combo, trimmed model ID, adaptive width & CDP recovery
  const appJs = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(stylesCss, /\.data-table\s+tbody\s+tr\.is-compaction\s*\{[^}]*--accent-primary/, 'Compaction row uses whole-row host accent tint');
  assert.match(stylesCss, /\.wm-popover-panel\s*\{[^}]*--wm-popover-w,\s*540px/, 'Popover supports dynamic CSS width variable');

  const savedSettings = {
    language: 'zh-CN',
    windowMountMode: 'dual',
    enableWindowOverlay: true,
    popoverWidthMode: 'auto',
    popoverWidth: 580,
    modelDisplayMode: 'upstream_compact',
    showUpstreamModel: true,
    orchestratorIdMode: 'compact',
    stepTokenComboFormat: 'context:in:cache',
    stepTableColumns: ['step', 'model', 'tps', 'tokens_io_cache', 'tokens_custom', 'cost'],
  };

  const buildMockPayload = () => ({
    uiBundleVersion: 'ver-v15',
    settings: { ...savedSettings },
    cloudStatus: { currentPluginVersion: '1.5.0', latestPluginVersion: '1.5.0', updateAvailable: false },
    account: { planName: 'Google AI Ultra' },
    quotas: { activePool: { remainingPct: 62 }, pools: [], weekly: {} },
    runningConversations: [],
    conversations: [{ cascadeId: '11111111-2222-3333-4444-555555555555', title: 'v1.5 Test', stepCount: 3 }],
    activeConversation: {
      cascadeId: '11111111-2222-3333-4444-555555555555',
      title: 'v1.5 Test',
      isRunning: false,
      stepCount: 3,
      latestTokPerSec: 140.6,
      latestTtftSec: 1.2,
      context: { totalTokens: 50000, compactionLimitTokens: 256000, limitTokens: 256000 },
      recentSteps: [
        {
          stepIndex: 51,
          isCompactionStep: true,
          modelShort: 'hydrogen-4·压缩',
          modelLabel: 'Gemini 4 Hydrogen [自动压缩]',
          modelUpstream: 'gemini-4-hydrogen·压缩',
          tokPerSec: 191.3,
          ttftSec: null,
          contextTokens: 133100,
          inputTokens: 2500,
          cacheReadTokens: 128000,
          outputTokens: 2600,
          thinkingTokens: 698,
          responseTokens: 1902,
          cacheHitPct: 98.1,
          costUsd: 0.042,
          inCostUsd: 0.0038,
          cacheCostUsd: 0.0192,
          outCostUsd: 0.0195,
          createdAtMs: 1794800051000,
        },
        {
          stepIndex: 50,
          isCompactionStep: false,
          modelShort: 'sonnet',
          modelLabel: 'Claude Sonnet 4.6',
          modelUpstream: 'claude-sonnet-4-6',
          tokPerSec: 84.0,
          ttftSec: 1.4,
          contextTokens: 60000,
          inputTokens: 10000,
          cacheReadTokens: 49000,
          outputTokens: 1000,
          thinkingTokens: 200,
          responseTokens: 800,
          cacheHitPct: 83.1,
          costUsd: 0.059,
          inCostUsd: 0.03,
          cacheCostUsd: 0.0147,
          outCostUsd: 0.015,
          createdAtMs: 1794800020000,
        },
        {
          stepIndex: 49,
          isCompactionStep: false,
          modelShort: 'gpt-5.4-mini',
          modelLabel: 'GPT 5.4 Mini',
          modelUpstream: 'gpt-5.4-mini',
          tokPerSec: 112.0,
          ttftSec: 0.9,
          contextTokens: 40000,
          inputTokens: 5000,
          cacheReadTokens: 34000,
          outputTokens: 1000,
          thinkingTokens: 100,
          responseTokens: 900,
          cacheHitPct: 87.2,
          costUsd: 0.011,
          inCostUsd: 0.0038,
          cacheCostUsd: 0.0026,
          outCostUsd: 0.0045,
          createdAtMs: 1794800000000,
        },
      ],
      agents: [],
    },
    consumption: {
      selectedRange: { key: 'today', label: '今天', startMs: 1, endMs: 2 },
      session: {},
      account: {},
      trendSeries: [],
    },
    modelBreakdown: [],
  });

  const {
    body,
    document: mockDoc,
  } = createMockDom({
    resolveRect: (el) => {
      const w = Number.parseFloat(el.style.width) || el.offsetWidth || 120;
      return { left: 900, right: 900 + w, top: 8, bottom: 36, width: w, height: 28 };
    },
  });
  let failHttpOnce = false;
  const mockWin = {
    innerWidth: 1280,
    innerHeight: 820,
    location: { pathname: '/c/11111111-2222-3333-4444-555555555555', search: '' },
    __AGUsageMonitorBridge: {
      port: 43111,
      token: 'a'.repeat(64),
      bundleVersion: 'ver-v15',
      stylesCss,
      initialTelemetry: buildMockPayload(),
    },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '', display: 'flex', flexDirection: 'row' }),
    fetch: async (_url, opts) => {
      if (failHttpOnce) {
        throw new TypeError('Connection refused during transient restart');
      }
      if (opts?.method === 'POST' && opts?.body) {
        Object.assign(savedSettings, JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ ...savedSettings }) };
      }
      return { ok: true, status: 200, json: async () => buildMockPayload() };
    },
  };

  const sandbox = {
    window: mockWin,
    document: mockDoc,
    navigator: { language: 'zh-CN' },
    URLSearchParams,
    AbortController,
    queueMicrotask,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Math,
    Date,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    RegExp,
    Error,
    TypeError,
    parseFloat,
    parseInt,
    isNaN,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appJs, sandbox);

  const ov = mockWin.__AGUsageMonitorOverlay;
  assert.ok(ov, 'Overlay mounted');
  try {
    ov.open();
    const portalHost = mockDoc.getElementById('ag-usage-monitor-portal');
    const popEl = portalHost.shadowRoot.querySelector('.wm-popover-panel');
    assert.equal(popEl.style.width, '540px', 'Base overview width starts at 540px');

    // Switch to Table mode inside 明细, then bounce tabs after setting table dimensions to trigger adaptive widening
    const navPills = popEl.querySelectorAll('.pill-tab');
    const modeBtns = popEl.querySelectorAll('.steps-view-mode-btn');
    assert.deepEqual(
      modeBtns.map((b) => b.getAttribute('data-mode')),
      ['table', 'curve', 'dots'],
      'StepsDetailView places table leftmost followed by curve and dots'
    );
    const tableModeBtn = modeBtns.find((b) => b.getAttribute('data-mode') === 'table');
    const dotsModeBtn = modeBtns.find((b) => b.getAttribute('data-mode') === 'dots');
    assert.ok(tableModeBtn && dotsModeBtn, 'StepsDetailView exposes table/dots/curve mode buttons');
    tableModeBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));

    const tableViewport = popEl.querySelector('.table-viewport.is-step-table');
    assert.equal(tableViewport.parentNode.classList.contains('steps-embedded-panel'), true);
    assert.equal(popEl.querySelector('.steps-embedded-panel .scrollbar-rail'), null);
    const stepTable = tableViewport.querySelector('.steps-data-table');
    tableViewport.clientWidth = 506;
    popEl.offsetWidth = 540;
    stepTable.scrollWidth = 660;
    stepTable.offsetWidth = 660;

    navPills[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    navPills[0].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 25));

    // Adaptive width expands popover to fit wide 660px table (+ 34px chrome + 4px buffer = 698px)
    assert.equal(popEl.style.width, '698px', 'Popover adaptively widens on wide step table to eliminate horizontal scroll');

    // Switching back to compact dot-matrix view restores base 540px popover width
    dotsModeBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(popEl.style.width, '540px', 'Popover returns to compact 540px width in dot-matrix trend mode');
    tableModeBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 15));

    // Verify legacy upstream_compact normalizes to full upstream IDs AND whole-row compaction tint (no inline ·压缩)
    const bodyRows = stepTable.querySelector('tbody').querySelectorAll('tr');
    assert.equal(bodyRows.length, 3);

    const row0ModelName = bodyRows[0].querySelector('.step-model-name').textContent;
    assert.equal(row0ModelName, 'gemini-4-hydrogen', 'Legacy upstream_compact displays full upstream ID consistent with Settings');
    assert.equal(bodyRows[0].querySelector('.step-model-compact'), null, 'No inline ·压缩 span inside model cell');
    assert.equal(bodyRows[0].classList.contains('is-compaction'), true, 'Compaction step receives whole-row is-compaction class');
    assert.equal(bodyRows[0].children[1].getAttribute('title'), 'gemini-4-hydrogen·压缩', 'Hover title keeps full upstream ID');

    assert.equal(bodyRows[1].querySelector('.step-model-name').textContent, 'claude-sonnet-4-6', 'Keeps full claude upstream ID');
    assert.equal(bodyRows[1].classList.contains('is-compaction'), false);
    assert.equal(bodyRows[2].querySelector('.step-model-name').textContent, 'gpt-5.4-mini', 'Keeps full gpt upstream ID');
    assert.equal(bodyRows[2].classList.contains('is-compaction'), false);

    // Verify In / Out / Cache column & Custom Combo column ('context:in:cache')
    const ths = stepTable.querySelector('thead').querySelectorAll('th');
    assert.equal(ths[3].textContent, '输入 / 输出 / 缓存');
    assert.equal(ths[4].textContent, '上下文 / 输入 / 缓存');
    assert.equal(bodyRows[0].children[3].children[0].textContent, '2.5k / 2.6k / 128.0k');
    assert.equal(
      bodyRows[0].children[3].getAttribute('title'),
      '新输入 2,500 ($0.004) · 输出 2,600 ($0.019) · 缓存读 128,000 ($0.019)'
    );
    assert.equal(bodyRows[0].children[4].children[0].textContent, '133.1k / 2.5k / 128.0k');

    // Switch to Consumption -> popover smoothly shrinks back to 540px when leaving wide step table
    navPills[1].dispatchEvent({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(popEl.style.width, '540px', 'Popover returns to 540px base width when leaving wide step table');

    // Verify p0-1 updateBridge resets poisoned 'cdp' transportMode back to 'http' immediately
    failHttpOnce = true;
    mockWin.location.pathname = '/c/99999999-2222-3333-4444-555555555555';
    ov.syncHostRoute();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mockWin.__AGUsageMonitorBridge.transportMode, 'cdp');
    failHttpOnce = false;
    ov.updateBridge({ port: 43222, token: 'b'.repeat(64) });
    assert.equal(mockWin.__AGUsageMonitorBridge.transportMode, 'http', 'updateBridge immediately heals transportMode back to http');
  } finally {
    ov.dispose();
  }
});

test('WindowOverlayShell macOS (darwin) adaptation: sets data-os="mac", uses 12px fixed right fallback, and reserves 80px for traffic lights', async () => {
  const panelDir = path.resolve(import.meta.dirname, '..');
  const appJs = fs.readFileSync(path.join(panelDir, 'app.js'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(panelDir, 'styles.css'), 'utf8');
  assert.match(stylesCss, /:host\(\.wm-capsule-host\[data-dock="fixed"\]\[data-os="mac"\]\)\s*\{\s*right:\s*12px;/);

  function runOverlayForPlatform(platformKey, { withTitlebar = false, auxLeft = 0, winWidth = 1280 } = {}) {
    const {
      body,
      document: mockDoc,
      makeElement: makeNode,
    } = createMockDom({
      defaultRect: { left: 0, right: 64, top: 6, bottom: 34, width: 64, height: 28 },
    });

    if (withTitlebar) {
      const tb = makeNode('div');
      tb.className = 'flex @container/titlebar';
      tb.setRect({ left: 0, right: winWidth, top: 0, bottom: 36, width: winWidth, height: 36 });
      const titleGroup = makeNode('div');
      const rightGroup = makeNode('div');
      rightGroup.className = 'shrink-0';
      const siblingBtn = makeNode('button');
      siblingBtn.setRect({ left: winWidth - 56, right: winWidth, top: 4, bottom: 32, width: 56, height: 28 });
      rightGroup.appendChild(siblingBtn);
      tb.appendChild(titleGroup);
      tb.appendChild(rightGroup);
      body.appendChild(tb);
    } else if (auxLeft > 0) {
      const auxBtn = makeNode('button');
      auxBtn.setAttribute('data-testid', 'toggle-aux-sidebar');
      auxBtn.setRect({ left: auxLeft, right: auxLeft + 28, top: 8, bottom: 34, width: 28, height: 26 });
      body.appendChild(auxBtn);
    }

    const payload = {
      timestamp: '2026-11-17T00:00:00Z',
      hostPlatform: platformKey,
      settings: { windowMountMode: 'dual', enableWindowOverlay: true, showTopbarMultiSession: true, topbarCapsuleSlots: ['tps', 'ttft', 'context'] },
      cloudStatus: { updateAvailable: false },
      account: { planName: 'Pro' },
      runningConversations: [],
      conversations: [],
      activeConversation: { cascadeId: '11111111-2222-3333-4444-555555555555', stepCount: 1, context: { totalTokens: 10000, limitTokens: 256000 } },
      quotas: { pools: [] },
    };

    const mockWin = {
      innerWidth: winWidth,
      innerHeight: 800,
      location: { pathname: '/c/11111111-2222-3333-4444-555555555555', search: '' },
      __AGUsageMonitorBridge: {
        port: 43111,
        token: 'c'.repeat(64),
        bundleVersion: 'ver-mac',
        platform: platformKey,
        stylesCss,
        initialTelemetry: payload,
      },
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: () => ({ paddingRight: '8px', getPropertyValue: () => '' }),
      fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
    };
    const sb = {
      window: mockWin,
      document: mockDoc,
      navigator: { language: 'zh-CN', platform: platformKey === 'darwin' ? 'MacIntel' : 'Win32' },
      URLSearchParams,
      AbortController,
      queueMicrotask,
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: clearTimeout,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      Promise,
      Math,
      Date,
      JSON,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Map,
      Set,
      RegExp,
      Error,
      TypeError,
      parseFloat,
      parseInt,
      isNaN,
      Infinity,
    };
    sb.globalThis = sb;
    vm.runInNewContext(appJs, sb);
    const cap = body._foundCap || (function findCap(n) {
      if (n.id === 'ag-usage-monitor-capsule') return n;
      for (const c of n.children || []) { const r = findCap(c); if (r) return r; }
      return null;
    })(body);
    return { ov: mockWin.__AGUsageMonitorOverlay, cap };
  }

  // 1. Fixed fallback without native anchor: macOS uses 12px right inset vs Windows 144px window-controls reserve
  const macFixed = runOverlayForPlatform('darwin');
  const winFixed = runOverlayForPlatform('win32');
  try {
    assert.equal(macFixed.cap.getAttribute('data-os'), 'mac');
    assert.equal(macFixed.cap.style.right, '12px');
    assert.equal(winFixed.cap.getAttribute('data-os'), 'default');
    assert.equal(winFixed.cap.style.right, '144px');
  } finally {
    macFixed.ov.dispose();
    winFixed.ov.dispose();
  }

  // 2. Fixed fallback with native top-right button at x=1230 on 1280px viewport: macOS hugs button at 56px instead of jumping to 144px
  const macAnchored = runOverlayForPlatform('darwin', { auxLeft: 1230, winWidth: 1280 });
  try {
    assert.equal(macAnchored.cap.style.right, '56px');
  } finally {
    macAnchored.ov.dispose();
  }

  // 3. Flow titlebar narrow window (668px for 4-slot layout): macOS 80px traffic-light reserve retains 'wide' capsule while Windows 168px reserve collapses
  const macNarrowFlow = runOverlayForPlatform('darwin', { withTitlebar: true, winWidth: 668 });
  const winNarrowFlow = runOverlayForPlatform('win32', { withTitlebar: true, winWidth: 668 });
  try {
    assert.equal(macNarrowFlow.cap.getAttribute('data-layout'), 'wide');
    assert.notEqual(winNarrowFlow.cap.getAttribute('data-layout'), 'wide');
  } finally {
    macNarrowFlow.ov.dispose();
    winNarrowFlow.ov.dispose();
  }
});

test('Issue #26: Antigravity Desktop 2.33.0+ automatic shortcut/launcher provisioning, out-of-job host relaunch, and global/settings BridgeStatusNotice UI', async () => {
  // 1. Fresh IDE argv.json remains strict-JSON parseable
  const fresh = ensureRemoteDebuggingInArgvText('');
  assert.deepEqual(JSON.parse(fresh.text), { 'remote-debugging-port': '0' });

  // 2. Argument and Linux .desktop patchers & non-destructive rollback
  const addedEmpty = ensureRemoteDebugFlagInArgs('', { enabled: true });
  assert.equal(addedEmpty.changed, true);
  assert.equal(addedEmpty.args, '--remote-debugging-port=0');

  const preservedCustom = ensureRemoteDebugFlagInArgs('--foo --remote-debugging-port=9229', {
    enabled: true,
  });
  assert.equal(preservedCustom.changed, false);
  assert.equal(preservedCustom.alreadyConfigured, true);

  const preservedCustomOnDisable = ensureRemoteDebugFlagInArgs(
    '--foo --remote-debugging-port=9229',
    { enabled: false }
  );
  assert.equal(preservedCustomOnDisable.changed, false);
  assert.equal(preservedCustomOnDisable.configured, true);

  const strippedManaged = ensureRemoteDebugFlagInArgs('--hidden --remote-debugging-port=0 --bar', {
    enabled: false,
  });
  assert.equal(strippedManaged.changed, true);
  assert.equal(strippedManaged.removed, true);
  assert.equal(strippedManaged.args, '--hidden --bar');

  assert.equal(
    resolveWindowsPowerShellExecutable(
      { SystemRoot: 'D:\\WinSys' },
      (p) => p === 'D:\\WinSys\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    ),
    'D:\\WinSys\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  );
  assert.equal(
    resolveWindowsPowerShellExecutable({ SystemRoot: 'D:\\Missing' }, () => false),
    'powershell.exe'
  );

  const provisionScript = fs.readFileSync(new URL('../backend/windows-shortcut-provision.ps1', import.meta.url), 'utf8');
  const elevatedScript = buildWindowsRelaunchInnerScript('C:\\App\\Antigravity.exe');
  for (const script of [provisionScript, elevatedScript]) {
    assert.match(script, /SetValue\(\$valName, \$nextVal, \$wk\.GetValueKind\(\$valName\)\)/);
    assert.match(script, /SetValue\('', \$nextOpen, \$\w+\.GetValueKind\(''\)\)/);
    assert.doesNotMatch(script, /SetValue\([^\n]*RegistryValueKind\]::String/);
  }

  // Zero-subprocess binary .lnk inspection & non-recursive folder boundary verification
  const makeFakeLnkBuf = (targetPath, argsStr = '') =>
    Buffer.concat([
      Buffer.alloc(76, 0x4c),
      Buffer.from(`${targetPath}\0${argsStr}\0`, 'utf16le'),
    ]);
  assert.deepEqual(
    inspectWindowsLnkBuffer(
      makeFakeLnkBuf('C:\\App\\Antigravity.exe', '--remote-debugging-port=0')
    ),
    { matched: true, hasDebugPort: true }
  );
  assert.deepEqual(
    inspectWindowsLnkBuffer(makeFakeLnkBuf('C:\\App\\Antigravity IDE.exe', '')),
    { matched: false, hasDebugPort: false }
  );

  const visitedDirs = [];
  const fakeDesktopDir = 'C:\\Users\\Dev\\Desktop';
  const fakeRedirectedDesktopDir = 'D:\\LocalizedDesktop';
  const fakeProgramsDir = 'C:\\Users\\Dev\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs';
  const fakeAgySubDir = `${fakeProgramsDir}\\Antigravity`;
  const fakeGoogleSubDir = `${fakeProgramsDir}\\Google`;
  const fastProbeRes = probeWindowsShortcutsFast({
    env: {
      USERPROFILE: 'C:\\Users\\Dev',
      APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming',
      PUBLIC: 'C:\\Users\\Public',
      ProgramData: 'C:\\ProgramData',
    },
    homeDir: 'C:\\Users\\Dev',
    extraDirs: [fakeRedirectedDesktopDir],
    fsOps: {
      readdirFn: (dir) => {
        visitedDirs.push(dir);
        if (dir === fakeDesktopDir) {
          return [
            { name: 'Antigravity.lnk', isFile: () => true, isDirectory: () => false },
            { name: 'huge-repo-with-node_modules', isFile: () => false, isDirectory: () => true },
          ];
        }
        if (dir === fakeRedirectedDesktopDir) {
          return [{ name: 'Antigravity-Redir.lnk', isFile: () => true, isDirectory: () => false }];
        }
        if (dir === fakeProgramsDir) {
          return [
            { name: 'Visual Studio 2022', isFile: () => false, isDirectory: () => true },
            { name: 'Antigravity', isFile: () => false, isDirectory: () => true },
            { name: 'Google', isFile: () => false, isDirectory: () => true },
          ];
        }
        if (dir === fakeAgySubDir) {
          return [{ name: 'Antigravity IDE.lnk', isFile: () => true, isDirectory: () => false }];
        }
        if (dir === fakeGoogleSubDir) {
          return [{ name: 'Antigravity-Google.lnk', isFile: () => true, isDirectory: () => false }];
        }
        return [];
      },
      statFn: () => ({ size: 512 }),
      readFn: (p) =>
        p.endsWith('Antigravity IDE.lnk')
          ? makeFakeLnkBuf('C:\\App\\Antigravity IDE.exe', '')
          : makeFakeLnkBuf('C:\\App\\Antigravity.exe', '--remote-debugging-port=0'),
    },
  });
  assert.equal(fastProbeRes.allConfigured, true);
  assert.equal(fastProbeRes.configuredPaths.length, 3);
  assert.ok(fastProbeRes.configuredPaths.some((p) => p.includes('Antigravity-Redir.lnk')));
  assert.ok(fastProbeRes.configuredPaths.some((p) => p.includes('Antigravity-Google.lnk')));
  assert.equal(
    visitedDirs.some((d) => d.includes('huge-repo') || d.includes('Visual Studio')),
    false,
    'Never recurses into Desktop subfolders or unrelated Start Menu vendor folders'
  );

  const linuxDesktopRaw = [
    '[Desktop Entry]',
    'Name=Antigravity',
    'Exec=/opt/Antigravity/antigravity %U',
    'Type=Application',
    '',
  ].join('\n');
  const linuxPatched = patchLinuxDesktopEntryText(linuxDesktopRaw, { enabled: true });
  assert.equal(linuxPatched.matched, true);
  assert.equal(linuxPatched.changed, true);
  assert.match(linuxPatched.text, /Exec=\/opt\/Antigravity\/antigravity --remote-debugging-port=0 %U/);
  const linuxReverted = patchLinuxDesktopEntryText(linuxPatched.text, { enabled: false });
  assert.equal(linuxReverted.changed, true);
  assert.equal(linuxReverted.text, linuxDesktopRaw);

  const linuxAppImageRaw = [
    '[Desktop Entry]',
    'Name=Antigravity',
    'Exec=env DESKTOPINTEGRATION=false "/home/alice/Apps/Antigravity-2.33.0-x86_64.AppImage" %U',
    'Type=Application',
    '',
  ].join('\n');
  const linuxAppImagePatched = patchLinuxDesktopEntryText(linuxAppImageRaw, { enabled: true });
  assert.equal(linuxAppImagePatched.matched, true);
  assert.equal(linuxAppImagePatched.changed, true);
  assert.match(
    linuxAppImagePatched.text,
    /Exec=env DESKTOPINTEGRATION=false "\/home\/alice\/Apps\/Antigravity-2\.33\.0-x86_64\.AppImage" --remote-debugging-port=0 %U/
  );
  assert.equal(
    patchLinuxDesktopEntryText(linuxAppImagePatched.text, { enabled: false }).text,
    linuxAppImageRaw
  );
  assert.equal(
    patchLinuxDesktopEntryText('Exec=env FOO=1 /opt/antigravity-ide/antigravity-ide %F', {
      enabled: true,
    }).matched,
    false
  );
  const linuxGoogleDashRaw = 'Exec=env -u BAD_VAR /usr/bin/google-antigravity -- %U';
  const linuxGoogleDashPatched = patchLinuxDesktopEntryText(linuxGoogleDashRaw, { enabled: true });
  assert.equal(linuxGoogleDashPatched.matched, true);
  assert.equal(
    linuxGoogleDashPatched.text,
    'Exec=env -u BAD_VAR /usr/bin/google-antigravity --remote-debugging-port=0 -- %U'
  );

  const resolvedLinuxAppImage = resolveDesktopHostExecutable({
    env: {
      APPIMAGE: '/home/alice/Apps/Antigravity-2.33.0.AppImage',
      ANTIGRAVITY_AGENTAPI_EXE: '/tmp/.mount_Antigr123/resources/bin/language_server_linux_x64',
    },
    platform: 'linux',
    homeDir: '/home/alice',
    existsFn: (p) => p === '/home/alice/Apps/Antigravity-2.33.0.AppImage',
  });
  assert.equal(resolvedLinuxAppImage.found, true);
  assert.equal(resolvedLinuxAppImage.executablePath, '/home/alice/Apps/Antigravity-2.33.0.AppImage');

  // 3. Host executable resolution from ANTIGRAVITY_AGENTAPI_EXE & clean relaunch env sanitization
  const resolvedWinHost = resolveDesktopHostExecutable({
    env: {
      ANTIGRAVITY_AGENTAPI_EXE:
        'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server_windows_x64.exe',
    },
    platform: 'win32',
    homeDir: 'C:\\Users\\Administrator',
    existsFn: (p) =>
      p.replace(/\//g, '\\') ===
      'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
  });
  assert.equal(resolvedWinHost.found, true);
  assert.equal(resolvedWinHost.kind, 'desktop');
  assert.equal(
    resolvedWinHost.executablePath.replace(/\//g, '\\'),
    'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe'
  );

  const resolvedMacHost = resolveDesktopHostExecutable({
    env: {
      ANTIGRAVITY_AGENTAPI_EXE:
        '/Applications/Antigravity.app/Contents/Resources/bin/language_server_darwin_arm64',
    },
    platform: 'darwin',
    homeDir: '/Users/dev',
    existsFn: (p) =>
      p === '/Applications/Antigravity.app' ||
      p === '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
  });
  assert.equal(resolvedMacHost.found, true);
  assert.equal(resolvedMacHost.appBundlePath, '/Applications/Antigravity.app');

  const sanitizedEnv = buildSanitizedDesktopRelaunchEnv({
    PATH: '/tmp/.mount_Antigr123/usr/bin:/usr/local/bin:/usr/bin',
    LD_LIBRARY_PATH: '/tmp/.mount_Antigr123/usr/lib:/usr/lib/x86_64-linux-gnu',
    USERPROFILE: 'C:\\Users\\Administrator',
    ANTIGRAVITY_LS_ADDRESS: 'localhost:13088',
    ANTIGRAVITY_CSRF_TOKEN: 'secret',
    CHROME_DEVTOOLS_MCP_JS: 'C:\\foo.js',
    USAGE_MONITOR_HOST_PPID: '123',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    APPIMAGE: '/home/alice/Antigravity.AppImage',
    APPDIR: '/tmp/.mount_Antigr123',
    OWD: '/home/alice',
    ARGV0: '/home/alice/Antigravity.AppImage',
    APPIMAGE_EXTRACT_AND_RUN: '1',
  });
  assert.deepEqual(sanitizedEnv, {
    PATH: '/usr/local/bin:/usr/bin',
    LD_LIBRARY_PATH: '/usr/lib/x86_64-linux-gnu',
    USERPROFILE: 'C:\\Users\\Administrator',
  });
  assert.equal(
    buildSanitizedDesktopRelaunchEnv({ LD_LIBRARY_PATH: '/tmp/.mount_Only/lib' }).LD_LIBRARY_PATH,
    undefined,
    'Omits LD_LIBRARY_PATH completely when only AppImage mount entries were present'
  );

  // 4. Linux .desktop provisioning on real temp dir + Windows shortcut provisioning + stale DevToolsActivePort (cdp_unreachable) + relaunch dispatch
  const simTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-233-auto-'));
  const homeDir = path.join(simTmp, 'home');
  const roamingDir = path.join(homeDir, 'AppData', 'Roaming');
  const localDir = path.join(homeDir, 'AppData', 'Local');
  const desktopRoamingDir = path.join(roamingDir, 'Antigravity');
  const fakeExe = path.join(localDir, 'Programs', 'Antigravity', 'Antigravity.exe');
  const leaseFile = path.join(simTmp, 'window-bridge-lease.json');
  fs.mkdirSync(desktopRoamingDir, { recursive: true });
  fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
  fs.writeFileSync(fakeExe, '', 'utf8');

  // Simulate stale DevToolsActivePort left behind by 2.32.x pointing to a closed port
  const stalePortServer = http.createServer();
  await new Promise((r) => stalePortServer.listen(0, '127.0.0.1', r));
  const deadPort = stalePortServer.address().port;
  await new Promise((r) => stalePortServer.close(r));
  const stalePortFile = path.join(desktopRoamingDir, 'DevToolsActivePort');
  fs.writeFileSync(stalePortFile, `${deadPort}\n/devtools/browser/stale-232\n`, 'utf8');

  const simEnv = {
    PATH: 'C:\\Windows\\System32',
    APPDATA: roamingDir,
    LOCALAPPDATA: localDir,
    ANTIGRAVITY_AGENTAPI_EXE: path.join(
      localDir,
      'Programs',
      'Antigravity',
      'resources',
      'bin',
      'language_server_windows_x64.exe'
    ),
    ANTIGRAVITY_LS_ADDRESS: 'localhost:13088',
  };

  try {
    // Verify Linux XDG .desktop copy + autostart provisioning in isolated temp home
    const linuxDataHome = path.join(simTmp, 'xdg-data');
    const linuxCfgHome = path.join(simTmp, 'xdg-config');
    const linuxAutostart = path.join(linuxCfgHome, 'autostart', 'antigravity.desktop');
    fs.mkdirSync(path.dirname(linuxAutostart), { recursive: true });
    fs.writeFileSync(linuxAutostart, linuxDesktopRaw, 'utf8');
    const sysDesktopPath = '/usr/share/applications/antigravity.desktop';
    const linuxProv = await ensureDesktopLaunchEntriesConfigured({
      enabled: true,
      env: { XDG_DATA_HOME: linuxDataHome, XDG_CONFIG_HOME: linuxCfgHome },
      platform: 'linux',
      homeDir,
      allowInTest: true,
      fsOps: {
        existsFn: (p) => (p === sysDesktopPath ? true : fs.existsSync(p)),
        readFn: (p, enc) => (p === sysDesktopPath ? linuxDesktopRaw : fs.readFileSync(p, enc)),
        writeFn: fs.writeFileSync,
        mkdirFn: fs.mkdirSync,
        renameFn: fs.renameSync,
        unlinkFn: fs.unlinkSync,
      },
    });
    assert.equal(linuxProv.updated, true);
    assert.equal(linuxProv.configured, true);
    assert.equal(linuxProv.updatedPaths.length, 2);
    assert.match(
      fs.readFileSync(path.join(linuxDataHome, 'applications', 'antigravity.desktop'), 'utf8'),
      /--remote-debugging-port=0 %U/
    );

    // Dynamic Linux .desktop discovery: vendor/AppImageLauncher/capitalized filenames across user, system, XDG_DATA_DIRS, and autostart
    const linuxDynData = path.join(simTmp, 'xdg-data-dyn');
    const linuxDynCfg = path.join(simTmp, 'xdg-cfg-dyn');
    const linuxSysVendor = path.join(simTmp, 'sys-vendor-share');
    const appImageDesktop = path.join(
      linuxDynData,
      'applications',
      'appimagekit_1a2b3c-Antigravity.desktop'
    );
    const vendorSysDesktop = path.join(linuxSysVendor, 'applications', 'google-antigravity.desktop');
    const unrelatedSysDesktop = path.join(linuxSysVendor, 'applications', 'firefox.desktop');
    const capAutostart = path.join(linuxDynCfg, 'autostart', 'Antigravity.desktop');
    fs.mkdirSync(path.dirname(appImageDesktop), { recursive: true });
    fs.mkdirSync(path.dirname(vendorSysDesktop), { recursive: true });
    fs.mkdirSync(path.dirname(capAutostart), { recursive: true });
    fs.writeFileSync(appImageDesktop, linuxAppImageRaw, 'utf8');
    fs.writeFileSync(
      vendorSysDesktop,
      '[Desktop Entry]\nName=Antigravity\nExec=/usr/bin/google-antigravity %U\nType=Application\n',
      'utf8'
    );
    fs.writeFileSync(unrelatedSysDesktop, '[Desktop Entry]\nName=Firefox\nExec=firefox %u\n', 'utf8');
    fs.writeFileSync(capAutostart, linuxDesktopRaw, 'utf8');
    const linuxDynProv = await ensureDesktopLaunchEntriesConfigured({
      enabled: true,
      env: {
        XDG_DATA_HOME: linuxDynData,
        XDG_CONFIG_HOME: linuxDynCfg,
        XDG_DATA_DIRS: linuxSysVendor,
      },
      platform: 'linux',
      homeDir,
      allowInTest: true,
      fsOps: {
        existsFn: fs.existsSync,
        readFn: fs.readFileSync,
        writeFn: fs.writeFileSync,
        mkdirFn: fs.mkdirSync,
        renameFn: fs.renameSync,
        unlinkFn: fs.unlinkSync,
        readdirFn: fs.readdirSync,
        statFn: fs.statSync,
      },
    });
    assert.equal(linuxDynProv.updated, true);
    assert.equal(linuxDynProv.updatedPaths.length, 3);
    assert.match(fs.readFileSync(appImageDesktop, 'utf8'), /--remote-debugging-port=0 %U/);
    assert.match(
      fs.readFileSync(path.join(linuxDynData, 'applications', 'google-antigravity.desktop'), 'utf8'),
      /google-antigravity --remote-debugging-port=0 %U/
    );
    assert.match(fs.readFileSync(capAutostart, 'utf8'), /--remote-debugging-port=0 %U/);
    assert.equal(fs.existsSync(path.join(linuxDynData, 'applications', 'firefox.desktop')), false);

    // Verify Windows PowerShell provisioning covers HKLM Run/WOW6432Node/Classes + caches discoveredDirs for subsequent fastCheckIfActive
    let capturedWinProvPs = '';
    const redirHome = 'C:\\Users\\RedirUser';
    const redirDesktop = 'D:\\RedirectedDesktop';
    await ensureDesktopLaunchEntriesConfigured({
      enabled: true,
      env: { USERPROFILE: redirHome },
      platform: 'win32',
      homeDir: redirHome,
      allowInTest: true,
      execFileFn: async (_f, args) => {
        capturedWinProvPs = args[args.length - 1];
        return JSON.stringify({
          ok: true,
          updatedPaths: [`${redirDesktop}\\Antigravity.lnk`],
          configuredPaths: [`${redirDesktop}\\Antigravity.lnk`],
          readOnlyPaths: [],
          discoveredDirs: [redirDesktop],
        });
      },
    });
    assert.match(capturedWinProvPs, /LocalMachine/);
    assert.match(capturedWinProvPs, /WOW6432Node/);
    assert.match(capturedWinProvPs, /HKLM:Run:/);
    assert.match(capturedWinProvPs, /HKLM:Class:/);
    const fastCachedRes = await ensureDesktopLaunchEntriesConfigured({
      enabled: true,
      fastCheckIfActive: true,
      env: { USERPROFILE: redirHome, APPDATA: '', PUBLIC: '', ProgramData: '' },
      platform: 'win32',
      homeDir: redirHome,
      allowInTest: true,
      fsOps: {
        readdirFn: (dir) =>
          dir === redirDesktop
            ? [{ name: 'Antigravity.lnk', isFile: () => true, isDirectory: () => false }]
            : [],
        statFn: () => ({ size: 512 }),
        readFn: () => makeFakeLnkBuf('C:\\App\\Antigravity.exe', '--remote-debugging-port=0'),
      },
    });
    assert.equal(fastCachedRes.fastPath, true);
    assert.equal(fastCachedRes.allConfigured ?? fastCachedRes.configured, true);
    assert.ok(fastCachedRes.configuredPaths.some((p) => p.includes('RedirectedDesktop')));

    // Verify Windows shortcut auto-provisioning + read-only public shortcut tracking + periodic recheck + clean rollback
    const winPsCalls = [];
    let simulateReadOnlyPublicDesktop = false;
    const mockWinExec = async (file, args, opts) => {
      winPsCalls.push({ file, args, env: opts?.env });
      const enabledFlag = opts?.env?.AGY_LAUNCH_ENABLED === '1';
      return JSON.stringify({
        ok: true,
        updatedPaths: enabledFlag
          ? ['C:\\Users\\Admin\\Desktop\\Antigravity.lnk', 'C:\\TaskBar\\Antigravity.lnk']
          : ['C:\\Users\\Admin\\Desktop\\Antigravity.lnk'],
        configuredPaths: enabledFlag
          ? ['C:\\Users\\Admin\\Desktop\\Antigravity.lnk', 'C:\\TaskBar\\Antigravity.lnk']
          : [],
        readOnlyPaths:
          enabledFlag && simulateReadOnlyPublicDesktop
            ? ['C:\\Users\\Public\\Desktop\\Antigravity.lnk']
            : [],
      });
    };

    let currentMountSettings = {
      windowMountMode: 'dual',
      enableWindowOverlay: true,
    };
    const ctrlWin = createWindowBridgeController({
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      readAssetFn: async () => '',
      getSettingsFn: () => currentMountSettings,
      getBundleVersionFn: () => '201',
      env: simEnv,
      platform: 'win32',
      homeDir,
      leaseFilePath: leaseFile,
      autoConfigureIdeArgv: true,
      launcherRecheckIntervalMs: 25,
      launcherExecFileFn: mockWinExec,
      allowDesktopLauncherInTest: true,
    });

    const syncRes = await ctrlWin.syncAllWindows();
    assert.equal(syncRes.reason, 'cdp_unreachable', 'Stale 2.32.x port surfaces cdp_unreachable');
    const stWin = ctrlWin.getBridgeStatus();
    assert.equal(stWin.state, 'cdp_unreachable');
    assert.equal(stWin.argvUpdatedThisBoot, true);
    assert.equal(stWin.launcherConfigured, true);
    assert.equal(stWin.hasReadOnlyShortcuts, false);
    assert.equal(stWin.canRelaunch, true);
    assert.equal(winPsCalls.length, 1);
    assert.equal(winPsCalls[0].env.AGY_LAUNCH_ENABLED, '1');

    // Periodic re-check after cooldown detects NSIS installer-wiped or read-only public shortcuts
    simulateReadOnlyPublicDesktop = true;
    await new Promise((r) => setTimeout(r, 35));
    await ctrlWin.syncAllWindows();
    assert.equal(winPsCalls.length, 2, 'Re-provisions automatically once cooldown interval elapses');
    assert.equal(ctrlWin.getBridgeStatus().hasReadOnlyShortcuts, true);

    // Disabling overlay (Sidebar Only) cleanly triggers shortcut flag rollback
    currentMountSettings = {
      windowMountMode: 'sidebar',
      enableWindowOverlay: false,
    };
    await ctrlWin.notifySettingChanged(false);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(winPsCalls.length, 3);
    assert.equal(winPsCalls[2].env.AGY_LAUNCH_ENABLED, '0');
    assert.equal(ctrlWin.getBridgeStatus().hasReadOnlyShortcuts, false);
    await ctrlWin.stop();

    // Verify Windows out-of-job Shell.Application relaunch payload (.ps1 file with UTF-8 BOM) & macOS open -a relaunch
    let capturedRelaunchEnv = null;
    let capturedRelaunchArgs = null;
    const relaunchWinRes = await triggerDesktopHostRelaunch({
      env: { ...simEnv, TEMP: simTmp },
      platform: 'win32',
      homeDir,
      stalePortFiles: [stalePortFile],
      allowInTest: true,
      execFileFn: async (_file, args, opts) => {
        capturedRelaunchArgs = args;
        capturedRelaunchEnv = opts?.env;
        return '{"ok":true,"method":"shell_application"}';
      },
    });
    assert.equal(relaunchWinRes.ok, true);
    assert.equal(relaunchWinRes.relaunching, true);
    assert.equal(capturedRelaunchArgs.includes('-Sta'), true, 'Forces STA for Shell.Application COM');
    assert.match(
      capturedRelaunchArgs[capturedRelaunchArgs.length - 1],
      /-HostElevated /,
      'Passes -HostElevated via CLI arg so WMI/Shell.Application preserve elevation state'
    );
    assert.equal(capturedRelaunchEnv.ANTIGRAVITY_LS_ADDRESS, undefined, 'Strips host LS env');
    assert.equal(fs.existsSync(capturedRelaunchEnv.AGY_RELAUNCH_PS1), true);
    const writtenPs1 = fs.readFileSync(capturedRelaunchEnv.AGY_RELAUNCH_PS1, 'utf8');
    assert.equal(writtenPs1.startsWith('\uFEFF'), true, 'Writes UTF-8 BOM for Windows PowerShell 5.1');
    assert.match(writtenPs1, /^[\uFEFF]?param\(\[string\]\$HostElevated = '0'\)/);
    assert.match(writtenPs1, /--remote-debugging-port=0/);
    assert.ok(writtenPs1.includes(stalePortFile));

    // Verify dynamic running-process path discovery when installed on custom non-default drive (e.g. D:\Apps\Antigravity)
    const customDriveRes = await triggerDesktopHostRelaunch({
      env: { TEMP: simTmp },
      platform: 'win32',
      homeDir: path.join(simTmp, 'empty-home'),
      allowInTest: true,
      existsFn: () => false,
      execFileFn: async (_file, args) => {
        const cmdStr = args.join(' ');
        if (cmdStr.includes('Get-Process')) {
          return JSON.stringify({ path: 'D:\\Apps\\Antigravity\\Antigravity.exe', name: 'Antigravity' });
        }
        return '{"ok":true,"method":"shell_application"}';
      },
    });
    assert.equal(customDriveRes.ok, true);
    assert.equal(customDriveRes.executablePath, 'D:\\Apps\\Antigravity\\Antigravity.exe');

    let macSpawnArgs = null;
    const relaunchMacRes = await triggerDesktopHostRelaunch({
      env: {
        PATH: '/usr/bin:/bin',
        ANTIGRAVITY_AGENTAPI_EXE:
          '/Applications/Antigravity.app/Contents/Resources/bin/language_server_darwin_arm64',
      },
      platform: 'darwin',
      homeDir: '/Users/dev',
      stalePortFiles: ['/Users/dev/Library/Application Support/Antigravity/DevToolsActivePort'],
      allowInTest: true,
      existsFn: (p) => p === '/Applications/Antigravity.app',
      spawnFn: async (file, args, opts) => {
        macSpawnArgs = { file, args, env: opts?.env };
        return { pid: 4321 };
      },
    });
    assert.equal(relaunchMacRes.ok, true);
    assert.equal(macSpawnArgs.env.AGY_RELAUNCH_APP, '/Applications/Antigravity.app');
    assert.equal(macSpawnArgs.env.AGY_APP_NAME, 'Antigravity');
    assert.match(macSpawnArgs.args[1], /if osascript .* then .* pgrep -ax "\$AGY_APP_NAME".* fi/);
    assert.match(macSpawnArgs.args[1], /pkill -TERM -ax "\$AGY_APP_NAME"/);
    assert.match(macSpawnArgs.args[1], /pkill -KILL -ax "\$AGY_APP_NAME"/);
    assert.match(macSpawnArgs.args[1], /open -a "\$AGY_RELAUNCH_APP" --args --remote-debugging-port=0/);

    // macOS TCC-blocked osascript falls back to ps -axo comm= and derives custom .app name
    let macPsFallbackSpawn = null;
    const relaunchMacPsRes = await triggerDesktopHostRelaunch({
      env: { PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      homeDir: '/Users/dev',
      allowInTest: true,
      existsFn: () => false,
      execFileFn: async (file) => {
        if (file === 'osascript') throw new Error('Not authorized to send Apple events (-1743)');
        if (file === 'ps') {
          return '/Users/dev/Apps/Antigravity Beta.app/Contents/MacOS/Antigravity Beta\n';
        }
        return '';
      },
      spawnFn: async (file, args, opts) => {
        macPsFallbackSpawn = { file, args, env: opts?.env };
        return { pid: 4322 };
      },
    });
    assert.equal(relaunchMacPsRes.ok, true);
    assert.equal(macPsFallbackSpawn.env.AGY_RELAUNCH_APP, '/Users/dev/Apps/Antigravity Beta.app');
    assert.equal(macPsFallbackSpawn.env.AGY_APP_NAME, 'Antigravity Beta');

    // Verify Linux /proc dynamic AppImage discovery, 15-char comm truncation, and SIGKILL fallback
    let linuxSpawnArgs = null;
    const relaunchLinuxRes = await triggerDesktopHostRelaunch({
      env: {
        PATH: '/tmp/.mount_Ag/bin:/usr/bin:/bin',
        APPIMAGE: '/home/alice/Apps/Antigravity-2.33.0.AppImage',
        LD_LIBRARY_PATH: '/tmp/.mount_Ag/lib',
      },
      platform: 'linux',
      homeDir: '/home/alice',
      stalePortFiles: ['/home/alice/.config/Antigravity/DevToolsActivePort'],
      allowInTest: true,
      existsFn: () => false,
      execFileFn: async () => '/home/alice/Apps/Antigravity-2.33.0.AppImage\n',
      spawnFn: async (file, args, opts) => {
        linuxSpawnArgs = { file, args, env: opts?.env };
        return { pid: 5678 };
      },
    });
    assert.equal(relaunchLinuxRes.ok, true);
    assert.equal(linuxSpawnArgs.env.AGY_RELAUNCH_EXE, '/home/alice/Apps/Antigravity-2.33.0.AppImage');
    assert.equal(linuxSpawnArgs.env.AGY_PROC_COMM, 'Antigravity-2.3');
    assert.equal(linuxSpawnArgs.env.APPIMAGE, undefined, 'Strips APPIMAGE from relaunch env');
    assert.equal(linuxSpawnArgs.env.LD_LIBRARY_PATH, undefined, 'Strips mount LD_LIBRARY_PATH');
    assert.match(linuxSpawnArgs.args[1], /for pn in "\$AGY_PROC_NAME" antigravity Antigravity "\$AGY_PROC_COMM"/);
    assert.match(linuxSpawnArgs.args[1], /pkill -KILL -u "\$uid" -x "\$pn"/);

    // Explicit ANTIGRAVITY_DEVTOOLS_PORT fallback, HKLM UAC patching, single-quoted UAC script safety & de-elevation
    const innerScriptCheck = buildWindowsRelaunchInnerScript(fakeExe, [stalePortFile], 'desktop', {
      readOnlyShortcutPaths: [
        'C:\\Users\\Public\\Desktop\\Antigravity.lnk',
        'HKLM:Run:Software\\Microsoft\\Windows\\CurrentVersion\\Run|Antigravity',
        'HKLM:Class:Software\\Classes\\antigravity\\shell\\open\\command',
      ],
      psExePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    });
    assert.match(innerScriptCheck, /CloseMainWindow/);
    assert.match(innerScriptCheck, /Stop-Process/);
    assert.match(innerScriptCheck, /-Verb RunAs/);
    assert.match(innerScriptCheck, /C:\\Users\\Public\\Desktop\\Antigravity\.lnk/);
    assert.match(innerScriptCheck, /HKLM:Run:/);
    assert.match(innerScriptCheck, /HKLM:Class:/);
    assert.match(innerScriptCheck, /'\$ws = \$null'/);
    assert.match(innerScriptCheck, /'\$mySid = \(Get-Process -Id \$PID\)\.SessionId'/);
    assert.match(innerScriptCheck, /'Remove-Item -LiteralPath \$PSCommandPath -Force -ErrorAction SilentlyContinue'/);
    assert.match(innerScriptCheck, /\$isSelfElevated -and -not \$wasHostElevated/);
  } finally {
    fs.rmSync(simTmp, { recursive: true, force: true });
  }

  // 5. Verify zh-CN / en-US i18n parity & BridgeStatusNotice one-click relaunch + dismiss + copy behavior
  const [
    { I18N_MESSAGES_ZH_CN },
    { I18N_MESSAGES_EN_US },
    { setI18nLanguage },
    { BridgeStatusNotice },
  ] = await Promise.all([
    import('../src/i18n/zh-CN.js'),
    import('../src/i18n/en-US.js'),
    import('../src/i18n/index.js'),
    import('../src/components/settings/BridgeStatusNotice.js'),
  ]);

  assert.deepEqual(
    Object.keys(I18N_MESSAGES_ZH_CN).sort(),
    Object.keys(I18N_MESSAGES_EN_US).sort()
  );

  const { document: mockDoc } = createMockDom();
  const prevDoc = globalThis.document;
  const prevNav = globalThis.navigator;
  const prevFetch = globalThis.fetch;
  let copiedClipboardText = '';
  const fetchedUrls = [];
  globalThis.document = mockDoc;
  globalThis.fetch = async (url, opts) => {
    fetchedUrls.push({ url: String(url), method: opts?.method || 'GET' });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, relaunching: true }),
      text: async () => JSON.stringify({ ok: true, relaunching: true }),
    };
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: async (txt) => {
          copiedClipboardText = txt;
        },
      },
    },
    configurable: true,
  });

  try {
    setI18nLanguage('zh-CN');
    const globalBanner = BridgeStatusNotice({ dismissible: true });
    assert.equal(globalBanner.el.hasAttribute('hidden'), true, 'Hidden before bridge status arrives');

    // Click copy button when macOS signature notice renders
    globalBanner.refs.update({
      visible: true,
      windowBridge: {
        state: 'no_devtools_port',
        argvUpdatedThisBoot: false,
        argvConfigured: false,
        launcherConfigured: false,
        hasReadOnlyShortcuts: false,
        canRelaunch: true,
      },
      hostPlatform: 'darwin',
    });
    assert.equal(globalBanner.el.hasAttribute('hidden'), false);
    assert.match(globalBanner.el.textContent, /macOS 应用签名限制/);
    globalBanner.refs.copyBtnEl.dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(copiedClipboardText, '--remote-debugging-port=0');
    assert.match(globalBanner.refs.copyBtnEl.textContent, /已复制/);

    // Dismissible global banner hides on dismiss click and resets once state becomes 'active'
    globalBanner.refs.update({
      visible: true,
      windowBridge: {
        state: 'no_devtools_port',
        launcherConfigured: true,
        hasReadOnlyShortcuts: true,
        canRelaunch: true,
      },
      hostPlatform: 'win32',
    });
    assert.equal(globalBanner.el.hasAttribute('hidden'), false);
    assert.match(globalBanner.refs.relaunchBtnEl.textContent, /授权修补并立即重启/);
    globalBanner.refs.dismissBtnEl.dispatchEvent({ type: 'click' });
    assert.equal(globalBanner.el.hasAttribute('hidden'), true);
    globalBanner.refs.update({
      visible: true,
      windowBridge: { state: 'active', launcherConfigured: true, canRelaunch: true },
      hostPlatform: 'win32',
    });
    globalBanner.refs.update({
      visible: true,
      windowBridge: { state: 'no_devtools_port', launcherConfigured: true, canRelaunch: true },
      hostPlatform: 'win32',
    });
    assert.equal(globalBanner.el.hasAttribute('hidden'), false, 'Re-armed after active cycle');

    // English localization check across read-only shortcut state (before triggering relaunch)
    setI18nLanguage('en-US');
    globalBanner.refs.update({
      visible: true,
      windowBridge: {
        state: 'no_devtools_port',
        launcherConfigured: true,
        hasReadOnlyShortcuts: true,
        canRelaunch: true,
      },
      hostPlatform: 'win32',
    });
    assert.match(globalBanner.refs.relaunchBtnEl.textContent, /Authorize & Relaunch/);

    // Click relaunch button -> POST /api/bridge/relaunch & updates label
    globalBanner.refs.relaunchBtnEl.dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      fetchedUrls.some((u) => u.url.endsWith('/api/bridge/relaunch') && u.method === 'POST'),
      true
    );
    assert.match(globalBanner.refs.relaunchBtnEl.textContent, /Relaunching Host/);

    globalBanner.destroy();
  } finally {
    setI18nLanguage('zh-CN');
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
    Object.defineProperty(globalThis, 'navigator', {
      value: prevNav,
      configurable: true,
    });
  }
});

test('Issue #35: topbar capsule and hover HUD lock to main agent by default, toggle cleanly to follow-active, and preserve manual main selection', async () => {
  const appJs = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const rootUuid = '11111111-2222-3333-4444-555555555555';
  const subUuid = 'sub-worker-5';

  const { document: mockDocument, body, makeElement } = createMockDom({
    defaultRect: { left: 900, right: 1080, top: 6, bottom: 32, width: 180, height: 26 },
  });
  const titlebar = makeElement('div');
  titlebar.className = 'flex items-center @container/titlebar';
  const titleRight = makeElement('div');
  titleRight.className = 'flex items-center gap-1';
  titlebar.appendChild(titleRight);
  body.appendChild(titlebar);

  const mockSettings = {
    language: 'zh-CN',
    themeAccent: 'host',
    fontScale: 'md',
    modernUi: true,
    windowMountMode: 'dual',
    enableWindowOverlay: true,
    showTopbarMultiSession: true,
    contextAgentMode: 'main',
    topbarCapsuleSlots: ['tps', 'ttft', 'context'],
    hoverModules: ['metrics', 'context'],
    overviewModules: ['metrics', 'context'],
    overviewMetrics: ['tps', 'ttft', 'avg_tps', 'step_cost'],
    stepTableColumns: ['time', 'model', 'tps', 'ttft', 'cache', 'cost'],
  };

  const mainContext = {
    totalTokens: 113408,
    limitTokens: 256000,
    compactionLimitTokens: 256000,
    usedPct: 44.3,
    messagesTokens: 90000,
    toolResultsTokens: 54000,
    assistantTokens: 22000,
    userInputTokens: 14000,
    systemPromptTokens: 10000,
    systemToolsTokens: 13408,
  };
  const subContext = {
    totalTokens: 163072,
    limitTokens: 256000,
    compactionLimitTokens: 256000,
    usedPct: 63.7,
    messagesTokens: 138000,
    toolResultsTokens: 96000,
    assistantTokens: 30000,
    userInputTokens: 12000,
    systemPromptTokens: 11000,
    systemToolsTokens: 14072,
  };

  const buildPayload = () => ({
    bundleVersion: 'ver-issue35',
    settings: { ...mockSettings },
    quotas: { pools: [] },
    conversations: [
      {
        cascadeId: rootUuid,
        title: 'Main Task With Active Subagent',
        isRunning: true,
        stepCount: 12,
        subagentCount: 1,
        contextUsedPct: 44.3,
      },
    ],
    runningConversations: [],
    activeConversation: {
      cascadeId: rootUuid,
      title: 'Main Task With Active Subagent',
      isRunning: true,
      hasSubagents: true,
      subagentCount: 1,
      stepCount: 12,
      latestTokPerSec: 65,
      avgTokPerSec: 60,
      latestTtftSec: 1.1,
      context: mainContext,
      agents: [
        {
          agentId: 'main',
          cascadeId: rootUuid,
          isMain: true,
          agentKind: 'main',
          index: 0,
          badgeText: '主',
          role: '主代理',
          isRunning: false,
          stepCount: 8,
          latestTokPerSec: 65,
          avgTokPerSec: 60,
          latestTtftSec: 1.1,
          context: mainContext,
          recentSteps: [],
        },
        {
          agentId: subUuid,
          cascadeId: subUuid,
          isMain: false,
          agentKind: 'subagent',
          agentOrdinal: 1,
          index: 1,
          badgeText: '子1',
          shortLabel: '子代理 #1',
          role: 'Subagent Worker',
          isRunning: true,
          stepCount: 4,
          latestTokPerSec: 88,
          avgTokPerSec: 80,
          latestTtftSec: 0.7,
          context: subContext,
          recentSteps: [],
        },
      ],
      aggregated: {
        agentId: 'all',
        isRunning: true,
        stepCount: 12,
        activeAgentId: subUuid,
        activeAgentKind: 'subagent',
        activeAgentOrdinal: 1,
        activeAgentBadge: '子1',
        latestTokPerSec: 88,
        avgTokPerSec: 70,
        latestTtftSec: 0.7,
        context: subContext,
      },
    },
    consumption: { range: '7d', summary: {}, trendSeries: [], topModels: [], topConversations: [] },
  });

  const mockLocation = { pathname: `/c/${rootUuid}`, href: `http://localhost/c/${rootUuid}` };
  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    location: mockLocation,
    document: mockDocument,
    __AGUsageMonitorBridge: { port: 49235, token: 'tok-35', version: 'ver-issue35', platform: 'win32' },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', visibility: 'visible' }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    fetch: async (url, opts = {}) => {
      const urlStr = String(url);
      if (urlStr.includes('/styles.css')) {
        return { ok: true, status: 200, text: async () => stylesCss };
      }
      if (urlStr.includes('/api/settings') && String(opts.method || '').toUpperCase() === 'POST') {
        Object.assign(mockSettings, JSON.parse(opts.body || '{}'));
        return { ok: true, status: 200, json: async () => ({ ok: true, settings: { ...mockSettings } }) };
      }
      return { ok: true, status: 200, json: async () => buildPayload() };
    },
  };
  mockWindow.window = mockWindow;
  mockWindow.globalThis = mockWindow;

  const sandbox = vm.createContext({
    window: mockWindow,
    globalThis: mockWindow,
    document: mockDocument,
    location: mockLocation,
    navigator: {},
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    fetch: mockWindow.fetch,
    console,
  });

  const readVal = (el) => el?.getAttribute?.('data-od-value') || el?.textContent || '';

  vm.runInContext(appJs, sandbox);
  await new Promise((r) => setTimeout(r, 50));

  const ov = mockWindow.__AGUsageMonitorOverlay;
  try {
    assert.ok(ov, 'Overlay initialized');
    const capsuleHost = mockDocument.getElementById('ag-usage-monitor-capsule');
    const portalHost = mockDocument.getElementById('ag-usage-monitor-portal');
    const capsuleBtn = capsuleHost.shadowRoot.querySelector('.wm-capsule-btn');
    const ctxPctEl = capsuleHost.shadowRoot.querySelector('.wm-ctx-pct');
    const hoverTipEl = portalHost.shadowRoot.querySelector('.wm-hover-tip');

    // A. Default contextAgentMode === 'main': topbar capsule & hover HUD lock to Main (44% / 44.3%)
    assert.equal(readVal(ctxPctEl), '44%', 'Topbar capsule locks to Main Agent (44%) despite active subagent (64%)');
    capsuleBtn.dispatchEvent({ type: 'mouseenter', clientX: 960, clientY: 18 });
    await new Promise((r) => setTimeout(r, 20));
    const hoverCtxPanel = hoverTipEl.querySelector('.ctx-legend-grid')?.parentNode;
    assert.ok(hoverCtxPanel, 'Hover HUD context panel rendered');
    assert.match(hoverCtxPanel.textContent, /44\.3%/, 'Hover HUD locks to Main Agent 44.3%');
    assert.match(hoverCtxPanel.textContent, /主代理/, 'Hover HUD shows Main Agent badge');

    // B. Full panel defaults to Main, and clicking subagent pill inside panel does NOT hijack capsule/hover
    ov.open();
    await new Promise((r) => setTimeout(r, 25));
    const popoverEl = portalHost.shadowRoot.querySelector('.wm-popover-panel');
    const overviewCtxPanel = popoverEl.querySelector('.overview-modules-host .ctx-legend-grid')?.parentNode;
    assert.ok(overviewCtxPanel, 'Overview context panel rendered');
    const subPill = overviewCtxPanel.querySelector(`.ctx-agent-pill[data-pill-key="${subUuid}"]`);
    const mainPill = overviewCtxPanel.querySelector('.ctx-agent-pill[data-pill-key="main"]');
    assert.equal(mainPill.classList.contains('is-active'), true, 'Full panel defaults to Main Agent pill');
    assert.match(overviewCtxPanel.textContent, /44\.3%/);

    subPill.onclick({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(subPill.classList.contains('is-active'), true, 'Full panel can still inspect subagent on demand');
    assert.match(overviewCtxPanel.textContent, /63\.7%/, 'Full panel shows inspected subagent 63.7%');
    assert.equal(readVal(ctxPctEl), '44%', 'Topbar capsule stays locked to Main Agent (44%) while panel inspects subagent');
    ov.close();
    capsuleBtn.dispatchEvent({ type: 'mouseenter', clientX: 960, clientY: 18 });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(hoverCtxPanel.textContent, /44\.3%/, 'Hover HUD stays locked to Main Agent (44.3%)');

    // C. Switching contextAgentMode to 'auto' makes capsule & hover follow active subagent (64% / 63.7%)
    mockSettings.contextAgentMode = 'auto';
    popoverEl.querySelector('.app-shell').dispatchEvent({
      type: 'keydown',
      key: 'r',
      defaultPrevented: false,
      preventDefault() {},
    });
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(mockSettings.contextAgentMode, 'auto');
    assert.equal(readVal(ctxPctEl), '64%', 'Topbar capsule follows active subagent (64%) when switched to auto');
    ov.close();
    capsuleBtn.dispatchEvent({ type: 'mouseenter', clientX: 960, clientY: 18 });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(hoverCtxPanel.textContent, /63\.7%/, 'Hover HUD follows active subagent (63.7%) when switched to auto');

    // D. Manual '主' lock in auto mode survives same-session syncHostRoute() without resetting to 'auto'
    ov.open();
    await new Promise((r) => setTimeout(r, 20));
    const navTabs = popoverEl.querySelectorAll('.pill-tab');
    navTabs[0].dispatchEvent({ type: 'click', stopPropagation() {} }); // Overview
    await new Promise((r) => setTimeout(r, 20));
    const mainPillAfterAuto = overviewCtxPanel.querySelector('.ctx-agent-pill[data-pill-key="main"]');
    mainPillAfterAuto.onclick({ type: 'click', stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readVal(ctxPctEl), '44%', 'Manual main pill updates topbar capsule to 44% in auto mode');

    // Simulate host route refresh on the same root conversation (e.g. focus/subagent jitter)
    mockLocation.pathname = '/';
    ov.syncHostRoute();
    mockLocation.pathname = `/c/${rootUuid}`;
    ov.syncHostRoute();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(readVal(ctxPctEl), '44%', 'Same-session route refresh preserves manual main lock instead of resetting to auto');
  } finally {
    ov?.dispose?.();
  }
});

test('Antigravity IDE dual mode (双栖挂载) probes live chat iframe DOM cascade ID and syncs workbench.html on conversation switch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ide-dual-route-'));
  const roamingDir = path.join(tmpDir, 'Roaming');
  fs.mkdirSync(path.join(roamingDir, 'Antigravity IDE'), { recursive: true });

  const convA = '11111111-aaaa-4bbb-8ccc-111111111111';
  const convB = '22222222-bbbb-4ccc-8ddd-222222222222';
  const convC = '33333333-cccc-4ddd-8eee-333333333333';
  const convHidden = '44444444-dddd-4eee-8fff-444444444444';

  function makeChatFrameCtx({ cascadeId, width = 760, height = 1200, hidden = false, focused = false }) {
    const state = { cascadeId, width, height, hidden, focused };
    const makeConvEl = () => ({
      getAttribute: (name) => (name === 'data-cascade-id' ? state.cascadeId : null),
      hasAttribute: (name) => (name === 'hidden' ? state.hidden : false),
      getBoundingClientRect: () => ({
        width: state.hidden ? 0 : state.width,
        height: state.hidden ? 0 : state.height,
      }),
      contains: () => false,
    });
    const winObj = {
      get innerWidth() {
        return state.hidden ? 0 : state.width;
      },
      get innerHeight() {
        return state.hidden ? 0 : state.height;
      },
      location: { pathname: '/', href: 'http://127.0.0.1:56598/?extensionView=true&extensionVariant=vs-code' },
    };
    const docObj = {
      get hidden() {
        return state.hidden;
      },
      activeElement: null,
      hasFocus: () => state.focused,
      querySelector: (sel) => {
        if (!state.cascadeId) return null;
        if (sel.includes('conversation-view') || sel.includes('conversation-row-')) {
          return makeConvEl();
        }
        return null;
      },
      querySelectorAll: (sel) => {
        if (!state.cascadeId || !sel.includes('conversation-view')) return [];
        return [makeConvEl()];
      },
    };
    const ctx = vm.createContext({ window: winObj, document: docObj, console });
    ctx.window.window = ctx.window;
    ctx.window.document = docObj;
    return { ctx, state };
  }

  const wbWin = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { pathname: '/out/vs/code/electron-browser/workbench/workbench.html' },
  };
  const wbCtx = vm.createContext({
    window: wbWin,
    document: { hidden: false, querySelector: () => null, querySelectorAll: () => [] },
    console,
  });
  wbCtx.window.window = wbCtx.window;

  const chat1 = makeChatFrameCtx({ cascadeId: convA, focused: true });
  const chat2 = makeChatFrameCtx({ cascadeId: convHidden, hidden: true, focused: false });
  let includeSecondChat = false;

  const ctxByPath = {
    '/devtools/page/WB-1': wbCtx,
    '/devtools/page/CHAT-1': chat1.ctx,
    '/devtools/page/CHAT-2': chat2.ctx,
  };

  class DualRouteMockWS {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate') {
        const pathname = new URL(this.url).pathname;
        const targetCtx = ctxByPath[pathname];
        try {
          const val = vm.runInContext(msg.params.expression, targetCtx);
          queueMicrotask(() =>
            this._emit('message', {
              data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }),
            })
          );
        } catch (err) {
          queueMicrotask(() =>
            this._emit('message', {
              data: JSON.stringify({
                id: msg.id,
                result: { exceptionDetails: { text: err.message } },
              }),
            })
          );
        }
      }
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpSrv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const p = cdpSrv.address().port;
      const targets = [
        {
          id: 'WB-1',
          type: 'page',
          url: 'vscode-file://vscode-app/c:/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/WB-1`,
        },
        {
          id: 'WV-1',
          parentId: 'WB-1',
          type: 'iframe',
          url: 'vscode-webview://1234/index.html?purpose=webviewView',
        },
        {
          id: 'CHAT-1',
          parentId: 'WV-1',
          type: 'iframe',
          url: 'http://127.0.0.1:56598/?extensionView=true&extensionVariant=vs-code&hostVariant=antigravity-ide',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/CHAT-1`,
        },
      ];
      if (includeSecondChat) {
        targets.splice(2, 0, {
          id: 'CHAT-2',
          parentId: 'WV-1',
          type: 'iframe',
          url: 'http://127.0.0.1:56598/?extensionView=true&extensionVariant=vs-code&hostVariant=antigravity-ide',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/CHAT-2`,
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(targets));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => cdpSrv.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(
    path.join(roamingDir, 'Antigravity IDE', 'DevToolsActivePort'),
    `${cdpSrv.address().port}\n/devtools/browser/ide-dual-route`,
    'utf8'
  );

  const requestedConvIds = [];
  const mockDualAppJs = `
    (() => {
      const br = window.__AGUsageMonitorBridge;
      let alive = true;
      window.__syncHostRouteHistory = [];
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => alive,
        getDockKind: () => 'ide-titlebar',
        getMountMode: () => 'dual',
        applyMountMode: () => alive,
        syncHostRoute: () => {
          window.__syncHostRouteHistory.push(String(br.hostRouteCascadeId || ''));
        },
        dispose: () => { alive = false; },
      };
    })();
  `;

  const bridgeCtrl = createWindowBridgeController({
    handleApiRequest: async (apiPath, _method, body) => {
      if (apiPath === '/api/telemetry') {
        requestedConvIds.push(String(body?.conversationId || ''));
      }
      return {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          settings: { windowMountMode: 'dual', enableWindowOverlay: true },
        }),
      };
    },
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockDualAppJs),
    getSettingsFn: () => ({ windowMountMode: 'dual', enableWindowOverlay: true }),
    getBundleVersionFn: () => 'dual-route-v1',
    env: { APPDATA: roamingDir, LOCALAPPDATA: tmpDir },
    platform: 'win32',
    homeDir: tmpDir,
    WebSocketImpl: DualRouteMockWS,
  });

  try {
    // 1. Initial sync in dual mode: chat iframe URL has no /c/<uuid>, route is probed from DOM
    await bridgeCtrl.syncAllWindows();
    assert.equal(requestedConvIds[0], convA, 'Initial telemetry prefetch uses live DOM cascade ID from IDE chat iframe');
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, convA);
    assert.equal(Boolean(chat1.ctx.window.__AGUsageMonitorOverlay), false, 'Chat iframe is not injected in dual mode');

    // 2. User switches conversation inside IDE chat iframe (URL stays /?extensionView=true, DOM updates to convB)
    chat1.state.cascadeId = convB;
    await bridgeCtrl.syncAllWindows();
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, convB);
    assert.deepEqual(
      Array.from(wbCtx.window.__syncHostRouteHistory),
      [convB],
      'syncHostRoute() is invoked on workbench.html after conversation switch'
    );

    // 3. When a hidden chat iframe appears ahead of the visible/focused chat iframe, prefer visible/focused
    includeSecondChat = true;
    chat1.state.cascadeId = convC;
    chat1.state.focused = true;
    chat2.state.cascadeId = convHidden;
    chat2.state.hidden = true;
    await bridgeCtrl.syncAllWindows();
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, convC);
    assert.deepEqual(Array.from(wbCtx.window.__syncHostRouteHistory), [convB, convC]);

    // 3b. A focused empty chat iframe must not abort early and clear an active sibling chat route
    chat1.state.cascadeId = '';
    chat1.state.focused = true;
    chat2.state.cascadeId = convC;
    chat2.state.hidden = false;
    chat2.state.focused = false;
    await bridgeCtrl.syncAllWindows();
    assert.equal(
      wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId,
      convC,
      'focused empty iframe does not preempt active sibling chat route'
    );

    includeSecondChat = false;
    const chatUrl = '/devtools/page/CHAT-1';
    delete ctxByPath[chatUrl];
    await bridgeCtrl.syncAllWindows();
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, convC, 'failed probe preserves the last route');
    ctxByPath[chatUrl] = chat1.ctx;
    chat1.state.cascadeId = '';
    await bridgeCtrl.syncAllWindows();
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, '');
    assert.deepEqual(Array.from(wbCtx.window.__syncHostRouteHistory), [convB, convC, '']);
  } finally {
    await bridgeCtrl.stop();
    await new Promise((resolve) => cdpSrv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('IDE chat iframe route probe disambiguates multi-view DOM, aborts hanging siblings early in parallel, and rejects non-UUID payloads with static fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ide-route-edge-'));
  const roamingDir = path.join(tmpDir, 'Roaming');
  fs.mkdirSync(path.join(roamingDir, 'Antigravity IDE'), { recursive: true });

  const convHidden = 'aaaaaaaa-1111-4222-8333-aaaaaaaaaaaa';
  const convZero = 'bbbbbbbb-1111-4222-8333-bbbbbbbbbbbb';
  const convVis1 = 'cccccccc-1111-4222-8333-cccccccccccc';
  const convVis2 = 'dddddddd-1111-4222-8333-dddddddddddd';
  const convStatic = 'eeeeeeee-1111-4222-8333-eeeeeeeeeeee';

  const multiState = {
    focusedViewId: convVis2,
    selectedRowId: '',
  };
  const focusToken = { tag: 'textarea' };
  const makeViewNode = (id, { hidden = false, width = 760, height = 900 } = {}) => ({
    getAttribute: (name) => (name === 'data-cascade-id' ? id : null),
    hasAttribute: (name) => (name === 'hidden' ? hidden : false),
    getBoundingClientRect: () => ({ width, height }),
    contains: (el) => el === focusToken && multiState.focusedViewId === id,
  });

  const multiDoc = {
    hidden: false,
    get activeElement() {
      return multiState.focusedViewId ? focusToken : null;
    },
    hasFocus: () => true,
    querySelector: (sel) => {
      if (sel.includes('conversation-row-')) {
        return multiState.selectedRowId
          ? { getAttribute: (n) => (n === 'data-cascade-id' ? multiState.selectedRowId : null) }
          : null;
      }
      if (sel.includes('conversation-view')) {
        return makeViewNode(convHidden, { hidden: true });
      }
      return null;
    },
    querySelectorAll: (sel) => {
      if (!sel.includes('conversation-view')) return [];
      return [
        makeViewNode(convHidden, { hidden: true }),
        makeViewNode(convZero, { width: 0, height: 0 }),
        makeViewNode(convVis1),
        makeViewNode(convVis2),
      ];
    },
  };
  const multiChatCtx = vm.createContext({
    window: {
      innerWidth: 760,
      innerHeight: 900,
      location: { pathname: '/', href: 'http://127.0.0.1:56598/?extensionView=true' },
    },
    document: multiDoc,
    console,
  });
  multiChatCtx.window.window = multiChatCtx.window;
  multiChatCtx.window.document = multiDoc;

  const wbCtx = vm.createContext({
    window: {
      innerWidth: 1440,
      innerHeight: 900,
      location: { pathname: '/out/vs/code/electron-browser/workbench/workbench.html' },
    },
    document: { hidden: false, querySelector: () => null, querySelectorAll: () => [] },
    console,
  });
  wbCtx.window.window = wbCtx.window;

  let scenario = 'multi_with_hanging';
  let hangSocketClosed = false;

  class EdgeProbeMockWS {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      queueMicrotask(() => {
        if (this.closed) return;
        const pathname = new URL(this.url).pathname;
        if (pathname === '/devtools/page/CHAT-ERR') {
          this._emit('error', new Error('simulated CDP disconnect'));
          return;
        }
        this._emit('open', {});
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method !== 'Runtime.evaluate') return;
      const pathname = new URL(this.url).pathname;
      if (pathname === '/devtools/page/CHAT-HANG') {
        // Intentionally never reply to verify parallel probing + early abort
        return;
      }
      if (pathname === '/devtools/page/CHAT-MALFORMED') {
        queueMicrotask(() =>
          this._emit('message', {
            data: JSON.stringify({
              id: msg.id,
              result: { result: { value: { routeCascadeId: 'not-a-valid-uuid', visible: true, focused: true } } },
            }),
          })
        );
        return;
      }
      const targetCtx = pathname === '/devtools/page/WB-1' ? wbCtx : multiChatCtx;
      const val = vm.runInContext(msg.params.expression, targetCtx);
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }),
        })
      );
    }
    close() {
      this.closed = true;
      if (new URL(this.url).pathname === '/devtools/page/CHAT-HANG') {
        hangSocketClosed = true;
      }
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpSrv = http.createServer((req, res) => {
    if (req.url !== '/json/list') {
      res.writeHead(404);
      res.end();
      return;
    }
    const p = cdpSrv.address().port;
    const targets = [
      {
        id: 'WB-1',
        type: 'page',
        url: 'vscode-file://vscode-app/c:/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
        webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/WB-1`,
      },
      {
        id: 'WV-1',
        parentId: 'WB-1',
        type: 'iframe',
        url: 'vscode-webview://edge/index.html?purpose=webviewView',
      },
    ];
    if (scenario === 'multi_with_hanging') {
      targets.push(
        {
          id: 'CHAT-HANG',
          parentId: 'WV-1',
          type: 'iframe',
          url: 'http://127.0.0.1:56598/?extensionView=true&extensionVariant=vs-code',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/CHAT-HANG`,
        },
        {
          id: 'CHAT-LIVE',
          parentId: 'WV-1',
          type: 'iframe',
          url: 'http://127.0.0.1:56598/?extensionView=true&extensionVariant=vs-code',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/CHAT-LIVE`,
        }
      );
    } else {
      targets.push(
        {
          id: 'CHAT-ERR',
          parentId: 'WV-1',
          type: 'iframe',
          url: `http://127.0.0.1:56598/c/${convStatic}?extensionView=true&extensionVariant=vs-code`,
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/CHAT-ERR`,
        },
        {
          id: 'CHAT-MALFORMED',
          parentId: 'WV-1',
          type: 'iframe',
          url: 'http://127.0.0.1:56598/?extensionView=true&extensionVariant=vs-code',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/CHAT-MALFORMED`,
        }
      );
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(targets));
  });

  await new Promise((resolve) => cdpSrv.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(
    path.join(roamingDir, 'Antigravity IDE', 'DevToolsActivePort'),
    `${cdpSrv.address().port}\n/devtools/browser/ide-edge-route`,
    'utf8'
  );

  const mockDualAppJs = `
    (() => {
      const br = window.__AGUsageMonitorBridge;
      let alive = true;
      window.__syncHostRouteHistory = [];
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => alive,
        getDockKind: () => 'ide-titlebar',
        getMountMode: () => 'dual',
        applyMountMode: () => alive,
        syncHostRoute: () => {
          window.__syncHostRouteHistory.push(String(br.hostRouteCascadeId || ''));
        },
        dispose: () => { alive = false; },
      };
    })();
  `;

  const bridgeCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ settings: { windowMountMode: 'dual', enableWindowOverlay: true } }),
    }),
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockDualAppJs),
    getSettingsFn: () => ({ windowMountMode: 'dual', enableWindowOverlay: true }),
    getBundleVersionFn: () => 'edge-route-v1',
    cdpTimeoutMs: 3500,
    env: { APPDATA: roamingDir, LOCALAPPDATA: tmpDir },
    platform: 'win32',
    homeDir: tmpDir,
    WebSocketImpl: EdgeProbeMockWS,
  });

  try {
    // 1. Preceding hanging chat iframe must NOT stall focused sibling, and activeElement picks convVis2 over hidden/zero/vis1
    const t0 = Date.now();
    await bridgeCtrl.syncAllWindows();
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 600, `Expected parallel early-abort under 600ms, got ${elapsedMs}ms`);
    assert.equal(hangSocketClosed, true, 'Hanging sibling CDP socket must be closed on early abort');
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, convVis2);

    // 2. Without activeElement focus, selectedRow intersection with visible views picks convVis2
    multiState.focusedViewId = '';
    multiState.selectedRowId = convVis2;
    await bridgeCtrl.syncAllWindows();
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, convVis2);

    // 3. Without focus or matching selectedRow, ignores hidden & zero-rect views and picks first visible convVis1
    multiState.selectedRowId = convHidden;
    await bridgeCtrl.syncAllWindows();
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, convVis1);

    // 4. When all chat probes error or return malformed non-UUIDs, Node guard filters them and falls back to static URL route
    scenario = 'error_and_malformed';
    await bridgeCtrl.syncAllWindows();
    assert.equal(wbCtx.window.__AGUsageMonitorBridge.hostRouteCascadeId, convStatic);
    assert.deepEqual(Array.from(wbCtx.window.__syncHostRouteHistory), [convVis1, convStatic]);
  } finally {
    await bridgeCtrl.stop();
    await new Promise((resolve) => cdpSrv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WindowOverlayShell mirrors host --font-sans and --font-mono onto portalHost even on native Antigravity 2.0 theme', async () => {
  const { mountWindowOverlay } = await import('../src/components/layout/WindowOverlayShell.js');
  const { createMockDom } = await import('./mock-dom.mjs');
  const { WINDOW_BRIDGE_KEY } = await import('../shared/window-bridge-protocol.mjs');
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRo = globalThis.ResizeObserver;
  const prevMo = globalThis.MutationObserver;
  const prevFetch = globalThis.fetch;

  const { document } = createMockDom();
  const hostSans = '"Google Sans Flex", "PingFang SC", sans-serif';
  const hostMono = '"Cascadia Mono", monospace';
  globalThis.document = document;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ settings: { modernUi: true, fontScale: 'md' } }),
    text: async () => JSON.stringify({ settings: { modernUi: true, fontScale: 'md' } }),
  });
  globalThis.window = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { pathname: '/', href: 'http://127.0.0.1:41234/' },
    [WINDOW_BRIDGE_KEY]: {
      port: 0,
      token: 't',
      bundleVersion: 'v-font-sync',
      stylesCss: ':host{}',
      initialTelemetry: { settings: { modernUi: true, fontScale: 'md' } },
    },
    getComputedStyle: (el) => {
      if (el === document.documentElement) {
        return {
          getPropertyValue: (prop) => {
            if (prop === '--background') return 'hsl(222 18% 10%)';
            if (prop === '--font-sans') return hostSans;
            if (prop === '--font-mono') return hostMono;
            return '';
          },
        };
      }
      return { getPropertyValue: () => '' };
    },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  let ov = null;
  try {
    ov = mountWindowOverlay();
    const portalHost = document.getElementById('ag-usage-monitor-portal');
    const capsuleHost = document.getElementById('ag-usage-monitor-capsule');
    assert.ok(portalHost, 'portalHost mounted');
    assert.equal(portalHost.style.getPropertyValue('--font-sans'), hostSans);
    assert.equal(portalHost.style.getPropertyValue('--font-mono'), hostMono);
    assert.equal(
      capsuleHost?.style?.getPropertyValue?.('--font-sans') || '',
      '',
      'capsuleHost retains its own titlebar typography isolation'
    );
  } finally {
    ov?.dispose?.();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.ResizeObserver = prevRo;
    globalThis.MutationObserver = prevMo;
    globalThis.fetch = prevFetch;
  }
});

test('compareBundleVersions prioritizes SemVer over cross-timezone mtime and prevents reload deadlock', async () => {
  // 1. SemVer beats older mtime (e.g. UTC-packed ZIP unpacked in UTC+8)
  assert.equal(compareBundleVersions('1.1.1:1795728814000', '1.0.2:1795753106634'), 1);
  assert.equal(compareBundleVersions('1.0.2:1795753106634', '1.1.1:1795728814000'), -1);

  // 2. SemVer-tagged format supersedes legacy bare-timestamp format even with older mtime
  assert.equal(compareBundleVersions('1.1.0:1795728814000', '1795753106634'), 1);
  assert.equal(compareBundleVersions('1795753106634', '1.1.0:1795728814000'), -1);

  // 3. Same SemVer tie-breaks by mtime; legacy bare timestamps still compare numerically; opaque strings return 0
  assert.equal(compareBundleVersions('1.1.0:2000', '1.1.0:1000'), 1);
  assert.equal(compareBundleVersions('1.1.0:2000', '1.1.0:2000'), 0);
  assert.equal(compareBundleVersions('2000', '1000'), 1);
  assert.equal(compareBundleVersions('bundle-v2', 'bundle-v1'), 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-drift-guard-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  const winObj = {};
  winObj.window = winObj;
  winObj.globalThis = winObj;
  const winCtx = vm.createContext(winObj);

  class MockDriftWs {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate') {
        const value = vm.runInContext(msg.params.expression, winCtx);
        Promise.resolve(value).then((result) =>
          this._emit('message', {
            data: JSON.stringify({ id: msg.id, result: { result: { value: result } } }),
          })
        );
      }
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const cdpSrv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const p = cdpSrv.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'win-main',
            type: 'page',
            url: 'https://127.0.0.1:61234/c/11111111-1111-1111-1111-111111111111',
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/win-main`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => cdpSrv.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${cdpSrv.address().port}\n/devtools/browser/mock`, 'utf8');

  const mockAppJs = `
    (() => {
      window.__AGUsageMonitorOverlay?.dispose?.();
      const br = window.__AGUsageMonitorBridge;
      let alive = true;
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => alive,
        dispose: () => { alive = false; },
      };
    })();
  `;

  try {
    // Scenario A: Legacy bare timestamp in window ('1795753106634') vs SemVer-tagged bundle with older mtime
    vm.runInContext(
      `window.__AGUsageMonitorOverlay = { bundleVersion: '1795753106634', ensureAlive: () => true, dispose: () => {} };`,
      winCtx
    );
    let driftCalls = 0;
    let diskVer = '1.1.1:1795728814000';
    const ctrlA = createWindowBridgeController({
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: () => diskVer,
      bootBundleVersion: diskVer,
      onVersionDrift: () => {
        driftCalls += 1;
      },
      env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
      WebSocketImpl: MockDriftWs,
    });
    const resA = await ctrlA.syncAllWindows();
    assert.equal(driftCalls, 0);
    assert.equal(resA.injected, 1);
    assert.equal(winCtx.__AGUsageMonitorOverlay.bundleVersion, '1.1.1:1795728814000');
    await ctrlA.stop();

    // Scenario B: Same SemVer but window has higher mtime while disk already matches bootBundleVersion -> no reload deadlock, re-injects authoritative disk bundle
    vm.runInContext(
      `window.__AGUsageMonitorOverlay = { bundleVersion: '1.1.1:2000', ensureAlive: () => true, dispose: () => {} };`,
      winCtx
    );
    driftCalls = 0;
    diskVer = '1.1.1:1000';
    const ctrlB = createWindowBridgeController({
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: () => diskVer,
      bootBundleVersion: '1.1.1:1000',
      onVersionDrift: () => {
        driftCalls += 1;
      },
      env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
      WebSocketImpl: MockDriftWs,
    });
    const resB = await ctrlB.syncAllWindows();
    assert.equal(driftCalls, 0);
    assert.equal(resB.injected, 1);
    assert.equal(winCtx.__AGUsageMonitorOverlay.bundleVersion, '1.1.1:1000');
    await ctrlB.stop();

    // Scenario C: Genuine disk drift (old worker booted with '1.1.1:1000', window & disk are '1.1.2:2000') -> triggers onVersionDrift without downgrading window
    vm.runInContext(
      `window.__AGUsageMonitorOverlay = { bundleVersion: '1.1.2:2000', ensureAlive: () => true, dispose: () => {} };`,
      winCtx
    );
    driftCalls = 0;
    let callCount = 0;
    const ctrlC = createWindowBridgeController({
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: (opts) => {
        callCount += 1;
        return opts?.force ? '1.1.2:2000' : '1.1.1:1000';
      },
      bootBundleVersion: '1.1.1:1000',
      onVersionDrift: () => {
        driftCalls += 1;
      },
      env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
      WebSocketImpl: MockDriftWs,
    });
    const resC = await ctrlC.syncAllWindows();
    assert.ok(callCount >= 2);
    assert.equal(driftCalls, 1);
    assert.equal(resC.injected, 0);
    assert.equal(winCtx.__AGUsageMonitorOverlay.bundleVersion, '1.1.2:2000');
    await ctrlC.stop();
  } finally {
    await new Promise((resolve) => cdpSrv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Antigravity 2.40.0 HTTP desktop verification, dynamic HTTP origin lifecycle, hot-restart recovery, and origin-mismatch guard', async () => {
  const localHubInfo = {
    allPorts: new Set([56116, 56117]),
    httpPorts: new Set([56117]),
    httpsPorts: new Set([56116]),
    csrfTokens: new Set(['hub-csrf-240']),
  };

  // 1. Pure unit checks for Stage-2 desktop identity confirmation
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://127.0.0.1:56117/c/d284914f-586d-4a77-bffa-a0078e1c3f20' },
      probedInfo: {
        origin: 'http://127.0.0.1:56117',
        csrfToken: 'hub-csrf-240',
        appConfig: { productName: 'Antigravity', appVersion: '2.40.0' },
        hostDom: { hasTitlebar: true },
      },
      localHubInfo,
    }),
    true
  );
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://127.0.0.1:52099/c/22222222-2222-2222-2222-222222222222' },
      probedInfo: {
        origin: 'http://127.0.0.1:52099',
        csrfToken: 'remote-csrf',
        appConfig: { productName: 'Antigravity', appVersion: '2.40.0', isRemoteControl: true, sshHost: 'gpu-box' },
        hostDom: { hasTitlebar: true },
      },
      localHubInfo,
    }),
    true
  );
  // Reject unrelated dev server, fake conversation route, standalone monitor UI, failed probe, origin mismatch,
  // and populated non-Antigravity config objects on unknown HTTP ports (Blocker #1)
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://localhost:3000/' },
      probedInfo: { origin: 'http://localhost:3000', csrfToken: '', appConfig: null, hostDom: {} },
      localHubInfo,
    }),
    false
  );
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://127.0.0.1:3000/c/11111111-1111-1111-1111-111111111111' },
      probedInfo: { origin: 'http://127.0.0.1:3000', csrfToken: '', appConfig: null, hostDom: {} },
      localHubInfo,
    }),
    false
  );
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://127.0.0.1:3000/' },
      probedInfo: {
        origin: 'http://127.0.0.1:3000',
        csrfToken: '',
        appConfig: { isRemote: true },
        hostDom: {},
      },
      localHubInfo,
    }),
    false,
    'Generic { isRemote: true } without Antigravity DOM/identity must not pass Stage-2'
  );
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://127.0.0.1:3000/' },
      probedInfo: {
        origin: 'http://127.0.0.1:3000',
        csrfToken: 'unrelated-csrf',
        appConfig: { productName: 'Other', appVersion: '1.2.3' },
        hostDom: {},
      },
      localHubInfo,
    }),
    false,
    'Non-Antigravity productName + generic semver + arbitrary CSRF must not pass Stage-2'
  );
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://127.0.0.1:56116/' },
      probedInfo: {
        origin: 'http://127.0.0.1:56116',
        csrfToken: '',
        appConfig: {},
        hostDom: {},
      },
      localHubInfo,
    }),
    false,
    'HTTP target matching only httpsPorts (not httpPorts) must not pass local Hub match'
  );
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://127.0.0.1:56117/' },
      probedInfo: null,
      localHubInfo,
    }),
    false
  );
  assert.equal(
    isConfirmedDesktopTarget({
      target: { url: 'http://127.0.0.1:56117/' },
      probedInfo: {
        origin: 'http://127.0.0.1:3000',
        csrfToken: 'hub-csrf-240',
        appConfig: { productName: 'Antigravity', appVersion: '2.40.0' },
        hostDom: { hasTitlebar: true },
      },
      localHubInfo,
    }),
    false
  );

  // IDE ancestry vs unanchored page target checks (Blocker #2 & Should Fix #6)
  const ideParentRaw = [
    {
      id: 'WB-1',
      type: 'page',
      url: 'vscode-file://vscode-app/c:/Antigravity%20IDE/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/WB-1',
    },
    {
      id: 'IDE-CHILD-PAGE',
      parentId: 'WB-1',
      type: 'page',
      url: 'http://127.0.0.1:41362/c/11111111-2222-3333-4444-555555555555',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/IDE-CHILD-PAGE',
    },
  ];
  const ideParentAssoc = associateIdeIframeRoutes(
    ideParentRaw,
    ideParentRaw.filter(isAntigravityMainPageTarget),
    { cdpPort: 9222 }
  );
  assert.equal(ideParentAssoc.length, 1, 'Parent-linked IDE HTTP page is not treated as a standalone Desktop target');
  assert.equal(ideParentAssoc[0].isIdeWorkbench, true);
  assert.equal(ideParentAssoc[0].ideChatTargets.length, 1);
  assert.equal(ideParentAssoc[0].ideChatTargets[0].id, 'IDE-CHILD-PAGE');
  assert.equal(ideParentAssoc[0].ideChatTargets[0].hasVerifiedIdeAncestry, true);

  // Unanchored synthetic page with ?extensionView=true fails isConfirmedIdeChatTarget without Antigravity identity
  assert.equal(
    isConfirmedIdeChatTarget({
      chatTarget: {
        id: 'FAKE-EXT',
        url: 'http://127.0.0.1:3999/?extensionView=true',
        origin: 'http://127.0.0.1:3999',
        hasVerifiedIdeAncestry: false,
      },
      probedInfo: { origin: 'http://127.0.0.1:3999', csrfToken: '', appConfig: null, hostDom: {} },
      localHubInfo,
    }),
    false
  );

  // 2. End-to-end controller test with 2.40.0 HTTP desktop + dev server + splash + hot restart + mid-flight navigation
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-240-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  const leaseFile = path.join(tmpDir, 'window-bridge-lease.json');

  const makePageCtx = (href, appConfig, selectors = []) => {
    const u = new URL(href);
    const selSet = new Set(selectors);
    const ctxObj = {
      location: { origin: u.origin, pathname: u.pathname, search: u.search, href: u.href },
      innerWidth: 1558,
      innerHeight: 930,
      __APP_CONFIG__: appConfig,
      document: {
        title: appConfig ? 'Antigravity' : 'Local Dev App',
        hidden: false,
        querySelector: (sel) => (selSet.has(sel) ? {} : null),
      },
    };
    ctxObj.window = ctxObj;
    return vm.createContext(ctxObj);
  };

  const desktopCtx = makePageCtx(
    'http://127.0.0.1:56117/c/d284914f-586d-4a77-bffa-a0078e1c3f20?project=proj-1',
    { productName: 'Antigravity', appVersion: '2.40.0', csrfToken: 'hub-csrf-240' },
    ['[class*="@container/titlebar"]', '[data-testid="agent-input-box"]']
  );
  const devServerCtx = makePageCtx('http://127.0.0.1:3000/', null, []);
  const navRaceCtx = makePageCtx(
    'http://127.0.0.1:56118/',
    { productName: 'Antigravity', appVersion: '2.40.0', csrfToken: 'remote-240' },
    ['[class*="@container/titlebar"]']
  );

  const contexts = new Map([
    ['desktop240', desktopCtx],
    ['dev3000', devServerCtx],
    ['navrace', navRaceCtx],
  ]);

  let exposeTargets = 'normal';
  let triggerMidFlightNav = false;

  const cdpSrv = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const cdpPort = cdpSrv.address().port;
      let list = [];
      if (exposeTargets === 'normal') {
        list = [
          {
            id: 'splash',
            type: 'page',
            url: 'data:text/html,<html>loading</html>',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/splash`,
          },
          {
            id: 'desktop240',
            type: 'page',
            url: 'http://127.0.0.1:56117/c/d284914f-586d-4a77-bffa-a0078e1c3f20?project=proj-1',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/desktop240`,
          },
          {
            id: 'dev3000',
            type: 'page',
            url: 'http://127.0.0.1:3000/',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/dev3000`,
          },
        ];
      } else if (exposeTargets === 'navrace') {
        list = [
          {
            id: 'navrace',
            type: 'page',
            url: 'http://127.0.0.1:56118/',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/navrace`,
          },
        ];
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(list));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  class Mock240Ws {
    constructor(url) {
      this.pageId = String(url).split('/').pop();
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(evt, fn) {
      const arr = this.listeners.get(evt) || [];
      arr.push(fn);
      this.listeners.set(evt, arr);
    }
    _emit(evt, payload) {
      for (const fn of this.listeners.get(evt) || []) fn(payload);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const ctx = contexts.get(this.pageId);
      if (
        this.pageId === 'navrace' &&
        triggerMidFlightNav &&
        String(msg.params?.expression || '').includes('__AGUsageMonitorOverlay') &&
        String(msg.params?.expression || '').includes('originMismatch')
      ) {
        // Trigger right when the final injectionScript executes (after classifyExpr and probeExpr passed!)
        ctx.location.origin = 'http://127.0.0.1:3000';
      }
      const val = ctx ? vm.runInContext(msg.params.expression, ctx) : undefined;
      queueMicrotask(() =>
        this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }) })
      );
    }
    close() {}
  }

  await new Promise((resolve) => cdpSrv.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(portFile, `${cdpSrv.address().port}\n/devtools/browser/mock240`, 'utf8');

  const mockAppJs = `
    (() => {
      const br = window.__AGUsageMonitorBridge;
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => true,
        dispose: () => {},
      };
    })();
  `;

  const makeController = (extra = {}) =>
    createWindowBridgeController({
      leaseFilePath: leaseFile,
      handleApiRequest: async (pathname, method) => ({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, pathname, method }),
      }),
      readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: () => '1.3.4:1000',
      getLocalHubPortsFn: () => localHubInfo,
      env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
      WebSocketImpl: Mock240Ws,
      ...extra,
    });

  const ctrl1 = makeController();
  let ctrl2 = null;
  let ctrl3 = null;
  try {
    const sync1 = await ctrl1.syncAllWindows();
    assert.equal(sync1.ok, true);
    assert.equal(sync1.targets, 1, 'Only verified 2.40.0 Desktop target is counted');
    assert.equal(sync1.injected, 1);
    assert.equal(sync1.aliveCount, 1);
    assert.ok(desktopCtx.__AGUsageMonitorBridge?.token, 'Verified 2.40.0 desktop receives bridge config');
    assert.equal(devServerCtx.__AGUsageMonitorBridge, undefined, 'Unrelated dev server never receives token or telemetry');

    const { port, token } = ctrl1.getBridgeInfo();

    const requestBridge = (targetPort, reqPath, { method = 'GET', headers = {}, body = null } = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: targetPort,
            path: reqPath,
            method,
            headers: { Connection: 'close', ...headers },
            agent: false,
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
              })
            );
          }
        );
        req.on('error', reject);
        if (body !== null && body !== undefined) req.write(body);
        req.end();
      });

    // Exact verified HTTP origin succeeds on OPTIONS & GET; other HTTP origins rejected
    const optRes = await requestBridge(port, '/api/telemetry', {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:56117' },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers['access-control-allow-origin'], 'http://127.0.0.1:56117');

    const okRes = await requestBridge(port, '/api/telemetry', {
      headers: { Origin: 'http://127.0.0.1:56117', 'X-Usage-Monitor-Token': token },
    });
    assert.equal(okRes.status, 200);

    const devOriginRes = await requestBridge(port, '/api/telemetry', {
      headers: { Origin: 'http://127.0.0.1:3000', 'X-Usage-Monitor-Token': token },
    });
    assert.equal(devOriginRes.status, 403);

    const otherPortRes = await requestBridge(port, '/api/telemetry', {
      headers: { Origin: 'http://127.0.0.1:59999', 'X-Usage-Monitor-Token': token },
    });
    assert.equal(otherPortRes.status, 403);

    // When desktop window closes, dynamic HTTP origin is pruned immediately
    exposeTargets = 'empty';
    await ctrl1.syncAllWindows();
    const prunedRes = await requestBridge(port, '/api/telemetry', {
      headers: { Origin: 'http://127.0.0.1:56117', 'X-Usage-Monitor-Token': token },
    });
    assert.equal(prunedRes.status, 403, 'Closed window HTTP origin is revoked');

    // Hot-restart recovery: new controller binds persisted port/token and recovers verified HTTP origin before periodic timer
    exposeTargets = 'normal';
    await ctrl1.stop();
    ctrl2 = makeController({
      // Simulate remote/unseeded hub so single-flight CDP recovery is exercised end-to-end
      getLocalHubPortsFn: () => ({ allPorts: new Set(), httpPorts: new Set(), httpsPorts: new Set(), csrfTokens: new Set() }),
    });
    const info2 = await ctrl2.ensureBridgeServer();
    assert.equal(info2.port, port);
    assert.equal(info2.token, token);
    const hotRestartPost = await requestBridge(info2.port, '/api/cache/rebuild', {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:56117',
        'Content-Type': 'application/json',
        'X-Usage-Monitor-Token': info2.token,
      },
      body: '{}',
    });
    assert.equal(hotRestartPost.status, 200, 'Hot-reloaded bridge recovers verified HTTP origin via single-flight discovery');
    const hotRestartBad = await requestBridge(info2.port, '/api/cache/rebuild', {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'Content-Type': 'application/json',
        'X-Usage-Monitor-Token': info2.token,
      },
      body: '{}',
    });
    assert.equal(hotRestartBad.status, 403, 'Unverified HTTP origin still rejected after hot-restart recovery');
    await ctrl2.stop();

    // Mid-flight navigation guard: injection script aborts without writing bridge token if origin changed
    exposeTargets = 'navrace';
    triggerMidFlightNav = true;
    ctrl3 = makeController();
    const navRes = await ctrl3.syncAllWindows();
    assert.equal(navRes.injected, 0);
    assert.equal(navRaceCtx.__AGUsageMonitorBridge, undefined, 'Origin-mismatch guard prevents token leak on mid-flight navigation');
  } finally {
    await ctrl1.stop().catch(() => {});
    if (ctrl2) await ctrl2.stop().catch(() => {});
    if (ctrl3) await ctrl3.stop().catch(() => {});
    await new Promise((resolve) => cdpSrv.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Antigravity 2.40.0 DOM anchors (no top-0 aux wrapper, permissions-selector-trigger, computed paddingRight) and SettingsView no_targets diagnostics', async (t) => {
  const { findNativeTopRightAnchor, resolveActiveDockTarget } = await import(
    '../src/components/layout/overlayHostAnchors.js'
  );
  const { SettingsView } = await import('../src/views/SettingsView.js');
  const { telemetryStore } = await import('../src/store/telemetryStore.js');
  const { uiStore } = await import('../src/store/uiStore.js');
  const { i18nStore } = await import('../src/i18n/index.js');

  const prevLocale = i18nStore.getState().language;
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevTel = telemetryStore.getState();
  const prevUi = uiStore.getState();

  t.after(() => {
    setI18nLanguage(prevLocale);
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGetComputedStyle;
    telemetryStore.setState(prevTel);
    uiStore.setState(prevUi);
  });

  // 1. Anchor checks on Antigravity 2.40.0 DOM layout
  const dom = createMockDom();
  const mockGetComputedStyle = (el) => ({
    display: el?.style?.display || 'flex',
    flexDirection: el?.style?.flexDirection || 'row',
    justifyContent: el?.style?.justifyContent || 'normal',
    visibility: 'visible',
    position: el?.style?.position || 'static',
    marginLeft: el?.style?.marginLeft || '0px',
    paddingRight: el?.style?.paddingRight || '0px',
    getPropertyValue: () => '',
  });
  const mockWin = {
    document: dom.document,
    innerWidth: 1558,
    innerHeight: 930,
    location: new URL('http://127.0.0.1:56117/c/d284914f-586d-4a77-bffa-a0078e1c3f20'),
    getComputedStyle: mockGetComputedStyle,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };
  globalThis.window = mockWin;
  globalThis.document = dom.document;
  globalThis.getComputedStyle = mockGetComputedStyle;

  // 1a. toggle-aux-sidebar inside `absolute right-0 z-50` (no `top-0`) resolves to that container,
  //     and rejects offscreen containers above the viewport (r.bottom <= 0)
  const offscreenAuxWrap = dom.document.createElement('div');
  offscreenAuxWrap.className = 'absolute right-0 z-50 flex items-center shrink-0';
  offscreenAuxWrap.getBoundingClientRect = () => ({ left: 1427, top: -40, right: 1455, bottom: -10, width: 28, height: 30 });
  const offscreenAuxBtn = dom.document.createElement('button');
  offscreenAuxBtn.setAttribute('data-testid', 'toggle-aux-sidebar');
  offscreenAuxBtn.getBoundingClientRect = () => ({ left: 1427, top: 11, right: 1455, bottom: 39, width: 28, height: 28 });
  offscreenAuxWrap.appendChild(offscreenAuxBtn);
  dom.document.body.appendChild(offscreenAuxWrap);
  assert.equal(findNativeTopRightAnchor(), offscreenAuxBtn, 'Offscreen container above viewport is rejected in favor of button');
  dom.document.body.removeChild(offscreenAuxWrap);

  const auxWrapper = dom.document.createElement('div');
  auxWrapper.className = 'absolute right-0 z-50 flex items-center shrink-0';
  auxWrapper.getBoundingClientRect = () => ({ left: 1427, top: 11, right: 1455, bottom: 39, width: 28, height: 28 });
  const auxBtn = dom.document.createElement('button');
  auxBtn.setAttribute('data-testid', 'toggle-aux-sidebar');
  auxBtn.getBoundingClientRect = () => ({ left: 1427, top: 11, right: 1455, bottom: 39, width: 28, height: 28 });
  auxWrapper.appendChild(auxBtn);
  dom.document.body.appendChild(auxWrapper);
  assert.equal(findNativeTopRightAnchor(), auxWrapper);

  // 1a-2. Verify WindowOverlayShell prioritizes rightGroup computed paddingRight (136px) over stale --right-cluster-width (44px)
  const { mountWindowOverlay } = await import('../src/components/layout/WindowOverlayShell.js');
  const tb240 = dom.document.createElement('div');
  tb240.className = 'flex w-full min-w-0 select-none items-center justify-between overflow-hidden @container/titlebar';
  tb240.getBoundingClientRect = () => ({ left: 257, top: 4, right: 860, bottom: 46, width: 603, height: 42 });
  const tbLeft = dom.document.createElement('div');
  tbLeft.className = 'agy-layout-vars flex items-center gap-1 min-w-0 pl-2';
  const tbLeftInner = dom.document.createElement('div');
  tbLeftInner.getBoundingClientRect = () => ({ left: 265, top: 11, right: 420, bottom: 39, width: 155, height: 28 });
  tbLeft.appendChild(tbLeftInner);
  const tbRight = dom.document.createElement('div');
  tbRight.className = 'agy-layout-vars flex items-center justify-end shrink-0';
  tbRight.style.paddingRight = '136px';
  const tbRightBtns = dom.document.createElement('div');
  tbRightBtns.getBoundingClientRect = () => ({ left: 580, top: 11, right: 717, bottom: 39, width: 137, height: 28 });
  tbRight.appendChild(tbRightBtns);
  tb240.appendChild(tbLeft);
  tb240.appendChild(tbRight);
  dom.document.body.appendChild(tb240);
  // Return conflicting --right-cluster-width: 44px vs computed paddingRight: 136px;
  // avail with 136px pad = 603 - 8 - 180 - 136 - (137+8) = 134 (< 196 -> 'minimal');
  // if 44px var erroneously won, avail would be 603 - 8 - 180 - 40 - 145 = 230 ('compact').
  const prevMockCs = mockWin.getComputedStyle;
  mockWin.getComputedStyle = (el) => ({
    ...prevMockCs(el),
    paddingRight: el === tbRight ? '136px' : el?.style?.paddingRight || '0px',
    getPropertyValue: (prop) => (prop === '--right-cluster-width' ? '44px' : ''),
  });
  globalThis.getComputedStyle = mockWin.getComputedStyle;
  mockWin.__AGUsageMonitorBridge = {
    port: 0,
    token: '',
    bundleVersion: 'test-240',
    platform: 'win32',
    mountMode: 'dual',
    stylesCss: '',
  };
  const ov240 = mountWindowOverlay();
  try {
    const capHost240 = dom.document.getElementById('ag-usage-monitor-capsule');
    assert.ok(capHost240);
    assert.equal(capHost240.getAttribute('data-dock'), 'flow');
    assert.equal(capHost240.parentNode, tbRight);
    assert.equal(
      capHost240.getAttribute('data-layout'),
      'minimal',
      'Computed rightGroup paddingRight (136px) takes precedence over smaller --right-cluster-width (44px)'
    );
  } finally {
    ov240?.dispose?.();
    delete mockWin.__AGUsageMonitorBridge;
    mockWin.getComputedStyle = prevMockCs;
    globalThis.getComputedStyle = prevMockCs;
    dom.document.body.removeChild(tb240);
  }

  // 1b. Composer bottom bar with permissions-selector-trigger (arbitrary localized label) + native context-usage-indicator
  const composerCard = dom.document.createElement('div');
  composerCard.className = 'surface-composer-card flex flex-col';
  composerCard.getBoundingClientRect = () => ({ left: 425, top: 826, right: 1383, bottom: 906, width: 958, height: 80 });
  const editor = dom.document.createElement('div');
  editor.setAttribute('contenteditable', 'true');
  editor.setAttribute('role', 'textbox');
  editor.getBoundingClientRect = () => ({ left: 431, top: 834, right: 1370, bottom: 866, width: 939, height: 32 });
  const footer = dom.document.createElement('div');
  footer.className = 'agy-composer-footer flex w-full items-center justify-between';
  footer.getBoundingClientRect = () => ({ left: 429, top: 870, right: 1379, bottom: 902, width: 950, height: 32 });
  const leftCluster = dom.document.createElement('div');
  leftCluster.className = 'flex items-center';
  const modelBtn = dom.document.createElement('button');
  modelBtn.setAttribute('data-testid', 'model-selector-trigger');
  modelBtn.textContent = 'Orchestrator Gemini 4 Neon High';
  modelBtn.getBoundingClientRect = () => ({ left: 459, top: 872, right: 676, bottom: 900, width: 217, height: 28 });
  leftCluster.appendChild(modelBtn);
  const rightCluster = dom.document.createElement('div');
  rightCluster.className = 'shrink-0 flex items-center gap-0.5';
  rightCluster.getBoundingClientRect = () => ({ left: 1204, top: 872, right: 1377, bottom: 900, width: 173, height: 28 });
  const permBtn = dom.document.createElement('button');
  permBtn.setAttribute('data-testid', 'permissions-selector-trigger');
  permBtn.textContent = 'CustomPreset';
  permBtn.getBoundingClientRect = () => ({ left: 1204, top: 872, right: 1283, bottom: 900, width: 79, height: 28 });
  const nativeCtxBtn = dom.document.createElement('button');
  nativeCtxBtn.setAttribute('data-testid', 'context-usage-indicator');
  nativeCtxBtn.setAttribute('aria-label', 'Context window 30% full');
  nativeCtxBtn.getBoundingClientRect = () => ({ left: 1285, top: 872, right: 1313, bottom: 900, width: 28, height: 28 });
  const voiceBtn = dom.document.createElement('button');
  voiceBtn.setAttribute('data-testid', 'voice-start-button');
  voiceBtn.getBoundingClientRect = () => ({ left: 1349, top: 872, right: 1377, bottom: 900, width: 28, height: 28 });
  rightCluster.appendChild(permBtn);
  rightCluster.appendChild(nativeCtxBtn);
  rightCluster.appendChild(voiceBtn);
  footer.appendChild(leftCluster);
  footer.appendChild(rightCluster);
  composerCard.appendChild(editor);
  composerCard.appendChild(footer);
  dom.document.body.appendChild(composerCard);

  const composerDock = resolveActiveDockTarget({ mountMode: 'composer' });
  assert.ok(composerDock && composerDock.kind === 'composer');
  assert.equal(composerDock.targetContainer, rightCluster);
  assert.equal(composerDock.anchorNode, permBtn, 'Docks directly before permissions-selector-trigger even with custom preset label');

  // 2. SettingsView lightweight no_targets diagnostics with debounce & locale switching
  setI18nLanguage('en-US');
  const origDateNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  t.after(() => {
    Date.now = origDateNow;
  });

  uiStore.setState({ activeView: 'settings', monitorVisible: true });
  telemetryStore.setState({
    telemetry: {
      settings: { windowMountMode: 'dual', enableWindowOverlay: true, language: 'en-US' },
      windowBridge: { state: 'no_targets', enabled: true, targets: 0, aliveCount: 0 },
    },
  });

  const view = SettingsView({});
  try {
    const diagRow = view.el.querySelector('.settings-mount-diag');
    assert.ok(diagRow, 'SettingsView renders lightweight mount diagnostic row');
    assert.equal(diagRow.hasAttribute('hidden'), true, 'Diagnostic stays hidden during initial grace delay');

    // Advance past 12s grace window -> shows waiting-for-window message
    fakeNow += 13_000;
    telemetryStore.setState(
      {
        telemetry: {
          settings: { windowMountMode: 'dual', enableWindowOverlay: true, language: 'en-US' },
          windowBridge: { state: 'no_targets', enabled: true, targets: 0, aliveCount: 0, updatedAtMs: fakeNow },
        },
      },
      { sync: true }
    );
    assert.equal(diagRow.hasAttribute('hidden'), false);
    assert.match(diagRow.textContent, /waiting for a mountable main window/i);
    assert.equal(diagRow.classList.contains('is-warn'), false);

    // When targets > 0 & aliveCount === 0 -> switches to mount-failed warning message
    telemetryStore.setState(
      {
        telemetry: {
          settings: { windowMountMode: 'dual', enableWindowOverlay: true, language: 'en-US' },
          windowBridge: { state: 'no_targets', enabled: true, targets: 1, aliveCount: 0, updatedAtMs: fakeNow + 1000 },
        },
      },
      { sync: true }
    );
    assert.match(diagRow.textContent, /mounting has not succeeded yet/i);
    assert.equal(diagRow.classList.contains('is-warn'), true);

    // Locale switch updates diagnostic text immediately
    setI18nLanguage('zh-CN');
    await Promise.resolve();
    assert.match(diagRow.textContent, /已检测到主窗口/);

    // Recovery to active hides diagnostic immediately
    telemetryStore.setState(
      {
        telemetry: {
          settings: { windowMountMode: 'dual', enableWindowOverlay: true, language: 'zh-CN' },
          windowBridge: { state: 'active', enabled: true, targets: 1, aliveCount: 1, updatedAtMs: fakeNow + 2000 },
        },
      },
      { sync: true }
    );
    assert.equal(diagRow.hasAttribute('hidden'), true);

    // Tab-switch debounce reset (Should Fix #8):
    // Start no_targets -> leave Settings -> recover to active -> new no_targets -> return to Settings after 10ms -> MUST stay hidden!
    telemetryStore.setState(
      {
        telemetry: {
          settings: { windowMountMode: 'dual', enableWindowOverlay: true, language: 'en-US' },
          windowBridge: { state: 'no_targets', enabled: true, targets: 0, aliveCount: 0, updatedAtMs: fakeNow + 3000 },
        },
      },
      { sync: true }
    );
    uiStore.setState({ activeView: 'overview', monitorVisible: true }, { sync: true });
    fakeNow += 15_000;
    telemetryStore.setState(
      {
        telemetry: {
          settings: { windowMountMode: 'dual', enableWindowOverlay: true, language: 'en-US' },
          windowBridge: { state: 'active', enabled: true, targets: 1, aliveCount: 1, updatedAtMs: fakeNow },
        },
      },
      { sync: true }
    );
    fakeNow += 1000;
    telemetryStore.setState(
      {
        telemetry: {
          settings: { windowMountMode: 'dual', enableWindowOverlay: true, language: 'en-US' },
          windowBridge: { state: 'no_targets', enabled: true, targets: 0, aliveCount: 0, updatedAtMs: fakeNow },
        },
      },
      { sync: true }
    );
    fakeNow += 10;
    uiStore.setState({ activeView: 'settings', monitorVisible: true }, { sync: true });
    assert.equal(
      diagRow.hasAttribute('hidden'),
      true,
      'Fresh no_targets episode after hidden recovery resets debounce timer instead of flashing immediately'
    );
    fakeNow += 13_000;
    telemetryStore.setState(
      {
        telemetry: {
          settings: { windowMountMode: 'dual', enableWindowOverlay: true, language: 'en-US' },
          windowBridge: { state: 'no_targets', enabled: true, targets: 0, aliveCount: 0, updatedAtMs: fakeNow },
        },
      },
      { sync: true }
    );
    assert.equal(diagRow.hasAttribute('hidden'), false);
  } finally {
    view.destroy();
  }
});

test('Window bridge review regressions: disable revokes HTTP origins while CDP unreachable, per-port grace expiry, stop() vs startup race, unanchored IDE page guard, and live navigation guards', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-review-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. stop() racing with ensureBridgeServer() leaves running === false (Should Fix #4)
  {
    const raceCtrl = createWindowBridgeController({
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      readAssetFn: async () => '',
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
      getBundleVersionFn: () => '1.3.4:1',
    });
    const startP = raceCtrl.ensureBridgeServer();
    await raceCtrl.stop();
    await startP;
    assert.equal(raceCtrl.getBridgeInfo().running, false, 'Server does not remain running when stop() races ensureBridgeServer()');
  }

  // 2. Remote RPC expression enforces expectedOrigin (Should Fix #5)
  {
    const expr = buildWindowRemoteRpcExpression('GetUserStatus', {}, 2000, 'http://127.0.0.1:56117');
    const badCtx = vm.createContext({
      window: { location: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000', protocol: 'http:' } },
    });
    const res = await vm.runInContext(expr, badCtx);
    assert.equal(res.ok, false);
    assert.match(res.error, /origin mismatch/i);
  }

  // 3. Multi-port per-port ownership, request-time grace expiry, disable while CDP unreachable, and unanchored IDE page rejection (#2, #3, #5)
  const makeCtx = (href, appConfig, selectors = []) => {
    const u = new URL(href);
    const selSet = new Set(selectors);
    const ctxObj = {
      location: { origin: u.origin, pathname: u.pathname, search: u.search, href: u.href },
      innerWidth: 1558,
      innerHeight: 930,
      __APP_CONFIG__: appConfig,
      document: {
        title: appConfig ? 'Antigravity' : 'Unrelated',
        hidden: false,
        querySelector: (sel) => (selSet.has(sel) ? {} : null),
      },
    };
    ctxObj.window = ctxObj;
    return vm.createContext(ctxObj);
  };

  const ctxA = makeCtx(
    'http://127.0.0.1:56201/',
    { productName: 'Antigravity', appVersion: '2.40.0', csrfToken: 'csrf-a' },
    ['[class*="@container/titlebar"]']
  );
  const ctxB = makeCtx(
    'http://127.0.0.1:56202/',
    { productName: 'Antigravity', appVersion: '2.40.0', csrfToken: 'csrf-b' },
    ['[class*="@container/titlebar"]']
  );
  const wbCtx = makeCtx(
    'vscode-file://vscode-app/c:/Antigravity%20IDE/workbench.html',
    null,
    []
  );
  const fakeExtPageCtx = makeCtx('http://127.0.0.1:56299/?extensionView=true', null, []);

  let portAUp = true;
  let portBHasWindow = true;
  let portBUp = true;
  let exposeIdeWithFakeExt = false;
  let overlayEnabled = true;
  let mountMode = 'dual';
  let triggerRebindNav = false;
  let triggerDeliverNav = false;
  let rebindRpcDelivered = false;

  const makeCdpServer = (handler) => {
    const srv = http.createServer(handler);
    return srv;
  };

  const cdpA = makeCdpServer((req, res) => {
    if (!portAUp) {
      res.writeHead(500);
      res.end();
      return;
    }
    const p = cdpA.address().port;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify([
        {
          id: 'winA',
          type: 'page',
          url: 'http://127.0.0.1:56201/',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/winA`,
        },
      ])
    );
  });

  const cdpB = makeCdpServer((req, res) => {
    if (!portBUp) {
      res.writeHead(500);
      res.end();
      return;
    }
    const p = cdpB.address().port;
    const list = [];
    if (portBHasWindow) {
      list.push({
        id: 'winB',
        type: 'page',
        url: 'http://127.0.0.1:56202/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/winB`,
      });
    }
    if (exposeIdeWithFakeExt) {
      list.push(
        {
          id: 'WB-SOLO',
          type: 'page',
          url: 'vscode-file://vscode-app/c:/Antigravity%20IDE/workbench.html',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/WB-SOLO`,
        },
        {
          id: 'FAKE-EXT',
          type: 'page',
          url: 'http://127.0.0.1:56299/?extensionView=true',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/FAKE-EXT`,
        }
      );
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
  });

  await new Promise((r) => cdpA.listen(0, '127.0.0.1', r));
  await new Promise((r) => cdpB.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => cdpA.close(r));
    await new Promise((r) => cdpB.close(r));
  });

  const ctxMap = new Map([
    ['winA', ctxA],
    ['winB', ctxB],
    ['WB-SOLO', wbCtx],
    ['FAKE-EXT', fakeExtPageCtx],
  ]);

  class ReviewMockWs {
    constructor(url) {
      this.pageId = String(url).split('/').pop();
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(evt, fn) {
      const arr = this.listeners.get(evt) || [];
      arr.push(fn);
      this.listeners.set(evt, arr);
    }
    _emit(evt, payload) {
      for (const fn of this.listeners.get(evt) || []) fn(payload);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const expr = String(msg.params?.expression || '');
      const ctx = ctxMap.get(this.pageId);
      if (this.pageId === 'winA' && triggerRebindNav && expr.includes('updateBridge')) {
        ctx.location.origin = 'http://127.0.0.1:3000';
      }
      if (this.pageId === 'winA' && triggerDeliverNav && expr.includes('deliverRpc')) {
        ctx.location.origin = 'http://127.0.0.1:3000';
      }
      const val = ctx ? vm.runInContext(expr, ctx) : undefined;
      queueMicrotask(() =>
        this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }) })
      );
    }
    close() {}
  }

  const mockAppJs = `
    (() => {
      const br = window.__AGUsageMonitorBridge;
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => true,
        getDockKind: () => 'flow',
        updateBridge: (next) => { Object.assign(br, next); },
        deliverRpc: () => { window.__rpcDelivered = true; },
        dispose: () => {},
      };
    })();
  `;

  const ctrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, contentType: 'application/json', body: '{"ok":true}' }),
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
    getSettingsFn: () => ({ enableWindowOverlay: overlayEnabled, windowMountMode: mountMode }),
    getBundleVersionFn: () => '1.3.4:10',
    getLocalHubPortsFn: () => ({
      allPorts: new Set([56201, 56202]),
      httpPorts: new Set([56201, 56202]),
      httpsPorts: new Set(),
      csrfTokens: new Set(['csrf-a', 'csrf-b']),
    }),
    env: {
      ANTIGRAVITY_DEVTOOLS_PORT: `${cdpA.address().port},${cdpB.address().port}`,
    },
    WebSocketImpl: ReviewMockWs,
  });
  t.after(() => ctrl.stop().catch(() => {}));

  const s1 = await ctrl.syncAllWindows();
  assert.equal(s1.aliveCount, 2);
  const { port, token } = ctrl.getBridgeInfo();

  // Partial CDP outage: port A unreachable while port B is reachable and closed winB ->
  // winB's origin is revoked immediately, while winA stays within grace window!
  portAUp = false;
  portBHasWindow = false;
  await ctrl.syncAllWindows();
  const resBClosed = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
    headers: { Origin: 'http://127.0.0.1:56202', 'X-Usage-Monitor-Token': token },
  });
  assert.equal(resBClosed.status, 403, 'Closed window on reachable port B is revoked even when port A is unreachable');
  const resAGrace = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
    headers: { Origin: 'http://127.0.0.1:56201', 'X-Usage-Monitor-Token': token },
  });
  assert.equal(resAGrace.status, 200, 'Origin on transiently unreachable port A stays within grace window');

  // Advancing clock > 15s revokes grace-retained origin AT REQUEST TIME without another poll!
  const origDateNow = Date.now;
  let fakeNow = origDateNow() + 20_000;
  Date.now = () => fakeNow;
  try {
    const resAExpired = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
      headers: { Origin: 'http://127.0.0.1:56201', 'X-Usage-Monitor-Token': token },
    });
    assert.equal(resAExpired.status, 403, 'Grace-retained HTTP origin expires at request time without another poll');
  } finally {
    Date.now = origDateNow;
  }

  // Re-establish winA, then disconnect BOTH CDP ports and disable overlay -> origin MUST be revoked immediately!
  portAUp = true;
  await ctrl.syncAllWindows();
  const resARestored = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
    headers: { Origin: 'http://127.0.0.1:56201', 'X-Usage-Monitor-Token': token },
  });
  assert.equal(resARestored.status, 200);

  portAUp = false;
  portBUp = false;
  overlayEnabled = false;
  await ctrl.notifySettingChanged(false);
  const resAfterDisable = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
    headers: { Origin: 'http://127.0.0.1:56201', 'X-Usage-Monitor-Token': token },
  });
  assert.equal(resAfterDisable.status, 403, 'Disabling overlay revokes HTTP origins even when CDP is unreachable');

  // Unanchored synthetic page with ?extensionView=true in composer mode MUST NOT get origin grant or injection (Blocker #2)
  overlayEnabled = true;
  mountMode = 'composer';
  portBUp = true;
  exposeIdeWithFakeExt = true;
  await ctrl.syncAllWindows();
  assert.equal(fakeExtPageCtx.__AGUsageMonitorBridge, undefined, 'Unanchored fake extensionView page is never injected');
  const fakeExtOriginRes = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
    headers: { Origin: 'http://127.0.0.1:56299', 'X-Usage-Monitor-Token': token },
  });
  assert.equal(fakeExtOriginRes.status, 403, 'Unanchored fake extensionView page never receives dynamic HTTP origin grant');

  // Rebind & RPC delivery navigation guards (Should Fix #5)
  exposeIdeWithFakeExt = false;
  mountMode = 'dual';
  portAUp = true;
  await ctrl.syncAllWindows();
  // Trigger rebind mismatch: force port mismatch in bridge + navigate during rebind
  ctxA.__AGUsageMonitorBridge.port = 1;
  ctxA.__AGUsageMonitorBridge.rpcQueue = [{ id: 'rpc-1', path: '/api/telemetry', method: 'GET' }];
  ctxA.__rpcDelivered = false;
  triggerRebindNav = true;
  const rebindRes = await ctrl.syncAllWindows();
  assert.equal(rebindRes.aliveCount, 0, 'Failed rebind on navigated page does not count as alive');
  assert.equal(ctxA.__rpcDelivered, false, 'Failed rebind aborts before RPC relay');
  triggerRebindNav = false;

  // Restore origin, test RPC delivery navigation guard specifically
  ctxA.location.origin = 'http://127.0.0.1:56201';
  ctxA.__AGUsageMonitorBridge.port = port;
  ctxA.__AGUsageMonitorBridge.rpcQueue = [{ id: 'rpc-2', path: '/api/telemetry', method: 'GET' }];
  ctxA.__rpcDelivered = false;
  triggerDeliverNav = true;
  const deliverRes = await ctrl.syncAllWindows();
  assert.equal(deliverRes.aliveCount, 0, 'Navigated page during RPC delivery aborts cleanly');
  assert.equal(ctxA.__rpcDelivered, false, 'RPC results are not delivered after mid-flight navigation');
  triggerDeliverNav = false;

  // Probe identity guard runs BEFORE draining rpcQueue (Round-2 P2 #5)
  ctxA.location.origin = 'http://127.0.0.1:3000';
  ctxA.__AGUsageMonitorBridge.rpcQueue = [{ id: 'rpc-preserved', path: '/api/telemetry', method: 'GET' }];
  const mismatchProbeRes = await ctrl.syncAllWindows();
  assert.equal(mismatchProbeRes.aliveCount, 0);
  assert.equal(
    ctxA.__AGUsageMonitorBridge.rpcQueue.length,
    1,
    'Mismatched window rpcQueue is NOT drained during probe'
  );
  assert.equal(ctxA.__AGUsageMonitorBridge.rpcQueue[0].id, 'rpc-preserved');
  ctxA.location.origin = 'http://127.0.0.1:56201';
  assert.equal(rebindRpcDelivered, false);
});

test('Window bridge round-2 review regressions: disable invalidates in-flight sync, stop aborts pending injection WS, rejected unanchored IDE chat does not hijack route, and multi-tunnel SSH failover uses per-target origin', async (t) => {
  const { registerRemoteEndpoint, pruneStaleRemoteEndpoints } = await import(
    '../backend/endpoint-registry.mjs'
  );
  t.after(() => pruneStaleRemoteEndpoints(new Set()));

  // 1. Multi-tunnel SSH failover uses each registered target's own origin (Round-2 P1 #3)
  {
    pruneStaleRemoteEndpoints(new Set());
    const ep = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:56301',
      baseUrl: 'http://127.0.0.1:56301',
      wsUrl: 'ws://127.0.0.1:9333/devtools/page/ssh-dead',
      stableHostKey: 'multi-tunnel-host',
      label: 'multi-tunnel-host',
    });
    registerRemoteEndpoint({
      origin: 'http://127.0.0.1:56302',
      baseUrl: 'http://127.0.0.1:56302',
      wsUrl: 'ws://127.0.0.1:9333/devtools/page/ssh-live',
      stableHostKey: 'multi-tunnel-host',
      label: 'multi-tunnel-host',
    });
    // Force endpoint-wide origin to the first port so a shared expectedOrigin would fail on ssh-live (56302)
    ep.origin = 'http://127.0.0.1:56301';
    ep.baseUrl = 'http://127.0.0.1:56301';

    class MultiTunnelWs {
      constructor(url) {
        this.url = url;
        this.listeners = new Map();
        queueMicrotask(() => {
          if (this.url.endsWith('/ssh-dead')) {
            this._emit('error', new Error('target dead'));
          } else {
            this._emit('open', {});
          }
        });
      }
      addEventListener(evt, fn) {
        const arr = this.listeners.get(evt) || [];
        arr.push(fn);
        this.listeners.set(evt, arr);
      }
      _emit(evt, payload) {
        for (const fn of this.listeners.get(evt) || []) fn(payload);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        const liveCtx = vm.createContext({
          window: {
            location: { origin: 'http://127.0.0.1:56302', host: '127.0.0.1:56302', protocol: 'http:' },
            __APP_CONFIG__: { csrfToken: 't2' },
            fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, from: '56302' }) }),
          },
        });
        Promise.resolve(vm.runInContext(msg.params.expression, liveCtx)).then((val) => {
          this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }) });
        });
      }
      close() {}
    }

    const rpcCtrl = createWindowBridgeController({
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      readAssetFn: async () => '',
      WebSocketImpl: MultiTunnelWs,
    });
    const rpcData = await rpcCtrl.invokeRemoteWindowRpc(ep, 'GetUserStatus', {}, 2000);
    assert.deepEqual(rpcData, { ok: true, from: '56302' }, 'Failover sibling on port 56302 succeeds with its own target origin');
  }

  // 2. Disable invalidates in-flight sync + stop({ disposeWindows: true }) aborts pending injection WS + rejected unanchored chat does not hijack workbench route
  const rejectedConvId = '99999999-8888-7777-6666-555555555555';
  const makeCtx = (href, appConfig, selectors = []) => {
    const u = new URL(href);
    const selSet = new Set(selectors);
    const ctxObj = {
      location: { origin: u.origin, pathname: u.pathname, search: u.search, href: u.href },
      innerWidth: 1558,
      innerHeight: 930,
      __APP_CONFIG__: appConfig,
      document: {
        title: appConfig ? 'Antigravity' : 'Unrelated',
        hidden: false,
        querySelector: (sel) => (selSet.has(sel) ? {} : null),
      },
    };
    ctxObj.window = ctxObj;
    return vm.createContext(ctxObj);
  };

  const deskCtx = makeCtx(
    'http://127.0.0.1:56311/',
    { productName: 'Antigravity', appVersion: '2.40.0', csrfToken: 'csrf-311' },
    ['[class*="@container/titlebar"]']
  );
  const wbCtx = makeCtx('vscode-file://vscode-app/c:/Antigravity%20IDE/workbench.html', null, []);
  const fakeChatCtx = makeCtx(`http://127.0.0.1:56399/c/${rejectedConvId}?extensionView=true`, null, []);

  let mode = 'disable-race';
  const cdpSrv = http.createServer((req, res) => {
    const p = cdpSrv.address().port;
    const list =
      mode === 'rejected-route'
        ? [
            {
              id: 'WB-R2',
              type: 'page',
              url: 'vscode-file://vscode-app/c:/Antigravity%20IDE/workbench.html',
              webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/WB-R2`,
            },
            {
              id: 'FAKE-CHAT-R2',
              type: 'page',
              url: `http://127.0.0.1:56399/c/${rejectedConvId}?extensionView=true`,
              webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/FAKE-CHAT-R2`,
            },
          ]
        : [
            {
              id: 'DESK-R2',
              type: 'page',
              url: 'http://127.0.0.1:56311/',
              webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/DESK-R2`,
            },
          ];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
  });
  await new Promise((r) => cdpSrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => cdpSrv.close(r)));

  const ctxByPage = new Map([
    ['DESK-R2', deskCtx],
    ['WB-R2', wbCtx],
    ['FAKE-CHAT-R2', fakeChatCtx],
  ]);

  let releasePendingWsOpen = null;
  let holdNextDeskOpen = false;
  let deskWsOpenCount = 0;

  class ControllableWs {
    constructor(url) {
      this.pageId = String(url).split('/').pop();
      this.listeners = new Map();
      this.closed = false;
      const fireOpen = () => {
        if (!this.closed) this._emit('open', {});
      };
      if (this.pageId === 'DESK-R2' && holdNextDeskOpen) {
        holdNextDeskOpen = false;
        releasePendingWsOpen = fireOpen;
      } else {
        queueMicrotask(fireOpen);
      }
    }
    addEventListener(evt, fn) {
      const arr = this.listeners.get(evt) || [];
      arr.push(fn);
      this.listeners.set(evt, arr);
    }
    _emit(evt, payload) {
      for (const fn of this.listeners.get(evt) || []) fn(payload);
    }
    send(raw) {
      if (this.closed) return;
      const msg = JSON.parse(raw);
      if (this.pageId === 'DESK-R2') deskWsOpenCount += 1;
      const ctx = ctxByPage.get(this.pageId);
      const val = ctx ? vm.runInContext(msg.params.expression, ctx) : undefined;
      queueMicrotask(() => {
        if (!this.closed) {
          this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }) });
        }
      });
    }
    close() {
      this.closed = true;
    }
  }

  let enabledFlag = true;
  const prefetchedConvIds = [];
  const mockAppJs = `
    (() => {
      const br = window.__AGUsageMonitorBridge;
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => true,
        getDockKind: () => 'flow',
        dispose: () => { window.__disposed = true; },
      };
    })();
  `;

  const ctrl = createWindowBridgeController({
    handleApiRequest: async (pathname, method, data) => {
      if (pathname === '/api/telemetry') prefetchedConvIds.push(String(data?.conversationId || ''));
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    },
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
    getSettingsFn: () => ({ enableWindowOverlay: enabledFlag, windowMountMode: 'dual' }),
    getBundleVersionFn: () => '1.3.4:20',
    getLocalHubPortsFn: () => ({
      allPorts: new Set([56311]),
      httpPorts: new Set([56311]),
      httpsPorts: new Set(),
      csrfTokens: new Set(['csrf-311']),
    }),
    env: { ANTIGRAVITY_DEVTOOLS_PORT: String(cdpSrv.address().port) },
    WebSocketImpl: ControllableWs,
  });
  t.after(() => ctrl.stop().catch(() => {}));

  const { port } = await ctrl.ensureBridgeServer();

  // 2a. Disable while an enabled sync is paused in classify -> must NOT authorize origin or inject (Round-2 P1 #1)
  holdNextDeskOpen = true;
  const inflightEnabledSync = ctrl.syncAllWindows();
  await new Promise((r) => setTimeout(r, 15));
  enabledFlag = false;
  const disableSync = ctrl.notifySettingChanged(false);
  releasePendingWsOpen?.();
  await Promise.all([inflightEnabledSync, disableSync]);
  const optAfterDisable = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://127.0.0.1:56311' },
  });
  assert.equal(optAfterDisable.status, 403, 'Aborted in-flight enabled sync never restores HTTP origin after disable');
  assert.equal(deskCtx.__AGUsageMonitorBridge, undefined, 'Aborted in-flight enabled sync never injects after disable');

  // 2b. stop({ disposeWindows: true }) while injection WS is still opening -> aborts WS, no orphaned overlay (Round-2 P1 #2)
  delete deskCtx.__AGUsageMonitorOverlay;
  delete deskCtx.__AGUsageMonitorBridge;
  let wsCountForStopTest = 0;
  let release3rd = null;
  class StopRaceWs {
    constructor(url) {
      this.pageId = String(url).split('/').pop();
      this.listeners = new Map();
      this.closed = false;
      wsCountForStopTest += 1;
      const fireOpen = () => {
        if (!this.closed) this._emit('open', {});
      };
      // 1st WS: classifyExpr, 2nd WS: probeExpr, 3rd WS: injectionScript
      if (wsCountForStopTest === 3) {
        release3rd = fireOpen;
      } else {
        queueMicrotask(fireOpen);
      }
    }
    addEventListener(evt, fn) {
      const arr = this.listeners.get(evt) || [];
      arr.push(fn);
      this.listeners.set(evt, arr);
    }
    _emit(evt, payload) {
      for (const fn of this.listeners.get(evt) || []) fn(payload);
    }
    send(raw) {
      if (this.closed) return;
      const msg = JSON.parse(raw);
      const ctx = ctxByPage.get(this.pageId);
      const val = ctx ? vm.runInContext(msg.params.expression, ctx) : undefined;
      queueMicrotask(() => {
        if (!this.closed) {
          this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }) });
        }
      });
    }
    close() {
      this.closed = true;
    }
  }
  const stopCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, contentType: 'application/json', body: '{"ok":true}' }),
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'dual' }),
    getBundleVersionFn: () => '1.3.4:21',
    getLocalHubPortsFn: () => ({
      allPorts: new Set([56311]),
      httpPorts: new Set([56311]),
      httpsPorts: new Set(),
      csrfTokens: new Set(['csrf-311']),
    }),
    env: { ANTIGRAVITY_DEVTOOLS_PORT: String(cdpSrv.address().port) },
    WebSocketImpl: StopRaceWs,
  });
  const pendingInjectSync = stopCtrl.syncAllWindows();
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(release3rd, 'Injection WebSocket is pending open before stop()');
  await stopCtrl.stop({ disposeWindows: true });
  release3rd?.();
  await pendingInjectSync;
  assert.equal(deskCtx.__AGUsageMonitorOverlay, undefined, 'stop({ disposeWindows: true }) leaves no orphaned overlay from pending injection WS');
  assert.equal(stopCtrl.getBridgeInfo().running, false);

  // 2c. Rejected unanchored IDE chat page does NOT hijack workbench route or telemetry prefetch (Round-2 P2 #4)
  enabledFlag = true;
  mode = 'rejected-route';
  prefetchedConvIds.length = 0;
  await ctrl.syncAllWindows();
  assert.ok(
    !prefetchedConvIds.includes(rejectedConvId),
    'Rejected unanchored IDE chat UUID must not be used for workbench telemetry prefetch'
  );
  assert.notEqual(
    wbCtx.__AGUsageMonitorBridge?.hostRouteCascadeId,
    rejectedConvId,
    'Rejected unanchored IDE chat UUID must not become workbench hostRouteCascadeId'
  );

  // 2d. Enabled-to-enabled mount-mode change via CDP RPC delivers its RPC response cleanly (Round-3 P2)
  {
    let curMountMode = 'dual';
    let deliveredResponses = null;
    const rpcDeskCtx = makeCtx(
      'http://127.0.0.1:56322/',
      { productName: 'Antigravity', appVersion: '2.40.0', csrfToken: 'csrf-322' },
      ['[class*="@container/titlebar"]']
    );
    const rpcCdpSrv = http.createServer((req, res) => {
      const p = rpcCdpSrv.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'DESK-RPC',
            type: 'page',
            url: 'http://127.0.0.1:56322/',
            webSocketDebuggerUrl: `ws://127.0.0.1:${p}/devtools/page/DESK-RPC`,
          },
        ])
      );
    });
    await new Promise((r) => rpcCdpSrv.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => rpcCdpSrv.close(r)));

    class RpcModeWs {
      constructor() {
        this.listeners = new Map();
        queueMicrotask(() => this._emit('open', {}));
      }
      addEventListener(evt, fn) {
        const arr = this.listeners.get(evt) || [];
        arr.push(fn);
        this.listeners.set(evt, arr);
      }
      _emit(evt, payload) {
        for (const fn of this.listeners.get(evt) || []) fn(payload);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        const val = vm.runInContext(msg.params.expression, rpcDeskCtx);
        queueMicrotask(() =>
          this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }) })
        );
      }
      close() {}
    }

    const rpcAppJs = `
      (() => {
        const br = window.__AGUsageMonitorBridge;
        let curMode = br.mountMode;
        window.__AGUsageMonitorOverlay = {
          bundleVersion: br.bundleVersion,
          ensureAlive: () => true,
          getDockKind: () => curMode === 'composer' ? 'composer' : 'flow',
          getMountMode: () => curMode,
          applyMountMode: (m) => { curMode = m; },
          updateBridge: (next) => { Object.assign(br, next); },
          deliverRpc: (res) => { window.__deliveredRpc = res; },
          dispose: () => { window.__disposed = true; },
        };
      })();
    `;

    let rpcCtrl = null;
    let releaseBlockedRpc = null;
    let blockNextTelemetryRpc = false;
    rpcCtrl = createWindowBridgeController({
      handleApiRequest: async (pathname, method, data) => {
        if (pathname === '/api/settings' && method === 'POST') {
          curMountMode = data.windowMountMode || curMountMode;
          // Mirrors api-actions.mjs calling notifyWindowOverlaySetting(true) during CDP RPC execution
          void rpcCtrl.notifySettingChanged(true);
          return { status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, mode: curMountMode }) };
        }
        if (blockNextTelemetryRpc) {
          await new Promise((resolve) => {
            releaseBlockedRpc = resolve;
          });
        }
        return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
      },
      readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : rpcAppJs),
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: curMountMode }),
      getBundleVersionFn: () => '1.3.4:30',
      getLocalHubPortsFn: () => ({
        allPorts: new Set([56322]),
        httpPorts: new Set([56322]),
        httpsPorts: new Set(),
        csrfTokens: new Set(['csrf-322']),
      }),
      env: { ANTIGRAVITY_DEVTOOLS_PORT: String(rpcCdpSrv.address().port) },
      WebSocketImpl: RpcModeWs,
    });
    t.after(() => {
      releaseBlockedRpc?.();
      return rpcCtrl.stop().catch(() => {});
    });

    await rpcCtrl.syncAllWindows();
    rpcDeskCtx.__AGUsageMonitorBridge.rpcQueue = [
      { id: 'set-mode-1', path: '/api/settings', method: 'POST', body: { windowMountMode: 'composer' } },
    ];
    await rpcCtrl.syncAllWindows();
    deliveredResponses = rpcDeskCtx.__deliveredRpc;
    assert.ok(Array.isArray(deliveredResponses) && deliveredResponses.length === 1, 'Enabled-to-enabled CDP settings RPC delivers response');
    assert.equal(deliveredResponses[0].id, 'set-mode-1');
    assert.equal(deliveredResponses[0].ok, true);

    // 2e. stop({ disposeWindows: true }) does not hang behind a blocked RPC handler and disposes existing overlays promptly (Round-3 P1)
    blockNextTelemetryRpc = true;
    rpcDeskCtx.__disposed = false;
    rpcDeskCtx.__AGUsageMonitorBridge.rpcQueue = [
      { id: 'slow-rpc-1', path: '/api/telemetry', method: 'GET' },
    ];
    const slowSync = rpcCtrl.syncAllWindows();
    await new Promise((r) => setTimeout(r, 25));
    const stopStartMs = Date.now();
    await rpcCtrl.stop({ disposeWindows: true });
    const stopElapsedMs = Date.now() - stopStartMs;
    assert.equal(rpcDeskCtx.__disposed, true, 'Existing overlay is disposed promptly even when a non-WS RPC handler is blocked');
    assert.ok(stopElapsedMs < 1200, `stop({ disposeWindows: true }) finished within daemon budget (${stopElapsedMs}ms)`);
    releaseBlockedRpc?.();
    await slowSync;
  }
});
