// A cell's storage: creating it, moving a cell that is behind along the
// migration graph with each old version's housekeeping settled first, and
// resuming exactly after a failure.

import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  housekeeping,
  migration,
  type MigrationStep,
  storage,
  type Storage,
  type StorageDb,
  UNVERSIONED,
} from '../cell/storage';
import { RestrictedSqlite } from '../sqlite/restricted-sqlite';
import {
  catchUp,
  create,
  DEFAULT_LIMITS,
  dueTasks,
  housekeepingStep,
  type Limits,
  position,
  type RunnerDb,
  schemaFingerprint,
  settle,
  shortestPath,
  StorageError,
  type StorageGraph,
} from './storage-runner';

/** A cell's connection as the shim holds it: the application's handle and the runtime's. */
function open(
  database = new Database(':memory:'),
): RunnerDb & { raw: Database; fingerprint(): string } {
  const restricted = new RestrictedSqlite(database);
  const app: StorageDb = {
    exec: (sql) => void restricted.run(sql),
    query: <R>(sql: string) => {
      const statement = restricted.query<R>(sql);
      return {
        all: (...b) => statement.all(...b),
        get: (...b) => statement.get(...b) ?? null,
        run: (...b) => ({ changes: statement.run(...b).changes }),
      };
    },
  };
  return {
    app,
    ledger: restricted.runtime(undefined),
    raw: database,
    fingerprint: () =>
      schemaFingerprint((sql) => database.query(sql).all() as never[]),
  };
}

const limits: Limits = {
  ...DEFAULT_LIMITS,
  budget: { rows: 3, bytes: 1 << 20, ms: 50 },
};

const V1 =
  'CREATE TABLE messages (id INTEGER PRIMARY KEY, metadata TEXT); CREATE TABLE runs (id INTEGER PRIMARY KEY, settled_at INTEGER);';
const V2 =
  'CREATE TABLE messages (id INTEGER PRIMARY KEY, metadata TEXT, model TEXT); CREATE TABLE runs (id INTEGER PRIMARY KEY, settled_at INTEGER);';
const V3 =
  'CREATE TABLE messages (id INTEGER PRIMARY KEY, model TEXT); CREATE TABLE runs (id INTEGER PRIMARY KEY, settled_at INTEGER);';

const calls: string[] = [];
const fillModel = housekeeping('fill-model', {
  step(db, { budget, cursor }) {
    calls.push('fill-model');
    const rows = db
      .query<{ id: number; metadata: string }>(
        'SELECT id, metadata FROM messages WHERE model IS NULL AND id > ?1 ORDER BY id LIMIT ?2',
      )
      .all(typeof cursor === 'number' ? cursor : 0, budget.rows);
    for (const row of rows)
      db.query('UPDATE messages SET model = ?1 WHERE id = ?2').run(
        JSON.parse(row.metadata).model,
        row.id,
      );
    const last = rows.at(-1)?.id;
    return {
      settled: rows.length < budget.rows,
      ...(last === undefined ? {} : { cursor: last }),
    };
  },
});
const pruneRuns = housekeeping('prune-runs', {
  every: '6h',
  step(db, { budget, now }) {
    const { changes } = db
      .query(
        'DELETE FROM runs WHERE id IN (SELECT id FROM runs WHERE settled_at < ?1 LIMIT ?2)',
      )
      .run(now - 1000, budget.rows);
    return { settled: changes < budget.rows };
  },
});

const v1 = storage({ version: 'v1', create: (db) => db.exec(V1) });
const v2 = storage({
  version: 'v2',
  create: (db) => db.exec(V2),
  migrations: [
    migration({
      from: 'v1',
      up: (db) => db.exec('ALTER TABLE messages ADD COLUMN model TEXT'),
    }),
  ],
  housekeeping: [fillModel, pruneRuns],
});
const dropMetadata: MigrationStep = (db) => {
  calls.push('drop-metadata');
  db.exec('ALTER TABLE messages DROP COLUMN metadata');
};
const v3 = storage({
  version: 'v3',
  create: (db) => db.exec(V3),
  migrations: [migration({ from: 'v2', up: dropMetadata })],
  housekeeping: [pruneRuns],
});

