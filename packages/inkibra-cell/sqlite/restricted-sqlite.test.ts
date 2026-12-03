import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CellDatabase,
  isDenied,
  openCellDatabase,
  RestrictedSqlite,
} from './restricted-sqlite';

// Built by build.rs (`cargo build -p inkibra-cell-sqlite`).
const guardPath =
  process.env.CELL_GUARD ??
  join(
    import.meta.dir,
    '..',
    'target',
    'debug',
    process.platform === 'darwin' ? 'libcellguard.dylib' : 'libcellguard.so',
  );
if (!existsSync(guardPath)) {
  throw new Error(
    `cellguard not found at ${guardPath}; run \`cargo build -p inkibra-cell-sqlite\` or set CELL_GUARD`,
  );
}
// sqlite-vec as a loadable library, built beside the guard.
const vecPath = guardPath.replace('libcellguard', 'libcellvec');

let dir: string;
let host: Database;
let cell: CellDatabase;
let sqlite: RestrictedSqlite;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inkibra-cell-'));
  const path = join(dir, 'cell.db');
  // The host creates the database, puts it in WAL mode and owns capture's
  // control tables (celld-ltx's exact DDL) before the executor opens it.
  host = new Database(path);
  host.run('PRAGMA journal_mode = WAL');
  host.run(
    'CREATE TABLE IF NOT EXISTS _litestream_seq (id INTEGER PRIMARY KEY, seq INTEGER);CREATE TABLE IF NOT EXISTS _litestream_lock (id INTEGER);',
  );
  host.run('CREATE TABLE items (id INTEGER PRIMARY KEY, k TEXT)');
  cell = openCellDatabase(path, {
    busyTimeoutMs: 250,
    synchronous: 'NORMAL',
    guardPath,
  });
  sqlite = new RestrictedSqlite(cell.db);
});

afterEach(() => {
  cell.db.close();
  host.close();
  rmSync(dir, { recursive: true, force: true });
});

const outcome = (sql: string): 'denied' | 'allowed' | string => {
  try {
    sqlite.run(sql);
    return 'allowed';
  } catch (error) {
    return isDenied(error) ? 'denied' : String(error);
  }
};

