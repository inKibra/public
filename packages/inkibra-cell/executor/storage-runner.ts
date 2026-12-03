// Runs a cell's storage (docs/cell-migrations.md): creates a new cell's
// database, settles housekeeping, and moves a cell that is behind along the
// shortest path of migrations to the head.
//
// The cell's position lives in the cell's own database, in the runtime's
// reserved tables, and every change to it commits in the same transaction as
// the work it records:
//
//   _cf_cell_ledger   one row: the storage version, the migration in
//                     progress (its target, artifact, step and cursor), and
//                     the attempts and last failure
//   _cf_cell_tasks    per housekeeping task: its cursor and when it last settled
//
// An attempt is recorded in a transaction of its own before each step runs,
// so an attempt that is killed still counts.

import { createHash } from 'node:crypto';
import {
  type Budget,
  type Cursor,
  type Housekeeping,
  type Migration,
  type Storage,
  type StorageDb,
  UNVERSIONED,
} from '../cell/storage';

/** The runtime's SQL on the cell's connection: its reserved tables and its transactions. */
export type LedgerSql = {
  run(sql: string): void;
  query<R = Record<string, unknown>>(
    sql: string,
  ): {
    get(...bindings: (string | number | null)[]): R | null;
    all(...bindings: (string | number | null)[]): R[];
    run(...bindings: (string | number | null)[]): void;
  };
};

export type RunnerDb = { app: StorageDb; ledger: LedgerSql };

/** A graph of storage versions: for each version, the versions it has a migration from. */
export type StorageGraph = Record<
  string,
  { from: string[]; artifact?: string; fingerprint?: string }
>;

export type Position = {
  /** `null`: the cell has never been stored under a storage version. */
  version: string | null;
  /** A migration that began and has not finished. */
  migration: {
    to: string;
    artifact: string | null;
    step: number;
    cursor: Cursor | undefined;
  } | null;
  attempts: number;
  failure: string | null;
};

export type Limits = {
  budget: Budget;
  /** Steps without progress (the cursor does not move, the step is not done) before the work fails. */
  stalledSteps: number;
  /** The same failure this many times in a row: the cell is refused until a repair. */
  maxAttempts: number;
  now(): number;
};

export const DEFAULT_LIMITS: Limits = {
  budget: { rows: 500, bytes: 1 << 20, ms: 50 },
  stalledSteps: 3,
  maxAttempts: 3,
  now: () => Date.now(),
};

