// A cell's named, transactional alarms (spike 11; one alarm per cell before,
// spike 7), kept where celld keeps a V8 cell's alarm so celld's core arms,
// covers and fires them with the machinery it already has.
//
// - **Storage.** Each named alarm is a row of `_cf_ALARMS` in the cell's own
//   database, written on the cell's connection: part of the invocation's
//   writes, inside its transaction when one is open, replicated with them,
//   proven by the same output gate and restored with the database. cellguard
//   reserves `_cf_*`, so application SQL cannot touch it.
// - **celld's alarm.** celld knows one alarm per cell: the row of `_cf_ALARM`
//   (the table and columns celld's V8 storage uses, `crates/celld/storage.rs`).
//   Every change to a named alarm sets that row to the earliest named alarm
//   in the same statement sequence, so it commits or rolls back with it.
// - **Identity.** `_cf_WAKE` and its triggers give every installation a
//   writer epoch and a sequence, committed atomically with the alarm row
//   (`storage/wake_record.rs`, reproduced statement for statement). celld
//   publishes wake entries in the bucket from these, so a cell whose owner
//   died is woken by any node when an alarm comes due.
// - **Reporting.** After a statement that changed the alarms commits (at
//   once in autocommit, or when the transaction it ran in closes), the shim
//   sends celld's committed alarm to the host; celld's core arms or disarms
//   its timer. A rolled-back change is reported as the row that remains.
// - **Firing.** celld's core fires the cell's alarm by invoking the runtime
//   method `__alarm`, which the input gate delivers like any invocation. The
//   runtime runs the cell's `alarm(info)` handler once for every named alarm
//   that is due, one after another. A handler that succeeds consumes its
//   alarm unless it re-armed it; one that fails is retried with celld's
//   backoff (`celld_logic::alarm::alarm_retry`), and dropped after six
//   counted failures. While a handler runs, `get(name)` answers `null` for
//   the alarm being handled (the Durable Object contract, now per name).
// - **Deploys.** `_cf_DEPLOY` records the release a cell's `onDeploy` last
//   ran for, so the hook runs once per release however many nodes ask.

import type { RestrictedSqlite, RuntimeSql } from '../sqlite/restricted-sqlite';
import type { AlarmInfo } from '../cell/cell';
import type { AlarmOutcome, AlarmSnapshot } from './protocol';

/** `celld_logic::alarm`: failures that count toward the ceiling, and the backoff. */
const RETRY_CEILING = 6;
const BACKOFF_BASE_MS = 2_000;
const MAX_BACKOFF_SHIFT = 6;

export function alarmRetry(
  nowMs: number,
  retry: number,
  countedRetry: number,
): number | null {
  if (countedRetry >= RETRY_CEILING) return null;
  const shift = Math.max(0, Math.min(retry, MAX_BACKOFF_SHIFT));
  return nowMs + BACKOFF_BASE_MS * 2 ** shift;
}

type NamedRow = {
  name: string;
  at_ms: number;
  generation: number;
  retry: number;
};

/** One firing's report per named alarm (diagnostics and the harness). */
export type NamedFiring = {
  name: string;
  ok: boolean;
  error?: string;
  retry: number;
  ms: number;
};

export class CellAlarms {
  /** The generation of each named alarm being handled, while its handler runs. */
  readonly #active = new Map<string, number>();
  /** An alarm statement ran inside a transaction that has not closed yet. */
  #dirty = false;
  /** The last snapshot reported, so an unchanged alarm is not re-sent. */
  #reported: string | undefined;
  /** The firing in progress, which a second firing joins. */
  #running: Promise<AlarmOutcome> | undefined;
  /** Firings so far (diagnostics). */
  readonly fired: NamedFiring[] = [];

  constructor(
    private readonly sqlite: RestrictedSqlite,
    /** The runtime's handle on the reserved `_cf_*` tables (spike 8). */
    private readonly runtime: RuntimeSql,
    /** celld's scope (`cell:key`): `_cf_ALARM`'s key, as for a V8 cell. */
    readonly scope: string,
    private readonly report: (alarm: AlarmSnapshot) => void,
  ) {}

