// cellpager (guard/cellpager.c): the file layer through which a Bun
// executor's connection reads a cell that is being paged in. The node's
// page service is a fixture process that copies pages in from a whole copy
// of the database.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Built by build.rs (`cargo build -p inkibra-cell-sqlite`).
const pagerPath =
  process.env.CELL_PAGER ??
  join(import.meta.dir, '..', '..', 'target', 'debug', 'libcellpager.so');
if (!existsSync(pagerPath))
  throw new Error(
    `cellpager not found at ${pagerPath}; run \`cargo build -p inkibra-cell-sqlite\` or set CELL_PAGER`,
  );

const PAGE = 4096;
const ROWS = 300;

// Loaded once: the layer becomes the process's default, and this connection
// registers the cells.
const control = new Database(':memory:');
control.loadExtension(pagerPath, 'sqlite3_cellpager_init');
const stats = (path: string) =>
  JSON.parse(
    (
      control.prepare('SELECT cellpager_stats(?1) AS stats').get(path) as {
        stats: string;
      }
    ).stats,
  ) as { asked: number; present: number; complete: number };

type Cell = {
  dir: string;
  source: string;
  dest: string;
  pages: number;
  service: Bun.Subprocess;
  asked: () => number[];
  stop: () => Promise<void>;
};
const cells: Cell[] = [];

/** A database of a few hundred pages, an all-holes file of its size, and a page service for it. */
async function paged(
  mode: 'delete' | 'wal',
  serviceEnv: Record<string, string> = {},
): Promise<Cell> {
  const dir = mkdtempSync(join(tmpdir(), 'cellpager-'));
  const source = join(dir, 'source.sqlite');
  const dest = join(dir, 'db.sqlite');
  const socket = join(dir, 'pages.sock');
  const log = join(dir, 'asked.log');
  {
    const db = new Database(source, { create: true });
    db.run(`PRAGMA page_size = ${PAGE}`);
    if (mode === 'wal') db.run('PRAGMA journal_mode = WAL');
    db.run('CREATE TABLE rows (id INTEGER PRIMARY KEY, body BLOB NOT NULL)');
    const insert = db.prepare('INSERT INTO rows (id, body) VALUES (?1, ?2)');
    db.transaction(() => {
      for (let id = 0; id < ROWS; id++)
        insert.run(id, new Uint8Array(3000).fill(id % 251));
    })();
    if (mode === 'wal') db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  }
  const size = statSync(source).size;
  writeFileSync(dest, new Uint8Array(size));
  writeFileSync(log, '');
  const service = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '..', 'pager-service.fixture.ts'),
      source,
      dest,
      socket,
      log,
    ],
    {
      stdout: 'pipe',
      stderr: 'inherit',
      env: { ...process.env, ...serviceEnv },
    },
  );
  const reader = service.stdout.getReader();
  const { value } = await reader.read();
  if (!new TextDecoder().decode(value).includes('ready'))
    throw new Error('the page service did not start');
  reader.releaseLock();
  control
    .prepare('SELECT cellpager_register(?1, ?2, ?3)')
    .get(dest, socket, PAGE);
  const cell: Cell = {
    dir,
    source,
    dest,
    pages: size / PAGE,
    service,
    asked: () =>
      readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number),
    stop: async () => {
      service.kill();
      await service.exited;
    },
  };
  cells.push(cell);
  return cell;
}

afterEach(async () => {
  for (const cell of cells.splice(0)) {
    await cell.stop();
    control.prepare('SELECT cellpager_unregister(?1)').get(cell.dest);
    rmSync(cell.dir, { recursive: true, force: true });
  }
});
afterAll(() => control.close());

