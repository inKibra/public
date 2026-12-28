// The Cloudflare adapter over native pieces (spike 11): Durable Object
// storage over `ctx.sqlite` and `ctx.transaction`, its alarm as the native
// named alarm `durable-object`, Durable Object ids and namespaces over cell
// handles, the Worker Loader over `ctx.loader` (vm and thread), SendEmail
// over a mail provider.

import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openCellDatabase,
  RestrictedSqlite,
} from '../sqlite/restricted-sqlite';
import { CellAlarms } from '../executor/alarms';
import { createContext } from '../executor/context';
import { createLoader } from '../executor/loader';
import { installRuntime } from '../cell/cell';
import { sendEmail } from './email';
import { workerLoaderBinding } from './loader';
import { DURABLE_OBJECT_ALARM, durableObjectStorage } from './storage';
import {
  DurableObjectId,
  durableObjectNamespace,
  fromWireRequest,
  objectKey,
  objectName,
  toWireResponse,
} from './workers';

const dir = mkdtempSync(join(tmpdir(), 'cell-cloudflare-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A native context over a fresh cell database (cellguard's when CELL_GUARD is set). */
function nativeCell() {
  const path = join(dir, `${crypto.randomUUID()}.sqlite`);
  new Database(path, { create: true }).run('PRAGMA journal_mode = WAL');
  const token =
    process.env.CELL_GUARD === undefined
      ? undefined
      : `cloudflare-test-${crypto.randomUUID()}`;
  const { db } = openCellDatabase(path, {
    busyTimeoutMs: 1000,
    synchronous: 'NORMAL',
    guardPath: process.env.CELL_GUARD,
    runtimeToken: token,
  });
  const sqlite = new RestrictedSqlite(db);
  const alarms = new CellAlarms(
    sqlite,
    sqlite.runtime(token),
    'constructcell:c1',
    () => {},
  );
  alarms.initialize(1);
  const ctx = createContext({
    cell: 'constructcell',
    key: 'c1',
    sqlite,
    alarms,
    loader: createLoader({ fetch, setTimeout, clearTimeout }),
    env: {},
    release: { id: 'r1', deployment: 'test', environment: 'development' },
    block() {},
    unblock() {},
  });
  return { sqlite, alarms, ctx, storage: durableObjectStorage(ctx) };
}

test('key-value storage keeps structured values in a table of the cell, atomically for several keys', async () => {
  const { storage: kv } = nativeCell();
  await kv.put('address', 'construct/c1');
  await kv.put({
    a: { n: 1, at: new Date(0) },
    b: [1, 2, 3],
    'z/c': new Uint8Array([7]),
  });
  expect(await kv.get<string>('address')).toBe('construct/c1');
  expect(await kv.get('missing')).toBeUndefined();
  const many = await kv.get(['a', 'b', 'missing']);
  expect(many.get('a')).toEqual({ n: 1, at: new Date(0) });
  expect([...many.keys()]).toEqual(['a', 'b']);
  expect([...(await kv.list({ prefix: 'z/' })).keys()]).toEqual(['z/c']);
  expect([...(await kv.list({ start: 'a', end: 'b' })).keys()]).toEqual([
    'a',
    'address',
  ]);
  expect([...(await kv.list({ reverse: true, limit: 2 })).keys()]).toEqual([
    'z/c',
    'b',
  ]);
  expect(await kv.delete('b')).toBe(true);
  expect(await kv.delete(['a', 'b'])).toBe(1);
});

test('deleteAll removes key-value pairs, the alarm and every application table, and keeps the runtime’s', async () => {
  const { sqlite, storage: kv, alarms } = nativeCell();
  await kv.put('k', 1);
  await kv.setAlarm(60_000);
  alarms.set('native-only', 70_000);
  kv.sql.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT)');
  kv.sql.exec('CREATE INDEX items_v ON items (v)');
  kv.sql.exec("INSERT INTO items (v) VALUES ('x')");
  const cursor = kv.sql.exec('SELECT id, v FROM items');
  expect(cursor.columnNames).toEqual(['id', 'v']);
  expect(cursor.one()).toEqual({ id: 1, v: 'x' });
  await kv.deleteAll();
  expect(await kv.get('k')).toBeUndefined();
  expect(await kv.getAlarm()).toBeNull();
  // The Durable Object's alarm only: a native alarm of the cell is not its.
  expect(alarms.get('native-only')).toBe(70_000);
  const names = sqlite
    .query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
    )
    .all()
    .map((row) => row.name);
  expect(names).toEqual(['cloudflare_kv']);
});

