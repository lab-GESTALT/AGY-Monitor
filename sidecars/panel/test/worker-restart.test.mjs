import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { stripModuleSyntax } from '../scripts/build-bundle.mjs';
import { isLocalHostRequest, isTrustedSidecarRequest } from '../backend/http-helpers.mjs';
import { BRIDGE_API_ROUTE_DEFS } from '../shared/window-bridge-protocol.mjs';

const mainUrl = new URL('../main.mjs', import.meta.url);
const source = stripModuleSyntax(readFileSync(mainUrl, 'utf8'))
  .replaceAll('import.meta.url', JSON.stringify(mainUrl.href));

function startSidecar(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const workers = [];
  const routes = new Map();
  class Worker extends EventEmitter {
    constructor() {
      super();
      workers.push(this);
    }
    postMessage(msg) {
      if (msg.type === 'shutdown') {
        this.emit('message', { type: 'shutdown_ack', id: msg.id });
      } else if (!this.emit('api', msg)) {
        this.emit('message', { type: 'api_result', id: msg.id, ok: true, response: { status: 200, body: '{}' } });
      }
    }
    terminate() {
      this.emit('exit', 0);
    }
  }
  class SidecarApp {
    page() {}
    run() {}
    api(path, handler, method) { routes.set(`${method} ${path}`, handler); }
  }
  runInNewContext(source, {
    Worker, SidecarApp, BRIDGE_API_ROUTE_DEFS, isLocalHostRequest, isTrustedSidecarRequest,
    URL, Response, Date, setTimeout, clearTimeout, process: { env: {}, once() {} },
  });
  return {
    workers,
    tick: (ms) => t.mock.timers.tick(ms),
    get: (req) => routes.get('GET /api/telemetry')(undefined, req),
    post: (data = {}, req) => routes.get('POST /api/settings')(data, req),
    relaunch: (req) => routes.get('POST /api/bridge/relaunch')({}, req),
  };
}

test('bridge daemons reconcile persisted standalone ports and respect a pinned environment port', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-daemon-ports-'));
  const children = [];
  t.after(async () => {
    for (const { child } of children) child.stdin.end();
    await Promise.all(children.map(({ exited }) => exited));
    rmSync(dir, { recursive: true, force: true });
  });

  const reservations = await Promise.all(Array.from({ length: 3 }, async () => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server;
  }));
  const [first, second, pinned] = reservations.map((s) => s.address().port);
  await Promise.all(reservations.map((s) => new Promise((done) => s.close(done))));

  const save = (port) => writeFileSync(join(dir, 'settings.json'), JSON.stringify({ standalonePort: port }));
  const running = async (port) => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(1000) });
      return res.ok && (await res.text()).includes('/app.js');
    } catch {
      return false;
    }
  };
  async function waitForPort(port, expected) {
    const until = Date.now() + 8000;
    while (Date.now() < until) {
      if (await running(port) === expected) return;
      await delay(50);
    }
    assert.fail(`Port ${port} did not become ${expected ? 'active' : 'inactive'}`);
  }

  save(first);
  for (const envPort of ['', String(pinned)]) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../bridge-daemon.mjs', import.meta.url))], {
      stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true,
      env: {
        ...process.env, USAGE_MONITOR_DATA_DIR: dir, ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
        USAGE_MONITOR_STANDALONE_HOST: '127.0.0.1', USAGE_MONITOR_STANDALONE_TOKEN: '',
        USAGE_MONITOR_STANDALONE_PORT: envPort,
      },
    });
    children.push({ child, exited: once(child, 'exit') });
  }
  await Promise.all([waitForPort(first, true), waitForPort(pinned, true)]);
  save(second);
  await waitForPort(second, true);
  assert.equal(await running(first), false);
  save(0);
  await waitForPort(second, false);
  save(first);
  await waitForPort(first, true);
  assert.equal(await running(pinned), true);
});

test('rapid worker exits double the restart delay from 120 ms up to 10 seconds', (t) => {
  const { workers, tick } = startSidecar(t);
  for (const delay of [120, 240, 480, 960, 1920, 3840, 7680, 10_000, 10_000]) {
    const spawned = workers.length;
    workers.at(-1).emit('exit', 1);
    tick(delay - 1);
    assert.equal(workers.length, spawned);
    tick(1);
    assert.equal(workers.length, spawned + 1);
  }
});

