import { migration, storage } from '../../../../cell/storage';

// A migration that only adds: its author keeps no recovery point for it.
export const notesStorage = storage({
  version: 'notes-v2-tags',
  create: (db) =>
    db.exec(
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, meta TEXT, kind TEXT, tags TEXT)',
    ),
  migrations: [
    migration({
      from: 'notes-v2',
      up: (db) => db.exec('ALTER TABLE notes ADD COLUMN tags TEXT'),
      recoveryPoint: false,
    }),
    migration({
      from: 'notes-v1',
      up: (db) =>
        db.exec(
          'ALTER TABLE notes ADD COLUMN kind TEXT; ALTER TABLE notes ADD COLUMN tags TEXT',
        ),
    }),
  ],
});
