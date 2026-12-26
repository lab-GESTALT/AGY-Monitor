/**
 * @fileoverview Async HTTP client with AbortController cancellation for stale
 * polling requests, concurrent GET deduplication, and dual-mode transport
 * (Sidecar Webview `window.sidecar.fetch` + Main Window Loopback Bridge).
 */

import {
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
  WINDOW_BRIDGE_ENDPOINT_KEY,
  readInjectedWindowBridge,
} from '../../shared/window-bridge-protocol.mjs';

const inFlightGets = new Map();
const activeControllers = new Map();

export function abortSidecarApiKey(abortKey) {
  if (!abortKey) return;
  const prev = activeControllers.get(abortKey);
  if (prev) {
    activeControllers.delete(abortKey);
    prev.abort();
  }
}

/**
 * 读取主窗口双栖模式下注入的本地桥接配置（`port`、`token`、`bundleVersion`、`stylesCss`）。
 *
 * @returns {{ port: number, token: string, bundleVersion?: string, stylesCss?: string } | null}
 */
export function getWindowBridgeConfig() {
  const br = readInjectedWindowBridge();
  const port = Number(br?.port || 0);
  if (br && Number.isInteger(port) && port > 0 && typeof br.token === 'string' && br.token) {
    return br;
  }
  return null;
}

/**
 * 判断当前脚本是否以双栖悬浮模式运行在宿主主聊天窗口内（而非右侧辅助栏 Webview）。
 *
 * @returns {boolean}
 */
export function isWindowOverlayMode() {
  if (typeof window === 'undefined') return false;
  if (window.sidecar?.fetch) return false;
  return Boolean(getWindowBridgeConfig());
}

/**
 * 接收 Sidecar 通过 CDP `Runtime.evaluate` 批量投递的 RPC 响应，完成因 CSP/代理解除 HTTP 直连时的兜底请求。
 *
 * @param {Array<{ id: string, ok: boolean, status?: number, data?: any, error?: string }>} responses
 * @returns {number}
 */
export function deliverCdpBridgeResponses(responses) {
  const br = getWindowBridgeConfig();
  if (!br || !(br.rpcPending instanceof Map) || !Array.isArray(responses)) return 0;
  let delivered = 0;
  for (const item of responses) {
    const entry = br.rpcPending.get(item?.id);
    if (!entry) continue;
    br.rpcPending.delete(item.id);
    delivered += 1;
    if (item.ok) {
      entry.resolve(item.data);
    } else {
      const err = new Error(item.error || `HTTP ${item.status || 500}`);
      err.httpStatus = item.status;
      if (item.retryable) err.retryable = true;
      entry.reject(err);
    }
  }
  return delivered;
}

