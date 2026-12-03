import { housekeeping, migration, storage } from '../../../../cell/storage';

export const fillKind = housekeeping('fill-kind', {
  step(db, { budget, cursor }) {
    const rows = db
      .query<{ id: number; meta: string | null }>(
        'SELECT id, meta FROM notes WHERE kind IS NULL AND id > ?1 ORDER BY id LIMIT ?2',
      )
      .all(typeof cursor === 'number' ? cursor : 0, budget.rows);
    for (const row of rows)
      db.query('UPDATE notes SET kind = ?1 WHERE id = ?2').run(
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

export const notesStorage = storage({
  version: 'notes-v2',
  create: (db) =>
    db.exec(
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, meta TEXT, kind TEXT)',
    ),
  migrations: [
    migration({
      from: 'notes-v1',
      up: (db) => db.exec('ALTER TABLE notes ADD COLUMN kind TEXT'),
    }),
  ],
  housekeeping: [fillKind],
});
