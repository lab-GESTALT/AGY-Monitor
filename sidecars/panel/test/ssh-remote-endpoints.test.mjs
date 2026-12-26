import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildRemoteEndpointIdentity,
  clearRemoteEndpointRegistry,
  getRegisteredRemoteEndpoint,
  registerRemoteEndpoint,
} from '../backend/endpoint-registry.mjs';
import { callLsRpc } from '../backend/ls-rpc.mjs';
import {
  buildWindowRemoteRpcExpression,
  classifyWindowTargetEndpoint,
  createWindowBridgeController,
  extractRemoteHostMetadata,
  isConfirmedDesktopTarget,
} from '../backend/window-bridge.mjs';
import {
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  WINDOW_BRIDGE_KEY,
} from '../shared/window-bridge-protocol.mjs';
import { backendHarness } from './backend-harness.mjs';

test('Window classification strictly distinguishes local Desktop/IDE windows from SSH remote windows (including 2.33.0+ without csrfToken)', () => {
  const ideTarget = { isIdeWorkbench: true, url: 'vscode-file://vscode-app/workbench.html' };
  assert.equal(
    classifyWindowTargetEndpoint({
      target: ideTarget,
      probedInfo: { appConfig: { isRemoteControl: true, sshHost: 'remote-box' } },
    }).isRemote,
    false
  );

  // Local window matching local hub httpsPort stays local
  const localHubInfo = {
    allPorts: new Set([41000, 41001]),
    httpPorts: new Set([41000]),
    httpsPorts: new Set([41001]),
    csrfTokens: new Set(['local-csrf']),
  };
  const localWin = classifyWindowTargetEndpoint({
    target: { url: 'https://127.0.0.1:41001/c/11111111-1111-1111-1111-111111111111' },
    probedInfo: { origin: 'https://127.0.0.1:41001', csrfToken: '' },
    localHubInfo,
  });
  assert.equal(localWin.isRemote, false);
  assert.equal(localWin.endpointId, LOCAL_ENDPOINT_ID);

  // SSH window on a different loopback port with explicit sshHost -> remote with stableHostKey
  const sshWinExplicit = classifyWindowTargetEndpoint({
    target: { url: 'https://127.0.0.1:52001/c/22222222-2222-2222-2222-222222222222' },
    probedInfo: {
      origin: 'https://127.0.0.1:52001',
      csrfToken: 'remote-csrf',
      appConfig: { sshHost: 'fuxi-office-4090-test', isRemoteControl: true },
    },
    localHubInfo,
  });
  assert.equal(sshWinExplicit.isRemote, true);
  assert.equal(sshWinExplicit.stableHostKey, 'fuxi-office-4090-test');
  assert.equal(sshWinExplicit.hostLabel, 'fuxi-office-4090-test');

  // 2.33.0+ omitted csrfToken: different port when local httpsPort is known -> remote
  const sshWin233 = classifyWindowTargetEndpoint({
    target: { url: 'https://127.0.0.1:52002/c/33333333-3333-3333-3333-333333333333' },
    probedInfo: { origin: 'https://127.0.0.1:52002', csrfToken: '', appConfig: {} },
    localHubInfo,
  });
  assert.equal(sshWin233.isRemote, true);
  assert.equal(sshWin233.hostLabel, 'SSH:52002');

  // Guard against false positive: lone Desktop window when only httpPort is known (no hub_*.json httpsPort)
  const httpOnlyHubInfo = {
    allPorts: new Set([41000]),
    httpPorts: new Set([41000]),
    httpsPorts: new Set(),
    csrfTokens: new Set(['local-csrf']),
  };
  const loneLocalWin = classifyWindowTargetEndpoint({
    target: { url: 'https://127.0.0.1:41001/c/44444444-4444-4444-4444-444444444444' },
    probedInfo: { origin: 'https://127.0.0.1:41001', csrfToken: '', appConfig: {} },
    localHubInfo: httpOnlyHubInfo,
    confirmedLocalPorts: new Set(),
  });
  assert.equal(loneLocalWin.isRemote, false);

  // Antigravity 2.40.0 HTTP desktop window matching local httpPort -> local (with or without csrfToken)
  const localHttp240 = classifyWindowTargetEndpoint({
    target: { url: 'http://127.0.0.1:41000/c/55555555-5555-5555-5555-555555555555' },
    probedInfo: { origin: 'http://127.0.0.1:41000', csrfToken: '', appConfig: {} },
    localHubInfo: httpOnlyHubInfo,
    confirmedLocalPorts: new Set(),
  });
  assert.equal(localHttp240.isRemote, false);
  assert.equal(localHttp240.endpointId, LOCAL_ENDPOINT_ID);

  // HTTP-only Hub: different HTTP forwarded port (no csrfToken) -> remote SSH
  const sshHttp240 = classifyWindowTargetEndpoint({
    target: { url: 'http://127.0.0.1:52009/c/66666666-6666-6666-6666-666666666666' },
    probedInfo: { origin: 'http://127.0.0.1:52009', csrfToken: '', appConfig: {} },
    localHubInfo: httpOnlyHubInfo,
    confirmedLocalPorts: new Set(),
  });
  assert.equal(sshHttp240.isRemote, true);
  assert.equal(sshHttp240.hostLabel, 'SSH:52009');

  // Explicit SSH flag takes precedence even if port matches localHubInfo
  const explicitSshSamePort = classifyWindowTargetEndpoint({
    target: { url: 'http://127.0.0.1:41000/c/77777777-7777-7777-7777-777777777777' },
    probedInfo: {
      origin: 'http://127.0.0.1:41000',
      csrfToken: 'local-csrf',
      appConfig: { isRemoteControl: true, sshHost: 'remote-dev' },
    },
    localHubInfo: httpOnlyHubInfo,
  });
  assert.equal(explicitSshSamePort.isRemote, true);
  assert.equal(explicitSshSamePort.hostLabel, 'remote-dev');

  // extractRemoteHostMetadata cleans ssh-remote+ prefixes and title tags safely
  const meta = extractRemoteHostMetadata({ remoteAuthority: 'ssh-remote+gpu-node-1' }, 'Antigravity');
  assert.equal(meta.hasExplicitRemoteFlag, true);
  assert.equal(meta.stableHostKey, 'gpu-node-1');
  assert.equal(meta.hostLabel, 'gpu-node-1');
});

test('Per-endpoint backend isolation keeps local and multiple SSH windows completely independent (telemetry, analytics, quotas, cache rebuild, and 503 guard)', async () => {
  const nowIso = new Date().toISOString();
  const h = backendHarness({
    userStatus: { email: 'local@example.com', userTier: { name: 'Google AI Pro' } },
    summaries: {
      '11111111-1111-1111-1111-111111111111': {
        annotations: { title: 'Local Session' },
        stepCount: 1,
        lastModifiedTime: nowIso,
        status: 'IDLE',
      },
    },
    trajectories: {
      '11111111-1111-1111-1111-111111111111': {
        trajectory: {
          steps: [
            {
              metadata: {
                createdAt: nowIso,
                finishedGeneratingAt: nowIso,
                modelUsage: { model: 'MODEL_PLACEHOLDER_M427', inputTokens: 1000, outputTokens: 200 },
              },
              plannerResponse: { response: 'local reply' },
            },
          ],
        },
      },
    },
    deepStats: {
      accountName: 'local@example.com',
      perConvo: {
        'ide:99999999-9999-9999-9999-999999999999': {
          appSource: 'ide',
          entries: [{ ts: nowIso, inp: 5000, cache: 0, out: 500, model: 'MODEL_PLACEHOLDER_M427' }],
        },
      },
    },
  });

  const remoteA = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:53001',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-a',
    label: 'gpu-4090',
    stableHostKey: 'gpu-4090',
  });
  const remoteB = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:53002',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-b',
    label: 'cpu-node',
    stableHostKey: 'cpu-node',
  });

  const remoteRpcLog = [];
  h.setRemoteWindowRpcInvoker(async (endpoint, method, body) => {
    remoteRpcLog.push({ id: endpoint.id, method, body });
    if (endpoint.id === remoteA.id) {
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'remote-a@example.com', userTier: { name: 'Google AI Ultra' } } };
      }
      if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
      if (method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa': {
              annotations: { title: 'SSH-A Training Job' },
              stepCount: 1,
              lastModifiedTime: nowIso,
              status: 'IDLE',
            },
          },
        };
      }
      if (method === 'GetCascadeTrajectory') {
        return {
          trajectory: {
            steps: [
              {
                metadata: {
                  createdAt: nowIso,
                  finishedGeneratingAt: nowIso,
                  modelUsage: { model: 'MODEL_PLACEHOLDER_M427', inputTokens: 3000, outputTokens: 400 },
                },
                plannerResponse: { response: 'remote A reply' },
              },
            ],
          },
        };
      }
    }
    if (endpoint.id === remoteB.id) {
      if (method === 'GetUserStatus') {
        return { userStatus: { email: 'remote-b@example.com', userTier: { name: 'Google AI Pro' } } };
      }
      if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
      if (method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb': {
              annotations: { title: 'SSH-B Kernel Build' },
              stepCount: 1,
              lastModifiedTime: nowIso,
              status: 'IDLE',
            },
          },
        };
      }
      if (method === 'GetCascadeTrajectory') {
        return {
          trajectory: {
            steps: [
              {
                metadata: {
                  createdAt: nowIso,
                  finishedGeneratingAt: nowIso,
                  modelUsage: { model: 'MODEL_PLACEHOLDER_M427', inputTokens: 700, outputTokens: 100 },
                },
                plannerResponse: { response: 'remote B reply' },
              },
            ],
          },
        };
      }
    }
    throw new Error(`Unexpected remote RPC: ${endpoint.id} ${method}`);
  });

  // 1. Unregistered valid remote endpoint -> 503 retryable (never silently leaks local data)
  const pendingRes = await h.executeTelemetryAction({ range: 'today' }, { endpointId: 'remote:ssh-unregistered-1234' });
  assert.equal(pendingRes.status, 503);
  assert.equal(JSON.parse(pendingRes.body).retryable, true);

  // 2. Invalid endpointId -> 400
  const invalidRes = await h.executeTelemetryAction({ range: 'today' }, { endpointId: 'remote:../evil' });
  assert.equal(invalidRes.status, 400);

  // 3. Local, Remote A, Remote B telemetry are completely isolated
  const [localRes, resA, resB] = await Promise.all([
    h.executeTelemetryAction({ range: 'all' }),
    h.executeTelemetryAction({ range: 'all' }, { endpointId: remoteA.id }),
    h.executeTelemetryAction({ range: 'all' }, { endpointId: remoteB.id }),
  ]);
  assert.equal(localRes.status, 200);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);

  const localTel = JSON.parse(localRes.body);
  const telA = JSON.parse(resA.body);
  const telB = JSON.parse(resB.body);

  assert.equal(localTel.endpoint.id, LOCAL_ENDPOINT_ID);
  assert.equal(localTel.endpoint.isRemote, false);
  assert.equal(localTel.account, undefined);
  assert.equal(localTel.quotas, undefined);
  assert.equal(localTel.activeConversation.cascadeId, '11111111-1111-1111-1111-111111111111');
  // Local includes deepStats (5500) + local session (1200) = 6700
  assert.equal(localTel.consumption.account.totalTokens, 6700);

  assert.equal(telA.endpoint.id, remoteA.id);
  assert.equal(telA.endpoint.isRemote, true);
  assert.equal(telA.endpoint.label, 'gpu-4090');
  assert.equal(telA.account, undefined);
  assert.equal(telA.quotas, undefined);
  assert.equal(telA.activeConversation.cascadeId, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  // Remote A excludes local sessions & local deepStats: strictly 3400 tokens
  assert.equal(telA.consumption.account.totalTokens, 3400);
  assert.equal(telA.consumption.sourcesBreakdown[0].name, 'Antigravity SSH');

  assert.equal(telB.endpoint.id, remoteB.id);
  assert.equal(telB.endpoint.isRemote, true);
  assert.equal(telB.account, undefined);
  assert.equal(telB.quotas, undefined);
  assert.equal(telB.activeConversation.cascadeId, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  assert.equal(telB.consumption.account.totalTokens, 800);

  // 4. Rebuilding cache on remoteA clears ONLY remoteA, leaving local & remoteB caches intact
  assert.ok(h.getEndpointCacheStore(remoteA).getCachedTrajectory('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'));
  assert.ok(h.getEndpointCacheStore(remoteB).getCachedTrajectory('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'));
  const rebuildRes = h.executeRebuildCacheAction(undefined, { endpointId: remoteA.id });
  assert.equal(rebuildRes.status, 200);
  assert.equal(h.getEndpointCacheStore(remoteA).getCachedTrajectory('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'), undefined);
  assert.ok(h.getEndpointCacheStore(remoteB).getCachedTrajectory('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'));
  assert.ok(h.getCachedTrajectory('11111111-1111-1111-1111-111111111111'));
  assert.ok(remoteRpcLog.some((c) => c.id === remoteA.id && c.method === 'GetAllCascadeTrajectories'));
});

test('Tier-1 loopback HTTPS falls back with 60s circuit breaker to Tier-2 window RPC, and stateless window RPC falls back from fetch 401 to /connect-websocket', async () => {
  const h = backendHarness({});
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:54111',
    baseUrl: 'https://127.0.0.1:54111',
    csrfToken: 'stale-csrf',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-fallback',
    label: 'fallback-host',
    stableHostKey: 'fallback-host',
  });

  let tier1Calls = 0;
  let tier2Calls = 0;
  h.setLoopbackHttpsRequester((_opts, cb) => {
    tier1Calls += 1;
    const listeners = {};
    const req = {
      setTimeout() {},
      on(ev, fn) { listeners[ev] = fn; },
      write() {},
      end() {
        const resListeners = {};
        const res = {
          statusCode: 403,
          on(ev, fn) { resListeners[ev] = fn; },
        };
        cb(res);
        resListeners.data?.(Buffer.from('forbidden'));
        resListeners.end?.();
      },
      destroy() {},
    };
    return req;
  });
  h.setRemoteWindowRpcInvoker(async (_endpoint, method) => {
    tier2Calls += 1;
    if (method === 'GetUserStatus') return { userStatus: { email: 'tier2@example.com' } };
    if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: {} };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    return {};
  });

  const first = await h.executeTelemetryAction({ range: 'today' }, { endpointId: ep.id });
  assert.equal(first.status, 200);
  const firstBody = JSON.parse(first.body);
  assert.equal(firstBody.endpoint.id, ep.id);
  assert.equal(firstBody.account, undefined);
  assert.equal(firstBody.quotas, undefined);
  assert.equal(tier1Calls, 1); // Circuit breaker tripped after first 403!
  assert.ok(tier2Calls >= 2);

  // Subsequent poll skips Tier-1 completely while circuit breaker is open
  const prevTier1 = tier1Calls;
  await h.executeTelemetryAction({ range: 'today', force: '1' }, { endpointId: ep.id });
  assert.equal(tier1Calls, prevTier1);

  // Verify stateless window RPC expression: fetch 401 -> /connect-websocket fallback with clean ws.close()
  let wsClosed = false;
  let sentFrame = null;
  class MockConnectWebSocket {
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
      sentFrame = JSON.parse(raw);
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({
            streamId: sentFrame.streamId,
            payload: { userStatus: { email: 'ws-fallback@example.com' } },
          }),
        })
      );
    }
    close() {
      wsClosed = true;
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }
  const winCtx = vm.createContext({
    window: {
      location: new URL('https://127.0.0.1:54111/c/abc'),
      __APP_CONFIG__: {},
      fetch: async () => ({ ok: false, status: 401, text: async () => 'unauthorized' }),
      WebSocket: MockConnectWebSocket,
    },
    AbortSignal,
    setTimeout,
    clearTimeout,
  });
  const rpcRes = await vm.runInContext(
    buildWindowRemoteRpcExpression('GetUserStatus', {}, 2000),
    winCtx
  );
  assert.equal(rpcRes.ok, true);
  assert.equal(rpcRes.transport, 'ws');
  assert.equal(rpcRes.data.userStatus.email, 'ws-fallback@example.com');
  assert.equal(wsClosed, true);
  assert.equal(sentFrame.procedure, '/exa.language_server_pb.LanguageServerService/GetUserStatus');
});