describe('cellguard authorizer', () => {
  test.each([
    'PRAGMA journal_mode = DELETE',
    'PRAGMA wal_checkpoint(TRUNCATE)',
    'PRAGMA wal_autocheckpoint = 1000',
    'PRAGMA locking_mode = EXCLUSIVE',
    'PRAGMA synchronous = OFF',
    'SELECT * FROM pragma_journal_mode',
    'SELECT 1; PRAGMA wal_checkpoint',
    "ATTACH DATABASE 'elsewhere.db' AS other",
    'VACUUM',
    "VACUUM INTO 'copy.db'",
    "SELECT load_extension('evil')",
    `SELECT "load_extension"('evil')`,
    'DELETE FROM _litestream_seq',
    "DELETE FROM '_litestream_seq'",
    'SELECT * FROM "_litestream_seq"',
    'DROP TABLE _litestream_lock',
    'DROP TABLE _litestream_seq; CREATE TABLE _litestream_seq (x TEXT)',
    'ALTER TABLE _litestream_seq RENAME TO hidden',
    'CREATE TRIGGER t AFTER INSERT ON _litestream_seq BEGIN SELECT 1; END',
    // SQLite does not authorize a view's SELECT at CREATE VIEW (nor does
    // celld); reading through the view is denied.
    'CREATE VIEW v AS SELECT * FROM _litestream_seq; SELECT * FROM v',
    'CREATE TEMP TABLE scratch (x)',
    'CREATE VIRTUAL TABLE r USING rtree(id, a, b)',
    // A cell type that did not ask for sqlite-vec: the guard refuses it
    // (not merely "no such module").
    'CREATE VIRTUAL TABLE v USING vec0(embedding float[2])',
  ])('denies %p', (sql) => {
    expect(outcome(sql)).toBe('denied');
  });

  test.each([
    'PRAGMA table_info(items)',
    'PRAGMA foreign_keys = ON',
    'PRAGMA data_version',
    'SELECT sqlite_version()',
    "INSERT INTO items (k) VALUES ('a')",
    'CREATE INDEX items_k ON items (k)',
    'BEGIN; UPDATE items SET k = k; COMMIT',
    'SAVEPOINT s; RELEASE s',
    'ANALYZE',
  ])('allows %p', (sql) => {
    expect(outcome(sql)).toBe('allowed');
  });

  test("Bun's db.transaction() keeps working", () => {
    sqlite.transaction(() =>
      sqlite.query("INSERT INTO items (k) VALUES ('t')").run(),
    )();
    expect(sqlite.query('SELECT count(*) AS n FROM items').get()).toEqual({
      n: 1,
    });
  });

  describe('the runtime tables (_cf_*)', () => {
    const token = 'runtime-token-0123456789abcdef';
    let claimed: CellDatabase;
    let guarded: RestrictedSqlite;
    beforeEach(() => {
      claimed = openCellDatabase(join(dir, 'cell.db'), {
        busyTimeoutMs: 250,
        synchronous: 'NORMAL',
        guardPath,
        runtimeToken: token,
      });
      guarded = new RestrictedSqlite(claimed.db);
      guarded
        .runtime(token)
        .run(
          'CREATE TABLE IF NOT EXISTS _cf_KV (scope TEXT, k TEXT, v TEXT, PRIMARY KEY(scope,k))',
        );
    });
    afterEach(() => claimed.db.close());

    const attempt = (sql: string) => {
      try {
        guarded.run(sql);
        return 'allowed';
      } catch (error) {
        return isDenied(error) ? 'denied' : String(error);
      }
    };

    test.each([
      'SELECT * FROM _cf_KV',
      "INSERT INTO _cf_KV VALUES ('s', 'k', 'v')",
      'DELETE FROM "_CF_kv"',
      'DROP TABLE _cf_KV',
      'CREATE TABLE _cf_ALARM (scope TEXT PRIMARY KEY, at_ms INTEGER)',
      // As for views, SQLite authorizes a trigger's body when it fires.
      "CREATE TRIGGER forge AFTER INSERT ON items BEGIN DELETE FROM _cf_KV; END; INSERT INTO items (k) VALUES ('x')",
      'CREATE TRIGGER forge2 AFTER INSERT ON _cf_KV BEGIN SELECT 1; END',
      'PRAGMA table_info(_cf_KV)',
    ])('application SQL is denied %p', (sql) => {
      expect(attempt(sql)).toBe('denied');
    });

    test('the runtime reaches them with its token, and nothing else does', () => {
      const runtime = guarded.runtime(token);
      runtime
        .query('INSERT INTO _cf_KV VALUES (?1, ?2, ?3)')
        .run('s', 'k', 'v');
      expect(
        runtime.query('SELECT v FROM _cf_KV WHERE k = ?1').get('k'),
      ).toEqual({ v: 'v' });
      // The bypass is off again once the runtime's statement ran.
      expect(attempt('SELECT * FROM _cf_KV')).toBe('denied');
      // A prepared runtime statement is not in bun:sqlite's cache.
      expect(attempt('SELECT v FROM _cf_KV WHERE k = ?1')).toBe('denied');
      expect(() =>
        guarded
          .runtime('not-the-runtime-token-at-all')
          .query('SELECT * FROM _cf_KV')
          .all(),
      ).toThrow();
      expect(() =>
        guarded
          .query("SELECT cellguard_runtime('guess-guess-guess-guess', 1)")
          .get(),
      ).toThrow();
      expect(() =>
        guarded.query(`SELECT cellguard_claim('${'x'.repeat(32)}')`).get(),
      ).toThrow();
      expect(attempt('SELECT * FROM _cf_KV')).toBe('denied');
    });
  });

  test('the connection settings were applied before the guard', () => {
    expect(cell.state).toMatchObject({
      journalMode: 'wal',
      walAutocheckpoint: 0,
      busyTimeoutMs: 250,
      synchronous: 1,
      guarded: true,
    });
  });
});

describe('sqlite-vec (a cell type with sqliteVec)', () => {
  let vec: CellDatabase;
  let app: RestrictedSqlite;
  const token = 'runtime-token-0123456789abcdef';
  beforeEach(() => {
    vec = openCellDatabase(join(dir, 'cell.db'), {
      busyTimeoutMs: 250,
      synchronous: 'NORMAL',
      guardPath,
      vecPath,
      runtimeToken: token,
    });
    app = new RestrictedSqlite(vec.db);
  });
  afterEach(() => vec.db.close());

  const attempt = (sql: string) => {
    try {
      app.run(sql);
      return 'allowed';
    } catch (error) {
      return isDenied(error) ? 'denied' : String(error);
    }
  };

  test('creates a vec0 table, inserts vectors and answers a KNN query', () => {
    expect(
      attempt(
        'CREATE VIRTUAL TABLE docs USING vec0(embedding float[3], kind text, +note text)',
      ),
    ).toBe('allowed');
    const insert = app.query(
      'INSERT INTO docs (rowid, embedding, kind, note) VALUES (?1, ?2, ?3, ?4)',
    );
    insert.run(1, new Float32Array([1, 0, 0]), 'a', 'x');
    insert.run(2, new Float32Array([0, 1, 0]), 'b', 'y');
    insert.run(3, new Float32Array([0.9, 0.1, 0]), 'a', 'z');
    insert.run(4, '[0.5, 0.5, 0]', 'a', 'w');
    const near = app
      .query<{ rowid: number; note: string }>(
        "SELECT rowid, note FROM docs WHERE embedding MATCH ?1 AND k = 2 AND kind = 'a' ORDER BY distance",
      )
      .all(new Float32Array([1, 0, 0]));
    expect(near).toEqual([
      { rowid: 1, note: 'x' },
      { rowid: 3, note: 'z' },
    ]);
    expect(app.query<{ v: string }>('SELECT vec_version() AS v').get()).toEqual(
      { v: 'v0.1.9' },
    );
    expect(
      app
        .query<{ n: number }>("SELECT count(*) AS n FROM vec_each('[1, 2, 3]')")
        .get(),
    ).toEqual({ n: 3 });
  });

  test.each([
    "SELECT load_extension('evil')",
    'CREATE VIRTUAL TABLE r USING rtree(id, a, b)',
    'CREATE VIRTUAL TABLE _cf_vectors USING vec0(embedding float[2])',
  ])('still denies %p', (sql) => {
    expect(attempt(sql)).toBe('denied');
  });

  test('the file functions are not built in', () => {
    expect(attempt("SELECT vec_npy_file('/etc/passwd')")).toMatch(
      /no such function/,
    );
  });
});

