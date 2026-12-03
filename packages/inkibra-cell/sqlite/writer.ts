// The Bun process of the storage handoff spike: a separate process that
// writes (or reads) the cell's database with bun:sqlite while the Rust host
// captures it with celld-ltx. The host drives it with one text command per
// stdin line and reads one JSON reply per command from stdout.
//
// usage: bun writer.ts <db-path> --guard=<libcellguard path>|none
//          [--busy-timeout=ms] [--synchronous=NORMAL|FULL]

import { SQLiteError } from 'bun:sqlite';
import {
  isDenied,
  openCellDatabase,
  RestrictedSqlite,
  UnfinishedWriteError,
} from './restricted-sqlite';

const [dbPath, ...flags] = process.argv.slice(2);
if (dbPath === undefined) {
  console.error(
    'usage: bun writer.ts <db-path> --guard=<libcellguard path>|none [--busy-timeout=ms] [--synchronous=NORMAL|FULL]',
  );
  process.exit(2);
}
const flag = (name: string): string | undefined =>
  flags.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);

const busyTimeoutMs = Number(flag('busy-timeout') ?? '5000');
const synchronous = flag('synchronous') === 'FULL' ? 'FULL' : 'NORMAL';
const guard = flag('guard');
if (guard === undefined) {
  console.error('writer.ts: --guard=<path> or --guard=none is required');
  process.exit(2);
}
const { db: raw, state } = openCellDatabase(dbPath, {
  busyTimeoutMs,
  synchronous,
  guardPath: guard === 'none' ? undefined : guard,
});
const sqlite = new RestrictedSqlite(raw);

