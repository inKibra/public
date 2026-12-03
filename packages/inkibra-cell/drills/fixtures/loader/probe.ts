// The Worker Loader conformance probe: one Worker, deployed unchanged to
// Cloudflare (`cell-conf-loader`, drills/loader-record.ts) and to a Cell
// fleet (drills/loader.ts), each route loading code with `env.LOADER` and
// answering what it saw. The recorded Cloudflare answers are
// fixtures/loader/cloudflare.json; the drill holds Cell's to them.

import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';

type Loaded = {
  getEntrypoint(name?: string): Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  > & {
    fetch(input: string, init?: RequestInit): Promise<Response>;
  };
};
type Env = {
  LOADER: {
    load(code: Record<string, unknown>): Loaded;
    get(id: string, code: () => Record<string, unknown>): Loaded;
  };
};
type Ctx = {
  exports: Record<string, (options: { props: unknown }) => unknown>;
};

const DATE = '2026-08-27';
const message = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** A helper the probe hands loaded code as a binding: its methods are the probe's. */
export class Helper extends WorkerEntrypoint {
  async greet(name: string) {
    return `hello ${name} from ${JSON.stringify((this.ctx as unknown as { props: unknown }).props)}`;
  }
  async fetch(request: Request) {
    return new Response(
      `<title>helper ${new URL(request.url).host}${new URL(request.url).pathname}</title>`,
    );
  }
}

