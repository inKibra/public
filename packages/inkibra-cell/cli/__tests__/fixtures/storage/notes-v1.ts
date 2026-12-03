// Storage fixtures for the deployment tooling's tests: a `notes` cell whose
// storage moves v1 -> v2 (adds `kind`, filled from `meta`) -> v3 (drops `meta`).
import { storage } from '../../../../cell/storage';

export const SCHEMA_V1 =
  'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, meta TEXT)';
export const notesStorage = storage({
  version: 'notes-v1',
  create: (db) => db.exec(SCHEMA_V1),
});
