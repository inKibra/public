// Cloudflare D1 on a fleet (docs/environments.md, "D1, KV and Queues"). A
// database is one cell: its SQLite file is the cell's, so it is owned by
// one node at a time, replicated, checkpointed and restored as any cell
// is, and a write is acknowledged only once it is durable. A Worker's
// `env.DB` is the client; each call is a call to the database's cell.
//
// The design, the request modes, the result's `meta`, the limits and every
// error family follow celld's own D1 (its `d1_run` and its client, from
// workerd's `d1-api.ts`). What differs: this engine runs on Bun's SQLite,
// which does not report where a statement's text ends or how many rows it
// read, so statements are split here (`splitStatements`) and `rows_read`
// is the rows returned.

import { cell, type CellContext, type CellOptions } from '../cell/cell';
import { sqlStorage } from '../cell/sql-storage';

/** The cell type every D1 database is a cell of (its key is the database's name). */
export const D1_CELL = 'd1';

/** Rows one result set can carry across the binding. */
export const D1_MAX_ROWS = 100_000;
/** Bytes one request's results can carry across the binding. */
export const D1_MAX_RESULT_BYTES = 32 * 1024 * 1024;

type Wire = string | number | null | number[];
export type D1Statement = { sql: string; params?: unknown[]; first?: boolean };
export type D1Meta = {
  duration: number;
  rows_read: number;
  rows_written: number;
  last_row_id: number;
  changes: number;
  changed_db: boolean;
  size_after: number;
  served_by: string;
  served_by_region: string;
  served_by_primary: boolean;
};
export type D1Result = { columns: string[]; rows: Wire[][]; meta: D1Meta };
export type D1Exec = {
  count: number;
  duration: number;
  results: { columns: string[]; rows: Wire[][] }[];
};

/** A refusal: `family` is the prefix applications match on. */
export class D1Failure extends Error {
  constructor(
    readonly family: 'D1_ERROR' | 'D1_TYPE_ERROR' | 'D1_EXEC_ERROR',
    readonly detail: string,
  ) {
    super(`${family}: ${detail}`);
  }
}
const D1_INCOMPLETE =
  'the SQL ends in an incomplete statement, which did not run: terminate the last statement with a semicolon, or close an open quote';

/**
 * The statements of `sql`, in order. SQLite's own rules for where text is
 * not SQL (strings, quoted names, comments) and for a trigger's body, whose
 * statements end in semicolons too. `incomplete`: the text ends inside a
 * string, a quoted name or a comment.
 */
export function splitStatements(sql: string): {
  statements: string[];
  incomplete: boolean;
} {
  const statements: string[] = [];
  let start = 0;
  let at = 0;
  let open: string | null = null;
  // The statement so far, without what is not SQL: to see what it begins and ends with.
  let code = '';
  const flush = (end: number) => {
    if (code.trim() !== '') statements.push(sql.slice(start, end).trim());
    start = end;
    code = '';
  };
  while (at < sql.length) {
    const char = sql[at] as string;
    const next = sql[at + 1];
    if (open !== null) {
      if (open === '--') {
        if (char === '\n') open = null;
      } else if (open === '/*') {
        if (char === '*' && next === '/') {
          open = null;
          at += 1;
        }
      } else if (char === open) {
        // A doubled quote is the quote itself.
        if (next === open && open !== ']') at += 1;
        else open = null;
      }
      at += 1;
      continue;
    }
    if (char === '-' && next === '-') open = '--';
    else if (char === '/' && next === '*') open = '/*';
    else if (char === "'" || char === '"' || char === '`') open = char;
    else if (char === '[') open = ']';
    else if (char === ';') {
      const trigger = /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(
        code,
      );
      if (!trigger || /\bEND\s*$/i.test(code)) {
        flush(at + 1);
        at += 1;
        continue;
      }
      code += char;
    } else code += char;
    if (open !== null && open !== '--' && open !== '/*') code += ' x ';
    at += open === '--' || open === '/*' ? 2 : 1;
  }
  const incomplete = open !== null && open !== '--';
  if (!incomplete) flush(sql.length);
  return { statements, incomplete };
}

type Sqlite = CellContext['sqlite'];
type Engine = { sqlite: Sqlite; size(): number };

const bind = (value: unknown): string | number | null | Uint8Array => {
  if (value === null || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (
    Array.isArray(value) &&
    value.every((byte) => typeof byte === 'number' && byte >= 0 && byte < 256)
  )
    return Uint8Array.from(value as number[]);
  throw new D1Failure(
    'D1_TYPE_ERROR',
    `Type '${typeof value}' not supported for value '${String(value)}'`,
  );
};

const wire = (value: unknown): Wire => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Uint8Array) return Array.from(value);
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  return String(value);
};
const weight = (value: Wire): number =>
  value === null
    ? 4
    : typeof value === 'number'
      ? 8
      : typeof value === 'string'
        ? value.length + 2
        : value.length * 4;