const nowUs = (): number => (performance.timeOrigin + performance.now()) * 1000;
const reply = (op: string, body: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ op, ...body })}\n`);
};
const isBusy = (error: unknown): boolean =>
  error instanceof SQLiteError &&
  (error.code === 'SQLITE_BUSY' ||
    error.code?.startsWith('SQLITE_BUSY_') === true);
const errorText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** Gives up on a statement that stays SQLITE_BUSY this long across retries. */
const BUSY_RETRY_LIMIT_US = 30_000_000;

/** Runs `fn`, retrying SQLITE_BUSY (reachable with a short busy timeout) and counting the retries. */
function withBusyRetry<T>(
  fn: () => T,
  stats: { busy: number; busyWaitUs: number },
): T {
  const started = nowUs();
  for (;;) {
    try {
      return fn();
    } catch (error) {
      if (!isBusy(error) || nowUs() - started > BUSY_RETRY_LIMIT_US)
        throw error;
      stats.busy += 1;
      const slept = nowUs();
      Bun.sleepSync(1);
      stats.busyWaitUs += nowUs() - slept;
    }
  }
}

const blob = (bytes: number): Uint8Array =>
  crypto.getRandomValues(new Uint8Array(bytes));

/** Waits `us` microseconds. Bun.sleepSync truncates below 1 ms, so the remainder spins. */
function pause(us: number): void {
  const until = performance.now() + us / 1000;
  if (us >= 1000) Bun.sleepSync(Math.floor(us / 1000));
  while (performance.now() < until) {
    // spin
  }
}

function createSchema(): void {
  sqlite.run(`CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY,
    k TEXT NOT NULL,
    v BLOB NOT NULL,
    n INTEGER NOT NULL
  )`);
  sqlite.run('CREATE INDEX IF NOT EXISTS items_k ON items (k)');
  sqlite.run(
    'CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)',
  );
}

let held = false;

function handle(line: string): boolean {
  const [op = '', ...args] = line.trim().split(/\s+/);
  const num = (index: number, fallback: number): number =>
    Number(args[index] ?? fallback);
  const stats = { busy: 0, busyWaitUs: 0 };
  try {
    switch (op) {
      case 'state':
        reply(op, {
          ok: true,
          ...state,
          bun: Bun.version,
          bunRevision: Bun.revision,
          pid: process.pid,
        });
        return true;
      case 'schema':
        createSchema();
        reply(op, { ok: true });
        return true;
      case 'single': {
        // n autocommit single-row inserts: the commit-latency workload.
        const n = num(0, 100);
        const bytes = num(1, 100);
        const insert = sqlite.query(
          'INSERT INTO items (k, v, n) VALUES (?1, ?2, ?3)',
        );
        const commitUs: number[] = [];
        let lastId = 0;
        for (let i = 0; i < n; i += 1) {
          const value = blob(bytes);
          const started = nowUs();
          const result = withBusyRetry(
            () => insert.run(`single-${i}`, value, i),
            stats,
          );
          commitUs.push(nowUs() - started);
          lastId = Number(result.lastInsertRowid);
        }
        reply(op, { ok: true, n, commitUs, lastId, ...stats });
        return true;
      }
      case 'txn': {
        // Multi-statement transactions: insert, update and delete in one commit.
        const n = num(0, 10);
        const insert = sqlite.query(
          'INSERT INTO items (k, v, n) VALUES (?1, ?2, ?3)',
        );
        const bump = sqlite.query(
          'INSERT INTO counters (name, value) VALUES (?1, 1) ON CONFLICT (name) DO UPDATE SET value = value + 1',
        );
        const touch = sqlite.query(
          'UPDATE items SET n = n + 1 WHERE id IN (SELECT id FROM items ORDER BY id DESC LIMIT 3)',
        );
        const trim = sqlite.query(
          'DELETE FROM items WHERE id = (SELECT min(id) FROM items)',
        );
        const one = sqlite.transaction((round: number) => {
          for (let j = 0; j < 5; j += 1)
            insert.run(`txn-${round}-${j}`, blob(200), j);
          bump.run('txn');
          touch.run();
          trim.run();
        });
        const commitUs: number[] = [];
        for (let i = 0; i < n; i += 1) {
          const started = nowUs();
          withBusyRetry(() => one(i), stats);
          commitUs.push(nowUs() - started);
        }
        reply(op, { ok: true, n, commitUs, ...stats });
        return true;
      }
      case 'big': {
        // One large transaction that grows the WAL well past the page cache.
        const rows = num(0, 20_000);
        const bytes = num(1, 1024);
        const insert = sqlite.query(
          'INSERT INTO items (k, v, n) VALUES (?1, ?2, ?3)',
        );
        const all = sqlite.transaction(() => {
          for (let i = 0; i < rows; i += 1)
            insert.run(`big-${i}`, blob(bytes), i);
        });
        const started = nowUs();
        withBusyRetry(() => all(), stats);
        reply(op, { ok: true, rows, commitUs: [nowUs() - started], ...stats });
        return true;
      }
      case 'hold': {
        // Open a write transaction, write `rows` rows (spilling frames into
        // the WAL once they exceed the page cache), and do not commit.
        const rows = num(0, 30_000);
        const bytes = num(1, 1024);
        sqlite.run('BEGIN IMMEDIATE');
        held = true;
        const insert = sqlite.query(
          'INSERT INTO items (k, v, n) VALUES (?1, ?2, ?3)',
        );
        for (let i = 0; i < rows; i += 1)
          insert.run(`held-${i}`, blob(bytes), i);
        reply(op, { ok: true, holding: true, rows });
        return true;
      }
      case 'commit':
      case 'rollback':
        sqlite.run(op === 'commit' ? 'COMMIT' : 'ROLLBACK');
        held = false;
        reply(op, { ok: true });
        return true;
      case 'stream': {
        // n autocommit inserts, one event per commit, for capture lag and
        // for faults that land mid-stream. The event carries the row id the
        // commit acknowledged and the wall-clock time the commit returned.
        const n = num(0, 1000);
        const bytes = num(1, 100);
        const gapUs = num(2, 0);
        const insert = sqlite.query(
          'INSERT INTO items (k, v, n) VALUES (?1, ?2, ?3)',
        );
        const commitUs: number[] = [];
        let lastId = 0;
        for (let i = 0; i < n; i += 1) {
          const value = blob(bytes);
          const started = nowUs();
          const result = withBusyRetry(
            () => insert.run(`stream-${i}`, value, i),
            stats,
          );
          const done = nowUs();
          commitUs.push(done - started);
          lastId = Number(result.lastInsertRowid);
          process.stdout.write(
            `{"ev":"commit","id":${lastId},"tUs":${done}}\n`,
          );
          if (gapUs > 0) pause(gapUs);
        }
        reply(op, { ok: true, n, commitUs, lastId, ...stats });
        return true;
      }
      case 'readhold': {
        // A long read transaction: pins a WAL read mark until `release`.
        sqlite.run('BEGIN');
        const row = sqlite.query('SELECT count(*) AS c FROM items').values()[0];
        held = true;
        reply(op, { ok: true, rows: Number(row?.[0] ?? 0) });
        return true;
      }
      case 'release':
        sqlite.run('COMMIT');
        held = false;
        reply(op, { ok: true });
        return true;
      case 'readloop': {
        // Concurrent short reads for `ms` milliseconds.
        const ms = num(0, 1000);
        const count = sqlite.query(
          'SELECT count(*), coalesce(sum(n), 0) FROM items',
        );
        const until = performance.now() + ms;
        let reads = 0;
        let errors = 0;
        const readUs: number[] = [];
        while (performance.now() < until) {
          const started = nowUs();
          try {
            withBusyRetry(() => count.values(), stats);
            reads += 1;
          } catch {
            errors += 1;
          }
          readUs.push(nowUs() - started);
        }
        reply(op, { ok: true, reads, errors, readUs, ...stats });
        return true;
      }
      case 'denied': {
        // Every statement the executor must refuse, and some it must allow.
        // The guard's authorizer decides; each runs with every statement in it.
        const mustDeny = [
          'PRAGMA journal_mode = DELETE',
          'pragma main.journal_mode=wal',
          'PRAGMA wal_checkpoint(TRUNCATE)',
          'PRAGMA wal_autocheckpoint = 1000',
          'PRAGMA locking_mode = EXCLUSIVE',
          'PRAGMA synchronous = OFF',
          "ATTACH DATABASE '/tmp/elsewhere.db' AS other",
          'DETACH other',
          'VACUUM',
          "VACUUM INTO '/tmp/copy.db'",
          "SELECT load_extension('evil')",
          'DELETE FROM _litestream_seq',
          'DROP TABLE "_litestream_lock"',
          "DELETE FROM '_litestream_seq'",
          'SELECT "load_extension"(\'evil\')',
          'SELECT * FROM pragma_journal_mode',
          '/* hidden */ PRAGMA\njournal_mode=OFF',
          'SELECT 1; PRAGMA wal_checkpoint',
          'DROP TABLE _litestream_seq; CREATE TABLE _litestream_seq (x TEXT)',
          'ALTER TABLE _litestream_seq RENAME TO hidden',
          'CREATE TRIGGER t AFTER INSERT ON _litestream_seq BEGIN SELECT 1; END',
          'CREATE VIEW v AS SELECT * FROM _litestream_seq; SELECT * FROM v',
          'UPDATE _litestream_seq SET seq = 0',
          'CREATE TEMP TABLE scratch (x)',
          'CREATE VIRTUAL TABLE r USING rtree(id, a, b)',
        ];
        const mustAllow = [
          'PRAGMA table_info(items)',
          'PRAGMA foreign_keys = ON',
          'PRAGMA data_version',
          "SELECT 'PRAGMA journal_mode=DELETE; VACUUM' AS text",
          'SELECT count(*) AS "vacuum" FROM items',
          'SELECT sqlite_version()',
          "BEGIN; INSERT INTO counters (name, value) VALUES ('policy', 1) ON CONFLICT (name) DO UPDATE SET value = value + 1; COMMIT",
          'SAVEPOINT s; RELEASE s',
          'ANALYZE',
        ];
        const denied: string[] = [];
        const leaked: string[] = [];
        for (const sql of mustDeny) {
          try {
            sqlite.run(sql);
            leaked.push(sql);
          } catch (error) {
            if (isDenied(error)) denied.push(sql);
            else leaked.push(`${sql} (${errorText(error)})`);
          }
        }
        const refused: string[] = [];
        for (const sql of mustAllow) {
          try {
            sqlite.run(sql);
          } catch (error) {
            refused.push(`${sql} (${errorText(error)})`);
          }
        }
        // Bun's own grouping API must keep working under the guard.
        try {
          sqlite.transaction(() => sqlite.run('SELECT 1'))();
        } catch (error) {
          refused.push(`db.transaction() (${errorText(error)})`);
        }
        reply(op, {
          ok: leaked.length === 0 && refused.length === 0,
          denied,
          leaked,
          refused,
        });
        return true;
      }
      case 'output': {
        // One handler step that ends in an output request: do the work, then
        // ask the host to publish, as `fetch()` through the broker would. The
        // reply is the request: what it covers and the fingerprint.
        //   write             autocommit insert, then output
        //   read              read only, then output (fingerprint unchanged)
        //   returning         RETURNING cursor still open at output time: the
        //                     shim must refuse; finish it, then output
        //   die-after-commit  commit, then SIGKILL before the request
        const kind = args[0] ?? 'write';
        const ids: number[] = [];
        let refusedWhileOpen = false;
        if (kind === 'write' || kind === 'die-after-commit') {
          const result = sqlite
            .query('INSERT INTO items (k, v, n) VALUES (?1, ?2, ?3)')
            .run(`gate-${kind}`, blob(100), 0);
          ids.push(Number(result.lastInsertRowid));
          if (kind === 'die-after-commit') process.kill(process.pid, 'SIGKILL');
        } else if (kind === 'read') {
          sqlite.query('SELECT count(*) FROM items').values();
        } else if (kind === 'returning') {
          const open = sqlite
            .query<{ id: number }>(
              "INSERT INTO items (k, v, n) VALUES ('gate-ret', x'00', 0), ('gate-ret', x'00', 1) RETURNING id",
            )
            .iterate();
          const first = open.next();
          if (!first.done) ids.push(first.value.id);
          try {
            sqlite.outputTicket();
          } catch (error) {
            refusedWhileOpen = error instanceof UnfinishedWriteError;
          }
          for (const row of open) ids.push(row.id);
        } else {
          throw new Error(`unknown output kind ${kind}`);
        }
        const ticket = sqlite.outputTicket();
        reply(op, {
          ok: true,
          kind,
          ids,
          fingerprint: ticket.fingerprint,
          refusedWhileOpen,
          tUs: nowUs(),
        });
        return true;
      }
      case 'returning': {
        // The output gate's unfinished-write check: an open RETURNING cursor
        // in autocommit mode holds a write transaction that inTransaction
        // cannot see.
        const cursor = sqlite
          .query(
            "INSERT INTO items (k, v, n) VALUES ('ret-1', x'00', 0), ('ret-2', x'00', 0) RETURNING id",
          )
          .iterate();
        cursor.next();
        const open = {
          inTransaction: raw.inTransaction,
          txnState: sqlite.txnState(),
          unfinished: sqlite.hasUnfinishedImplicitWrite(),
        };
        for (const _ of cursor) {
          // finish the statement
        }
        const finished = {
          inTransaction: raw.inTransaction,
          txnState: sqlite.txnState(),
          unfinished: sqlite.hasUnfinishedImplicitWrite(),
        };
        sqlite.run('BEGIN');
        sqlite.run("INSERT INTO items (k, v, n) VALUES ('ret-3', x'00', 0)");
        const explicit = {
          inTransaction: raw.inTransaction,
          txnState: sqlite.txnState(),
          unfinished: sqlite.hasUnfinishedImplicitWrite(),
        };
        sqlite.run('COMMIT');
        reply(op, {
          ok:
            open.unfinished &&
            !finished.unfinished &&
            !explicit.unfinished &&
            explicit.txnState === 2,
          result: { open, finished, explicit },
        });
        return true;
      }
      case 'raw': {
        // The adversary: SQL that bypasses the executor's policy, to observe
        // what the policy protects against. A real executor has no such path.
        const sql = line.trim().slice(3).trim();
        const started = nowUs();
        const result = raw.query(sql).values();
        reply(op, { ok: true, sql, result, elapsedUs: nowUs() - started });
        return true;
      }
      case 'exec': {
        // The adversary again, for several statements at once.
        const sql = line.trim().slice(4).trim();
        raw.run(sql);
        reply(op, { ok: true, sql });
        return true;
      }
      case 'quit':
        if (held) raw.run('ROLLBACK');
        raw.close();
        reply(op, { ok: true });
        return false;
      default:
        reply(op, { ok: false, error: `unknown command: ${line}` });
        return true;
    }
  } catch (error) {
    reply(op, {
      ok: false,
      error: errorText(error),
      busyError: isBusy(error),
      ...stats,
    });
    return true;
  }
}

reply('ready', { ok: true, pid: process.pid });
for await (const line of console) {
  if (line.trim() === '') continue;
  if (!handle(line)) break;
}
process.exit(0);
