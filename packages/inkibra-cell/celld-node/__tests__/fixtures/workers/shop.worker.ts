// The Workers drill's `shop` Worker (drills/workers.ts), written as a
// Cloudflare Worker is: a module with a `fetch` handler and a Durable
// Object class, both taking `env`. Nothing here knows about Cell.

import type { SQL } from 'bun';
import postgres from 'postgres';

type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): {
    fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  };
};
type Env = {
  /** Hyperdrive, as a Worker's own driver (postgres.js) reaches the database. */
  HYPERDRIVE?: { connectionString: string };
  /** This Worker, through a service binding (its objects call it as another Worker would). */
  SELF?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  COUNTER: Namespace;
  ROOM: Namespace;
  APP_DB: SQL;
  API_TOKEN?: string;
  REGION?: string;
};
type Socket = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
};
type RoomState = State & {
  acceptWebSocket(ws: Socket, tags?: string[]): void;
  getWebSockets(tag?: string): Socket[];
};
declare const WebSocketPair: new () => { 0: Socket; 1: Socket };
type State = {
  id: { toString(): string };
  storage: {
    sql: {
      exec(
        query: string,
        ...bindings: unknown[]
      ): { toArray(): Record<string, unknown>[] };
    };
  };
  waitUntil(promise: Promise<unknown>): void;
};

/** This process (its pid is the same in every sandbox). */
const PROCESS = crypto.randomUUID();
let lastEnv: unknown;

/** A Durable Object: a counter with its own SQL storage, which also records each hit in the shared database. */
/**
 * How a request's body reached this handler: its parts as they arrived
 * (by this process's clock). A body that streams arrives in several parts
 * spread over the time it was sent in; one sent whole, in one part.
 */
async function arrivals(request: Request): Promise<Response> {
  const reader = request.body?.getReader();
  const times: number[] = [];
  let bytes = 0;
  if (reader !== undefined)
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      times.push(Date.now());
      bytes += read.value.length;
    }
  return Response.json({
    parts: times.length,
    bytes,
    spreadMs:
      times.length > 0 ? (times.at(-1) as number) - (times[0] as number) : 0,
  });
}

