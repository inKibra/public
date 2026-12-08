/// <reference types="@cloudflare/workers-types" />

// A Durable Object's whole storage as data, to move it to another runtime
// that speaks the same Storage API (Cloudflare to inKibra Cell): its
// key-value entries, its SQL tables (their definitions and rows), the
// indexes, triggers and views over them, and its alarm.
//
// Read and written in parts, so a large object never holds its whole storage
// in memory at once (a Durable Object's isolate has 128 MB): its outline
// (tables, indexes, alarm), then its rows a page at a time, then its
// key-value entries a page at a time; loaded in the same parts. The
// runtimes' own tables stay out: SQLite's (`sqlite_*`), Cloudflare's
// (`_cf_*`, its key-value table among them) and Cell's (`cloudflare_kv`,
// `cloudflare_sockets`, `_litestream_*`). Values keep
// their types through JSON: a key-value entry's structured-clone value and a
// SQL cell's blob, big integer or non-finite number are tagged.

/** A value in a dump: JSON, with what JSON cannot carry tagged. */
export type DumpedValue =
  | null
  | boolean
  | number
  | string
  | DumpedValue[]
  | { readonly [key: string]: DumpedValue };

/** A table in an outline: what it is, without its rows. */
export type DumpedTableOutline = {
  readonly name: string;
  /** Its `CREATE TABLE` (or `CREATE VIRTUAL TABLE`) statement, as SQLite keeps it. */
  readonly sql: string;
  /** The columns of its rows; `$rowid` first where the table has rowids, so they move too. */
  readonly columns: readonly string[];
  readonly count: number;
};

/** An object's storage without its rows and entries, which follow in pages. */
export type StorageOutline = {
  readonly version: 2;
  /** The object's id where it was read, and its name when it knew it. */
  readonly objectId: string;
  readonly name?: string;
  readonly tables: readonly DumpedTableOutline[];
  /** Indexes, triggers and views, made after the tables are filled. */
  readonly schema: readonly string[];
  /** When the alarm is set for (ms since the epoch), or null. */
  readonly alarm: number | null;
};

/** Rows of one table, in its order; `next` continues after them (null: the last page). */
export type DumpedRowsPage = {
  readonly rows: readonly (readonly DumpedValue[])[];
  readonly next: string | null;
};

/** Key-value entries in key order; `next` continues after them (null: the last page). */
export type DumpedEntriesPage = {
  readonly entries: readonly (readonly [string, DumpedValue])[];
  readonly next: string | null;
};

const TAG = '$dump';
type Tagged =
  | { [TAG]: 'undefined' }
  | { [TAG]: 'bigint'; value: string }
  | { [TAG]: 'number'; value: 'NaN' | 'Infinity' | '-Infinity' }
  | { [TAG]: 'date'; value: number }
  | { [TAG]: 'bytes'; type: string; value: string }
  | { [TAG]: 'map'; value: DumpedValue[] }
  | { [TAG]: 'set'; value: DumpedValue[] }
  | { [TAG]: 'regexp'; source: string; flags: string }
  | { [TAG]: 'object'; value: { readonly [key: string]: DumpedValue } };

const base64 = (bytes: Uint8Array): string => {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000)
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};
const fromBase64 = (text: string): Uint8Array => {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let at = 0; at < raw.length; at++) bytes[at] = raw.charCodeAt(at);
  return bytes;
};

const VIEWS: Record<string, new (buffer: ArrayBuffer) => ArrayBufferView> = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  DataView,
};

