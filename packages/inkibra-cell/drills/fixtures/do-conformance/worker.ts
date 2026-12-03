// A Worker that exercises the Durable Object and RPC APIs GitSpace uses, as
// Cloudflare documents them, and reports what it saw. The same bundle runs on
// Cloudflare (deploy.ts) and on Cell (cell.ts); drills/do-conformance.ts
// runs every check against both and compares the reports.
//
// Each `GET /t/<check>?run=<id>` answers `{ observed }`: values that do not
// depend on time or randomness (those are reduced to their kind), so the two
// platforms' reports are equal when they behave the same.

import { DurableObject, RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';

type Env = {
  CONF: DurableObjectNamespace<Conf>;
  OTHER: DurableObjectNamespace<Other>;
  /** The other Worker (svc.ts) through service bindings: its default entrypoint, and its `Named` one. */
  SVC: Loose;
  SVC_NAMED: Loose;
};

/** What an exception looks like across a boundary: its class and message. */
const caught = async (work: () => unknown): Promise<unknown> => {
  try {
    const value = await work();
    return { returned: kind(value) };
  } catch (error) {
    return error instanceof Error
      ? {
          threw: error.constructor.name,
          name: error.name,
          message: error.message,
        }
      : { threw: typeof error, value: String(error) };
  }
};
const kind = (value: unknown): unknown =>
  value === null ? 'null' : value instanceof Date ? 'Date' : typeof value;

class Counter extends RpcTarget {
  #n = 0;
  constructor(start: number) {
    super();
    this.#n = start;
  }
  add(by: number) {
    this.#n += by;
    return this.#n;
  }
  get value() {
    return this.#n;
  }
}

/** RpcTargets of this isolate whose disposer ran, by label: a caller sees when the callee let go of its stub. */
const disposed = new Set<string>();
class Tally extends RpcTarget {
  #total = 0;
  constructor(readonly label: string) {
    super();
  }
  add(by: number) {
    this.#total += by;
    return this.#total;
  }
  get total() {
    return this.#total;
  }
  [Symbol.dispose]() {
    disposed.add(this.label);
  }
}
/** A stub reached the way Workers code reaches it, without the types this fixture does not declare. */
// biome-ignore lint/suspicious/noExplicitAny: a stub's members are whatever the class has.
type Loose = any;
declare const FixedLengthStream: new (
  length: number,
) => TransformStream<Uint8Array, Uint8Array>;
declare const IdentityTransformStream: new () => TransformStream<
  Uint8Array,
  Uint8Array
>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A loopback entrypoint (`ctx.exports.Echo({ props })`). */
export class Echo extends WorkerEntrypoint<Env, { who: string }> {
  hello(name: string) {
    return `hello ${name} from ${this.ctx.props?.who ?? 'nobody'}`;
  }
  bytes(count: number) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(count).fill(7));
        controller.close();
      },
    });
  }
  async apply(fn: (n: number) => unknown, n: number) {
    return await fn(n);
  }
  async useTarget(tally: Tally) {
    await tally.add(4);
    return await tally.total;
  }
  override fetch(request: Request) {
    return new Response(
      `echo ${request.method} ${new URL(request.url).pathname} ${this.ctx.props?.who ?? 'nobody'}`,
    );
  }
}

export class Other extends DurableObject<Env> {
  whoami() {
    return {
      name: this.ctx.id.name ?? null,
      id: this.ctx.id.toString().length,
    };
  }
  async callBack(name: string) {
    return (await this.env.CONF.getByName(name).identity()).name;
  }
  /** A stub the caller got from another object, passed on: its calls go to that object. */
  async forwardCounter(counter: Counter) {
    return await counter.add(100);
  }
}

