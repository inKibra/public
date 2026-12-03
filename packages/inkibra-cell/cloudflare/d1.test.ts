// D1's engine and client (d1.ts) over a cell's database: the client's
// stub here calls the cell's methods directly.

import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext } from '../executor/context';
import { createLoader } from '../executor/loader';
import {
  openCellDatabase,
  RestrictedSqlite,
} from '../sqlite/restricted-sqlite';
import { D1Database, d1Cell, splitStatements } from './d1';

const dir = mkdtempSync(join(tmpdir(), 'cell-d1-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function database() {
  const path = join(dir, `${crypto.randomUUID()}.sqlite`);
  new Database(path, { create: true }).run('PRAGMA journal_mode = WAL');
  const { db } = openCellDatabase(path, {
    busyTimeoutMs: 1000,
    synchronous: 'NORMAL',
    guardPath: process.env.CELL_GUARD,
    runtimeToken: undefined,
  });
  const sqlite = new RestrictedSqlite(db);
  const ctx = createContext({
    cell: 'd1',
    key: 'main',
    sqlite,
    alarms: undefined,
    loader: createLoader({ fetch, setTimeout, clearTimeout }),
    env: {},
    release: { id: 'r1', deployment: 'test', environment: 'development' },
    block() {},
    unblock() {},
  });
  const cell = d1Cell(ctx);
  // As a handle does: every call is asynchronous, and its arguments and answer are JSON.
  const stub = Object.fromEntries(
    Object.entries(cell).map(([name, method]) => [
      name,
      async (...args: unknown[]) =>
        JSON.parse(
          JSON.stringify(
            (method as (...a: unknown[]) => unknown)(
              ...(JSON.parse(JSON.stringify(args)) as unknown[]),
            ),
          ),
        ),
    ]),
  );
  return Object.assign(new D1Database(() => stub as never), { cell });
}
const message = async (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: Error) => error.message,
  );

describe('statements are split as SQLite reads them', () => {
  test('strings, quoted names and comments are not SQL', () => {
    expect(
      splitStatements(
        'INSERT INTO t VALUES (\'a;b\'); SELECT "x;y" FROM t -- c;d\n; /* e;f */ SELECT 1',
      ).statements,
    ).toEqual([
      "INSERT INTO t VALUES ('a;b');",
      'SELECT "x;y" FROM t -- c;d\n;',
      '/* e;f */ SELECT 1',
    ]);
    expect(
      splitStatements("SELECT 'it''s;'; SELECT [a;b] FROM t;").statements
        .length,
    ).toBe(2);
    expect(splitStatements('  ;; -- nothing\n ').statements).toEqual([]);
  });
  test("a trigger's body is part of its statement", () => {
    const sql =
      'CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE c SET n = n + 1; INSERT INTO log VALUES (new.id); END; SELECT 1;';
    expect(splitStatements(sql).statements).toEqual([
      'CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE c SET n = n + 1; INSERT INTO log VALUES (new.id); END;',
      'SELECT 1;',
    ]);
  });
  test('an open quote or comment is incomplete; a last statement without a semicolon is not', () => {
    expect(splitStatements("SELECT 1; SELECT 'open").incomplete).toBe(true);
    expect(splitStatements('SELECT 1; /* open').incomplete).toBe(true);
    expect(splitStatements('SELECT 1; SELECT 2')).toEqual({
      statements: ['SELECT 1;', 'SELECT 2'],
      incomplete: false,
    });
  });
});