export class Counter {
  async alarm(): Promise<void> {
    const sql = this.state.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS alarm_calls (id INTEGER PRIMARY KEY, outcome TEXT, ms INTEGER)',
    );
    const id = Date.now();
    sql.exec(
      "INSERT INTO alarm_calls (id, outcome, ms) VALUES (?, 'started', 0)",
      id,
    );
    const started = Date.now();
    let outcome: string;
    try {
      const answer = await this.env.SELF?.fetch(
        'https://shop.internal/orders',
        {
          method: 'POST',
          body: JSON.stringify({ id: id % 1_000_000, note: 'from an alarm' }),
          signal: AbortSignal.timeout(20_000),
        },
      );
      outcome = `answered ${answer?.status}`;
    } catch (error) {
      outcome = error instanceof Error ? error.name : String(error);
    }
    sql.exec(
      'UPDATE alarm_calls SET outcome = ?, ms = ? WHERE id = ?',
      outcome,
      Date.now() - started,
      id,
    );
  }
  private readonly waiters: ((value: string | null) => void)[] = [];
  constructor(
    private readonly state: State,
    private readonly env: Env,
  ) {
    state.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY)',
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sql = this.state.storage.sql;
    // A call that gives up: the object asks the Worker for something slow
    // and aborts after `within` ms (a workflow's delivery with its timeout).
    if (url.pathname === '/patience') {
      const started = Date.now();
      try {
        const answer = await this.env.SELF?.fetch(
          `https://shop.internal/slow?ms=${url.searchParams.get('slow')}`,
          {
            signal: AbortSignal.timeout(Number(url.searchParams.get('within'))),
          },
        );
        return Response.json({
          answered: answer?.status,
          ms: Date.now() - started,
        });
      } catch (error) {
        return Response.json({
          aborted: error instanceof Error ? error.name : String(error),
          ms: Date.now() - started,
        });
      }
    }
    // An alarm that writes, then calls the Worker, which writes the shared
    // database (a workflow's delivery, which runs in its cell's alarm).
    if (url.pathname === '/arm-call') {
      sql.exec(
        'CREATE TABLE IF NOT EXISTS alarm_calls (id INTEGER PRIMARY KEY, outcome TEXT, ms INTEGER)',
      );
      await (
        this.state.storage as unknown as { setAlarm(at: number): Promise<void> }
      ).setAlarm(Date.now() + 100);
      return Response.json({ armed: true });
    }
    if (url.pathname === '/alarm-calls') {
      sql.exec(
        'CREATE TABLE IF NOT EXISTS alarm_calls (id INTEGER PRIMARY KEY, outcome TEXT, ms INTEGER)',
      );
      return Response.json(
        sql
          .exec('SELECT id, outcome, ms FROM alarm_calls ORDER BY id')
          .toArray(),
      );
    }
    // A long poll and what ends it (a stream's read and its append): `/wait`
    // answers when `/notify` arrives, or after `ms`.
    if (url.pathname === '/wait') {
      const started = Date.now();
      const heard = await new Promise<string | null>((done) => {
        this.waiters.push(done);
        setTimeout(
          () => done(null),
          Number(url.searchParams.get('ms') ?? 10_000),
        );
      });
      return Response.json({ heard, ms: Date.now() - started });
    }
    // A follow (an open event stream) that sends each notify as it arrives,
    // until `ms` (a streams cell's follow and the appends it sends on).
    if (url.pathname === '/watch') {
      const until = Date.now() + Number(url.searchParams.get('ms') ?? 10_000);
      const encoder = new TextEncoder();
      let stopped = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          start: async (controller) => {
            controller.enqueue(encoder.encode(': open\n\n'));
            while (!stopped && Date.now() < until) {
              const heard = await new Promise<string | null>((done) => {
                this.waiters.push(done);
                setTimeout(() => done(null), Math.max(1, until - Date.now()));
              });
              if (heard !== null)
                controller.enqueue(encoder.encode(`data: ${heard}\n\n`));
            }
            controller.close();
          },
          cancel: () => {
            stopped = true;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    if (url.pathname === '/arrivals') return arrivals(request);
    if (url.pathname === '/notify') {
      const waiting = this.waiters.splice(0);
      for (const done of waiting) done(url.searchParams.get('value') ?? 'ping');
      return Response.json({ notified: waiting.length });
    }
    // A write of its own, then a call the Worker answers by writing the
    // shared database (a workflow's step, then its delivery to another
    // Worker): the call must not wait on this object's invocation.
    if (url.pathname === '/write-then-call') {
      const id = Number(url.searchParams.get('id'));
      sql.exec('INSERT OR IGNORE INTO hits (id) VALUES (?)', id);
      const started = Date.now();
      try {
        const answer = await this.env.SELF?.fetch(
          'https://shop.internal/orders',
          {
            method: 'POST',
            body: JSON.stringify({ id, note: 'from an object' }),
            signal: AbortSignal.timeout(20_000),
          },
        );
        return Response.json({
          answered: answer?.status,
          body: await answer?.json(),
          ms: Date.now() - started,
        });
      } catch (error) {
        return Response.json({
          aborted: error instanceof Error ? error.name : String(error),
          ms: Date.now() - started,
        });
      }
    }
    if (url.pathname === '/hit') {
      const id = Number(url.searchParams.get('id'));
      sql.exec('INSERT OR IGNORE INTO hits (id) VALUES (?)', id);
      // An output of the object: it leaves once the write above is durable.
      await this.env
        .APP_DB`INSERT INTO hits_index (counter, id) VALUES (${url.searchParams.get('key')}, ${id}) ON CONFLICT DO NOTHING`;
    }
    const ids = sql
      .exec('SELECT id FROM hits ORDER BY id')
      .toArray()
      .map((row) => row.id);
    return Response.json({
      ids,
      hasToken: typeof this.env.API_TOKEN === 'string',
    });
  }
}

/**
 * A Durable Object with hibernating WebSockets: a chat room. It keeps no
 * socket in memory: after it has been put to sleep, a frame starts it
 * again and `getWebSockets()` gives it everyone who is connected.
 */
export class Room {
  /** One per construction: a restarted object has another. */
  private readonly instance = crypto.randomUUID();

