// `notes-v1` for cells that existed before the type declared storage.
import { migration, storage, UNVERSIONED } from '../../../../cell/storage';

export const notesStorage = storage({
  version: 'notes-v1',
  create: (db) =>
    db.exec(
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, meta TEXT)',
    ),
  migrations: [migration({ from: UNVERSIONED, up: () => undefined })],
});
