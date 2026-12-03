# Stored-data transitions

## Choose the smallest correct transition

Settle the current domain model before finalizing its migration. Preserve the actual old data needed for conversion, not a chain of every intermediate development shape. Useful one-off scripts are allowed. Prefer the existing DAL upgrade and declarative schema push when they fit; do not contort a cross-record conversion into several migrations merely to use a row-only transform.

Current types belong in the owning API. Old types, parsing/conversion and concrete runtime wiring belong at composition. Convert once before exposing data to domain consumers; new writes use current data. The conversion can execute during deployment or through supported reads, as long as all relevant readers are correct. This is a sequencing decision for the actual path, not a universal multi-release workflow.

## Collection handles and UpgradeConfig

The current owner is `packages/inkibra/dal-connection/collection-builder.ts` with `model-upgrade.ts`; the [DAL README](../../../packages/inkibra/dal-connection/README.md#stored-model-upgrades) states the contract. Built collections expose ModelDAL, while `collection.bind(tx)` exposes BoundModelDAL. The stored `upgrade` exists only on driver-bound handles: it runs its own short transactions.

UpgradeConfig records the old version/indexes, a discriminator proving the old shape, a row-to-current `transform`, an optional transactional `convert` for a conversion that writes other rows, and any filter transformation required for renamed fields. Pair a version change with the actual conversion; a version filter alone can hide old rows. Do not copy a typename-only check and claim it validates a full old record.

The schema-only builder separates fromVersion/fromValueIndexes metadata from runtime discriminators/transforms supplied to buildRuntime. Respect that existing separation when the schema graph cannot load runtime validators. Do not import platform/runtime code into the API or invent another schema compiler.

A missing fact remains explicitly missing or rejects the row (`UpgradeRowRejected`); it does not become a fabricated default.

## Converting stored rows

- **Reads convert in memory on every source**, including transactions and branch views: `get`, `getMany`, `find`, `findPage`, `select` and partition reads. Aggregates, `removeWhere` and `getForOwner` see current rows only, and `distinctBy`/`seededOrder` refuse; convert before such readers matter.
- **Hosts drive the stored conversion** with `upgrade.step(logger, { maxRows, maxBytes })` (one model), `bound.upgrade.step` (a collection) or `runPendingUpgrades` (several), one bounded step per alarm or job, rescheduled while `more`. A step resumes from its stored cursor, converts each row in its own CAS transaction and stops at its bounds. Never run conversion on request traffic, and do not bump a storage revision just to trigger it.
- **A `convert` model refuses writes of unconverted rows.** Its in-memory `transform` may lack what `convert` writes elsewhere, so callers wait for the step instead of wiring conversion into write paths.
- **Completion is the marker, not a counter.** A step reports `complete` only when no row, live or soft-deleted, remains at `fromVersion` (tombstones convert in place and stay deleted); rejected rows keep it `in-progress` and then `stalled`, listed in `rejected`. Inspect them; do not catch errors and claim migration succeeded.
- **Delete the upgrade declaration only where the marker proves completion** for every database holding the collection (each Durable Object has its own). Retained deletions stay at the old version and become unreadable then.
- **A legacy wrapper is not the recommended access path.** A compatibility layer with version-filtered reads has no UpgradeConfig equivalent. If an existing caller uses it, a version bump is not an upgrade.

A correct development script can resolve a concrete transition without becoming permanent migration history. Preserve it only as long as its remaining deployment/conversion responsibility exists.

## Declarative schema push

A host's `db:push` script applies drizzle-kit's diff online: index builds `CONCURRENTLY`, an index whose definition changes under the same name built beside the old one and swapped in after the release, other non-destructive statements as push would, drops left to `db:maintain --phase post` after the release, and any other destructive change (a column drop included) refused without a decision. Do not bypass it with bare drizzle-kit, `--force`, or a generic prompt resolver.

The existing SCHEMA TRANSITIONS section owns necessary idempotent pre-push DDL. Each actual destructive transition records Decision, Why safe and Removal. This is a deployed mechanism for real changes—not a demand to author a transition block for every development edit.

- Preserve old source facts until conversion has consumed them. When old/new readers genuinely need different column meaning, use distinct columns and retire the old one after its responsibility ends; do not require staged column machinery for every harmless iteration.
- Pre-push DDL runs before application rollover. Account for readers from the previous release, including SQL references to old index columns, rather than declaring a drop safe solely because old rows are gone.
- Index rebuilds may differ from data conversion; unique indexes also require existing data to satisfy uniqueness.
- Staging/preview restoration can reintroduce the production schema. An out-of-band development script cannot replace a transition that every newly restored environment still needs.
- Retire a transition after required data and relevant restored/rollout states no longer need it. Do not delete conversion merely because the new code is deployed, and do not keep old types as permanent domain alternatives.

Environment, credential and rollout procedures belong to the repository's deployment workflow. No reset or destructive operation is authorized by reading this reference.