test('CDP bridge classifies local + SSH windows simultaneously, prefetches per-endpoint initialTelemetry, routes X-Usage-Monitor-Endpoint header', async () => {
  clearRemoteEndpointRegistry();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-ssh-cdp-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');

  const localWinObj = {
    location: new URL('https://127.0.0.1:61001/c/11111111-1111-1111-1111-111111111111'),
    __APP_CONFIG__: { csrfToken: 'local-hub-csrf' },
    fetch: async (_u, init) => init,
    WebSocket: class { constructor(u) { this.url = u; } send(d) { return d; } },
    URL, TextEncoder, TextDecoder, Headers, Uint8Array, AbortSignal, setTimeout, clearTimeout,
  };
  localWinObj.window = localWinObj;
  localWinObj.globalThis = localWinObj;

  const sshWinObj = {
    location: new URL('https://127.0.0.1:62001/c/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
    __APP_CONFIG__: { isRemoteControl: true, sshHost: 'fuxi-office-4090-test' },
    fetch: async (_u, init) => init,
    WebSocket: class { constructor(u) { this.url = u; } send(d) { return d; } },
    URL, TextEncoder, TextDecoder, Headers, Uint8Array, AbortSignal, setTimeout, clearTimeout,
  };
  sshWinObj.window = sshWinObj;
  sshWinObj.globalThis = sshWinObj;

  const windowContexts = new Map([
    ['win-local', vm.createContext(localWinObj)],
    ['win-ssh', vm.createContext(sshWinObj)],
  ]);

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
        const ctx = windowContexts.get(this.targetId);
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

  const cdpHttpServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const cdpPort = cdpHttpServer.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'win-local',
            type: 'page',
            url: 'https://127.0.0.1:61001/c/11111111-1111-1111-1111-111111111111',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win-local`,
          },
          {
            id: 'win-ssh',
            type: 'page',
            url: 'https://127.0.0.1:62001/c/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/win-ssh`,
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

  const apiCalls = [];
  let overlayEnabled = false; // First verify sidebar mode still registers SSH + attaches context windows!
  const mockAppJs = `
    (() => {
      window.__AGUsageMonitorOverlay?.dispose?.();
      const br = window.__AGUsageMonitorBridge;
      let alive = true;
      window.__AGUsageMonitorOverlay = {
        bundleVersion: br.bundleVersion,
        ensureAlive: () => alive,
        updateBridge: (next) => { Object.assign(window.__AGUsageMonitorBridge, next); },
        dispose: () => { alive = false; },
      };
    })();
  `;

  const controller = createWindowBridgeController({
    handleApiRequest: async (pathname, method, data, ctx) => {
      apiCalls.push({ pathname, method, data, endpointId: ctx?.endpointId || LOCAL_ENDPOINT_ID });
      return {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          endpoint: { id: ctx?.endpointId || LOCAL_ENDPOINT_ID, isRemote: Boolean(ctx?.endpointId) },
          ok: true,
        }),
      };
    },
    readAssetFn: async (rel) => (rel === 'styles.css' ? ':host{}' : mockAppJs),
    getSettingsFn: () => ({
      enableWindowOverlay: overlayEnabled,
      windowMountMode: overlayEnabled ? 'dual' : 'sidebar',
    }),
    getBundleVersionFn: () => 'v-ssh-1',
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: portFile },
    WebSocketImpl: MockCdpWebSocket,
    getLocalHubPortsFn: () => ({
      allPorts: new Set([61000, 61001]),
      httpPorts: new Set([61000]),
      httpsPorts: new Set([61001]),
      csrfTokens: new Set(['local-hub-csrf']),
    }),
  });

  try {
    const sidebarSync = await controller.syncAllWindows();
    assert.equal(sidebarSync.enabled, false);
    assert.equal(sidebarSync.removed, 0);

    // 2. Enable overlay mode -> injects both windows with separate endpointIds & initialTelemetry
    overlayEnabled = true;
    const dualSync = await controller.syncAllWindows();
    assert.equal(dualSync.ok, true);
    assert.equal(dualSync.injected, 2);

    const localBridge = localWinObj[WINDOW_BRIDGE_KEY];
    const sshBridge = sshWinObj[WINDOW_BRIDGE_KEY];
    assert.equal(localBridge[WINDOW_BRIDGE_ENDPOINT_KEY], LOCAL_ENDPOINT_ID);
    assert.equal(localBridge.isRemoteEndpoint, false);
    assert.equal(localBridge.initialTelemetry.endpoint.id, LOCAL_ENDPOINT_ID);

    assert.match(sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY], /^remote:ssh-fuxi-office-4090-test-/);
    assert.equal(sshBridge.isRemoteEndpoint, true);
    assert.equal(sshBridge.endpointLabel, 'fuxi-office-4090-test');
    assert.equal(sshBridge.initialTelemetry.endpoint.id, sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY]);
    assert.ok(getRegisteredRemoteEndpoint(sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY]));

    const previousCalls = apiCalls.length;
    const remoteId = sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY];
    sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY] = LOCAL_ENDPOINT_ID;
    sshBridge.rpcQueue = [{ id: 'before-rebind', method: 'GET', path: '/api/telemetry' }];
    await controller.syncAllWindows();
    assert.equal(sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY], remoteId);
    assert.equal(sshBridge.rpcQueue.length, 0);
    assert.equal(apiCalls.length, previousCalls, 'discard requests captured before the rebind');
    sshBridge.rpcQueue.push({ id: 'after-rebind', method: 'GET', path: '/api/telemetry' });
    await controller.syncAllWindows();
    assert.equal(apiCalls.length, previousCalls + 1);
    assert.equal(apiCalls.at(-1).endpointId, remoteId);

    // 3. HTTP bridge routes X-Usage-Monitor-Endpoint header to the remote endpoint
    const { port, token } = controller.getBridgeInfo();
    const httpRes = await fetch(`http://127.0.0.1:${port}/api/telemetry?range=today`, {
      headers: {
        Origin: 'https://127.0.0.1:62001',
        'X-Usage-Monitor-Token': token,
        [WINDOW_BRIDGE_ENDPOINT_HEADER]: sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY],
      },
    });
    assert.equal(httpRes.status, 200);
    const body = await httpRes.json();
    assert.equal(body.endpoint.id, sshBridge[WINDOW_BRIDGE_ENDPOINT_KEY]);
    assert.equal(body.endpoint.isRemote, true);
  } finally {
    await controller.stop();
    clearRemoteEndpointRegistry();
    cdpHttpServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('httpClient attaches X-Usage-Monitor-Endpoint and does NOT downgrade to CDP on HTTP 503 retryable responses', async () => {
  const { callSidecarApi } = await import('../src/core/httpClient.js');
  const prevWindow = globalThis.window;
  const seenHeaders = [];
  const mockBridge = {
    port: 18765,
    token: 'tok-123',
    [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-gpu-1234567890ab',
    transportMode: 'http',
  };
  globalThis.window = {
    [WINDOW_BRIDGE_KEY]: mockBridge,
    fetch: async (_url, init) => {
      seenHeaders.push(init.headers);
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: 'Remote endpoint initializing', retryable: true }),
      };
    },
  };
  try {
    await assert.rejects(
      () => callSidecarApi('/api/telemetry?range=today', { abortKey: 'test-503' }),
      (err) => err.httpStatus === 503 && err.retryable === true
    );
    assert.equal(mockBridge.transportMode, 'http'); // Must NOT flip to slow CDP mode!
    assert.equal(seenHeaders[0][WINDOW_BRIDGE_ENDPOINT_HEADER], 'remote:ssh-gpu-1234567890ab');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('An authoritative local endpoint cannot be spoofed by a remote endpoint field in telemetry requests', async () => {
  const h = backendHarness({});
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:56101',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-telemetry',
    label: 'strict-remote',
    stableHostKey: 'strict-remote',
  });
  const spoofedRes = await h.dispatchBridgeApiRequest(
    '/api/telemetry',
    'GET',
    { endpointId: ep.id, range: 'today' },
    { endpointId: LOCAL_ENDPOINT_ID }
  );
  assert.equal(spoofedRes.status, 200);
  assert.equal(JSON.parse(spoofedRes.body).endpoint.id, LOCAL_ENDPOINT_ID);
});

test('Multi-window same-SSH-host preserves Tier-2 circuit breaker, clears stale CSRF on port change, fails over across live wsUrls, and guards pruning during inFlightCount > 0', async () => {
  const h = backendHarness({});
  const ep1 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57101',
    baseUrl: 'https://127.0.0.1:57101',
    csrfToken: 'tok-a',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w1',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  const ep2 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57102',
    baseUrl: 'https://127.0.0.1:57102',
    csrfToken: 'tok-b',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w2',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  assert.equal(ep1.id, ep2.id);
  assert.equal(ep1.targets.size, 2);

  // Tripping circuit breaker stays tripped across repeated polls alternating between the two known windows
  h.markRemoteEndpointPreferTier2(ep1, 60_000);
  assert.equal(h.shouldRemoteEndpointPreferTier2(ep1), true);
  h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57101',
    baseUrl: 'https://127.0.0.1:57101',
    csrfToken: 'tok-a',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w1',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57102',
    baseUrl: 'https://127.0.0.1:57102',
    csrfToken: 'tok-b',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w2',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  assert.equal(h.shouldRemoteEndpointPreferTier2(ep1), true);

  // Reconnecting to a brand new port without CSRF clears stale csrfToken
  h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:57999',
    baseUrl: 'https://127.0.0.1:57999',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/w1',
    label: 'shared-ssh',
    stableHostKey: 'shared-ssh',
  });
  assert.equal(ep1.csrfToken, '');

  // inFlightCount > 0 blocks pruning even when TTL=0; dropping to 0 allows clean prune
  h.trackEndpointRequestStart(ep1);
  ep1.lastSeenMs = Date.now() - 120_000;
  h.pruneStaleRemoteEndpoints(new Set(), 1000);
  assert.ok(h.getRegisteredRemoteEndpoint(ep1.id));
  h.trackEndpointRequestEnd(ep1);
  let flushOk = false;
  ep1.store.hasPendingTrajectoryCacheSave = () => true;
  ep1.store.flushTrajectoryCacheNow = () => flushOk;
  h.pruneStaleRemoteEndpoints(new Set(), 1000);
  assert.equal(h.getRegisteredRemoteEndpoint(ep1.id), ep1, 'retry dirty data on the next prune');
  flushOk = true;
  h.pruneStaleRemoteEndpoints(new Set(), 1000);
  assert.equal(h.getRegisteredRemoteEndpoint(ep1.id), null);
});

test('ls-rpc security & transport guards: rejects non-allowlisted RPCs, non-loopback HTTPS, oversized Tier-1 responses, and avoids circuit-breaking on GetCascadeTrajectory 404', async () => {
  const h = backendHarness({});
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:58101',
    baseUrl: 'https://127.0.0.1:58101',
    csrfToken: 'tok-sec',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/sec',
    label: 'sec-host',
    stableHostKey: 'sec-host',
  });

  // 1. Disallowed mutating RPC method rejected immediately
  await assert.rejects(
    () => h.callLsRpc('SendUserCascadeMessage', {}, 1000, ep),
    /not allowed on remote endpoints/i
  );

  await assert.rejects(
    () => h.callLsRpc('SendUserCascadeMessage'),
    /not allowed on the local endpoint/i
  );
  assert.throws(
    () => buildWindowRemoteRpcExpression('SendUserCascadeMessage'),
    /not allowed on remote endpoints/i
  );
  assert.equal(h.state.calls.length, 0);

  // 1b. Read-only RPC transports disable HTTP redirects so 307/308 cannot escape the allowlist
  const windowFetchInits = [];
  const winRedirectCtx = vm.createContext({
    window: {
      location: { origin: 'http://127.0.0.1:58102', host: '127.0.0.1:58102', protocol: 'http:' },
      __APP_CONFIG__: { csrfToken: 'tok-redirect' },
      fetch: async (_url, init) => {
        windowFetchInits.push(init);
        return { ok: true, status: 200, json: async () => ({ userStatus: {} }) };
      },
    },
    AbortSignal,
  });
  const winRpcRes = await vm.runInContext(
    buildWindowRemoteRpcExpression('GetUserStatus', {}, 2000),
    winRedirectCtx
  );
  assert.equal(winRpcRes.ok, true);
  assert.equal(windowFetchInits.length, 1);
  assert.equal(windowFetchInits[0].redirect, 'error');

  const redirectReceivedPaths = [];
  const redirectServer = http.createServer((req, res) => {
    redirectReceivedPaths.push(req.url);
    res.writeHead(307, {
      Location: '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
    });
    res.end();
  });
  await new Promise((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
  try {
    const { port: redirectPort } = redirectServer.address();
    const redirectEp = registerRemoteEndpoint({
      origin: `http://127.0.0.1:${redirectPort}`,
      baseUrl: `http://127.0.0.1:${redirectPort}`,
      csrfToken: 'tok-redirect',
      wsUrl: `ws://127.0.0.1:9222/devtools/page/redirect-${redirectPort}`,
      label: 'redirect-host',
      stableHostKey: `redirect-${redirectPort}`,
    });
    await assert.rejects(
      () => callLsRpc('GetUserStatus', {}, 2000, redirectEp),
      /redirect|fetch failed/i
    );
    assert.deepEqual(redirectReceivedPaths, [
      '/exa.language_server_pb.LanguageServerService/GetUserStatus',
    ]);
  } finally {
    clearRemoteEndpointRegistry();
    await new Promise((resolve) => redirectServer.close(resolve));
  }

  // 2. GetCascadeTrajectory 404 does NOT trip Tier-2 circuit breaker
  let tier2Invoked = false;
  h.setRemoteWindowRpcInvoker(async () => {
    tier2Invoked = true;
    return {};
  });
  h.setLoopbackHttpsRequester((_opts, cb) => ({
    setTimeout() {},
    on() {},
    write() {},
    end() {
      const resListeners = {};
      cb({ statusCode: 404, on(ev, fn) { resListeners[ev] = fn; } });
      resListeners.data?.(Buffer.from('not found'));
      resListeners.end?.();
    },
    destroy() {},
  }));
  await assert.rejects(
    () => h.callLsRpc('GetCascadeTrajectory', { cascadeId: 'missing' }, 1000, ep),
    /failed \(404\)/i
  );
  assert.equal(tier2Invoked, false);
  assert.equal(h.shouldRemoteEndpointPreferTier2(ep), false);

  // 3. Oversized Tier-1 response (>32MB) rejects cleanly without resolving truncated body
  h.setRemoteWindowRpcInvoker(null);
  h.setLoopbackHttpsRequester((_opts, cb) => ({
    setTimeout() {},
    on() {},
    write() {},
    end() {
      const resListeners = {};
      cb({ statusCode: 200, on(ev, fn) { resListeners[ev] = fn; } });
      resListeners.data?.(Buffer.alloc(33 * 1024 * 1024));
      resListeners.end?.();
    },
    destroy() {},
  }));
  await assert.rejects(
    () => h.callLsRpc('GetUserStatus', {}, 1000, ep),
    /exceeded size limit/i
  );
});

test('Multi-window Tier-2 failover switches from a dead wsUrl to a live wsUrl on the same SSH host', async () => {
  clearRemoteEndpointRegistry();
  const ep = registerRemoteEndpoint({
    origin: 'https://127.0.0.1:59101',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/dead-win',
    label: 'failover-ssh',
    stableHostKey: 'failover-ssh',
  });
  // Register second live window slightly later (or higher lastSeenMs); simulate first attempt failing
  registerRemoteEndpoint({
    origin: 'https://127.0.0.1:59101',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/live-win',
    label: 'failover-ssh',
    stableHostKey: 'failover-ssh',
  });
  ep.targets.get('ws://127.0.0.1:9222/devtools/page/dead-win').lastSeenMs = Date.now() + 1000;

  const attemptedTargets = [];
  class FailoverMockWS {
    constructor(url) {
      this.url = url;
      this.targetId = url.split('/').pop();
      this.listeners = new Map();
      attemptedTargets.push(this.targetId);
      queueMicrotask(() => {
        if (this.targetId === 'dead-win') {
          this._emit('error', new Error('target closed'));
        } else {
          this._emit('open', {});
        }
      });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({
            id: msg.id,
            result: {
              result: { value: { ok: true, status: 200, data: { userStatus: { email: 'live@ssh' } } } },
            },
          }),
        })
      );
    }
    close() {}
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const controller = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    WebSocketImpl: FailoverMockWS,
  });
  try {
    const out = await controller.invokeRemoteWindowRpc(ep, 'GetUserStatus', {}, 1500);
    assert.deepEqual(attemptedTargets, ['dead-win', 'live-win']);
    assert.equal(out.userStatus.email, 'live@ssh');
  } finally {
    await controller.stop();
    clearRemoteEndpointRegistry();
  }
});

test('Multi-file atomic cache writes preserve independent local and remote_caches files without clobbering byte reuse', async () => {
  const { writeTrajectoryCacheFile } = await import('../backend/trajectory-cache-file.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wm-multicache-'));
  const localFile = path.join(tmpDir, 'trajectory_usage_cache.json');
  const remoteFile = path.join(tmpDir, 'ssh-gpu-abcdef123456.json');
  try {
    const localSteps = [{ stepIndex: 1, inputTokens: 111, outputTokens: 22 }];
    const remoteSteps = [{ stepIndex: 1, inputTokens: 999, outputTokens: 88 }];
    writeTrajectoryCacheFile(localFile, { c1: { title: 'local', steps: localSteps } });
    writeTrajectoryCacheFile(remoteFile, { r1: { title: 'remote', steps: remoteSteps } });
    // Interleaved second writes keep exact data integrity in both files
    writeTrajectoryCacheFile(localFile, { c1: { title: 'local-v2', steps: localSteps } });
    writeTrajectoryCacheFile(remoteFile, { r1: { title: 'remote-v2', steps: remoteSteps } });

    const parsedLocal = JSON.parse(fs.readFileSync(localFile, 'utf8'));
    const parsedRemote = JSON.parse(fs.readFileSync(remoteFile, 'utf8'));
    assert.equal(parsedLocal.c1.title, 'local-v2');
    assert.equal(parsedLocal.c1.steps[0].inputTokens, 111);
    assert.equal(parsedRemote.r1.title, 'remote-v2');
    assert.equal(parsedRemote.r1.steps[0].inputTokens, 999);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WindowOverlayShell updateBridge rejects stale CDP rpcQueue on endpoint switch and TopSessionHeader renders SSH badge', async () => {
  const { createMockDom } = await import('./mock-dom.mjs');
  const bundleCode = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const { document } = createMockDom();
  let fetchSeq = 0;
  let staleRejected = false;
  const staleRpcPending = new Map([
    ['old-req-1', { resolve: () => {}, reject: () => { staleRejected = true; } }],
  ]);
  const mockWin = {
    innerWidth: 1280,
    innerHeight: 820,
    location: { pathname: '/c/11111111-2222-3333-4444-555555555555', search: '' },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '', display: 'flex', flexDirection: 'row' }),
    [WINDOW_BRIDGE_KEY]: {
      port: 19001,
      token: 'tok-overlay',
      bundleVersion: 'v-ui-1',
      mountMode: 'dual',
      [WINDOW_BRIDGE_ENDPOINT_KEY]: LOCAL_ENDPOINT_ID,
      isRemoteEndpoint: false,
      endpointLabel: '',
      stylesCss: ':host{}',
      rpcQueue: [{ id: 'old-req-1', path: '/api/telemetry', method: 'GET' }],
      rpcPending: staleRpcPending,
    },
    fetch: async (_url, init) => {
      const seq = ++fetchSeq;
      const epHeader = init?.headers?.[WINDOW_BRIDGE_ENDPOINT_HEADER] || LOCAL_ENDPOINT_ID;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          endpoint: {
            id: epHeader,
            isRemote: epHeader !== LOCAL_ENDPOINT_ID,
            label: epHeader !== LOCAL_ENDPOINT_ID ? 'gpu-4090' : '',
          },
          account: { status: 'signedIn', email: `${epHeader}@example.com` },
          conversations: [],
          runningConversations: [],
          activeConversation: { cascadeId: `conv-${seq}`, title: `Title-${epHeader}`, steps: [], agents: [] },
          quotas: { pools: [], meta: {} },
          consumption: { selectedRange: { key: 'today' }, session: {}, account: {}, presets: {}, trendSeries: [], sourcesBreakdown: [] },
          settings: { language: 'zh-CN', windowMountMode: 'dual', enableWindowOverlay: true },
        }),
      };
    },
  };

  const sandbox = vm.createContext({
    window: mockWin,
    document,
    navigator: { language: 'zh-CN' },
    globalThis: mockWin,
    console,
    URL,
    URLSearchParams,
    AbortController,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Promise,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
  });
  vm.runInContext(bundleCode, sandbox);
  const overlay = mockWin.__AGUsageMonitorOverlay;
  assert.ok(overlay);

  // Switch endpoint from local -> SSH remote via updateBridge
  overlay.updateBridge({
    port: 19001,
    token: 'tok-overlay',
    [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-gpu-4090-1234567890ab',
    isRemoteEndpoint: true,
    endpointLabel: 'gpu-4090',
  });
  assert.equal(staleRejected, true);
  assert.equal(mockWin[WINDOW_BRIDGE_KEY].rpcQueue.length, 0);
  assert.equal(mockWin[WINDOW_BRIDGE_KEY].rpcPending.size, 0);

  // Allow force fetch to resolve and verify SSH badge renders in TopSessionHeader
  await new Promise((r) => setTimeout(r, 260));
  overlay.open();
  await new Promise((r) => setTimeout(r, 30));
  const portalHost = document.getElementById('ag-usage-monitor-portal');
  const sshBadge = portalHost?.shadowRoot?.querySelector?.('.endpoint-ssh-badge');
  assert.ok(sshBadge, 'Expected .endpoint-ssh-badge inside mounted portal');
  assert.equal(sshBadge.getAttribute('hidden'), null);
  assert.equal(sshBadge.getAttribute('title'), 'SSH · gpu-4090');

  overlay.dispose();
});