const failure = (family: D1Failure['family'], error: unknown): D1Failure =>
  error instanceof D1Failure
    ? error
    : new D1Failure(
        family,
        error instanceof Error ? error.message : String(error),
      );

const counters = (sqlite: Sqlite) => {
  const [row] = sqlite
    .query(
      'SELECT total_changes() AS total, last_insert_rowid() AS last, changes() AS changed',
    )
    .values() as [number, number | bigint, number][];
  return {
    total: Number(row?.[0] ?? 0),
    last: Number(row?.[1] ?? 0),
    changed: Number(row?.[2] ?? 0),
  };
};

/** One statement with its binds: its rows and the `meta` of that execution. */
function prepared(
  engine: Engine,
  statement: D1Statement,
  keep: number,
  budget: { bytes: number },
  family: D1Failure['family'],
): D1Result {
  const started = performance.now();
  const { statements, incomplete } = splitStatements(statement.sql);
  if (incomplete) throw new D1Failure(family, D1_INCOMPLETE);
  if (statements.length !== 1)
    throw new D1Failure(
      family,
      statements.length === 0
        ? 'the SQL has no statement'
        : 'a prepared statement is one statement; use batch() or exec() for several',
    );
  const params = (statement.params ?? []).map(bind);
  const before = counters(engine.sqlite);
  const sizeBefore = engine.size();
  let columns: string[];
  let all: unknown[][];
  try {
    const query = engine.sqlite.query(statements[0] as string);
    all = (query.values(...params) as unknown[][] | null) ?? [];
    columns = [...query.columnNames];
  } catch (error) {
    throw failure(family, error);
  }
  if (all.length > D1_MAX_ROWS && keep > 1)
    throw new D1Failure(
      family,
      `the result has more than ${D1_MAX_ROWS} rows: narrow the query, or page it with LIMIT`,
    );
  const rows: Wire[][] = [];
  for (const row of all.slice(0, keep)) {
    const shaped = row.map(wire);
    budget.bytes -= shaped.reduce<number>(
      (sum, value) => sum + weight(value),
      0,
    );
    if (budget.bytes < 0)
      throw new D1Failure(
        family,
        `the result is larger than ${D1_MAX_RESULT_BYTES} bytes: narrow the query, or page it with LIMIT`,
      );
    rows.push(shaped);
  }
  const after = counters(engine.sqlite);
  // Every row written, a trigger's too; `changes` is the statement's own, as SQLite counts it.
  const written = after.total - before.total;
  const changes = written === 0 ? 0 : after.changed;
  const size = engine.size();
  return {
    columns,
    rows,
    meta: {
      duration: performance.now() - started,
      rows_read: all.length,
      rows_written: written,
      last_row_id: after.last,
      changes,
      // (A statement that changed no row but the database's pages changed its schema.)
      changed_db: written > 0 || size !== sizeBefore,
      size_after: size,
      served_by: 'inkibra-cell',
      served_by_region: '',
      served_by_primary: true,
    },
  };
}

/** Several statements without binds, in one transaction: how many ran (and their rows, when asked). */
function statementsOf(
  engine: Engine,
  sql: string,
  rows: boolean,
  family: D1Failure['family'],
): { count: number; results: D1Exec['results'] } {
  const { statements, incomplete } = splitStatements(sql);
  const results: D1Exec['results'] = [];
  const budget = { bytes: D1_MAX_RESULT_BYTES };
  for (const statement of statements) {
    const ran = prepared(
      engine,
      { sql: statement },
      rows ? D1_MAX_ROWS : 0,
      budget,
      family,
    );
    if (rows && ran.columns.length > 0)
      results.push({ columns: ran.columns, rows: ran.rows });
  }
  // Loud on purpose: the statements before the tail have run (and roll back with it).
  if (incomplete) throw new D1Failure(family, D1_INCOMPLETE);
  return { count: statements.length, results };
}

const transaction = <T>(
  engine: Engine,
  family: D1Failure['family'],
  what: string,
  work: () => T,
): T => {
  if (engine.sqlite.inTransaction())
    throw new D1Failure(
      family,
      `${what} cannot start inside an open transaction`,
    );
  try {
    return engine.sqlite.transaction(work, 'immediate')();
  } catch (error) {
    throw failure(family, error);
  }
};

