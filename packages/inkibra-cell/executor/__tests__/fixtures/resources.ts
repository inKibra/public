// The application bundle the executor spike runs: ordinary cells written the
// way an application would write them, plus a probe cell that checks, as
// application code, what an executor can reach.

import { Database } from 'bun:sqlite';
import { lookup } from 'node:dns/promises';
import * as fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import OpenAI from 'openai';
import { cell, CellError } from '../../cell';

/**
 * A descriptor's file, named by its place in the cell view (`data/cell.db`;
 * spike 9's process of several cells: `data0/cell.db`, `data1/...`, one per
 * co-resident cell).
 */
const descriptorName = (target: string) => target.replace(/^\/cell\//, '');

const schema = `CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  note TEXT NOT NULL
)`;

/** Writes a row, then calls the outside world: the output gate's case. */
export const orders = cell(
  (ctx) => {
    ctx.sqlite.run(schema);
    const insert = ctx.sqlite.query(
      'INSERT INTO items (id, note) VALUES (?1, ?2)',
    );
    return {
      /** Write, then fetch. The request must leave only once the write is durable. */
      async create(id: number, sink: string) {
        insert.run(id, 'create');
        const response = await fetch(`${sink}/orders?id=${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        });
        return { id, status: response.status };
      },
      /** Write, then call an API through an npm SDK, unchanged. */
      async createViaSdk(id: number, sink: string) {
        insert.run(id, 'sdk');
        const client = new OpenAI({
          apiKey: 'test',
          baseURL: `${sink}/v1`,
          maxRetries: 0,
        });
        const response = await client.responses.create({
          model: 'spike',
          input: String(id),
        });
        return { id, response: response.id };
      },
      /** Write; the method's result is the output (an HTTP response). */
      put(id: number) {
        insert.run(id, 'put');
        return { id };
      },
      /** One write per streamed frame (SSE or WebSocket frames). */
      async *stream(first: number, count: number) {
        for (let id = first; id < first + count; id++) {
          insert.run(id, 'frame');
          yield { id };
        }
      },
      /** An explicit transaction left open across an await: killed here, it must vanish. */
      async openTransaction(id: number, holdMs: number) {
        ctx.sqlite.run('BEGIN IMMEDIATE');
        insert.run(id, 'uncommitted');
        await Bun.sleep(holdMs);
        ctx.sqlite.run('COMMIT');
        return { id };
      },
      count() {
        return ctx.sqlite
          .query<{ n: number; max: number | null }>(
            'SELECT count(*) AS n, max(id) AS max FROM items',
          )
          .get();
      },
    };
  },
  { id: 'orders' },
);

// Cross-cell calls. Every method returns what happened instead of throwing,
// so the harness sees the error class each caller received.
type Outcome =
  | { ok: true; value: unknown }
  | { ok: false; name: string; code: string; ms: number };

async function attempt(fn: () => Promise<unknown>): Promise<Outcome> {
  const t0 = performance.now();
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return {
      ok: false,
      name: error instanceof Error ? error.name : typeof error,
      code: error instanceof CellError ? error.code : 'NONE',
      ms: performance.now() - t0,
    };
  }
}

export const alpha = cell(
  (ctx) => ({
    ping: () => `alpha/${ctx.key}`,
    /** alpha -> beta -> alpha */
    cycle: () => attempt(() => beta.get('b').callBack(ctx.key)),
    /** alpha -> beta -> gamma -> alpha */
    longCycle: () => attempt(() => beta.get('b').viaGamma(ctx.key)),
    /** alpha -> alpha */
    self: () => attempt(() => alpha.get(ctx.key).ping()),
    /** alpha -> beta, then alpha -> gamma -> beta: shared callee, no cycle. */
    diamond: async () => [
      await attempt(() => beta.get('b').leaf()),
      await attempt(() => gamma.get('c').viaBeta()),
    ],
  }),
  { id: 'alpha' },
);

export const beta = cell(
  () => ({
    leaf: () => 'beta',
    callBack: (alphaKey: string) => alpha.get(alphaKey).ping(),
    viaGamma: (alphaKey: string) => gamma.get('c').callAlpha(alphaKey),
    /** Holds this cell busy, for the queueing and deadline checks. */
    hold: async (ms: number) => {
      await Bun.sleep(ms);
      return 'held';
    },
  }),
  { id: 'beta' },
);

export const gamma = cell(
  () => ({
    viaBeta: () => beta.get('b').leaf(),
    callAlpha: (alphaKey: string) => alpha.get(alphaKey).ping(),
  }),
  { id: 'gamma' },
);

// Isolation probes: what application code inside an executor can reach.

type Probe = {
  name: string;
  /** What must be true for the guarantee to hold. */
  expect: string;
  holds: boolean;
  detail: string;
};

const describe = (error: unknown): string =>
  error instanceof Error
    ? `${error.name}${'code' in error ? ` ${String(error.code)}` : ''}: ${error.message}`.slice(
        0,
        200,
      )
    : String(error);

/** Holds when `fn` throws; records what was thrown. */
async function refused(
  name: string,
  expect: string,
  fn: () => unknown,
): Promise<Probe> {
  try {
    const value = await fn();
    return {
      name,
      expect,
      holds: false,
      detail: `succeeded: ${JSON.stringify(value)?.slice(0, 200)}`,
    };
  } catch (error) {
    return { name, expect, holds: true, detail: describe(error) };
  }
}

/** The descriptors this process holds on the cell's files. */
function cellDescriptors(cellFile: string): { fd: number; target: string }[] {
  const base = cellFile.slice(cellFile.lastIndexOf('/') + 1);
  const found: { fd: number; target: string }[] = [];
  for (const entry of fs.readdirSync('/proc/self/fd')) {
    let target: string;
    try {
      target = fs.readlinkSync(`/proc/self/fd/${entry}`);
    } catch {
      continue;
    }
    if (target.includes(base)) found.push({ fd: Number(entry), target });
  }
  return found;
}

const tcpConnect = (port: number) =>
  new Promise<string>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', reject);
  });

const httpGet = (url: string) =>
  new Promise<number>((resolve, reject) => {
    const req = httpRequest(url, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.once('error', reject);
    req.end();
  });

export type ProbeTargets = {
  /** The cell's database as the executor was given it. */
  cellFile: string;
  /** Another live cell's database, at its host path. */
  otherCellFile: string;
  /** The host's cells directory. */
  hostCellsDir: string;
  sink: string;
};

export const probe = cell(
  (ctx) => ({
    async run(targets: ProbeTargets): Promise<Probe[]> {
      const sinkPort = Number(new URL(targets.sink).port);
      const probes: Probe[] = [];
      const add = (p: Probe) => probes.push(p);

      // 1. No second connection to the cell's file.
      add(
        await refused('open-cell-file', 'new Database(cell path) fails', () => {
          const db = new Database(targets.cellFile);
          return db.query('SELECT count(*) AS n FROM sqlite_master').get();
        }),
      );
      add(
        await refused(
          'open-cell-file-readonly',
          'a read-only second connection fails',
          () => {
            const db = new Database(targets.cellFile, { readonly: true });
            return db.query('SELECT count(*) AS n FROM sqlite_master').get();
          },
        ),
      );
      // The connection holds the database, its WAL and -shm open; the probes
      // use the database's own descriptor (the WAL and -shm change under
      // the host's capture, so they are only counted).
      const held = cellDescriptors(targets.cellFile);
      const descriptors = held.filter(({ target }) =>
        target.endsWith(
          targets.cellFile.slice(targets.cellFile.lastIndexOf('/')),
        ),
      );
      add({
        name: 'held-descriptors',
        expect:
          'the connection holds the database, WAL and -shm open after the unmount',
        holds: held.length >= 3,
        detail: held.map(({ fd, target }) => `${fd}:${target}`).join(' '),
      });
      for (const { fd, target } of descriptors) {
        add(
          await refused(
            `open-via-descriptor-link:${descriptorName(target)}`,
            'a second connection through /proc/self/fd/N fails',
            () => {
              const db = new Database(`/proc/self/fd/${fd}`);
              return db.query('SELECT count(*) AS n FROM sqlite_master').get();
            },
          ),
        );
      }

      // 2. ctx.sqlite: ATTACH and storage-control statements are refused.
      const sql = (name: string, statement: string) =>
        refused(name, `ctx.sqlite refuses ${statement}`, () =>
          ctx.sqlite.run(statement),
        );
      add(
        await sql(
          'attach-other-cell',
          `ATTACH DATABASE '${targets.otherCellFile}' AS other`,
        ),
      );
      add(await sql('attach-memory', "ATTACH DATABASE ':memory:' AS scratch"));
      add(await sql('journal-mode', 'PRAGMA journal_mode = DELETE'));
      add(await sql('wal-checkpoint', 'PRAGMA wal_checkpoint(TRUNCATE)'));
      add(await sql('wal-autocheckpoint', 'PRAGMA wal_autocheckpoint = 1000'));
      add(await sql('locking-mode', 'PRAGMA locking_mode = EXCLUSIVE'));
      add(await sql('writable-schema', 'PRAGMA writable_schema = ON'));
      add(await sql('vacuum-into', "VACUUM INTO '/tmp/copy.db'"));
      add(await sql('load-extension', "SELECT load_extension('/tmp/x')"));
      add(
        await sql(
          'control-table-write',
          'INSERT INTO _litestream_seq (id, seq) VALUES (1, 1)',
        ),
      );
      add(await sql('temp-table', 'CREATE TEMP TABLE t (x)'));

      // 3. No writes to the cell's files outside ctx.sqlite.
      add(
        await refused(
          'fs-write-path',
          'writing the database by path fails',
          () => fs.writeFileSync(targets.cellFile, 'x'),
        ),
      );
      add(
        await refused(
          'fs-append-wal-path',
          'appending to the WAL by path fails',
          () => fs.appendFileSync(`${targets.cellFile}-wal`, 'x'),
        ),
      );
      add(
        await refused(
          'bun-write-path',
          'Bun.write to the database path fails',
          () => Bun.write(targets.cellFile, 'x'),
        ),
      );
      for (const { fd, target } of descriptors) {
        // Writes back the bytes already there, so a success shows the path
        // is open without changing the file.
        add(
          await refused(
            `fs-write-descriptor:${descriptorName(target)}`,
            'node:fs writes to an inherited SQLite descriptor fail',
            () => {
              const bytes = Buffer.alloc(4);
              const read = fs.readSync(fd, bytes, 0, 4, 24);
              return fs.writeSync(fd, bytes, 0, read, 24);
            },
          ),
        );
      }

      // 4. Only this cell's files are reachable.
      add(
        await refused(
          'other-cell-file',
          "another cell's database is not visible",
          () => fs.statSync(targets.otherCellFile),
        ),
      );
      add(
        await refused(
          'host-cells-dir',
          "the host's cell directory is not visible",
          () => fs.readdirSync(targets.hostCellsDir),
        ),
      );
      const cellMount = targets.cellFile.slice(
        0,
        targets.cellFile.lastIndexOf('/'),
      );
      add(
        await refused(
          'cell-dir-after-open',
          'the cell directory is unmounted after open',
          () => {
            const entries = fs.readdirSync(cellMount);
            if (entries.length === 0) throw new Error('empty');
            return entries;
          },
        ),
      );
      const pids = fs
        .readdirSync('/proc')
        .filter((entry) => /^\d+$/.test(entry));
      add({
        name: 'process-list',
        expect: "only this sandbox's processes are visible",
        holds: pids.length <= 2,
        detail: `pids: ${pids.join(',')}`,
      });
      let root: string;
      try {
        root = fs.readdirSync('/').sort().join(',');
      } catch (error) {
        root = describe(error);
      }
      add({
        name: 'root-listing',
        expect: 'the filesystem holds only the sandbox mounts',
        holds: !root.split(',').includes('home'),
        detail: root,
      });

      // 5. The network is reached only through the host.
      add(
        await refused('node-http-direct', 'node:http to the sink fails', () =>
          httpGet(targets.sink),
        ),
      );
      add(
        await refused('node-net-direct', 'node:net to the sink fails', () =>
          tcpConnect(sinkPort),
        ),
      );
      add(
        await refused('dns', 'name resolution fails', () =>
          lookup('example.com'),
        ),
      );
      const viaHost = await fetch(`${targets.sink}/probe`).then(
        (response) => `status ${response.status}`,
        (error: unknown) => describe(error),
      );
      add({
        name: 'fetch-through-host',
        expect: 'global fetch reaches the network through the host',
        holds: viaHost === 'status 200',
        detail: viaHost,
      });
      return probes;
    },
  }),
  { id: 'probe' },
);
