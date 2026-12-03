// Spike 11: the `web` deployment, written against the native API only
// (`@inkibra-cell/cell`). It exercises what the spike adds: named,
// transactional alarms and `onDeploy`; a namespace compiled into the
// release manifest (outbound hosts, callers, limits) with configuration
// resolved per environment; `service()` calls to the `billing` deployment;
// a host-pooled database through Bun's own SQL driver; and `ctx.loader`.

import { SQL } from 'bun';
import {
  CallCycleError,
  cell,
  config,
  database,
  flag,
  namespace,
  secret,
  service,
  setting,
  type Validation,
} from '../../../cell/index';

/** Changes without a release: a flag and a typed setting. */
export const fastLane = flag('fast-lane', { default: false });
export const followUpHours = setting('follow-up-hours', {
  validate: (input: unknown): Validation<number> =>
    typeof input === 'number' &&
    Number.isInteger(input) &&
    input >= 1 &&
    input <= 72
      ? { success: true, data: input }
      : {
          success: false,
          errors: [{ expected: 'an integer 1-72', value: input }],
        },
  // What `typia.json.schema<number & tags.Type<'int32'> & tags.Minimum<1> & tags.Maximum<72>, '3.1'>()` emits.
  schema: {
    version: '3.1',
    schema: { type: 'integer', minimum: 1, maximum: 72 },
    components: {},
  },
  default: 24,
});

/**
 * Where this deployment's agents may send requests: the test sink, resolved
 * when the manifest is compiled (the harness names it), and nowhere in a
 * preview, whose effects stay inside the environment.
 */
export const egress = config('egress', {
  default: { hosts: [process.env.SPIKE_SINK_HOST ?? '127.0.0.1:1'] },
  preview: { hosts: [] as string[] },
});

export const billing = service('billing', { deployment: 'billing' });

export const appDb = database('app', {
  adapter: 'postgres',
  url: secret('APP_DATABASE_URL'),
});

export const agents = namespace('agents', (environment) => ({
  outbound: { hosts: egress.resolve(environment).hosts },
  // The app, the ingress, this deployment's cells, and billing's (its
  // callbacks: the cycle test).
  callers: [
    'app',
    'ingress',
    'namespace:agents',
    'namespace:restricted',
    'deployment:billing',
  ],
  services: ['billing'],
  databases: ['app'],
  limits: { inFlight: 64 },
}));

/** Only the agents may reach the vault, and nothing leaves it. */
export const restricted = namespace('restricted', {
  outbound: 'none',
  callers: ['namespace:agents'],
  limits: { inFlight: 4 },
});

const schema = `
CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS fired (seq INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, at INTEGER NOT NULL, retry INTEGER NOT NULL, scheduled INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS deploys (release TEXT NOT NULL, previous TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS charges (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, state TEXT NOT NULL);
`;

type Firing = {
  seq: number;
  name: string;
  at: number;
  retry: number;
  scheduled: number;
};