/** The engine: every D1 operation, on one cell's database. */
export function d1Engine(engine: Engine) {
  return {
    /** `prepare(sql).bind(...)`: each statement on its own. */
    query: (statements: D1Statement[]): D1Result[] =>
      statements.map((statement) =>
        prepared(
          engine,
          statement,
          statement.first === true ? 1 : D1_MAX_ROWS,
          { bytes: D1_MAX_RESULT_BYTES },
          'D1_ERROR',
        ),
      ),
    /** `batch(statements)`: all of them in one transaction, or none. */
    batch(statements: D1Statement[]): D1Result[] {
      const budget = { bytes: D1_MAX_RESULT_BYTES };
      return transaction(engine, 'D1_ERROR', 'batch', () =>
        statements.map((statement) =>
          prepared(engine, statement, D1_MAX_ROWS, budget, 'D1_ERROR'),
        ),
      );
    },
    /** `exec(sql)`: several statements, no binds, one transaction. */
    exec(sql: string, rows = false): D1Exec {
      const started = performance.now();
      const ran = transaction(engine, 'D1_EXEC_ERROR', 'exec', () =>
        statementsOf(engine, sql, rows, 'D1_EXEC_ERROR'),
      );
      return { ...ran, duration: performance.now() - started };
    },
    /** One migration file and its bookkeeping row, in one transaction. */
    migrate(
      name: string,
      sql: string,
      table = 'd1_migrations',
    ): { count: number; duration: number } {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table))
        throw new D1Failure(
          'D1_ERROR',
          `migrations_table ${JSON.stringify(table)} is not a plain identifier`,
        );
      const started = performance.now();
      const count = transaction(engine, 'D1_ERROR', 'a migration', () => {
        const ran = statementsOf(engine, sql, false, 'D1_ERROR');
        engine.sqlite.run(
          `CREATE TABLE IF NOT EXISTS "${table}" (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
        );
        engine.sqlite
          .query(`INSERT INTO "${table}" (name) VALUES (?1)`)
          .run(name);
        return ran.count;
      });
      return { count, duration: performance.now() - started };
    },
    /** The migrations recorded as applied, in order. */
    applied(table = 'd1_migrations'): string[] {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table))
        throw new D1Failure(
          'D1_ERROR',
          `migrations_table ${JSON.stringify(table)} is not a plain identifier`,
        );
      const exists =
        engine.sqlite
          .query(
            "SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND name = ?1",
          )
          .get(table) !== null;
      return exists
        ? (
            engine.sqlite
              .query(`SELECT name FROM "${table}" ORDER BY id`)
              .values() as [string][]
          ).map(([name]) => name)
        : [];
    },
  };
}

/** A database cell's methods (the cell's key is the database's name). */
export function d1Cell(ctx: Pick<CellContext, 'sqlite'>) {
  const storage = sqlStorage(ctx);
  const engine = d1Engine({
    sqlite: ctx.sqlite,
    size: () => storage.databaseSize,
  });
  // A refusal crosses the call as its text: the client rebuilds the error.
  const answer = <T>(
    work: () => T,
  ): { ok: T } | { error: { family: string; message: string } } => {
    try {
      return { ok: work() };
    } catch (error) {
      const refused = failure('D1_ERROR', error);
      return { error: { family: refused.family, message: refused.detail } };
    }
  };
  return {
    d1Query: (statements: D1Statement[]) =>
      answer(() => engine.query(statements)),
    d1Batch: (statements: D1Statement[]) =>
      answer(() => engine.batch(statements)),
    d1Exec: (sql: string, rows?: boolean) =>
      answer(() => engine.exec(sql, rows === true)),
    d1Migrate: (name: string, sql: string, table?: string) =>
      answer(() => engine.migrate(name, sql, table)),
    d1Applied: (table?: string) => answer(() => engine.applied(table)),
  };
}
export type D1CellMethods = ReturnType<typeof d1Cell>;

/** The deployment's D1 databases: registered by `worker()` for a `d1` binding of its own. */
export function d1DatabaseCell(options: Omit<CellOptions, 'id'> = {}) {
  return cell<D1CellMethods>((ctx) => d1Cell(ctx), {
    ...options,
    // The migration record is the operator's (`cell d1 migrations`): a
    // Worker bound to the database runs SQL, and does not rewrite which
    // migrations count as applied.
    restricted: {
      d1Migrate: ['ingress'],
      d1Applied: ['ingress'],
      ...options.restricted,
    },
    id: D1_CELL,
  });
}

// ---- the client: `env.DB` ------------------------------------------------------

type Stub = {
  [K in keyof D1CellMethods]: (
    ...args: Parameters<D1CellMethods[K]>
  ) => Promise<ReturnType<D1CellMethods[K]>>;
};

const d1Error = (family: string, message: string): Error =>
  Object.assign(new Error(`${family}: ${message}`), {
    cause: new Error(message),
  });
const unwrap = async <T>(
  call: Promise<{ ok: T } | { error: { family: string; message: string } }>,
): Promise<T> => {
  let answer: { ok: T } | { error: { family: string; message: string } };
  try {
    answer = await call;
  } catch (error) {
    // The call itself failed (the cell could not be reached).
    throw d1Error(
      'D1_ERROR',
      error instanceof Error ? error.message : String(error),
    );
  }
  if ('error' in answer)
    throw d1Error(answer.error.family, answer.error.message);
  return answer.ok;
};

/** Validated once, at the public boundary: byte-shaped values become byte arrays, anything else unsupported throws. */
const bindValue = (value: unknown): unknown => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' || value === null) return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'object') {
    if (
      Array.isArray(value) &&
      value.every((byte) => typeof byte === 'number' && byte >= 0 && byte < 256)
    )
      return value;
    if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
    // A typed view binds its element values, each truncated to a byte (as workerd's D1 does).
    if (ArrayBuffer.isView(value))
      return Array.from(Uint8Array.from(value as unknown as ArrayLike<number>));
  }
  throw d1Error(
    'D1_TYPE_ERROR',
    `Type '${typeof value}' not supported for value '${String(value)}'`,
  );
};

// `fromEntries`, not assignment: a column named `__proto__` is a column.
const shape = (columns: string[], row: Wire[]) =>
  Object.fromEntries(row.map((value, index) => [columns[index], value]));
const publicResult = (result: D1Result) => ({
  success: true as const,
  meta: result.meta,
  results: result.rows.map((row) => shape(result.columns, row)),
});

type Source = { query(statements: D1Statement[]): Promise<D1Result[]> };

class D1PreparedStatement {
  readonly #source: Source;
  constructor(
    source: Source,
    readonly sql: string,
    readonly params: unknown[],
  ) {
    this.#source = source;
  }
  bind(...values: unknown[]): D1PreparedStatement {
    return new D1PreparedStatement(
      this.#source,
      this.sql,
      values.map(bindValue),
    );
  }
  async #run(first?: boolean): Promise<D1Result> {
    const [result] = await this.#source.query([
      {
        sql: this.sql,
        params: this.params,
        ...(first === true ? { first } : {}),
      },
    ]);
    return result as D1Result;
  }
  async all() {
    return publicResult(await this.#run());
  }
  run() {
    return this.all();
  }
  async first(column?: string): Promise<unknown> {
    const result = await this.#run(true);
    if (result.rows.length === 0) return null;
    const row = shape(result.columns, result.rows[0] as Wire[]);
    if (column === undefined) return row;
    if (row[column] === undefined)
      throw d1Error('D1_COLUMN_NOTFOUND', `Column not found (${column})`);
    return row[column];
  }
  async raw(options?: { columnNames?: boolean }): Promise<unknown[]> {
    const result = await this.#run();
    return options?.columnNames === true
      ? [result.columns, ...result.rows]
      : result.rows;
  }
}

/** One writer and no replicas: every completed query satisfies every earlier session constraint. */
const PRIMARY_BOOKMARK = 'inkibra-cell:primary';

/** `env.DB`, over the database's cell. Named so SDKs that sniff a binding by its constructor's name recognise it. */
export class D1Database {
  readonly #stub: () => Stub;
  constructor(stub: () => Stub) {
    this.#stub = stub;
  }
  #query = (statements: D1Statement[]) =>
    unwrap(this.#stub().d1Query(statements));
  prepare(sql: string): D1PreparedStatement {
    return new D1PreparedStatement({ query: this.#query }, String(sql), []);
  }
  async batch(statements: D1PreparedStatement[]) {
    return (
      await unwrap(
        this.#stub().d1Batch(
          statements.map((statement) => ({
            sql: statement.sql,
            params: statement.params,
          })),
        ),
      )
    ).map(publicResult);
  }
  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const { count, duration } = await unwrap(this.#stub().d1Exec(String(sql)));
    return { count, duration };
  }
  withSession(constraintOrBookmark?: string | null) {
    const value =
      constraintOrBookmark == null
        ? 'first-unconstrained'
        : String(constraintOrBookmark).trim();
    if (value === '')
      throw new Error('D1_SESSION_ERROR: invalid bookmark or constraint');
    let bookmark: string | null =
      value === 'first-primary' || value === 'first-unconstrained'
        ? null
        : value;
    const advance = <T>(result: T): T => {
      bookmark = PRIMARY_BOOKMARK;
      return result;
    };
    return {
      prepare: (sql: string) =>
        new D1PreparedStatement(
          {
            query: async (statements) => advance(await this.#query(statements)),
          },
          String(sql),
          [],
        ),
      batch: async (statements: D1PreparedStatement[]) =>
        advance(await this.batch(statements)),
      getBookmark: () => bookmark,
    };
  }
  async dump(): Promise<never> {
    throw d1Error(
      'D1_ERROR',
      "dump() is not available on a fleet: the database is a cell's SQLite file in your own bucket (cell export)",
    );
  }
}
