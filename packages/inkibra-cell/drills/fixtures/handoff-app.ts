// The application `drills/handoff.ts` moves between nodes: a cell that holds
// as much as it is told to, and takes small writes while it moves.

import { cell, namespace } from '../../cell/index';

export const stores = namespace('stores', () => ({
  outbound: 'none',
  callers: ['ingress', 'app'],
  limits: { inFlight: 64 },
}));

export const store = cell(
  (ctx) => {
    ctx.sqlite.run(
      'CREATE TABLE IF NOT EXISTS filler (id INTEGER PRIMARY KEY, bytes BLOB NOT NULL)',
    );
    ctx.sqlite.run('CREATE TABLE IF NOT EXISTS puts (id INTEGER PRIMARY KEY)');
    const fill = ctx.sqlite.query(
      'INSERT INTO filler (bytes) VALUES (randomblob(1048576))',
    );
    const put = ctx.sqlite.query('INSERT OR IGNORE INTO puts (id) VALUES (?1)');
    return {
      /** Adds `mib` MiB that do not compress. */
      fill(mib: number) {
        for (let i = 0; i < mib; i++) fill.run();
        return ctx.sqlite
          .query<{ n: number }>('SELECT count(*) AS n FROM filler')
          .get()?.n;
      },
      /** Idempotent by id: a client retries after an unknown outcome. */
      put(id: number) {
        put.run(id);
        return id;
      },
      /** One filler row, by its id: a read of a few pages. */
      row(id: number) {
        return (
          ctx.sqlite
            .query<{ n: number }>(
              'SELECT length(bytes) AS n FROM filler WHERE id = ?1',
            )
            .get(id)?.n ?? null
        );
      },
      /** Every filler row and every byte of it: a read of the whole database, and a digest of what it holds. */
      scan() {
        let rows = 0;
        let bytes = 0;
        let digest = 0n;
        for (const row of ctx.sqlite
          .query<{ id: number; bytes: Uint8Array }>(
            'SELECT id, bytes FROM filler ORDER BY id',
          )
          .iterate()) {
          rows += 1;
          bytes += row.bytes.length;
          digest ^= BigInt(Bun.hash(row.bytes)) + BigInt(row.id);
        }
        return { rows, bytes, digest: digest.toString(16) };
      },
      ids() {
        return ctx.sqlite
          .query<{ id: number }>('SELECT id FROM puts ORDER BY id')
          .all()
          .map((row) => row.id);
      },
    };
  },
  { id: 'store', namespace: stores },
);
