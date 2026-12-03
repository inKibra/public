// The executor-side SQLite connection the storage handoff spike exercises.
//
// The host owns journaling and checkpoints; this connection only runs SQL.
// bun:sqlite exposes neither SQLite's authorizer nor its transaction state,
// so the trusted shim loads the cellguard extension (guard/cellguard.c) into
// the connection before application code runs. cellguard installs celld's
// authorizer policy and adds cell_txn_state(). See
// the storage handoff spike.

import {
  constants,
  Database,
  type SQLQueryBindings,
  SQLiteError,
} from 'bun:sqlite';

export type ConnectionSettings = {
  busyTimeoutMs: number;
  synchronous: 'NORMAL' | 'FULL';
  /** Path to the cellguard extension; `undefined` opens without a policy (the spike's adversary only). */
  guardPath: string | undefined;
  /**
   * The runtime's secret (spike 8): claims the guarded connection for the
   * shim, so only it can lift the `_cf_` reservation (`RestrictedSqlite.runtime`).
   */
  runtimeToken?: string;
  /**
   * Spike 13: the most MiB the database may grow to (`max_page_count`), set
   * before the guard loads: application code cannot change it after.
   */
  maxMiB?: number;
  /**
   * The cell is being paged in (docs/paging.md): its file has holes, and
   * is read through the pager, which asks the node (on `socket`) for each
   * page it has not seen. Registered before the database is opened.
   */
  pages?: { pagerPath: string; socket: string; pageSize: number };
  /**
   * sqlite-vec (libcellvec), for a cell type that asks for it: loaded
   * before the guard, which allows `vec0` only on a connection that has it.
   */
  vecPath?: string;
};

export type ConnectionState = {
  journalMode: string;
  walAutocheckpoint: number;
  busyTimeoutMs: number;
  synchronous: number;
  sqliteVersion: string;
  guarded: boolean;
};

/** The executor connection: the database, and its settings read back before the guard went in. */
export type CellDatabase = { db: Database; state: ConnectionState };

const one = (db: Database, sql: string): string | number | bigint | null => {
  const value = db.query(sql).values()[0]?.[0];
  return typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
    ? value
    : null;
};

/**
 * The connection the pager (guard/cellpager.c) is loaded through, once for
 * the process: loading makes it the process's file layer, and this
 * connection registers and unregisters the cells that are read through it.
 */
let pagerControl: Database | undefined;

/** The database at `path` is a cell being paged in: its reads ask the node first. */
function registerPaged(
  path: string,
  pages: { pagerPath: string; socket: string; pageSize: number },
) {
  if (pagerControl === undefined) {
    const control = new Database(':memory:');
    control.loadExtension(pages.pagerPath, 'sqlite3_cellpager_init');
    pagerControl = control;
  }
  // A cell that sleeps and wakes in the same process registers again.
  pagerControl.prepare('SELECT cellpager_unregister(?1)').get(path);
  pagerControl
    .prepare('SELECT cellpager_register(?1, ?2, ?3)')
    .get(path, pages.socket, pages.pageSize);
}

/** The cell at `path` is closed: the pager forgets it. A cell that was never paged is not known to it. */
export function unregisterPaged(path: string) {
  pagerControl?.prepare('SELECT cellpager_unregister(?1)').get(path);
}

/** What the pager knows of the cell at `path`, when it is being paged in. */
export function pagedStats(
  path: string,
): { asked: number; present: number; complete: number } | undefined {
  const row = pagerControl
    ?.prepare('SELECT cellpager_stats(?1) AS stats')
    .get(path) as { stats: string | null } | undefined | null;
  return typeof row?.stats === 'string' ? JSON.parse(row.stats) : undefined;
}

/**
 * Opens the cell's database the way the executor shim would: the host has
 * already put it in WAL mode, and this connection never checkpoints. Once
 * the guard is loaded, even the shim cannot run these pragmas again.
 */
export function openCellDatabase(
  path: string,
  settings: ConnectionSettings,
): CellDatabase {
  if (settings.pages !== undefined) registerPaged(path, settings.pages);
  const db = new Database(path, {
    readwrite: true,
    create: false,
    strict: true,
  });
  db.run(`PRAGMA busy_timeout = ${Math.trunc(settings.busyTimeoutMs)}`);
  db.run('PRAGMA wal_autocheckpoint = 0');
  db.run(`PRAGMA synchronous = ${settings.synchronous}`);
  // The host opens first and closes last, so this connection is never the
  // last one to close; persisting the WAL is a second guard against a close
  // deleting a WAL the host has not captured.
  db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1);
  // journal_mode reads the database header, which a partially hydrated
  // (paged) file does not have yet; the spike opens such files on purpose.
  let journalMode: string;
  try {
    journalMode = String(one(db, 'PRAGMA journal_mode'));
  } catch (error) {
    journalMode = `unreadable: ${error instanceof Error ? error.message : String(error)}`;
  }
  const state: ConnectionState = {
    journalMode,
    walAutocheckpoint: Number(one(db, 'PRAGMA wal_autocheckpoint')),
    busyTimeoutMs: Number(one(db, 'PRAGMA busy_timeout')),
    synchronous: Number(one(db, 'PRAGMA synchronous')),
    sqliteVersion: String(one(db, 'SELECT sqlite_version()')),
    guarded: settings.guardPath !== undefined,
  };
  if (settings.maxMiB !== undefined && settings.maxMiB > 0) {
    const pageSize = Number(one(db, 'PRAGMA page_size'));
    db.run(
      `PRAGMA max_page_count = ${Math.max(1, Math.floor((settings.maxMiB * 1024 * 1024) / pageSize))}`,
    );
  }
  if (settings.vecPath !== undefined)
    db.loadExtension(settings.vecPath, 'sqlite3_vec_init');
  if (settings.guardPath !== undefined) {
    db.loadExtension(settings.guardPath, 'sqlite3_cellguard_init');
    if (settings.runtimeToken !== undefined)
      db.prepare('SELECT cellguard_claim(?1)').get(settings.runtimeToken);
  }
  return { db, state };
}

