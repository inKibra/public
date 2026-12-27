import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  decodeValue,
  dumpedObjects,
  encodeValue,
} from './durable-object-storage-dump';

test('stored values keep their types through a dump’s JSON', () => {
  const value = {
    text: 'hi',
    count: 3,
    missing: undefined,
    big: 2n ** 70n,
    nan: Number.NaN,
    at: new Date('2026-12-04T00:00:00.000Z'),
    bytes: new Uint8Array([1, 2, 255]),
    buffer: new Uint8Array([9, 8]).buffer,
    map: new Map<unknown, unknown>([
      ['a', 1],
      [2, new Set(['x'])],
    ]),
    pattern: /cell/giu,
    nested: [{ $dump: 'not a tag' }],
  };
  const through = decodeValue(JSON.parse(JSON.stringify(encodeValue(value))));
  expect(through).toEqual(value);
  const decoded = through as typeof value;
  expect(decoded.bytes).toBeInstanceOf(Uint8Array);
  expect(decoded.buffer).toBeInstanceOf(ArrayBuffer);
  expect(decoded.at).toBeInstanceOf(Date);
  expect(Number.isNaN(decoded.nan)).toBe(true);
});

// A real database with an FTS5 table, vec0 tables and a derived index, as a
// construct on inKibra Cell holds them (sqlite-vec is the cell's
// `libcellvec`, built in packages/inkibra-cell). The dump's own selection
// (`dumpedObjects`) and its statements (rows read and written through each
// table, rowids kept) carry it to a second database.
const VEC = join(
  import.meta.dir,
  '../../inkibra-cell/target/lab',
  process.platform === 'darwin' ? 'libcellvec.dylib' : 'libcellvec.so',
);
const vector = (seed: number) =>
  JSON.stringify([Math.sin(seed), Math.cos(seed), seed / 10, 0.5]);

function seeded(): Database {
  const from = new Database(':memory:');
  from.loadExtension(VEC, 'sqlite3_vec_init');
  // (A kept table may have a column whose name begins `derived_`: its index is the table's.)
  from.run(
    'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, derived_flag TEXT)',
  );
  from.run('CREATE UNIQUE INDEX notes_flag_unique ON notes (derived_flag)');
  from.run('CREATE VIRTUAL TABLE notes_fts USING fts5(body)');
  from.run(
    'CREATE VIRTUAL TABLE notes_vec USING vec0(embedding float[4] distance_metric=cosine, kind text, +title text)',
  );
  from.run(
    'CREATE VIRTUAL TABLE derived_recall_vec USING vec0(embedding float[4], scope text partition key)',
  );
  from.run(
    'CREATE TABLE derived_recall_docs (n INTEGER PRIMARY KEY, scope TEXT, id TEXT)',
  );
  from.run(
    'CREATE INDEX derived_recall_docs_scope ON derived_recall_docs (scope)',
  );
  from.run(
    "CREATE VIRTUAL TABLE derived_recall_fts USING fts5(body, content='', contentless_delete=1)",
  );
  for (const n of [1, 2, 5]) {
    from.run('INSERT INTO notes (id, body) VALUES (?, ?)', [n, `note ${n}`]);
    from.run('INSERT INTO notes_fts (rowid, body) VALUES (?, ?)', [
      n,
      `note ${n} about ovens`,
    ]);
    from.run(
      'INSERT INTO notes_vec (rowid, embedding, kind, title) VALUES (?, ?, ?, ?)',
      [n, vector(n), n % 2 ? 'x' : 'y', `title ${n}`],
    );
    from.run(
      'INSERT INTO derived_recall_vec (rowid, embedding, scope) VALUES (?, ?, ?)',
      [n, vector(n), 'lane:a'],
    );
    from.run(
      'INSERT INTO derived_recall_docs (n, scope, id) VALUES (?, ?, ?)',
      [n, 'lane:a', `e${n}`],
    );
    from.run('INSERT INTO derived_recall_fts (rowid, body) VALUES (?, ?)', [
      n,
      `note ${n}`,
    ]);
  }
  // A view of the derived table, and a trigger on a kept table that writes to it.
  from.run('CREATE VIEW recall_view AS SELECT n, id FROM derived_recall_docs');
  from.run(
    "CREATE TRIGGER notes_recall AFTER INSERT ON notes BEGIN INSERT INTO derived_recall_docs (scope, id) VALUES ('lane:a', new.id); END",
  );
  // A trigger on a kept table that reads only that view, and one that reads a view named derived_.
  from.run(
    'CREATE TRIGGER notes_view_reader AFTER UPDATE ON notes BEGIN SELECT count(*) FROM recall_view; END',
  );
  from.run('CREATE VIEW derived_summary AS SELECT count(*) AS n FROM notes');
  from.run(
    'CREATE TRIGGER notes_summary_reader AFTER DELETE ON notes BEGIN SELECT n FROM derived_summary; END',
  );
  return from;
}