test('SSH remote endpoints isolate v1.5.2 fast paths (scope=consumption, consumption-presets cold/warm, conversation) and local Swarm manifests/transcripts', async () => {
  const nowIso = new Date().toISOString();
  const sharedCid = 'eeeeeeee-1111-2222-3333-444444444444';
  const remoteCid2 = 'ffffffff-1111-2222-3333-444444444444';

  const makeStep = (inputTokens, outputTokens) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: nowIso,
      generatorModel: 'MODEL_PLACEHOLDER_M37',
      modelUsage: {
        model: 'gemini-2.5-pro',
        inputTokens: String(inputTokens),
        outputTokens: String(outputTokens),
        cacheReadTokens: '0',
      },
    },
    plannerResponse: { response: 'ok' },
  });

  const h = backendHarness({
    userStatus: { email: 'shared@example.com', name: 'Shared User' },
    summaries: {
      [sharedCid]: {
        summary: 'Local Session With Same ID',
        stepCount: 1,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: nowIso,
      },
    },
    trajectories: {
      [sharedCid]: { trajectory: { steps: [makeStep(9000, 1000)] } },
    },
    swarmMembers: {
      [sharedCid]: {
        title: 'Local Swarm Should Not Leak To SSH',
        coordinator: { cascadeId: sharedCid, killed: false },
        members: {
          w1: { cascadeId: '11111111-2222-3333-4444-555555555555', memberName: 'local-bee' },
        },
      },
    },
    transcripts: {
      [sharedCid]: [
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          content: 'local transcript should not leak',
          created_at: nowIso,
        },
      ],
    },
  });

  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:64101',
    baseUrl: 'https://127.0.0.1:64101',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/fast',
    label: 'gpu-fast',
    stableHostKey: 'gpu-fast',
  });

  let remoteRpcCount = 0;
  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    remoteRpcCount += 1;
    if (method === 'GetUserStatus') {
      return { userStatus: { email: 'shared@example.com', name: 'Shared User' } };
    }
    if (method === 'RetrieveUserQuotaSummary') {
      return { response: { groups: [] } };
    }
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [sharedCid]: {
            summary: 'Remote Primary Session',
            stepCount: 1,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: nowIso,
          },
          [remoteCid2]: {
            summary: 'Remote Secondary Session',
            stepCount: 1,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: nowIso,
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      if (body?.cascadeId === sharedCid) {
        return { trajectory: { steps: [makeStep(200, 50)] } };
      }
      if (body?.cascadeId === remoteCid2) {
        return { trajectory: { steps: [makeStep(500, 100)] } };
      }
    }
    return {};
  });

  // 1. Populate local fast snapshot first (10,000 tokens + local swarm title)
  const localFullRes = await h.executeTelemetryAction(
    { conversationId: sharedCid, range: 'today' },
    { endpointId: LOCAL_ENDPOINT_ID }
  );
  assert.equal(localFullRes.status, 200);
  const localFull = JSON.parse(localFullRes.body);
  assert.equal(localFull.consumption.account.totalTokens, 10000);
  assert.equal(localFull.activeConversation.swarmTitle, 'Local Swarm Should Not Leak To SSH');

  // 2. Cold scope=consumption-presets on remote endpoint MUST build remote snapshot (850 tokens, SSH source), NOT read local snapshot!
  const remoteColdPresetsRes = await h.executeTelemetryAction(
    { scope: 'consumption-presets', conversationId: sharedCid },
    { endpointId: ep.id }
  );
  assert.equal(remoteColdPresetsRes.status, 200);
  const remoteColdPresets = JSON.parse(remoteColdPresetsRes.body);
  assert.equal(remoteColdPresets.scope, 'consumption-presets');
  assert.equal(remoteColdPresets.endpoint.id, ep.id);
  assert.equal(remoteColdPresets.ranges.today.account.totalTokens, 850);
  assert.equal(remoteColdPresets.ranges.today.sourcesBreakdown.length, 1);
  assert.equal(remoteColdPresets.ranges.today.sourcesBreakdown[0].name, 'Antigravity SSH');

  // 3. Warm scope=consumption on remote endpoint returns ONLY remote tokens (850), local still returns 10000
  const remoteConsRes = await h.executeTelemetryAction(
    { scope: 'consumption', range: '7d' },
    { endpointId: ep.id }
  );
  const remoteCons = JSON.parse(remoteConsRes.body);
  assert.equal(remoteCons.scope, 'consumption');
  assert.equal(remoteCons.endpoint.id, ep.id);
  assert.equal(remoteCons.consumption.account.totalTokens, 850);
  assert.equal(remoteCons.consumption.sourcesBreakdown[0].name, 'Antigravity SSH');

  const localConsRes = await h.executeTelemetryAction(
    { scope: 'consumption', range: '7d' },
    { endpointId: LOCAL_ENDPOINT_ID }
  );
  const localCons = JSON.parse(localConsRes.body);
  assert.equal(localCons.consumption.account.totalTokens, 10000);

  // 4. Remote scope=conversation switches to remoteCid2 with ZERO remote LS RPCs and NO local swarmTitle leakage
  const rpcBeforeConvSwitch = remoteRpcCount;
  const remoteConvRes = await h.executeTelemetryAction(
    { scope: 'conversation', conversationId: remoteCid2, range: 'today' },
    { endpointId: ep.id }
  );
  assert.equal(remoteConvRes.status, 200);
  const remoteConv = JSON.parse(remoteConvRes.body);
  assert.equal(remoteConv.scope, 'conversation');
  assert.equal(remoteConv.endpoint.id, ep.id);
  assert.equal(remoteConv.activeCascadeId, remoteCid2);
  assert.equal(remoteConv.activeConversation.title, 'Remote Secondary Session');
  assert.equal(remoteConv.activeConversation.totalTokens, 600);
  assert.equal(remoteConv.consumption.session.totalTokens, 600);
  assert.equal(remoteRpcCount, rpcBeforeConvSwitch);

  // 5. Remote scope=conversation for sharedCid does NOT inherit local swarmTitle or local 10000 tokens
  const remoteSharedConvRes = await h.executeTelemetryAction(
    { scope: 'conversation', conversationId: sharedCid, range: 'today' },
    { endpointId: ep.id }
  );
  const remoteSharedConv = JSON.parse(remoteSharedConvRes.body);
  assert.equal(remoteSharedConv.activeConversation.title, 'Remote Primary Session');
  assert.equal(remoteSharedConv.activeConversation.swarmTitle, undefined);
  assert.equal(remoteSharedConv.activeConversation.totalTokens, 250);
});

test('Frontend resetTelemetryForEndpointSwitch clears consumption/conversation caches and discards late in-flight fast-scope responses', async () => {
  const {
    telemetryStore,
    resetTelemetryForEndpointSwitch,
    prefetchConsumptionPresets,
    selectConsumptionTimeRange,
    fetchTelemetry,
  } = await import('../src/store/telemetryStore.js');

  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  let resolveLatePresets;
  let apiCalls = 0;

  globalThis.window = {
    location: { pathname: '/' },
    fetch: async (url) => {
      apiCalls += 1;
      const u = String(url);
      if (u.includes('scope=consumption-presets')) {
        return new Promise((resolve) => {
          resolveLatePresets = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                scope: 'consumption-presets',
                usageRevision: 9,
                ranges: {
                  '7d': {
                    selectedRange: { key: '7d', label: '7天' },
                    account: { totalTokens: 999999 },
                    session: { totalTokens: 999999 },
                    trendSeries: [],
                    sourcesBreakdown: [{ name: 'Stale Local' }],
                    modelBreakdown: [],
                  },
                },
              }),
            });
        });
      }
      if (u.includes('scope=consumption')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            scope: 'consumption',
            usageRevision: 2,
            consumption: {
              revision: 2,
              selectedRange: { key: '7d', label: '7天' },
              account: { totalTokens: 42 },
              session: { totalTokens: 42 },
              trendSeries: [],
              sourcesBreakdown: [{ name: 'Antigravity SSH' }],
            },
            modelBreakdown: [],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          endpoint: { id: 'remote:ssh-clean', isRemote: true, label: 'ssh-clean' },
          account: { status: 'signedIn', email: 'u@example.com' },
          settings: { weeklyLimitMode: 'official' },
          activeConversation: { cascadeId: 'c1', recentSteps: [], agents: [] },
          consumption: {
            revision: 2,
            selectedRange: { key: 'today', label: '今天' },
            account: { totalTokens: 42 },
            session: { totalTokens: 42 },
            trendSeries: [],
            sourcesBreakdown: [{ name: 'Antigravity SSH' }],
          },
          modelBreakdown: [],
        }),
      };
    },
  };
  globalThis.fetch = globalThis.window.fetch;

  try {
    resetTelemetryForEndpointSwitch();
    const latePrefetchPromise = prefetchConsumptionPresets();
    // Switch endpoints BEFORE the previous endpoint's presets prefetch resolves
    resetTelemetryForEndpointSwitch();
    resolveLatePresets?.();
    const prefetchRes = await latePrefetchPromise;
    assert.equal(prefetchRes, false);

    // Load fresh remote endpoint telemetry, then switch to '7d' — MUST NOT hit stale 999999 cache!
    await fetchTelemetry({ force: false });
    const callsBeforeRangeSwitch = apiCalls;
    await selectConsumptionTimeRange('7d');
    assert.ok(apiCalls > callsBeforeRangeSwitch);
    assert.equal(telemetryStore.getState().telemetry.consumption.account.totalTokens, 42);
  } finally {
    resetTelemetryForEndpointSwitch();
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});

test('httpClient does NOT replay rejected or timed-out CDP requests over HTTP after bridge endpoint switch', async () => {
  const { callSidecarApi } = await import('../src/core/httpClient.js');
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  let httpReplays = 0;

  const bridge = {
    port: 49901,
    token: 'tok-cdp-switch',
    transportMode: 'cdp',
    [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-old',
    rpcQueue: [],
    rpcPending: new Map(),
  };

  globalThis.window = {
    [WINDOW_BRIDGE_KEY]: bridge,
    fetch: async () => {
      httpReplays += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  };
  globalThis.fetch = globalThis.window.fetch;

  try {
    // Case 1: Mutating POST with NO abortKey rejected by updateBridge switch -> must NOT replay over HTTP to new endpoint
    const postPromise = callSidecarApi('/api/cache/rebuild', {
      method: 'POST',
      body: {},
      cdpTimeoutMs: 500,
    });
    assert.equal(bridge.rpcQueue.length, 1);
    bridge[WINDOW_BRIDGE_ENDPOINT_KEY] = 'remote:ssh-new';
    for (const pending of bridge.rpcPending.values()) {
      const err = new Error('Bridge endpoint switched');
      err.name = 'AbortError';
      pending.reject(err);
    }
    bridge.rpcPending.clear();
    bridge.rpcQueue.length = 0;
    await assert.rejects(() => postPromise, (err) => err?.name === 'AbortError');
    assert.equal(httpReplays, 0);

    // Case 2: Even if a CDP request times out (plain Error) after endpoint changed, fallbackViaCdpWithRecovery must NOT replay over HTTP
    bridge.transportMode = 'cdp';
    bridge[WINDOW_BRIDGE_ENDPOINT_KEY] = 'remote:ssh-old-2';
    const timeoutPromise = callSidecarApi('/api/cache/rebuild', {
      method: 'POST',
      body: {},
      cdpTimeoutMs: 30,
    });
    bridge[WINDOW_BRIDGE_ENDPOINT_KEY] = LOCAL_ENDPOINT_ID;
    await assert.rejects(() => timeoutPromise, (err) => err?.name === 'AbortError');
    assert.equal(httpReplays, 0);
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});

test('Fast snapshot invalidates when a remote endpoint is pruned and re-registered on the same baseUrl', async () => {
  const nowIso = new Date().toISOString();
  const cid = 'abababab-1111-2222-3333-444444444444';
  let currentRemoteTokens = 250;

  const h = backendHarness({
    userStatus: { email: 'u@example.com' },
  });

  const makeRemoteStep = (total) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: nowIso,
      generatorModel: 'MODEL_PLACEHOLDER_M37',
      modelUsage: {
        model: 'gemini-2.5-pro',
        inputTokens: String(total - 50),
        outputTokens: '50',
        cacheReadTokens: '0',
      },
    },
    plannerResponse: { response: 'ok' },
  });

  h.setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'u@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [cid]: {
            summary: 'Static Forward SSH',
            stepCount: 1,
            status: 'CASCADE_RUN_STATUS_IDLE',
            lastModifiedTime: nowIso,
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      return { trajectory: { steps: [makeRemoteStep(currentRemoteTokens)] } };
    }
    return {};
  });

  const ep1 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:64201',
    baseUrl: 'https://127.0.0.1:64201',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/static1',
    label: 'static-ssh',
    stableHostKey: 'static-ssh',
  });

  const firstRes = await h.executeTelemetryAction(
    { conversationId: cid, range: 'today' },
    { endpointId: ep1.id }
  );
  assert.equal(JSON.parse(firstRes.body).consumption.account.totalTokens, 250);

  // Prune endpoint, change remote data, and re-register on the exact same baseUrl
  ep1.lastSeenMs = Date.now() - 120_000;
  h.pruneStaleRemoteEndpoints(new Set(), 1000);
  assert.equal(h.getRegisteredRemoteEndpoint(ep1.id), null);

  currentRemoteTokens = 900;
  const ep2 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:64201',
    baseUrl: 'https://127.0.0.1:64201',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/static2',
    label: 'static-ssh',
    stableHostKey: 'static-ssh',
  });
  assert.equal(ep2.id, ep1.id);
  assert.notEqual(ep2.instanceId, ep1.instanceId);

  // Fast-path scope=consumption MUST NOT serve stale 250-token snapshot from ep1!
  const afterReRegRes = await h.executeTelemetryAction(
    { scope: 'consumption', range: 'today' },
    { endpointId: ep2.id }
  );
  const afterReReg = JSON.parse(afterReRegRes.body);
  assert.equal(afterReReg.consumption.account.totalTokens, 900);
});

test('extractSwarmMetaFromSteps parses pure-RPC swarm title & kill calls and ignores failed/canceled calls', async () => {
  const { extractSwarmMetaFromSteps } = await import('../trajectory-metrics.mjs');

  assert.equal(extractSwarmMetaFromSteps([]), null);
  assert.equal(
    extractSwarmMetaFromSteps([
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { toolCalls: [{ id: 't0', name: 'read_file', argumentsJson: '{}' }] },
      },
    ]),
    null
  );

  const t1 = '2026-11-20T10:00:00Z';
  const t2 = '2026-11-20T10:01:00Z';
  const t3 = '2026-11-20T10:02:00Z';
  const t4 = '2026-11-20T10:03:00Z';
  const meta = extractSwarmMetaFromSteps([
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: t1 },
      plannerResponse: {
        toolCalls: [
          {
            id: 'call-title-1',
            name: 'default_api:swarm',
            argumentsJson: JSON.stringify({ action: 'title', title: 'Initial Swarm' }),
          },
          {
            id: 'call-kill-fail',
            name: 'swarm',
            argumentsJson: JSON.stringify({ action: 'kill', name: '@survivor' }),
          },
        ],
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: {
        createdAt: t2,
        toolCall: {
          id: 'call-kill-fail',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: '@survivor' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t3,
        toolCall: {
          id: 'call-title-2',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'title', title: 'Final GPU Swarm' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t4,
        toolCall: {
          id: 'call-kill-ok',
          name: 'default_api:swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: '@Verifier-FE' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_CANCELED',
      metadata: {
        completedAt: t4,
        toolCall: {
          id: 'call-title-canceled',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'title', title: 'Canceled Title' }),
        },
      },
    },
  ]);

  assert.deepEqual(meta, {
    title: 'Final GPU Swarm',
    killedMembers: {
      'verifier-fe': Date.parse(t4),
    },
  });
});