/**
 * The runtime's own SQL on the cell's connection (spike 8): its `_cf_`
 * tables (the alarm, its wake record, Durable Object key-value storage).
 * Statements are prepared outside bun:sqlite's statement cache, so
 * application SQL with the same text never reuses one, and run with the
 * guard's bypass on only while they execute. They still pass the
 * connection's observer, so their writes belong to the invocation that
 * made them, as the application's do.
 */
export type RuntimeSql = {
  run(sql: string): void;
  query<R = Record<string, unknown>>(
    sql: string,
  ): {
    get(...bindings: SQLQueryBindings[]): R | null;
    all(...bindings: SQLQueryBindings[]): R[];
    run(...bindings: SQLQueryBindings[]): void;
  };
};

/** True for the error SQLite raises when the authorizer denies a statement. */
export function isDenied(error: unknown): boolean {
  return (
    error instanceof SQLiteError &&
    (error.code === 'SQLITE_AUTH' ||
      /not authorized|prohibited|authorization denied/.test(error.message))
  );
}

/**
 * What the runtime learns about every statement application code runs on
 * the connection. `before` may throw to refuse the statement; `after` hears
 * whether it changed rows and whether it opened or closed a transaction.
 * The executor shim uses this to attribute writes to the invocation that
 * made them and to keep its input gate closed while a transaction is open.
 */
export type StatementObserver = {
  before(): void;
  /** `transitions`: the transaction opening and closing the statement caused, in order. */
  after(effect: { wrote: boolean; transitions: TransactionTransition[] }): void;
};
export type TransactionTransition = 'opened' | 'closed';

const EXECUTING = new Set(['all', 'get', 'run', 'values']);

/** What application code would receive as `ctx.sqlite`: SQL only, no journaling, checkpoint or extension control. */
export class RestrictedSqlite {
  #observer: StatementObserver | undefined;
  #changes: ReturnType<Database['query']> | undefined;
  /** Transactions this connection has closed (committed or rolled back). */
  #closed = 0;
  /** Whether a transaction was open when the connection was last observed. */
  #wasOpen = false;

  constructor(private readonly db: Database) {}

  /** Installs the runtime's observer (the executor shim's, before application code runs). */
  observe(observer: StatementObserver): void {
    this.#observer = observer;
  }

  #totalChanges(): number {
    this.#changes ??= this.db.query('SELECT total_changes()');
    return Number(this.#changes.values()[0]?.[0] ?? 0);
  }

  /** SQLite's total_changes(): rows this connection has changed. */
  totalChanges(): number {
    return this.#totalChanges();
  }

  /** Whether an explicit transaction is open on the connection. */
  inTransaction(): boolean {
    return this.db.inTransaction;
  }

