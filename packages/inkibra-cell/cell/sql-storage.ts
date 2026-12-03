// The SQL surface the DAL's SQLite driver takes (`DurableSqliteStorage`),
// over a native cell's own connection (spike 11): `exec` with a cursor,
// `transactionSync` (bun:sqlite's transaction, BEGIN IMMEDIATE or a
// savepoint when nested) and `transaction` (`ctx.transaction`: the input
// gate stays closed while it is open). Values convert as Durable Object SQL
// converts them (ArrayBuffer for BLOBs), so code written against that
// surface runs unchanged; the Cloudflare adapter's `state.storage` is this
// plus its key-value table and alarm.
//
//   const driver = DurableSqliteDriver.fromStorage(cellSqlStorage(ctx), logger);

import type { SQLQueryBindings } from 'bun:sqlite';
import type { CellContext } from './cell';

/** Durable Object SQL's value type (`SqlStorageValue`). */
export type CellSqlValue = ArrayBuffer | string | number | null;
export type CellSqlRow = Record<string, CellSqlValue>;

export type CellSqlCursor = {
  [Symbol.iterator](): IterableIterator<CellSqlRow>;
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly columnNames: string[];
  toArray(): CellSqlRow[];
  one(): CellSqlRow;
  raw(): IterableIterator<CellSqlValue[]>;
  next(): IteratorResult<CellSqlRow>;
};
export type CellTransactionHandle = { rollback(): void };

/** bun:sqlite returns BLOBs as Uint8Array; Durable Object SQL returns ArrayBuffer. */
function toStorageValue(value: unknown): CellSqlValue {
  if (value instanceof Uint8Array)
    return value.buffer.slice(
      value.byteOffset,
      value.byteOffset + value.byteLength,
    ) as ArrayBuffer;
  if (value === null || typeof value === 'string' || typeof value === 'number')
    return value;
  if (typeof value === 'bigint') return Number(value);
  throw new TypeError(
    `bun:sqlite returned an unsupported value: ${typeof value}`,
  );
}

/** Durable Object SQL accepts ArrayBuffer and booleans; bun:sqlite wants typed arrays and integers. */
function toBinding(value: unknown): SQLQueryBindings {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === undefined) return null;
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    ArrayBuffer.isView(value)
  )
    return value as SQLQueryBindings;
  throw new TypeError(`cannot bind a ${typeof value} to SQLite`);
}

class Cursor implements CellSqlCursor {
  readonly #rows: CellSqlRow[];
  readonly columnNames: string[];
  readonly rowsWritten: number;
  #next = 0;
  constructor(rows: CellSqlRow[], columnNames: string[], rowsWritten: number) {
    this.#rows = rows;
    this.columnNames = columnNames;
    this.rowsWritten = rowsWritten;
  }
  toArray(): CellSqlRow[] {
    const rest = this.#rows.slice(this.#next);
    this.#next = this.#rows.length;
    return rest;
  }
  one(): CellSqlRow {
    const rest = this.toArray();
    const [row] = rest;
    if (rest.length !== 1 || row === undefined)
      throw new Error(
        rest.length === 0
          ? 'Expected exactly one result from SQL query, but got no results.'
          : 'Expected exactly one result from SQL query, but got multiple results.',
      );
    return row;
  }
  *raw(): IterableIterator<CellSqlValue[]> {
    for (const row of this.toArray())
      yield this.columnNames.map((name) => row[name] ?? null);
  }
  next(): IteratorResult<CellSqlRow> {
    const row = this.#rows[this.#next];
    if (row === undefined) return { done: true, value: undefined };
    this.#next += 1;
    return { done: false, value: row };
  }
  /**
   * bun:sqlite does not expose SQLite's scan counters; the rows a statement
   * returned stand in for the rows it read. The DAL's read budget therefore
   * charges returned rows here, scanned rows on a Durable Object.
   */
  get rowsRead(): number {
    return this.#rows.length;
  }
  [Symbol.iterator](): IterableIterator<CellSqlRow> {
    return this.toArray()[Symbol.iterator]();
  }
}

/** `exec` and its cursor over `ctx.sqlite`. */
export function sqlStorage(ctx: Pick<CellContext, 'sqlite'>) {
  const { sqlite } = ctx;
  return {
    /** The database's size in bytes (Durable Object SQL's `databaseSize`): its pages. */
    get databaseSize(): number {
      const pages =
        sqlite
          .query<{ n: number }>('SELECT page_count AS n FROM pragma_page_count')
          .get()?.n ?? 0;
      const size =
        sqlite
          .query<{ n: number }>('SELECT page_size AS n FROM pragma_page_size')
          .get()?.n ?? 0;
      return pages * size;
    },
    exec(query: string, ...bindings: unknown[]): CellSqlCursor {
      const statement = sqlite.query<Record<string, unknown>>(query);
      const before = sqlite.totalChanges();
      const rows = statement.all(...bindings.map(toBinding));
      return new Cursor(
        rows.map((row) => {
          const out: CellSqlRow = {};
          for (const [key, value] of Object.entries(row))
            out[key] = toStorageValue(value);
          return out;
        }),
        statement.columnNames,
        sqlite.totalChanges() - before,
      );
    },
  };
}

export type CellSqlStorage = {
  readonly sql: {
    exec(query: string, ...bindings: unknown[]): CellSqlCursor;
    readonly databaseSize: number;
  };
  transactionSync<T>(closure: () => T): T;
  transaction<T>(
    closure: (transaction: CellTransactionHandle) => Promise<T>,
  ): Promise<T>;
};

/** The DAL's `DurableSqliteStorage` over a native cell's context. */
export function cellSqlStorage(
  ctx: Pick<CellContext, 'sqlite' | 'transaction'>,
): CellSqlStorage {
  return {
    sql: sqlStorage(ctx),
    transactionSync: (closure) =>
      ctx.sqlite.transaction(closure, 'immediate')(),
    transaction: (closure) => ctx.transaction(closure),
  };
}
