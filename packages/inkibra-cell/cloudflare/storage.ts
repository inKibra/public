// `DurableObjectStorage` as an adapter over the native cell context (spike
// 11; spike 8 built it into the runtime). Everything here is application-
// level code over what any cell has:
//
// - SQL (`sql.exec`, its cursor) is `ctx.sqlite`, with Durable Object SQL's
//   value conversions.
// - `transactionSync` is bun:sqlite's transaction on `ctx.sqlite`;
//   `transaction` is `ctx.transaction` (the input gate stays closed while it
//   is open).
// - The alarm (`getAlarm`/`setAlarm`/`deleteAlarm`) is the native named
//   alarm `durable-object`; the adapter's cell hands its firings to the
//   class's `alarm()` (workers.ts).
// - Key-value storage is a table of the cell's own database,
//   `cloudflare_kv`, written on `ctx.sqlite`: part of the event's writes,
//   inside its transaction when one is open. Values are structured-cloned.
//
// The shapes are declared here, structurally, so the adapter does not
// depend on the DAL; `DurableSqliteDriver.fromStorage(state.storage)`
// type-checks because they match.

import type { SQLQueryBindings } from 'bun:sqlite';
import { deserialize, serialize } from 'bun:jsc';
import type { CellContext } from '../cell/cell';
import {
  type CellSqlCursor,
  type CellTransactionHandle,
} from '../cell/sql-storage';
import { durableObjectSql } from './do-sql';

export type {
  CellSqlCursor,
  CellSqlRow,
  CellSqlValue,
  CellTransactionHandle,
} from '../cell/sql-storage';

/** The native alarm a Durable Object's one alarm lives in. */
export const DURABLE_OBJECT_ALARM = 'durable-object';

/** `DurableObjectStorage.list()`'s options. */
export type CellListOptions = {
  start?: string;
  startAfter?: string;
  end?: string;
  prefix?: string;
  reverse?: boolean;
  limit?: number;
};

export type DurableObjectStorageLike = {
  readonly sql: {
    exec(query: string, ...bindings: unknown[]): CellSqlCursor;
    readonly databaseSize: number;
  };
  transactionSync<T>(closure: () => T): T;
  transaction<T>(
    closure: (
      transaction: CellTransactionHandle &
        Omit<DurableObjectStorageLike, 'transaction'>,
    ) => Promise<T>,
  ): Promise<T>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  put<T>(key: string, value: T): Promise<void>;
  put<T>(entries: Record<string, T>): Promise<void>;
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  list<T = unknown>(options?: CellListOptions): Promise<Map<string, T>>;
  /** Everything the object stores: key-value pairs, its alarm and every SQL table. */
  deleteAll(): Promise<void>;
  /** Resolves once earlier writes are durable; the output gate already holds what depends on them. */
  sync(): Promise<void>;
  /** The synchronous key-value API of a SQLite-backed object: the same keys as `get`/`put`. */
  readonly kv: {
    get<T = unknown>(key: string): T | undefined;
    put<T>(key: string, value: T): void;
    delete(key: string): boolean;
    list<T = unknown>(options?: CellListOptions): Iterable<[string, T]>;
  };
};

/** The Durable Object key-value table, an ordinary table of the cell's database. */
export const KV_TABLE = 'cloudflare_kv';
const KV_TABLE_DDL = `CREATE TABLE IF NOT EXISTS ${KV_TABLE} (k TEXT PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID`;

const toBytes = (value: unknown): Uint8Array => {
  const bytes = serialize(value);
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
};
const fromBytes = (value: unknown): unknown =>
  value instanceof Uint8Array
    ? deserialize(value)
    : value === null || value === undefined
      ? undefined
      : value;

