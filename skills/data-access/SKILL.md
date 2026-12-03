---
name: data-access
description: Use the existing DAL's typed handles, partitions, filters, queries and transactions directly; evolve stored data toward the current domain model with pragmatic development transitions and safe deployed conversion, including durable workflow definitions whose open instances must survive a version, step or operation change.
---

# Data access

## Use the DAL, not a wrapper around it

`@inkibra/dal-connection` owns persistence. Built collections expose typed ModelDAL handles; use those directly in handlers and runtime functions. API packages never touch the DAL: collections and schemas live in the capability runtime, and persisted entity types in API declare their own `id`, `type`, `version`, `created` and `modified` fields with canonical branded IDs (`Brand<typename> & BrandRegex<typename>`, minted with `Brand.createId2`). Express idempotency through unique-indexed natural-key fields, not composite or provider-derived primary keys. Do not invent repository classes, CRUD forwarding services or capability interfaces between those functions and the DAL. Extract a meaningful domain operation when it owns real behavior or a multi-row invariant—not because storage access needs another layer.

Derive handle/dependency types from the actual collection. Use the canonical `@inkibra/filters` operators and indexed query surface; push selection/order/limits into the DAL instead of loading rows to filter or check in memory, even in bounded pages. "Does any matching row exist?" is one filtered query with `limit: 1`, not a paging loop with `.some`. On the client, the router query client and `@inkibra/query-cache` own storage and filtering. Client composition of a bounded domain response remains legitimate.

Build/initialize collections at the existing composition owner, not per request. Join an existing transaction with `collection.bind(tx)` and pass its typed bound handles; do not invent per-call `{ tx }` options or start nested cycles downstream. Preserve explicit CAS on read-modify-replace and actual Result failures/warnings. A transaction is not permission to invoke non-rollbackable external effects before commit: use the invocation owner's supported effect mechanism where applicable.

## No hand-written SQL outside the DAL

Storage access, including provisioning and schema questions ("is this collection provisioned?" is `collection.isProvisioned(logger, driver)`; search-index extensions are `DrizzleDriver.ensureExtensions`), goes through `dal-connection`. When the DAL lacks a capability, add it to the DAL with tests in its owning suites; do not work around it with `storage.sql.exec`, `sqlite_master`, `sql` tagged templates or SQL statement strings.

`bun run lint:raw-sql` (`.ast-grep/no-raw-sql-ts.yml` and its `-tsx` twin, part of `bun run lint`) enforces this across the `@inkibra` org (`packages/inkibra/**`), `scripts/` and `deployments/`. It excludes `dal-connection` itself, test files and `__tests__/` harnesses, and a site that uses drizzle directly by design. Other orgs, such as `packages/inkibra-cell` beneath the DAL, are out of scope. Any other raw SQL that genuinely belongs outside the DAL carries `// raw-sql: <reason>` immediately before the statement or declaration containing it; the check accepts only those.

Source examples and transaction contracts: [DAL README](../../packages/inkibra/dal-connection/README.md) and its typed collection-handle example. Architecture owns placement; this skill does not require a new purity or service boundary.

## Design the query pattern before the query

Write down what each read asks, how often it runs and how many rows the answer has, then pick the cheapest mechanism that answers it. Every index entry is a billed row written on Durable Object SQLite, on every insert and replace, so an index is a write cost each row pays.

| The read asks                                            | Mechanism                                                                                                 |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| One known record                                         | `get` by a deterministic id                                                                               |
| One record by a natural key                              | a declared unique index, `findOne`                                                                        |
| Rows of one model by key, ordered or paged               | a declared `Index.value` whose fields are the equality prefix, then the order                             |
| Everything about one owner, across models, newest first  | the partition: `partition(name).get` / `page`                                                             |
| Rows whose array contains a value                        | `refine` after a scalar `filter`; if nothing narrows first, the membership is its own model with an index |
| A small fixed-size set (installed packages, connections) | a whole-model read, said so in a comment                                                                  |

Smells: `filter: {}` with in-memory filtering on a per-request path, `limit: Infinity` without saying why the set is bounded, in-memory owner checks the partition or key should do, `OR`/`IN` where a pinned path is needed. Prove a query's cost against a populated local table: read `rowsRead` from a `ReadBudget` around it, or the plan. The [DAL README](../../packages/inkibra/dal-connection/README.md#storage-cost-and-schema-evolution) has the cost model; `packages/inkibra/dal-connection/__bench__/storage-layout/` measures locally without cloud resources.

## Partitions are an owned query boundary

A partition groups related records across model types under one shared key: a post and its comments, reactions and reposts; a person and their channels, lanes and grants. Declare it once with `.addPartition(name)` and map each participating model's `partitions` entry to the field (object paths allowed) holding the key. Different models may store the key in different fields.

Each partition has one index across its members, ordered `(key, created, id)`. Read it through the bound collection: `partition(name).get` returns every member's rows; `partition(name).page` returns one ordered page across types (newest first by default) with a keyset `next` cursor and an optional `types` filter. A partition key field is not an indexed per-type path: a model queried by its key field on its own declares an index for it. There is no `refine` on partition reads.

A partition is not authorization. Derive the key from authorized context and check ownership; never omit tenant or aggregate scope as a fallback. Read [partition mechanics](references/partitions.md) for behavior and limits.

## Current model first, transition after it settles

Develop toward the intended current shape. While it changes, use the easiest correct operation: db:push, an existing DAL upgrade, or a useful direct script. Don't accumulate numbered SQL/TypeScript migrations for each intermediate design, or build a parallel migration framework.

Preserve source facts needed to convert existing data. Current domain types stay in the owning API; old stored types and conversion wiring stay at composition (the host). Domain consumers see only current data. `vCurrent` and `vOld` describe these roles, not mandatory type names.

Finalize the actual old-to-current transition when the target settles. It may run during deployment or through existing DAL upgrades, provided affected readers remain correct. If the actual mechanism cannot safely serve a reader (including bound transactional queries), run conversion before that reader becomes active. Don't assume every query upgrades merely because a model has UpgradeConfig.

New writes use the current model. Clients and server update together: no invented client version negotiation, dual request DTOs or transport compatibility boundary. Remove old types/conversion paths once required data is upgraded and rollout no longer needs their schema objects—not merely because code shipped.

A direct development script is allowed, but out-of-band preparation cannot replace a repeatable transition needed by restored/deployed databases. Do not silently drop data, reset someone else's dev state, fabricate missing values, or force destructive schema prompts. Real data-loss/authorization decisions still belong to the human.

## On-demand mechanisms

- [Transitions and current mechanism limits](references/transitions.md): UpgradeConfig, batch conversion, schema push and retirement.
- [Partitions](references/partitions.md): shared keys, typed cross-model reads, authorization and transaction limits.
- [Workflow versions](references/workflow-versions.md): changing a deployed workflow's steps, operations or version without stranding open instances; old-version carriers and their retirement.
- [PGlite WAL recovery](../../packages/inkibra/dal-connection/docs/pglite-wal-recovery.md): last-resort local storage recovery, not routine setup.
- skill://type-system: generated boundary validation, meaningful absence, branded IDs and typed errors.
