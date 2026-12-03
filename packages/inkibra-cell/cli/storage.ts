// A release's storage artifact (docs/cell-migrations.md): the module that
// holds each cell type's storage version, migrations and housekeeping, built
// on its own so the runtime can run it without the application.
//
// `inspect` loads an artifact in a fresh Bun process and checks it against
// empty databases, before a deploy writes anything:
//
//   - each version's `create` runs, and gives the version's schema fingerprint;
//   - each migration, applied to its `from` version's `create`, produces the
//     same schema as the target's `create` (the `from` version comes from
//     this artifact or from one the environment retains);
//   - each housekeeping task runs a step against its version's schema (SQLite
//     rejects a statement that names a missing column, even with no rows).

import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  type Storage,
  type StorageDb,
  storageDefinitions,
  UNVERSIONED,
} from '../cell/storage';
import {
  create,
  DEFAULT_LIMITS,
  housekeepingStep,
  migrate,
  type RunnerDb,
  schemaFingerprint,
  type StorageGraph,
} from '../executor/storage-runner';

export type StorageInspection = {
  /** The versions this artifact defines. */
  versions: Record<
    string,
    {
      fingerprint: string;
      from: string[];
      housekeeping: string[];
      noRecovery?: string[];
    }
  >;
  /** What was checked, in order, for `cell migrations test`. */
  checks: { check: string; ok: boolean; detail?: string }[];
  problems: string[];
};

export class StorageError extends Error {
  constructor(readonly problems: string[]) {
    super(
      `the release's storage does not validate:\n  ${problems.join('\n  ')}`,
    );
    this.name = 'StorageError';
  }
}

/**
 * sqlite-vec as the nodes load it (libcellvec, built beside cellguard):
 * `CELL_VEC`, or this checkout's build output.
 */
export function sqliteVecLibrary(): string | undefined {
  const file =
    process.platform === 'darwin' ? 'libcellvec.dylib' : 'libcellvec.so';
  const candidates = [
    process.env.CELL_VEC,
    ...['lab', 'release', 'debug'].map((profile) =>
      join(import.meta.dir, '..', 'target', profile, file),
    ),
  ];
  return candidates.find(
    (path): path is string => path !== undefined && existsSync(path),
  );
}

