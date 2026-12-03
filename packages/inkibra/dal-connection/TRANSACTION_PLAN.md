# Transaction Plan

The DAL transaction interface is implemented by the PostgreSQL Drizzle driver. Transactions default to `repeatable_read` isolation and support both `await using` and explicit commit/rollback lifecycles.

## Design goals

- Consistent transaction semantics for PostgreSQL and PGlite.
- A typed transaction handle that exposes the same collection operations as the driver.
- Explicit failure results for query, commit, rollback, and inactive-transaction errors.
- Automatic cleanup with `AsyncDisposable` when callers use `await using`.

## Implementation

`drivers/drizzle-driver.ts` owns transaction creation and maps database failures into the DAL error contracts. `DrizzleTransaction` binds collection operations to one SQL transaction and rejects operations after completion. The driver uses PostgreSQL transaction isolation options and commits or rolls back according to the callback or explicit lifecycle.

## Verification

Keep transaction behavior covered by the Drizzle driver tests, including commit, rollback, nested operation failures, and use-after-completion errors. PostgreSQL is the only supported database backend; PGlite provides the local and test runtime.
