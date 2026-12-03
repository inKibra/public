// The storage of the migrations drill's `account` cell (drills/migrations.ts):
//   v1  entries(id, amount, meta)
//   v2  + kind, filled from meta by housekeeping
//   v3  - meta
//   v4  + cents, filled by a migration in steps
import { storage } from '../../../../cell/storage';

export const accountStorage = storage({
  version: 'account-v1',
  create: (db) =>
    db.exec(
      'CREATE TABLE entries (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, meta TEXT)',
    ),
});