/** A structured-clone value (or a SQL cell) as dump data. */
export function encodeValue(value: unknown): DumpedValue {
  if (value === null) return null;
  if (value === undefined) return { [TAG]: 'undefined' } satisfies Tagged;
  if (typeof value === 'bigint')
    return { [TAG]: 'bigint', value: value.toString() } satisfies Tagged;
  if (typeof value === 'number')
    return Number.isFinite(value)
      ? value
      : ({
          [TAG]: 'number',
          value: Number.isNaN(value)
            ? 'NaN'
            : value > 0
              ? 'Infinity'
              : '-Infinity',
        } satisfies Tagged);
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (value instanceof Date)
    return { [TAG]: 'date', value: value.getTime() } satisfies Tagged;
  if (value instanceof ArrayBuffer)
    return {
      [TAG]: 'bytes',
      type: 'ArrayBuffer',
      value: base64(new Uint8Array(value)),
    } satisfies Tagged;
  if (ArrayBuffer.isView(value))
    return {
      [TAG]: 'bytes',
      type: value.constructor.name,
      value: base64(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      ),
    } satisfies Tagged;
  if (value instanceof Map)
    return {
      [TAG]: 'map',
      value: [...value].map(([key, item]) => [
        encodeValue(key),
        encodeValue(item),
      ]),
    } satisfies Tagged;
  if (value instanceof Set)
    return {
      [TAG]: 'set',
      value: [...value].map(encodeValue),
    } satisfies Tagged;
  if (value instanceof RegExp)
    return {
      [TAG]: 'regexp',
      source: value.source,
      flags: value.flags,
    } satisfies Tagged;
  if (Array.isArray(value)) return value.map(encodeValue);
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(
      ([key, item]) => [key, encodeValue(item)] as const,
    );
    const encoded = Object.fromEntries(entries);
    // An object that has the tag's key is itself wrapped.
    return TAG in encoded
      ? ({ [TAG]: 'object', value: encoded } satisfies Tagged)
      : encoded;
  }
  throw new TypeError(`a ${typeof value} value is not stored data`);
}

const isTagged = (value: object): value is Tagged =>
  TAG in value && typeof (value as Record<string, unknown>)[TAG] === 'string';

/** Dump data back to the value it was. */
export function decodeValue(value: DumpedValue): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decodeValue);
  if (!isTagged(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, decodeValue(item)]),
    );
  switch (value[TAG]) {
    case 'undefined':
      return undefined;
    case 'bigint':
      return BigInt(value.value);
    case 'number':
      return Number(value.value);
    case 'date':
      return new Date(value.value);
    case 'bytes': {
      const bytes = fromBase64(value.value);
      if (value.type === 'ArrayBuffer') return bytes.buffer;
      const View = VIEWS[value.type];
      if (View === undefined)
        throw new TypeError(`unknown binary type ${value.type}`);
      return new View(bytes.buffer as ArrayBuffer);
    }
    case 'map':
      return new Map(
        value.value.map((pair) => {
          const [key, item] = pair as DumpedValue[];
          return [decodeValue(key ?? null), decodeValue(item ?? null)];
        }),
      );
    case 'set':
      return new Set(value.value.map(decodeValue));
    case 'regexp':
      return new RegExp(value.source, value.flags);
    case 'object':
      return Object.fromEntries(
        Object.entries(value.value).map(([key, item]) => [
          key,
          decodeValue(item),
        ]),
      );
  }
}

/** The column a table's rowid travels in. */
const ROWID = '$rowid';
/** What a virtual table's module keeps in tables of its own, by module: they are made again with it, not copied. */
const SHADOWS: Record<string, readonly string[]> = {
  fts5: ['data', 'idx', 'content', 'docsize', 'config'],
  fts4: ['segments', 'segdir', 'docsize', 'stat', 'content'],
  fts3: ['segments', 'segdir', 'content'],
  rtree: ['node', 'parent', 'rowid'],
};
const VIRTUAL = /^CREATE\s+VIRTUAL\s+TABLE\s+.*?\bUSING\s+(\w+)/is;