const definitions = (...all: Storage[]) => {
  const byVersion = new Map(all.map((s) => [s.version, s]));
  const graph: StorageGraph = Object.fromEntries(
    all.map((s) => [
      s.version,
      {
        from: s.migrations.map((m) => m.from),
        artifact: `artifact-of-${s.version}`,
      },
    ]),
  );
  const load = (version: string) => {
    const found = byVersion.get(version);
    if (found === undefined)
      throw new StorageError('UNKNOWN_VERSION', `no artifact for ${version}`);
    return found;
  };
  return { graph, load };
};

function seed(db: RunnerDb, messages: number) {
  create(db, v1, limits);
  for (let i = 1; i <= messages; i++)
    db.app
      .query('INSERT INTO messages (id, metadata) VALUES (?1, ?2)')
      .run(i, JSON.stringify({ model: `m${i}` }));
}

describe("a cell's storage", () => {
  test('a new cell is created at the head, with its version, in one transaction', () => {
    const db = open();
    expect(position(db.ledger)).toEqual({
      version: null,
      migration: null,
      attempts: 0,
      failure: null,
    });
    create(db, v3, limits);
    expect(position(db.ledger).version).toBe('v3');
    expect(db.app.query('SELECT count(*) AS n FROM messages').get()).toEqual({
      n: 0,
    });
    // A create that fails leaves nothing: no tables and no version.
    const broken = open();
    expect(() =>
      create(
        broken,
        storage({
          version: 'bad',
          create: (d) => d.exec('CREATE TABLE a (x); CREATE TABLE a (y)'),
        }),
        limits,
      ),
    ).toThrow();
    expect(position(broken.ledger).version).toBeNull();
  });

  test("a cell several versions behind settles each version's housekeeping before the next migration", async () => {
    const db = open();
    seed(db, 10);
    calls.length = 0;
    const { graph, load } = definitions(v1, v2, v3);
    const moved = await catchUp(db, { head: 'v3', graph, load, limits });
    expect(moved).toMatchObject({ from: 'v1', to: 'v3', path: ['v2', 'v3'] });
    // v2's fill ran to the end before v3 dropped the column it reads.
    expect(calls.indexOf('drop-metadata')).toBe(
      calls.lastIndexOf('fill-model') + 1,
    );
    expect(calls.filter((c) => c === 'fill-model').length).toBe(4);
    expect(
      db.app.query('SELECT id, model FROM messages ORDER BY id').all(),
    ).toEqual(
      Array.from({ length: 10 }, (_, i) => ({ id: i + 1, model: `m${i + 1}` })),
    );
    expect(position(db.ledger)).toEqual({
      version: 'v3',
      migration: null,
      attempts: 0,
      failure: null,
    });
    // Already at the head: nothing to do.
    expect(
      await catchUp(db, { head: 'v3', graph, load, limits }),
    ).toMatchObject({ path: [], migrationSteps: 0 });
  });

  test('the shortest path wins, and no path is refused', () => {
    const graph: StorageGraph = {
      a: { from: [] },
      b: { from: ['a'] },
      c: { from: ['b'] },
      d: { from: ['c', 'a'] },
      e: { from: [] },
    };
    expect(shortestPath(graph, 'a', 'd')).toEqual(['d']);
    expect(shortestPath(graph, 'b', 'd')).toEqual(['c', 'd']);
    expect(shortestPath(graph, 'a', 'a')).toEqual([]);
    expect(shortestPath(graph, 'a', 'e')).toBeNull();
    expect(shortestPath(graph, 'd', 'a')).toBeNull();
  });

  test('a migration in steps resumes at its step and cursor after a failure', async () => {
    const db = open();
    seed(db, 10);
    let fails = 1;
    let batches = 0;
    const fillInBatches: MigrationStep = (d, { budget, cursor }) => {
      batches += 1;
      if (batches === 3 && fails-- > 0) throw new Error('the node went away');
      const rows = d
        .query<{ id: number; metadata: string }>(
          'SELECT id, metadata FROM messages WHERE id > ?1 ORDER BY id LIMIT ?2',
        )
        .all(typeof cursor === 'number' ? cursor : 0, budget.rows);
      for (const row of rows)
        d.query('UPDATE messages SET model = ?1 WHERE id = ?2').run(
          JSON.parse(row.metadata).model,
          row.id,
        );
      return rows.length < budget.rows
        ? { done: true }
        : { done: false, cursor: rows.at(-1)?.id ?? 0 };
    };
    const jump = storage({
      version: 'v3',
      create: (d) => d.exec(V3),
      migrations: [
        migration({
          from: 'v1',
          up: [
            (d) => d.exec('ALTER TABLE messages ADD COLUMN model TEXT'),
            fillInBatches,
            dropMetadata,
          ],
        }),
      ],
    });
    const { graph, load } = definitions(v1, jump);
    await expect(
      catchUp(db, { head: 'v3', graph, load, limits }),
    ).rejects.toMatchObject({ code: 'MIGRATION_FAILED' });
    // Step 0 and two batches of step 1 are committed; the failed batch is not.
    const failed = position(db.ledger);
    expect(failed).toMatchObject({
      version: 'v1',
      migration: { to: 'v3', artifact: 'artifact-of-v3', step: 1, cursor: 6 },
      attempts: 1,
    });
    expect(failed.failure).toContain('the node went away');
    expect(
      db.app
        .query('SELECT count(*) AS n FROM messages WHERE model IS NOT NULL')
        .get(),
    ).toEqual({ n: 6 });
    // The retry starts at batch three: it does not add the column again or redo rows 1-6.
    const resumed = await catchUp(db, { head: 'v3', graph, load, limits });
    expect(resumed).toMatchObject({ from: 'v1', path: ['v3'] });
    expect(batches).toBe(3 + 2);
    expect(
      db.app
        .query('SELECT model FROM messages ORDER BY id')
        .all()
        .map((r) => (r as { model: string }).model),
    ).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 1}`));
    expect(position(db.ledger)).toEqual({
      version: 'v3',
      migration: null,
      attempts: 0,
      failure: null,
    });
  });

  test('a migration that keeps failing, or keeps being killed, is refused until a repair replaces it', async () => {
    const db = open();
    seed(db, 2);
    const broken = storage({
      version: 'v2',
      create: (d) => d.exec(V2),
      migrations: [
        migration({
          from: 'v1',
          up: () => {
            throw new Error('no such column: nope');
          },
        }),
      ],
    });
    const first = definitions(v1, broken);
    for (let attempt = 0; attempt < 3; attempt++)
      await expect(
        catchUp(db, { head: 'v2', ...first, limits }),
      ).rejects.toMatchObject({ code: 'MIGRATION_FAILED' });
    await expect(
      catchUp(db, { head: 'v2', ...first, limits }),
    ).rejects.toMatchObject({ code: 'REFUSED' });
    // A failed single-step migration committed nothing: the cell is still at v1.
    expect(position(db.ledger)).toMatchObject({ version: 'v1', attempts: 3 });
    // A later release carries another migration from v1 (another artifact): the cell takes it.
    const repaired = {
      graph: {
        ...first.graph,
        v2: { from: ['v1'], artifact: 'artifact-of-v2-repaired' },
      },
      load: (version: string) => (version === 'v2' ? v2 : first.load(version)),
    };
    expect(
      await catchUp(db, { head: 'v2', ...repaired, limits }),
    ).toMatchObject({ path: ['v2'] });
    expect(position(db.ledger)).toEqual({
      version: 'v2',
      migration: null,
      attempts: 0,
      failure: null,
    });

    // Killed attempts leave no failure text, and still count.
    const killed = open();
    seed(killed, 2);
    const fine = definitions(v1, v2);
    killed.ledger.run(
      "UPDATE _cf_cell_ledger SET migration_to = 'v2', migration_artifact = 'artifact-of-v2', attempts = 3",
    );
    await expect(
      catchUp(killed, { head: 'v2', ...fine, limits }),
    ).rejects.toThrow(/killed or timed out/);
  });

  test('a migration that committed a step must finish with the same artifact', async () => {
    const db = open();
    seed(db, 2);
    const twoSteps = storage({
      version: 'v2',
      create: (d) => d.exec(V2),
      migrations: [
        migration({
          from: 'v1',
          up: [
            (d) => d.exec('ALTER TABLE messages ADD COLUMN model TEXT'),
            () => {
              throw new Error('later');
            },
          ],
        }),
      ],
    });
    const first = definitions(v1, twoSteps);
    await expect(
      catchUp(db, { head: 'v2', ...first, limits }),
    ).rejects.toMatchObject({ code: 'MIGRATION_FAILED' });
    const other = {
      graph: {
        ...first.graph,
        v2: { from: ['v1'], artifact: 'another-artifact' },
      },
      load: first.load,
    };
    await expect(
      catchUp(db, { head: 'v2', ...other, limits }),
    ).rejects.toMatchObject({ code: 'REFUSED' });
  });

  test('housekeeping that makes no progress fails, and a step may not open a transaction', async () => {
    const db = open();
    seed(db, 1);
    const spinning = storage({
      version: 'v1',
      create: (d) => d.exec(V1),
      housekeeping: [
        housekeeping('spin', { step: () => ({ settled: false }) }),
      ],
    });
    await expect(settle(db, spinning, limits)).rejects.toThrow(/no progress/);
    const sneaky = storage({
      version: 'v2',
      create: (d) => d.exec(V2),
      migrations: [
        migration({
          from: 'v1',
          up: (d) =>
            d.exec('COMMIT; ALTER TABLE messages ADD COLUMN model TEXT'),
        }),
      ],
    });
    await expect(
      catchUp(db, { head: 'v2', ...definitions(v1, sneaky), limits }),
    ).rejects.toThrow(/transactions belong to the runtime/);
    expect(position(db.ledger).version).toBe('v1');
  });

  test('housekeeping while the cell serves: a task runs when due and keeps its cursor between steps', () => {
    const db = open();
    create(db, v2, limits);
    for (let i = 1; i <= 7; i++)
      db.app
        .query('INSERT INTO messages (id, metadata) VALUES (?1, ?2)')
        .run(i, JSON.stringify({ model: `m${i}` }));
    const at = 1_000_000;
    const clock = { ...limits, now: () => at };
    expect(dueTasks(db, v2, at).map((t) => t.name)).toEqual([
      'fill-model',
      'prune-runs',
    ]);
    expect(housekeepingStep(db, fillModel, clock)).toEqual({
      settled: false,
      moved: true,
    });
    expect(dueTasks(db, v2, at).map((t) => t.name)).toContain('fill-model');
    expect(housekeepingStep(db, fillModel, clock).settled).toBe(false);
    expect(housekeepingStep(db, fillModel, clock).settled).toBe(true);
    expect(housekeepingStep(db, pruneRuns, clock).settled).toBe(true);
    expect(dueTasks(db, v2, at + 1000)).toEqual([]);
    // Due again after its interval.
    expect(dueTasks(db, v2, at + 6 * 3_600_000).map((t) => t.name)).toEqual([
      'fill-model',
      'prune-runs',
    ]);
  });

  test('a database from before storage versions migrates from "unversioned"', async () => {
    const db = open();
    db.raw.run(V1);
    db.raw.run(
      'INSERT INTO messages (id, metadata) VALUES (1, \'{"model":"m1"}\')',
    );
    expect(position(db.ledger).version).toBe(UNVERSIONED);
    const adopting = storage({
      version: 'v2',
      create: (d) => d.exec(V2),
      migrations: [
        migration({
          from: UNVERSIONED,
          up: (d) => d.exec('ALTER TABLE messages ADD COLUMN model TEXT'),
        }),
      ],
      housekeeping: [fillModel],
    });
    const graph: StorageGraph = { v2: { from: [UNVERSIONED] } };
    expect(
      await catchUp(db, { head: 'v2', graph, load: () => adopting, limits }),
    ).toMatchObject({ from: UNVERSIONED, path: ['v2'] });
    expect(position(db.ledger).version).toBe('v2');
  });

  test("the schema fingerprint ignores column order and the runtime's tables, and tells schemas apart", async () => {
    const created = open();
    create(created, v2, limits);
    const migrated = open();
    seed(migrated, 1);
    const { graph, load } = definitions(v1, v2);
    await catchUp(migrated, { head: 'v2', graph, load, limits });
    expect(migrated.fingerprint()).toBe(created.fingerprint());
    const older = open();
    create(older, v1, limits);
    expect(older.fingerprint()).not.toBe(created.fingerprint());
    const reordered = open();
    reordered.raw.run(
      'CREATE TABLE messages (model TEXT, metadata TEXT, id INTEGER PRIMARY KEY); CREATE TABLE runs (id INTEGER PRIMARY KEY, settled_at INTEGER);',
    );
    expect(reordered.fingerprint()).toBe(created.fingerprint());
    // A migration that leaves another schema than the version's is caught.
    const wrong = open();
    seed(wrong, 1);
    const withFingerprint = {
      graph: {
        ...graph,
        v2: { ...graph.v2, from: ['v1'], fingerprint: older.fingerprint() },
      },
      load,
    };
    await expect(
      catchUp(wrong, {
        head: 'v2',
        ...withFingerprint,
        limits,
        fingerprint: wrong.fingerprint,
      }),
    ).rejects.toMatchObject({ code: 'FINGERPRINT' });
  });
});