test('GET retry and incoming API requests share the automatic restart cooldown', async (t) => {
  const { workers, tick, get, post } = startSidecar(t);
  workers[0].emit('exit', 1);
  tick(120);
  const worker = workers[1];
  worker.once('api', () => worker.emit('exit', 1));
  const retry = await get();
  assert.equal(retry.status, 503);
  assert.match((await retry.json()).error, /restarting/i);
  tick(239);
  const requests = await Promise.all([get(), post(), get()]);
  assert.deepEqual(requests.map((r) => r.status), [503, 503, 503]);
  assert.equal(workers.length, 2);
  tick(1);
  assert.equal((await get()).status, 200);
  assert.equal(workers.length, 3);
});

test('stable worker uptime and a successful API response each reset the restart delay', async (t) => {
  const { workers, tick, post } = startSidecar(t);
  workers[0].emit('exit', 1);
  tick(120);
  tick(30_000);
  workers[1].emit('exit', 1);
  tick(120);
  assert.equal(workers.length, 3);
  assert.equal((await post()).status, 200);
  workers[2].emit('exit', 1);
  tick(120);
  assert.equal(workers.length, 4);
});

test('an intentional hot reload swaps the recovering worker immediately and serves queued requests', async (t) => {
  const { workers, tick, post } = startSidecar(t);
  workers[0].emit('exit', 1);
  tick(120);
  workers[1].emit('message', { type: 'reload_request' });
  assert.equal((await post()).status, 200);
  assert.equal(workers.length, 3);
  tick(30_000);
  assert.equal(workers.length, 3);
});

test('SidecarApp handleProtectedApi enforces cross-host LAN isolation and JSON Content-Type on mutating POST routes', async (t) => {
  const { get, post, relaunch } = startSidecar(t);

  // Remote-SSH cross-port loopback GET and JSON POST pass
  assert.equal(
    (
      await get({
        headers: {
          host: '127.0.0.1:41892',
          origin: 'http://127.0.0.1:52341',
          'sec-fetch-site': 'cross-site',
        },
      })
    ).status,
    200
  );
  assert.equal(
    (
      await post(
        { language: 'en-US' },
        {
          headers: {
            host: '127.0.0.1:41892',
            origin: 'http://127.0.0.1:52341',
            'content-type': 'application/json',
            'sec-fetch-site': 'cross-site',
          },
        }
      )
    ).status,
    200
  );

  // Simple POST (text/plain or missing Content-Type with Origin) is blocked on mutating routes
  assert.equal(
    (
      await relaunch({
        headers: {
          host: '127.0.0.1:41892',
          origin: 'http://127.0.0.1:3000',
          'content-type': 'text/plain',
        },
      })
    ).status,
    403
  );
  assert.equal(
    (
      await relaunch({
        headers: {
          host: '127.0.0.1:41892',
          origin: 'http://127.0.0.1:3000',
        },
      })
    ).status,
    403
  );

  // Cross-host RFC1918 peer targeting localhost or another private IP is blocked even for GET
  assert.equal(
    (
      await get({
        headers: {
          host: '127.0.0.1:41892',
          origin: 'http://192.168.1.99:8080',
          'sec-fetch-site': 'cross-site',
        },
      })
    ).status,
    403
  );
  assert.equal(
    (
      await get({
        headers: {
          host: '10.11.98.15:41892',
          origin: 'http://192.168.1.99:8080',
          'sec-fetch-site': 'cross-site',
        },
      })
    ).status,
    403
  );

  // Same-host RFC1918 cross-port GET & JSON POST pass
  assert.equal(
    (
      await post(
        { language: 'zh-CN' },
        {
          headers: {
            host: '10.11.98.15:41892',
            origin: 'http://10.11.98.15:52341',
            'content-type': 'application/json; charset=utf-8',
            'sec-fetch-site': 'cross-site',
          },
        }
      )
    ).status,
    200
  );
});
