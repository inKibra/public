// The environment's ledger: one commit object per change, a cache that may
// lag, writers that race, and writes that are retried after they landed.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  append,
  current,
  type Current,
  type Decision,
  emptyState,
  entries,
  LedgerError,
  verify,
} from './ledger';
import { directoryStore, keys, type Store, toJson } from './store';

const dir = mkdtempSync(join(tmpdir(), 'cell-ledger-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const D = 'app';
const ENV = 'dev';

/** A deploy-shaped change: `release` becomes the head. */
const head =
  (release: string) =>
  (now: Current): Decision => ({
    transition: {
      kind: 'deploy',
      release,
      previous: now.state.head,
      bundleUploaded: false,
      changed: [],
    },
    state: { ...now.state, head: release, previous: now.state.head },
  });

describe('the ledger', () => {
  test('entries chain, and the state follows the newest', async () => {
    const store = directoryStore(join(dir, 'chain'));
    expect(await current(store, D, ENV)).toEqual({
      seq: 0,
      hash: null,
      state: emptyState(),
    });
    const first = await append(store, D, ENV, head('r1'));
    const second = await append(store, D, ENV, head('r2'));
    expect([first?.n, first?.prev, second?.n]).toEqual([1, null, 2]);
    expect(second?.prev).toBeString();
    const now = await current(store, D, ENV);
    expect([now.seq, now.state.head, now.state.previous]).toEqual([
      2,
      'r2',
      'r1',
    ]);
    expect((await entries(store, D, ENV)).map((e) => e.n)).toEqual([1, 2]);
    expect(await verify(store, D, ENV)).toEqual({ entries: 2 });
    // A decision of "nothing to change" writes nothing.
    expect(await append(store, D, ENV, () => null)).toBeNull();
    expect((await current(store, D, ENV)).seq).toBe(2);
  });

  test('a writer that died between the entry and the cache loses nothing', async () => {
    const store = directoryStore(join(dir, 'crash'));
    await append(store, D, ENV, head('r1'));
    const cacheAfterFirst = await store.get(keys.state(D, ENV));
    await append(store, D, ENV, head('r2'));
    // The crash: entry 2 is committed, the cache still says entry 1.
    await store.put(keys.state(D, ENV), cacheAfterFirst!);
    const now = await current(store, D, ENV);
    expect([now.seq, now.state.head]).toEqual([2, 'r2']);
    // The next writer builds on entry 2; it does not try to take number 2 again.
    const third = await append(store, D, ENV, head('r3'));
    expect([third?.n, third?.state.previous]).toEqual([3, 'r2']);
    // And with no cache at all, the ledger alone rebuilds the state.
    rmSync(join(dir, 'crash', keys.state(D, ENV)));
    expect((await current(store, D, ENV)).state.head).toBe('r3');
    expect(await verify(store, D, ENV)).toEqual({ entries: 3 });
  });

  test("writers at once each get their own entry, and each decides against the other's result", async () => {
    const store = directoryStore(join(dir, 'race'));
    await append(store, D, ENV, head('r0'));
    const counted = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        append(store, D, ENV, (now) => ({
          transition: { kind: 'config', change: { writer: i } },
          state: {
            ...now.state,
            config: {
              ...now.state.config,
              version: now.state.config.version + 1,
            },
          },
        })),
      ),
    );
    expect(
      counted.map((e) => e?.n).sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual(Array.from({ length: 12 }, (_, i) => i + 2));
    // No change was lost: twelve increments, whatever the order.
    const now = await current(store, D, ENV);
    expect([now.seq, now.state.config.version]).toEqual([13, 12]);
    expect(await verify(store, D, ENV)).toEqual({ entries: 13 });
  });

  test('a write that landed and was then retried is recognised, not applied twice', async () => {
    const inner = directoryStore(join(dir, 'retried'));
    // A bucket whose conditional write lands and then reports "already
    // there", as a retry after a lost response does.
    let lie = true;
    const store: Store = {
      ...inner,
      async put(key, bytes, options) {
        const written = await inner.put(key, bytes, options);
        if (options?.ifAbsent === true && key.includes('/ledger/') && lie) {
          lie = false;
          return false;
        }
        return written;
      },
    };
    const entry = await append(store, D, ENV, head('r1'));
    expect(entry?.n).toBe(1);
    expect((await current(store, D, ENV)).seq).toBe(1);
    expect((await entries(store, D, ENV)).length).toBe(1);
  });

  test('an entry that does not follow the one before it is refused', async () => {
    const store = directoryStore(join(dir, 'broken'));
    const first = await append(store, D, ENV, head('r1'));
    await store.put(
      keys.ledgerEntry(D, ENV, 2),
      toJson({ ...first, n: 2, prev: 'not-the-hash-of-entry-1' }),
    );
    await expect(current(store, D, ENV)).rejects.toBeInstanceOf(LedgerError);
    await expect(verify(store, D, ENV)).rejects.toBeInstanceOf(LedgerError);
  });
});