function memory(vec: string | undefined): RunnerDb & {
  fingerprint(): string;
  pragma(sql: string): void;
} {
  const database = new Database(':memory:');
  // A release whose cell types ask for sqlite-vec: its migrations may make
  // vec0 tables, so the check's databases have it as the cells' do.
  if (vec !== undefined) database.loadExtension(vec, 'sqlite3_vec_init');
  const sql = {
    run: (text: string) => void database.run(text),
    query: <R>(text: string) => {
      const statement = database.query(text);
      return {
        all: (...b: never[]) => statement.all(...b) as R[],
        get: (...b: never[]) => (statement.get(...b) as R | null) ?? null,
        run: (...b: never[]) => ({ changes: statement.run(...b).changes }),
      };
    },
  };
  const app: StorageDb = {
    exec: sql.run,
    query: sql.query as StorageDb['query'],
  };
  return {
    app,
    ledger: sql as RunnerDb['ledger'],
    fingerprint: () =>
      schemaFingerprint((text) => database.query(text).all() as never[]),
    pragma: sql.run,
  };
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Loads `artifact` (and `retained`, older artifacts whose versions its migrations start from) and checks it. */
export async function inspect(
  artifact: string,
  retained: string[] = [],
  /** libcellvec, when a cell type of the release asks for sqlite-vec. */
  vec?: string,
): Promise<StorageInspection> {
  const out: StorageInspection = { versions: {}, checks: [], problems: [] };
  const check = async (name: string, work: () => void | Promise<void>) => {
    try {
      await work();
      out.checks.push({ check: name, ok: true });
    } catch (error) {
      out.checks.push({ check: name, ok: false, detail: message(error) });
      out.problems.push(`${name}: ${message(error)}`);
    }
  };
  let defined: Map<string, Storage>;
  try {
    defined = storageDefinitions(
      (await import(resolve(artifact))) as Record<string, unknown>,
    );
  } catch (error) {
    out.problems.push(
      `the storage module does not load on its own: ${message(error)}`,
    );
    return out;
  }
  if (defined.size === 0)
    out.problems.push('the storage module exports no storage definition');
  const older = new Map<string, Storage>();
  for (const file of retained)
    for (const [version, definition] of storageDefinitions(
      (await import(resolve(file))) as Record<string, unknown>,
    ))
      if (!defined.has(version) && !older.has(version))
        older.set(version, definition);
  // In version order, so the report reads the same every time.
  for (const [version, definition] of [...defined].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    let fingerprint = '';
    await check(`${version}: create`, () => {
      const db = memory(vec);
      create(db, definition);
      fingerprint = db.fingerprint();
    });
    const noRecovery = definition.migrations
      .filter((m) => m.recoveryPoint === false)
      .map((m) => m.from);
    out.versions[version] = {
      fingerprint,
      from: definition.migrations.map((m) => m.from),
      housekeeping: definition.housekeeping.map((t) => t.name),
      ...(noRecovery.length === 0 ? {} : { noRecovery }),
    };
    if (fingerprint === '') continue;
    for (const task of definition.housekeeping)
      await check(
        `${version}: housekeeping ${task.name} runs against the version's schema`,
        () => {
          const db = memory(vec);
          create(db, definition);
          housekeepingStep(db, task, DEFAULT_LIMITS);
        },
      );
    for (const plan of definition.migrations) {
      if (plan.from === UNVERSIONED) {
        out.checks.push({
          check: `${plan.from} -> ${version}: not checked (a database from before storage versions has no create)`,
          ok: true,
        });
        continue;
      }
      const from = defined.get(plan.from) ?? older.get(plan.from);
      if (from === undefined) {
        out.problems.push(
          `${plan.from} -> ${version}: version ${plan.from} is not in this module or in an artifact the environment retains`,
        );
        continue;
      }
      await check(
        `${plan.from} -> ${version}: the migration produces ${version}'s schema`,
        async () => {
          const db = memory(vec);
          create(db, from);
          // A migration in steps runs to its end on an empty database.
          await migrate(db, definition, 'check', DEFAULT_LIMITS, db.pragma);
          const migrated = db.fingerprint();
          if (migrated !== fingerprint)
            throw new Error(
              `the migrated schema (${migrated}) is not the schema ${version}'s create builds (${fingerprint})`,
            );
        },
      );
    }
  }
  return out;
}

/** `inspect` in a fresh Bun process: the artifact must load with nothing else imported. */
export async function inspectIsolated(
  artifact: string,
  retained: string[] = [],
  /** A cell type of the release asks for sqlite-vec (`CellOptions.sqliteVec`). */
  sqliteVec = false,
): Promise<StorageInspection> {
  const vec = sqliteVec ? sqliteVecLibrary() : undefined;
  if (sqliteVec && vec === undefined)
    throw new StorageError([
      'a cell type asks for sqlite-vec, and libcellvec was not found to check its migrations with: build inkibra-cell-sqlite or set CELL_VEC',
    ]);
  const child = Bun.spawn(
    [
      process.execPath,
      import.meta.path,
      '--inspect',
      artifact,
      ...retained.flatMap((file) => ['--with', file]),
      ...(vec === undefined ? [] : ['--vec', vec]),
    ],
    {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new StorageError([
      `the storage module could not be inspected: ${stderr.trim().slice(-500)}`,
    ]);
  return JSON.parse(stdout) as StorageInspection;
}

/** The graph a set of versions makes: for each, the versions it has a migration from. */
export const graphOf = (
  versions: Record<string, { from: string[] }>,
): StorageGraph =>
  Object.fromEntries(
    Object.entries(versions).map(([version, v]) => [version, { from: v.from }]),
  );

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      inspect: { type: 'string' },
      with: { type: 'string', multiple: true },
      vec: { type: 'string' },
    },
  });
  if (values.inspect === undefined)
    throw new Error(
      'usage: bun cli/storage.ts --inspect ARTIFACT [--with RETAINED ...] [--vec LIBCELLVEC]',
    );
  process.stdout.write(
    `${JSON.stringify(await inspect(values.inspect, values.with ?? [], values.vec))}\n`,
  );
  process.exit(0);
}