test('SSH remote Swarm recovers swarmTitle, worker killed state (including helper kills & re-added names), and parked swarm_wait across transient RPC errors without remote disk access', async () => {
  const baseMs = Date.parse('2026-11-20T10:00:00Z');
  const isoAt = (sec) => new Date(baseMs + sec * 1000).toISOString();

  const rootCid = 'aaaa1111-1111-4111-8111-111111111111';
  const deadOldCid = 'bbbb2222-2222-4222-8222-222222222222';
  const respawnedCid = 'cccc3333-3333-4333-8333-333333333333';
  const parkedCid = 'dddd4444-4444-4444-8444-444444444444';
  const parentWorkerCid = 'eeee5555-5555-4555-8555-555555555555';
  const killedHelperCid = 'ffff6666-6666-4666-8666-666666666666';

  const makeModelStep = (idx, sec, inTok, outTok) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: isoAt(sec),
      completedAt: isoAt(sec + 1),
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M37',
        inputTokens: String(inTok),
        cacheReadTokens: '0',
        outputTokens: String(outTok),
      },
    },
  });

  let failParkedFetch = false;
  const h = backendHarness({
    clock: () => baseMs + 120_000,
    userStatus: { email: 'ssh-swarm@example.com' },
    // Intentionally put conflicting local swarmMembers for the same rootCid to ensure SSH ignores local disk
    swarmMembers: {
      [rootCid]: {
        title: 'LOCAL DISK SWARM MUST NOT BE READ',
        members: {},
      },
    },
  });

  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:64301',
    baseUrl: 'https://127.0.0.1:64301',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-swarm',
    label: 'gpu-swarm',
    stableHostKey: 'gpu-swarm',
  });

  const remoteTrajectories = {
    [rootCid]: {
      trajectory: {
        steps: [
          makeModelStep(0, 1, 500, 100),
          {
            type: 'CORTEX_STEP_TYPE_GENERIC',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              completedAt: isoAt(5),
              toolCall: {
                id: 'sw-title',
                name: 'swarm',
                argumentsJson: JSON.stringify({
                  action: 'title',
                  title: 'Remote GPU Swarm Audit',
                }),
              },
            },
          },
          {
            type: 'CORTEX_STEP_TYPE_GENERIC',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              completedAt: isoAt(30),
              toolCall: {
                id: 'sw-kill-dead',
                name: 'swarm',
                argumentsJson: JSON.stringify({ action: 'kill', name: 'dead-bee' }),
              },
            },
          },
        ],
      },
    },
    [deadOldCid]: {
      trajectory: { steps: [makeModelStep(0, 10, 300, 50)] },
    },
    [respawnedCid]: {
      trajectory: { steps: [makeModelStep(0, 45, 400, 80)] },
    },
    [parkedCid]: {
      trajectory: {
        steps: [
          makeModelStep(0, 15, 250, 40),
          {
            type: 'CORTEX_STEP_TYPE_GENERIC',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              completedAt: isoAt(18),
              toolCall: { name: 'swarm_wait', argumentsJson: '{"since":5}' },
            },
          },
        ],
      },
    },
    [parentWorkerCid]: {
      trajectory: {
        steps: [
          makeModelStep(0, 12, 200, 30),
          {
            type: 'CORTEX_STEP_TYPE_GENERIC',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              completedAt: isoAt(35),
              toolCall: {
                id: 'sw-kill-helper',
                name: 'swarm',
                argumentsJson: JSON.stringify({ action: 'kill', name: 'helper-bee' }),
              },
            },
          },
        ],
      },
    },
    [killedHelperCid]: {
      trajectory: { steps: [makeModelStep(0, 20, 150, 20)] },
    },
  };

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'ssh-swarm@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [rootCid]: {
            annotations: { title: '' },
            stepCount: 3,
            createdTime: isoAt(0),
            lastModifiedTime: isoAt(30),
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
          [deadOldCid]: {
            stepCount: 1,
            createdTime: isoAt(10),
            lastModifiedTime: isoAt(12),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (dead-bee)' },
            },
          },
          [respawnedCid]: {
            stepCount: 1,
            createdTime: isoAt(40), // Created AFTER kill at t=30 -> must stay alive
            lastModifiedTime: isoAt(46),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (dead-bee)' },
            },
          },
          [parkedCid]: {
            stepCount: 2,
            createdTime: isoAt(14),
            lastModifiedTime: isoAt(18),
            status: 'CASCADE_RUN_STATUS_RUNNING', // Parked on swarm_wait -> must downgrade!
            trajectoryMetadata: {
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (parked-bee)' },
            },
          },
          [parentWorkerCid]: {
            stepCount: 2,
            createdTime: isoAt(11),
            lastModifiedTime: isoAt(35),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              parentConversationId: rootCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (lead-bee)' },
            },
          },
          [killedHelperCid]: {
            stepCount: 1,
            createdTime: isoAt(19),
            lastModifiedTime: isoAt(21),
            status: 'CASCADE_RUN_STATUS_IDLE',
            trajectoryMetadata: {
              parentConversationId: parentWorkerCid,
              subagentSpec: { typeName: 'worker', role: 'Swarm Worker (helper-bee)' },
            },
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      if (failParkedFetch && body?.cascadeId === parkedCid) {
        throw new Error('transient SSH RPC timeout');
      }
      return remoteTrajectories[body?.cascadeId] || {};
    }
    return {};
  });

  // Poll 1: Full RPC fetch recovers swarmTitle, killed states, and downgrades parked-bee
  const res1 = await h.executeTelemetryAction(
    { conversationId: rootCid, range: 'today' },
    { endpointId: ep.id }
  );
  assert.equal(res1.status, 200);
  const p1 = JSON.parse(res1.body);
  assert.equal(p1.activeConversation.swarmTitle, 'Remote GPU Swarm Audit');
  assert.equal(p1.activeConversation.title, 'Remote GPU Swarm Audit');
  assert.equal(p1.runningConversations.length, 0);

  const byCid = new Map(p1.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(byCid.get(deadOldCid)?.swarmState, 'killed');
  assert.equal(byCid.get(respawnedCid)?.swarmState, 'waiting');
  assert.equal(byCid.get(parkedCid)?.swarmState, 'waiting');
  assert.equal(byCid.get(parkedCid)?.isRunning, false);
  assert.equal(byCid.get(killedHelperCid)?.swarmState, 'killed');

  // Poll 2: Transient RPC failure on parked-bee with unchanged signature MUST NOT flicker it back to RUNNING
  failParkedFetch = true;
  const res2 = await h.executeTelemetryAction(
    { conversationId: rootCid, range: 'today' },
    { endpointId: ep.id }
  );
  assert.equal(res2.status, 200);
  const p2 = JSON.parse(res2.body);
  assert.equal(p2.runningConversations.length, 0);
  const byCid2 = new Map(p2.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(byCid2.get(parkedCid)?.swarmState, 'waiting');
  assert.equal(byCid2.get(parkedCid)?.isRunning, false);
  assert.equal(byCid2.get(deadOldCid)?.swarmState, 'killed');

  // Poll 3: Fast scope=conversation preserves RPC-derived swarmTitle & killed states
  const convRes = await h.executeTelemetryAction(
    { scope: 'conversation', conversationId: rootCid, range: 'today' },
    { endpointId: ep.id }
  );
  const convPayload = JSON.parse(convRes.body);
  assert.equal(convPayload.scope, 'conversation');
  assert.equal(convPayload.activeConversation.swarmTitle, 'Remote GPU Swarm Audit');
  const byCid3 = new Map(convPayload.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(byCid3.get(deadOldCid)?.swarmState, 'killed');
  assert.equal(byCid3.get(killedHelperCid)?.swarmState, 'killed');
});

test('extractSwarmMetaFromSteps guards prototype keys, non-string args, pending/waiting calls, and ID-less failed calls', async () => {
  const { isDeepStrictEqual } = await import('node:util');
  const { extractSwarmMetaFromSteps } = await import('../trajectory-metrics.mjs');

  const t1 = '2026-11-20T11:00:00Z';
  const t2 = '2026-11-20T11:01:00Z';
  const t3 = '2026-11-20T11:02:00Z';
  const meta = extractSwarmMetaFromSteps([
    // Non-string malformed fields must be ignored (never coerced to '[object Object]')
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t1,
        toolCall: {
          id: 'bad-args-1',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'title', title: { bad: 1 } }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t1,
        toolCall: {
          id: 'bad-args-2',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: ['not-a-string'] }),
        },
      },
    },
    // Pending / waiting execution steps (both with ID and without ID) must NOT be applied
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: t1 },
      plannerResponse: {
        toolCalls: [
          {
            id: 'pending-id',
            name: 'swarm',
            argumentsJson: JSON.stringify({ action: 'kill', name: 'still-running' }),
          },
          {
            name: 'swarm',
            argumentsJson: JSON.stringify({ action: 'kill', name: 'idless-failed' }),
          },
          {
            name: 'swarm',
            argumentsJson: JSON.stringify({ action: 'title', title: 'Pending Title' }),
          },
        ],
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_WAITING',
      metadata: {
        createdAt: t2,
        toolCall: {
          id: 'pending-id',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: 'still-running' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: {
        createdAt: t2,
        toolCall: {
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: 'idless-failed' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      metadata: {
        createdAt: t2,
        toolCall: {
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'title', title: 'Pending Title' }),
        },
      },
    },
    // Prototype-colliding member names ('constructor', 'toString', '__proto__') must work safely
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t3,
        toolCall: {
          id: 'proto-1',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: 'constructor' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t3,
        toolCall: {
          id: 'proto-2',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: 'toString' }),
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        completedAt: t3,
        toolCall: {
          id: 'proto-3',
          name: 'swarm',
          argumentsJson: JSON.stringify({ action: 'kill', name: '__proto__' }),
        },
      },
    },
  ]);

  assert.ok(meta);
  assert.equal(meta.title, undefined);
  assert.equal(Object.getPrototypeOf(meta.killedMembers), Object.prototype);
  assert.equal(meta.killedMembers.constructor, Date.parse(t3));
  assert.equal(meta.killedMembers.tostring, Date.parse(t3));
  assert.equal(Object.getOwnPropertyDescriptor(meta.killedMembers, '__proto__')?.value, Date.parse(t3));
  assert.equal(meta.killedMembers['still-running'], undefined);
  assert.equal(meta.killedMembers['idless-failed'], undefined);
  // JSON round-trip preserves exact structural equality (no NaN -> null corruption)
  const roundTripped = JSON.parse(JSON.stringify(meta));
  assert.equal(isDeepStrictEqual(meta, roundTripped), true);
});

test('Local Swarm ground truth (members.json killed=false & live transcript.jsonl wakeup) takes precedence over RPC/cache fallbacks', async () => {
  const baseMs = Date.parse('2026-11-20T12:00:00Z');
  const isoAt = (sec) => new Date(baseMs + sec * 1000).toISOString();

  const rootCid = '10101010-1111-4111-8111-111111111111';
  const aliveCid = '20202020-2222-4222-8222-222222222222';
  const wakingCid = '30303030-3333-4333-8333-333333333333';

  const makeModelStep = (idx, sec) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: isoAt(sec),
      completedAt: isoAt(sec + 1),
      sourceTrajectoryStepInfo: { stepIndex: idx },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M37',
        inputTokens: '200',
        cacheReadTokens: '0',
        outputTokens: '50',
      },
    },
  });

  const h = backendHarness({
    clock: () => baseMs + 120_000,
    userStatus: { email: 'local-swarm@example.com' },
    swarmMembers: {
      [rootCid]: {
        title: 'Local Manifest Title',
        members: {
          'reused-bee': {
            conversation_id: aliveCid,
            role: 'Swarm Worker (reused-bee)',
            killed: false,
          },
          'waking-bee': {
            conversation_id: wakingCid,
            role: 'Swarm Worker (waking-bee)',
            killed: false,
          },
        },
      },
    },
    summaries: {
      [rootCid]: {
        stepCount: 2,
        createdTime: isoAt(0),
        lastModifiedTime: isoAt(30),
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
      [aliveCid]: {
        stepCount: 1,
        // Intentionally omit createdTime & use earlier step time to test mEntry.killed=false precedence
        lastModifiedTime: isoAt(10),
        status: 'CASCADE_RUN_STATUS_IDLE',
        trajectoryMetadata: {
          parentConversationId: rootCid,
          subagentSpec: { typeName: 'worker', role: 'Swarm Worker (reused-bee)' },
        },
      },
      [wakingCid]: {
        stepCount: 2,
        createdTime: isoAt(12),
        lastModifiedTime: isoAt(18),
        status: 'CASCADE_RUN_STATUS_RUNNING',
        trajectoryMetadata: {
          parentConversationId: rootCid,
          subagentSpec: { typeName: 'worker', role: 'Swarm Worker (waking-bee)' },
        },
      },
    },
    trajectories: {
      [rootCid]: {
        trajectory: {
          steps: [
            makeModelStep(0, 1),
            {
              type: 'CORTEX_STEP_TYPE_GENERIC',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                completedAt: isoAt(30),
                toolCall: {
                  id: 'kill-reused',
                  name: 'swarm',
                  argumentsJson: JSON.stringify({ action: 'kill', name: 'reused-bee' }),
                },
              },
            },
          ],
        },
      },
      [aliveCid]: { trajectory: { steps: [makeModelStep(0, 5)] } },
      [wakingCid]: {
        trajectory: {
          steps: [
            makeModelStep(0, 15),
            {
              type: 'CORTEX_STEP_TYPE_GENERIC',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                completedAt: isoAt(18),
                toolCall: { name: 'swarm_wait', argumentsJson: '{"since":1}' },
              },
            },
          ],
        },
      },
    },
    transcripts: {},
  });

  // Poll 1: wakingCid is parked on swarm_wait; aliveCid has mEntry.killed=false despite RPC kill
  const p1 = await h.buildTelemetryPayloadInternal(rootCid, false, { range: 'today' });
  const byCid1 = new Map(p1.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(p1.activeConversation.swarmTitle, 'Local Manifest Title');
  assert.equal(byCid1.get(aliveCid)?.swarmState, 'waiting');
  assert.equal(byCid1.get(wakingCid)?.swarmState, 'waiting');
  assert.equal(byCid1.get(wakingCid)?.isRunning, false);

  // Poll 2: Simulate wakingCid RPC failing (enters cooldown / skips fetch) WHILE local transcript.jsonl records a wakeup!
  h.state.trajectories[wakingCid] = new Error('transient local RPC stall');
  h.state.transcripts[wakingCid] = [
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      content: '[swarm] new board message #9',
      created_at: isoAt(60),
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      tool_calls: [{ name: 'read_file', argumentsJson: '{"Path":"main.mjs"}' }],
      created_at: isoAt(61),
    },
  ];
  h.state.transcriptMtimeMs = 2;

  const p2 = await h.buildTelemetryPayloadInternal(rootCid, false, { range: 'today' });
  const byCid2 = new Map(p2.activeConversation.agents.map((a) => [a.cascadeId, a]));
  assert.equal(byCid2.get(wakingCid)?.isRunning, true);
  assert.equal(byCid2.get(wakingCid)?.swarmState, 'working');
});

test('remote endpoint caps background history fetches per poll, prioritizes active/selected sessions, records completion-time cooldowns, and trips timeout breaker', async () => {
  let now = Date.UTC(2026, 10, 22, 12, 0, 0);
  const h = backendHarness({ clock: () => now });
  const ep = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:41999',
    hostLabel: 'slow-ssh-host',
    stableHostKey: 'slow-ssh-host',
  });

  const isoAt = (sec) => new Date(Date.UTC(2026, 10, 22, 11, 0, sec)).toISOString();
  const makeStep = (sec) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: isoAt(sec),
      completedAt: isoAt(sec + 2),
      generatorModel: 'gemini-4-carbon-high',
      modelUsage: {
        model: 'gemini-4-carbon-high',
        inputTokens: '100',
        outputTokens: '50',
      },
    },
  });

  const selectedCid = '11111111-1111-4111-8111-000000000001';
  const runningCid = '11111111-1111-4111-8111-000000000002';
  const hist1 = '11111111-1111-4111-8111-000000000003';
  const hist2 = '11111111-1111-4111-8111-000000000004';
  const hist3 = '11111111-1111-4111-8111-000000000005';
  const hist4 = '11111111-1111-4111-8111-000000000006';

  const fetchedPerPoll = [];
  let currentPollFetches = [];
  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [selectedCid]: { stepCount: 1, createdTime: isoAt(10), lastModifiedTime: isoAt(10), status: 'CASCADE_RUN_STATUS_IDLE' },
          [runningCid]: { stepCount: 1, createdTime: isoAt(20), lastModifiedTime: isoAt(20), status: 'CASCADE_RUN_STATUS_RUNNING' },
          [hist1]: { stepCount: 1, createdTime: isoAt(60), lastModifiedTime: isoAt(60), status: 'CASCADE_RUN_STATUS_IDLE' },
          [hist2]: { stepCount: 1, createdTime: isoAt(50), lastModifiedTime: isoAt(50), status: 'CASCADE_RUN_STATUS_IDLE' },
          [hist3]: { stepCount: 1, createdTime: isoAt(40), lastModifiedTime: isoAt(40), status: 'CASCADE_RUN_STATUS_IDLE' },
          [hist4]: { stepCount: 1, createdTime: isoAt(30), lastModifiedTime: isoAt(30), status: 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      currentPollFetches.push(body?.cascadeId);
      return { trajectory: { steps: [makeStep(1)] } };
    }
    return {};
  });

  // Poll 1: Must fetch selectedCid + runningCid + at most 2 background history items (hist1, hist2)
  currentPollFetches = [];
  await h.executeTelemetryAction({ conversationId: selectedCid, range: 'today' }, { endpointId: ep.id });
  fetchedPerPoll.push([...currentPollFetches]);
  assert.ok(fetchedPerPoll[0].includes(selectedCid));
  assert.ok(fetchedPerPoll[0].includes(runningCid));
  assert.ok(fetchedPerPoll[0].includes(hist1));
  assert.ok(fetchedPerPoll[0].includes(hist2));
  assert.equal(fetchedPerPoll[0].includes(hist3), false, 'hist3 must be deferred to a later poll');
  assert.equal(fetchedPerPoll[0].includes(hist4), false, 'hist4 must be deferred to a later poll');

  // Poll 2: Backfills remaining hist3, hist4 (plus runningCid because it is RUNNING)
  currentPollFetches = [];
  now += 5_000;
  await h.executeTelemetryAction({ conversationId: selectedCid, range: 'today' }, { endpointId: ep.id });
  assert.ok(currentPollFetches.includes(hist3));
  assert.ok(currentPollFetches.includes(hist4));
  assert.equal(currentPollFetches.includes(hist1), false, 'cached hist1 must not be re-fetched');

  // Part 2: Consecutive timeout breaker + completion-time cooldown + 404 long cooldown
  const ep2 = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:42000',
    hostLabel: 'timeout-ssh-host',
    stableHostKey: 'timeout-ssh-host',
  });
  const t1 = '22222222-2222-4222-8222-000000000001';
  const t2 = '22222222-2222-4222-8222-000000000002';
  const t3 = '22222222-2222-4222-8222-000000000003';
  const missingCid = '22222222-2222-4222-8222-000000000004';
  const calls2 = [];

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [t1]: { stepCount: 1, createdTime: isoAt(90), lastModifiedTime: isoAt(90), status: 'CASCADE_RUN_STATUS_IDLE' },
          [t2]: { stepCount: 1, createdTime: isoAt(80), lastModifiedTime: isoAt(80), status: 'CASCADE_RUN_STATUS_IDLE' },
          [t3]: { stepCount: 1, createdTime: isoAt(70), lastModifiedTime: isoAt(70), status: 'CASCADE_RUN_STATUS_IDLE' },
          [missingCid]: { stepCount: 1, createdTime: isoAt(60), lastModifiedTime: isoAt(60), status: 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      const cid = body?.cascadeId;
      calls2.push(cid);
      if (cid === missingCid) {
        throw new Error('RPC GetCascadeTrajectory failed (404): not_found');
      }
      // Simulate slow remote RPC advancing the clock by 8s per attempt (within 18s poll budget)
      now += 8_000;
      throw new Error('signal timed out');
    }
    return {};
  });

  // Poll A: t1 (selected, isReq=true -> 30s cooldown, completes at T+8s) and
  // t2 (background -> 15m cooldown, completes at T+16s) both time out ->
  // trips 2-consecutive-timeout breaker, so t3 is NOT attempted.
  await h.executeTelemetryAction({ conversationId: t1, range: 'today' }, { endpointId: ep2.id });
  assert.deepEqual(calls2, [t1, t2]);

  // Poll B (+16s after Poll A finished -> T+32s): if failedAt had wrongly used nowPollMs (T+0),
  // t1's 30s active cooldown would ALREADY be expired (32s >= 30s); with completion-time Date.now()
  // (T+8s), t1 is only 24s old and stays suppressed alongside t2 while t3 + missingCid run.
  calls2.length = 0;
  now += 16_000;
  await h.executeTelemetryAction({ conversationId: t3, range: 'today' }, { endpointId: ep2.id });
  assert.equal(calls2.includes(t1), false, 't1 completion-time 30s cooldown must still hold at T+32s');
  assert.equal(calls2.includes(t2), false, 't2 must stay in 15m remote timeout cooldown');
  assert.ok(calls2.includes(t3), 'selected t3 must be attempted');
  assert.ok(calls2.includes(missingCid), 'missingCid must be attempted after non-timeout or single timeout');

  // Ensure missingCid hits 404 once if deferred by breaker above
  if (!calls2.includes(missingCid)) {
    calls2.length = 0;
    now += 5_000;
    await h.executeTelemetryAction({ conversationId: missingCid, range: 'today' }, { endpointId: ep2.id });
    assert.ok(calls2.includes(missingCid));
  }

  // Poll C (+10 min later): t2 STILL in 15m timeout cooldown, missingCid STILL in 30m 404 cooldown
  calls2.length = 0;
  now += 10 * 60_000;
  await h.executeTelemetryAction({ conversationId: missingCid, range: 'today' }, { endpointId: ep2.id });
  assert.equal(calls2.includes(t2), false, 't2 must remain in 15m remote timeout cooldown');
  assert.equal(calls2.includes(missingCid), false, '404 missingCid must remain in 30m cooldown');

  // Poll D (+10 more min -> 20m since 404): missingCid STILL in 30m 404 cooldown
  calls2.length = 0;
  now += 10 * 60_000;
  await h.executeTelemetryAction({ conversationId: missingCid, range: 'today' }, { endpointId: ep2.id });
  assert.equal(calls2.includes(missingCid), false, '404 missingCid must stay in 30m cooldown after 20m');
});