function callViaCdpBridge(bridge, path, { method, body, signal, cdpTimeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    if (!Array.isArray(bridge.rpcQueue)) bridge.rpcQueue = [];
    if (!(bridge.rpcPending instanceof Map)) bridge.rpcPending = new Map();

    const reqId = `rpc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const cleanupQueueItem = () => {
      if (!Array.isArray(bridge.rpcQueue)) return false;
      const idx = bridge.rpcQueue.findIndex((item) => item?.id === reqId);
      if (idx < 0) return false;
      bridge.rpcQueue.splice(idx, 1);
      return true;
    };

    const timeoutId = setTimeout(() => {
      bridge.rpcPending.delete(reqId);
      signal?.removeEventListener('abort', onAbort);
      const err = new Error('CDP bridge timeout');
      // The CDP relay removes each request from the queue before executing it.
      err.notDelivered = cleanupQueueItem();
      reject(err);
    }, cdpTimeoutMs);

    const onAbort = () => {
      clearTimeout(timeoutId);
      bridge.rpcPending.delete(reqId);
      cleanupQueueItem();
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    bridge.rpcPending.set(reqId, {
      resolve: (data) => {
        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    });

    if (bridge.rpcQueue.length >= 16) {
      const dropped = bridge.rpcQueue.shift();
      if (dropped?.id) {
        const stale = bridge.rpcPending.get(dropped.id);
        bridge.rpcPending.delete(dropped.id);
        const err = new Error('CDP queue superseded');
        err.notDelivered = true;
        stale?.reject(err);
      }
    }
    bridge.rpcQueue.push({ id: reqId, path, method, body });
  });
}

const NON_IDEMPOTENT_POST_PATHS = new Set([
  '/api/export-file',
  '/api/reveal-file',
  '/api/bridge/relaunch',
  '/api/plugin-update',
  '/api/host-perf/fix-apply',
  '/api/host-perf/locks-purge',
  '/api/host-perf/action',
]);

function isNonIdempotentPost(path, upperMethod, body) {
  if (upperMethod !== 'POST') return false;
  const pathname = String(path || '').split('?')[0];
  if (NON_IDEMPOTENT_POST_PATHS.has(pathname)) return true;
  return Boolean(
    pathname === '/api/settings' && (body?.__exportFileAction || body?.__bridgeAction === 'relaunch')
  );
}

function sleepWithAbort(delayMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export async function callSidecarApi(path, { method = 'GET', body, abortKey = '', cdpTimeoutMs = 0 } = {}) {
  const upperMethod = method.toUpperCase();
  const nonIdempotent = isNonIdempotentPost(path, upperMethod, body);
  const initialSidecar = typeof window !== 'undefined' ? window.sidecar : null;
  const initialBridgeCfg = !initialSidecar?.fetch ? getWindowBridgeConfig() : null;
  const startedWithBridge = Boolean(initialBridgeCfg);
  const activeEndpointId =
    String(initialBridgeCfg?.[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID).trim() ||
    LOCAL_ENDPOINT_ID;
  const isRemoteEp =
    activeEndpointId !== LOCAL_ENDPOINT_ID || Boolean(initialBridgeCfg?.isRemoteEndpoint);
  const effectiveCdpTimeoutMs =
    Number(cdpTimeoutMs) > 0 ? Number(cdpTimeoutMs) : isRemoteEp ? 25000 : 3500;
  const dedupKey = upperMethod === 'GET' && !abortKey ? `${activeEndpointId}::${path}` : '';

  if (dedupKey && inFlightGets.has(dedupKey)) {
    return inFlightGets.get(dedupKey);
  }

  let signal;
  let requestController = null;
  if (abortKey && typeof AbortController !== 'undefined') {
    const prev = activeControllers.get(abortKey);
    if (prev) {
      prev.abort();
    }
    requestController = new AbortController();
    activeControllers.set(abortKey, requestController);
    signal = requestController.signal;
  }

  const createAbortError = (message = 'Request aborted') => {
    const abortErr = new Error(message);
    abortErr.name = 'AbortError';
    return abortErr;
  };

  const isRetryableTransientError = (err) =>
    !nonIdempotent && Boolean(err?.retryable || (upperMethod === 'GET' && err?.httpStatus === 503));

  const ensureEndpointUnchanged = (targetBridge) => {
    if (startedWithBridge && !targetBridge) {
      const goneErr = new Error('Bridge disconnected');
      goneErr.name = 'AbortError';
      throw goneErr;
    }
    if (!targetBridge) return;
    const currentEndpointId =
      String(targetBridge[WINDOW_BRIDGE_ENDPOINT_KEY] || LOCAL_ENDPOINT_ID).trim() ||
      LOCAL_ENDPOINT_ID;
    if (currentEndpointId !== activeEndpointId) {
      const switchErr = new Error('Bridge endpoint switched');
      switchErr.name = 'AbortError';
      throw switchErr;
    }
  };

  const execHttpOnce = async (activeBridge) => {
    ensureEndpointUnchanged(activeBridge);
    const sidecar = typeof window !== 'undefined' ? window.sidecar : null;
    const fetchFn = sidecar?.fetch
      ? sidecar.fetch.bind(sidecar)
      : typeof window !== 'undefined' && typeof window.fetch === 'function'
        ? window.fetch.bind(window)
        : globalThis.fetch.bind(globalThis);
    const requestUrl = activeBridge ? `http://127.0.0.1:${activeBridge.port}${path}` : path;
    const headers = {};
    if (body !== undefined || !activeBridge) {
      headers['Content-Type'] = 'application/json';
    }
    if (activeBridge) {
      headers['X-Usage-Monitor-Token'] = activeBridge.token;
      const epId = String(activeBridge[WINDOW_BRIDGE_ENDPOINT_KEY] || '').trim();
      if (epId && epId !== LOCAL_ENDPOINT_ID) {
        headers[WINDOW_BRIDGE_ENDPOINT_HEADER] = epId;
      }
    }
    const res = await fetchFn(requestUrl, {
      method: upperMethod,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const data = await res.json().catch(() => ({}));
    if (signal?.aborted) {
      const abortErr = new Error('Request aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (!res.ok) {
      const httpErr = new Error(data?.error || `HTTP ${res.status}`);
      httpErr.httpStatus = res.status;
      httpErr.retryable = Boolean(data?.retryable);
      httpErr.bridgeTokenRejected =
        Boolean(activeBridge) && res.status === 403 && data?.error === 'Invalid bridge token';
      throw httpErr;
    }
    if (activeBridge) {
      activeBridge.transportMode = 'http';
    }
    return data;
  };

  const fallbackViaCdpWithRecovery = async (initialBridge) => {
    ensureEndpointUnchanged(initialBridge);
    initialBridge.transportMode = 'cdp';
    const cdpDeadlineMs = Date.now() + effectiveCdpTimeoutMs;
    const runCdpOnce = (targetBridge, timeoutBudgetMs) => {
      ensureEndpointUnchanged(targetBridge);
      return callViaCdpBridge(targetBridge, path, {
        method: upperMethod,
        body,
        signal,
        cdpTimeoutMs: timeoutBudgetMs,
      });
    };
    let finalCdpErr = null;
    try {
      return await runCdpOnce(initialBridge, effectiveCdpTimeoutMs);
    } catch (cdpErr) {
      if (signal?.aborted) {
        throw cdpErr?.name === 'AbortError' ? cdpErr : createAbortError();
      }
      if (cdpErr?.name === 'AbortError') {
        throw cdpErr;
      }
      finalCdpErr = cdpErr;
      if (isRetryableTransientError(cdpErr)) {
        const retryDelayMs = 750;
        const remainingBeforeSleep = cdpDeadlineMs - Date.now();
        if (remainingBeforeSleep > retryDelayMs + 200) {
          await sleepWithAbort(retryDelayMs, signal);
          const retryBridge = getWindowBridgeConfig();
          ensureEndpointUnchanged(retryBridge);
          const retryBudgetMs = cdpDeadlineMs - Date.now();
          if (retryBudgetMs >= 200) {
            try {
              return await runCdpOnce(retryBridge, retryBudgetMs);
            } catch (retryErr) {
              if (signal?.aborted) {
                throw retryErr?.name === 'AbortError' ? retryErr : createAbortError();
              }
              if (retryErr?.name === 'AbortError') {
                throw retryErr;
              }
              finalCdpErr = retryErr;
            }
          }
        }
      }
      if (finalCdpErr?.httpStatus && finalCdpErr.httpStatus !== 403) {
        throw finalCdpErr;
      }
      if (nonIdempotent && !finalCdpErr?.notDelivered) {
        throw finalCdpErr;
      }
      // 热更新或守护重启期间若 CDP 尚未轮询投递，自动重置回 HTTP 并用最新桥接端口重试一次；
      // 但若端点已切换（例如本地 <-> SSH）或桥接已移除，绝不将旧端点请求重放至新端点或宿主原点
      const latestBridge = getWindowBridgeConfig();
      ensureEndpointUnchanged(latestBridge);
      return execHttpOnce(latestBridge);
    }
  };

  const runRequest = async () => {
    let activeBridge = initialBridgeCfg;
    if (activeBridge && activeBridge.transportMode === 'cdp') {
      return fallbackViaCdpWithRecovery(activeBridge);
    }

    try {
      return await execHttpOnce(activeBridge);
    } catch (fetchErr) {
      if (signal?.aborted) {
        throw fetchErr?.name === 'AbortError' ? fetchErr : createAbortError();
      }
      if (fetchErr?.name === 'AbortError') {
        throw fetchErr;
      }
      let lastErr = fetchErr;
      let didTransientRetry = false;
      if (isRetryableTransientError(lastErr)) {
        didTransientRetry = true;
        for (const delayMs of [650, 1400]) {
          await sleepWithAbort(delayMs, signal);
          const latestBr = startedWithBridge ? getWindowBridgeConfig() : null;
          ensureEndpointUnchanged(latestBr);
          activeBridge = latestBr;
          try {
            return await execHttpOnce(latestBr);
          } catch (retryErr) {
            if (signal?.aborted) {
              throw retryErr?.name === 'AbortError' ? retryErr : createAbortError();
            }
            if (retryErr?.name === 'AbortError') {
              throw retryErr;
            }
            lastErr = retryErr;
            if (!isRetryableTransientError(retryErr)) {
              break;
            }
          }
        }
      }
      if (!startedWithBridge) {
        // 辅助栏 Webview 在 Worker 热替换瞬间若有极短暂网络抖动，延迟 180ms 自动无感重试一次；
        // 若此前已执行过 503 退避重试则不再叠加第 4 次请求
        if (upperMethod === 'GET' && !didTransientRetry) {
          await sleepWithAbort(180, signal);
          return execHttpOnce(null);
        }
        throw lastErr;
      }
      // 仅阻断非幂等写接口在网络歧义失败时跨通道重放；幂等设置/同步操作仍允许无缝降级至 CDP
      if (nonIdempotent && !lastErr?.bridgeTokenRejected) {
        throw lastErr;
      }
      if (lastErr?.httpStatus && lastErr.httpStatus !== 403) {
        throw lastErr;
      }
      const latestBridgeForCdp = getWindowBridgeConfig();
      ensureEndpointUnchanged(latestBridgeForCdp);
      return fallbackViaCdpWithRecovery(latestBridgeForCdp);
    }
  };

  const promise = runRequest().finally(() => {
    if (dedupKey) {
      inFlightGets.delete(dedupKey);
    }
    if (abortKey && requestController && activeControllers.get(abortKey) === requestController) {
      activeControllers.delete(abortKey);
    }
  });

  if (dedupKey) {
    inFlightGets.set(dedupKey, promise);
  }
  return promise;
}
