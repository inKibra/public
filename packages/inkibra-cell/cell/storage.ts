// A cell's storage (docs/cell-migrations.md): its version, how a new cell's
// database is created, the migrations into the version from older ones, and
// its housekeeping.
//
// Storage lives in a module of its own that imports only this file. `cell
// deploy` builds that module into the release's **storage artifact**, which
// the runtime keeps for as long as any cell still needs it, and runs without
// the application: a cell that wakes several releases behind settles each old
// version's housekeeping and runs each migration from the artifacts.
//
//   export const agentsStorage = storage({
//     version: 'agents-v6',
//     create: (db) => db.exec(SCHEMA_V6),
//     migrations: [migration({ from: 'agents-v5', up: (db) => db.exec('ALTER TABLE messages ADD COLUMN model TEXT') })],
//     housekeeping: [fillModel, pruneOldRuns],
//   });
//
// Migrations and housekeeping are local: the database is all they are given.

import { createHash } from 'node:crypto';

/** The cell's database as a migration or a housekeeping step sees it. */
export type StorageDb = {
  /** Runs statements without parameters. Transactions are the runtime's: `BEGIN`, `COMMIT` and the like are refused. */
  exec(sql: string): void;
  query<R = Record<string, unknown>>(
    sql: string,
  ): {
    all(...bindings: StorageBinding[]): R[];
    get(...bindings: StorageBinding[]): R | null;
    run(...bindings: StorageBinding[]): { changes: number };
  };
};

export type StorageBinding =
  string | number | bigint | boolean | null | Uint8Array;

/** How much one step may do before it returns. */
export type Budget = { rows: number; bytes: number; ms: number };

/** A cursor is whatever a step returns to be handed back next time; it is stored as JSON. */
export type Cursor =
  string | number | boolean | null | Cursor[] | { [key: string]: Cursor };

export type HousekeepingContext = {
  budget: Budget;
  cursor: Cursor | undefined;
  now: number;
};
/** `settled`: nothing to do right now. More may appear later, and the task runs again. */
export type HousekeepingResult = { settled: boolean; cursor?: Cursor };

export type Housekeeping = {
  readonly kind: 'housekeeping';
  readonly name: string;
  /** How often it runs while the cell is in use, in ms (default: every 6 hours). */
  readonly everyMs: number;
  step(db: StorageDb, context: HousekeepingContext): HousekeepingResult;
};

export type MigrationContext = { budget: Budget; cursor: Cursor | undefined };
/** Nothing, or `{ done: true }`: the step is finished. `{ done: false, cursor }`: call it again, in a new transaction. */
export type MigrationStepResult =
  undefined | { done: boolean; cursor?: Cursor };
export type MigrationStep = (
  db: StorageDb,
  context: MigrationContext,
) => MigrationStepResult | void;

/** A database that existed before the cell declared any storage version. */
export const UNVERSIONED = 'unversioned';

export type Migration = {
  readonly kind: 'migration';
  /** The version it starts from (`UNVERSIONED` for a database from before storage versions). */
  readonly from: string;
  /** One step per transaction, in order. */
  readonly up: readonly MigrationStep[];
  /** A table rebuild that needs foreign keys off: SQLite ignores the setting inside a transaction, so the runtime sets it around each step. */
  readonly foreignKeys?: 'off';
  /** The longest one step's transaction may run, in ms. */
  readonly timeoutMs?: number;
  /**
   * `false`: no recovery point is taken for this migration (the copy of the
   * cell's database the runtime keeps before it migrates, for `cell
   * restore`). For a migration that only adds, where the copy costs more
   * than it is worth.
   */
  readonly recoveryPoint?: false;
};

export type Storage = {
  readonly kind: 'storage';
  /** The version's id: the developer's. It covers whatever matters to them, the shape of stored JSON included. */
  readonly version: string;
  /** Builds a new cell's database. */
  create(db: StorageDb): void;
  /** How a cell at an older version gets here. The runtime picks the shortest path. */
  readonly migrations: readonly Migration[];
  /** Everything that can happen while the cell serves: conversions, retention, pruning. */
  readonly housekeeping: readonly Housekeeping[];
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class StorageDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageDefinitionError';
  }
}

