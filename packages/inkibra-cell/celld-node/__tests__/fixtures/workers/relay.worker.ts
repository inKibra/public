// A Worker whose Durable Object holds an outbound WebSocket, written as
// for Cloudflare: a session connects to a peer, sends to it, and keeps
// what the peer says. (What a voice session does with its speech service.)

type Sql = {
  exec(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): Record<string, unknown>[] };
};
type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};
type Env = {
  SESSION: Namespace;
  HELD: Namespace;
  BRIEF: Namespace;
  SEALED: Namespace;
};
type Socket = WebSocket & { accept?(): void };
/** Workers' pair of connected sockets. */
declare const WebSocketPair: new () => { 0: Socket; 1: Socket };

/** The release this code is (the drill builds two). */
declare const __VERSION__: string;
const PROCESS = crypto.randomUUID().slice(0, 8);

export class Session {
  private readonly sql: Sql;
  private socket: Socket | undefined;
  private readonly heard: (string | number)[] = [];
  private ended: { code: number; reason: string; clean: boolean } | undefined;
  private failure: string | undefined;
  constructor(state: { storage: { sql: Sql } }) {
    this.sql = state.storage.sql;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS frames (n INTEGER PRIMARY KEY, at INTEGER NOT NULL)',
    );
  }

  private listen(socket: Socket): Promise<boolean> {
    this.socket = socket;
    this.ended = undefined;
    this.failure = undefined;
    socket.addEventListener('message', (event) => {
      const data = (event as MessageEvent).data as string | ArrayBuffer;
      this.heard.push(typeof data === 'string' ? data : data.byteLength);
    });
    socket.addEventListener('close', (event) => {
      const closed = event as CloseEvent;
      this.ended = {
        code: closed.code,
        reason: closed.reason,
        clean: closed.wasClean,
      };
    });
    socket.addEventListener('error', (event) => {
      this.failure = (event as Event & { message?: string }).message ?? 'error';
    });
    if (socket.readyState === WebSocket.OPEN) return Promise.resolve(true);
    return new Promise((resolve) => {
      socket.addEventListener('open', () => resolve(true));
      socket.addEventListener('close', () => resolve(false));
    });
  }

  private state() {
    return {
      open: this.socket?.readyState === WebSocket.OPEN,
      heard: this.heard,
      ended: this.ended ?? null,
      failure: this.failure ?? null,
      process: PROCESS,
      version: __VERSION__,
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const body =
      request.method === 'POST'
        ? ((await request.json()) as Record<string, unknown>)
        : {};
    try {
      switch (url.pathname) {
        case '/open': {
          // `new WebSocket(url)`, with a subprotocol when asked for.
          const opened = await this.listen(
            new WebSocket(
              body.url as string,
              (body.protocols as string[] | undefined) ?? [],
            ) as Socket,
          );
          return Response.json({
            opened,
            protocol: this.socket?.protocol,
            ...this.state(),
          });
        }
        case '/upgrade': {
          // Cloudflare's other form: fetch with Upgrade, the socket on the response.
          const response = (await fetch(body.url as string, {
            headers: {
              Upgrade: 'websocket',
              Authorization: `Bearer ${body.token as string}`,
            },
          })) as Response & { webSocket: Socket | null };
          if (response.webSocket === null)
            return Response.json({
              opened: false,
              status: response.status,
              answer: await response.text(),
            });
          const opened = this.listen(response.webSocket);
          response.webSocket.accept?.();
          return Response.json({
            opened: await opened,
            status: response.status,
            ...this.state(),
          });
        }
        case '/send':
          this.socket?.send(body.text as string);
          return Response.json(this.state());
        case '/close':
          this.socket?.close(1000, 'done');
          return Response.json(this.state());
        case '/stream': {
          // Frames at a steady rate, each timed to its echo; with `writeEvery`, the object stores a row before every nth.
          const { frames, everyMs, bytes, writeEvery } = body as {
            frames: number;
            everyMs: number;
            bytes: number;
            writeEvery: number;
          };
          const socket = this.socket;
          if (socket === undefined)
            return Response.json({ error: 'no socket' }, { status: 409 });
          const sent = new Map<number, number>();
          const took: number[] = [];
          // How long every 25th frame took, by its number: when frames were let go.
          const samples: [number, number][] = [];
          const done = Promise.withResolvers<void>();
          const hear = (event: Event) => {
            const data = (event as MessageEvent).data as ArrayBuffer;
            if (typeof data === 'string') return;
            const n = new DataView(data).getUint32(0);
            const at = sent.get(n);
            if (at !== undefined) {
              took.push(performance.now() - at);
              if (n % 25 === 0)
                samples.push([n, Math.round(performance.now() - at)]);
            }
            if (took.length === frames) done.resolve();
          };
          socket.addEventListener('message', hear);
          const started = performance.now();
          for (let n = 0; n < frames; n++) {
            const payload = new Uint8Array(bytes);
            new DataView(payload.buffer).setUint32(0, n);
            if (writeEvery > 0 && n % writeEvery === 0)
              this.sql.exec(
                'INSERT OR REPLACE INTO frames (n, at) VALUES (?, ?)',
                n,
                Date.now(),
              );
            sent.set(n, performance.now());
            socket.send(payload);
            await new Promise((resolve) =>
              setTimeout(
                resolve,
                Math.max(0, started + (n + 1) * everyMs - performance.now()),
              ),
            );
          }
          await Promise.race([
            done.promise,
            new Promise((resolve) => setTimeout(resolve, 5000)),
          ]);
          socket.removeEventListener('message', hear);
          took.sort((a, b) => a - b);
          const at = (q: number) =>
            Math.round(
              (took[Math.min(took.length - 1, Math.floor(took.length * q))] ??
                Number.NaN) * 100,
            ) / 100;
          return Response.json({
            echoed: took.length,
            samples,
            p50: at(0.5),
            p95: at(0.95),
            max: at(1),
            seconds: Math.round(performance.now() - started) / 1000,
          });
        }
        default:
          return Response.json(this.state());
      }
    } catch (error) {
      return Response.json(
        {
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
          ...this.state(),
        },
        { status: 502 },
      );
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/app-upgrade') {
      // The Worker's own handler opens one too.
      const { url: peer } = (await request.json()) as { url: string };
      const response = (await fetch(peer, {
        headers: { Upgrade: 'websocket', Authorization: 'Bearer app' },
      })) as Response & { webSocket: Socket | null };
      const socket = response.webSocket;
      if (socket === null) return Response.json({ status: response.status });
      const heard: unknown[] = [];
      const two = Promise.withResolvers<void>();
      socket.addEventListener('message', (event) => {
        heard.push((event as MessageEvent).data);
        if (heard.length === 2) two.resolve();
      });
      socket.accept?.();
      socket.send('from the app');
      await Promise.race([
        two.promise,
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      socket.close(1000);
      return Response.json({ status: response.status, heard });
    }
    if (url.pathname === '/own') {
      // The Worker's handler keeps the client's socket itself (no Durable
      // Object): it greets, answers each frame, and closes when told.
      const pair = new WebSocketPair();
      const server = pair[1] as Socket;
      server.accept?.();
      server.send(`hello from ${PROCESS}`);
      server.addEventListener('message', (event) => {
        const data = (event as MessageEvent).data as string | ArrayBuffer;
        if (data === 'bye') server.close(4000, 'said bye');
        else
          server.send(
            typeof data === 'string'
              ? data.toUpperCase()
              : new Uint8Array(data),
          );
      });
      return new Response(null, {
        status: 101,
        webSocket: pair[0],
      } as ResponseInit);
    }
    if (url.pathname === '/own-bridge') {
      // And one it carries to a peer and back (a dictation socket's shape):
      // the client's frames go to the peer, the peer's to the client, and
      // either closing closes the other.
      const response = (await fetch(url.searchParams.get('peer') ?? '', {
        headers: { Upgrade: 'websocket', Authorization: 'Bearer bridge' },
      })) as Response & { webSocket: Socket | null };
      const upstream = response.webSocket;
      if (upstream === null)
        return new Response('the peer did not upgrade', { status: 502 });
      const pair = new WebSocketPair();
      const server = pair[1] as Socket;
      server.accept?.();
      upstream.accept?.();
      upstream.addEventListener('message', (event) =>
        server.send((event as MessageEvent).data as string),
      );
      server.addEventListener('message', (event) =>
        upstream.send((event as MessageEvent).data as string),
      );
      upstream.addEventListener('close', () => server.close(1000, 'peer left'));
      server.addEventListener('close', () => upstream.close(1000));
      return new Response(null, {
        status: 101,
        webSocket: pair[0],
      } as ResponseInit);
    }
    const kind = url.searchParams.get('kind') ?? 'session';
    const namespace =
      kind === 'held'
        ? env.HELD
        : kind === 'brief'
          ? env.BRIEF
          : kind === 'sealed'
            ? env.SEALED
            : env.SESSION;
    return namespace
      .get(namespace.idFromName(url.searchParams.get('name') ?? 'one'))
      .fetch(request);
  },
};
