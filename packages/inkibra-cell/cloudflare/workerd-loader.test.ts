// The Worker Loader on workerd (workerd-loader.ts, loader/workerd/): a real
// workerd, run here as the node runs it (the same config and bridge, its
// socket in a directory of its own), and this process as its client. What
// crosses: data, capabilities both as env bindings and as arguments, a
// capability's WebSocket, streams both ways, errors.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcTarget } from './rpc';
import { installWorkersGlobals, WebSocketPair } from './websockets';
import { workerdLoaderBinding } from './workerd-loader';
import {
  registerWorkerExport,
  WorkerEntrypoint,
  workerExports,
} from './workers';

const WORKERD =
  process.env.CELLD_WORKERD ??
  join(
    import.meta.dir,
    'node_modules/@cloudflare/workerd-linux-64/bin/workerd',
  );
const BRIDGE = join(import.meta.dir, '../loader/workerd');
const dir = mkdtempSync(join(tmpdir(), 'workerd-loader-'));
const socket = join(dir, 'workerd.sock');
let child: Bun.Subprocess | undefined;

beforeAll(async () => {
  // As a Worker's process has them: WebSocketPair, and a Response that keeps its webSocket.
  installWorkersGlobals();
  writeFileSync(
    join(dir, 'config.capnp'),
    readFileSync(join(BRIDGE, 'config.capnp'), 'utf8').replace(
      '/run/loader/workerd.sock',
      socket,
    ),
  );
  writeFileSync(
    join(dir, 'bridge.js'),
    readFileSync(join(BRIDGE, 'bridge.js')),
  );
  child = Bun.spawn(
    [WORKERD, 'serve', join(dir, 'config.capnp'), '--experimental'],
    {
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  for (let i = 0; i < 200 && !existsSync(socket); i++) await Bun.sleep(25);
});
afterAll(() => {
  child?.kill();
  rmSync(dir, { recursive: true, force: true });
});

const reach = (request: Request) =>
  fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    unix: socket,
  } as RequestInit);

type Entry = Record<string, (...args: unknown[]) => Promise<unknown>>;

