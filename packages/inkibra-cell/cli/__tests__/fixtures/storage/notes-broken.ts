// What the checks refuse: a migration that leaves another schema than its
// version's `create`, and housekeeping that reads a column the version does
// not have.
import { housekeeping, migration, storage } from '../../../../cell/storage';

export const wrongSchema = storage({
  version: 'notes-v2-wrong',
  create: (db) =>
    db.exec(
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, meta TEXT, kind TEXT)',
    ),
  migrations: [
    migration({
      from: 'notes-v1',
      up: (db) => db.exec('ALTER TABLE notes ADD COLUMN sort TEXT'),
    }),
  ],
});

export const readsDropped = storage({
  version: 'notes-v3-reads-meta',
  create: (db) =>
    db.exec(
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, kind TEXT)',
    ),
  migrations: [
    migration({
      from: 'notes-v2',
      up: (db) => db.exec('ALTER TABLE notes DROP COLUMN meta'),
    }),
  ],
  housekeeping: [
    housekeeping('reads-meta', {
      step: (db) => ({
        settled:
          db.query('SELECT id FROM notes WHERE meta IS NULL LIMIT 1').all()
            .length === 0,
      }),
    }),
  ],
});
