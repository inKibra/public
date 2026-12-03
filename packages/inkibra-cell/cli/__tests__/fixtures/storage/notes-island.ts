// A version nothing leads to.
import { storage } from '../../../../cell/storage';

export const notesStorage = storage({
  version: 'notes-v9',
  create: (db) =>
    db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)'),
});