test('remote RPC enforces single Tier-1->Tier-2 deadline, clamps per-poll trajectory budget, recognizes ETIMEDOUT, and caps Stage 2/3 background fetches', async () => {
  const { callLsRpc } = await import('../backend/ls-rpc.mjs');
  const { setRemoteWindowRpcInvoker, shouldRemoteEndpointPreferTier2 } = await import(
    '../backend/endpoint-registry.mjs'
  );

  // 1. Tier-1 timeout consuming the full deadline must NOT double-wait in Tier-2;
  //    fast Tier-1 failure falls back to Tier-2 with remaining deadline only.
  const origDateNow = Date.now;
  const origFetch = globalThis.fetch;
  let fakeNow = Date.UTC(2026, 10, 23, 8, 0, 0);
  Date.now = () => fakeNow;
  const tier2Calls = [];
  setRemoteWindowRpcInvoker(async (_ep, method, _body, timeoutMs) => {
    tier2Calls.push({ method, timeoutMs });
    return { trajectory: { steps: [] } };
  });

  try {
    const epSlowTier1 = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:43101',
      baseUrl: 'http://127.0.0.1:43101',
      csrfToken: 'tok-slow',
      hostLabel: 'tier1-timeout-host',
      stableHostKey: 'tier1-timeout-host',
    });
    globalThis.fetch = async () => {
      fakeNow += 12_000;
      throw new Error('connect ETIMEDOUT 127.0.0.1:43101');
    };
    await assert.rejects(
      () => callLsRpc('GetCascadeTrajectory', { cascadeId: 'cid-1' }, 12_000, epSlowTier1),
      /ETIMEDOUT/
    );
    assert.equal(tier2Calls.length, 0, 'exhausted Tier-1 deadline must skip Tier-2 double-wait');
    assert.equal(shouldRemoteEndpointPreferTier2(epSlowTier1), true, 'endpoint switches to Tier-2 for subsequent calls');

    // Subsequent call on same endpoint goes straight to Tier-2 with full 12s budget
    await callLsRpc('GetCascadeTrajectory', { cascadeId: 'cid-1' }, 12_000, epSlowTier1);
    assert.equal(tier2Calls.length, 1);
    assert.equal(tier2Calls[0].timeoutMs, 12_000);

    // Fast Tier-1 transport failure (200ms) falls back to Tier-2 with reduced remaining timeout
    tier2Calls.length = 0;
    const epFastFail = registerRemoteEndpoint({
      origin: 'http://127.0.0.1:43102',
      baseUrl: 'http://127.0.0.1:43102',
      csrfToken: 'tok-fast',
      hostLabel: 'tier1-fastfail-host',
      stableHostKey: 'tier1-fastfail-host',
    });
    globalThis.fetch = async () => {
      fakeNow += 200;
      throw new Error('ECONNREFUSED');
    };
    await callLsRpc('GetCascadeTrajectory', { cascadeId: 'cid-2' }, 12_000, epFastFail);
    assert.equal(tier2Calls.length, 1);
    assert.equal(tier2Calls[0].timeoutMs, 11_800);
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
    setRemoteWindowRpcInvoker(null);
    clearRemoteEndpointRegistry();
  }

  // 2. Per-poll remote wall-clock budget clamps per-RPC timeoutMs, stops before 30s worker timeout,
  //    and recognizes ETIMEDOUT for breaker counting.
  let now = Date.UTC(2026, 10, 23, 9, 0, 0);
  const h = backendHarness({ clock: () => now });
  const epBudget = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:43103',
    hostLabel: 'budget-ssh-host',
    stableHostKey: 'budget-ssh-host',
  });
  const isoAt = (sec) => new Date(Date.UTC(2026, 10, 23, 8, 0, sec)).toISOString();
  const b1 = '33333333-3333-4333-8333-000000000001';
  const b2 = '33333333-3333-4333-8333-000000000002';
  const b3 = '33333333-3333-4333-8333-000000000003';
  const seenTimeouts = [];

  h.setRemoteWindowRpcInvoker(async (_ep, method, body, timeoutMs) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [b1]: { stepCount: 1, createdTime: isoAt(90), lastModifiedTime: isoAt(90), status: 'CASCADE_RUN_STATUS_RUNNING' },
          [b2]: { stepCount: 1, createdTime: isoAt(80), lastModifiedTime: isoAt(80), status: 'CASCADE_RUN_STATUS_RUNNING' },
          [b3]: { stepCount: 1, createdTime: isoAt(70), lastModifiedTime: isoAt(70), status: 'CASCADE_RUN_STATUS_RUNNING' },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      seenTimeouts.push({ cid: body?.cascadeId, timeoutMs });
      if (body?.cascadeId === b1) {
        now += 10_000;
        throw new Error('connect ETIMEDOUT 127.0.0.1:43103');
      }
      now += 6_000;
      throw new Error('ESOCKETTIMEDOUT');
    }
    return {};
  });

  await h.executeTelemetryAction({ conversationId: b1, range: 'today' }, { endpointId: epBudget.id });
  assert.deepEqual(
    seenTimeouts.map((x) => x.cid),
    [b1, b2],
    'poll stops after 16s elapsed (< 2.5s budget remaining) and ETIMEDOUT breaker'
  );
  assert.equal(seenTimeouts[0].timeoutMs, 12_000, 'first remote trajectory capped at 12s');
  assert.equal(seenTimeouts[1].timeoutMs, 8_000, 'second remote trajectory clamped to remaining 8s budget');

  // 3. Stage 2 (non-selected historical subagents) shares REMOTE_BACKGROUND_FETCH_LIMIT = 2 with Stage 1
  const epSub = h.registerRemoteEndpoint({
    origin: 'https://127.0.0.1:43104',
    hostLabel: 'subagent-cap-ssh-host',
    stableHostKey: 'subagent-cap-ssh-host',
  });
  const activeSel = '44444444-4444-4444-8444-000000000001';
  const histParent = '44444444-4444-4444-8444-000000000002';
  const subIds = [
    '44444444-4444-4444-8444-000000000011',
    '44444444-4444-4444-8444-000000000012',
    '44444444-4444-4444-8444-000000000013',
    '44444444-4444-4444-8444-000000000014',
    '44444444-4444-4444-8444-000000000015',
  ];
  const makeBasicStep = (sec) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: isoAt(sec),
      completedAt: isoAt(sec + 1),
      generatorModel: 'gemini-4-carbon-high',
      modelUsage: { model: 'gemini-4-carbon-high', inputTokens: '100', outputTokens: '50' },
    },
  });
  const subFetchLog = [];

  h.setRemoteWindowRpcInvoker(async (_ep, method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'remote@example.com' } };
    if (method === 'RetrieveUserQuotaSummary') return { response: { groups: [] } };
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [activeSel]: { stepCount: 1, createdTime: isoAt(90), lastModifiedTime: isoAt(90), status: 'CASCADE_RUN_STATUS_IDLE' },
          [histParent]: { stepCount: 6, createdTime: isoAt(80), lastModifiedTime: isoAt(80), status: 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      const cid = body?.cascadeId;
      subFetchLog.push(cid);
      if (cid === histParent) {
        return {
          trajectory: {
            steps: [
              makeBasicStep(1),
              ...subIds.map((sid, idx) => ({
                type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
                status: 'CORTEX_STEP_STATUS_DONE',
                metadata: { createdAt: isoAt(10 + idx) },
                invokeSubagent: {
                  conversationId: sid,
                  subagents: [{ role: `worker-${idx + 1}`, typeName: 'research' }],
                },
              })),
            ],
          },
        };
      }
      return { trajectory: { steps: [makeBasicStep(2)] } };
    }
    return {};
  });

  // Poll 1: activeSel (priority) + histParent (1 background slot in Stage 1) ->
  // Stage 2 has only 1 remaining background slot left, so at most 1 of the 5 historical subagents is fetched!
  await h.executeTelemetryAction({ conversationId: activeSel, range: 'today' }, { endpointId: epSub.id });
  const bgSubFetchedPoll1 = subFetchLog.filter((id) => subIds.includes(id));
  assert.equal(
    bgSubFetchedPoll1.length,
    1,
    `Stage 1 (1 bg) + Stage 2 (${bgSubFetchedPoll1.length} bg) must share the 2-item remote background cap`
  );

  // Poll 2: histParent is now cached, so Stage 2 fetches 2 more background subagents (total 3 of 5)
  subFetchLog.length = 0;
  now += 5_000;
  await h.executeTelemetryAction({ conversationId: activeSel, range: 'today' }, { endpointId: epSub.id });
  const bgSubFetchedPoll2 = subFetchLog.filter((id) => subIds.includes(id));
  assert.equal(bgSubFetchedPoll2.length, 2, 'subsequent poll drains 2 more historical subagents');
});