describe('Worker Loader on workerd', () => {
  test('nodejs_compat modules and AsyncLocalStorage, as the load asks', async () => {
    const loader = workerdLoaderBinding(reach);
    const worker = loader.load({
      compatibilityDate: '2026-08-27',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import fs from 'node:fs'; import { AsyncLocalStorage } from 'node:async_hooks';
          import { Buffer } from 'node:buffer'; import { createHash } from 'node:crypto';
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class Probe extends WorkerEntrypoint {
            async run(input) {
              const als = new AsyncLocalStorage();
              const kept = await als.run(input.n, async () => { await null; return als.getStore(); });
              let fetched; try { await fetch('https://example.com/'); fetched = 'reached'; } catch (e) { fetched = e.message; }
              return { kept, fs: typeof fs.readFileSync, b64: Buffer.from('hi').toString('base64'),
                sha: createHash('sha256').update('x').digest('hex').slice(0, 8), fetched,
                at: input.at instanceof Date, bytes: input.bytes instanceof Uint8Array, map: input.map.get('k') };
            }
          }
          export default { fetch() { return new Response('ok'); } };`,
      },
      globalOutbound: null,
    });
    const out = (await (worker.getEntrypoint('Probe') as Entry).run!({
      n: 7,
      at: new Date(0),
      bytes: new Uint8Array([1, 2]),
      map: new Map([['k', 'v']]),
    })) as Record<string, unknown>;
    expect(out).toEqual({
      kept: 7,
      fs: 'function',
      b64: 'aGk=',
      sha: '2d711642',
      fetched:
        "This worker is not permitted to access the internet via global functions like fetch(). It must use capabilities (such as bindings in 'env') to talk to the outside world.",
      at: true,
      bytes: true,
      map: 'v',
    });
  }, 30_000);

  test('a load without nodejs_compat has no node:fs', async () => {
    const loader = workerdLoaderBinding(reach);
    const worker = loader.load({
      compatibilityDate: '2026-08-27',
      compatibilityFlags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
      mainModule: 'main.js',
      modules: {
        'main.js': `import fs from 'node:fs'; export default { fetch() { return new Response(typeof fs); } };`,
      },
      globalOutbound: null,
    });
    await expect(worker.getEntrypoint().fetch!('http://x/')).rejects.toThrow(
      /node:fs/,
    );
  }, 30_000);

  test('an RpcTarget argument and a service binding in env are the caller’s, called from loaded code', async () => {
    const loader = workerdLoaderBinding(reach);
    const seen: unknown[] = [];
    class Tools extends RpcTarget {
      async tool(name: string, input: unknown) {
        seen.push([name, input]);
        return { ok: true, value: new TextEncoder().encode(`${name}!`) };
      }
    }
    const images = {
      async read(data: string) {
        return new Response(`image:${data}`).body;
      },
    };
    const worker = loader.get('rpc', () => ({
      compatibilityDate: '2026-08-27',
      mainModule: 'sandbox.js',
      modules: {
        'sandbox.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export default class Sandbox extends WorkerEntrypoint {
            async execute(tools, reader) {
              const answer = await tools.tool('search', { q: 1 });
              const image = await new Response(await this.env.IMAGES.read('abc')).text();
              const second = await reader.read('xyz');
              return { text: new TextDecoder().decode(answer.value), image, second: await new Response(second).text() };
            }
          }`,
      },
      env: { IMAGES: images },
      globalOutbound: null,
    }));
    const out = await (worker.getEntrypoint() as Entry).execute!(
      new Tools(),
      images,
    );
    expect(out).toEqual({
      text: 'search!',
      image: 'image:abc',
      second: 'image:xyz',
    });
    expect(seen).toEqual([['search', { q: 1 }]]);
  }, 30_000);

  test('a binding whose fetch answers a WebSocket gives loaded code a live socket', async () => {
    const loader = workerdLoaderBinding(reach);
    // The caller's end: echoes what loaded code sends, then closes when told.
    const cdp = {
      async fetch(request: Request) {
        expect(request.headers.get('upgrade')).toBe('websocket');
        const listeners: Record<string, ((event: unknown) => void)[]> = {};
        const socket = {
          accept() {},
          addEventListener(type: string, listener: (event: unknown) => void) {
            (listeners[type] ??= []).push(listener);
          },
          send(data: string) {
            queueMicrotask(() => {
              if (data === 'bye') {
                for (const listener of listeners.close ?? [])
                  listener({ code: 1000, reason: 'done' });
                return;
              }
            });
            void data;
          },
          close() {},
          deliver(data: string) {
            for (const listener of listeners.message ?? []) listener({ data });
          },
        };
        // What the caller sends first, before loaded code speaks.
        setTimeout(() => socket.deliver('hello from the caller'), 10);
        // (A Workers Response with its webSocket, as Cell's own Response is.)
        const response = { status: 101, webSocket: socket };
        const original = socket.send.bind(socket);
        socket.send = (data: string) => {
          original(data);
          if (data !== 'bye') socket.deliver(`echo:${data}`);
        };
        return response;
      },
    };
    const worker = loader.load({
      compatibilityDate: '2026-08-27',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'runner.js',
      modules: {
        'runner.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class Runner extends WorkerEntrypoint {
            async run() {
              const response = await this.env.CDP.fetch('http://fake.host/v1/devtools/browser/x', { headers: { Upgrade: 'websocket' } });
              const ws = response.webSocket; ws.accept();
              const heard = [];
              const closed = new Promise((done) => ws.addEventListener('close', (e) => done(e.code)));
              await new Promise((done) => ws.addEventListener('message', (e) => { heard.push(e.data); if (heard.length === 2) done(); }) || ws.send('ping'));
              ws.send('bye');
              return { status: response.status, heard: heard.sort(), closed: await closed };
            }
          }
          export default { fetch() { return new Response('ok'); } };`,
      },
      env: { CDP: cdp },
      globalOutbound: null,
    });
    const out = await (worker.getEntrypoint('Runner') as Entry).run!();
    expect(out).toEqual({
      status: 101,
      heard: ['echo:ping', 'hello from the caller'],
      closed: 1000,
    });
  }, 30_000);

  test('ctx.exports.Name({ props }) in env is a Fetcher with the entrypoint’s methods, its props kept', async () => {
    class Files extends WorkerEntrypoint {
      async fetch(request: Request) {
        return new Response(
          `files ${new URL(request.url).pathname} ${JSON.stringify((this as unknown as { ctx: { props: unknown } }).ctx.props)}`,
        );
      }
      async capture(shot: string) {
        return {
          captureId: `c-${shot}`,
          props: (this as unknown as { ctx: { props: unknown } }).ctx.props,
        };
      }
    }
    registerWorkerExport('Files', {
      kind: 'entrypoint',
      Class: Files as never,
    });
    const loader = workerdLoaderBinding(reach);
    const files = (workerExports.Files as (o: unknown) => unknown)({
      props: { run: 'r1' },
    });
    const worker = loader.load({
      compatibilityDate: '2026-08-27',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'runner.js',
      modules: {
        'runner.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export default class Runner extends WorkerEntrypoint {
            async run({ label }) {
              const fetched = await (await this.env.FILES.fetch('https://files/' + label)).text();
              return { fetched, captured: await this.env.FILES.capture('s1') };
            }
          }`,
      },
      env: { FILES: files },
      globalOutbound: null,
    });
    expect(
      await (worker.getEntrypoint() as Entry).run!({ label: 'Agent' }),
    ).toEqual({
      fetched: 'files /Agent {"run":"r1"}',
      captured: { captureId: 'c-s1', props: { run: 'r1' } },
    });
  }, 30_000);

  test('a loopback entrypoint’s WebSocketPair is local: loaded code talks to it', async () => {
    class Echo extends WorkerEntrypoint {
      async fetch() {
        const pair = new WebSocketPair();
        const server = pair[1];
        server.accept();
        server.send('welcome');
        server.addEventListener('message', ((event: MessageEvent) => {
          if (event.data === 'bye') server.close(4001, 'asked to');
          else server.send(`echo:${event.data as string}`);
        }) as EventListener);
        return new Response(null, {
          status: 101,
          webSocket: pair[0],
        } as ResponseInit);
      }
    }
    registerWorkerExport('Echo', { kind: 'entrypoint', Class: Echo as never });
    const loader = workerdLoaderBinding(reach);
    const worker = loader.load({
      compatibilityDate: '2026-08-27',
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class Runner extends WorkerEntrypoint {
            async run() {
              const response = await this.env.ECHO.fetch('http://fake.host/socket', { headers: { Upgrade: 'websocket' } });
              const ws = response.webSocket; ws.accept();
              const heard = [];
              const closed = new Promise((done) => ws.addEventListener('close', (e) => done({ code: e.code, reason: e.reason })));
              await new Promise((done) => { ws.addEventListener('message', (e) => { heard.push(e.data); if (heard.length === 2) done(); }); ws.send('ping'); });
              ws.send('bye');
              return { status: response.status, heard, closed: await closed };
            }
          }`,
      },
      env: {
        ECHO: (workerExports.Echo as (o: unknown) => unknown)({ props: {} }),
      },
      globalOutbound: null,
    });
    expect(await (worker.getEntrypoint('Runner') as Entry).run!()).toEqual({
      status: 101,
      heard: ['welcome', 'echo:ping'],
      closed: { code: 4001, reason: 'asked to' },
    });
  }, 30_000);

  test('outbound: left out, loaded code fetches as its caller does; a binding as globalOutbound is its fetch; a wasm module loads', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new Response(`served ${new URL(request.url).pathname}`),
    });
    try {
      const loader = workerdLoaderBinding(reach);
      const code = (globalOutbound?: unknown) => ({
        compatibilityDate: '2026-08-27',
        compatibilityFlags: ['nodejs_compat'],
        mainModule: 'main.js',
        modules: {
          'main.js': `
            import wasm from './add.wasm';
            export default { async fetch() {
              const { exports } = await WebAssembly.instantiate(wasm);
              const fetched = await (await fetch('http://127.0.0.1:${server.port}/out')).text();
              return Response.json({ fetched, sum: exports.add(2, 3) });
            } };`,
          // (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
          'add.wasm': {
            wasm: new Uint8Array([
              0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3,
              2, 1, 0, 7, 7, 1, 3, 97, 100, 100, 0, 0, 10, 9, 1, 7, 0, 32, 0,
              32, 1, 106, 11,
            ]).buffer,
          },
        },
        ...(globalOutbound === undefined ? {} : { globalOutbound }),
      });
      const open = await loader.load(code()).getEntrypoint().fetch!(
        'http://x/',
      );
      expect(await open.json()).toEqual({ fetched: 'served /out', sum: 5 });
      const through = await loader
        .load(
          code({
            fetch: async (request: Request) =>
              new Response(`bound ${new URL(request.url).pathname}`),
          }),
        )
        .getEntrypoint().fetch!('http://x/');
      expect(await through.json()).toEqual({ fetched: 'bound /out', sum: 5 });
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test('a stream loaded code returns arrives as it is written; an error is the loaded code’s', async () => {
    const loader = workerdLoaderBinding(reach);
    const worker = loader.load({
      compatibilityDate: '2026-08-27',
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class Inference extends WorkerEntrypoint {
            run(n) {
              let i = 0;
              return new ReadableStream({ async pull(c) { if (i++ < n) c.enqueue(new TextEncoder().encode('part' + i + ';')); else c.close(); } });
            }
            fail() { throw new TypeError('no such attempt'); }
          }`,
      },
      globalOutbound: null,
    });
    const stream = (await (worker.getEntrypoint('Inference') as Entry).run!(
      3,
    )) as ReadableStream;
    expect(await new Response(stream).text()).toBe('part1;part2;part3;');
    const failed = await (worker.getEntrypoint('Inference') as Entry)
      .fail!().catch((e: Error) => e);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toBe('no such attempt');
    expect((failed as Error).name).toBe('TypeError');
  }, 30_000);

  test('transport crash before any side effect reloads and retries transparently; after a cap callback it never double-executes', async () => {
    let capCalls = 0;
    let failCallOnce = true;
    let failReceiveAfterCap = false;
    const flakyReach = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      if (url.pathname === '/call' && failCallOnce) {
        failCallOnce = false;
        throw new Error(
          "the node's Worker Loader (workerd): connection closed before message completed",
        );
      }
      if (url.pathname === '/receive' && failReceiveAfterCap && capCalls > 0) {
        failReceiveAfterCap = false;
        throw new Error(
          "the node's Worker Loader (workerd): connection closed before message completed",
        );
      }
      return reach(request);
    };

    const loader = workerdLoaderBinding(flakyReach);
    const worker = loader.get('retry-test', () => ({
      compatibilityDate: '2026-08-27',
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export default class extends WorkerEntrypoint {
            async ping() { return 'pong'; }
            async runWithSideEffect() {
              return await this.env.EFFECT.record();
            }
          }`,
      },
      env: {
        EFFECT: {
          record: async () => {
            capCalls++;
            await new Promise((r) => setTimeout(r, 40));
            return 'recorded';
          },
        },
      },
      globalOutbound: null,
    }));

    // 1. Pre-side-effect transport crash on POST /call -> reloads & succeeds!
    expect(await (worker.getEntrypoint() as Entry).ping!()).toBe('pong');

    // 2. Post-side-effect transport crash on POST /receive -> MUST fail instead of double-running cap!
    failReceiveAfterCap = true;
    const err = await (worker.getEntrypoint() as Entry)
      .runWithSideEffect!().catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(
      'connection closed before message completed',
    );
    expect(capCalls).toBe(1);
  }, 30_000);

  test('a stale load() failure on an old client never double-resets a healthy client created by get()', async () => {
    const loadsByClient = new Map<string, string[]>();
    let firstClientId: string | null = null;
    let droppedOldOnce = false;
    const spyReach = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const clone = request.clone();
      const body = (await clone.json()) as { client?: string; name?: string };
      if (url.pathname === '/load' && body.client && body.name) {
        firstClientId ??= body.client;
        const arr = loadsByClient.get(body.client) ?? [];
        arr.push(body.name);
        loadsByClient.set(body.client, arr);
      }
      if (
        url.pathname === '/call' &&
        body.client === firstClientId &&
        !droppedOldOnce
      ) {
        droppedOldOnce = true;
        return new Response('unknown client', { status: 410 });
      }
      return reach(request);
    };

    const loader = workerdLoaderBinding(spyReach);
    const code = {
      compatibilityDate: '2026-08-27',
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export default class extends WorkerEntrypoint {
            who() { return 'ok'; }
          }`,
      },
      globalOutbound: null,
    };
    const getStub = loader.get('shared', () => code);
    const loadStub = loader.load(code);
    // Prime both on client_1
    expect(await (getStub.getEntrypoint() as Entry).who!()).toBe('ok');
    expect(await (loadStub.getEntrypoint() as Entry).who!()).toBe('ok');

    // Trigger 410 on getStub -> creates client_2; then loadStub still points at dead client_1 ->
    // loadStub reloads onto client_2 WITHOUT wiping client_2 to client_3!
    expect(await (getStub.getEntrypoint() as Entry).who!()).toBe('ok');
    expect(await (loadStub.getEntrypoint() as Entry).who!()).toBe('ok');
    expect(loadsByClient.size).toBe(2);
  }, 30_000);
});
