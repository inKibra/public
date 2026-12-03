// Spike 12: the application the release scenario rolls out. Each build
// names its release (`--define __RELEASE__='"v2"'`), so every answer says
// which release served it; `--define __BROKEN__=true` builds a release
// whose `hit` fails, for the controller to pause.

import { cell, namespace } from '../../../cell/index';

declare const __RELEASE__: string;
declare const __BROKEN__: boolean;

/** This process (its pid is the same in every sandbox). */
const PROCESS = crypto.randomUUID();

/** The namespace's limits come from the deploy-time environment, as a policy-only change would set them. */
export const counters = namespace('counters', (environment) => ({
  outbound:
    environment.vars.COUNTERS_OUTBOUND === undefined
      ? 'none'
      : { hosts: environment.vars.COUNTERS_OUTBOUND.split(',') },
  callers: ['ingress', 'app'],
  limits: {
    inFlight: 64,
    ...(environment.vars.COUNTERS_CELLS_PER_PROCESS === undefined
      ? {}
      : {
          cellsPerProcess: Number(environment.vars.COUNTERS_CELLS_PER_PROCESS),
        }),
  },
}));

export const counter = cell(
  (ctx) => {
    ctx.sqlite.run(
      'CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, release TEXT NOT NULL)',
    );
    ctx.sqlite.run(
      'CREATE TABLE IF NOT EXISTS fired (name TEXT NOT NULL, at_ms INTEGER NOT NULL)',
    );
    const insert = ctx.sqlite.query(
      'INSERT OR IGNORE INTO hits (id, release) VALUES (?1, ?2)',
    );
    return {
      /** Idempotent by id: a client retries after an unknown outcome. */
      hit(id: number) {
        if (__BROKEN__) throw new Error(`release ${__RELEASE__} is broken`);
        insert.run(id, __RELEASE__);
        return { release: __RELEASE__ };
      },
      /** Spike 12's checkpoint scenario: an alarm a copy must hold while paused. */
      arm(name: string, inMs: number) {
        ctx.alarms.set(name, Date.now() + inMs);
        return ctx.alarms.list();
      },
      async alarm(info: { name: string }) {
        // Spike 12's deadline scenario: the first firing of `hang` never
        // finishes (it records that it started, then waits forever); later
        // ones complete.
        if (
          info.name === 'hang' &&
          ctx.sqlite
            .query<{ n: number }>(
              "SELECT count(*) AS n FROM fired WHERE name = 'hang-started'",
            )
            .get()?.n === 0
        ) {
          ctx.sqlite
            .query('INSERT INTO fired (name, at_ms) VALUES (?1, ?2)')
            .run('hang-started', Date.now());
          await new Promise(() => {});
        }
        ctx.sqlite
          .query('INSERT INTO fired (name, at_ms) VALUES (?1, ?2)')
          .run(info.name, Date.now());
      },
      fired() {
        return ctx.sqlite
          .query<{ name: string; at_ms: number }>(
            'SELECT name, at_ms FROM fired ORDER BY at_ms',
          )
          .all();
      },
      /** An outbound effect a copy with effects off must refuse. */
      async ping(url: string) {
        const response = await fetch(url);
        return { status: response.status };
      },
      /** The cell as its own code sees it, and the process it runs in. */
      whoami() {
        return { key: ctx.key, process: PROCESS, release: __RELEASE__ };
      },
      read() {
        return {
          release: __RELEASE__,
          ids: ctx.sqlite
            .query<{ id: number }>('SELECT id FROM hits ORDER BY id')
            .all()
            .map((row) => row.id),
        };
      },
    };
  },
  { id: 'counter', namespace: counters },
);