export class Conf extends DurableObject<Env> {
  secret = 'an instance property';
  startedConstructor = 0;
  order: string[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      this.startedConstructor = 1;
    });
  }

  // ---- RPC surface ----
  structured(value: unknown) {
    return {
      value,
      date: new Date(0),
      map: new Map([['k', [1, 2]]]),
      set: new Set(['s']),
      bytes: new Uint8Array([1, 2, 3]),
      big: 2n ** 70n,
      nested: { undef: undefined, nul: null },
    };
  }
  fail(kind: string): never {
    if (kind === 'type') throw new TypeError('bad type');
    if (kind === 'range') throw new RangeError('out of range');
    const error = new Error('custom message');
    error.name = 'CustomError';
    throw error;
  }
  get region() {
    return 'here';
  }
  counter(start: number) {
    return new Counter(start);
  }
  adder(base: number) {
    return (n: number) => base + n;
  }
  stream(parts: string[]) {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const part = parts.shift();
        if (part === undefined) return controller.close();
        await new Promise((resolve) => setTimeout(resolve, 5));
        controller.enqueue(encoder.encode(part));
      },
    });
  }
  async consume(stream: ReadableStream<Uint8Array>) {
    return await new Response(stream).text();
  }
  async respond(request: Request) {
    return new Response(
      `${request.method} ${await request.text()} ${request.headers.get('x-in')}`,
      { status: 202, headers: { 'x-out': 'yes' } },
    );
  }
  identity() {
    return {
      name: this.ctx.id.name ?? null,
      length: this.ctx.id.toString().length,
      hex: /^[0-9a-f]{64}$/.test(this.ctx.id.toString()),
    };
  }
  async loopback() {
    const echo = this.ctx.exports.Echo({ props: { who: 'conf' } });
    const plain = this.ctx.exports.Echo;
    const stream = await echo.bytes(5);
    return {
      hello: await echo.hello('rpc'),
      fetched: await (
        await echo.fetch(new Request('https://echo/path', { method: 'POST' }))
      ).text(),
      plain: await plain.hello('plain'),
      bytes: (await new Response(stream).arrayBuffer()).byteLength,
      namespace: typeof this.ctx.exports.Conf?.idFromName,
    };
  }

  // ---- RPC: functions and RpcTargets passed as arguments ----
  kept: unknown = undefined;
  async applyFn(fn: (n: number) => unknown, n: number) {
    return await fn(n);
  }
  async useTarget(tally: Tally) {
    await tally.add(1);
    await tally.add(2);
    return { total: await tally.total, label: await caught(() => tally.label) };
  }
  async catchFn(fn: () => unknown) {
    try {
      await fn();
      return 'no throw';
    } catch (error) {
      return error instanceof Error
        ? {
            threw: error.constructor.name,
            name: error.name,
            message: error.message,
          }
        : { threw: typeof error };
    }
  }
  keep(fn: (n: number) => unknown) {
    this.kept = { fn };
    return 'kept';
  }
  keepDup(tally: Tally & { dup(): Tally }) {
    this.kept = { target: tally.dup() };
    return 'kept a dup';
  }
  async callKept() {
    const kept = this.kept as { fn?: (n: number) => unknown; target?: Tally };
    try {
      return {
        value:
          kept.fn !== undefined ? await kept.fn(1) : await kept.target!.add(10),
      };
    } catch (error) {
      return error instanceof Error
        ? {
            threw: error.constructor.name,
            name: error.name,
            message: error.message,
          }
        : { threw: typeof error };
    }
  }
  dropKept() {
    (this.kept as { target?: { [Symbol.dispose]?: () => void } })?.target?.[
      Symbol.dispose
    ]?.();
    this.kept = undefined;
    return 'dropped';
  }
  /** The caller's function, handed one of the object's: the caller calls back into it. */
  async handshake(fn: (reply: (n: number) => number) => unknown) {
    return await fn((n) => n + 1);
  }
  async loopbackCallbacks() {
    const echo = this.ctx.exports.Echo({ props: { who: 'callbacks' } });
    const tally = new Tally(`loopback-${this.ctx.id.name}`);
    return {
      applied: await echo.apply((n: number) => n * 3, 4),
      target: await echo.useTarget(tally),
    };
  }
  // ---- RPC: streams in both directions ----
  sunk = '';
  async writeTo(stream: WritableStream<Uint8Array>) {
    const writer = stream.getWriter();
    await writer.write(encoder.encode('a'));
    await writer.write(encoder.encode('b'));
    await writer.close();
    return 'written';
  }
  sink() {
    this.sunk = '';
    return new WritableStream<Uint8Array>({
      write: (chunk) => {
        this.sunk += decoder.decode(chunk);
      },
      close: () => {
        this.sunk += '|closed';
      },
    });
  }
  getSunk() {
    return this.sunk;
  }
  // ---- lifecycle: sync, abort, alarm retries ----
  memory = 0;
  async syncWrite() {
    await this.ctx.storage.put('synced', 1);
    return {
      synced: kind(await (this.ctx.storage as Loose).sync()),
      value: await this.ctx.storage.get('synced'),
    };
  }
  remember(n: number) {
    this.memory = n;
    return this.memory;
  }
  recall() {
    return this.memory;
  }
  abortMe(reason: string) {
    (this.ctx as Loose).abort(reason);
    return 'not aborted';
  }
  async alarmRetry() {
    await this.ctx.storage.put('alarm-throws', 1);
    await this.ctx.storage.put('alarm-attempts', []);
    await this.ctx.storage.setAlarm(Date.now() + 100);
    return 'set';
  }
  async alarmAttempts() {
    return {
      attempts: (await this.ctx.storage.get('alarm-attempts')) ?? null,
      succeeded: (await this.ctx.storage.get('alarm-info')) ?? null,
      pending: kind(await this.ctx.storage.getAlarm()),
    };
  }

  // ---- storage ----
  sql() {
    const sql = this.ctx.storage.sql;
    sql.exec('DROP TABLE IF EXISTS items');
    sql.exec(
      'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, size REAL, data BLOB)',
    );
    const insert = sql.exec(
      'INSERT INTO items (name, size, data) VALUES (?, ?, ?), (?, ?, ?)',
      'a',
      1.5,
      new Uint8Array([1, 2]).buffer,
      'b',
      2,
      null,
    );
    const cursor = sql.exec(
      'SELECT id, name, size, data FROM items ORDER BY id',
    );
    const columns = cursor.columnNames;
    const rows = cursor.toArray().map((row) => ({
      ...row,
      data:
        row.data instanceof ArrayBuffer
          ? [...new Uint8Array(row.data)]
          : row.data,
    }));
    const raw = sql
      .exec('SELECT id, name FROM items ORDER BY id')
      .raw()
      .toArray();
    const one = sql.exec('SELECT count(*) AS n FROM items').one();
    const counted = sql.exec('SELECT * FROM items');
    counted.toArray();
    return {
      insert: { rowsWritten: insert.rowsWritten },
      columns,
      rows,
      raw,
      one,
      rowsRead: counted.rowsRead,
      sizeKind: typeof sql.databaseSize,
      noRow: caughtSync(() =>
        sql.exec('SELECT * FROM items WHERE id = 99').one(),
      ),
      twoRows: caughtSync(() => sql.exec('SELECT * FROM items').one()),
      badSql: caughtSync(() => sql.exec('SELEC nonsense')),
      iterate: [...sql.exec('SELECT name FROM items ORDER BY id')].map(
        (row) => row.name,
      ),
      next: sql.exec('SELECT name FROM items ORDER BY id LIMIT 1').next(),
      transactionStatement: caughtSync(() => sql.exec('BEGIN TRANSACTION')),
      savepoint: caughtSync(() => sql.exec('SAVEPOINT a')),
      constraint: caughtSync(() => {
        sql.exec('CREATE TABLE IF NOT EXISTS uniq (a UNIQUE)');
        sql.exec('INSERT INTO uniq VALUES (1)');
        sql.exec('INSERT INTO uniq VALUES (1)');
      }),
      noTable: caughtSync(() => sql.exec('SELECT * FROM missing_table')),
      multiple: (() => {
        const cursor = sql.exec(
          "CREATE TABLE multi (v TEXT); INSERT INTO multi VALUES ('x'); INSERT INTO multi VALUES ('y'); SELECT v FROM multi ORDER BY v",
        );
        return { rows: cursor.toArray(), written: cursor.rowsWritten };
      })(),
      bindingCount: caughtSync(() => sql.exec('SELECT ?', 1, 2)),
      boolBinding: caughtSync(() =>
        sql.exec('SELECT ? AS b', true as never).one(),
      ),
    };
  }
  async transactions() {
    const sql = this.ctx.storage.sql;
    sql.exec('DROP TABLE IF EXISTS t');
    sql.exec('CREATE TABLE t (v INTEGER)');
    const committed = this.ctx.storage.transactionSync(() => {
      sql.exec('INSERT INTO t VALUES (1)');
      return 'done';
    });
    const rolledBack = caughtSync(() =>
      this.ctx.storage.transactionSync(() => {
        sql.exec('INSERT INTO t VALUES (2)');
        throw new Error('roll back');
      }),
    );
    const nested = this.ctx.storage.transactionSync(() => {
      sql.exec('INSERT INTO t VALUES (3)');
      try {
        this.ctx.storage.transactionSync(() => {
          sql.exec('INSERT INTO t VALUES (4)');
          throw new Error('inner');
        });
      } catch {}
      return sql
        .exec('SELECT v FROM t ORDER BY v')
        .toArray()
        .map((r) => r.v);
    });
    const asyncRolledBack = await caught(() =>
      this.ctx.storage.transaction(async (txn) => {
        await txn.put('in-txn', 1);
        sql.exec('INSERT INTO t VALUES (5)');
        throw new Error('async roll back');
      }),
    );
    const asyncRollback = await this.ctx.storage.transaction(async (txn) => {
      await txn.put('explicit', 1);
      txn.rollback();
      return 'returned';
    });
    return {
      committed,
      rolledBack,
      nested,
      asyncRolledBack,
      asyncRollback,
      rows: sql
        .exec('SELECT v FROM t ORDER BY v')
        .toArray()
        .map((r) => r.v),
      kvAfter: [
        await this.ctx.storage.get('in-txn'),
        await this.ctx.storage.get('explicit'),
      ].map(kind),
    };
  }
  async kv() {
    const s = this.ctx.storage;
    await s.deleteAll();
    await s.put('a', { when: new Date(5), list: [1, 'two'] });
    await s.put({ b: 2, c: 3, 'd/1': 4, 'd/2': 5 });
    const many = await s.get(['a', 'b', 'missing']);
    return {
      a: await s.get('a'),
      missing: kind(await s.get('missing')),
      many: [...many.entries()],
      list: [...(await s.list()).keys()],
      prefix: [...(await s.list({ prefix: 'd/' })).entries()],
      range: [...(await s.list({ start: 'b', end: 'd/2' })).keys()],
      startAfter: [...(await s.list({ startAfter: 'b', limit: 2 })).keys()],
      reverse: [...(await s.list({ reverse: true, limit: 2 })).keys()],
      deleted: await s.delete('b'),
      deletedAgain: await s.delete('b'),
      deletedMany: await s.delete(['c', 'd/1', 'nope']),
      syncGet: s.kv.get('a') === undefined ? 'missing' : 'present',
      syncList: [...s.kv.list({ prefix: 'd/' })].map(([key]) => key),
      undefinedValue: await caught(() => s.put('u', undefined)),
      afterDeleteAll: await (async () => {
        await s.deleteAll();
        return [...(await s.list()).keys()];
      })(),
    };
  }
  async alarmSet() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.put('alarm-fired', false);
    const before = await this.ctx.storage.getAlarm();
    const at = Date.now() + 300;
    await this.ctx.storage.setAlarm(at);
    const after = await this.ctx.storage.getAlarm();
    return { before: kind(before), matches: after === at };
  }
  async alarmState() {
    return {
      fired: await this.ctx.storage.get('alarm-fired'),
      info: await this.ctx.storage.get('alarm-info'),
      now: kind(await this.ctx.storage.getAlarm()),
    };
  }
  async alarmDelete() {
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    await this.ctx.storage.deleteAlarm();
    return { after: kind(await this.ctx.storage.getAlarm()) };
  }
  async alarm(info?: AlarmInvocationInfo) {
    const throws = (await this.ctx.storage.get<number>('alarm-throws')) ?? 0;
    if (throws > 0) {
      const attempts =
        (await this.ctx.storage.get<unknown[]>('alarm-attempts')) ?? [];
      attempts.push({ retryCount: info?.retryCount, isRetry: info?.isRetry });
      await this.ctx.storage.put('alarm-attempts', attempts);
      await this.ctx.storage.put('alarm-throws', throws - 1);
      throw new Error('the alarm fails once');
    }
    await this.ctx.storage.put('alarm-fired', true);
    await this.ctx.storage.put('alarm-info', {
      retryCount: info?.retryCount,
      isRetry: info?.isRetry,
    });
  }
  async blocking(label: string) {
    this.order.push(`start ${label}`);
    if (label === 'first')
      await this.ctx.blockConcurrencyWhile(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        this.order.push('blocked done');
      });
    this.order.push(`end ${label}`);
    return [...this.order];
  }
  resetOrder() {
    this.order = [];
    return this.startedConstructor;
  }
  sockets(tag?: string) {
    // (In tag order: Workers promises none.)
    const tagged = (ws: WebSocket) => this.ctx.getTags(ws).join();
    return this.ctx
      .getWebSockets(tag)
      .sort((a, b) => tagged(a).localeCompare(tagged(b)))
      .map((ws) => ({
        tags: this.ctx.getTags(ws),
        attachment: ws.deserializeAttachment(),
        auto: kind(this.ctx.getWebSocketAutoResponseTimestamp(ws)),
      }));
  }
  signalState() {
    return { aborted: this.signalAborted };
  }
  /** Outputs held at once on one request: two calls side by side, a write between, and `waitUntil` work beside them. */
  async parallelOutputs(run: string) {
    await this.ctx.storage.put('before', 1);
    // Two calls after the write that outlive the response, each recording how it went.
    for (const which of ['a', 'b'])
      this.ctx.waitUntil(
        this.env.OTHER.getByName(`later-${which}-${run}`)
          .whoami()
          .then(
            (answer: { name: string | null }) =>
              this.ctx.storage.put(`later-${which}`, answer.name),
            (error: unknown) =>
              this.ctx.storage.put(
                `later-${which}`,
                `failed: ${String(error)}`,
              ),
          ),
      );
    const [first, second] = await Promise.all([
      this.env.OTHER.getByName(`first-${run}`).whoami(),
      (async () => {
        await this.ctx.storage.put('between', 2);
        return await this.env.OTHER.getByName(`second-${run}`).whoami();
      })(),
    ]);
    const third = await this.env.OTHER.getByName(`first-${run}`).whoami();
    return [first, second, third].map((answer) => answer.name);
  }
  /** Calls back along its own chain: itself through its own stub, and through another object that calls it. */
  async reentry(run: string) {
    const self = await this.env.CONF.get(this.ctx.id).identity();
    const through = await this.env.OTHER.getByName(`reentry-${run}`).callBack(
      this.ctx.id.name ?? '',
    );
    return { self: self.name, through };
  }
  async laterOutputs() {
    return {
      a: (await this.ctx.storage.get('later-a')) ?? null,
      b: (await this.ctx.storage.get('later-b')) ?? null,
    };
  }
  signalAborted: string = 'pending';
  async recordSignal(state: string) {
    await this.ctx.storage.put('worker-signal', state);
  }
  async signalRecorded() {
    return {
      worker: (await this.ctx.storage.get('worker-signal')) ?? 'pending',
    };
  }

  // ---- HTTP surface (WebSockets and signals) ----
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      const pair = new WebSocketPair();
      const tags = (url.searchParams.get('tags') ?? '')
        .split(',')
        .filter(Boolean);
      this.ctx.acceptWebSocket(pair[1], tags);
      pair[1].serializeAttachment({ joined: new Date(3), tags });
      this.ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair('ping', 'pong'),
      );
      // The subprotocol the client offered, chosen as a browser expects it echoed.
      const offered = (request.headers.get('sec-websocket-protocol') ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      return new Response(null, {
        status: 101,
        webSocket: pair[0],
        ...(offered.length > 0
          ? { headers: { 'sec-websocket-protocol': offered[0]! } }
          : {}),
      });
    }
    if (url.pathname === '/slow') {
      this.signalAborted = 'waiting';
      request.signal.addEventListener('abort', () => {
        this.signalAborted = 'aborted';
      });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (this.signalAborted === 'waiting')
        this.signalAborted = request.signal.aborted ? 'aborted' : 'not aborted';
      return new Response('slow done');
    }
    return new Response('not found', { status: 404 });
  }
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (message === 'big') {
      // (The serialized size is the engine's: V8's and JavaScriptCore's differ by a few bytes.)
      ws.send(
        JSON.stringify(
          caughtSync(() => ws.serializeAttachment({ big: 'x'.repeat(20_000) })),
        ).replace(/was \d+ bytes/, 'was N bytes'),
      );
      return;
    }
    if (message === 'state') {
      ws.send(
        JSON.stringify({
          attachment: ws.deserializeAttachment(),
          tags: this.ctx.getTags(ws),
          count: this.ctx.getWebSockets().length,
          kind: typeof message,
        }),
      );
      return;
    }
    if (message === 'close') {
      ws.close(4000, 'asked to');
      return;
    }
    ws.send(
      `echo ${typeof message === 'string' ? message : `${message.byteLength} bytes`}`,
    );
  }
  async webSocketClose(
    _ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ) {
    await this.ctx.storage.put('last-close', { code, reason, wasClean });
  }
  async lastClose() {
    return (await this.ctx.storage.get('last-close')) ?? null;
  }
}

