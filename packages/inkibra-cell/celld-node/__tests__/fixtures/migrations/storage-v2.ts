import { housekeeping, migration, storage } from '../../../../cell/storage';

/** `kind` from the old `meta` JSON, a few rows at a time, while the cell serves. */
const fillKind = housekeeping('fill-kind', {
  step(db, { budget, cursor }) {
    const rows = db
      .query<{ id: number; meta: string | null }>(
        'SELECT id, meta FROM entries WHERE kind IS NULL AND id > ?1 ORDER BY id LIMIT ?2',
      )
      .all(typeof cursor === 'number' ? cursor : 0, budget.rows);
    for (const row of rows)
      db.query('UPDATE entries SET kind = ?1 WHERE id = ?2').run(
        row.meta === null ? 'plain' : (JSON.parse(row.meta).kind ?? 'plain'),
        row.id,
      );
    const last = rows.at(-1)?.id;
    return {
      settled: rows.length < budget.rows,
      ...(last === undefined ? {} : { cursor: last }),
    };
  },
});

export const accountStorage = storage({
  version: 'account-v2',
  create: (db) =>
    db.exec(
      'CREATE TABLE entries (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, meta TEXT, kind TEXT)',
    ),
  migrations: [
    migration({
      from: 'account-v1',
      up: (db) => db.exec('ALTER TABLE entries ADD COLUMN kind TEXT'),
    }),
  ],
  housekeeping: [fillKind],
});