// (As the dump reads it: SQLite's own tables left out.)
const master = (database: Database) =>
  database
    .query(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_' ORDER BY rowid",
    )
    .all() as {
    type: string;
    name: string;
    tbl_name: string;
    sql: string | null;
  }[];

/** Moves `from` to `to` as a dump does: tables made, rows through each table with their rowids, then the rest. */
function move(from: Database, to: Database) {
  const objects = dumpedObjects(master(from));
  for (const object of objects) if (object.type === 'table') to.run(object.sql);
  for (const object of objects) {
    if (object.type !== 'table') continue;
    const read = from.query(
      `SELECT rowid AS "$rowid", * FROM "${object.name}"`,
    );
    const rows = read.values() as (string | number | Uint8Array | null)[][];
    const columns = read.columnNames.map((column) =>
      column === '$rowid' ? 'rowid' : `"${column}"`,
    );
    for (const row of rows)
      to.run(
        `INSERT INTO "${object.name}" (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        row,
      );
  }
  for (const object of objects) if (object.type !== 'table') to.run(object.sql);
  return objects.map((object) => object.name);
}

describe.skipIf(!existsSync(VEC))('a dump of storage with vec0 tables', () => {
  test('leaves out vec0 and FTS5 shadow tables and everything derived', () => {
    const from = seeded();
    const all = master(from).map((object) => object.name);
    // What sqlite-vec and FTS5 made beside the tables themselves.
    expect(all).toContain('notes_vec_chunks');
    expect(all).toContain('notes_vec_vector_chunks00');
    expect(all).toContain('notes_fts_data');
    expect(all).toContain('derived_recall_vec_rowids');
    expect(dumpedObjects(master(from)).map((object) => object.name)).toEqual([
      'notes',
      'notes_flag_unique',
      'notes_fts',
      'notes_vec',
    ]);
  });

  test('round trip where sqlite-vec is loaded: the vec0 table answers the same KNN, the FTS index the same search', () => {
    const from = seeded();
    const to = new Database(':memory:');
    to.loadExtension(VEC, 'sqlite3_vec_init');
    expect(move(from, to)).toEqual([
      'notes',
      'notes_flag_unique',
      'notes_fts',
      'notes_vec',
    ]);
    const knn = (database: Database) =>
      database
        .query(
          "SELECT rowid, title, kind, distance FROM notes_vec WHERE embedding MATCH ? AND k = 3 AND kind = 'x' ORDER BY distance",
        )
        .all(vector(2));
    expect(knn(to)).toEqual(knn(from));
    expect(knn(to).length).toBe(2);
    const found = (database: Database) =>
      database
        .query(
          "SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'ovens' ORDER BY rowid",
        )
        .all();
    expect(found(to)).toEqual(found(from));
    expect(found(to)).toEqual([{ rowid: 1 }, { rowid: 2 }, { rowid: 5 }]);
  });

  test('storage whose only vec0 tables are derived moves to a runtime without sqlite-vec', () => {
    const from = seeded();
    from.run('DROP TABLE notes_vec');
    // No sqlite-vec here, as on Cloudflare.
    const to = new Database(':memory:');
    expect(move(from, to)).toEqual(['notes', 'notes_flag_unique', 'notes_fts']);
    expect(to.query('SELECT count(*) AS n FROM notes').get()).toEqual({ n: 3 });
    // A kept table's unique index on a `derived_` column came with it.
    to.run("UPDATE notes SET derived_flag = 'a' WHERE id = 1");
    expect(() =>
      to.run("UPDATE notes SET derived_flag = 'a' WHERE id = 2"),
    ).toThrow(/UNIQUE/);
    // (Its triggers that read an omitted view went with the view: updates and deletes still work.)
    to.run('DELETE FROM notes WHERE id = 5');
    // Nothing kept reaches for what was left out: a row can still be written.
    to.run('INSERT INTO notes (id, body) VALUES (9, ?)', ['after the move']);
    expect(
      master(to).some((object) => object.name.startsWith('derived_')),
    ).toBe(false);
  });
});
