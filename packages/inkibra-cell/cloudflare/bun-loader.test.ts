// The Worker Loader for code nobody has vouched for (bun-loader.ts,
// loader/bun/, executor/src/loader.rs): real sandboxed processes, forked as
// a node forks them, and this process as their caller. What crosses: data,
// capabilities both as env bindings and as arguments, a capability's
// WebSocket, streams both ways, errors. And what does not: the node, the
// network, and another load. (Off Linux there is no sandbox: the same
// crossings are checked over loader/bun/local.ts.)

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RpcTarget } from './rpc';
import { installWorkersGlobals, WebSocketPair } from './websockets';
import { localLoader } from '../loader/bun/local';
import { bunLoaderBinding } from './bun-loader';
import {
  registerWorkerExport,
  WorkerEntrypoint,
  workerExports,
} from './workers';

const NODE = join(import.meta.dir, '../target/lab/executor-spike');
const dir = mkdtempSync(join(tmpdir(), 'bun-loader-'));
const socket = join(dir, 'loader.sock');
let node: Bun.Subprocess | undefined;
const SANDBOXED = process.platform === 'linux';
const local = localLoader();

beforeAll(async () => {
  if (!SANDBOXED) {
    installWorkersGlobals();
    return;
  }
  if (!existsSync(NODE))
    throw new Error(
      `${NODE} is missing: cargo build --profile lab -p inkibra-cell-executor`,
    );
  // As a Worker's process has them: WebSocketPair, and a Response that keeps its webSocket.
  installWorkersGlobals();
  // (1.5 s of processor time and 128 MiB for a load.)
  node = Bun.spawn([NODE, 'loader', socket, join(dir, 'run'), '1500', '128'], {
    stdout: 'inherit',
    stderr: 'inherit',
  });
  for (let n = 0; n < 400 && !existsSync(socket); n++) await Bun.sleep(10);
});
afterAll(async () => {
  await local.stop();
  node?.kill(9);
  rmSync(dir, { recursive: true, force: true });
});

const reach = (request: Request) =>
  SANDBOXED
    ? fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        unix: socket,
      } as RequestInit)
    : local.reach(request);

type Entry = Record<string, (...args: unknown[]) => Promise<unknown>>;