/** The runtimes' own tables and objects, which a dump leaves out. */
const PLATFORM = `substr(name, 1, 4) <> '_cf_' AND substr(name, 1, 7) <> 'sqlite_' AND substr(name, 1, 12) <> '_litestream_' AND name NOT IN ('cloudflare_kv', 'cloudflare_sockets')`;
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The object's tables and other objects, its runtime's left out; a virtual table's shadow tables are its module's. */
function objectsOf(storage: DurableObjectStorage) {
  // raw-sql: a dump reads every table the object made, whatever made it.
  const objects = storage.sql
    .exec<{ type: string; name: string; sql: string | null }>(
      `SELECT type, name, sql FROM sqlite_master WHERE ${PLATFORM} ORDER BY rowid`,
    )
    .toArray();
  // A virtual table's shadow tables (an FTS index's) are its module's: its
  // rows are moved through it, and they are made again from those.
  const shadows = new Set<string>();
  for (const object of objects) {
    const module = object.sql?.match(VIRTUAL)?.[1]?.toLowerCase();
    for (const suffix of (module && SHADOWS[module]) || [])
      shadows.add(`${object.name}_${suffix}`);
  }
  return objects.filter(
    (object): object is { type: string; name: string; sql: string } =>
      object.sql !== null && !shadows.has(object.name),
  );
}

const hasRowid = (sql: string) => !/\bWITHOUT\s+ROWID\b/i.test(sql);

/** A page holds at most this many rows or entries, */
const PAGE_ITEMS = 1000;
/** and stops once its encoded rows pass this many characters. */
const PAGE_CHARS = 4 * 1024 * 1024;

/** The object's storage without its rows and key-value entries. */
export async function outlineStorage(
  state: DurableObjectState,
): Promise<StorageOutline> {
  const { storage } = state;
  const tables: DumpedTableOutline[] = [];
  const schema: string[] = [];
  for (const object of objectsOf(storage)) {
    if (object.type !== 'table') {
      schema.push(object.sql);
      continue;
    }
    const rowid = hasRowid(object.sql);
    // raw-sql: the table's columns (no rows) and its row count.
    const cursor = storage.sql.exec(
      `SELECT ${rowid ? `rowid AS ${quoted(ROWID)}, ` : ''}* FROM ${quoted(object.name)} LIMIT 0`,
    );
    [...cursor.raw()];
    // raw-sql: how many rows it has.
    const count = storage.sql
      .exec<{ n: number }>(`SELECT count(*) AS n FROM ${quoted(object.name)}`)
      .one().n;
    tables.push({
      name: object.name,
      sql: object.sql,
      columns: cursor.columnNames,
      count,
    });
  }
  const name = (state.id as { name?: string }).name;
  return {
    version: 2,
    objectId: state.id.toString(),
    ...(name === undefined ? {} : { name }),
    tables,
    schema,
    alarm: await storage.getAlarm(),
  };
}

/**
 * A page of `table`'s rows after `after` (from the start when null): by
 * rowid where it has rowids, else by position.
 */
export function readRows(
  state: DurableObjectState,
  table: string,
  after: string | null,
): DumpedRowsPage {
  const { storage } = state;
  const object = objectsOf(storage).find(
    (each) => each.type === 'table' && each.name === table,
  );
  if (object === undefined) throw new RangeError(`no table ${table} to read`);
  const rowid = hasRowid(object.sql);
  const position = after === null ? null : Number(after);
  const cursor = rowid
    ? // raw-sql: the next rows by rowid (and their rowids).
      storage.sql.exec(
        `SELECT rowid AS ${quoted(ROWID)}, * FROM ${quoted(table)}${position === null ? '' : ' WHERE rowid > ?'} ORDER BY rowid LIMIT ${PAGE_ITEMS}`,
        ...(position === null ? [] : [position]),
      )
    : // raw-sql: the next rows by position.
      storage.sql.exec(
        `SELECT * FROM ${quoted(table)} LIMIT ${PAGE_ITEMS} OFFSET ${position ?? 0}`,
      );
  const rows: DumpedValue[][] = [];
  let chars = 0;
  let full = false;
  let last: number | null = null;
  let read = 0;
  for (const raw of cursor.raw()) {
    read++;
    const row = raw.map(encodeValue);
    rows.push(row);
    if (rowid) last = Number(raw[0]);
    chars += JSON.stringify(row).length;
    if (chars >= PAGE_CHARS) {
      full = true;
      break;
    }
  }
  const more = full || read === PAGE_ITEMS;
  return {
    rows,
    next: !more
      ? null
      : rowid
        ? String(last)
        : String((position ?? 0) + rows.length),
  };
}