describe('D1', () => {
  test('prepare, bind, run, all, first, raw', async () => {
    const db = database();
    expect(
      (
        await db.exec(
          'CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER, photo BLOB); CREATE INDEX people_name ON people (name);',
        )
      ).count,
    ).toBe(2);
    const inserted = await db
      .prepare('INSERT INTO people (name, age, photo) VALUES (?1, ?2, ?3)')
      .bind('Ann', 31, new Uint8Array([1, 2, 255]))
      .run();
    expect(inserted).toMatchObject({
      success: true,
      results: [],
      meta: {
        changes: 1,
        rows_written: 1,
        last_row_id: 1,
        changed_db: true,
        served_by_primary: true,
      },
    });
    expect(inserted.meta.size_after).toBeGreaterThan(0);
    await db
      .prepare('INSERT INTO people (name, age) VALUES (?, ?)')
      .bind('Bob', null)
      .run();
    const all = await db
      .prepare('SELECT id, name, age, photo FROM people ORDER BY id')
      .all();
    expect(all.results).toEqual([
      { id: 1, name: 'Ann', age: 31, photo: [1, 2, 255] },
      { id: 2, name: 'Bob', age: null, photo: null },
    ]);
    expect(all.meta).toMatchObject({
      changes: 0,
      rows_written: 0,
      rows_read: 2,
      changed_db: false,
    });
    expect(
      await db
        .prepare('SELECT name, age FROM people WHERE id = ?')
        .bind(1)
        .first(),
    ).toEqual({ name: 'Ann', age: 31 });
    expect(
      await db
        .prepare('SELECT name FROM people WHERE id = ?')
        .bind(2)
        .first('name'),
    ).toBe('Bob');
    expect(
      await db.prepare('SELECT name FROM people WHERE id = ?').bind(99).first(),
    ).toBeNull();
    expect(
      await message(db.prepare('SELECT name FROM people').first('nope')),
    ).toBe('D1_COLUMN_NOTFOUND: Column not found (nope)');
    expect(
      await db.prepare('SELECT id, name FROM people ORDER BY id').raw(),
    ).toEqual([
      [1, 'Ann'],
      [2, 'Bob'],
    ]);
    expect(
      await db
        .prepare('SELECT id, name FROM people ORDER BY id')
        .raw({ columnNames: true }),
    ).toEqual([
      ['id', 'name'],
      [1, 'Ann'],
      [2, 'Bob'],
    ]);
  });

  test('batch is one transaction: all of it, or none', async () => {
    const db = database();
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT UNIQUE)');
    const done = await db.batch([
      db.prepare('INSERT INTO t (v) VALUES (?)').bind('a'),
      db.prepare('INSERT INTO t (v) VALUES (?)').bind('b'),
      db.prepare('SELECT count(*) AS n FROM t'),
    ]);
    expect(done.map((result) => result.results)).toEqual([[], [], [{ n: 2 }]]);
    expect(done[1]?.meta.last_row_id).toBe(2);
    const failed = await message(
      db.batch([
        db.prepare('INSERT INTO t (v) VALUES (?)').bind('c'),
        db.prepare('INSERT INTO t (v) VALUES (?)').bind('a'),
      ]),
    );
    expect(failed).toContain('D1_ERROR: ');
    expect(failed).toContain('UNIQUE');
    expect(await db.prepare('SELECT v FROM t ORDER BY id').raw()).toEqual([
      ['a'],
      ['b'],
    ]);
  });

  test('exec is one transaction, and says when its text is cut short', async () => {
    const db = database();
    await db.exec('CREATE TABLE t (v TEXT)');
    expect(
      await message(
        db.exec(
          "INSERT INTO t VALUES ('one'); INSERT INTO nowhere VALUES ('two');",
        ),
      ),
    ).toContain('D1_EXEC_ERROR: ');
    expect(await db.prepare('SELECT count(*) AS n FROM t').first('n')).toBe(0);
    expect(
      await message(
        db.exec("INSERT INTO t VALUES ('one'); INSERT INTO t VALUES ('tw"),
      ),
    ).toContain('incomplete statement');
    expect(await db.prepare('SELECT count(*) AS n FROM t').first('n')).toBe(0);
    expect(
      (
        await db.exec(
          "INSERT INTO t VALUES ('one'); INSERT INTO t VALUES ('two')",
        )
      ).count,
    ).toBe(2);
  });

  test('what cannot be bound, or run, is refused with its family', async () => {
    const db = database();
    await db.exec('CREATE TABLE t (v)');
    expect(() => db.prepare('INSERT INTO t VALUES (?)').bind({ a: 1 })).toThrow(
      "D1_TYPE_ERROR: Type 'object' not supported",
    );
    expect(() =>
      db.prepare('INSERT INTO t VALUES (?)').bind(undefined),
    ).toThrow('D1_TYPE_ERROR');
    expect(await message(db.prepare('SELECT * FROM nowhere').all())).toBe(
      'D1_ERROR: no such table: nowhere',
    );
    expect(await message(db.prepare('SELECT 1; SELECT 2').all())).toContain(
      'one statement',
    );
    // A transaction is the engine's to open: BEGIN in application SQL is refused.
    expect(
      await message(db.exec('BEGIN; INSERT INTO t VALUES (1); COMMIT;')),
    ).toContain('D1_EXEC_ERROR');
    // NaN and booleans bind as upstream binds them.
    await db
      .prepare('INSERT INTO t VALUES (?), (?), (?)')
      .bind(Number.NaN, true, false)
      .run();
    expect(await db.prepare('SELECT v FROM t').raw()).toEqual([
      [null],
      [1],
      [0],
    ]);
    await expect(db.dump()).rejects.toThrow('D1_ERROR');
  });

  test('a migration and its record are one transaction; applied ones are listed in order', async () => {
    const db = database();
    const ok = <T>(
      answer: { ok: T } | { error: { family: string; message: string } },
    ) => ('ok' in answer ? answer.ok : answer.error.message);
    expect(ok(db.cell.d1Applied())).toEqual([]);
    expect(
      ok(
        db.cell.d1Migrate(
          '0001.sql',
          'CREATE TABLE a (v); CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM a WHERE v IS NULL; END;',
        ),
      ),
    ).toMatchObject({ count: 2 });
    // The second statement fails: the first is not kept, and neither is the record.
    expect(
      ok(
        db.cell.d1Migrate(
          '0002.sql',
          'CREATE TABLE b (v); INSERT INTO nowhere VALUES (1);',
        ),
      ),
    ).toContain('no such table');
    expect(ok(db.cell.d1Applied())).toEqual(['0001.sql']);
    expect(await message(db.prepare('SELECT * FROM b').all())).toBe(
      'D1_ERROR: no such table: b',
    );
    // Applying a file twice is refused by its record.
    expect(ok(db.cell.d1Migrate('0001.sql', 'CREATE TABLE c (v);'))).toContain(
      'UNIQUE',
    );
    expect(ok(db.cell.d1Migrate('x.sql', 'SELECT 1', 'bad name'))).toContain(
      'not a plain identifier',
    );
  });

  test('sessions answer a bookmark once they have queried', async () => {
    const db = database();
    const session = db.withSession('first-primary');
    expect(session.getBookmark()).toBeNull();
    await session.prepare('SELECT 1').all();
    expect(typeof session.getBookmark()).toBe('string');
    expect(() => db.withSession('  ')).toThrow('D1_SESSION_ERROR');
  });
});
