import { migration, storage } from '../../../../cell/storage';

export const accountStorage = storage({
  version: 'account-v3',
  create: (db) =>
    db.exec(
      'CREATE TABLE entries (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, kind TEXT)',
    ),
  migrations: [
    migration({
      from: 'account-v2',
      up: (db) => db.exec('ALTER TABLE entries DROP COLUMN meta'),
    }),
  ],
});
