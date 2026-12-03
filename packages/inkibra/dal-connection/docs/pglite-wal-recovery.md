# PGlite WAL recovery

Use only for a local PGlite cluster that cannot open because PostgreSQL cannot locate/replay a checkpoint record. A stale postmaster.pid alone is not proof of corruption. This is not a way to restore missing workspace configuration or replace the branch's remote database.

WAL reset can discard transactions not represented in the surviving heap/index state. Get authorization for that risk, preserve a byte-for-byte backup, and verify domain data after recovery. If data is disposable, an authorized reseed may be safer; never assume it is disposable.

## Diagnose and preserve

1. Stop the named application through its canonical managed service controls. Confirm no writer owns the directory. Do not kill an unknown process or delete a lock while another instance may be live.
2. Record the data directory, original failure, PGlite version and its PG_VERSION file. Use matching PostgreSQL major-version tools (`pg_controldata`, `pg_resetwal`); do not assume every cluster is PostgreSQL 17 or every host uses Homebrew.
3. Copy the complete directory to a distinct backup before mutating it. Keep the backup untouched; prefer recovery on a working copy when the application supports selecting it.
4. Run `pg_controldata <data-dir>` and record cluster state, checkpoint/REDO location and WAL segment size. Remove a stale postmaster.pid only after proving its owner is stopped and the backup exists.
5. Run `pg_resetwal -n <data-dir>` to inspect the proposed reset. A version mismatch or unreadable control file is a reason to stop—not force ahead.

## Recover and verify

After the data-loss decision and preflight, `pg_resetwal -f <data-dir>` performs the reset. Do not repeat it on a damaged live copy hoping missing domain data will reappear.

Open the recovered cluster with the owning package's real PGlite driver. Run bounded SQL queries for the tables and representative domain records expected by that application, then close the connection cleanly. Merely counting tables does not establish that the required data survived.

Start the actual application using its canonical managed service and verify the previously failing operation against the recovered directory. Storage readability and application registry reconciliation are distinct: missing app entries despite readable rows require investigation of the app's reconciliation, not another WAL reset.

If expected data is missing, stop further mutation. Inspect a copy of the untouched backup or restore from a known-good source. Record the exact commands, control-data/reset-preflight output, versions and original error so recovery can be continued safely.

Recurring corruption needs a lifecycle fix at its owner. Failed startup, occupied-port exits and shutdown paths must close PGlite cleanly. Use the named service's graceful stop; never prescribe machine-wide PID matching or signalling as a recovery step.
