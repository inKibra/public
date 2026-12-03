// The services drill's `billing` deployment (drills/services.ts): an
// `account` cell that `web` charges through `service()`.

import { cell, namespace } from '../../../../cell/index';

const ledger = namespace('ledger', {
  outbound: 'none',
  callers: ['deployment:web', 'app'],
  limits: { inFlight: 32 },
});

export const account = cell(
  (ctx) => {
    ctx.sqlite.run(
      'CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)',
    );
    return {
      /** Idempotent by id. */
      charge(id: number, amount: number) {
        ctx.sqlite
          .query('INSERT OR IGNORE INTO entries (id, amount) VALUES (?1, ?2)')
          .run(id, amount);
        return { id };
      },
      ids() {
        return ctx.sqlite
          .query<{ id: number }>('SELECT id FROM entries ORDER BY id')
          .all()
          .map((row) => row.id);
      },
    };
  },
  { id: 'account', namespace: ledger },
);