test('Antigravity 2.40+ Remote-SSH title formats, null appConfig HTTP targets, WS RPC fallback caching, and dual-controller lease protection', async () => {
  // 1. Both (SSH: host) and [SSH: host] extract host metadata & anchored remote title tag without forging appConfig hasExplicitRemoteFlag
  const parenMeta = extractRemoteHostMetadata(null, 'project (SSH: 10.11.98.15) - Antigravity');
  assert.equal(parenMeta.hasExplicitRemoteFlag, false);
  assert.equal(parenMeta.hasRemoteTitleTag, true);
  assert.equal(parenMeta.stableHostKey, '10.11.98.15');
  assert.equal(parenMeta.hostLabel, '10.11.98.15');

  const bracketMeta = extractRemoteHostMetadata(null, 'project [SSH: 10.11.98.15] - Antigravity');
  assert.equal(bracketMeta.hasExplicitRemoteFlag, false);
  assert.equal(bracketMeta.hasRemoteTitleTag, true);
  assert.equal(bracketMeta.stableHostKey, '10.11.98.15');
  assert.equal(bracketMeta.hostLabel, '10.11.98.15');

  const unanchoredMeta = extractRemoteHostMetadata(null, 'Fix (SSH: 10.11.98.15) bug - Antigravity');
  assert.equal(unanchoredMeta.hasExplicitRemoteFlag, false);
  assert.equal(unanchoredMeta.hasRemoteTitleTag, false);

  // 2. HTTP 2.40+ SSH window with appConfig: null is recognized when corroborated by >= 2 host DOM signals + anchored Antigravity SSH title
  const target = {
    type: 'page',
    url: 'http://127.0.0.1:54321/c/11111111-1111-1111-1111-111111111111',
    title: 'project (SSH: 10.11.98.15) - Antigravity',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/abc',
    isIdeWorkbench: false,
  };
  const probedInfo = {
    origin: 'http://127.0.0.1:54321',
    search: '',
    title: 'project (SSH: 10.11.98.15) - Antigravity',
    csrfToken: '',
    appConfig: null,
    hostDom: { hasTitlebar: true, hasAgentInputBox: true },
  };
  const localHubInfo = {
    allPorts: new Set([41000]),
    httpPorts: new Set([41000]),
    httpsPorts: new Set(),
    csrfTokens: new Set(['local-csrf']),
  };
  assert.equal(isConfirmedDesktopTarget({ target, probedInfo, localHubInfo }), true);
  const cls = classifyWindowTargetEndpoint({ target, probedInfo, localHubInfo });
  assert.equal(cls.isRemote, true);
  assert.equal(cls.stableHostKey, '10.11.98.15');
  assert.equal(cls.hostLabel, '10.11.98.15');

  // Local window matching localHubInfo must NEVER be misclassified as remote solely due to (SSH: ...) in title
  const localWindowWithSshTitle = classifyWindowTargetEndpoint({
    target: {
      type: 'page',
      url: 'http://127.0.0.1:41000/c/11111111-1111-1111-1111-111111111111',
      title: 'review (SSH: 10.11.98.15) - Antigravity',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/local-win',
      isIdeWorkbench: false,
    },
    probedInfo: {
      origin: 'http://127.0.0.1:41000',
      title: 'review (SSH: 10.11.98.15) - Antigravity',
      csrfToken: 'local-csrf',
      appConfig: null,
      hostDom: { hasTitlebar: true, hasAgentInputBox: true },
    },
    localHubInfo,
  });
  assert.equal(localWindowWithSshTitle.isRemote, false);
  assert.equal(localWindowWithSshTitle.endpointId, LOCAL_ENDPOINT_ID);

  // Unknown HTTP target with appConfig: null and only 1 DOM signal or unanchored SSH title must be rejected by Stage-2
  assert.equal(
    isConfirmedDesktopTarget({
      target,
      probedInfo: { ...probedInfo, hostDom: { hasTitlebar: true } },
      localHubInfo,
    }),
    false
  );
  assert.equal(
    isConfirmedDesktopTarget({
      target: { ...target, title: 'Fix (SSH: 10.11.98.15) bug - DevServer' },
      probedInfo: { ...probedInfo, title: 'Fix (SSH: 10.11.98.15) bug - DevServer' },
      localHubInfo,
    }),
    false
  );

  // 3. Hanging HTTP fetch reserves budget for /connect-websocket fallback, caches ws transport,
  //    and preserves ws transport cache when WS returns an application-level RPC error frame
  let fetchCalls = 0;
  let wsCalls = 0;
  let nextWsAppError = '';
  class FakeWebSocket {
    constructor(url) {
      wsCalls += 1;
      this.url = url;
      this.listeners = new Map();
      setTimeout(() => this._emit('open', {}), 15);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const errMsg = nextWsAppError;
      nextWsAppError = '';
      setTimeout(() => {
        this._emit('message', {
          data: JSON.stringify(
            errMsg
              ? { streamId: msg.streamId, type: 'error', error: errMsg }
              : {
                  streamId: msg.streamId,
                  payload: { userStatus: { ok: true, method: msg.procedure } },
                }
          ),
        });
      }, 15);
    }
    close() {}
  }

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1:54321', protocol: 'http:', host: '127.0.0.1:54321' },
    __APP_CONFIG__: {},
    fetch: (_url, init) => {
      fetchCalls += 1;
      return new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('hanging fetch')), 10000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('fetch aborted'));
        });
      });
    },
    WebSocket: FakeWebSocket,
  };
  const ctx = vm.createContext({
    window: fakeWindow,
    AbortSignal,
    Date,
    Math,
    Promise,
    Error,
    JSON,
    Number,
    String,
    Boolean,
    setTimeout,
    clearTimeout,
  });

  const expr1 = buildWindowRemoteRpcExpression('GetUserStatus', {}, 2500, 'http://127.0.0.1:54321');
  const t0 = Date.now();
  const res1 = await vm.runInContext(expr1, ctx);
  assert.equal(res1.ok, true);
  assert.equal(res1.transport, 'ws');
  assert.equal(fetchCalls, 1);
  assert.equal(wsCalls, 1);
  assert.equal(fakeWindow.__agUmRemoteRpcTransport, 'ws');
  assert.ok(Date.now() - t0 < 2400);

  const expr2 = buildWindowRemoteRpcExpression('GetAllCascadeTrajectories', {}, 2500, 'http://127.0.0.1:54321');
  const res2 = await vm.runInContext(expr2, ctx);
  assert.equal(res2.ok, true);
  assert.equal(res2.transport, 'ws');
  assert.equal(fetchCalls, 1, 'second call skips fetch after ws transport is cached');
  assert.equal(wsCalls, 2);

  nextWsAppError = 'cascade not found';
  const expr3 = buildWindowRemoteRpcExpression('GetCascadeTrajectory', { cascadeId: 'deleted' }, 2500, 'http://127.0.0.1:54321');
  const res3 = await vm.runInContext(expr3, ctx);
  assert.equal(res3.ok, false);
  assert.match(res3.error, /cascade not found/);
  assert.equal(fetchCalls, 1, 'WS application error must not fall back to hanging fetch');
  assert.equal(fakeWindow.__agUmRemoteRpcTransport, 'ws', 'WS application error must keep ws transport cached');

  // 4. Dual-controller lease protection: follower start() & ensureBridgeServer() must not overwrite live leader or leak a listening socket,
  //    and leader stop() releases leadership while preserving sticky bridgePort/bridgeToken
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-lease-test-'));
  const leasePath = path.join(tempDir, 'window-bridge-lease.json');
  try {
    const otherLivePid = process.ppid;
    assert.ok(otherLivePid > 0 && otherLivePid !== process.pid);
    fs.writeFileSync(
      leasePath,
      JSON.stringify({
        pid: otherLivePid,
        bundleVersion: '1.3.7:9999999999999',
        bridgePort: 51234,
        bridgeToken: 'a'.repeat(64),
        updatedAtMs: Date.now(),
      })
    );
    const follower = createWindowBridgeController({
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      readAssetFn: async () => '',
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'composer' }),
      getBundleVersionFn: () => '1.3.7:9999999999999',
      env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: path.join(tempDir, 'nonexistent-port-file') },
      leaseFilePath: leasePath,
      autoConfigureIdeArgv: false,
    });
    follower.start();
    const ensuredFollower = await follower.ensureBridgeServer();
    assert.equal(ensuredFollower.port, 0);
    await new Promise((r) => setTimeout(r, 200));
    const afterStartLease = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
    assert.equal(afterStartLease.pid, otherLivePid);
    assert.equal(afterStartLease.bridgePort, 51234);
    assert.equal(follower.getBridgeInfo().running, false);
    await follower.stop();

    // Leader acquires fresh lease, then stop() releases pid/updatedAtMs while retaining sticky port/token
    fs.rmSync(leasePath, { force: true });
    const leader = createWindowBridgeController({
      handleApiRequest: async () => ({ status: 200, body: '{}' }),
      readAssetFn: async () => '',
      getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'composer' }),
      getBundleVersionFn: () => '1.3.8:9999999999999',
      env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: path.join(tempDir, 'nonexistent-port-file') },
      leaseFilePath: leasePath,
      autoConfigureIdeArgv: false,
    });
    const leaderInfo = await leader.ensureBridgeServer();
    assert.ok(leaderInfo.port > 0);
    const activeLease = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
    assert.equal(activeLease.pid, process.pid);
    await leader.stop();
    const releasedLease = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
    assert.equal(releasedLease.pid, 0);
    assert.equal(releasedLease.updatedAtMs, 0);
    assert.equal(releasedLease.bridgePort, leaderInfo.port);
    assert.equal(releasedLease.bridgeToken, leaderInfo.token);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Remote-SSH performance and retry hardening: Tier-1 gating matches ls-rpc, shared deadline clamps slow polls, and httpClient prevents cross-endpoint or 4x retries', async () => {
  // 1. Endpoint without csrfToken (Antigravity 2.40+ SSH) runs GetUserStatus & GetAllCascadeTrajectories in parallel
  let now = Date.UTC(2026, 11, 22, 10, 0, 0);
  const h = backendHarness({ clock: () => now });
  const epNoCsrf = h.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:54321',
    baseUrl: 'http://127.0.0.1:54321',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-240',
    label: 'ssh-240',
    stableHostKey: 'ssh-240',
  });
  let inFlightCount = 0;
  let maxConcurrentRpc = 0;
  let releaseBoth;
  const bothEntered = new Promise((resolve) => {
    releaseBoth = resolve;
  });
  let enteredMethods = new Set();

  h.setRemoteWindowRpcInvoker(async (_ep, method) => {
    inFlightCount += 1;
    maxConcurrentRpc = Math.max(maxConcurrentRpc, inFlightCount);
    enteredMethods.add(method);
    if (enteredMethods.has('GetUserStatus') && enteredMethods.has('GetAllCascadeTrajectories')) {
      releaseBoth();
    }
    await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 80))]);
    inFlightCount -= 1;
    if (method === 'GetUserStatus') return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: {} };
    return {};
  });

  const parallelRes = await h.executeTelemetryAction({ range: 'today' }, { endpointId: epNoCsrf.id });
  assert.equal(parallelRes.status, 200);
  assert.equal(maxConcurrentRpc, 2, '2.40+ remote endpoint without csrfToken must fetch models and sources in parallel');

  // 2. Shared 22s remote telemetry deadline clamps trajectory RPC timeout after slow summary/status fetch
  const epSlow = h.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:54322',
    baseUrl: 'http://127.0.0.1:54322',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/ssh-slow',
    label: 'ssh-slow',
    stableHostKey: 'ssh-slow',
  });
  const slowCid = '55555555-5555-4555-8555-000000000001';
  const observedTrajTimeouts = [];
  h.setRemoteWindowRpcInvoker(async (_ep, method, _body, timeoutMs) => {
    if (method === 'GetUserStatus') {
      return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    }
    if (method === 'GetAllCascadeTrajectories') {
      now += 15_000;
      return {
        trajectorySummaries: {
          [slowCid]: {
            stepCount: 1,
            createdTime: new Date(now).toISOString(),
            lastModifiedTime: new Date(now).toISOString(),
            status: 'CASCADE_RUN_STATUS_RUNNING',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      observedTrajTimeouts.push(timeoutMs);
      return { trajectory: { steps: [] } };
    }
    return {};
  });
  await h.executeTelemetryAction({ conversationId: slowCid, range: 'today' }, { endpointId: epSlow.id });
  assert.equal(observedTrajTimeouts.length, 1);
  assert.equal(observedTrajTimeouts[0], 7_000, 'trajectory RPC timeout must clamp to remaining 22s shared deadline (22s - 15s = 7s)');

  // 3. httpClient retry & endpoint-isolation hardening
  const { callSidecarApi, deliverCdpBridgeResponses, abortSidecarApiKey } = await import('../src/core/httpClient.js');
  const prevWindow = globalThis.window;
  try {
    // 3a. Sidecar Webview (!bridge) GET 503 executes 3 attempts (initial + 2 backoff retries), NOT 4
    let webviewAttempts = 0;
    globalThis.window = {
      sidecar: {
        fetch: async () => {
          webviewAttempts += 1;
          return {
            ok: false,
            status: 503,
            json: async () => ({ error: 'Backend worker is restarting', retryable: true }),
          };
        },
      },
    };
    await assert.rejects(
      () => callSidecarApi('/api/telemetry?range=today', { abortKey: 'webview-503' }),
      (err) => err.httpStatus === 503
    );
    assert.equal(webviewAttempts, 3, 'Sidecar webview 503 must not stack an extra 180ms 4th retry');

    // 3b. Bridge disappearing during 503 retry must abort instead of falling back to host relative URL
    const seenUrls = [];
    const disappearingBridge = {
      port: 18766,
      token: 'tok-disappear',
      [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-gone-1234567890ab',
      transportMode: 'http',
    };
    globalThis.window = {
      [WINDOW_BRIDGE_KEY]: disappearingBridge,
      fetch: async (url) => {
        seenUrls.push(url);
        delete globalThis.window[WINDOW_BRIDGE_KEY];
        return {
          ok: false,
          status: 503,
          json: async () => ({ error: 'Remote endpoint initializing', retryable: true }),
        };
      },
    };
    await assert.rejects(
      () => callSidecarApi('/api/telemetry?range=today', { abortKey: 'bridge-gone' }),
      (err) => err.name === 'AbortError'
    );
    assert.deepEqual(seenUrls, ['http://127.0.0.1:18766/api/telemetry?range=today']);

    // 3c. In-place endpoint switch during CDP 503 backoff must abort instead of enqueuing onto new endpoint
    const cdpSwitchBridge = {
      port: 18767,
      token: 'tok-cdp-switch',
      [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-old-1234567890ab',
      transportMode: 'cdp',
      rpcQueue: [],
      rpcPending: new Map(),
    };
    globalThis.window = {
      [WINDOW_BRIDGE_KEY]: cdpSwitchBridge,
      fetch: async () => {
        throw new Error('HTTP must not be called');
      },
    };
    const cdpSwitchPromise = callSidecarApi('/api/cache/rebuild', {
      method: 'POST',
      body: {},
      cdpTimeoutMs: 5000,
    });
    assert.equal(cdpSwitchBridge.rpcQueue.length, 1);
    const firstReqId = cdpSwitchBridge.rpcQueue.shift().id;
    deliverCdpBridgeResponses([
      { id: firstReqId, ok: false, status: 503, retryable: true, error: 'Remote endpoint initializing' },
    ]);
    // Mutate endpointId in-place (just like WindowOverlayShell.updateBridge) during the 750ms backoff
    cdpSwitchBridge[WINDOW_BRIDGE_ENDPOINT_KEY] = LOCAL_ENDPOINT_ID;
    await assert.rejects(cdpSwitchPromise, (err) => err.name === 'AbortError');
    assert.equal(cdpSwitchBridge.rpcQueue.length, 0, 'stale remote POST must not enqueue onto switched local endpoint');

    // 3d. deliverCdpBridgeResponses propagates retryable so POST /api/cache/rebuild retries once on CDP 503 and succeeds
    let resolveRetryEnqueued;
    const retryEnqueued = new Promise((resolve) => {
      resolveRetryEnqueued = resolve;
    });
    const cdpRetryQueue = [];
    const origRetryPush = cdpRetryQueue.push.bind(cdpRetryQueue);
    cdpRetryQueue.push = (...args) => {
      const n = origRetryPush(...args);
      if (cdpRetryQueue.length >= 1) resolveRetryEnqueued?.();
      return n;
    };
    const cdpRetryBridge = {
      port: 18768,
      token: 'tok-cdp-retry',
      [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-retry-1234567890ab',
      transportMode: 'cdp',
      rpcQueue: cdpRetryQueue,
      rpcPending: new Map(),
    };
    globalThis.window = { [WINDOW_BRIDGE_KEY]: cdpRetryBridge };
    const cdpRetryPromise = callSidecarApi('/api/cache/rebuild', {
      method: 'POST',
      body: {},
      cdpTimeoutMs: 5000,
    });
    const req1 = cdpRetryBridge.rpcQueue.shift();
    let resolveSecondQueued;
    const secondQueued = new Promise((resolve) => {
      resolveSecondQueued = resolve;
    });
    resolveRetryEnqueued = resolveSecondQueued;
    deliverCdpBridgeResponses([
      { id: req1.id, ok: false, status: 503, retryable: true, error: 'Remote endpoint initializing' },
    ]);
    await Promise.race([
      secondQueued,
      new Promise((_, reject) => setTimeout(() => reject(new Error('CDP retry did not enqueue in time')), 2500)),
    ]);
    assert.equal(cdpRetryBridge.rpcQueue.length, 1, 'retryable CDP 503 POST must retry once');
    const req2 = cdpRetryBridge.rpcQueue.shift();
    deliverCdpBridgeResponses([{ id: req2.id, ok: true, status: 200, data: { ok: true } }]);
    const cdpRetryOut = await cdpRetryPromise;
    assert.equal(cdpRetryOut.ok, true);
    void retryEnqueued;

    // 3e. abortSidecarApiKey cancels sleeping 503 backoff immediately without waiting 650ms
    let resolveAbortJsonRead;
    const abortJsonRead = new Promise((resolve) => {
      resolveAbortJsonRead = resolve;
    });
    let abortFetchCalls = 0;
    globalThis.window = {
      sidecar: {
        fetch: async () => {
          abortFetchCalls += 1;
          return {
            ok: false,
            status: 503,
            json: async () => {
              resolveAbortJsonRead();
              return { error: 'restarting', retryable: true };
            },
          };
        },
      },
    };
    const abortablePromise = callSidecarApi('/api/telemetry?range=today', { abortKey: 'instant-abort' });
    await abortJsonRead;
    await new Promise((r) => setImmediate(r));
    abortSidecarApiKey('instant-abort');
    await assert.rejects(abortablePromise, (err) => err.name === 'AbortError');
    assert.equal(abortFetchCalls, 1, 'abort during 650ms backoff must cancel before any retry fires');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }

  // 4. Unregistered remote endpoint recovery cooldown prevents repeated syncAllWindows storms
  const cooldownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-cooldown-'));
  let cdpListHits = 0;
  const mockCdpSrv = http.createServer((_req, res) => {
    cdpListHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  await new Promise((resolve) => mockCdpSrv.listen(0, '127.0.0.1', resolve));
  const cdpPortFile = path.join(cooldownDir, 'DevToolsActivePort');
  fs.writeFileSync(cdpPortFile, `${mockCdpSrv.address().port}\n/devtools/browser/test`, 'utf8');
  const cooldownCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Remote endpoint initializing', retryable: true }),
    }),
    readAssetFn: async () => '',
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'composer' }),
    getBundleVersionFn: () => '1.3.8:9999999999999',
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: cdpPortFile },
    autoConfigureIdeArgv: false,
  });
  try {
    const { port, token } = await cooldownCtrl.ensureBridgeServer();
    await cooldownCtrl.syncAllWindows();
    const hitsAfterInit = cdpListHits;
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`http://127.0.0.1:${port}/api/telemetry?range=today`, {
        headers: {
          Origin: 'https://127.0.0.1:54321',
          'X-Usage-Monitor-Token': token,
          [WINDOW_BRIDGE_ENDPOINT_HEADER]: 'remote:ssh-nonexistent-1234567890ab',
        },
      });
      assert.equal(r.status, 503);
    }
    assert.equal(
      cdpListHits,
      hitsAfterInit + 1,
      'repeated requests for a missing remote endpoint must hit cooldown after one recovery sync'
    );
  } finally {
    await cooldownCtrl.stop();
    await new Promise((resolve) => mockCdpSrv.close(resolve));
    fs.rmSync(cooldownDir, { recursive: true, force: true });
  }
});