  /**
   * Notes a transaction that closed since the connection was last observed,
   * so the fingerprint moves at a commit (a commit changes no rows, and
   * total_changes counted the transaction's rows while it was still open).
   */
  #noteTransaction(): TransactionTransition[] {
    const open = this.db.inTransaction;
    const was = this.#wasOpen;
    this.#wasOpen = open;
    if (open === was) return [];
    if (open) return ['opened'];
    this.#closed += 1;
    return ['closed'];
  }

  #execute<T>(work: () => T, sync = false): T {
    const observer = this.#observer;
    if (observer === undefined) {
      try {
        return work();
      } finally {
        this.#noteTransaction();
        if (sync) this.#closed += 1;
      }
    }
    observer.before();
    // A transaction Bun opened for a synchronous `transaction()` is first
    // seen by the first statement inside it.
    const transitions = this.#noteTransaction();
    const changes = this.#totalChanges();
    try {
      return work();
    } finally {
      transitions.push(...this.#noteTransaction());
      // A synchronous transaction opens and closes inside one call.
      if (sync) this.#closed += 1;
      observer.after({ wrote: this.#totalChanges() !== changes, transitions });
    }
  }

  /**
   * The runtime's handle on the reserved `_cf_` tables. `token` is the one
   * the connection was claimed with (`undefined` for an unguarded
   * connection, as in unit tests). Never handed to application code; a
   * wrong token fails at the guard.
   */
  runtime(token: string | undefined): RuntimeSql {
    const db = this.db;
    const toggle =
      token === undefined
        ? undefined
        : db.prepare<unknown, [string, number]>(
            'SELECT cellguard_runtime(?1, ?2)',
          );
    const privileged = <T>(work: () => T): T => {
      if (toggle === undefined || token === undefined) return work();
      toggle.get(token, 1);
      try {
        return work();
      } finally {
        toggle.get(token, 0);
      }
    };
    const statements = new Map<string, ReturnType<Database['prepare']>>();
    const prepared = (sql: string) => {
      let statement = statements.get(sql);
      if (statement === undefined) {
        statement = privileged(() => db.prepare(sql));
        statements.set(sql, statement);
      }
      return statement;
    };
    return {
      run: (sql) => {
        this.#execute(() => privileged(() => db.run(sql)));
      },
      query: <R>(sql: string) => ({
        get: (...bindings: SQLQueryBindings[]) =>
          this.#execute(() =>
            privileged(
              () => (prepared(sql).get(...bindings) as R | null) ?? null,
            ),
          ),
        all: (...bindings: SQLQueryBindings[]) =>
          this.#execute(() =>
            privileged(() => prepared(sql).all(...bindings) as R[]),
          ),
        run: (...bindings: SQLQueryBindings[]) => {
          this.#execute(() => privileged(() => prepared(sql).run(...bindings)));
        },
      }),
    };
  }

  /** Runs statements without parameters; parameterized SQL goes through `query`. */
  run(sql: string) {
    return this.#execute(() => this.db.run(sql));
  }

  /** `R` is the row shape the caller's SQL produces. */
  query<R = unknown>(sql: string) {
    const statement = this.db.query<R, SQLQueryBindings[]>(sql);
    return new Proxy(statement, {
      get: (target, property) => {
        // The statement's own getters (columnNames) read its private fields.
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== 'function' || typeof property !== 'string')
          return value;
        if (EXECUTING.has(property))
          return (...args: unknown[]) =>
            this.#execute(() =>
              (value as (...a: unknown[]) => unknown).apply(target, args),
            );
        if (property === 'iterate')
          return (...args: unknown[]) => {
            const rows = (
              value as (...a: unknown[]) => Iterator<unknown>
            ).apply(target, args);
            const execute = <T>(step: () => T) => this.#execute(step);
            return (function* () {
              for (;;) {
                const next = execute(() => rows.next());
                if (next.done === true) return;
                yield next.value;
              }
            })();
          };
        return (value as (...a: unknown[]) => unknown).bind(target);
      },
    });
  }

  /**
   * Bun's `db.transaction()`. `immediate` begins with `BEGIN IMMEDIATE`
   * (a savepoint when nested, as for the default): the write lock is taken
   * up front, where the busy timeout applies. A deferred transaction that
   * reads and then writes fails with SQLITE_BUSY at once if the host's
   * connection (capture's control tables) committed in between.
   */
  transaction<A extends unknown[], R>(
    fn: (...args: A) => R,
    mode: 'deferred' | 'immediate' = 'deferred',
  ) {
    const transaction = this.db.transaction(fn);
    const run = mode === 'immediate' ? transaction.immediate : transaction;
    return (...args: A): R => this.#execute(() => run(...args), true);
  }

  /**
   * SQLite's transaction state for `main`: 0 none, 1 read, 2 write.
   * Requires the guard.
   */
  txnState(): number {
    return Number(one(this.db, 'SELECT cell_txn_state()'));
  }

  /**
   * celld's `ensure_no_unfinished_write_cursor`: in autocommit mode a write
   * transaction is still open only while a statement that writes (a
   * RETURNING cursor) has not finished, and an output must not be published
   * then. Explicit transactions deliberately permit I/O before commit.
   */
  hasUnfinishedImplicitWrite(): boolean {
    return !this.db.inTransaction && this.txnState() === 2;
  }

  /**
   * celld's `write_position` fingerprint: it moves whenever this connection
   * (total_changes), another connection (data_version) or the schema
   * (schema_version) changed the database. The host skips the capture pass
   * for an output whose fingerprint has not moved since its last pass.
   */
  fingerprint(): number {
    this.#noteTransaction();
    return (
      Number(one(this.db, 'SELECT total_changes()')) +
      Number(one(this.db, 'PRAGMA data_version')) +
      Number(one(this.db, 'PRAGMA schema_version')) +
      this.#closed
    );
  }

  /**
   * What the shim attaches to an output request, or an error when the
   * output must not be published yet (celld's
   * `ensure_no_unfinished_write_cursor`).
   */
  outputTicket(): { fingerprint: number } {
    if (this.hasUnfinishedImplicitWrite()) {
      throw new UnfinishedWriteError();
    }
    return { fingerprint: this.fingerprint() };
  }
}

export class UnfinishedWriteError extends Error {
  constructor() {
    super(
      'cannot publish output with an unfinished SQL write cursor; consume its rows first',
    );
    this.name = 'UnfinishedWriteError';
  }
}
