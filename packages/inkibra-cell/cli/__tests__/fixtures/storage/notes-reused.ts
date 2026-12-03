// `notes-v2` again, with another schema: a reused version id.
import { migration, storage } from '../../../../cell/storage';

export const notesStorage = storage({
  version: 'notes-v2',
  create: (db) =>
    db.exec(
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, meta TEXT, kind TEXT, extra TEXT)',
    ),
  migrations: [
    migration({
      from: 'notes-v1',
      up: (db) =>
        db.exec(
          'ALTER TABLE notes ADD COLUMN kind TEXT; ALTER TABLE notes ADD COLUMN extra TEXT',
        ),
    }),
  ],
});
