// Spike 11: the `billing` deployment (native API). Its ledger takes calls
// from the `web` deployment's cells (`deployment:web`) and from the node's
// ingress (the harness reads it back); `bounce` calls back into `web` to
// close a cycle across deployments.

import { cell, namespace, service } from '../../../cell/index';

export const web = service('web', { deployment: 'web' });

export const ledger = namespace('ledger', {
  outbound: 'none',
  callers: ['deployment:web', 'ingress'],
  services: ['web'],
});

export const account = cell(
  (ctx) => {
    ctx.sqlite.run(
      'CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)',
    );
    const insert = ctx.sqlite.query(
      'INSERT OR IGNORE INTO entries (id, amount) VALUES (?1, ?2)',
    );
    const balance = () =>
      ctx.sqlite
        .query<{ total: number | null }>(
          'SELECT sum(amount) AS total FROM entries',
        )
        .get()?.total ?? 0;
    return {
      /** Idempotent by id: a caller retries after an unknown outcome. */
      charge(id: number, amount: number) {
        insert.run(id, amount);
        return { id, balance: balance() };
      },
      has(ids: number[]) {
        const found = ctx.sqlite
          .query<{ id: number }>(
            `SELECT id FROM entries WHERE id IN (${ids.map(() => '?').join(',') || 'NULL'})`,
          )
          .all(...ids);
        return found.map((row) => row.id);
      },
      balance,
      async bounce(key: string) {
        return web
          .cell<{ bounceBack(): unknown }>('agent')
          .get(key)
          .bounceBack();
      },
      async slow(ms: number) {
        await Bun.sleep(ms);
        return { slept: ms };
      },
    };
  },
  { id: 'account', namespace: ledger },
);