/** A socket server the probe hands loaded code: its fetch answers a WebSocket that echoes. */
export class Echo extends WorkerEntrypoint {
  async fetch(request: Request) {
    if (request.headers.get('upgrade') !== 'websocket')
      return new Response('expected a WebSocket', { status: 426 });
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    server.send('welcome');
    server.addEventListener('message', (event) => {
      if (event.data === 'bye') server.close(4001, 'asked to');
      else server.send(`echo:${event.data as string}`);
    });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
}

class Tools extends RpcTarget {
  async tool(name: string, input: unknown) {
    return { ok: true, value: { name, input } };
  }
}

const routes: Record<string, (env: Env, ctx: Ctx) => Promise<unknown>> = {
  /** nodejs_compat as the load asks: modules, AsyncLocalStorage, Buffer, crypto. */
  async node(env) {
    const worker = env.LOADER.load({
      compatibilityDate: DATE,
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import fs from 'node:fs'; import path from 'node:path'; import { EventEmitter } from 'node:events';
          import { AsyncLocalStorage } from 'node:async_hooks'; import { Buffer } from 'node:buffer';
          import { createHash, randomUUID } from 'node:crypto'; import { promisify } from 'node:util';
          import { Readable } from 'node:stream'; import zlib from 'node:zlib';
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class Probe extends WorkerEntrypoint {
            async run() {
              const als = new AsyncLocalStorage();
              const kept = await als.run('kept', async () => { await new Promise((r) => setTimeout(r, 1)); return als.getStore(); });
              const emitter = new EventEmitter(); let heard; emitter.on('x', (v) => { heard = v; }); emitter.emit('x', 3);
              return {
                fs: typeof fs.readFileSync, join: path.join('a', 'b'), kept, heard,
                b64: Buffer.from('cell').toString('base64'),
                sha: createHash('sha256').update('cell').digest('hex').slice(0, 12),
                uuid: randomUUID().length, promisify: typeof promisify,
                readable: typeof Readable.from, gzip: typeof zlib.gzipSync,
              };
            }
          }`,
      },
      globalOutbound: null,
    });
    return worker.getEntrypoint('Probe').run!();
  },
  /** Without nodejs_compat: no node: modules. */
  async noNode(env) {
    try {
      const worker = env.LOADER.load({
        compatibilityDate: DATE,
        compatibilityFlags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
        mainModule: 'main.js',
        modules: {
          'main.js': `import fs from 'node:fs'; export default { fetch() { return new Response(typeof fs); } };`,
        },
        globalOutbound: null,
      });
      const response = await worker.getEntrypoint().fetch('http://x/');
      return { loaded: await response.text() };
    } catch (error) {
      return { error: message(error).includes('node:fs') };
    }
  },
  /** globalOutbound: null — loaded code has no fetch of its own. */
  async outbound(env) {
    const worker = env.LOADER.load({
      compatibilityDate: DATE,
      mainModule: 'main.js',
      modules: {
        'main.js': `export default { async fetch() { try { await fetch('https://example.com/'); return new Response('reached'); } catch (e) { return new Response(e.message); } } };`,
      },
      globalOutbound: null,
    });
    return {
      said: await (await worker.getEntrypoint().fetch('http://x/')).text(),
    };
  },
  /** Left out, globalOutbound is the network; a binding as globalOutbound is its fetch; a wasm module loads. */
  async network(env, ctx) {
    const code = (globalOutbound?: unknown) => ({
      compatibilityDate: DATE,
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import wasm from './add.wasm';
          export default { async fetch() {
            const { exports } = await WebAssembly.instantiate(wasm);
            const page = await fetch('https://example.com/');
            const text = await page.text();
            return Response.json({ status: page.status, title: (text.match(/<title>([^<]*)/) ?? [])[1] ?? text.slice(0, 40), sum: exports.add(2, 3) });
          } };`,
        // (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
        'add.wasm': {
          wasm: new Uint8Array([
            0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3, 2,
            1, 0, 7, 7, 1, 3, 97, 100, 100, 0, 0, 10, 9, 1, 7, 0, 32, 0, 32, 1,
            106, 11,
          ]).buffer,
        },
      },
      ...(globalOutbound === undefined ? {} : { globalOutbound }),
    });
    const open = await env.LOADER.load(code())
      .getEntrypoint()
      .fetch('http://x/');
    const bound = await env.LOADER.load(
      code(ctx.exports.Helper!({ props: { who: 'outbound' } })),
    )
      .getEntrypoint()
      .fetch('http://x/');
    return { open: await open.json(), bound: await bound.json() };
  },
  /** An RpcTarget argument and a service binding in env (ctx.exports with props), called back. */
  async rpc(env, ctx) {
    const worker = env.LOADER.get('rpc-probe', () => ({
      compatibilityDate: DATE,
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export default class Sandbox extends WorkerEntrypoint {
            async execute(tools) {
              const tool = await tools.tool('search', { q: 1 });
              const greeting = await this.env.HELPER.greet('loaded');
              const fetched = await (await this.env.HELPER.fetch('https://helper/path')).text();
              return { tool, greeting, fetched };
            }
          }`,
      },
      env: { HELPER: ctx.exports.Helper!({ props: { who: 'probe' } }) },
      globalOutbound: null,
    }));
    return worker.getEntrypoint().execute!(new Tools());
  },
  /** A binding whose fetch answers a WebSocket: a live socket in loaded code. */
  async ws(env, ctx) {
    const worker = env.LOADER.load({
      compatibilityDate: DATE,
      compatibilityFlags: ['nodejs_compat'],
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
      env: { ECHO: ctx.exports.Echo!({ props: {} }) },
      globalOutbound: null,
    });
    return worker.getEntrypoint('Runner').run!();
  },
  /** A stream loaded code returns, read here. */
  async stream(env) {
    const worker = env.LOADER.load({
      compatibilityDate: DATE,
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class Inference extends WorkerEntrypoint {
            run(n) { let i = 0; return new ReadableStream({ pull(c) { if (i++ < n) c.enqueue(new TextEncoder().encode('part' + i + ';')); else c.close(); } }); }
          }`,
      },
      globalOutbound: null,
    });
    const stream = (await worker.getEntrypoint('Inference').run!(
      3,
    )) as ReadableStream;
    return { text: await new Response(stream).text() };
  },
  /** What loaded code throws reaches the caller with its name and message. */
  async error(env) {
    const worker = env.LOADER.load({
      compatibilityDate: DATE,
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class Thrower extends WorkerEntrypoint { fail() { throw new TypeError('no such attempt'); } }`,
      },
      globalOutbound: null,
    });
    try {
      await worker.getEntrypoint('Thrower').fail!();
      return { threw: false };
    } catch (error) {
      return { name: (error as Error).name, message: (error as Error).message };
    }
  },
  /** Values cross with their types. */
  async values(env) {
    const worker = env.LOADER.load({
      compatibilityDate: DATE,
      mainModule: 'main.js',
      modules: {
        'main.js': `
          import { WorkerEntrypoint } from 'cloudflare:workers';
          export class Echo extends WorkerEntrypoint {
            echo(v) { return { date: v.date instanceof Date && v.date.getTime(), bytes: v.bytes instanceof Uint8Array && [...v.bytes], map: v.map instanceof Map && [...v.map], set: v.set instanceof Set && [...v.set], big: typeof v.big === 'bigint' && String(v.big), nan: Number.isNaN(v.nan), undef: 'undef' in v && v.undef === undefined, back: { date: new Date(5), bytes: new Uint8Array([9]) } }; }
          }`,
      },
      globalOutbound: null,
    });
    const out = (await worker.getEntrypoint('Echo').echo!({
      date: new Date(42),
      bytes: new Uint8Array([1, 2, 3]),
      map: new Map([['k', 1]]),
      set: new Set(['s']),
      big: 12n,
      nan: Number.NaN,
      undef: undefined,
    })) as Record<string, unknown> & {
      back: { date: unknown; bytes: unknown };
    };
    return {
      ...out,
      back: {
        date: out.back.date instanceof Date && out.back.date.getTime(),
        bytes: out.back.bytes instanceof Uint8Array && [...out.back.bytes],
      },
    };
  },
};

export default {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const route = routes[new URL(request.url).pathname.slice(1)];
    if (route === undefined)
      return Response.json({ routes: Object.keys(routes) }, { status: 404 });
    try {
      return Response.json(await route(env, ctx));
    } catch (error) {
      return Response.json({ thrown: message(error) }, { status: 500 });
    }
  },
};
