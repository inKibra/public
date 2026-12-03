// Workers KV (kv.ts): celld's namespace cell and client, hosted on a native
// cell's Durable Object state. The client's calls cross as a cell call's
// do: JSON, with bytes encoded.

import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CellAlarms } from '../executor/alarms';
import { createContext } from '../executor/context';
import { createLoader } from '../executor/loader';
import {
  openCellDatabase,
  RestrictedSqlite,
} from '../sqlite/restricted-sqlite';
import { decode, encode, KV_LIMITS, type KvLimits, kvService } from './kv';
import { durableObjectState } from './workers';

const dir = mkdtempSync(join(tmpdir(), 'cell-kv-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Kv = {
  get(key: string, options?: unknown): Promise<unknown>;
  getWithMetadata(
    key: string,
    options?: unknown,
  ): Promise<{ value: unknown; metadata: unknown }>;
  put(key: string, value: unknown, options?: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: unknown): Promise<{
    keys: { name: string; expiration?: number; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
  }>;
};

function namespace(limits: KvLimits = KV_LIMITS) {
  const path = join(dir, `${crypto.randomUUID()}.sqlite`);
  new Database(path, { create: true }).run('PRAGMA journal_mode = WAL');
  const token =
    process.env.CELL_GUARD === undefined
      ? undefined
      : `kv-test-${crypto.randomUUID()}`;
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
    'kv:ns.0',
    () => {},
  );
  alarms.initialize(1);
  const ctx = createContext({
    cell: 'kv',
    key: 'ns.0',
    sqlite,
    alarms,
    loader: createLoader({ fetch, setTimeout, clearTimeout }),
    env: {},
    release: { id: 'r1', deployment: 'test', environment: 'development' },
    block() {},
    unblock() {},
  });
  const { KvNamespaceCell, KvNamespace } = kvService(limits);
  const cell = new KvNamespaceCell(durableObjectState(ctx, {}), {});
  // As a cell call does: the payload and the answer are JSON, bytes encoded.
  const wire = (value: unknown) =>
    value === undefined
      ? undefined
      : decode(JSON.parse(JSON.stringify(encode(value))));
  const stub = new Proxy(
    {},
    {
      get: (_target, method: string) => async (payload: unknown) =>
        wire(
          await (cell[method] as (p: unknown) => unknown).call(
            cell,
            wire(payload),
          ),
        ),
    },
  );
  return {
    kv: new KvNamespace(
      () => ({ getByName: () => stub }),
      'ns.0',
    ) as unknown as Kv,
    cell,
    alarms,
  };
}
const message = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: Error) => error.message,
  );

describe('KV', () => {
  test('put and get, as each type', async () => {
    const { kv } = namespace();
    await kv.put('text', 'hello');
    await kv.put('json', JSON.stringify({ a: [1, 2] }));
    await kv.put('bytes', new Uint8Array([0, 1, 254, 255]));
    await kv.put('stream', new Response('streamed').body);
    expect(await kv.get('text')).toBe('hello');
    expect(await kv.get('json', 'json')).toEqual({ a: [1, 2] });
    expect(
      new Uint8Array((await kv.get('bytes', 'arrayBuffer')) as ArrayBuffer),
    ).toEqual(new Uint8Array([0, 1, 254, 255]));
    expect(
      await new Response(
        (await kv.get('stream', { type: 'stream' })) as ReadableStream,
      ).text(),
    ).toBe('streamed');
    expect(await kv.get('missing')).toBeNull();
    await kv.put('text', 'again');
    expect(await kv.get('text')).toBe('again');
    await kv.delete('text');
    expect(await kv.get('text')).toBeNull();
  });

  test('metadata travels with the key; a list is ordered, by prefix, in pages', async () => {
    const { kv } = namespace();
    for (const name of ['b/2', 'a/1', 'b/1', 'c', 'b/3'])
      await kv.put(
        name,
        name,
        name === 'b/2' ? { metadata: { colour: 'red' } } : undefined,
      );
    expect(await kv.getWithMetadata('b/2')).toMatchObject({
      value: 'b/2',
      metadata: { colour: 'red' },
    });
    expect((await kv.getWithMetadata('c')).metadata).toBeNull();
    const all = await kv.list();
    expect(all.keys.map((key) => key.name)).toEqual([
      'a/1',
      'b/1',
      'b/2',
      'b/3',
      'c',
    ]);
    expect(all.list_complete).toBe(true);
    expect(all.keys.find((key) => key.name === 'b/2')?.metadata).toEqual({
      colour: 'red',
    });
    const first = await kv.list({ prefix: 'b/', limit: 2 });
    expect([first.keys.map((key) => key.name), first.list_complete]).toEqual([
      ['b/1', 'b/2'],
      false,
    ]);
    const rest = await kv.list({
      prefix: 'b/',
      limit: 2,
      cursor: first.cursor,
    });
    expect([rest.keys.map((key) => key.name), rest.list_complete]).toEqual([
      ['b/3'],
      true,
    ]);
  });

  test('what Cloudflare refuses is refused, with its message', async () => {
    const { kv } = namespace();
    expect(await message(kv.put('', 'x'))).toContain('KV');
    expect(await message(kv.put('k'.repeat(513), 'x'))).toContain('512');
    expect(await message(kv.put('k', 'x', { expirationTtl: 30 }))).toContain(
      '60',
    );
    expect(
      await message(kv.put('k', 'x', { metadata: { big: 'x'.repeat(2000) } })),
    ).toContain('1024');
  });

  test('a key past its expiry is gone at once, and the alarm reclaims it', async () => {
    const { kv, cell, alarms } = namespace({
      ...KV_LIMITS,
      minExpirationTtlMs: 1000,
    });
    await kv.put('short', 'lived', { expirationTtl: 1 });
    await kv.put('long', 'lived');
    expect(await kv.get('short')).toBe('lived');
    expect(
      (await kv.list()).keys.find((key) => key.name === 'short')?.expiration,
    ).toBeGreaterThan(Date.now() / 1000 - 5);
    // The namespace armed its alarm for the expiry.
    expect(alarms.list().length).toBe(1);
    await Bun.sleep(1200);
    expect(await kv.get('short')).toBeNull();
    expect((await kv.list()).keys.map((key) => key.name)).toEqual(['long']);
    await (cell as unknown as { alarm(): Promise<void> }).alarm();
    expect(await kv.get('long')).toBe('lived');
  });

  test('a value of a megabyte and more stays in the cell', async () => {
    const { kv } = namespace();
    const big = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
    await kv.put('big', big);
    const back = new Uint8Array(
      (await kv.get('big', 'arrayBuffer')) as ArrayBuffer,
    );
    expect(back.length).toBe(big.length);
    expect(Buffer.compare(Buffer.from(back), Buffer.from(big))).toBe(0);
  });
});