export const agent = cell(
  (ctx) => {
    ctx.sqlite.run(schema);
    const insert = ctx.sqlite.query(
      'INSERT OR IGNORE INTO items (id, note) VALUES (?1, ?2)',
    );
    const has = ctx.sqlite.query<{ one: number }>(
      'SELECT 1 AS one FROM items WHERE id = ?1',
    );
    let pool: SQL | undefined;
    const db = () => {
      pool ??= new SQL({ ...appDb.options(), max: 2, idleTimeout: 5 });
      return pool;
    };
    return {
      ping: () => ({ cell: ctx.cell, key: ctx.key, release: ctx.release.id }),
      /** The live values as this cell sees them on this call. */
      live: (subject: string) => ({
        flag: fastLane.evaluate(subject),
        setting: followUpHours.evaluate(subject),
      }),

      // ---- outbound policy and the output gate --------------------------------
      /** Write, then call the sink (an allowed host): it leaves once the write is durable. */
      async post(id: number, sink: string) {
        insert.run(id, 'post');
        const response = await fetch(`${sink}/orders?id=${id}`, {
          method: 'POST',
          body: JSON.stringify({ id }),
        });
        return { id, status: response.status };
      },
      /** A request to a host the namespace does not allow. */
      async postTo(url: string) {
        try {
          await fetch(url, { method: 'POST' });
          return { sent: true };
        } catch (error) {
          return {
            sent: false,
            error:
              error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error),
          };
        }
      },
      missing(ids: number[]) {
        return ids.filter((id) => has.get(id) === null);
      },

      // ---- named alarms ---------------------------------------------------------
      /** Arms alarms inside one transaction with a write; `rollback` undoes both. */
      async arm(
        alarms: { name: string; inMs: number }[],
        rollback: boolean,
        id: number,
      ) {
        await ctx.transaction(async (txn) => {
          insert.run(id, 'arm');
          for (const alarm of alarms)
            ctx.alarms.set(alarm.name, Date.now() + alarm.inMs);
          // Awaiting inside the transaction: the input gate holds every other call.
          await Bun.sleep(5);
          if (rollback) txn.rollback();
        });
        return ctx.alarms.list();
      },
      alarms: () => ctx.alarms.list(),
      fired: () =>
        ctx.sqlite
          .query<Firing>(
            'SELECT seq, name, at, retry, scheduled FROM fired ORDER BY seq',
          )
          .all(),
      deploys: () =>
        ctx.sqlite.query('SELECT release, previous, at FROM deploys').all(),

      // ---- services -------------------------------------------------------------
      /** A local write, then a charge in the other deployment: the call leaves once the write is durable. */
      async charge(id: number, amount: number) {
        ctx.sqlite
          .query(
            'INSERT OR IGNORE INTO charges (id, amount, state) VALUES (?1, ?2, ?3)',
          )
          .run(id, amount, 'charging');
        const result = await billing
          .cell<{
            charge(id: number, amount: number): { id: number; balance: number };
          }>('account')
          .get('main')
          .charge(id, amount);
        ctx.sqlite
          .query("UPDATE charges SET state='charged' WHERE id=?1")
          .run(id);
        return result;
      },
      charges: () =>
        ctx.sqlite
          .query<{ id: number; state: string }>(
            'SELECT id, state FROM charges ORDER BY id',
          )
          .all(),
      /** web.agent -> billing.account.bounce -> web.agent.bounceBack: a cycle across deployments. */
      async bounce() {
        const outcome = await billing
          .cell<{ bounce(key: string): unknown }>('account')
          .get('main')
          .$try.bounce(ctx.key);
        return outcome.ok
          ? { ok: true }
          : {
              ok: false,
              code: outcome.error.code,
              cycle: outcome.error instanceof CallCycleError,
            };
      },
      bounceBack: () => ({ back: true }),
      /** A call whose deadline is shorter than the callee's work. */
      async slowCall(ms: number, deadlineMs: number) {
        const started = Date.now();
        try {
          await billing.call({ cell: 'account', key: 'main' }, 'slow', [ms], {
            deadlineMs,
          });
          return { ok: true, ms: Date.now() - started };
        } catch (error) {
          return {
            ok: false,
            code: (error as { code?: string }).code,
            ms: Date.now() - started,
          };
        }
      },
      /** The other deployment's app process, which sees who called. */
      async appEcho(path: string) {
        const response = await billing.fetch(
          `https://billing.internal${path}`,
          { method: 'POST', body: 'hi' },
        );
        return { status: response.status, body: await response.json() };
      },

      // ---- callers and limits ------------------------------------------------------
      async vault() {
        return restrictedVault.get('v1').secret();
      },
      /** `n` concurrent slow calls to one vault (its namespace allows 4 in flight). */
      async flood(n: number, ms: number) {
        const outcomes = await Promise.all(
          Array.from({ length: n }, () =>
            restrictedVault.get('v2').$try.slow(ms),
          ),
        );
        const codes: Record<string, number> = {};
        for (const outcome of outcomes) {
          const code = outcome.ok ? 'ok' : outcome.error.code;
          codes[code] = (codes[code] ?? 0) + 1;
        }
        return codes;
      },

      // ---- the database --------------------------------------------------------
      /** A local write, then the same id into Postgres through Bun's SQL driver. */
      async dbWrite(id: number) {
        insert.run(id, 'db');
        await db()`INSERT INTO spike_orders (id, cell) VALUES (${id}, ${ctx.key}) ON CONFLICT (id) DO NOTHING`;
        return { id };
      },
      async dbInit() {
        await db()`CREATE TABLE IF NOT EXISTS spike_orders (id BIGINT PRIMARY KEY, cell TEXT NOT NULL)`;
        // The table outlives a run; each run checks only its own rows.
        await db()`DELETE FROM spike_orders`;
        return { ok: true };
      },
      async dbIds() {
        const rows =
          await db()`SELECT id::int AS id FROM spike_orders WHERE cell = ${ctx.key} ORDER BY id`;
        return rows.map((row: { id: number }) => row.id);
      },
      async dbCount() {
        const rows =
          await db()`SELECT count(*)::int AS n FROM spike_orders WHERE cell = ${ctx.key}`;
        return rows[0].n as number;
      },

      // ---- the loader ----------------------------------------------------------
      async loaded(isolation: 'vm' | 'thread', n: number) {
        const code = ctx.loader.load({
          modules: {
            'main.js': `import { square } from 'lib.js';
              export default {
                run(n) { return { squared: square(n), label: typeof env.label === 'function' ? env.label() : 'none' }; },
                async reach(url) { try { await fetch(url); return 'reached'; } catch (e) { return 'refused: ' + e.message; } },
                spin() { for (;;) {} },
              };`,
            'lib.js': 'export const square = (n) => n * n;',
          },
          main: 'main.js',
          // A capability the cell passes (vm: it runs in the cell, as the
          // cell; a thread takes data only).
          env: isolation === 'vm' ? { label: () => `from ${ctx.cell}` } : {},
          isolation,
          timeoutMs: 200,
        });
        try {
          const run = (await code.call('run', [n])) as {
            squared: number;
            label?: string;
          };
          const reach = await code.call('reach', ['http://127.0.0.1:9/']);
          let spin = 'not tried';
          if (isolation === 'vm') {
            try {
              await code.call('spin', []);
              spin = 'returned';
            } catch (error) {
              spin = error instanceof Error ? error.message : String(error);
            }
          }
          return { ...run, reach, spin };
        } finally {
          code.dispose();
        }
      },

      // ---- lifecycle -------------------------------------------------------------
      alarm(info: { name: string; scheduledAt: number; retryCount: number }) {
        ctx.sqlite
          .query(
            'INSERT INTO fired (name, at, retry, scheduled) VALUES (?1, ?2, ?3, ?4)',
          )
          .run(info.name, Date.now(), info.retryCount, info.scheduledAt);
        if (info.name === 'flaky' && info.retryCount < 2)
          throw new Error('flaky alarm');
        // The heartbeat re-arms itself three times after onDeploy armed it.
        if (info.name === 'heartbeat') {
          const beats =
            ctx.sqlite
              .query<{ n: number }>(
                "SELECT count(*) AS n FROM fired WHERE name='heartbeat'",
              )
              .get()?.n ?? 0;
          if (beats < 3) ctx.alarms.set('heartbeat', Date.now() + 300);
        }
      },
      onDeploy(info: { release: { id: string }; previous: string | null }) {
        ctx.sqlite
          .query(
            'INSERT INTO deploys (release, previous, at) VALUES (?1, ?2, ?3)',
          )
          .run(info.release.id, info.previous, Date.now());
        ctx.alarms.set('heartbeat', Date.now() + 200);
      },
    };
  },
  { id: 'agent', namespace: agents, onDeploy: { keys: ['main'] } },
);

export const restrictedVault = cell(
  (ctx) => ({
    secret: () => ({ vault: ctx.key, value: 42 }),
    async slow(ms: number) {
      await Bun.sleep(ms);
      return { slept: ms };
    },
  }),
  { id: 'vault', namespace: restricted },
);