test('deleteAll keeps the record of the client WebSockets the object holds', async () => {
  const { sqlite, storage: kv } = nativeCell();
  sqlite.run(
    'CREATE TABLE cloudflare_sockets (socket TEXT PRIMARY KEY, tags TEXT NOT NULL, attachment TEXT, hibernatable INTEGER NOT NULL) WITHOUT ROWID',
  );
  sqlite.run("INSERT INTO cloudflare_sockets VALUES ('n|1', '[]', NULL, 0)");
  await kv.put('k', 1);
  await kv.deleteAll();
  expect(await kv.get('k')).toBeUndefined();
  expect(
    sqlite
      .query<{ socket: string }>('SELECT socket FROM cloudflare_sockets')
      .all(),
  ).toEqual([{ socket: 'n|1' }]);
});

test('setAlarm is the named alarm durable-object, hidden from getAlarm while its firing runs', async () => {
  const { storage, alarms } = nativeCell();
  await storage.setAlarm(Date.now() - 1);
  expect(alarms.list().map((alarm) => alarm.name)).toEqual([
    DURABLE_OBJECT_ALARM,
  ]);
  let seen: number | null | undefined;
  await alarms.fire(0, async () => {
    seen = await storage.getAlarm();
  });
  expect(seen).toBeNull();
  expect(await storage.getAlarm()).toBeNull();
});

test('transactions are the native ones: a rollback takes the alarm and the rows with it', async () => {
  const { storage } = nativeCell();
  storage.sql.exec('CREATE TABLE t (v INTEGER)');
  await storage.transaction(async (txn) => {
    storage.sql.exec('INSERT INTO t VALUES (1)');
    await storage.setAlarm(5_000);
    txn.rollback();
  });
  expect(storage.sql.exec('SELECT count(*) AS n FROM t').one().n).toBe(0);
  expect(await storage.getAlarm()).toBeNull();
});

test('a transaction opened while one is open nests as a savepoint, as a Durable Object’s does', async () => {
  const { storage } = nativeCell();
  storage.sql.exec('CREATE TABLE t (v INTEGER)');
  const count = () => storage.sql.exec('SELECT count(*) AS n FROM t').one().n;
  // Concurrent work of one holder: the second nests inside the first. The
  // outer one awaits work the inner one belongs to (queueing deadlocked here).
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let inner: Promise<unknown> = Promise.resolve();
  await storage.transaction(async () => {
    storage.sql.exec('INSERT INTO t VALUES (1)');
    inner = storage.transaction(async () => {
      storage.sql.exec('INSERT INTO t VALUES (2)');
      await held;
    });
    release();
    await inner;
  });
  expect(count()).toBe(2);
  // An inner rollback undoes its own writes only.
  await storage.transaction(async () => {
    storage.sql.exec('INSERT INTO t VALUES (3)');
    await storage.transaction(async (txn) => {
      storage.sql.exec('INSERT INTO t VALUES (4)');
      txn.rollback();
    });
  });
  expect(count()).toBe(3);
  // An inner failure is the inner's; the outer still commits.
  await storage.transaction(async () => {
    storage.sql.exec('INSERT INTO t VALUES (5)');
    await expect(
      storage.transaction(async () => {
        storage.sql.exec('INSERT INTO t VALUES (6)');
        throw new Error('inner');
      }),
    ).rejects.toThrow('inner');
  });
  expect(count()).toBe(4);
  // The outer rolling back takes everything nested in it.
  await storage.transaction(async (txn) => {
    storage.sql.exec('INSERT INTO t VALUES (7)');
    await storage.transaction(async () => {
      storage.sql.exec('INSERT INTO t VALUES (8)');
    });
    txn.rollback();
  });
  expect(count()).toBe(4);
  // Frames that finish out of order: the earlier waits for the later, so the
  // savepoints are released in order and every write commits.
  let lateRelease!: () => void;
  const late = new Promise<void>((resolve) => {
    lateRelease = resolve;
  });
  await storage.transaction(async () => {
    const a = storage.transaction(async () => {
      storage.sql.exec('INSERT INTO t VALUES (9)');
    });
    const b = storage.transaction(async () => {
      storage.sql.exec('INSERT INTO t VALUES (10)');
      await late;
    });
    setTimeout(lateRelease, 20);
    await Promise.all([a, b]);
  });
  expect(count()).toBe(6);
  expect(storage.sql.exec('SELECT count(*) AS n FROM t').one().n).toBe(6);
});

