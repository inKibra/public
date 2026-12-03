// Containers on a fleet, two ways (docs/environments.md, "Containers"):
//
//   `account`  a native cell that drives `ctx.container` itself;
//   `counter`  a Durable Object of Cloudflare's own `Container` class
//              (`@cloudflare/containers`), unchanged, over the adapter.
//
// Both run the image in ./echo. `__ECHO_DOCKERFILE__` is its path, for the deploy.

import { Container, ContainerProxy } from '@cloudflare/containers';
import { cell, type CellContext, namespace } from '../../../../cell/index';
import { worker } from '../../../worker';

declare const __ECHO_DOCKERFILE__: string;
const image = {
  image: __ECHO_DOCKERFILE__,
  instanceType: 'lite',
  // Cell's pack cache (CellContainer.packs): attached read-only here, adopted from there.
  packs: { mount: '/srv/packs', outbox: '/srv/outbox' },
};
const boxes = namespace('boxes', {
  outbound: 'none',
  callers: ['ingress', 'app'],
  limits: { inFlight: 16 },
});

type Info = {
  instance: string;
  greeting: string | null;
  host: string | null;
  object: string | null;
};

/** Waits for the container's server, as a caller of a just-started container does. */
async function ready(ctx: CellContext): Promise<Info> {
  const port = ctx.container?.getTcpPort(8080);
  if (port === undefined) throw new Error('this cell has no container');
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await port.fetch('http://box.internal/');
      return (await response.json()) as Info;
    } catch (error) {
      if (
        attempt >= 100 ||
        !(error instanceof Error) ||
        !error.message.includes('not listening')
      )
        throw error;
      await Bun.sleep(100);
    }
  }
}