test('Round-2 regressions: unanchored title isolation, connection-scoped telemetry dedup, fast lease release during slow HTTP, concurrent GET CDP batch delivery, and fetch-first WS appError preservation', async () => {
  // 1. H1: Unanchored (SSH: ...) in conversation title must NOT generate stableHostKey or merge distinct remote targets
  const unanchored = extractRemoteHostMetadata({ isRemote: true }, 'Fix (SSH: demo) bug - Antigravity');
  assert.equal(unanchored.hasExplicitRemoteFlag, true);
  assert.equal(unanchored.hasRemoteTitleTag, false);
  assert.equal(unanchored.stableHostKey, '');

  const epOne = registerRemoteEndpoint({
    origin: 'http://127.0.0.1:54401',
    baseUrl: 'http://127.0.0.1:54401',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/unanchored-1',
    stableHostKey: unanchored.stableHostKey,
    label: unanchored.hostLabel || 'SSH:54401',
  });
  const epTwo = registerRemoteEndpoint({
    origin: 'http://127.0.0.1:54402',
    baseUrl: 'http://127.0.0.1:54402',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/unanchored-2',
    stableHostKey: unanchored.stableHostKey,
    label: unanchored.hostLabel || 'SSH:54402',
  });
  try {
    assert.notEqual(epOne.id, epTwo.id, 'distinct remote origins with unanchored SSH titles must keep distinct endpointIds');
    assert.equal(epOne.targets.size, 1);
    assert.equal(epTwo.targets.size, 1);
  } finally {
    clearRemoteEndpointRegistry();
  }

  // 2. H2: Outer inFlightRequests deduplication & fast snapshot must isolate reconnected remote connections
  const h = backendHarness({});
  const epReconn = h.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:51000',
    baseUrl: 'http://127.0.0.1:51000',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/reconn-1',
    label: 'old-conn',
    stableHostKey: 'reconn-host',
  });
  let releaseFirstConn;
  const firstConnGate = new Promise((resolve) => {
    releaseFirstConn = resolve;
  });
  let markFirstConnEntered;
  const firstConnEntered = new Promise((resolve) => {
    markFirstConnEntered = resolve;
  });
  const seenBaseUrls = [];
  h.setRemoteWindowRpcInvoker(async (ep, method) => {
    const snapBaseUrl = ep.baseUrl;
    if (method === 'GetAllCascadeTrajectories') {
      seenBaseUrls.push(snapBaseUrl);
      if (snapBaseUrl === 'http://127.0.0.1:51000') {
        markFirstConnEntered();
        await firstConnGate;
      }
      return { trajectorySummaries: {} };
    }
    if (method === 'GetUserStatus') {
      return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    }
    return {};
  });

  const firstPromise = h.executeTelemetryAction({ range: 'today' }, { endpointId: epReconn.id });
  await firstConnEntered;
  // Reconnect same stable endpoint to a new port while first request is still in-flight
  h.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:52000',
    baseUrl: 'http://127.0.0.1:52000',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/reconn-2',
    label: 'new-conn',
    stableHostKey: 'reconn-host',
  });
  const secondRes = await h.executeTelemetryAction({ range: 'today' }, { endpointId: epReconn.id });
  assert.equal(secondRes.status, 200);
  assert.equal(JSON.parse(secondRes.body).endpoint.label, 'new-conn');
  assert.deepEqual(seenBaseUrls, ['http://127.0.0.1:51000', 'http://127.0.0.1:52000']);

  // Now complete first request and verify it does NOT overwrite new connection's fast snapshot
  releaseFirstConn();
  const firstRes = await firstPromise;
  assert.equal(firstRes.status, 200);
  assert.equal(JSON.parse(firstRes.body).endpoint.label, 'old-conn');
  const fastAfterStale = await h.executeTelemetryAction(
    { range: 'today', scope: 'consumption' },
    { endpointId: epReconn.id }
  );
  assert.equal(JSON.parse(fastAfterStale.body).endpoint.label, 'new-conn');

  // 3. M1: Active slow HTTP request must NOT block stop() from releasing lease promptly within worker exit deadline
  const leaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-stop-lease-'));
  const leaseFile = path.join(leaseDir, 'window-bridge-lease.json');
  let releaseSlowHttp;
  const slowHttpGate = new Promise((resolve) => {
    releaseSlowHttp = resolve;
  });
  let markSlowHttpEntered;
  const slowHttpEntered = new Promise((resolve) => {
    markSlowHttpEntered = resolve;
  });
  const slowHttpCtrl = createWindowBridgeController({
    handleApiRequest: async () => {
      markSlowHttpEntered();
      await slowHttpGate;
      return { status: 200, contentType: 'application/json', body: '{}' };
    },
    readAssetFn: async () => '',
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'composer' }),
    getBundleVersionFn: () => '1.3.8:9999999999999',
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: path.join(leaseDir, 'none') },
    leaseFilePath: leaseFile,
    autoConfigureIdeArgv: false,
  });
  try {
    const { port, token } = await slowHttpCtrl.ensureBridgeServer();
    const pendingHttp = fetch(`http://127.0.0.1:${port}/api/telemetry?range=today`, {
      headers: {
        Origin: 'https://127.0.0.1:54321',
        'X-Usage-Monitor-Token': token,
      },
    }).catch(() => null);
    await slowHttpEntered;
    const stopStart = Date.now();
    await slowHttpCtrl.stop();
    const stopElapsed = Date.now() - stopStart;
    const afterStopLease = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
    assert.equal(afterStopLease.pid, 0, 'lease pid must be released immediately on stop()');
    assert.equal(afterStopLease.updatedAtMs, 0);
    assert.ok(stopElapsed < 1000, `stop() must finish well within 1200ms worker timeout (${stopElapsed}ms)`);
    releaseSlowHttp();
    await pendingHttp;
  } finally {
    fs.rmSync(leaseDir, { recursive: true, force: true });
  }

  // 4. M2: CDP rpcBatch executes independent GET items concurrently and delivers each result immediately
  const batchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-cdp-batch-'));
  const batchCdpSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify([
        {
          id: 'P1',
          type: 'page',
          url: 'https://127.0.0.1:54410/c/11111111-1111-1111-1111-111111111111',
          title: 'Antigravity',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/P1',
        },
      ])
    );
  });
  await new Promise((resolve) => batchCdpSrv.listen(0, '127.0.0.1', resolve));
  const batchPortFile = path.join(batchDir, 'DevToolsActivePort');
  fs.writeFileSync(batchPortFile, `${batchCdpSrv.address().port}\n/devtools/browser/batch`, 'utf8');
  const deliveredBatches = [];
  const batchCtx = vm.createContext({
    window: {
      location: { origin: 'https://127.0.0.1:54410', href: 'https://127.0.0.1:54410/c/11111111-1111-1111-1111-111111111111' },
      innerWidth: 1200,
      innerHeight: 800,
      __APP_CONFIG__: { productName: 'Antigravity', appVersion: '2.42.0' },
    },
    document: { title: 'Antigravity', hidden: false, querySelector: () => ({}), querySelectorAll: () => [] },
  });
  batchCtx.window.__AGUsageMonitorBridge = {
    port: 0,
    token: 'tok',
    endpointId: LOCAL_ENDPOINT_ID,
    transportMode: 'cdp',
    rpcQueue: [
      { id: 'get-1', path: '/api/telemetry?range=today', method: 'GET' },
      { id: 'get-2', path: '/api/telemetry?range=7d', method: 'GET' },
    ],
  };
  batchCtx.window.__AGUsageMonitorOverlay = {
    bundleVersion: '1.3.8:9999999999999',
    ensureAlive: () => true,
    getDockKind: () => 'composer',
    getMountMode: () => 'composer',
    updateBridge: (next) => Object.assign(batchCtx.window.__AGUsageMonitorBridge, next),
    deliverRpc: (items) => {
      deliveredBatches.push(items);
    },
    dispose: () => {},
  };
  class BatchMockWs {
    constructor() {
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const val = vm.runInContext(msg.params.expression, batchCtx);
      queueMicrotask(() =>
        this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }) })
      );
    }
    close() {}
  }
  let concurrentGets = 0;
  let maxConcurrentGets = 0;
  let releaseBothGets;
  const bothGetsEntered = new Promise((r) => {
    releaseBothGets = r;
  });
  const batchCtrl = createWindowBridgeController({
    handleApiRequest: async (_pathname, _method, data) => {
      concurrentGets += 1;
      maxConcurrentGets = Math.max(maxConcurrentGets, concurrentGets);
      if (concurrentGets >= 2) releaseBothGets();
      await Promise.race([bothGetsEntered, new Promise((r) => setTimeout(r, 100))]);
      concurrentGets -= 1;
      return { status: 200, contentType: 'application/json', body: JSON.stringify({ range: data.range }) };
    },
    readAssetFn: async () => '',
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'composer' }),
    getBundleVersionFn: () => '1.3.8:9999999999999',
    getLocalHubPortsFn: () => ({
      allPorts: new Set([54410]),
      httpPorts: new Set(),
      httpsPorts: new Set([54410]),
      csrfTokens: new Set(),
    }),
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: batchPortFile },
    WebSocketImpl: BatchMockWs,
    autoConfigureIdeArgv: false,
  });
  try {
    const syncRes = await batchCtrl.syncAllWindows();
    assert.equal(syncRes.relayedRpcCount, 2);
    assert.equal(maxConcurrentGets, 2, 'independent GET items in CDP rpcBatch must run concurrently');
    assert.equal(deliveredBatches.length, 2, 'each completed GET item is delivered immediately');
  } finally {
    await batchCtrl.stop();
    await new Promise((resolve) => batchCdpSrv.close(resolve));
    fs.rmSync(batchDir, { recursive: true, force: true });
  }

  // 5. M3: Fetch-first 401 -> WS application error preserves WS error, caches ws transport, and avoids cross-target retries
  let evalTargetCalls = 0;
  const appErrWindow = {
    location: { origin: 'http://127.0.0.1:54420', protocol: 'http:', host: '127.0.0.1:54420' },
    __APP_CONFIG__: {},
    fetch: async () => ({ ok: false, status: 401, text: async () => 'Unauthorized' }),
    WebSocket: class {
      constructor() {
        this.listeners = new Map();
        queueMicrotask(() => this._emit('open', {}));
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      _emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        queueMicrotask(() =>
          this._emit('message', {
            data: JSON.stringify({ streamId: msg.streamId, type: 'error', error: 'cascade not found' }),
          })
        );
      }
      close() {}
    },
  };
  const appErrCtx = vm.createContext({
    window: appErrWindow,
    AbortController,
    Date,
    Math,
    Promise,
    Error,
    JSON,
    Number,
    String,
    Boolean,
    setTimeout,
    clearTimeout,
  });
  const appErrExpr = buildWindowRemoteRpcExpression('GetCascadeTrajectory', { cascadeId: 'missing' }, 2500, 'http://127.0.0.1:54420');
  const appErrVal = await vm.runInContext(appErrExpr, appErrCtx);
  assert.equal(appErrVal.ok, false);
  assert.equal(appErrVal.appError, true);
  assert.match(appErrVal.error, /cascade not found/);
  assert.equal(appErrWindow.__agUmRemoteRpcTransport, 'ws', 'fetch-first WS appError must still cache ws transport');

  class AppErrTargetWs {
    constructor() {
      evalTargetCalls += 1;
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({
            id: msg.id,
            result: { result: { value: { ok: false, appError: true, status: 0, error: 'cascade not found' } } },
          }),
        })
      );
    }
    close() {}
  }
  const appErrCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    WebSocketImpl: AppErrTargetWs,
    autoConfigureIdeArgv: false,
  });
  const multiTargetEp = {
    id: 'remote:ssh-app-err-1234567890ab',
    origin: 'http://127.0.0.1:54420',
    targets: new Map([
      ['ws://127.0.0.1:9222/devtools/page/T1', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/T1', origin: 'http://127.0.0.1:54420', lastSeenMs: 200 }],
      ['ws://127.0.0.1:9222/devtools/page/T2', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/T2', origin: 'http://127.0.0.1:54420', lastSeenMs: 100 }],
    ]),
  };
  await assert.rejects(
    () => appErrCtrl.invokeRemoteWindowRpc(multiTargetEp, 'GetCascadeTrajectory', { cascadeId: 'missing' }, 2500),
    /cascade not found/
  );
  assert.equal(evalTargetCalls, 1, 'WS application error must fail fast without retrying sibling CDP targets');

  // 6. Round-3 edge checks:
  // 6a. invokeRemoteWindowRpc respects tight 1000ms total timeout without adding +500ms floor overshoot
  class HangingCdpWs {
    constructor() {
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send() {}
    close() {}
  }
  const tightCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    WebSocketImpl: HangingCdpWs,
    autoConfigureIdeArgv: false,
  });
  const tTight0 = Date.now();
  await assert.rejects(
    () => tightCtrl.invokeRemoteWindowRpc(multiTargetEp, 'GetUserStatus', {}, 1000),
    /timeout/i
  );
  assert.ok(Date.now() - tTight0 < 1350, `1000ms invokeRemoteWindowRpc must not overshoot to 1500ms (${Date.now() - tTight0}ms)`);

  // 6b. ABA reconnect (A -> B -> A) increments connectionGen so in-flight dedup & fast snapshot never reuse stale A1
  const hAba = backendHarness({});
  const epAba = hAba.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:51000',
    baseUrl: 'http://127.0.0.1:51000',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/aba-1',
    label: 'conn-A1',
    stableHostKey: 'aba-host',
  });
  let releaseA1;
  const a1Gate = new Promise((resolve) => {
    releaseA1 = resolve;
  });
  let markA1Entered;
  const a1Entered = new Promise((resolve) => {
    markA1Entered = resolve;
  });
  let abaTrajCalls = 0;
  hAba.setRemoteWindowRpcInvoker(async (ep, method) => {
    if (method === 'GetUserStatus') {
      return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    }
    if (method === 'GetAllCascadeTrajectories') {
      abaTrajCalls += 1;
      if (abaTrajCalls === 1) {
        markA1Entered();
        await a1Gate;
      }
      return { trajectorySummaries: {} };
    }
    return {};
  });
  const pA1 = hAba.executeTelemetryAction({ range: 'today' }, { endpointId: epAba.id });
  await a1Entered;
  hAba.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:52000',
    baseUrl: 'http://127.0.0.1:52000',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/aba-1',
    label: 'conn-B',
    stableHostKey: 'aba-host',
  });
  hAba.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:51000',
    baseUrl: 'http://127.0.0.1:51000',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/aba-1',
    label: 'conn-A2',
    stableHostKey: 'aba-host',
  });
  assert.equal(epAba.connectionGen, 3, 'A -> B -> A reconnect must monotonically increment connectionGen');
  const pA2Res = await hAba.executeTelemetryAction({ range: 'today' }, { endpointId: epAba.id });
  assert.equal(JSON.parse(pA2Res.body).endpoint.label, 'conn-A2');
  assert.equal(abaTrajCalls, 2, 'ABA reconnect must not reuse stale in-flight Promise from A1');
  releaseA1();
  await pA1;
  const fastAfterAba = await hAba.executeTelemetryAction(
    { range: 'today', scope: 'consumption' },
    { endpointId: epAba.id }
  );
  assert.equal(JSON.parse(fastAfterAba.body).endpoint.label, 'conn-A2');

  // 6c. Multi-window same SSH host steady-state polls must keep connectionGen and fast snapshot cache stable
  const hMulti = backendHarness({});
  const epMulti1 = hMulti.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:57201',
    baseUrl: 'http://127.0.0.1:57201',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/multi-w1',
    label: 'multi-host',
    stableHostKey: 'multi-host',
  });
  hMulti.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:57202',
    baseUrl: 'http://127.0.0.1:57202',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/multi-w2',
    label: 'multi-host',
    stableHostKey: 'multi-host',
  });
  const steadyGen = epMulti1.connectionGen;
  assert.equal(steadyGen, 2);
  let multiRpcCalls = 0;
  hMulti.setRemoteWindowRpcInvoker(async (_ep, method) => {
    multiRpcCalls += 1;
    if (method === 'GetUserStatus') {
      return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    }
    if (method === 'GetAllCascadeTrajectories') {
      return { trajectorySummaries: {} };
    }
    return {};
  });
  await hMulti.executeTelemetryAction({ range: 'today' }, { endpointId: epMulti1.id });
  const rpcCallsAfterWarmup = multiRpcCalls;
  // Simulate 3 repeated syncAllWindows passes registering the same two unchanged windows
  for (let i = 0; i < 3; i += 1) {
    hMulti.registerRemoteEndpoint({
      origin: 'http://127.0.0.1:57201',
      baseUrl: 'http://127.0.0.1:57201',
      csrfToken: '',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/multi-w1',
      label: 'multi-host',
      stableHostKey: 'multi-host',
    });
    hMulti.registerRemoteEndpoint({
      origin: 'http://127.0.0.1:57202',
      baseUrl: 'http://127.0.0.1:57202',
      csrfToken: '',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/multi-w2',
      label: 'multi-host',
      stableHostKey: 'multi-host',
    });
  }
  assert.equal(epMulti1.connectionGen, steadyGen, 'unchanged multi-window polls must not increment connectionGen');
  const fastMultiRes = await hMulti.executeTelemetryAction(
    { range: 'today', scope: 'consumption' },
    { endpointId: epMulti1.id }
  );
  assert.equal(fastMultiRes.status, 200);
  assert.equal(multiRpcCalls, rpcCallsAfterWarmup, 'fast consumption snapshot must stay warm across unchanged multi-window polls');

  // 6d. CDP 503 skips 750ms backoff retry when total cdpTimeoutMs (500ms) cannot fit retry budget
  const { callSidecarApi, deliverCdpBridgeResponses } = await import('../src/core/httpClient.js');
  const prevWin = globalThis.window;
  try {
    const tightBridge = {
      port: 18769,
      token: 'tok-tight-cdp',
      [WINDOW_BRIDGE_ENDPOINT_KEY]: 'remote:ssh-tight-1234567890ab',
      transportMode: 'cdp',
      rpcQueue: [],
      rpcPending: new Map(),
    };
    globalThis.window = { [WINDOW_BRIDGE_KEY]: tightBridge };
    const tCdp0 = Date.now();
    const tightPromise = callSidecarApi('/api/telemetry?range=today', { cdpTimeoutMs: 500 });
    assert.equal(tightBridge.rpcQueue.length, 1);
    const reqTight = tightBridge.rpcQueue.shift();
    deliverCdpBridgeResponses([
      { id: reqTight.id, ok: false, status: 503, retryable: true, error: 'Remote endpoint initializing' },
    ]);
    await assert.rejects(tightPromise, (err) => err.httpStatus === 503);
    assert.equal(tightBridge.rpcQueue.length, 0, 'exhausted 500ms CDP budget must not enqueue retry past deadline');
    assert.ok(Date.now() - tCdp0 < 300, 'skipped CDP retry must fail immediately without sleeping 750ms');
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test('Pre-release v1.3.9 hardening: stale remote scan cannot overwrite trajectory cache, atomic baseUrl/csrfToken pair, multi-target failover budget reservation, and non-blocking cross-window CDP sync', async () => {
  // 1. H1: Stale in-flight remote scan from older connectionGen must NOT overwrite newer connection's trajectory cache
  const nowIso = new Date().toISOString();
  const hStale = backendHarness({});
  const staleCid = '66666666-6666-4666-8666-000000000001';
  const epStale = hStale.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:51100',
    baseUrl: 'http://127.0.0.1:51100',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/stale-1',
    label: 'stale-A1',
    stableHostKey: 'stale-host',
  });
  let markOldTrajEntered;
  const oldTrajEntered = new Promise((resolve) => {
    markOldTrajEntered = resolve;
  });
  let releaseOldTraj;
  const oldTrajGate = new Promise((resolve) => {
    releaseOldTraj = resolve;
  });
  let trajFetchSeq = 0;
  const makeStep = (inTok, outTok) => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: nowIso,
      completedAt: nowIso,
      generatorModel: 'gemini-4-carbon-high',
      modelUsage: {
        model: 'gemini-4-carbon-high',
        inputTokens: String(inTok),
        outputTokens: String(outTok),
      },
    },
  });
  hStale.setRemoteWindowRpcInvoker(async (_ep, method) => {
    if (method === 'GetUserStatus') {
      return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    }
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [staleCid]: {
            stepCount: 2,
            createdTime: nowIso,
            lastModifiedTime: nowIso,
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
        },
      };
    }
    if (method === 'GetCascadeTrajectory') {
      trajFetchSeq += 1;
      if (trajFetchSeq === 1) {
        markOldTrajEntered();
        await oldTrajGate;
        return { trajectory: { steps: [makeStep(100, 50)] } };
      }
      return { trajectory: { steps: [makeStep(200, 50)] } };
    }
    return {};
  });

  const oldPollPromise = hStale.executeTelemetryAction(
    { conversationId: staleCid, range: 'today' },
    { endpointId: epStale.id }
  );
  await oldTrajEntered;

  // ABA reconnect: A -> B -> A while oldPollPromise is suspended in GetCascadeTrajectory
  hStale.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:52100',
    baseUrl: 'http://127.0.0.1:52100',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/stale-1',
    label: 'stale-B',
    stableHostKey: 'stale-host',
  });
  hStale.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:51100',
    baseUrl: 'http://127.0.0.1:51100',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/stale-1',
    label: 'stale-A2',
    stableHostKey: 'stale-host',
  });

  const freshRes = await hStale.executeTelemetryAction(
    { conversationId: staleCid, range: 'today' },
    { endpointId: epStale.id }
  );
  assert.equal(JSON.parse(freshRes.body).activeConversation.totalTokens, 250);

  // Now let stale A1 finish with 150 tokens; it must NOT overwrite A2's 250-token cache entry
  releaseOldTraj();
  await oldPollPromise;
  const cachedAfterStale = epStale.store.getCachedTrajectory(staleCid);
  assert.equal(cachedAfterStale.steps[0].inputTokens, 200, 'stale remote scan must not overwrite newer connection trajectory cache');
  const nextPollRes = await hStale.executeTelemetryAction(
    { conversationId: staleCid, range: 'today' },
    { endpointId: epStale.id }
  );
  assert.equal(JSON.parse(nextPollRes.body).activeConversation.totalTokens, 250);

  // 2. H2: Multi-window mixed CSRF (non-empty + empty) keeps (baseUrl, csrfToken) atomic and never leaks A's token to B's port
  const epMixA = registerRemoteEndpoint({
    origin: 'http://127.0.0.1:57301',
    baseUrl: 'http://127.0.0.1:57301',
    csrfToken: 'tok-window-a',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/mix-a',
    label: 'mix-host',
    stableHostKey: 'mix-host',
  });
  registerRemoteEndpoint({
    origin: 'http://127.0.0.1:57302',
    baseUrl: 'http://127.0.0.1:57302',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/mix-b',
    label: 'mix-host',
    stableHostKey: 'mix-host',
  });
  try {
    assert.equal(epMixA.baseUrl, 'http://127.0.0.1:57302');
    assert.equal(epMixA.csrfToken, '');
    const steadyMixGen = epMixA.connectionGen;
    // Repeat steady-state poll for A then B: B must STILL have empty csrfToken (never inherit A's token) and gen stays steady
    registerRemoteEndpoint({
      origin: 'http://127.0.0.1:57301',
      baseUrl: 'http://127.0.0.1:57301',
      csrfToken: 'tok-window-a',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/mix-a',
      label: 'mix-host',
      stableHostKey: 'mix-host',
    });
    assert.equal(epMixA.baseUrl, 'http://127.0.0.1:57301');
    assert.equal(epMixA.csrfToken, 'tok-window-a');
    registerRemoteEndpoint({
      origin: 'http://127.0.0.1:57302',
      baseUrl: 'http://127.0.0.1:57302',
      csrfToken: '',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/mix-b',
      label: 'mix-host',
      stableHostKey: 'mix-host',
    });
    assert.equal(epMixA.baseUrl, 'http://127.0.0.1:57302');
    assert.equal(epMixA.csrfToken, '', 'Window B with empty csrfToken must never inherit Window A token');
    assert.equal(epMixA.connectionGen, steadyMixGen);

    // Same port CSRF disappearing (non-empty -> empty) clears token and bumps connectionGen
    registerRemoteEndpoint({
      origin: 'http://127.0.0.1:57301',
      baseUrl: 'http://127.0.0.1:57301',
      csrfToken: '',
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/mix-a',
      label: 'mix-host',
      stableHostKey: 'mix-host',
    });
    assert.equal(epMixA.csrfToken, '');
    assert.equal(epMixA.connectionGen, steadyMixGen + 1);
  } finally {
    clearRemoteEndpointRegistry();
  }

  // 3. M1: Hanging first CDP target reserves budget so failover reaches healthy second target within 1000ms total
  const triedTargets = [];
  class FailoverBudgetWs {
    constructor(url) {
      this.url = url;
      triedTargets.push(url);
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (this.url.endsWith('/hang')) {
        return; // Simulate completely hanging first target
      }
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({
            id: msg.id,
            result: { result: { value: { ok: true, status: 200, transport: 'ws', data: { userStatus: { ok: true } } } } },
          }),
        })
      );
    }
    close() {}
  }
  const failoverCtrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    WebSocketImpl: FailoverBudgetWs,
    autoConfigureIdeArgv: false,
  });
  const failoverEp = {
    id: 'remote:ssh-failover-1234567890ab',
    origin: 'http://127.0.0.1:54430',
    targets: new Map([
      ['ws://127.0.0.1:9222/devtools/page/hang', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/hang', origin: 'http://127.0.0.1:54430', lastSeenMs: 200 }],
      ['ws://127.0.0.1:9222/devtools/page/ok', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/ok', origin: 'http://127.0.0.1:54430', lastSeenMs: 100 }],
    ]),
  };
  const tFailover0 = Date.now();
  const failoverRes = await failoverCtrl.invokeRemoteWindowRpc(failoverEp, 'GetUserStatus', {}, 1000);
  assert.equal(failoverRes.userStatus.ok, true);
  assert.deepEqual(triedTargets, [
    'ws://127.0.0.1:9222/devtools/page/hang',
    'ws://127.0.0.1:9222/devtools/page/ok',
  ]);
  assert.ok(Date.now() - tFailover0 < 1000, 'failover to healthy second target must finish within 1000ms budget');

  // 4. M2: Slow remote SSH window CDP RPC must NOT block local window CDP RPC delivery during syncAllWindows
  const concDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-monitor-conc-win-'));
  const concCdpSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify([
        {
          id: 'SSH1',
          type: 'page',
          url: 'https://127.0.0.1:54441/c/11111111-1111-1111-1111-111111111111',
          title: 'proj (SSH: slow-box) - Antigravity',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/SSH1',
        },
        {
          id: 'LOC1',
          type: 'page',
          url: 'https://127.0.0.1:54440/c/22222222-2222-2222-2222-222222222222',
          title: 'Antigravity',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/LOC1',
        },
      ])
    );
  });
  await new Promise((resolve) => concCdpSrv.listen(0, '127.0.0.1', resolve));
  concCdpSrv.unref?.();
  const concPortFile = path.join(concDir, 'DevToolsActivePort');
  fs.writeFileSync(concPortFile, `${concCdpSrv.address().port}\n/devtools/browser/conc`, 'utf8');

  let markLocalDelivered;
  const localDelivered = new Promise((resolve) => {
    markLocalDelivered = resolve;
  });
  let releaseSlowSshRpc;
  const slowSshGate = new Promise((resolve) => {
    releaseSlowSshRpc = resolve;
  });
  let sshRpcFinished = false;
  const makeWinCtx = (origin, title, epId, rpcId) => {
    const ctx = vm.createContext({
      window: {
        location: { origin, href: `${origin}/c/11111111-1111-1111-1111-111111111111` },
        innerWidth: 1200,
        innerHeight: 800,
        __APP_CONFIG__: { productName: 'Antigravity', appVersion: '2.42.0' },
      },
      document: { title, hidden: false, querySelector: () => ({}), querySelectorAll: () => [] },
    });
    ctx.window.__AGUsageMonitorBridge = {
      port: 0,
      token: 'tok',
      endpointId: epId,
      transportMode: 'cdp',
      rpcQueue: [{ id: rpcId, path: '/api/telemetry?range=today', method: 'GET' }],
    };
    ctx.window.__AGUsageMonitorOverlay = {
      bundleVersion: '1.3.8:9999999999999',
      ensureAlive: () => true,
      getDockKind: () => 'composer',
      getMountMode: () => 'composer',
      updateBridge: (next) => Object.assign(ctx.window.__AGUsageMonitorBridge, next),
      deliverRpc: (items) => {
        if (rpcId === 'local-fast') markLocalDelivered(items);
      },
      dispose: () => {},
    };
    return ctx;
  };
  const sshEpIdentity = buildRemoteEndpointIdentity({ stableHostKey: 'slow-box', hostLabel: 'slow-box' });
  const concContexts = new Map([
    [
      'ws://127.0.0.1:9222/devtools/page/SSH1',
      makeWinCtx('https://127.0.0.1:54441', 'proj (SSH: slow-box) - Antigravity', sshEpIdentity.id, 'ssh-slow'),
    ],
    [
      'ws://127.0.0.1:9222/devtools/page/LOC1',
      makeWinCtx('https://127.0.0.1:54440', 'Antigravity', LOCAL_ENDPOINT_ID, 'local-fast'),
    ],
  ]);
  class ConcWinWs {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      const val = vm.runInContext(msg.params.expression, concContexts.get(this.url));
      queueMicrotask(() =>
        this._emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: val } } }) })
      );
    }
    close() {}
  }
  const concCtrl = createWindowBridgeController({
    handleApiRequest: async (_pathname, _method, _data, ctx) => {
      if (ctx?.endpointId === sshEpIdentity.id) {
        await slowSshGate;
        sshRpcFinished = true;
      }
      return { status: 200, contentType: 'application/json', body: '{"ok":true}' };
    },
    readAssetFn: async () => '',
    getSettingsFn: () => ({ enableWindowOverlay: true, windowMountMode: 'composer' }),
    getBundleVersionFn: () => '1.3.8:9999999999999',
    getLocalHubPortsFn: () => ({
      allPorts: new Set([54440]),
      httpPorts: new Set(),
      httpsPorts: new Set([54440]),
      csrfTokens: new Set(),
    }),
    env: { ANTIGRAVITY_DEVTOOLS_PORT_FILE: concPortFile },
    WebSocketImpl: ConcWinWs,
    autoConfigureIdeArgv: false,
  });
  try {
    const syncPromise = concCtrl.syncAllWindows();
    const localItems = await Promise.race([
      localDelivered,
      new Promise((_, reject) => setTimeout(() => reject(new Error('local window was blocked by slow SSH window')), 1500)),
    ]);
    assert.equal(sshRpcFinished, false, 'local window must receive CDP delivery while slow SSH window is still in-flight');
    assert.equal(localItems[0].id, 'local-fast');
    releaseSlowSshRpc();
    const syncOut = await syncPromise;
    assert.equal(syncOut.relayedRpcCount, 2);
  } finally {
    releaseSlowSshRpc?.();
    await concCtrl.stop();
    await new Promise((resolve) => concCdpSrv.close(resolve));
    fs.rmSync(concDir, { recursive: true, force: true });
    clearRemoteEndpointRegistry();
  }

  // 5. Follow-up regressions:
  // 5a. Reconnect during Tier-1 GetUserStatus must NOT register old inFlightTelemetrySources under new connection signature
  //     and stale Tier-1 failure must NOT trip the new connection's Tier-2 circuit breaker
  const t1Cid = '77777777-7777-4777-8777-000000000001';
  let markOldUserStatusEntered;
  const oldUserStatusEntered = new Promise((resolve) => {
    markOldUserStatusEntered = resolve;
  });
  let releaseOldUserStatus;
  const oldUserStatusGate = new Promise((resolve) => {
    releaseOldUserStatus = resolve;
  });
  let newPortTrajCalls = 0;
  let tier2FallbackCalls = 0;
  const hTier1Reconn = backendHarness({
    remoteFetch: async (url) => {
      if (String(url).startsWith('http://127.0.0.1:51200/')) {
        markOldUserStatusEntered();
        await oldUserStatusGate;
        return { ok: false, status: 403, text: async () => 'stale-403' };
      }
      if (String(url).includes('/GetUserStatus')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } }),
        };
      }
      if (String(url).includes('/GetAllCascadeTrajectories')) {
        newPortTrajCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            trajectorySummaries: {
              [t1Cid]: { stepCount: 1, createdTime: nowIso, lastModifiedTime: nowIso, status: 'CASCADE_RUN_STATUS_IDLE' },
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ trajectory: { steps: [makeStep(200, 50)] } }),
      };
    },
  });
  const epT1 = hTier1Reconn.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:51200',
    baseUrl: 'http://127.0.0.1:51200',
    csrfToken: 'tok-old-1',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/t1-reconn',
    label: 't1-host',
    stableHostKey: 't1-host',
  });
  hTier1Reconn.setRemoteWindowRpcInvoker(async (_ep, method) => {
    tier2FallbackCalls += 1;
    if (method === 'GetUserStatus') {
      return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } };
    }
    if (method === 'GetAllCascadeTrajectories') {
      return {
        trajectorySummaries: {
          [t1Cid]: { stepCount: 1, createdTime: nowIso, lastModifiedTime: nowIso, status: 'CASCADE_RUN_STATUS_IDLE' },
        },
      };
    }
    return { trajectory: { steps: [makeStep(200, 50)] } };
  });

  const oldT1Promise = hTier1Reconn.executeTelemetryAction(
    { conversationId: t1Cid, range: 'today' },
    { endpointId: epT1.id }
  );
  await oldUserStatusEntered;
  // Reconnect with a new port + fresh csrfToken while old Tier-1 GetUserStatus is still pending
  hTier1Reconn.registerRemoteEndpoint({
    origin: 'http://127.0.0.1:52200',
    baseUrl: 'http://127.0.0.1:52200',
    csrfToken: 'tok-new-2',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/t1-reconn',
    label: 't1-host',
    stableHostKey: 't1-host',
  });
  // Release old Tier-1 request and concurrently fire a new-connection telemetry request
  releaseOldUserStatus();
  const [, newConnRes] = await Promise.all([
    oldT1Promise,
    hTier1Reconn.executeTelemetryAction(
      { conversationId: t1Cid, range: 'today' },
      { endpointId: epT1.id }
    ),
  ]);
  assert.equal(
    hTier1Reconn.shouldRemoteEndpointPreferTier2(epT1),
    false,
    'stale Tier-1 failure from old connection must NOT trip new connection Tier-2 breaker'
  );
  assert.equal(tier2FallbackCalls, 0, 'stale Tier-1 failure after reconnect must NOT fall back to Tier-2 on the new connection');
  assert.equal(newPortTrajCalls, 1, 'stale old-connection request must NOT fire GetAllCascadeTrajectories against the new connection');
  assert.equal(JSON.parse(newConnRes.body).activeConversation.totalTokens, 250);

  // 5b. Case-only label flip (MYBOX vs mybox) on same host must NOT increment connectionGen
  const epCase = registerRemoteEndpoint({
    origin: 'http://127.0.0.1:57401',
    baseUrl: 'http://127.0.0.1:57401',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/case-1',
    label: 'MYBOX',
    stableHostKey: 'MYBOX',
  });
  registerRemoteEndpoint({
    origin: 'http://127.0.0.1:57402',
    baseUrl: 'http://127.0.0.1:57402',
    csrfToken: '',
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/case-2',
    label: 'mybox',
    stableHostKey: 'mybox',
  });
  try {
    const genBeforeFlip = epCase.connectionGen;
    for (let i = 0; i < 3; i += 1) {
      registerRemoteEndpoint({
        origin: 'http://127.0.0.1:57401',
        baseUrl: 'http://127.0.0.1:57401',
        csrfToken: '',
        wsUrl: 'ws://127.0.0.1:9222/devtools/page/case-1',
        label: 'MYBOX',
        stableHostKey: 'MYBOX',
      });
      registerRemoteEndpoint({
        origin: 'http://127.0.0.1:57402',
        baseUrl: 'http://127.0.0.1:57402',
        csrfToken: '',
        wsUrl: 'ws://127.0.0.1:9222/devtools/page/case-2',
        label: 'mybox',
        stableHostKey: 'mybox',
      });
    }
    assert.equal(epCase.connectionGen, genBeforeFlip, 'case-only label alternation must not increment connectionGen');
  } finally {
    clearRemoteEndpointRegistry();
  }

  // 5c. 4-target failover under 1000ms budget reaches healthy 4th target AND 375ms tight fetch 401 falls back to WS
  const tried4 = [];
  class Failover4Ws {
    constructor(url) {
      this.url = url;
      tried4.push(url);
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (!this.url.endsWith('/ok4')) return;
      queueMicrotask(() =>
        this._emit('message', {
          data: JSON.stringify({
            id: msg.id,
            result: { result: { value: { ok: true, status: 200, transport: 'ws', data: { userStatus: { ok: true } } } } },
          }),
        })
      );
    }
    close() {}
  }
  const failover4Ctrl = createWindowBridgeController({
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    WebSocketImpl: Failover4Ws,
    autoConfigureIdeArgv: false,
  });
  const failover4Ep = {
    id: 'remote:ssh-failover4-1234567890ab',
    origin: 'http://127.0.0.1:54431',
    targets: new Map([
      ['ws://127.0.0.1:9222/devtools/page/h1', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/h1', origin: 'http://127.0.0.1:54431', lastSeenMs: 400 }],
      ['ws://127.0.0.1:9222/devtools/page/h2', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/h2', origin: 'http://127.0.0.1:54431', lastSeenMs: 300 }],
      ['ws://127.0.0.1:9222/devtools/page/h3', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/h3', origin: 'http://127.0.0.1:54431', lastSeenMs: 200 }],
      ['ws://127.0.0.1:9222/devtools/page/ok4', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/ok4', origin: 'http://127.0.0.1:54431', lastSeenMs: 100 }],
    ]),
  };
  const res4 = await failover4Ctrl.invokeRemoteWindowRpc(failover4Ep, 'GetUserStatus', {}, 1000);
  assert.equal(res4.userStatus.ok, true);
  assert.deepEqual(tried4, [
    'ws://127.0.0.1:9222/devtools/page/h1',
    'ws://127.0.0.1:9222/devtools/page/h2',
    'ws://127.0.0.1:9222/devtools/page/h3',
    'ws://127.0.0.1:9222/devtools/page/ok4',
  ]);

  const tight401Win = {
    location: { origin: 'http://127.0.0.1:54432', protocol: 'http:', host: '127.0.0.1:54432' },
    __APP_CONFIG__: {},
    fetch: () =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ ok: false, status: 401, text: async () => 'Unauthorized' }), 85)
      ),
    WebSocket: class {
      constructor() {
        this.listeners = new Map();
        queueMicrotask(() => this._emit('open', {}));
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      _emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        queueMicrotask(() =>
          this._emit('message', {
            data: JSON.stringify({ streamId: msg.streamId, payload: { userStatus: { ok: true } } }),
          })
        );
      }
      close() {}
    },
  };
  const tight401Ctx = vm.createContext({
    window: tight401Win,
    AbortController,
    Date,
    Math,
    Promise,
    Error,
    JSON,
    Number,
    String,
    Boolean,
    setTimeout,
    clearTimeout,
  });
  const tight401Res = await vm.runInContext(
    buildWindowRemoteRpcExpression('GetUserStatus', {}, 375, 'http://127.0.0.1:54432'),
    tight401Ctx
  );
  assert.equal(tight401Res.ok, true, '85ms HTTP 401 within 375ms budget must still fall back to WS');
  assert.equal(tight401Res.transport, 'ws');
});