test('a transaction on another holder’s behalf waits for the open one, then fails if it does not close', async () => {
  const path = join(dir, `${crypto.randomUUID()}.sqlite`);
  new Database(path, { create: true }).run('PRAGMA journal_mode = WAL');
  const { db } = openCellDatabase(path, {
    busyTimeoutMs: 1000,
    synchronous: 'NORMAL',
    guardPath: undefined,
  });
  const sqlite = new RestrictedSqlite(db);
  sqlite.run('CREATE TABLE t (v INTEGER)');
  const { transactionOver } = await import('../executor/context');
  const transaction = transactionOver(sqlite, {
    mayNest: () => false,
    waitMs: 100,
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = transaction(async () => {
    sqlite.run('INSERT INTO t VALUES (1)');
    await held;
  });
  // It waits; the first closes in time; it runs after.
  const second = transaction(async () => {
    sqlite.run('INSERT INTO t VALUES (2)');
  });
  setTimeout(release, 20);
  await Promise.all([first, second]);
  expect(
    sqlite.query<{ n: number }>('SELECT count(*) AS n FROM t').get()?.n,
  ).toBe(2);
  // One that never closes: the other fails after the wait.
  const stuck = transaction(() => new Promise(() => {}));
  await expect(transaction(async () => 1)).rejects.toThrow(/already open/);
  void stuck;
});

test('a namespace maps Durable Object names to cell keys and calls the cell through a handle', async () => {
  const calls: unknown[] = [];
  installRuntime({
    async call(target, method, args) {
      calls.push({ target, method });
      const request = fromWireRequest(
        args[0] as Parameters<typeof fromWireRequest>[0],
      );
      return toWireResponse(
        Response.json({ url: request.url, body: await request.text() }),
      );
    },
  });
  const ns = durableObjectNamespace({
    cell: 'constructcell',
    prefix: 'construct/',
  });
  const id = ns.idFromName('construct/c1');
  expect(id.equals(new DurableObjectId('constructcell', 'construct/c1'))).toBe(
    true,
  );
  expect(id.equals(ns.idFromName('construct/c2'))).toBe(false);
  const response = await ns
    .get(id)
    .fetch('https://cells.internal/x', { method: 'POST', body: 'hi' });
  expect(await response.json()).toEqual({
    url: 'https://cells.internal/x',
    body: 'hi',
  });
  expect(calls).toEqual([
    { target: { cell: 'constructcell', key: 'c1' }, method: 'fetch' },
  ]);
  expect(() =>
    ns.get(ns.idFromName('mailbox/m1')).fetch('https://x'),
  ).toThrow();
});

for (const isolation of ['vm', 'thread'] as const)
  test(`the Worker Loader runs a loaded Worker over ctx.loader (${isolation}), with no network`, async () => {
    const { ctx } = nativeCell();
    const loader = workerLoaderBinding(ctx.loader, isolation);
    const worker = loader.load({
      mainModule: 'main.js',
      modules: {
        'main.js': {
          js: `import { WorkerEntrypoint } from "cloudflare:workers";
               import { double } from "lib/math";
               globalThis.leaked = true;
               export class Entry extends WorkerEntrypoint {
                 async run(n) {
                   let reached;
                   try { reached = await fetch('http://127.0.0.1:1').then(() => 'reached', (e) => 'refused: ' + e.message); }
                   catch (e) { reached = 'refused: ' + e.message; }
                   return { doubled: double(n), fetch: reached, env: this.env.label };
                 }
               }`,
        },
        'lib/math': { js: 'export const double = (n) => n * 2;' },
      },
      env: { label: 'given' },
      globalOutbound: null,
    });
    const entry = worker.getEntrypoint('Entry') as unknown as {
      run(n: number): Promise<{ doubled: number; fetch: string; env: string }>;
    };
    const result = await entry.run(21);
    expect(result.doubled).toBe(42);
    expect(result.env).toBe('given');
    expect(result.fetch).toStartWith('refused');
    expect((globalThis as { leaked?: boolean }).leaked).toBeUndefined();
    // (A thread starts and imports the bundle: seconds on a loaded machine, as the loader's other tests allow.)
  }, 30_000);

test('SendEmail goes to its mail provider and answers its message id', async () => {
  const received: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      received.push(await request.json());
      return Response.json({ messageId: '<m1@test>' });
    },
  });
  try {
    const email = sendEmail(`http://127.0.0.1:${server.port}/send`);
    const accepted = await email.send({
      from: 'a@test',
      to: ['b@test'],
      subject: 's',
      text: 't',
      attachments: [
        {
          filename: 'f.txt',
          type: 'text/plain',
          content: new TextEncoder().encode('x'),
          disposition: 'attachment',
        },
      ],
    });
    expect(accepted).toEqual({ messageId: '<m1@test>' });
    expect(received).toEqual([
      {
        from: 'a@test',
        to: ['b@test'],
        subject: 's',
        text: 't',
        attachments: [
          {
            filename: 'f.txt',
            type: 'text/plain',
            content: 'eA==',
            disposition: 'attachment',
          },
        ],
      },
    ]);
  } finally {
    server.stop(true);
  }
});