/** A page of key-value entries after `after` (from the first when null), `except` left out. */
export async function readEntries(
  state: DurableObjectState,
  after: string | null,
  except: readonly string[] = [],
): Promise<DumpedEntriesPage> {
  const listed = await state.storage.list({
    limit: PAGE_ITEMS,
    ...(after === null ? {} : { startAfter: after }),
  });
  const entries: (readonly [string, DumpedValue])[] = [];
  let chars = 0;
  let last: string | null = null;
  let full = false;
  for (const [key, value] of listed) {
    last = key;
    if (except.includes(key)) continue;
    const entry = [key, encodeValue(value)] as const;
    entries.push(entry);
    chars += JSON.stringify(entry).length;
    if (chars >= PAGE_CHARS) {
      full = true;
      break;
    }
  }
  return {
    entries,
    next: full || listed.size === PAGE_ITEMS ? last : null,
  };
}

/** Key-value entries are written at most this many at a time (the Storage API's limit). */
const PUT_BATCH = 128;

/**
 * Begins replacing the object's storage with another's (`outline`): what it
 * holds is deleted and the outline's tables are made, empty. Then its rows
 * (`loadRows`) and entries (`loadEntries`) follow, and `finishLoad` makes
 * the indexes and sets the alarm. Restart the object after, so that nothing
 * it holds in memory outlives the storage it read it from.
 */
export async function beginLoad(
  state: DurableObjectState,
  outline: Pick<StorageOutline, 'tables'>,
): Promise<void> {
  const { storage } = state;
  // (Both runtimes' deleteAll() drops the object's tables too.)
  await storage.deleteAlarm();
  await storage.deleteAll();
  for (const table of outline.tables)
    // raw-sql: the table as the dumped object defined it.
    storage.sql.exec(table.sql);
}

/** Writes a page of one table's rows, column by column (its rowids too), as read. */
export function loadRows(
  state: DurableObjectState,
  table: Pick<DumpedTableOutline, 'name' | 'columns'>,
  rows: DumpedRowsPage['rows'],
): void {
  if (rows.length === 0) return;
  // raw-sql: its rows, column by column (its rowids too), as dumped.
  const insert = `INSERT INTO ${quoted(table.name)} (${table.columns.map((column) => (column === ROWID ? 'rowid' : quoted(column))).join(', ')}) VALUES (${table.columns.map(() => '?').join(', ')})`;
  for (const row of rows)
    // raw-sql: one dumped row.
    state.storage.sql.exec(insert, ...row.map(decodeValue));
}

/** Writes a page of key-value entries. */
export async function loadEntries(
  state: DurableObjectState,
  entries: DumpedEntriesPage['entries'],
): Promise<void> {
  for (let at = 0; at < entries.length; at += PUT_BATCH)
    await state.storage.put(
      Object.fromEntries(
        entries
          .slice(at, at + PUT_BATCH)
          .map(([key, value]) => [key, decodeValue(value)]),
      ),
    );
}

/** Makes the indexes, triggers and views over the filled tables, and sets the alarm. */
export async function finishLoad(
  state: DurableObjectState,
  outline: Pick<StorageOutline, 'schema' | 'alarm'>,
): Promise<void> {
  for (const statement of outline.schema)
    // raw-sql: an index, trigger or view as the dumped object defined it.
    state.storage.sql.exec(statement);
  if (outline.alarm !== null) await state.storage.setAlarm(outline.alarm);
}
