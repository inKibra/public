// The migrations drill's application (drills/migrations.ts): one `account`
// cell. `--define __STORAGE__='"v2"'` builds the release for that storage
// version; each release's code reads and writes its own version's columns.
import { cell, namespace } from '../../../../cell/index';
import { accountStorage as v1 } from './storage-v1';
import { accountStorage as v2 } from './storage-v2';
import { accountStorage as v3 } from './storage-v3';
import { accountStorage as v3Broken } from './storage-v3-broken';
import { accountStorage as v4 } from './storage-v4';

declare const __STORAGE__: 'v1' | 'v2' | 'v3' | 'v3-broken' | 'v4';

const accounts = namespace('accounts', () => ({
  outbound: 'none',
  callers: ['ingress', 'app'],
  limits: { inFlight: 64 },
}));
const storage = { v1, v2, v3, 'v3-broken': v3Broken, v4 }[__STORAGE__];
const has = {
  meta: __STORAGE__ === 'v1' || __STORAGE__ === 'v2',
  kind: __STORAGE__ !== 'v1',
  cents: __STORAGE__ === 'v4',
};

export const account = cell(
  (ctx) => ({
    /** Idempotent by id. `kind` goes where this version keeps it: `meta` (v1), both (v2), or `kind`. */
    add(id: number, amount: number, kind: string) {
      const columns = [
        'id',
        'amount',
        ...(has.meta ? ['meta'] : []),
        ...(has.kind ? ['kind'] : []),
        ...(has.cents ? ['cents'] : []),
      ];
      const values = [
        id,
        amount,
        ...(has.meta ? [JSON.stringify({ kind })] : []),
        ...(has.kind ? [kind] : []),
        ...(has.cents ? [amount * 100] : []),
      ];
      ctx.sqlite
        .query(
          `INSERT OR IGNORE INTO entries (${columns.join(', ')}) VALUES (${columns.map((_, i) => `?${i + 1}`).join(', ')})`,
        )
        .run(...values);
      return { storage: storage.version };
    },
    /** Every entry as this version sees it, and the table's columns. */
    read() {
      return {
        storage: storage.version,
        columns: ctx.sqlite
          .query<{ name: string }>(
            "SELECT name FROM pragma_table_info('entries') ORDER BY cid",
          )
          .all()
          .map((c) => c.name),
        entries: ctx.sqlite
          .query<Record<string, unknown>>('SELECT * FROM entries ORDER BY id')
          .all(),
      };
    },
  }),
  { id: 'account', namespace: accounts, storage },
);