export function durableObjectStorage(
  ctx: Pick<CellContext, 'sqlite' | 'transaction' | 'alarms'>,
): DurableObjectStorageLike {
  const { sqlite } = ctx;
  let kvReady = false;
  const kv = () => {
    // (Made inside a transaction, the table may yet be rolled back with it.)
    if (!kvReady || sqlite.inTransaction()) {
      sqlite.run(KV_TABLE_DDL);
      kvReady = !sqlite.inTransaction();
    }
    return sqlite;
  };
  const getOne = (key: string): unknown =>
    fromBytes(
      kv()
        .query<{ v: unknown }>(`SELECT v FROM ${KV_TABLE} WHERE k=?1`)
        .get(key)?.v,
    );
  const putOne = (key: string, value: unknown) => {
    if (value === undefined)
      throw new TypeError('put() called with undefined value.');
    kv()
      .query(
        `INSERT INTO ${KV_TABLE}(k,v) VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=excluded.v`,
      )
      .run(key, toBytes(value));
  };
  const deleteOne = (key: string): boolean => {
    const found =
      kv().query(`SELECT 1 AS found FROM ${KV_TABLE} WHERE k=?1`).get(key) !==
      null;
    if (found) kv().query(`DELETE FROM ${KV_TABLE} WHERE k=?1`).run(key);
    return found;
  };
  // Several keys at once are one atomic write, as on a Durable Object.
  const atomically = <T>(work: () => T): T =>
    sqlite.transaction(work, 'immediate')();
  // A Durable Object's key-value API is generic and unchecked: the caller
  // names the type it stored. These implement its overloads.
  function get<T = unknown>(key: string): Promise<T | undefined>;
  function get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  async function get(keys: string | string[]): Promise<unknown> {
    if (typeof keys === 'string') return getOne(keys);
    const out = new Map<string, unknown>();
    for (const key of keys) {
      const value = getOne(key);
      if (value !== undefined) out.set(key, value);
    }
    return out;
  }
  function put<T>(key: string, value: T): Promise<void>;
  function put<T>(entries: Record<string, T>): Promise<void>;
  async function put(
    keyOrEntries: string | Record<string, unknown>,
    value?: unknown,
  ): Promise<void> {
    if (typeof keyOrEntries === 'string') putOne(keyOrEntries, value);
    else
      atomically(() => {
        for (const [key, entry] of Object.entries(keyOrEntries))
          putOne(key, entry);
      });
  }
  function remove(key: string): Promise<boolean>;
  function remove(keys: string[]): Promise<number>;
  async function remove(keys: string | string[]): Promise<boolean | number> {
    if (typeof keys === 'string') return deleteOne(keys);
    return atomically(() => keys.filter((key) => deleteOne(key)).length);
  }
  function list<T = unknown>(
    options?: CellListOptions,
  ): Promise<Map<string, T>>;
  async function list(
    options: CellListOptions = {},
  ): Promise<Map<string, unknown>> {
    return listNow(options);
  }
  function listNow(options: CellListOptions = {}): Map<string, unknown> {
    const clauses = ['1=1'];
    const bindings: SQLQueryBindings[] = [];
    const bind = (clause: string, value: string) => {
      bindings.push(value);
      clauses.push(clause.replaceAll('?', `?${bindings.length}`));
    };
    if (options.prefix !== undefined)
      bind('substr(k,1,length(?))=?', options.prefix);
    if (options.start !== undefined) bind('k>=?', options.start);
    if (options.startAfter !== undefined) bind('k>?', options.startAfter);
    if (options.end !== undefined) bind('k<?', options.end);
    const limit = options.limit === undefined ? -1 : Math.trunc(options.limit);
    const rows = kv()
      .query<{ k: string; v: unknown }>(
        `SELECT k, v FROM ${KV_TABLE} WHERE ${clauses.join(' AND ')} ORDER BY k ${options.reverse === true ? 'DESC' : 'ASC'} LIMIT ${limit}`,
      )
      .all(...bindings);
    return new Map(rows.map((row) => [row.k, fromBytes(row.v)]));
  }
  const storage: DurableObjectStorageLike = {
    sql: durableObjectSql(ctx),
    async getAlarm() {
      return ctx.alarms.get(DURABLE_OBJECT_ALARM);
    },
    async setAlarm(scheduledTime) {
      ctx.alarms.set(DURABLE_OBJECT_ALARM, scheduledTime);
    },
    async deleteAlarm() {
      ctx.alarms.delete(DURABLE_OBJECT_ALARM);
    },
    get,
    put,
    delete: remove,
    list,
    async deleteAll() {
      atomically(() => {
        ctx.alarms.delete(DURABLE_OBJECT_ALARM);
        // Every application table (its indexes and triggers go with it),
        // view and remaining trigger, as a SQLite-backed Durable Object's
        // deleteAll() removes its SQL storage; the key-value table with
        // them. The runtime's and capture's tables stay, and the record
        // of the client WebSockets the object holds (`cloudflare_sockets`,
        // websockets.ts): deleteAll() does not disconnect a socket on
        // Cloudflare, and a session that ends with deleteAll() and then
        // closes its sockets (the media Worker's does) must still find them.
        const objects = sqlite
          .query<{ type: string; name: string }>(
            "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' " +
              "AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\' " +
              "AND name <> 'cloudflare_sockets' " +
              "AND type IN ('view', 'trigger', 'table') ORDER BY type = 'table'",
          )
          .all();
        for (const { type, name } of objects)
          sqlite.run(
            `DROP ${type.toUpperCase()} IF EXISTS "${name.replaceAll('"', '""')}"`,
          );
      });
      kvReady = false;
    },
    async sync() {},
    kv: {
      get: <T>(key: string) => getOne(key) as T | undefined,
      put: (key, value) => putOne(key, value),
      delete: (key) => deleteOne(key),
      list: <T>(options?: CellListOptions) =>
        listNow(options).entries() as Iterable<[string, T]>,
    },
    // bun:sqlite's transaction() uses BEGIN IMMEDIATE at the top level and a
    // SAVEPOINT when one is already open, which is how a Durable Object nests
    // transactionSync inside transaction().
    transactionSync(closure) {
      return sqlite.transaction(closure, 'immediate')();
    },
    // The closure's `txn` is the storage itself, with `rollback()`, as on Workers.
    transaction: (closure) =>
      ctx.transaction((handle) =>
        closure(
          Object.assign(Object.create(storage) as DurableObjectStorageLike, {
            rollback: () => handle.rollback(),
          }),
        ),
      ),
  };
  return storage;
}
