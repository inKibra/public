// The application the multi-host spike runs: a ledger cell whose every
// write is idempotent by id (callers retry after a fence or an unknown
// outcome), and three cells that call each other across hosts.

import { cell, CellError } from '../../../executor/cell';

const schema = `CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  note TEXT NOT NULL
)`;

export const ledger = cell(
  (ctx) => {
    ctx.sqlite.run(schema);
    const insert = ctx.sqlite.query(
      'INSERT OR IGNORE INTO items (id, note) VALUES (?1, ?2)',
    );
    const has = ctx.sqlite.query<{ one: number }>(
      'SELECT 1 AS one FROM items WHERE id = ?1',
    );
    return {
      /** Write; the method's result is the output. */
      put(id: number) {
        insert.run(id, 'put');
        return { id };
      },
      /** Write, then call the outside world: the request leaves only once the write is durable. */
      async create(id: number, sink: string) {
        insert.run(id, 'create');
        const response = await fetch(`${sink}/orders?id=${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        });
        return { id, status: response.status };
      },
      /** One write per streamed frame. */
      async *stream(first: number, count: number) {
        for (let id = first; id < first + count; id++) {
          insert.run(id, 'frame');
          yield { id };
        }
      },
      /** Which of `ids` this cell does not hold. */
      missing(ids: number[]) {
        return ids.filter((id) => has.get(id) === null);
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
  { id: 'ledger' },
);

// Cross-cell calls. Every method returns what happened instead of throwing,
// so the harness sees the error each caller received and how long it took.
type Outcome =
  | { ok: true; value: unknown; ms: number }
  | { ok: false; name: string; code: string; ms: number };

async function attempt(fn: () => Promise<unknown>): Promise<Outcome> {
  const t0 = performance.now();
  try {
    const value = await fn();
    return { ok: true, value, ms: performance.now() - t0 };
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
    /** alpha -> beta, then alpha -> gamma -> beta: a shared callee, not a cycle. */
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

// Spike 10: a cell that can misbehave, so its neighbours in the same
// executor process can be measured while it does. `ping` is a neighbour's
// ordinary write; the rest are the faults.
export const tenant = cell(
  (ctx) => {
    ctx.sqlite.run(schema);
    const insert = ctx.sqlite.query(
      'INSERT OR IGNORE INTO items (id, note) VALUES (?1, ?2)',
    );
    /** What `leak` keeps alive: the cell's own state, never released. */
    const retained: number[][] = [];
    const busy = (ms: number) => {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        // spin
      }
    };
    return {
      ping(id: number) {
        insert.run(id, 'ping');
        return { id };
      },
      /** Keeps `mib` more MiB alive (arrays of numbers on the JavaScript heap). */
      leak(mib: number) {
        for (let i = 0; i < mib * 16; i++)
          retained.push(new Array<number>(8192).fill(i + 0.5));
        return { retainedMib: retained.length / 16 };
      },
      /** Holds the thread for `ms`, synchronously: nothing in the process runs meanwhile. */
      spin(ms: number) {
        busy(ms);
        return { spun: ms };
      },
      /** Uses the thread in 40 ms bursts for `ms`, yielding between them. */
      async burn(ms: number) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          busy(40);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        return { burned: ms };
      },
      /** `ms` of synchronous work per call (a flood's unit). */
      work(ms: number) {
        busy(ms);
        return { worked: ms };
      },
      /** Arms the alarm now; its handler never finishes. */
      async stuck() {
        ctx.alarms.set('stuck', Date.now());
        return { armed: true };
      },
      async alarm() {
        await new Promise(() => {});
      },
    };
  },
  { id: 'tenant' },
);
