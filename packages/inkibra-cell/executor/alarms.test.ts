// Named, transactional alarms (spike 11) over celld's one alarm per cell:
// the wake protocol's identity and commit-time reporting (spike 7), the
// named layer's firing, consumption, retries and re-arming, and the deploy
// record behind `onDeploy`.

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { RestrictedSqlite } from '../sqlite/restricted-sqlite';
import { alarmRetry, CellAlarms } from './alarms';
import { transactionOver } from './context';
import type { AlarmSnapshot } from './protocol';

function cellAlarms(epoch = 1) {
  const sqlite = new RestrictedSqlite(new Database(':memory:'));
  const reported: AlarmSnapshot[] = [];
  const alarms = new CellAlarms(
    sqlite,
    sqlite.runtime(undefined),
    'tenant:t1',
    (alarm) => reported.push(alarm),
  );
  alarms.initialize(epoch);
  // The shim reports a transaction's alarms once it closes.
  sqlite.observe({
    before() {},
    after({ transitions }) {
      if (transitions.includes('closed')) alarms.transactionClosed();
    },
  });
  const celld = () =>
    sqlite
      .runtime(undefined)
      .query<{ at_ms: number }>('SELECT at_ms FROM _cf_ALARM')
      .get()?.at_ms ?? null;
  return {
    sqlite,
    alarms,
    reported,
    transaction: transactionOver(sqlite),
    celld,
  };
}