describe('a cell that is being paged in', () => {
  test('a point read asks the node for a few pages, and the rest of the file stays holes', async () => {
    const cell = await paged('delete');
    const db = new Database(cell.dest, { readwrite: true });
    const row = db.prepare('SELECT body FROM rows WHERE id = 150').get() as {
      body: Uint8Array;
    };
    expect(row.body.length).toBe(3000);
    expect(row.body.every((byte) => byte === 150)).toBe(true);
    const asked = cell.asked();
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.length).toBeLessThan(12);
    expect(stats(cell.dest).complete).toBe(0);
    // Most of the file was never fetched.
    const file = readFileSync(cell.dest);
    let holes = 0;
    for (let page = 0; page < cell.pages; page++)
      if (
        file
          .subarray(page * PAGE, (page + 1) * PAGE)
          .every((byte) => byte === 0)
      )
        holes++;
    expect(holes).toBeGreaterThan(cell.pages / 2);
    db.close();
  });

  test('a scan of everything arrives page by page; no page is asked for twice; then nothing is asked', async () => {
    const cell = await paged('delete');
    const db = new Database(cell.dest, { readwrite: true });
    const all = db
      .prepare('SELECT count(*) AS rows, sum(length(body)) AS bytes FROM rows')
      .get() as { rows: number; bytes: number };
    expect(all).toEqual({ rows: ROWS, bytes: ROWS * 3000 });
    const asked = cell.asked();
    expect(new Set(asked).size).toBe(asked.length);
    // What the scan did not touch (free pages, if any), by reading each row.
    for (let id = 0; id < ROWS; id++)
      db.prepare('SELECT body FROM rows WHERE id = ?1').get(id);
    const after = cell.asked();
    expect(new Set(after).size).toBe(after.length);
    // Every page the database uses is the source's now.
    const [file, source] = [readFileSync(cell.dest), readFileSync(cell.source)];
    for (const pgno of after)
      expect(
        file
          .subarray((pgno - 1) * PAGE, pgno * PAGE)
          .equals(source.subarray((pgno - 1) * PAGE, pgno * PAGE)),
      ).toBe(true);
    // Told the cut is complete, the layer asks no more.
    if (stats(cell.dest).complete === 1) {
      const before = cell.asked().length;
      db.prepare('SELECT sum(length(body)) FROM rows').get();
      expect(cell.asked().length).toBe(before);
    }
    db.close();
  });

  test('memory-mapped reads are not used: every read still asks first', async () => {
    const cell = await paged('delete');
    const db = new Database(cell.dest, { readwrite: true });
    db.run('PRAGMA mmap_size = 268435456');
    const all = db
      .prepare('SELECT count(*) AS rows, sum(length(body)) AS bytes FROM rows')
      .get() as { rows: number; bytes: number };
    expect(all).toEqual({ rows: ROWS, bytes: ROWS * 3000 });
    expect(cell.asked().length).toBeGreaterThan(50);
    db.close();
  });

  test('a write to the cell’s file is refused: only the node writes it', async () => {
    // A rollback-journal database writes its file directly.
    const cell = await paged('delete');
    const db = new Database(cell.dest, { readwrite: true });
    expect(() =>
      db.run("INSERT INTO rows (id, body) VALUES (9999, x'00')"),
    ).toThrow();
    // Nothing reached the file: it is still only what the node put there.
    const [file, source] = [readFileSync(cell.dest), readFileSync(cell.source)];
    for (let page = 0; page < cell.pages; page++) {
      const at = file.subarray(page * PAGE, (page + 1) * PAGE);
      expect(
        at.every((byte) => byte === 0) ||
          at.equals(source.subarray(page * PAGE, (page + 1) * PAGE)),
      ).toBe(true);
    }
    try {
      db.close();
    } catch {}
  });

  test('in WAL mode a write goes to the WAL, and reads see it over pages still to come', async () => {
    const cell = await paged('wal');
    const db = new Database(cell.dest, { readwrite: true });
    db.run('PRAGMA wal_autocheckpoint = 0');
    expect(
      String(
        (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string })
          .journal_mode,
      ),
    ).toBe('wal');
    db.run("INSERT INTO rows (id, body) VALUES (9999, x'0102')");
    db.run("UPDATE rows SET body = x'07' WHERE id = 3");
    expect(
      (
        db.prepare('SELECT count(*) AS rows FROM rows').get() as {
          rows: number;
        }
      ).rows,
    ).toBe(ROWS + 1);
    expect(
      (
        db.prepare('SELECT hex(body) AS body FROM rows WHERE id = 3').get() as {
          body: string;
        }
      ).body,
    ).toBe('07');
    expect(
      (
        db
          .prepare('SELECT length(body) AS n FROM rows WHERE id = 200')
          .get() as { n: number }
      ).n,
    ).toBe(3000);
    // The file itself holds only what the node put there: the source's pages.
    const [file, source] = [readFileSync(cell.dest), readFileSync(cell.source)];
    for (const pgno of cell.asked())
      expect(
        file
          .subarray((pgno - 1) * PAGE, pgno * PAGE)
          .equals(source.subarray((pgno - 1) * PAGE, pgno * PAGE)),
      ).toBe(true);
    expect(statSync(`${cell.dest}-wal`).size).toBeGreaterThan(0);
    // Closing would checkpoint into the file, which this layer refuses; the
    // executor's connection is never the last to close.
    try {
      db.close();
    } catch {}
  });

  test('with the node gone, a page not yet seen cannot be read; pages already seen can', async () => {
    const cell = await paged('delete');
    const db = new Database(cell.dest, { readwrite: true });
    const seen = db
      .prepare('SELECT length(body) AS n FROM rows WHERE id = 10')
      .get() as { n: number };
    expect(seen.n).toBe(3000);
    await cell.stop();
    expect(
      (
        db
          .prepare('SELECT length(body) AS n FROM rows WHERE id = 10')
          .get() as { n: number }
      ).n,
    ).toBe(3000);
    expect(() =>
      db.prepare('SELECT sum(length(body)) FROM rows').get(),
    ).toThrow();
    db.close();
  });

  test('a page the node could not fetch fails that read with an I/O error; asked for again, it arrives', async () => {
    const cell = await paged('delete', { FAIL_ONCE: '40' });
    const db = new Database(cell.dest, { readwrite: true });
    const scan = () =>
      db
        .prepare(
          'SELECT count(*) AS rows, sum(length(body)) AS bytes FROM rows',
        )
        .get() as { rows: number; bytes: number };
    let failure: unknown;
    try {
      scan();
    } catch (error) {
      failure = error;
    }
    expect(
      String((failure as { code?: string } | undefined)?.code),
    ).toStartWith('SQLITE_IOERR');
    expect(scan()).toEqual({ rows: ROWS, bytes: ROWS * 3000 });
    db.close();
  });

  test('other databases in the process are untouched', async () => {
    const cell = await paged('delete');
    const other = new Database(join(cell.dir, 'other.sqlite'), {
      create: true,
    });
    other.run('PRAGMA journal_mode = WAL');
    other.run('CREATE TABLE t (v INTEGER)');
    other.run('INSERT INTO t VALUES (1), (2), (3)');
    expect(
      (
        other.prepare('SELECT sum(v) AS total FROM t').get() as {
          total: number;
        }
      ).total,
    ).toBe(6);
    other.close();
    expect(cell.asked()).toEqual([]);
  });
});