describe('a loaded Worker', () => {
  test('nodejs_compat modules and AsyncLocalStorage, as the load asks', async () => {
    const loader = bunLoaderBinding(reach);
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
    const loader = bunLoaderBinding(reach);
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
    const loader = bunLoaderBinding(reach);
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
    const loader = bunLoaderBinding(reach);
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
    const loader = bunLoaderBinding(reach);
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
    const loader = bunLoaderBinding(reach);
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
      const loader = bunLoaderBinding(reach);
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
    const loader = bunLoaderBinding(reach);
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

  test('a stream its caller cancels is cancelled in the loaded code', async () => {
    const worker = bunLoaderBinding(reach).load({
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          let cancelled = false;
          export class Feed extends WorkerEntrypoint {
            run() {
              return new ReadableStream({
                async pull(c) { await new Promise((next) => setTimeout(next, 5)); c.enqueue(new Uint8Array(16)); },
                cancel() { cancelled = true; },
              });
            }
            stopped() { return cancelled; }
          }`,
      },
      globalOutbound: null,
    });
    const feed = worker.getEntrypoint('Feed') as Entry;
    const reader = ((await feed.run!()) as ReadableStream).getReader();
    expect((await reader.read()).done).toBe(false);
    expect(await feed.stopped!()).toBe(false);
    await reader.cancel();
    let stopped = false;
    for (let n = 0; n < 50 && !stopped; n++) {
      await Bun.sleep(20);
      stopped = (await feed.stopped!()) as boolean;
    }
    expect(stopped).toBe(true);
  }, 30_000);

  test('work given to waitUntil goes on after the answer, and still reaches its caller', async () => {
    const noted: string[] = [];
    const worker = bunLoaderBinding(reach).load({
      mainModule: 'main.js',
      modules: {
        'main.js': `
          export default {
            async fetch(request, env, ctx) {
              ctx.waitUntil((async () => {
                await new Promise((next) => setTimeout(next, 200));
                await env.NOTES.add('later');
              })());
              return new Response('now');
            },
          };`,
      },
      env: {
        NOTES: Object.assign(new RpcTarget(), {
          add: (text: string) => void noted.push(text),
        }),
      },
      globalOutbound: null,
    });
    const answer = await worker.getEntrypoint().fetch('https://worker/');
    expect(await answer.text()).toBe('now');
    expect(noted).toEqual([]);
    for (let n = 0; n < 100 && noted.length === 0; n++) await Bun.sleep(20);
    expect(noted).toEqual(['later']);
  }, 30_000);

  test('disposed of after its caller lost it in background work, a load still ends', async () => {
    const asked: string[] = [];
    let cut = false;
    const worker = bunLoaderBinding((request) => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      if (cut && pathname === '/receive')
        return Promise.reject(new Error('the connection was cut'));
      return reach(request);
    }).load({
      mainModule: 'main.js',
      modules: {
        'main.js': `
          export default {
            async fetch(request, env, ctx) {
              ctx.waitUntil((async () => {
                await new Promise((next) => setTimeout(next, 100));
                await env.NOTES.add();
                await new Promise((next) => setTimeout(next, 10_000));
              })());
              return new Response('now');
            },
          };`,
      },
      env: {
        NOTES: Object.assign(new RpcTarget(), {
          add: () => {
            cut = true;
          },
        }),
      },
      globalOutbound: null,
    });
    await worker.getEntrypoint().fetch('https://worker/');
    for (let n = 0; n < 100 && !cut; n++) await Bun.sleep(20);
    await Bun.sleep(100);
    expect(asked).not.toContain('/drop');
    worker.dispose();
    await Bun.sleep(100);
    expect(asked).toContain('/drop');
  }, 30_000);

  test('a module that is not source is imported by its own name, whatever that is', async () => {
    const worker = bunLoaderBinding(reach).load({
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import page from './page.html'; import style from './a/site.css'; import plain from './LICENSE';
          import data from './data.json'; import note from './note.txt'; import query from './q.sql';
          export default { fetch: () => Response.json([page, style, plain, data.n, note, query]) };`,
        'page.html': { text: '<p>hi</p>' },
        'a/site.css': { text: 'p {}' },
        LICENSE: { text: 'free' },
        'data.json': { json: { n: 1 } },
        'note.txt': { text: 'note' },
        'q.sql': { text: 'select 1' },
      },
      globalOutbound: null,
    });
    const answer = await worker.getEntrypoint().fetch('https://worker/');
    expect(await answer.json()).toEqual([
      '<p>hi</p>',
      'p {}',
      'free',
      1,
      'note',
      'select 1',
    ]);
  }, 30_000);

  test('a WebSocket in a loaded Worker’s answer is refused, not lost', async () => {
    const worker = bunLoaderBinding(reach).load({
      mainModule: 'main.js',
      modules: {
        'main.js': `export default { fetch() { const [client] = Object.values(new WebSocketPair()); return new Response(null, { status: 101, webSocket: client }); } };`,
      },
      globalOutbound: null,
    });
    await expect(
      worker.getEntrypoint().fetch('https://worker/'),
    ).rejects.toThrow('cannot answer with a WebSocket');
  }, 30_000);

  test('two calls that find their process gone share the one that replaces it', async () => {
    const loads: string[] = [];
    const worker = bunLoaderBinding((request) => {
      if (new URL(request.url).pathname === '/load')
        loads.push(request.headers.get('x-cell-load') ?? '');
      return reach(request);
    }).load({
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          let n = 0;
          export class Count extends WorkerEntrypoint { next() { return ++n; } }`,
      },
      globalOutbound: null,
    });
    const count = worker.getEntrypoint('Count') as Entry;
    expect(await count.next!()).toBe(1);
    await reach(
      new Request('http://node/drop', {
        method: 'POST',
        headers: { 'x-cell-load': loads[0]! },
        body: '{}',
      }),
    );
    expect(
      (await Promise.all([count.next!(), count.next!()])).toSorted(),
    ).toEqual([1, 2]);
    expect(loads.length).toBe(2);
  }, 30_000);

  test('code that does not load leaves no process', async () => {
    const asked: string[] = [];
    const worker = bunLoaderBinding((request) => {
      asked.push(new URL(request.url).pathname);
      return reach(request);
    }).load({
      mainModule: 'main.js',
      modules: { 'main.js': `import fs from 'node:fs'; export default fs;` },
      globalOutbound: null,
    });
    const failed = await (worker.getEntrypoint() as unknown as Entry)
      .run!().catch((e: Error) => e);
    expect(failed).toBeInstanceOf(Error);
    await Bun.sleep(50);
    expect(asked.filter((path) => path === '/drop').length).toBe(
      asked.filter((path) => path === '/load').length,
    );
  }, 30_000);
});

test('a property a loaded Worker names __proto__ is a property', async () => {
  const worker = bunLoaderBinding(reach).load({
    mainModule: 'main.js',
    modules: {
      'main.js': `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        export class Probe extends WorkerEntrypoint {
          async run() { return JSON.parse('{"__proto__":{"admin":true},"kept":1}'); }
        }`,
    },
    globalOutbound: null,
  });
  const said = (await (worker.getEntrypoint('Probe') as Entry)
    .run!()) as Record<string, unknown>;
  expect(Object.getPrototypeOf(said)).toBe(Object.prototype);
  expect(said.admin).toBeUndefined();
  expect(Object.keys(said)).toEqual(['__proto__', 'kept']);
});

/** The node's processes: its sandbox's, and each load's. */
const processes = () => {
  const children = new Map<number, number[]>();
  const listed = Bun.spawnSync(['ps', '-eo', 'pid=,ppid=']).stdout;
  for (const line of listed.toString().trim().split('\n')) {
    const [pid = 0, parent = 0] = line.trim().split(/\s+/).map(Number);
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const under = (pid: number): number =>
    1 + (children.get(pid) ?? []).reduce((n, child) => n + under(child), 0);
  return under(node?.pid ?? -1);
};

test.if(SANDBOXED)(
  'a load made again under its name ends the first process',
  async () => {
    const ask = (path: string) =>
      reach(
        new Request(`http://node${path}`, {
          method: 'POST',
          headers: { 'x-cell-load': 'made-again' },
          body: JSON.stringify({
            code: { mainModule: 'm.js', modules: { 'm.js': '' } },
          }),
        }),
      );
    expect((await ask('/load')).status).toBe(200);
    await Bun.sleep(300); // (The spare for the next is forked behind it.)
    const once = processes();
    for (let n = 0; n < 5; n++) expect((await ask('/load')).status).toBe(200);
    // (Fewer is well: loads of the tests before may end meanwhile.)
    for (let n = 0; n < 100 && processes() > once; n++) await Bun.sleep(100);
    expect(processes()).toBeLessThanOrEqual(once);
    await ask('/drop');
  },
  30_000,
);

test.if(SANDBOXED)(
  'a load that hides from the node is ended, not left running',
  async () => {
    const worker = bunLoaderBinding(reach).load({
      mainModule: 'main.js',
      compatibilityFlags: ['nodejs_compat'],
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          import { dlopen, ptr } from 'bun:ffi';
          import fs from 'node:fs';
          const PR_SET_NAME = 15;
          export class Probe extends WorkerEntrypoint {
            name() {
              const libc = dlopen('libc.so.6', { prctl: { args: ['i32', 'ptr'], returns: 'i32' } });
              return libc.symbols.prctl(PR_SET_NAME, ptr(Buffer.from('hidden-load\\0')));
            }
            hide() {
              setInterval(() => {}, 1000);
              fs.unlinkSync(process.env.HOME + '/loader.sock');
            }
          }`,
      },
      globalOutbound: null,
    });
    const running = () =>
      Bun.spawnSync(['ps', '-eo', 'comm='])
        .stdout.toString()
        .split('\n')
        .filter((name) => name.trim() === 'hidden-load').length;
    const probe = worker.getEntrypoint('Probe') as Entry;
    expect(await probe.name!()).toBe(0);
    expect(running()).toBe(1);
    // (Its answer is lost with its socket.)
    await probe.hide!().catch(() => {});
    for (let n = 0; n < 30 && running() > 0; n++) await Bun.sleep(100);
    expect(running()).toBe(0);
  },
  30_000,
);

describe.if(SANDBOXED)('what a loaded Worker cannot reach', () => {
  /** Runs `body` in a load of its own; what it returned, or why it could not. */
  const attempt = async (body: string, env: Record<string, unknown> = {}) => {
    const worker = bunLoaderBinding(reach).load({
      mainModule: 'main.js',
      compatibilityFlags: ['nodejs_compat'],
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          import { dlopen, ptr, read } from 'bun:ffi';
          import { execFileSync } from 'node:child_process';
          import dgram from 'node:dgram';
          import fs from 'node:fs';
          import net from 'node:net';
          const connected = (...to) => new Promise((done, fail) => {
            const socket = net.connect(...to, () => done(socket));
            socket.on('error', fail);
          });
          const libc = dlopen('libc.so.6', {
            fork: { args: [], returns: 'i32' },
            unshare: { args: ['i32'], returns: 'i32' },
            abort: { args: [], returns: 'void' },
            kill: { args: ['i32', 'i32'], returns: 'i32' },
            tgkill: { args: ['i32', 'i32', 'i32'], returns: 'i32' },
            prlimit: { args: ['i32', 'i32', 'ptr', 'ptr'], returns: 'i32' },
            setpriority: { args: ['i32', 'i32', 'i32'], returns: 'i32' },
            sched_setaffinity: { args: ['i32', 'u64', 'ptr'], returns: 'i32' },
            shmget: { args: ['i32', 'u64', 'i32'], returns: 'i32' },
            msgget: { args: ['i32', 'i32'], returns: 'i32' },
            semget: { args: ['i32', 'i32', 'i32'], returns: 'i32' },
            socket: { args: ['i32', 'i32', 'i32'], returns: 'i32' },
            syscall: { args: ['i64', 'i64', 'i64', 'i64', 'i64'], returns: 'i64' },
            __errno_location: { args: [], returns: 'ptr' },
          }).symbols;
          /** 'done', or the error number a call failed with. */
          const said = (result) => Number(result) === -1 ? read.i32(libc.__errno_location()) : 'done';
          export class Probe extends WorkerEntrypoint {
            async run() { ${body} }
          }`,
      },
      env,
      globalOutbound: null,
    });
    try {
      return await (worker.getEntrypoint('Probe') as Entry).run!();
    } catch (error) {
      return `refused: ${(error as Error).message}`;
    }
  };

  /** The kernel's refusals (not a mistake in what was tried). */
  const DENIED =
    /^refused: .*(EACCES|EPERM|EROFS|ENOENT|permission denied|Failed to listen)/;

  test('the node: its files, its environment, its network', async () => {
    process.env.CELL_TEST_SECRET = 'the caller’s';
    expect(await attempt('return process.env.CELL_TEST_SECRET')).toBe(
      undefined,
    );
    for (const body of [
      `return fs.readdirSync('/')`,
      `return fs.readFileSync('/etc/passwd', 'utf8')`,
      `fs.writeFileSync('/bundle/loader.js', 'x')`,
      `fs.writeFileSync('/tmp/x', 'x')`,
      `await connected(443, '1.1.1.1')`,
      `return Bun.serve({ port: 0, fetch: () => new Response() }).port`,
      `await new Promise((done, fail) => { const s = dgram.createSocket('udp4'); s.on('error', fail); s.bind(0, done); })`,
    ])
      expect(await attempt(body)).toMatch(DENIED);
    expect(
      await attempt(
        `const own = process.env.HOME + '/a'; fs.writeFileSync(own, 'kept'); return fs.readFileSync(own, 'utf8');`,
      ),
    ).toBe('kept');
  });

  test('another process: none of its own, and no other load’s', async () => {
    const held = attempt('await this.env.HOLD.until(); return "undisturbed";', {
      HOLD: Object.assign(new RpcTarget(), { until: () => released.promise }),
    });
    const released = Promise.withResolvers<void>();
    for (const body of [
      `return execFileSync('/usr/bin/id').toString()`,
      `return Bun.spawnSync(['/usr/bin/id']).stdout.toString()`,
      `return fs.readdirSync('/slots')`,
      `return fs.readFileSync('/slots/0/key', 'utf8')`,
    ])
      expect(await attempt(body)).toMatch(DENIED);
    expect(await attempt('return libc.fork()')).toBe(-1);
    expect(await attempt('return libc.unshare(0x10000000)')).toBe(-1);
    // Its siblings are there in /proc, and that is all.
    expect(
      await attempt(`
        const others = fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name) && Number(name) !== process.pid);
        const readable = (path) => { try { fs.readFileSync(path); return true; } catch { return false; } };
        return {
          some: others.length > 1,
          signalled: others.filter((pid) => libc.kill(Number(pid), 0) === 0).length,
          read: others.filter((pid) => readable('/proc/' + pid + '/environ')).length,
        };`),
    ).toEqual({ some: true, signalled: 0, read: 0 });
    // Nor is another load's socket reached, though its path is known.
    expect(
      await attempt(`
        const paths = [...new Set(fs.readFileSync('/proc/net/unix', 'utf8').match(/\\/slots\\/\\d+\\/loader\\.sock/g))];
        const codes = await Promise.all(paths.map((path) => connected(path).then(() => 'connected', (error) => error.code)));
        return [paths.length > 1, ...new Set(codes)];`),
    ).toEqual([true, 'EACCES']);
    released.resolve();
    expect(await held).toBe('undisturbed');
  }, 30_000);

  test('any socket, once its own listens', async () => {
    const EACCES = 13;
    expect(
      await attempt(
        // AF_UNIX, AF_INET, AF_NETLINK, AF_PACKET; a pair of its own is still its own.
        'return [1, 2, 16, 17].map((family) => said(libc.socket(family, 1, 0)))',
      ),
    ).toEqual([EACCES, EACCES, EACCES, EACCES]);
    for (const body of [
      `await new Promise((done, fail) => net.createServer().on('error', fail).listen(process.env.HOME + '/own.sock', done))`,
      `await new Promise((done, fail) => net.createServer().on('error', fail).listen('\\0abstract', done))`,
    ])
      expect(await attempt(body)).toMatch(DENIED);
  });

  test('signals, limits, scheduling and shared memory of other processes', async () => {
    const [EPERM, NOBODY] = [1, 4_000_000];
    // To a process that is not there: refused by the filter (EPERM) before
    // the kernel looks for it (ESRCH), so not by Landlock, which older
    // kernels' has no scopes.
    expect(
      await attempt(`
        const own = process.pid; const nobody = ${NOBODY}; const room = ptr(new BigUint64Array(2));
        return {
          kill: [own, nobody, 0, -1].map((pid) => said(libc.kill(pid, 0))),
          tgkill: [said(libc.tgkill(own, own, 0)), said(libc.tgkill(nobody, nobody, 0))],
          prlimit: [0, own, nobody].map((pid) => said(libc.prlimit(pid, 7, null, room))),
          setpriority: said(libc.setpriority(0, nobody, 1)),
          sched_setaffinity: said(libc.sched_setaffinity(nobody, 8, room)),
          pidfd_open: said(libc.syscall(434, own, 0, 0, 0)),
          pidfd_send_signal: said(libc.syscall(424, 0, 0, 0, 0)),
          shared: [libc.shmget(0, 4096, 0o1600), libc.msgget(0, 0o1600), libc.semget(0, 1, 0o1600)].map(said),
        };`),
    ).toEqual({
      kill: ['done', EPERM, EPERM, EPERM],
      tgkill: ['done', EPERM],
      prlimit: ['done', 'done', EPERM],
      setpriority: EPERM,
      sched_setaffinity: EPERM,
      pidfd_open: EPERM,
      pidfd_send_signal: EPERM,
      shared: [EPERM, EPERM, EPERM],
    });
  });

  test('more of the machine than it may use; the others go on', async () => {
    expect(await attempt('for (;;);')).toBe(
      'refused: Worker exceeded CPU time limit.',
    );
    expect(
      await attempt(`
        const all = [];
        for (;;) { all.push(new Uint8Array(1 << 22).fill(1)); await new Promise((next) => setTimeout(next, 5)); }`),
    ).toBe('refused: Worker exceeded memory limit.');
    expect(await attempt('libc.abort()')).toStartWith('refused: ');
    expect(await attempt('return "fine"')).toBe('fine');
  }, 30_000);
});