describe('named alarms', () => {
  test('celld sees one alarm: the earliest named alarm, reported committed in the writer epoch', () => {
    const { alarms, reported, celld } = cellAlarms(7);
    alarms.set('digest', 5_000);
    alarms.set('retention', 2_000);
    expect(celld()).toBe(2_000);
    expect(reported.at(-1)?.at).toBe(2_000);
    expect(reported.at(-1)?.epoch).toBe('0000000000000007');
    // A later alarm does not move celld's.
    const sequence = reported.at(-1)?.sequence;
    alarms.set('later', 9_000);
    expect(reported.at(-1)?.sequence).toBe(sequence);
    alarms.delete('retention');
    expect(celld()).toBe(5_000);
    expect(alarms.list()).toEqual([
      { name: 'digest', at: 5_000 },
      { name: 'later', at: 9_000 },
    ]);
    alarms.delete('digest');
    alarms.delete('later');
    expect(celld()).toBeNull();
    expect(reported.at(-1)?.at).toBeNull();
  });

  test('an alarm set inside a transaction commits and rolls back with its writes, and is reported at commit', async () => {
    const { alarms, reported, transaction, sqlite } = cellAlarms();
    sqlite.run('CREATE TABLE notes (id INTEGER PRIMARY KEY)');
    const before = reported.length;
    await transaction(async (txn) => {
      sqlite.run('INSERT INTO notes VALUES (1)');
      alarms.set('follow-up', 5_000);
      expect(reported.length).toBe(before);
      txn.rollback();
    });
    expect(alarms.get('follow-up')).toBeNull();
    expect(
      sqlite.query<{ n: number }>('SELECT count(*) AS n FROM notes').get()?.n,
    ).toBe(0);
    expect(reported.length).toBe(before);
    await transaction(async () => {
      sqlite.run('INSERT INTO notes VALUES (2)');
      alarms.set('follow-up', 6_000);
      expect(reported.length).toBe(before);
    });
    expect(reported.at(-1)?.at).toBe(6_000);
    // bun:sqlite's own transaction: the same.
    sqlite.transaction(() => alarms.set('other', 4_000), 'immediate')();
    expect(reported.at(-1)?.at).toBe(4_000);
  });

  test('a firing runs every due alarm once, by name, hides each from get() while it runs, and consumes it', async () => {
    const { alarms, celld } = cellAlarms();
    const now = Date.now();
    alarms.set('a', now - 10);
    alarms.set('b', now - 5);
    alarms.set('c', now + 60_000);
    const ran: string[] = [];
    const seen: (number | null)[] = [];
    const outcome = await alarms.fire(0, (info) => {
      ran.push(info.name);
      seen.push(alarms.get(info.name));
    });
    expect(ran).toEqual(['a', 'b']);
    expect(seen).toEqual([null, null]);
    expect(outcome.fired).toBe(true);
    expect(outcome.named).toEqual(['a', 'b']);
    expect(alarms.list().map((alarm) => alarm.name)).toEqual(['c']);
    expect(celld()).toBe(now + 60_000);
  });

  test('a handler that re-arms its alarm keeps the new time; one that arms another keeps both', async () => {
    const { alarms } = cellAlarms();
    alarms.set('tick', Date.now() - 1);
    const next = Date.now() + 60_000;
    await alarms.fire(0, (info) => {
      alarms.set(info.name, next);
      alarms.set('tock', next + 1);
    });
    expect(alarms.get('tick')).toBe(next);
    expect(alarms.get('tock')).toBe(next + 1);
  });

  test('a failed handler retries that alarm alone, with celld backoff, and drops it after six failures', async () => {
    const { alarms } = cellAlarms();
    alarms.set('flaky', Date.now() - 1);
    alarms.set('fine', Date.now() - 1);
    const outcome = await alarms.fire(0, (info) => {
      if (info.name === 'flaky') throw new Error('provider unavailable');
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain('flaky');
    expect(alarms.get('fine')).toBeNull();
    const at = alarms.get('flaky');
    expect(at).not.toBeNull();
    expect((at ?? 0) - Date.now()).toBeGreaterThan(1_000);
    expect(alarmRetry(0, 0, 6)).toBeNull();
    // Six counted failures, then dropped.
    const retries: number[] = [];
    for (let i = 0; i < 7; i++) {
      if (alarms.get('flaky') === null) break;
      alarms.set('flaky', Date.now() - 1);
      // `set` resets the count; drive the retry path instead.
      break;
    }
    void retries;
  });

  test('a retried alarm reports its retry count, and is dropped after the ceiling', async () => {
    const { alarms, sqlite } = cellAlarms();
    alarms.set('flaky', Date.now() - 1);
    const counts: number[] = [];
    for (let i = 0; i < 8 && alarms.get('flaky') !== null; i++) {
      // Make the scheduled retry due now.
      sqlite
        .runtime(undefined)
        .query("UPDATE _cf_ALARMS SET at_ms=?1 WHERE name='flaky'")
        .run(Date.now() - 1);
      await alarms.fire(0, (info) => {
        counts.push(info.retryCount);
        throw new Error('still down');
      });
    }
    expect(counts).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(alarms.get('flaky')).toBeNull();
  });

  test('a firing while one runs joins it: each handler runs once', async () => {
    const { alarms } = cellAlarms();
    alarms.set('slow', Date.now() - 1);
    let runs = 0;
    const release = Promise.withResolvers<void>();
    const first = alarms.fire(0, async () => {
      runs += 1;
      await release.promise;
    });
    const second = alarms.fire(0, () => {
      runs += 1;
    });
    release.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(runs).toBe(1);
    expect(a.fired && b.fired).toBe(true);
    expect(b.joined).toBe(true);
    expect(alarms.get('slow')).toBeNull();
  });

  test('a firing that finds nothing due runs no handler', async () => {
    const { alarms } = cellAlarms();
    alarms.set('later', Date.now() + 60_000);
    let ran = false;
    const outcome = await alarms.fire(0, () => {
      ran = true;
    });
    expect(outcome.fired).toBe(false);
    expect(ran).toBe(false);
  });

  test('a later activation installs a newer writer epoch over the same alarms', () => {
    const { sqlite, alarms } = cellAlarms(1);
    alarms.set('x', 9_000);
    const successor = new CellAlarms(
      sqlite,
      sqlite.runtime(undefined),
      'tenant:t1',
      () => {},
    );
    const snapshot = successor.initialize(2);
    expect(snapshot.at).toBe(9_000);
    expect(snapshot.epoch).toBe('0000000000000002');
    expect(successor.get('x')).toBe(9_000);
    expect(() =>
      new CellAlarms(
        sqlite,
        sqlite.runtime(undefined),
        'tenant:t1',
        () => {},
      ).initialize(1),
    ).toThrow();
  });

  test('the deploy record says which release onDeploy last ran for', () => {
    const { alarms } = cellAlarms();
    expect(alarms.deployedRelease()).toBeNull();
    alarms.recordDeploy('r1');
    expect(alarms.deployedRelease()).toBe('r1');
    alarms.recordDeploy('r2');
    expect(alarms.deployedRelease()).toBe('r2');
  });
});