test('a Durable Object name with any characters has a cell key, and comes back as it was', () => {
  for (const name of [
    'room-1',
    'a.b_c',
    'workflow/account-sweep',
    'b.already',
    'user:42',
    'caf\u00e9 \u{1F600}',
    '',
  ]) {
    const key = objectKey(name);
    expect(key).toMatch(/^[A-Za-z0-9_.-]*$/);
    expect(objectName(key)).toBe(name);
  }
  expect(objectKey('room-1')).toBe('room-1');
  expect(objectKey('workflow/x')).not.toBe(objectKey('workflow.x'));
  expect(() => objectKey('x/'.repeat(200))).toThrow('no cell key');
});

test('ids are 64 hex digits as on Workers: idFromString checks the namespace, newUniqueId keys its object by the id', async () => {
  const calls: unknown[] = [];
  installRuntime({
    async call(target: unknown, method: string, args: unknown[]) {
      calls.push({ target, method, args });
      // The directory knows c1's id once c1 has run.
      if (method === 'lookup')
        return args[0] === named.toString() ? 'c1' : null;
      return toWireResponse(new Response('ok'));
    },
  } as never);
  const ns = durableObjectNamespace({ cell: 'constructcell', prefix: '' });
  const other = durableObjectNamespace({ cell: 'othercell', prefix: '' });
  const named = ns.idFromName('c1');
  expect(named.toString()).toMatch(/^[0-9a-f]{64}$/);
  expect(named.name).toBe('c1');
  expect(() => ns.idFromString('xyz')).toThrow(TypeError);
  expect(() => other.idFromString(named.toString())).toThrow(TypeError);
  const parsed = ns.idFromString(named.toString());
  expect(parsed.name).toBeUndefined();
  expect(parsed.equals(named)).toBe(true);
  await ns.get(parsed).fetch('https://x/');
  expect(calls.at(-1)).toMatchObject({
    target: { cell: 'constructcell', key: 'c1' },
    method: 'fetch',
  });
  const unique = ns.newUniqueId();
  expect(unique.toString()).toMatch(/^[0-9a-f]{64}$/);
  expect(unique.name).toBeUndefined();
  expect(unique.equals(ns.newUniqueId())).toBe(false);
  await ns.get(ns.idFromString(unique.toString())).fetch('https://x/');
  expect(calls.at(-1)).toMatchObject({
    target: { cell: 'constructcell', key: `u.${unique.toString().slice(16)}` },
  });
  // An object named like a unique key is not one.
  expect(objectKey(`u.${unique.toString().slice(16)}`)).toStartWith('b.');
  // A string id no object has run under is refused.
  const stranger = ns.idFromString(ns.idFromName('never-ran').toString());
  await expect(ns.get(stranger).fetch('https://x/')).rejects.toThrow(
    /no object/,
  );
});

test('installWorkersGlobals provides scheduler.wait with AbortSignal support', async () => {
  const sched = (globalThis as { scheduler?: { wait: (ms: number, opts?: { signal?: AbortSignal }) => Promise<void> } }).scheduler;
  expect(typeof sched?.wait).toBe('function');

  // Resolves after a short delay.
  const start = Date.now();
  await sched!.wait(15);
  expect(Date.now() - start).toBeGreaterThanOrEqual(10);

  // Already-aborted signal rejects immediately with signal.reason.
  const pre = new AbortController();
  pre.abort(new Error('already cancelled'));
  await expect(sched!.wait(10_000, { signal: pre.signal })).rejects.toThrow('already cancelled');

  // Mid-wait abort rejects promptly without waiting for the full delay.
  const mid = new AbortController();
  setTimeout(() => mid.abort(new Error('aborted mid-wait')), 10);
  const t0 = Date.now();
  await expect(sched!.wait(10_000, { signal: mid.signal })).rejects.toThrow('aborted mid-wait');
  expect(Date.now() - t0).toBeLessThan(2000);
});