function caughtSync(work: () => unknown): unknown {
  try {
    return { returned: kind(work()) };
  } catch (error) {
    return error instanceof Error
      ? { threw: error.constructor.name, message: error.message }
      : { threw: typeof error };
  }
}

/** Each check, run in the Worker against the object `run` names. */
const checks: Record<
  string,
  (env: Env, run: string, ctx: ExecutionContext) => Promise<unknown>
> = {
  async rpc(env, run) {
    const stub = env.CONF.getByName(`rpc-${run}`);
    const structured = await stub.structured({ in: [1, new Date(9)] });
    const disposable = typeof structured[Symbol.dispose];
    const copy = structuredClone(structured);
    structured[Symbol.dispose]();
    using counter = await stub.counter(10);
    const add = await stub.adder(100);
    const streamed = await stub.stream(['a', 'b', 'c']);
    const response = await stub.respond(
      new Request('https://x/', {
        method: 'PUT',
        body: 'payload',
        headers: { 'x-in': 'in' },
      }),
    );
    let sent = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === 3) return controller.close();
        await new Promise((resolve) => setTimeout(resolve, 5));
        controller.enqueue(new TextEncoder().encode(String(sent++)));
      },
    });
    class Plain {
      x = 1;
    }
    return {
      structured: {
        ...copy,
        big: copy.big.toString(),
        date: copy.date.toISOString(),
        map: [...copy.map],
        set: [...copy.set],
        bytes: [...copy.bytes],
        value: {
          in: [1, (copy.value as { in: [number, Date] }).in[1].toISOString()],
        },
      },
      disposable,
      typeError: await caught(() => stub.fail('type')),
      rangeError: await caught(() => stub.fail('range')),
      customError: await caught(() => stub.fail('custom')),
      missing: await caught(() =>
        (stub as unknown as { nope(): Promise<unknown> }).nope(),
      ),
      instanceProperty: await caught(() =>
        (stub as unknown as { secret(): Promise<unknown> }).secret(),
      ),
      getter: await stub.region,
      counter: [
        await counter.add(1),
        await counter.add(2),
        await counter.value,
      ],
      adder: await add(5),
      streamed: await new Response(streamed).text(),
      consumed: await stub.consume(slow),
      response: {
        status: response.status,
        out: response.headers.get('x-out'),
        body: await response.text(),
      },
      plainClass: await caught(() => stub.structured(new Plain())),
      functionArgument: await caught(() => stub.structured(() => 1)),
      identity: await stub.identity(),
      name: stub.name ?? null,
    };
  },
  async reentry(env, run) {
    return await env.CONF.getByName(`reentry-${run}`).reentry(run);
  },
  async service(env, run) {
    // Workers RPC to another Worker through a service binding.
    const svc = env.SVC;
    const box = await svc.box(5, `box-${run}`);
    const boxed = [await box.add(2), await box.value];
    box[Symbol.dispose]();
    const counted: string[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('to the other'));
        controller.close();
      },
    });
    const structured = await svc.structured({ in: [1, new Date(2)] });
    return {
      hello: await svc.hello('rpc'),
      fetched: await (
        await svc.fetch('https://svc.example/path', { method: 'POST' })
      ).text(),
      region: await svc.region,
      applied: await svc.apply((n: number) => {
        counted.push(`called ${n}`);
        return n + 1;
      }, 1),
      counted,
      boxed,
      piped: await svc.box(1, `piped-${run}`).add(1),
      streamed: await new Response(await svc.stream(['x', 'y', 'z'])).text(),
      consumed: await svc.consume(stream),
      structured: {
        in: [structured.value.in[0], structured.value.in[1].toISOString()],
        when: structured.when.toISOString(),
        map: [...structured.map],
        disposable: typeof structured[Symbol.dispose],
      },
      failed: await caught(() => svc.fail()),
      missing: await caught(() => svc.nope()),
      named: await env.SVC_NAMED.who(),
      namedMissing: await caught(() => env.SVC_NAMED.hello('x')),
      stubDisposer: typeof svc[Symbol.dispose],
    };
  },
  async globals(_env, run) {
    // Workers' own globals GitSpace's account Worker uses: FixedLengthStream, the Cache API, node:crypto.
    const fixed = async (length: number, body: string) => {
      const { readable, writable } = new FixedLengthStream(length);
      const writer = writable.getWriter();
      void writer
        .write(encoder.encode(body))
        .then(() => writer.close())
        .catch(() => {});
      try {
        return await new Response(readable).text();
      } catch (error) {
        return {
          threw: (error as Error).constructor.name,
          message: (error as Error).message,
        };
      }
    };
    const cacheUrl = `https://cell-conformance.invalid/cache/${run}`;
    let cache: unknown = typeof caches;
    if (typeof caches !== 'undefined') {
      const opened = await caches.open('conformance');
      await opened.put(
        cacheUrl,
        new Response('cached', { headers: { 'cache-control': 'max-age=60' } }),
      );
      const matched = await opened.match(cacheUrl);
      cache = {
        type: typeof caches,
        default: typeof (caches as unknown as { default?: unknown }).default,
        matched: matched === undefined ? 'undefined' : await matched.text(),
        deleted: await opened.delete(cacheUrl),
      };
    }
    const { timingSafeEqual } = await import('node:crypto');
    // node:async_hooks' AsyncLocalStorage keeps its store across awaits (GitSpace's storage-read scopes).
    const { AsyncLocalStorage } = await import('node:async_hooks');
    const scope = new AsyncLocalStorage<string>();
    const scoped = await scope.run('outer', async () => {
      await sleep(5);
      const inner = await scope.run('inner', async () => {
        await Promise.resolve();
        return scope.getStore();
      });
      return [inner, scope.getStore()];
    });
    return {
      fixedExact: await fixed(5, 'hello'),
      fixedShort: await fixed(6, 'hello'),
      fixedLong: await fixed(4, 'hello'),
      fixedType: typeof FixedLengthStream,
      identityType: typeof IdentityTransformStream,
      cache,
      timingSafeEqual: timingSafeEqual(
        encoder.encode('ab'),
        encoder.encode('ab'),
      ),
      asyncLocalStorage: [...scoped, scope.getStore() ?? null],
    };
  },
  async callbacks(env, run) {
    const stub = env.CONF.getByName(`cb-${run}`) as Loose;
    const applied = await stub.applyFn((n: number) => n * 2, 21);
    const asyncApplied = await stub.applyFn(async (n: number) => {
      await sleep(10);
      return `async ${n}`;
    }, 1);
    const tally = new Tally(`param-${run}`);
    const used = await stub.useTarget(tally);
    await sleep(500);
    const paramDisposed = disposed.has(`param-${run}`);
    const thrown = await stub.catchFn(() => {
      throw new RangeError('from the callback');
    });
    await stub.keep((n: number) => n + 1);
    const keptAfterReturn = await stub.callKept();
    const dupped = new Tally(`dup-${run}`);
    await stub.keepDup(dupped);
    await sleep(500);
    const dupDisposedWhileKept = disposed.has(`dup-${run}`);
    const dupCall = await stub.callKept();
    await stub.dropKept();
    await sleep(500);
    const dupDisposedAfterDrop = disposed.has(`dup-${run}`);
    const handshake = await stub.handshake(
      async (reply: (n: number) => Promise<number>) => await reply(5),
    );
    const counter = (await stub.counter(1)) as unknown as Counter & Disposable;
    const forwarded = await env.OTHER.getByName(`cb-${run}`).forwardCounter(
      counter,
    );
    const afterForward = await caught(() => counter.add(1));
    return {
      applied,
      asyncApplied,
      used,
      paramDisposed,
      thrown,
      keptAfterReturn,
      dupDisposedWhileKept,
      dupCall,
      dupDisposedAfterDrop,
      handshake,
      forwarded,
      afterForward,
      loopback: await stub.loopbackCallbacks(),
    };
  },
  async pipelining(env, run) {
    // Workers' RPC promises are pipelined: a member of the promise calls into the result before it arrives.
    const stub = env.CONF.getByName(`pipe-${run}`) as Loose;
    const piped = await stub.counter(5).add(2);
    const pipedProperty = await stub.counter(7).value;
    const pipedPlain = await stub.structured({ a: { b: 7 } }).value.a.b;
    const counter = await stub.counter(1);
    const dup = counter.dup();
    counter[Symbol.dispose]();
    return {
      piped,
      pipedProperty,
      pipedPlain,
      stubDisposer: typeof stub[Symbol.dispose],
      resultDup: typeof dup,
      dupAfterOriginalDisposed: await caught(() => dup.add(1))
        .then(() => dup.add(1))
        .catch((error: Error) => error.message),
      afterDispose: await caught(() => counter.add(1)),
    };
  },
  async streams(env, run) {
    const stub = env.CONF.getByName(`streams-${run}`) as Loose;
    const chunks: string[] = [];
    let closed = false;
    const target = new WritableStream<Uint8Array>({
      write(chunk) {
        chunks.push(decoder.decode(chunk));
      },
      close() {
        closed = true;
      },
    });
    const written = await stub.writeTo(target);
    const sink = (await stub.sink()) as WritableStream<Uint8Array>;
    const writer = sink.getWriter();
    await writer.write(encoder.encode('x'));
    await writer.write(encoder.encode('y'));
    await writer.close();
    await sleep(300);
    return { written, chunks, closed, sunk: await stub.getSunk() };
  },
  async lifecycle(env, run) {
    const stub = env.CONF.getByName(`life-${run}`) as Loose;
    const synced = await stub.syncWrite();
    const remembered = await stub.remember(7);
    const aborted = await caught(() => stub.abortMe('restart on purpose'));
    // A stub whose object was aborted is broken: the caller makes a new one.
    const brokenStub = await caught(() => stub.recall());
    const fresh = env.CONF.getByName(`life-${run}`) as Loose;
    const recalled = await fresh.recall();
    await fresh.alarmRetry();
    await sleep(6000);
    return {
      synced,
      remembered,
      aborted,
      brokenStub,
      recalled,
      alarmRetry: await fresh.alarmAttempts(),
    };
  },
  async outputs(env, run) {
    const stub = env.CONF.getByName(`outputs-${run}`);
    const first = await stub.parallelOutputs(run);
    const again = await stub.parallelOutputs(run);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return { first, again, later: await stub.laterOutputs() };
  },
  async exports(env, run) {
    return await env.CONF.getByName(`exports-${run}`).loopback();
  },
  async ids(env, run) {
    const id = env.CONF.idFromName(`ids-${run}`);
    const unique = env.CONF.newUniqueId();
    // The object runs once under its name, so its id is known.
    await env.CONF.get(id).identity();
    const parsed = env.CONF.idFromString(id.toString());
    return {
      length: id.toString().length,
      name: id.name === `ids-${run}`,
      equals: id.equals(env.CONF.idFromName(`ids-${run}`)),
      parsedName: parsed.name ?? null,
      parsedEquals: parsed.equals(id),
      viaString: await env.CONF.get(parsed).identity(),
      uniqueName: unique.name ?? null,
      uniqueDiffers: !unique.equals(env.CONF.newUniqueId()),
      unique: await env.CONF.get(unique).identity(),
      uniqueAgain: (
        await env.CONF.get(env.CONF.idFromString(unique.toString())).identity()
      ).name,
      badString: caughtSync(() => env.CONF.idFromString('not-an-id')),
      otherNamespace: caughtSync(() => env.OTHER.idFromString(id.toString())),
      other: await env.OTHER.getByName(`ids-${run}`).whoami(),
    };
  },
  async sql(env, run) {
    return await env.CONF.getByName(`sql-${run}`).sql();
  },
  async transactions(env, run) {
    return await env.CONF.getByName(`txn-${run}`).transactions();
  },
  async kv(env, run) {
    return await env.CONF.getByName(`kv-${run}`).kv();
  },
  async alarms(env, run) {
    const stub = env.CONF.getByName(`alarm-${run}`);
    const set = await stub.alarmSet();
    const early = await stub.alarmState();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return {
      set,
      early,
      late: await stub.alarmState(),
      deleted: await stub.alarmDelete(),
    };
  },
  async blocking(env, run) {
    const stub = env.CONF.getByName(`block-${run}`);
    const constructed = await stub.resetOrder();
    const first = stub.blocking('first');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = stub.blocking('second');
    return { constructed, first: await first, second: await second };
  },
  async sockets(env, run) {
    const stub = env.CONF.getByName(`ws-${run}`);
    return {
      sockets: await stub.sockets(),
      tagged: await stub.sockets('blue'),
      lastClose: await stub.lastClose(),
    };
  },
  async signal(env, run) {
    return await env.CONF.getByName(`signal-${run}`).signalState();
  },
};

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const run = url.searchParams.get('run') ?? 'default';
    // A client's WebSocket for the object `ws-<run>`.
    if (url.pathname === '/ws')
      return env.CONF.getByName(`ws-${run}`).fetch(request);
    // A request the client abandons, passed to the object with its signal.
    if (url.pathname === '/slow')
      return env.CONF.getByName(`signal-${run}`).fetch(request);
    if (url.pathname === '/worker-signal') {
      const aborted = new Promise<string>((resolve) => {
        request.signal.addEventListener('abort', () => resolve('aborted'));
        setTimeout(() => resolve('not aborted'), 3000);
      });
      ctx.waitUntil(
        aborted.then((state) =>
          env.CONF.getByName(`wsignal-${run}`).recordSignal(state),
        ),
      );
      await aborted;
      return new Response('done');
    }
    if (url.pathname === '/worker-signal-state')
      return Response.json(
        await env.CONF.getByName(`wsignal-${run}`).signalRecorded(),
      );
    const check = checks[url.pathname.slice('/t/'.length)];
    if (check === undefined)
      return new Response('no such check', { status: 404 });
    try {
      return Response.json({ observed: await check(env, run, ctx) });
    } catch (error) {
      return Response.json(
        {
          failed:
            error instanceof Error
              ? `${error.name}: ${error.message}\n${error.stack}`
              : String(error),
        },
        { status: 500 },
      );
    }
  },
};