export const box = cell(
  (ctx) => {
    // Recorded as the cell's own state: what it started, and how each run ended.
    ctx.sqlite.run(
      'CREATE TABLE IF NOT EXISTS runs (n INTEGER PRIMARY KEY AUTOINCREMENT, greeting TEXT NOT NULL, ended TEXT)',
    );
    const watch = (n: number) =>
      ctx.waitUntil(
        (ctx.container as NonNullable<typeof ctx.container>).monitor().then(
          () =>
            void ctx.sqlite
              .query('UPDATE runs SET ended = ?1 WHERE n = ?2')
              .run('exit 0', n),
          (error: Error & { exitCode?: number }) =>
            void ctx.sqlite
              .query('UPDATE runs SET ended = ?1 WHERE n = ?2')
              .run(
                error.exitCode === undefined
                  ? error.message
                  : `exit ${error.exitCode}`,
                n,
              ),
        ),
      );
    return {
      /** Starts the container (the write is recorded first: the start waits for it). */
      async start(greeting: string, enableInternet = false) {
        const container = ctx.container;
        if (container === undefined)
          throw new Error('this cell has no container');
        if (container.running) return { started: false, ...(await ready(ctx)) };
        const { lastInsertRowid } = ctx.sqlite
          .query('INSERT INTO runs (greeting) VALUES (?1)')
          .run(greeting);
        container.start({ env: { GREETING: greeting }, enableInternet });
        watch(Number(lastInsertRowid));
        return { started: true, ...(await ready(ctx)) };
      },
      running: () => ctx.container?.running ?? null,
      info: () => ready(ctx),
      async echo(text: string) {
        const response = await (
          ctx.container as NonNullable<typeof ctx.container>
        )
          .getTcpPort(8080)
          .fetch('http://box.internal/echo', { method: 'POST', body: text });
        return {
          text: await response.text(),
          instance: response.headers.get('x-instance'),
        };
      },
      // When the parts of a response written over 1.4 s reach the cell.
      async drip() {
        const response = await (
          ctx.container as NonNullable<typeof ctx.container>
        )
          .getTcpPort(8080)
          .fetch('http://box.internal/drip');
        const reader = (
          response.body as ReadableStream<Uint8Array>
        ).getReader();
        const times: number[] = [];
        let text = '';
        for (;;) {
          const read = await reader.read();
          if (read.done) break;
          times.push(Date.now());
          text += new TextDecoder().decode(read.value);
        }
        return {
          parts: times.length,
          spreadMs: (times.at(-1) ?? 0) - (times[0] ?? 0),
          text,
        };
      },
      /** A request the container never finishes (no head, or a head and a body that stops): how it ends. */
      async hang(head: boolean) {
        const started = Date.now();
        try {
          const response = await (
            ctx.container as NonNullable<typeof ctx.container>
          )
            .getTcpPort(8080)
            .fetch(`http://box.internal/hang${head ? '?head=1' : ''}`);
          await response.text();
          return { ended: 'finished', ms: Date.now() - started };
        } catch (error) {
          return {
            ended: error instanceof Error ? error.message : String(error),
            ms: Date.now() - started,
          };
        }
      },
      async exit(code: number) {
        await (ctx.container as NonNullable<typeof ctx.container>)
          .getTcpPort(8080)
          .fetch(`http://box.internal/exit?code=${code}`, { method: 'POST' });
      },
      /** A raw socket to the container's port 9090: lines there and back. */
      async rawEcho(lines: string[]) {
        const socket = (ctx.container as NonNullable<typeof ctx.container>)
          .getTcpPort(9090)
          .connect('box.internal:9090');
        await socket.opened;
        const writer = socket.writable.getWriter();
        await writer.write(
          new TextEncoder().encode(lines.map((line) => `${line}\n`).join('')),
        );
        const reader = socket.readable.getReader();
        let text = '';
        while (text.split('\n').length <= lines.length) {
          const read = await reader.read();
          if (read.done) break;
          text += new TextDecoder().decode(read.value);
        }
        await socket.close();
        return text.split('\n').filter((line) => line !== '');
      },
      /** The container's own request to `url` (`/out`): what it got, or why it failed. */
      async out(url: string, body = '') {
        const response = await (
          ctx.container as NonNullable<typeof ctx.container>
        )
          .getTcpPort(8080)
          .fetch(`http://box.internal/out?url=${encodeURIComponent(url)}`, {
            method: 'POST',
            body,
          });
        return (await response.json()) as {
          status?: number;
          text?: string;
          error?: string;
        };
      },
      /** The container's own WebSocket to `url` (`/ws-out`): what it heard, and how it closed. */
      async wsOut(url: string) {
        const response = await (
          ctx.container as NonNullable<typeof ctx.container>
        )
          .getTcpPort(8080)
          .fetch(`http://box.internal/ws-out?url=${encodeURIComponent(url)}`);
        return (await response.json()) as {
          heard: string[];
          code?: number;
          error?: string;
        };
      },
      /** The container's own DNS lookup. */
      async lookup(name: string) {
        const response = await (
          ctx.container as NonNullable<typeof ctx.container>
        )
          .getTcpPort(8080)
          .fetch(`http://box.internal/lookup?name=${encodeURIComponent(name)}`);
        return (await response.json()) as { address?: string; error?: string };
      },
      /**
       * Outbound intercepts, each answering who it is and what it was
       * asked. `kind`: `http` and `https` take `addr`; `all` takes none.
       * Answers the error message when the registration fails.
       */
      async intercept(
        kind: 'http' | 'https' | 'all',
        addr: string,
        name: string,
      ) {
        const container = ctx.container as NonNullable<typeof ctx.container>;
        const fetcher = {
          async fetch(request: Request) {
            return Response.json({
              by: name,
              url: request.url,
              method: request.method,
              body: await request.text(),
            });
          },
        };
        try {
          if (kind === 'all') await container.interceptAllOutboundHttp(fetcher);
          else if (kind === 'https')
            await container.interceptOutboundHttps(addr, fetcher);
          else await container.interceptOutboundHttp(addr, fetcher);
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      /** A file in the container (`/file`): `write` with a body, `read`, or `remove`. */
      async file(action: 'write' | 'read' | 'remove', path: string, body = '') {
        const response = await (
          ctx.container as NonNullable<typeof ctx.container>
        )
          .getTcpPort(8080)
          .fetch(`http://box.internal/file?path=${encodeURIComponent(path)}`, {
            method:
              action === 'write'
                ? 'POST'
                : action === 'remove'
                  ? 'DELETE'
                  : 'GET',
            ...(action === 'write' ? { body } : {}),
          });
        return (await response.json()) as {
          ok: boolean;
          text?: string;
          error?: string;
        };
      },
      /** A shell command in the container: its output and exit code. */
      async sh(command: string) {
        const container = ctx.container as NonNullable<typeof ctx.container>;
        const process = await container.exec(['sh', '-c', command], {
          stderr: 'combined',
        });
        const output = await process.output();
        return {
          output: new TextDecoder().decode(output.stdout),
          exitCode: output.exitCode,
        };
      },
      /** The pack cache: `attach`, `detach` or `adopt`; answers the error message when it fails. */
      async packs(
        action: 'attach' | 'detach' | 'adopt',
        arg: unknown,
        options?: { sha256?: string },
      ) {
        const packs = (ctx.container as NonNullable<typeof ctx.container>)
          .packs;
        try {
          if (action === 'attach')
            return {
              value: await packs.attach(
                arg as { sha256: string; name: string }[],
              ),
            };
          if (action === 'detach')
            return { value: await packs.detach(arg as string[]) };
          return { value: await packs.adopt(arg as string, options) };
        } catch (error) {
          return {
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
      /**
       * Starts with Cloudflare's start options (labels, instance, image) and
       * waits for the server; or answers how `start()` refused them.
       */
      async startWith(options: Record<string, unknown>) {
        const container = ctx.container as NonNullable<typeof ctx.container>;
        try {
          container.start(options as never);
        } catch (error) {
          return {
            refused: `${(error as Error).name}: ${(error as Error).message}`,
          };
        }
        return { started: await ready(ctx) };
      },
      inspect: () => ctx.container?.inspect(),
      images: () => ctx.container?.images,
      /** setInactivityTimeout(ms): how it answered (a throw, a rejection, or neither). */
      async inactivity(ms: number | string) {
        const container = ctx.container as NonNullable<typeof ctx.container>;
        let promise: Promise<void>;
        try {
          promise = container.setInactivityTimeout(
            typeof ms === 'string' ? BigInt(ms) : ms,
          );
        } catch (error) {
          return `throws ${(error as Error).name}`;
        }
        try {
          await promise;
          return 'ok';
        } catch (error) {
          return `rejects ${(error as Error).name}`;
        }
      },
      /** exec() as Cloudflare documents it: one case per call. */
      async execCheck(name: string) {
        const container = ctx.container as NonNullable<typeof ctx.container>;
        const text = (buffer: ArrayBuffer) => new TextDecoder().decode(buffer);
        const caught = async (run: () => unknown) => {
          try {
            await run();
            return null;
          } catch (error) {
            return `${(error as Error).name}: ${(error as Error).message}`;
          }
        };
        const cases: Record<string, () => Promise<unknown>> = {
          async basic() {
            const process = await container.exec([
              'sh',
              '-c',
              'echo out; echo err >&2; exit 3',
            ]);
            const output = await process.output();
            return {
              pid: process.pid > 0,
              isPty: process.isPty,
              stdout: text(output.stdout),
              stderr: text(output.stderr),
              exitCode: output.exitCode,
              again: await caught(() => process.output()),
            };
          },
          async env() {
            const process = await container.exec(
              ['sh', '-c', 'echo "[$GREETING][$X][${PATH:+path}]"'],
              { env: { X: 'y' } },
            );
            return text((await process.output()).stdout);
          },
          async stdin() {
            const process = await container.exec(['cat'], { stdin: 'pipe' });
            const writer = (
              process.stdin as WritableStream<Uint8Array>
            ).getWriter();
            await writer.write(new TextEncoder().encode('piped in'));
            await writer.close();
            return text((await process.output()).stdout);
          },
          async stdinStream() {
            const process = await container.exec(['cat'], {
              stdin: new Response('streamed in')
                .body as ReadableStream<Uint8Array>,
            });
            return text((await process.output()).stdout);
          },
          async combined() {
            const process = await container.exec(
              ['sh', '-c', 'echo a; sleep 0.1; echo b >&2'],
              { stderr: 'combined' },
            );
            return {
              stderr: process.stderr === undefined,
              stdout: text((await process.output()).stdout),
            };
          },
          async ignore() {
            const process = await container.exec(
              ['sh', '-c', 'head -c 300000 /dev/zero; echo done >&2'],
              { stdout: 'ignore' },
            );
            const output = await process.output();
            return {
              stdout: process.stdout === undefined,
              bytes: output.stdout.byteLength,
              stderr: text(output.stderr),
            };
          },
          async pty() {
            const process = await container.exec(['stty', 'size'], {
              pty: { cols: 100, rows: 30 },
            });
            return {
              isPty: process.isPty,
              stdout: text((await process.output()).stdout),
            };
          },
          async resize() {
            const process = await container.exec(
              ['sh', '-c', 'sleep 1; stty size'],
              { pty: true },
            );
            process.resize(120, 40);
            return text((await process.output()).stdout);
          },
          async kill() {
            const process = await container.exec(['sleep', '30']);
            process.kill(9);
            return await process.exitCode;
          },
          async abort() {
            const controller = new AbortController();
            const process = await container.exec(['sleep', '30'], {
              signal: controller.signal,
            });
            controller.abort();
            return await process.exitCode;
          },
          preAborted: () =>
            caught(() =>
              container.exec(['true'], { signal: AbortSignal.abort() }),
            ),
          async cwdUser() {
            const process = await container.exec(['sh', '-c', 'pwd; id -u'], {
              cwd: '/tmp',
              user: '1000',
            });
            return text((await process.output()).stdout);
          },
          async refusals() {
            return {
              empty: await caught(() => container.exec([])),
              combinedIgnored: await caught(() =>
                container.exec(['true'], {
                  stdout: 'ignore',
                  stderr: 'combined',
                }),
              ),
              ptyStderr: await caught(() =>
                container.exec(['true'], { pty: true, stderr: 'pipe' }),
              ),
              mode: await caught(() =>
                container.exec(['true'], { stdout: 'file' as never }),
              ),
              resize: await caught(async () =>
                (await container.exec(['true'])).resize(10, 10),
              ),
              kill: await caught(async () =>
                (await container.exec(['true'])).kill(0),
              ),
            };
          },
        };
        const run = cases[name];
        if (run === undefined) throw new Error(`no exec case ${name}`);
        return run();
      },
      destroy: () => ctx.container?.destroy(),
      runs: () =>
        ctx.sqlite
          .query<{ n: number; greeting: string; ended: string | null }>(
            'SELECT n, greeting, ended FROM runs ORDER BY n',
          )
          .all(),
      startTwice() {
        try {
          ctx.container?.start();
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
    };
  },
  { id: 'account', namespace: boxes, container: image },
);

/** Cloudflare's own class: requests to the object go to the container's port, started when needed. */
export class Sandbox extends Container {
  override defaultPort = 8080;
  override sleepAfter = '5m';
  override envVars = { GREETING: 'from the Container class' };
  readonly #state: ConstructorParameters<typeof Container>[0];

  constructor(state: ConstructorParameters<typeof Container>[0], env: never) {
    super(state, env);
    this.#state = state;
  }

  override async fetch(request: Request): Promise<Response> {
    // The object's own WebSocket to its container's port (`getTcpPort().fetch` with `Upgrade`).
    if (new URL(request.url).pathname === '/ws-check') {
      await this.startAndWaitForPorts(8080);
      const container = this.#state.container;
      if (container === undefined) throw new Error('no container');
      const response = await container
        .getTcpPort(8080)
        .fetch('http://box.internal/ws', {
          headers: { Upgrade: 'websocket' },
        });
      const socket = response.webSocket;
      if (socket === null)
        return Response.json({ status: response.status, socket: false });
      const heard: string[] = [];
      const done = new Promise<void>((resolve) => {
        socket.addEventListener('message', (event: MessageEvent) => {
          heard.push(String(event.data));
          if (heard.length === 3) resolve();
        });
      });
      socket.accept();
      socket.send('one');
      socket.send('two');
      await Promise.race([done, Bun.sleep(10_000)]);
      socket.close(1000, 'done');
      return Response.json({ status: response.status, socket: true, heard });
    }
    // A WebSocket the container opens to an intercepted host, answered by
    // a Fetcher that opens the object's own WebSocket to the container's
    // port 8080 (`/ws`: a greeting, then echoes): the bridge both ways.
    if (new URL(request.url).pathname === '/ws-intercept') {
      await this.startAndWaitForPorts(8080);
      const container = this.#state.container;
      if (container === undefined) throw new Error('no container');
      await container.interceptOutboundHttp('ws.internal', {
        fetch: () =>
          container.getTcpPort(8080).fetch('http://box.internal/ws', {
            headers: { Upgrade: 'websocket' },
          }),
      } as never);
      return this.containerFetch(
        new Request(
          `http://box.internal/ws-out?url=${encodeURIComponent('ws://ws.internal/socket')}`,
        ),
        8080,
      );
    }
    // The container's own request (`/out?url=`), through the class.
    if (new URL(request.url).pathname === '/out') {
      await this.startAndWaitForPorts(8080);
      return this.containerFetch(
        new Request(`http://box.internal/out${new URL(request.url).search}`, {
          method: 'POST',
        }),
        8080,
      );
    }
    return super.fetch(request);
  }
}

// The class's own outbound handler for one host (`@cloudflare/containers`'
// outboundByHost): the container's requests to api.internal reach it
// through ContainerProxy, a loopback export of this Worker. (Assigned, so
// the class's static setter records it whatever the class-field semantics.)
Sandbox.outboundByHost = {
  'api.internal': (request, _env, ctx) =>
    Response.json({
      by: 'outboundByHost',
      url: request.url,
      containerId: ctx.containerId,
      className: ctx.className,
    }),
};

type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};

worker(
  {
    /** `/sandbox/<name>/...` goes to that Sandbox object, and so to its container. */
    fetch(request: Request, env: { SANDBOX: Namespace }) {
      const url = new URL(request.url);
      const [, kind, name, ...rest] = url.pathname.split('/');
      if (kind !== 'sandbox' || name === undefined)
        return new Response('Not found', { status: 404 });
      return env.SANDBOX.get(env.SANDBOX.idFromName(name)).fetch(
        new Request(
          `http://sandbox.internal/${rest.join('/')}${url.search}`,
          request,
        ),
      );
    },
  },
  {
    // `@cloudflare/containers` reaches its outbound handlers through this export.
    exports: { ContainerProxy },
    bindings: {
      SANDBOX: {
        $binding: 'durable-object-namespace',
        cell: 'counter',
        prefix: '',
        deadlineMs: 60_000,
      },
    },
    durableObjects: {
      counter: {
        class: Sandbox as never,
        options: { namespace: boxes, container: image },
      },
    },
  },
);