export class StorageError extends Error {
  constructor(
    readonly code:
      | 'NO_PATH'
      | 'MIGRATION_FAILED'
      | 'HOUSEKEEPING_FAILED'
      | 'STALLED'
      | 'REFUSED'
      | 'FINGERPRINT'
      | 'UNKNOWN_VERSION',
    message: string,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

const TRANSACTION = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/** The database as a migration or a housekeeping step sees it: no transactions of its own. */
export function guarded(app: StorageDb): StorageDb {
  return {
    exec(sql) {
      if (TRANSACTION.test(sql))
        throw new Error(
          'transactions belong to the runtime: each step already runs in one',
        );
      app.exec(sql);
    },
    query: (sql) => {
      if (TRANSACTION.test(sql))
        throw new Error(
          'transactions belong to the runtime: each step already runs in one',
        );
      return app.query(sql);
    },
  };
}

export function ensureLedger(ledger: LedgerSql): void {
  ledger.run(
    `CREATE TABLE IF NOT EXISTS _cf_cell_ledger (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       version TEXT,
       migration_to TEXT, migration_artifact TEXT, migration_step INTEGER NOT NULL DEFAULT 0, migration_cursor TEXT,
       attempts INTEGER NOT NULL DEFAULT 0, failure TEXT, updated_ms INTEGER NOT NULL DEFAULT 0
     )`,
  );
  ledger.run(
    'CREATE TABLE IF NOT EXISTS _cf_cell_tasks (name TEXT PRIMARY KEY, hash TEXT, cursor TEXT, settled_ms INTEGER, failure TEXT)',
  );
}

type LedgerRow = {
  version: string | null;
  migration_to: string | null;
  migration_artifact: string | null;
  migration_step: number;
  migration_cursor: string | null;
  attempts: number;
  failure: string | null;
};

/** Whether the database holds application tables (a database from before storage versions does). */
function hasApplicationTables(ledger: LedgerSql): boolean {
  const row = ledger
    .query<{ n: number }>(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\'",
    )
    .get();
  return (row?.n ?? 0) > 0;
}

/**
 * Where the cell is. A database with application tables and no ledger row
 * is from before storage versions: it is at `UNVERSIONED`.
 */
export function position(ledger: LedgerSql): Position {
  const table = ledger
    .query<{ n: number }>(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name = '_cf_cell_ledger'",
    )
    .get();
  const row =
    (table?.n ?? 0) === 0
      ? null
      : ledger
          .query<LedgerRow>(
            'SELECT version, migration_to, migration_artifact, migration_step, migration_cursor, attempts, failure FROM _cf_cell_ledger WHERE id = 1',
          )
          .get();
  if (row === null)
    return {
      version: hasApplicationTables(ledger) ? UNVERSIONED : null,
      migration: null,
      attempts: 0,
      failure: null,
    };
  return {
    version: row.version,
    migration:
      row.migration_to === null
        ? null
        : {
            to: row.migration_to,
            artifact: row.migration_artifact,
            step: row.migration_step,
            cursor:
              row.migration_cursor === null
                ? undefined
                : (JSON.parse(row.migration_cursor) as Cursor),
          },
    attempts: row.attempts,
    failure: row.failure,
  };
}

/** One transaction of the runtime's around `work`. */
function transaction<T>(ledger: LedgerSql, work: () => T): T {
  ledger.run('BEGIN IMMEDIATE');
  try {
    const result = work();
    ledger.run('COMMIT');
    return result;
  } catch (error) {
    ledger.run('ROLLBACK');
    throw error;
  }
}

const setVersion = (ledger: LedgerSql, version: string, now: number) =>
  ledger
    .query(
      `INSERT INTO _cf_cell_ledger (id, version, updated_ms) VALUES (1, ?1, ?2)
       ON CONFLICT (id) DO UPDATE SET version = ?1, migration_to = NULL, migration_artifact = NULL, migration_step = 0, migration_cursor = NULL, attempts = 0, failure = NULL, updated_ms = ?2`,
    )
    .run(version, now);

/** A never-stored cell: its database is built and its version recorded, together. */
export function create(
  db: RunnerDb,
  storage: Storage,
  limits: Limits = DEFAULT_LIMITS,
): void {
  ensureLedger(db.ledger);
  transaction(db.ledger, () => {
    storage.create(guarded(db.app));
    setVersion(db.ledger, storage.version, limits.now());
  });
}

/** Marks a database from before storage versions, so its position is explicit from now on. */
function adoptUnversioned(db: RunnerDb, limits: Limits): void {
  ensureLedger(db.ledger);
  db.ledger
    .query(
      'INSERT OR IGNORE INTO _cf_cell_ledger (id, version, updated_ms) VALUES (1, ?1, ?2)',
    )
    .run(UNVERSIONED, limits.now());
}

/** The shortest path of migrations from `from` to `to`: the versions to pass through, `to` last. */
export function shortestPath(
  graph: StorageGraph,
  from: string,
  to: string,
): string[] | null {
  if (from === to) return [];
  const previous = new Map<string, string>([[from, from]]);
  const queue = [from];
  // Version names sorted, so the choice between equal paths is the same everywhere.
  const versions = Object.keys(graph).sort();
  for (let head = 0; head < queue.length; head++) {
    const at = queue[head] as string;
    for (const next of versions) {
      if (previous.has(next) || !(graph[next]?.from ?? []).includes(at))
        continue;
      previous.set(next, at);
      if (next === to) {
        const path = [to];
        for (let v = at; v !== from; v = previous.get(v) as string)
          path.unshift(v);
        return path;
      }
      queue.push(next);
    }
  }
  return null;
}

const taskHash = (task: Housekeeping) =>
  createHash('sha256').update(task.step.toString()).digest('hex').slice(0, 16);
type TaskRow = {
  hash: string | null;
  cursor: string | null;
  settled_ms: number | null;
};

/**
 * One step of one housekeeping task, in a transaction with its cursor. The
 * cursor starts again when the task's code has changed.
 */
export function housekeepingStep(
  db: RunnerDb,
  task: Housekeeping,
  limits: Limits = DEFAULT_LIMITS,
): { settled: boolean; moved: boolean } {
  const hash = taskHash(task);
  return transaction(db.ledger, () => {
    const row = db.ledger
      .query<TaskRow>(
        'SELECT hash, cursor, settled_ms FROM _cf_cell_tasks WHERE name = ?1',
      )
      .get(task.name);
    const before =
      row !== null && row.hash === hash && row.cursor !== null
        ? row.cursor
        : null;
    const result = task.step(guarded(db.app), {
      budget: limits.budget,
      cursor: before === null ? undefined : (JSON.parse(before) as Cursor),
      now: limits.now(),
    });
    const after =
      result.cursor === undefined ? before : JSON.stringify(result.cursor);
    db.ledger
      .query(
        `INSERT INTO _cf_cell_tasks (name, hash, cursor, settled_ms, failure) VALUES (?1, ?2, ?3, ?4, NULL)
         ON CONFLICT (name) DO UPDATE SET hash = ?2, cursor = ?3, settled_ms = coalesce(?4, settled_ms), failure = NULL`,
      )
      .run(
        task.name,
        hash,
        result.settled ? null : after,
        result.settled ? limits.now() : null,
      );
    return { settled: result.settled, moved: after !== before };
  });
}

/** Called between steps, so a long catch-up does not hold the process's thread. */
export type Pause = () => Promise<void>;
const noPause: Pause = () => Promise.resolve();

/** Runs a version's housekeeping until every task reports nothing to do. */
export async function settle(
  db: RunnerDb,
  storage: Storage,
  limits: Limits = DEFAULT_LIMITS,
  pause: Pause = noPause,
): Promise<{ steps: number }> {
  ensureLedger(db.ledger);
  let steps = 0;
  for (const task of storage.housekeeping) {
    let stalled = 0;
    for (;;) {
      let result: { settled: boolean; moved: boolean };
      try {
        result = housekeepingStep(db, task, limits);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        db.ledger
          .query(
            'INSERT INTO _cf_cell_tasks (name, failure) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET failure = ?2',
          )
          .run(task.name, message.slice(0, 500));
        throw new StorageError(
          'HOUSEKEEPING_FAILED',
          `housekeeping ${task.name} (${storage.version}): ${message}`,
        );
      }
      steps += 1;
      if (result.settled) break;
      await pause();
      stalled = result.moved ? 0 : stalled + 1;
      if (stalled >= limits.stalledSteps)
        throw new StorageError(
          'STALLED',
          `housekeeping ${task.name} (${storage.version}) made no progress in ${stalled} steps`,
        );
    }
  }
  return { steps };
}

/** The tasks due now (never settled, or settled longer ago than their interval), for a cell in use. */
export function dueTasks(
  db: RunnerDb,
  storage: Storage,
  now: number,
): Housekeeping[] {
  ensureLedger(db.ledger);
  const rows = new Map(
    db.ledger
      .query<{
        name: string;
        settled_ms: number | null;
        cursor: string | null;
      }>('SELECT name, settled_ms, cursor FROM _cf_cell_tasks')
      .all()
      .map((r) => [r.name, r]),
  );
  return storage.housekeeping.filter((task) => {
    const row = rows.get(task.name);
    return (
      row === undefined ||
      row.settled_ms === null ||
      row.cursor !== null ||
      now - row.settled_ms >= task.everyMs
    );
  });
}

function migrationInto(target: Storage, from: string): Migration {
  const found = target.migrations.find((m) => m.from === from);
  if (found === undefined)
    throw new StorageError(
      'NO_PATH',
      `${target.version} has no migration from ${from}`,
    );
  return found;
}

/**
 * Runs the migration from the cell's version into `target`, resuming at the
 * step and cursor the ledger holds. Each step is one transaction, committed
 * with the ledger; the last step's transaction makes `target` the cell's
 * version.
 */
export async function migrate(
  db: RunnerDb,
  target: Storage,
  artifact: string | null,
  limits: Limits = DEFAULT_LIMITS,
  pragma: (sql: string) => void = () => undefined,
  pause: Pause = noPause,
): Promise<{ steps: number }> {
  ensureLedger(db.ledger);
  const at = position(db.ledger);
  if (at.version === null)
    throw new StorageError('UNKNOWN_VERSION', 'the cell has never been stored');
  if (at.version === UNVERSIONED) adoptUnversioned(db, limits);
  const plan = migrationInto(target, at.version);
  if (
    at.migration !== null &&
    (at.migration.to !== target.version || at.migration.artifact !== artifact)
  ) {
    // A migration that committed nothing can be replaced by another (a
    // repair). One that committed a step must finish: its work is in the
    // database.
    if (at.migration.step > 0 || at.migration.cursor !== undefined)
      throw new StorageError(
        'REFUSED',
        `the cell is partway through a migration to ${at.migration.to} (${at.migration.artifact ?? 'no artifact'}); it resumes with that one`,
      );
    db.ledger
      .query(
        'UPDATE _cf_cell_ledger SET migration_to = NULL, migration_artifact = NULL, migration_step = 0, migration_cursor = NULL, attempts = 0, failure = NULL WHERE id = 1',
      )
      .run();
    at.migration = null;
  }
  let step = at.migration?.step ?? 0;
  let cursor = at.migration?.cursor;
  let steps = 0;
  let stalled = 0;
  while (step < plan.up.length) {
    // The attempt, in a transaction of its own: a step that is killed still counts.
    db.ledger
      .query(
        'UPDATE _cf_cell_ledger SET migration_to = ?1, migration_artifact = ?2, migration_step = ?3, migration_cursor = ?4, attempts = attempts + 1, updated_ms = ?5 WHERE id = 1',
      )
      .run(
        target.version,
        artifact,
        step,
        cursor === undefined ? null : JSON.stringify(cursor),
        limits.now(),
      );
    const run = plan.up[step] as Migration['up'][number];
    const before = cursor === undefined ? null : JSON.stringify(cursor);
    try {
      if (plan.foreignKeys === 'off') pragma('PRAGMA foreign_keys = OFF');
      const next = transaction(db.ledger, () => {
        const result = run(guarded(db.app), {
          budget: limits.budget,
          cursor,
        }) ?? { done: true };
        const finished = result.done;
        const nextStep = finished ? step + 1 : step;
        const nextCursor = finished ? undefined : (result.cursor ?? cursor);
        if (nextStep >= plan.up.length)
          setVersion(db.ledger, target.version, limits.now());
        else
          db.ledger
            .query(
              'UPDATE _cf_cell_ledger SET migration_step = ?1, migration_cursor = ?2, attempts = 0, failure = NULL, updated_ms = ?3 WHERE id = 1',
            )
            .run(
              nextStep,
              nextCursor === undefined ? null : JSON.stringify(nextCursor),
              limits.now(),
            );
        return { step: nextStep, cursor: nextCursor, finished };
      });
      steps += 1;
      const after =
        next.cursor === undefined ? null : JSON.stringify(next.cursor);
      stalled = next.finished || after !== before ? 0 : stalled + 1;
      step = next.step;
      cursor = next.cursor;
      if (stalled >= limits.stalledSteps)
        throw new Error(`step ${step} made no progress in ${stalled} calls`);
      await pause();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.ledger
        .query(
          'UPDATE _cf_cell_ledger SET failure = ?1, updated_ms = ?2 WHERE id = 1',
        )
        .run(
          `${at.version} -> ${target.version} step ${step}: ${message}`.slice(
            0,
            500,
          ),
          limits.now(),
        );
      throw new StorageError(
        'MIGRATION_FAILED',
        `migration ${at.version} -> ${target.version}, step ${step}: ${message}`,
      );
    } finally {
      if (plan.foreignKeys === 'off') pragma('PRAGMA foreign_keys = ON');
    }
  }
  return { steps };
}

export type CatchUp = {
  from: string;
  to: string;
  /** The versions passed through, in order. */
  path: string[];
  migrationSteps: number;
  housekeepingSteps: number;
};

/**
 * Moves a cell that is behind to `head`: for each version on the shortest
 * path, settles the version the cell is at, then runs the migration into the
 * next. `load` gives a version's storage definition, from its artifact.
 */
export async function catchUp(
  db: RunnerDb,
  options: {
    head: string;
    graph: StorageGraph;
    load(version: string): Promise<Storage> | Storage;
    limits?: Limits;
    pragma?: (sql: string) => void;
    fingerprint?: () => string;
    pause?: Pause;
  },
): Promise<CatchUp> {
  const limits = options.limits ?? DEFAULT_LIMITS;
  let at = position(db.ledger);
  if (at.version === null)
    throw new StorageError(
      'UNKNOWN_VERSION',
      'the cell has never been stored: it is created, not migrated',
    );
  if (at.version === UNVERSIONED) adoptUnversioned(db, limits);
  const from = at.version;
  // A migration that committed a step is finished before anything else: its
  // work is in the database. One that committed nothing is not binding.
  const begun =
    at.migration !== null &&
    (at.migration.step > 0 || at.migration.cursor !== undefined)
      ? at.migration.to
      : undefined;
  const rest = shortestPath(options.graph, begun ?? from, options.head);
  if (rest === null)
    throw new StorageError(
      'NO_PATH',
      `no migration leads from ${begun ?? from} to ${options.head}`,
    );
  const path = begun === undefined ? rest : [begun, ...rest];
  // The same migration, failed or killed too many times, waits for a repair.
  const next = path[0];
  if (
    at.migration !== null &&
    next !== undefined &&
    at.migration.to === next &&
    at.migration.artifact === (options.graph[next]?.artifact ?? null) &&
    at.attempts >= limits.maxAttempts
  )
    throw new StorageError(
      'REFUSED',
      `the cell's migration to ${next} failed ${at.attempts} times (${at.failure ?? 'each attempt was killed or timed out'}); it waits for a repair`,
    );
  const result: CatchUp = {
    from,
    to: options.head,
    path,
    migrationSteps: 0,
    housekeepingSteps: 0,
  };
  for (const next of path) {
    at = position(db.ledger);
    // Housekeeping of the version the cell is leaving, unless its migration already began.
    if (
      at.migration === null &&
      at.version !== null &&
      at.version !== UNVERSIONED
    )
      result.housekeepingSteps += (
        await settle(db, await options.load(at.version), limits, options.pause)
      ).steps;
    const target = await options.load(next);
    result.migrationSteps += (
      await migrate(
        db,
        target,
        options.graph[next]?.artifact ?? null,
        limits,
        options.pragma,
        options.pause,
      )
    ).steps;
    const expected = options.graph[next]?.fingerprint;
    if (expected !== undefined && options.fingerprint !== undefined) {
      const actual = options.fingerprint();
      if (actual !== expected) {
        db.ledger
          .query('UPDATE _cf_cell_ledger SET failure = ?1 WHERE id = 1')
          .run(
            `after migrating to ${next} the schema is ${actual}, not ${expected}`,
          );
        throw new StorageError(
          'FINGERPRINT',
          `after migrating to ${next} the cell's schema (${actual}) is not the version's (${expected})`,
        );
      }
    }
  }
  return result;
}

type SchemaRow = {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
};

/**
 * A version's schema as one hash: its tables with their columns (order
 * ignored), its indexes, triggers and views. The runtime's own tables and
 * SQLite's are left out. Two databases with the same fingerprint have the
 * same schema for every statement that names its columns.
 */
export function schemaFingerprint(query: <R>(sql: string) => R[]): string {
  const objects = query<SchemaRow>(
    'SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name',
  ).filter(
    (o) =>
      !o.name.startsWith('sqlite_') &&
      !o.name.startsWith('_cf_') &&
      !o.tbl_name.startsWith('_cf_') &&
      !o.name.startsWith('_litestream_'),
  );
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const normal = (sql: string | null) =>
    (sql ?? '')
      .replace(/\s+/g, ' ')
      .replace(/\bIF NOT EXISTS\b ?/i, '')
      .trim();
  const out: unknown[] = [];
  for (const object of objects) {
    if (object.type === 'table') {
      const virtual = /^CREATE VIRTUAL TABLE/i.test(object.sql ?? '');
      const columns = query<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>(`PRAGMA table_info(${quote(object.name)})`)
        .map((c) => [
          c.name,
          c.type.toUpperCase(),
          c.notnull,
          c.dflt_value,
          c.pk,
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      out.push(['table', object.name, virtual ? normal(object.sql) : columns]);
    } else if (object.type === 'index') {
      // An index SQLite made for a constraint has no SQL; its table's columns already say it.
      if (object.sql === null) continue;
      out.push(['index', object.name, object.tbl_name, normal(object.sql)]);
    } else out.push([object.type, object.name, normal(object.sql)]);
  }
  return createHash('sha256')
    .update(JSON.stringify(out))
    .digest('hex')
    .slice(0, 32);
}