  constructor(private readonly state: RoomState) {
    state.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS messages (n INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT NOT NULL)',
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const name = url.searchParams.get('name') ?? 'someone';
      const pair = new WebSocketPair();
      // `early`: the attachment is serialized before the socket is accepted (both orders are Workers').
      if (url.searchParams.has('early')) {
        pair[1].serializeAttachment({ name });
        this.state.acceptWebSocket(pair[1], [name]);
      } else {
        this.state.acceptWebSocket(pair[1], [name]);
        pair[1].serializeAttachment({ name });
      }
      pair[1].send(`welcome ${name}`);
      return new Response(null, {
        status: 101,
        webSocket: pair[0],
      } as ResponseInit);
    }
    const lines = this.state.storage.sql
      .exec('SELECT line FROM messages ORDER BY n')
      .toArray()
      .map((row) => row.line);
    return Response.json({
      instance: this.instance,
      connected: this.state
        .getWebSockets()
        .map((ws) => (ws.deserializeAttachment() as { name: string }).name)
        .sort(),
      lines,
    });
  }

  webSocketMessage(ws: Socket, message: string | ArrayBuffer): void {
    const { name } = ws.deserializeAttachment() as { name: string };
    const line = `${name}: ${typeof message === 'string' ? message : `${message.byteLength} bytes`}`;
    this.state.storage.sql.exec('INSERT INTO messages (line) VALUES (?)', line);
    // Everyone connected hears it, once the line above is durable.
    for (const socket of this.state.getWebSockets()) socket.send(line);
  }

  webSocketClose(ws: Socket): void {
    const { name } = ws.deserializeAttachment() as { name: string };
    for (const socket of this.state.getWebSockets())
      socket.send(`${name} left`);
  }
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    const url = new URL(request.url);
    const key = url.searchParams.get('key') ?? 'main';
    // Bun's own client (Bun.SQL) through Hyperdrive's connection string, as
    // postgres.js uses it: queries at once on one connection, a transaction.
    if (url.pathname === '/hyperdrive-bun') {
      const started = Date.now();
      const { SQL: BunSQL } = await import('bun');
      const client = new BunSQL(env.HYPERDRIVE?.connectionString ?? '', {
        max: 1,
      });
      const tag = url.searchParams.get('tag') ?? '';
      try {
        const n = Number(url.searchParams.get('n') ?? 4);
        const answers = await Promise.race([
          Promise.all(
            Array.from({ length: n }, (_, i) =>
              // Statements of this request only (the stand-in's one backend keeps every connection's).
              client.unsafe(
                `SELECT ${i}::int AS which, count(*)::int AS orders, pg_sleep(${i * 0.02}) IS NULL AS slept FROM orders /* ${tag} */`,
              ),
            ),
          ),
          new Promise<'stalled'>((done) =>
            setTimeout(() => done('stalled'), 10_000),
          ),
        ]);
        const inTransaction = await client.begin(
          async (tx) =>
            (
              await tx.unsafe(
                `SELECT count(*)::int AS orders FROM orders /* ${tag} */`,
              )
            )[0],
        );
        return Response.json({
          answered: answers === 'stalled' ? 'stalled' : answers.length,
          transaction: inTransaction,
          ms: Date.now() - started,
        });
      } catch (error) {
        return Response.json({
          error: String(error),
          ms: Date.now() - started,
        });
      } finally {
        void client.close({ timeout: 1 });
      }
    }
    // The same through Hyperdrive with postgres.js as the web application
    // drives it: one connection, named prepared statements, queries at once
    // (pipelined), each its own statement.
    if (url.pathname === '/hyperdrive-concurrent') {
      const started = Date.now();
      const client = postgres(env.HYPERDRIVE?.connectionString ?? '', {
        max: 1,
        fetch_types: false,
      });
      try {
        const n = Number(url.searchParams.get('n') ?? 4);
        const rounds = Number(url.searchParams.get('rounds') ?? 3);
        // Statements of this request only (the stand-in's one backend keeps every connection's).
        const tag = url.searchParams.get('tag') ?? '';
        let answered = 0;
        for (let round = 0; round < rounds; round++) {
          const answers = await Promise.race([
            Promise.all(
              Array.from({ length: n }, (_, i) =>
                client.unsafe(
                  // Each a little slower than the last: their answers come back
                  // apart, as over a network, not in one read.
                  `SELECT $1::int AS n, ${i}::int AS which, count(*)::int AS orders, pg_sleep(${i * 0.02}) IS NULL AS slept FROM orders /* ${tag} */`,
                  [round],
                  { prepare: true },
                ),
              ),
            ),
            new Promise<'stalled'>((done) =>
              setTimeout(() => done('stalled'), 10_000),
            ),
          ]);
          if (answers === 'stalled')
            return Response.json({
              answered,
              stalled: { round },
              ms: Date.now() - started,
            });
          answered += answers.length;
        }
        return Response.json({ answered, ms: Date.now() - started });
      } catch (error) {
        return Response.json({
          error: String(error),
          ms: Date.now() - started,
        });
      } finally {
        void client.end({ timeout: 1 });
      }
    }
    // Several queries at once on one connection (a client with one
    // connection pipelines them, as a Worker's per-request driver does).
    if (url.pathname === '/concurrent') {
      const started = Date.now();
      const one = await env.APP_DB.reserve();
      try {
        const answers = await Promise.race([
          Promise.all(
            Array.from(
              { length: Number(url.searchParams.get('n') ?? 4) },
              (_, i) =>
                one`SELECT ${i}::int AS n, count(*)::int AS orders FROM orders`,
            ),
          ),
          new Promise<'stalled'>((done) =>
            setTimeout(() => done('stalled'), 10_000),
          ),
        ]);
        return Response.json({
          answered: answers === 'stalled' ? 'stalled' : answers.length,
          ms: Date.now() - started,
        });
      } finally {
        one.release();
      }
    }
    // Something slow: answers after `ms`.
    if (url.pathname === '/slow') {
      await new Promise((done) =>
        setTimeout(done, Number(url.searchParams.get('ms') ?? 1000)),
      );
      return new Response('slow');
    }
    // An event stream: three events, 700 ms apart, each sent as it happens.
    if (url.pathname === '/arrivals') return arrivals(request);
    if (url.pathname === '/events') {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            for (let n = 1; n <= 3; n++) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ n, at: Date.now() })}\n\n`,
                ),
              );
              if (n < 3) await new Promise((done) => setTimeout(done, 700));
            }
            controller.close();
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    // A client's WebSocket, or a read of the room: to the room's object.
    if (url.pathname === '/room')
      return env.ROOM.get(
        env.ROOM.idFromName(url.searchParams.get('room') ?? 'lobby'),
      ).fetch(request);
    if (url.pathname === '/setup') {
      await env.APP_DB`CREATE TABLE IF NOT EXISTS orders (id int PRIMARY KEY, note text NOT NULL)`;
      await env.APP_DB`CREATE TABLE IF NOT EXISTS hits_index (counter text NOT NULL, id int NOT NULL, PRIMARY KEY (counter, id))`;
      return Response.json({ ok: true });
    }
    if (url.pathname === '/hit' || url.pathname === '/read')
      return env.COUNTER.get(env.COUNTER.idFromName(key)).fetch(
        `https://counter.internal${url.pathname}${url.search}`,
      );
    if (url.pathname === '/orders' && request.method === 'POST') {
      const order: { id: number; note: string } = await request.json();
      await env.APP_DB.begin(async (tx) => {
        await tx`INSERT INTO orders (id, note) VALUES (${order.id}, ${order.note}) ON CONFLICT (id) DO UPDATE SET note = EXCLUDED.note`;
      });
      return Response.json({ stored: order.id });
    }
    if (url.pathname === '/orders') {
      const orders = await env.APP_DB`SELECT id, note FROM orders ORDER BY id`;
      const index =
        await env.APP_DB`SELECT counter, id FROM hits_index ORDER BY counter, id`;
      return Response.json({ orders, index });
    }
    if (url.pathname === '/later') {
      // After the response: the Worker's `waitUntil`.
      ctx.waitUntil(
        Bun.sleep(300).then(
          () =>
            env.APP_DB`INSERT INTO orders (id, note) VALUES (${Number(url.searchParams.get('id'))}, 'later') ON CONFLICT DO NOTHING`,
        ),
      );
      return Response.json({ accepted: true });
    }
    if (url.pathname === '/whoami') {
      // A Worker keys its own caches on the `env` object: it is the same one between requests.
      const sameEnv = env === lastEnv;
      lastEnv = env;
      return Response.json({
        process: PROCESS,
        caller: request.headers.get('x-cell-caller'),
        tokenTail: env.API_TOKEN?.slice(-1) ?? null,
        region: env.REGION ?? null,
        sameEnv,
      });
    }
    if (url.pathname === '/surroundings') {
      // What this process can see of the machine it runs on, as any
      // dependency of a Worker could look (not something Workers has).
      const { readdirSync, readFileSync } = await import('node:fs');
      const tried = (work: () => unknown) => {
        try {
          return work();
        } catch (error) {
          return `refused: ${(error as { code?: string }).code ?? String(error)}`;
        }
      };
      return Response.json({
        environment: Object.keys(process.env).sort(),
        root: tried(() => readdirSync('/').sort()),
        listed: tried(
          () => readdirSync(url.searchParams.get('list') ?? '/').length,
        ),
        read: tried(
          () =>
            readFileSync(url.searchParams.get('read') ?? '/', 'utf8').length,
        ),
        processes: tried(
          () =>
            readdirSync('/proc').filter((name) => /^\d+$/.test(name)).length,
        ),
      });
    }
    return new Response('Not found', { status: 404 });
  },
};