  /**
   * Creates the alarm tables if this database has none, and installs this
   * activation's writer epoch (`wake_record::initialize`). Runs at
   * activation, before the factory, on the cell's connection.
   */
  initialize(epoch: number): AlarmSnapshot {
    if (!(epoch > 0)) throw new Error('wake writer epoch must be positive');
    const sql = this.runtime;
    sql.run(
      'CREATE TABLE IF NOT EXISTS _cf_ALARM (scope TEXT PRIMARY KEY, at_ms INTEGER, retry INTEGER DEFAULT 0, ' +
        'counted_retry INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0)',
    );
    sql.run(
      'CREATE TABLE IF NOT EXISTS _cf_WAKE (scope TEXT PRIMARY KEY, epoch TEXT NOT NULL CHECK(length(epoch)=16), ' +
        "sequence INTEGER NOT NULL CHECK(typeof(sequence)='integer' AND sequence>=0), at_ms INTEGER)",
    );
    sql.run(
      'CREATE TABLE IF NOT EXISTS _cf_ALARMS (name TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, ' +
        'generation INTEGER NOT NULL, retry INTEGER NOT NULL DEFAULT 0)',
    );
    sql.run(
      'CREATE TABLE IF NOT EXISTS _cf_DEPLOY (scope TEXT PRIMARY KEY, release TEXT NOT NULL, at_ms INTEGER NOT NULL)',
    );
    const hex = epoch.toString(16).padStart(16, '0');
    const prior = sql
      .query<{ epoch: string }>('SELECT epoch FROM _cf_WAKE WHERE scope=?')
      .get(this.scope);
    if (prior !== null && prior.epoch > hex)
      throw new Error('wake writer epoch cannot move backwards');
    sql.run('SAVEPOINT cell_wake_open');
    try {
      sql
        .query(
          'INSERT INTO _cf_WAKE(scope,epoch,sequence,at_ms) VALUES(?1,?2,0,(SELECT at_ms FROM _cf_ALARM WHERE scope=?1)) ' +
            'ON CONFLICT(scope) DO UPDATE SET epoch=excluded.epoch WHERE excluded.epoch>_cf_WAKE.epoch',
        )
        .run(this.scope, hex);
      sql.run(
        'CREATE TRIGGER IF NOT EXISTS _cf_WAKE_insert AFTER INSERT ON _cf_ALARM BEGIN ' +
          'UPDATE _cf_WAKE SET sequence=sequence+1,at_ms=NEW.at_ms WHERE scope=NEW.scope; END',
      );
      sql.run(
        'CREATE TRIGGER IF NOT EXISTS _cf_WAKE_update AFTER UPDATE OF at_ms,generation ON _cf_ALARM BEGIN ' +
          'UPDATE _cf_WAKE SET sequence=sequence+1,at_ms=NEW.at_ms WHERE scope=NEW.scope; END',
      );
      sql.run(
        'CREATE TRIGGER IF NOT EXISTS _cf_WAKE_delete AFTER DELETE ON _cf_ALARM BEGIN ' +
          'UPDATE _cf_WAKE SET sequence=sequence+1,at_ms=NULL WHERE scope=OLD.scope; END',
      );
      const consistent = sql
        .query<{ ok: number }>(
          'SELECT at_ms IS (SELECT at_ms FROM _cf_ALARM WHERE scope=?1) AS ok FROM _cf_WAKE WHERE scope=?1',
        )
        .get(this.scope);
      if (consistent?.ok !== 1)
        throw new Error('alarm and wake installation disagree');
      // celld's alarm follows the named alarms (a database from before
      // named alarms, or a repaired one, is brought in line here).
      this.#syncCelldAlarm();
      sql.run('RELEASE cell_wake_open');
    } catch (error) {
      sql.run('ROLLBACK TO cell_wake_open');
      sql.run('RELEASE cell_wake_open');
      throw error;
    }
    const snapshot = this.snapshot();
    this.#publish(snapshot);
    return snapshot;
  }

  /** The committed alarm and its installation identity (requires autocommit). */
  snapshot(): AlarmSnapshot {
    const wake = this.runtime
      .query<{ epoch: string; sequence: number; at_ms: number | null }>(
        'SELECT epoch, sequence, at_ms FROM _cf_WAKE WHERE scope=?',
      )
      .get(this.scope);
    if (wake === null)
      throw new Error('the cell has no wake record (alarms not initialized)');
    return {
      at: wake.at_ms,
      epoch: wake.epoch,
      sequence: wake.sequence,
      position: this.sqlite.fingerprint(),
    };
  }

  #publish(snapshot: AlarmSnapshot): void {
    const key = `${snapshot.at}:${snapshot.epoch}:${snapshot.sequence}`;
    if (key === this.#reported) return;
    this.#reported = key;
    this.report(snapshot);
  }