describe('unfinished-write check', () => {
  test('sees an open RETURNING cursor that inTransaction cannot', () => {
    const cursor = sqlite
      .query("INSERT INTO items (k) VALUES ('a'), ('b') RETURNING id")
      .iterate();
    cursor.next();
    expect(cell.db.inTransaction).toBe(false);
    expect(sqlite.txnState()).toBe(2);
    expect(sqlite.hasUnfinishedImplicitWrite()).toBe(true);
    for (const _ of cursor) {
      // finish the statement
    }
    expect(sqlite.txnState()).toBe(0);
    expect(sqlite.hasUnfinishedImplicitWrite()).toBe(false);
  });

  test('permits output inside an explicit transaction', () => {
    sqlite.run('BEGIN');
    sqlite.run("INSERT INTO items (k) VALUES ('c')");
    expect(sqlite.txnState()).toBe(2);
    expect(sqlite.hasUnfinishedImplicitWrite()).toBe(false);
    sqlite.run('COMMIT');
  });
});

describe('fingerprint and statement observer (spike 6)', () => {
  test('the fingerprint moves at a commit, not only at the write', () => {
    sqlite.run('BEGIN IMMEDIATE');
    sqlite.run("INSERT INTO items (k) VALUES ('in-tx')");
    // An output inside the transaction (a fetch) samples this position.
    const inside = sqlite.fingerprint();
    sqlite.run('COMMIT');
    // A reader of the committed row must not be covered by a proof taken
    // inside the transaction, before the commit.
    expect(sqlite.fingerprint()).toBeGreaterThan(inside);
  });

  test('a synchronous transaction moves it too', () => {
    const before = sqlite.fingerprint();
    sqlite.transaction(
      () => sqlite.query("INSERT INTO items (k) VALUES ('s')").run(),
      'immediate',
    )();
    expect(sqlite.fingerprint()).toBeGreaterThan(before + 1);
  });

  test('the observer hears writes and transaction transitions, and can refuse', () => {
    const heard: { wrote: boolean; transitions: string[] }[] = [];
    let refuse = false;
    sqlite.observe({
      before() {
        if (refuse) throw new Error('refused');
      },
      after(effect) {
        heard.push({
          wrote: effect.wrote,
          transitions: [...effect.transitions],
        });
      },
    });
    sqlite.query('SELECT count(*) FROM items').get();
    sqlite.run('BEGIN IMMEDIATE');
    sqlite.query("INSERT INTO items (k) VALUES ('o')").run();
    sqlite.run('COMMIT');
    sqlite.transaction(() =>
      sqlite.query("INSERT INTO items (k) VALUES ('p')").run(),
    )();
    expect(heard).toEqual([
      { wrote: false, transitions: [] },
      { wrote: false, transitions: ['opened'] },
      { wrote: true, transitions: [] },
      { wrote: false, transitions: ['closed'] },
      // Inside Bun's transaction: the statement sees it open.
      { wrote: true, transitions: ['opened'] },
      // The transaction() call itself: it wrote, and closed.
      { wrote: true, transitions: ['closed'] },
    ]);
    refuse = true;
    expect(() => sqlite.query('SELECT 1').get()).toThrow('refused');
  });
});

describe('the storage quota (spike 13)', () => {
  test('a cell past its namespace quota fails SQLITE_FULL, and its code cannot raise the quota', () => {
    const path = join(dir, 'quota.db');
    const owner = new Database(path);
    owner.run('PRAGMA journal_mode = WAL');
    owner.run('CREATE TABLE blobs (id INTEGER PRIMARY KEY, v BLOB)');
    const quota = openCellDatabase(path, {
      busyTimeoutMs: 250,
      synchronous: 'NORMAL',
      guardPath,
      maxMiB: 1,
    });
    const app = new RestrictedSqlite(quota.db);
    const insert = () =>
      app.query('INSERT INTO blobs (v) VALUES (zeroblob(65536))').run();
    let rows = 0;
    let failure = '';
    try {
      for (; rows < 64; rows++) insert();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    expect(rows).toBeLessThan(16);
    expect(failure).toMatch(/full/i);
    // The guard refuses the pragma that would lift it.
    expect(() => app.run('PRAGMA max_page_count = 1000000')).toThrow();
    quota.db.close();
    owner.close();
  });
});
