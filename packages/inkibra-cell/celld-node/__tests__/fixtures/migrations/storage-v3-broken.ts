// `account-v3` with a migration that fails on data its author did not expect
// (a negative amount). It passes the deploy's checks, which run on empty
// databases, and fails on a real cell.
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
      up: (db) => {
        const negative =
          db
            .query<{ n: number }>(
              'SELECT count(*) AS n FROM entries WHERE amount < 0',
            )
            .get()?.n ?? 0;
        if (negative > 0)
          throw new Error(`${negative} entries have a negative amount`);
        db.exec('ALTER TABLE entries DROP COLUMN meta');
      },
    }),
  ],
});
