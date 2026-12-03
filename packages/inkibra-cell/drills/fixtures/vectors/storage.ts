// The vector drill's storage (drills/vectors.ts), for the `library` Durable
// Object, which asks for sqlite-vec:
//   v1  docs(id, title); docs_vec: vec0 with a metadata and an auxiliary
//       column; tags_vec: vec0 keyed by text
//   v2  + docs.lang; + recent_vec, filled from docs_vec by the migration
import { migration, storage, type StorageDb } from '../../../cell/storage';

const v1Tables = (db: StorageDb) => {
  db.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT NOT NULL)');
  db.exec(
    'CREATE VIRTUAL TABLE docs_vec USING vec0(embedding float[4], kind text, +title text)',
  );
  db.exec(
    'CREATE VIRTUAL TABLE tags_vec USING vec0(tag text primary key, embedding float[4])',
  );
};

export const libraryV1 = storage({ version: 'library-v1', create: v1Tables });

export const libraryV2 = storage({
  version: 'library-v2',
  create: (db) => {
    db.exec(
      'CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT NOT NULL, lang TEXT)',
    );
    db.exec(
      'CREATE VIRTUAL TABLE docs_vec USING vec0(embedding float[4], kind text, +title text)',
    );
    db.exec(
      'CREATE VIRTUAL TABLE tags_vec USING vec0(tag text primary key, embedding float[4])',
    );
    db.exec('CREATE VIRTUAL TABLE recent_vec USING vec0(embedding float[4])');
  },
  migrations: [
    migration({
      from: 'library-v1',
      up: (db) => {
        db.exec('ALTER TABLE docs ADD COLUMN lang TEXT');
        db.exec(
          'CREATE VIRTUAL TABLE recent_vec USING vec0(embedding float[4])',
        );
        db.exec(
          "INSERT INTO recent_vec (rowid, embedding) SELECT rowid, embedding FROM docs_vec WHERE kind = 'y'",
        );
      },
    }),
  ],
});