const DURATION = /^(\d+)(ms|s|m|h|d)$/;
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function durationMs(every: string | number | undefined): number {
  if (every === undefined) return 6 * UNIT_MS.h;
  if (typeof every === 'number') return every;
  const parsed = DURATION.exec(every);
  if (parsed === null)
    throw new StorageDefinitionError(
      `every: '${every}' is not a duration (30s, 10m, 6h, 1d)`,
    );
  return Number(parsed[1]) * UNIT_MS[parsed[2] as keyof typeof UNIT_MS];
}

export function housekeeping(
  name: string,
  definition: { every?: string | number; step: Housekeeping['step'] },
): Housekeeping {
  if (!NAME.test(name))
    throw new StorageDefinitionError(
      `housekeeping name '${name}': letters, digits, '.', '_' and '-', at most 64`,
    );
  const everyMs = durationMs(definition.every);
  if (!(everyMs > 0))
    throw new StorageDefinitionError(
      `housekeeping ${name}: every must be positive`,
    );
  return { kind: 'housekeeping', name, everyMs, step: definition.step };
}

export function migration(definition: {
  from: string;
  up: MigrationStep | readonly MigrationStep[];
  foreignKeys?: 'off';
  timeoutMs?: number;
  recoveryPoint?: false;
}): Migration {
  if (!NAME.test(definition.from))
    throw new StorageDefinitionError(
      `migration from '${definition.from}': not a storage version`,
    );
  const up =
    typeof definition.up === 'function' ? [definition.up] : [...definition.up];
  if (up.length === 0)
    throw new StorageDefinitionError(
      `migration from ${definition.from}: no steps`,
    );
  return {
    kind: 'migration',
    from: definition.from,
    up,
    ...(definition.foreignKeys === undefined
      ? {}
      : { foreignKeys: definition.foreignKeys }),
    ...(definition.timeoutMs === undefined
      ? {}
      : { timeoutMs: definition.timeoutMs }),
    ...(definition.recoveryPoint === false
      ? { recoveryPoint: false as const }
      : {}),
  };
}

export function storage(definition: {
  version: string;
  create(db: StorageDb): void;
  migrations?: readonly Migration[];
  housekeeping?: readonly Housekeeping[];
}): Storage {
  if (!NAME.test(definition.version) || definition.version === UNVERSIONED)
    throw new StorageDefinitionError(
      `storage version '${definition.version}': letters, digits, '.', '_' and '-', at most 64`,
    );
  const migrations = [...(definition.migrations ?? [])];
  const from = new Set<string>();
  for (const m of migrations) {
    if (m.from === definition.version)
      throw new StorageDefinitionError(
        `storage ${definition.version}: a migration from itself`,
      );
    if (from.has(m.from))
      throw new StorageDefinitionError(
        `storage ${definition.version}: two migrations from ${m.from}`,
      );
    from.add(m.from);
  }
  const tasks = [...(definition.housekeeping ?? [])];
  const names = new Set<string>();
  for (const task of tasks) {
    if (names.has(task.name))
      throw new StorageDefinitionError(
        `storage ${definition.version}: two housekeeping tasks named ${task.name}`,
      );
    names.add(task.name);
  }
  return {
    kind: 'storage',
    version: definition.version,
    create: definition.create,
    migrations,
    housekeeping: tasks,
  };
}

/** A version id from whatever defines the version: schema text, JSON schemas, a number. */
export function storageVersion(name: string, ...parts: unknown[]): string {
  const hash = createHash('sha256');
  for (const part of parts)
    hash
      .update(typeof part === 'string' ? part : JSON.stringify(part))
      .update('\u0000');
  return `${name}-${hash.digest('hex').slice(0, 12)}`;
}

/** The storage definitions a module exports (a storage artifact's contents), by version. */
export function storageDefinitions(
  module: Record<string, unknown>,
): Map<string, Storage> {
  const found = new Map<string, Storage>();
  const add = (value: unknown) => {
    if (
      typeof value !== 'object' ||
      value === null ||
      (value as { kind?: unknown }).kind !== 'storage'
    )
      return;
    const definition = value as Storage;
    const existing = found.get(definition.version);
    if (existing !== undefined && existing !== definition)
      throw new StorageDefinitionError(
        `two storage definitions with version ${definition.version}`,
      );
    found.set(definition.version, definition);
  };
  for (const value of Object.values(module)) {
    if (Array.isArray(value)) value.forEach(add);
    else add(value);
  }
  return found;
}