  /** Reports the committed alarm, or defers it to the transaction's end. */
  #changed(): void {
    if (this.sqlite.inTransaction()) {
      this.#dirty = true;
      return;
    }
    this.#publish(this.snapshot());
  }

  /** The shim calls this when a transaction on the connection closes (commit or rollback). */
  transactionClosed(): void {
    if (!this.#dirty || this.sqlite.inTransaction()) return;
    this.#dirty = false;
    this.#publish(this.snapshot());
  }

  /**
   * Sets celld's one alarm to the earliest named alarm (or removes it). A
   * new generation only when the time moves: an unchanged time is no new
   * installation for celld's wake protocol.
   */
  #syncCelldAlarm(): void {
    const next =
      this.runtime
        .query<{ at: number | null }>('SELECT min(at_ms) AS at FROM _cf_ALARMS')
        .get()?.at ?? null;
    const current = this.runtime
      .query<{ at_ms: number | null }>(
        'SELECT at_ms FROM _cf_ALARM WHERE scope=?',
      )
      .get(this.scope);
    if (next === null) {
      if (current !== null)
        this.runtime
          .query('DELETE FROM _cf_ALARM WHERE scope=?')
          .run(this.scope);
      return;
    }
    if (current?.at_ms === next) return;
    this.runtime
      .query(
        'INSERT INTO _cf_ALARM(scope,at_ms,retry,counted_retry,generation) VALUES(?1,?2,0,0,random()) ' +
          'ON CONFLICT(scope) DO UPDATE SET at_ms=excluded.at_ms, retry=0, counted_retry=0, generation=random()',
      )
      .run(this.scope, next);
  }

  #row(name: string): NamedRow | null {
    return this.runtime
      .query<NamedRow>(
        'SELECT name, at_ms, generation, retry FROM _cf_ALARMS WHERE name=?',
      )
      .get(name);
  }

  // ---- `ctx.alarms` ------------------------------------------------------------

  set(name: string, scheduledTime: number | Date): void {
    if (typeof name !== 'string' || name.length === 0)
      throw new TypeError('an alarm needs a name');
    const at =
      scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
    if (!Number.isFinite(at))
      throw new RangeError(`alarm ${name}: the time must be finite`);
    this.runtime
      .query(
        // Generations stay within 53 bits: bun:sqlite reads integers as
        // JavaScript numbers, and a generation compared or bound back must
        // round-trip exactly.
        'INSERT INTO _cf_ALARMS(name,at_ms,generation,retry) VALUES(?1,?2,random() & 9007199254740991,0) ' +
          'ON CONFLICT(name) DO UPDATE SET at_ms=excluded.at_ms, generation=random() & 9007199254740991, retry=0',
      )
      .run(name, Math.trunc(at));
    this.#syncCelldAlarm();
    this.#changed();
  }

  get(name: string): number | null {
    const row = this.#row(name);
    if (row === null) return null;
    if (this.#active.get(name) === row.generation) return null;
    return row.at_ms;
  }

  delete(name: string): void {
    this.runtime.query('DELETE FROM _cf_ALARMS WHERE name=?').run(name);
    this.#syncCelldAlarm();
    this.#changed();
  }

  list(): { name: string; at: number }[] {
    return this.runtime
      .query<NamedRow>(
        'SELECT name, at_ms, generation, retry FROM _cf_ALARMS ORDER BY at_ms, name',
      )
      .all()
      .filter((row) => this.#active.get(row.name) !== row.generation)
      .map((row) => ({ name: row.name, at: row.at_ms }));
  }

  /** Removes every named alarm (a Durable Object's `deleteAll()`). */
  clear(): void {
    this.runtime.run('DELETE FROM _cf_ALARMS');
    this.#syncCelldAlarm();
    this.#changed();
  }

  /** Diagnostics: whether a firing is running and the alarm rows. */
  state() {
    return {
      running: this.#running !== undefined,
      active: [...this.#active.keys()],
      named: this.runtime
        .query<NamedRow>(
          'SELECT name, at_ms, generation, retry FROM _cf_ALARMS',
        )
        .all(),
    };
  }

  // ---- `onDeploy` ----------------------------------------------------------------

  /** The release this cell's `onDeploy` last completed for. */
  deployedRelease(): string | null {
    return (
      this.runtime
        .query<{ release: string }>(
          'SELECT release FROM _cf_DEPLOY WHERE scope=?',
        )
        .get(this.scope)?.release ?? null
    );
  }

  recordDeploy(release: string): void {
    this.runtime
      .query(
        'INSERT INTO _cf_DEPLOY(scope,release,at_ms) VALUES(?1,?2,?3) ON CONFLICT(scope) DO UPDATE SET release=excluded.release, at_ms=excluded.at_ms',
      )
      .run(this.scope, release, Date.now());
  }

  // ---- firing ------------------------------------------------------------------

  /**
   * One firing: runs `handler` for every named alarm that is due, then
   * consumes each (or schedules its retry) unless its handler changed it.
   * celld's core calls this through the input gate as the `__alarm` method.
   */
  fire(
    scheduledMs: number,
    handler: ((info: AlarmInfo) => unknown) | undefined,
  ): Promise<AlarmOutcome> {
    // A firing while one is still running joins it. celld's core gives up
    // on a firing after its deadline and fires again; a handler (an impulse
    // awaiting its model calls) can run longer, as a Durable Object's alarm
    // may. Answering at once re-armed the still-due alarm and fired it again
    // in a loop (spike 7's real-model run).
    if (this.#running !== undefined)
      return this.#running.then((outcome) => ({ ...outcome, joined: true }));
    const running = this.#fire(scheduledMs, handler);
    this.#running = running;
    const clear = () => {
      this.#running = undefined;
    };
    void running.then(clear, clear);
    return running;
  }

  async #fire(
    scheduledMs: number,
    handler: ((info: AlarmInfo) => unknown) | undefined,
  ): Promise<AlarmOutcome> {
    void scheduledMs;
    const due = this.runtime
      .query<NamedRow>(
        'SELECT name, at_ms, generation, retry FROM _cf_ALARMS WHERE at_ms <= ?1 ORDER BY at_ms, name',
      )
      .all(Date.now() + 5);
    if (due.length === 0) {
      // Nothing due (changed or consumed since the core armed it): bring
      // celld's alarm in line and answer it as it stands.
      this.#syncCelldAlarm();
      this.#changed();
      return {
        fired: false,
        ok: true,
        generation: null,
        retry: 0,
        alarm: this.#current(),
      };
    }
    let ok = true;
    const errors: string[] = [];
    for (const row of due) {
      const started = performance.now();
      this.#active.set(row.name, row.generation);
      let failure: string | undefined;
      try {
        if (handler === undefined)
          throw new Error('the cell has no alarm() handler');
        await handler({
          name: row.name,
          scheduledAt: row.at_ms,
          retryCount: row.retry,
          isRetry: row.retry > 0,
        });
      } catch (cause) {
        failure =
          cause instanceof Error
            ? `${cause.name}: ${cause.message}`
            : String(cause);
      } finally {
        this.#active.delete(row.name);
      }
      const now = this.#row(row.name);
      // Consumed or retried only if the handler left this installation alone.
      if (now !== null && now.generation === row.generation) {
        if (failure === undefined) {
          this.runtime
            .query('DELETE FROM _cf_ALARMS WHERE name=?1 AND generation=?2')
            .run(row.name, row.generation);
        } else {
          const next = alarmRetry(Date.now(), now.retry, now.retry);
          if (next === null)
            this.runtime
              .query('DELETE FROM _cf_ALARMS WHERE name=?')
              .run(row.name);
          else
            this.runtime
              .query(
                'UPDATE _cf_ALARMS SET at_ms=?2, retry=retry+1 WHERE name=?1',
              )
              .run(row.name, next);
        }
      }
      this.#syncCelldAlarm();
      this.#changed();
      if (failure !== undefined) {
        ok = false;
        errors.push(`${row.name}: ${failure}`);
      }
      this.fired.push({
        name: row.name,
        ok: failure === undefined,
        ...(failure === undefined ? {} : { error: failure }),
        retry: row.retry,
        ms: performance.now() - started,
      });
      if (this.fired.length > 1000)
        this.fired.splice(0, this.fired.length - 1000);
    }
    return {
      fired: true,
      ok,
      ...(errors.length === 0 ? {} : { error: errors.join('; ') }),
      generation: due[0]?.generation ?? null,
      retry: due[0]?.retry ?? 0,
      alarm: this.#current(),
      named: due.map((row) => row.name),
    };
  }

  #current(): AlarmSnapshot | null {
    return this.sqlite.inTransaction() ? null : this.snapshot();
  }
}
