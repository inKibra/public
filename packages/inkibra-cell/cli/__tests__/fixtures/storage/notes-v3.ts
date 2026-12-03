import { migration, storage } from '../../../../cell/storage';

export const notesStorage = storage({
  version: 'notes-v3',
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
});
