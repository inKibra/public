import {
  migration,
  type MigrationStep,
  storage,
} from '../../../../cell/storage';

/** `cents` for every entry, a few rows per transaction; slow on purpose, so the drill can kill the node partway. */
const fillCents: MigrationStep = (db, { budget, cursor }) => {
  const rows = db
    .query<{ id: number; amount: number }>(
      'SELECT id, amount FROM entries WHERE id > ?1 ORDER BY id LIMIT ?2',
    )
    .all(typeof cursor === 'number' ? cursor : 0, budget.rows);
  for (const row of rows)
    db.query('UPDATE entries SET cents = ?1 WHERE id = ?2').run(
      row.amount * 100,
      row.id,
    );
  Bun.sleepSync(25);
  return rows.length < budget.rows
    ? { done: true }
    : { done: false, cursor: rows.at(-1)?.id ?? 0 };
};

export const accountStorage = storage({
  version: 'account-v4',
  create: (db) =>
    db.exec(
      'CREATE TABLE entries (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, kind TEXT, cents INTEGER)',
    ),
  migrations: [
    migration({
      from: 'account-v3',
      up: [
        (db) => db.exec('ALTER TABLE entries ADD COLUMN cents INTEGER'),
        fillCents,
      ],
    }),
  ],
});
