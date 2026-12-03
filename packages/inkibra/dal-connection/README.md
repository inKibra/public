# @inkibra/dal-connection

Declared, source-bound data access for PostgreSQL and Durable Object SQLite.
PGlite exercises PostgreSQL-compatible behavior locally; it does not provide the
TIN full-text extension.

## Declare once, bind to a source

A collection declaration owns model types, named indexes, and partition mappings.
Initialization belongs at bootstrap. Binding selects a driver, transaction, or
checkpoint view; it does not create another collection or initialize storage.

```typescript
import {
  defineCollection,
  discriminatorByType,
  Index,
  Key,
  type ModelBase,
  type ModelHandleOf,
} from '@inkibra/dal-connection';
import { Operators } from '@inkibra/filters';

interface Task extends ModelBase {
  type: 'TASK';
  projectId: string;
  assigneeId: string;
  status: 'open' | 'done';
  title: string;
  labels: string[];
}

export const taskCollection = defineCollection('tasks')
  .addPartition('project', { key: [Key.text()] })
  .addModel('TASK', {
    version: 1,
    indexes: {
      byAssignee: Index.value({ fields: ['assigneeId'] }),
      byStatus: Index.value({ fields: ['status'] }),
      projectTimeline: Index.value({ fields: ['projectId', 'created'] }),
      byLabels: Index.array({ fields: ['labels'] }),
      titleFragments: Index.substring({ fields: ['title'] }),
    },
    partitions: { project: ['projectId'] },
    discriminator: discriminatorByType<Task>('TASK'),
  })
  .build();

await taskCollection.initialize(logger, driver, { createIfNotExists: true });
const tasks = taskCollection.bind(driver).models.TASK;

type TaskHandlerDeps = {
  tasks: ModelHandleOf<typeof taskCollection, 'TASK'>;
};

const open = await tasks.find(logger, {
  filter: { status: { operator: Operators.EQUAL, value: 'open' } },
});
```

### Provisioning state and extensions

`collection.isProvisioned(logger, driver)` (backed by `driver.hasCollection`)
returns `DbResult<boolean>`: whether the collection's physical table exists in
that database. It neither creates nor validates anything, and registering an
externally managed schema does not count as provisioning. Durable SQLite and
PostgreSQL/PGlite both answer it; hosts use it to decide whether existing
storage needs an upgrade instead of querying catalogs themselves.

Development provisioning (`createIfNotExists`) creates the PostgreSQL
extensions declared search indexes need. Externally managed schemas call
`DrizzleDriver.ensureExtensions(logger, schemas)` before the external schema
push: it installs `pg_trgm` for substring indexes and `tin` for full-text
indexes (never `tin` on PGlite) and returns the extensions it ensured.

`discriminatorByType<T>()` supplies tag identity and model inference, not runtime
payload validation. Use a generated validator from an owner-adjacent
`*.schemas.ts` when stored payload validation is required. Schema-only consumers
can use `defineCollectionSchema` and supply validators and upgrade callbacks at
`buildRuntime`; declarations remain the authority for indexes and versions.

Domain helpers accepting queries retain their concrete query generic:
`Q extends ModelQueryOf<typeof collection, 'MODEL'>`, guarded by
`CheckedModelQueryOf<typeof collection, 'MODEL', Q>`. Forward that same `Q` to
the handle. Extracting a generic method's broad `Parameters` type loses the
literal selection evidence needed to prove a combined access path.

The executable composition example is
[`examples/collection-handle-conventions.ts`](examples/collection-handle-conventions.ts).

### Index null or missing values without indexing payload text

`Index.presence({ fields: ['owner', 'summary', 'id'], field: 'summary' })`
indexes the summary's null/absence bit instead of its value. With `owner`
equality and `summary: { operator: Operators.IS_NULL }`, queries can continue
in ID order without scanning completed summaries. Missing properties and
explicit JSON null match; empty strings do not.

The presence field does not gain value-comparison or value-ordering capability.
Other tuple fields retain normal scalar semantics. Both PostgreSQL and Durable
SQLite use expression indexes; versioned SQLite also installs the head-only
index. Install the new index before enabling its readers. No payload rewrite
or model-version change is required.

## Owner-constrained point reads

`models.TASK.getForOwner(logger, id, { field: 'assigneeId', value: callerId })`
returns the ordinary CAS/value result, with absence for both missing and
foreign-owned records. The field must be a string-valued model property; its
value retains the property's type. Selection includes ID, model type, current
version, owner and retained-deletion visibility in SQL, before payload decoding.
The primary-key lookup bounds the read; a separate owner index is unnecessary.

Bound transactions and Durable SQLite checkpoint views retain their source.
Versioned SQLite selects the visible revision before applying ownership, so
an older matching owner cannot resurrect a superseded revision. `includeDeleted`
allows owned forensic reads, not foreign tombstone access. Use the returned CAS
for mutations. Models with active upgrade configuration reject this operation:
finish stored conversion and retire that configuration before activating these
readers; there is no application-side authorization fallback.

## Guarded partial updates

The driver/transaction `bulkUpdate<T>` operation replaces supplied top-level
fields on matching records; nested objects are replaced, not recursively merged.
An explicitly `undefined` payload field removes that field, while `null` remains
JSON null. IDs remain immutable. Use an ownership predicate in the same update
when releasing or renewing a lease; a zero affected count means ownership no
longer matches.

For nonversioned Durable SQLite collections without full-text indexes, updates
patch JSON in SQL and advance CAS without returning or decoding whole payloads.
Versioned and full-text-indexed collections retain their existing revision and
index-maintenance write paths. Durable SQLite preserves the original `created`
timestamp on both paths. Read accounting remains enabled.

## Read limits and invocation accounting

Omitted, `undefined`, and `null` limits use the operation's default. Ordinary
finite limits must be nonnegative safe integers within the configured page
maximum (at most 10,000). `Infinity` explicitly removes the SQL result limit;
it never disables read accounting. Do not send Infinity through JSON.

Server hosts establish `ReadBudget.runInvocation()` from the `/read-safety`
entrypoint around each invocation, including each WebSocket event. It establishes
a fresh root even when a callback inherited its registration context. Ordinary
`run()` calls, nested operations, transactions, and branch views inherit the
current scope; opening another transaction cannot reset it. The default `enforce`
policy latches an owned `DB_QUERY` error with `kind: 'read-budget-exceeded'`;
subsequent reads fail and transactions cannot commit after exhaustion. The
`diagnostic` constructor policy reports the first threshold crossing through
`onExceeded`, continues accounting, and does not reject reads or commits.
Standalone operations retain a 100,000-row / 16 MiB enforced budget.

Durable Object SQLite charges native scanned-row counters and returned payload
bytes while consuming the cursor. PostgreSQL drivers charge materialized result
rows and payload bytes, and record statements without scan measurements.
PostgreSQL accounting is **not** a physical-scan cap. A SQL statement may already
have incurred substantial work before its counters or results become available.

Durable quarantine and operator authorization belong to the platform and cell
host, not the DAL. Hosts must drain application transactions, persist the
quarantine marker, cancel alarms, and synchronize storage before aborting an
object; awaiting a storage write alone does not establish abort durability.

## Query capabilities

- `Index.value({ fields })`: scalar comparisons, ordering, and scalar aggregates.
- `Index.array({ fields })`: element membership with `ANY_IN` / `EVERY_IN` and
  element aggregates. Membership is a refinement: it is accepted in `refine`,
  after a `filter` that selects rows through a scalar path, never in `filter`
  itself. PostgreSQL backs it with a partial `jsonb_path_ops` GIN index per model
  on `data -> 'field'`; Durable Object SQLite has no element index and builds
  none (a B-tree over the whole array cannot find one element).
- `Index.substring({ fields })`: literal substring `LIKE_AND` / `LIKE_OR`,
  distinct from token-based full-text search.
- `Index.fullText({ fields })`: a named token-search index.

Value indexes also accept explicitly declared object paths such as
`Index.value({ fields: ['providerIds.checkoutId'] })`. Use the same dotted key in
filters, ordering and aggregates. Terminal values retain their scalar operand
types; missing optional parents/leaves remain absent, not empty strings.
Array traversal and dotted array/search indexes are not supported. PostgreSQL
and Durable Object SQLite use matching nested JSON expression indexes; legacy
generated-column declarations remain top-level fields.

Each model maps every declared partition to a slot-for-slot field tuple (object
paths such as `target.postId` included) or explicitly to `null` when it does not
participate. Optional fields with absent values have no partition membership.
A partition has one index across its member types: each member's key fields,
then `created, id` (see [Partition reads](#partition-reads)). The framework
builds no per-type index for a mapping, and a key field is not an indexed
per-type path: a model filtered by its key field declares an index for it.

Filters use `@inkibra/filters`: ordinary fields in an object are ANDed; `$and` and
`$or` nest recursively. Operands retain their model field types. Query eligibility
requires one declared scalar path compatible with the combined selection and
ordering, rather than unrelated indexes for each field. A leading equality
outside an OR applies to every alternative; an equality in one alternative does
not authorize a sibling. Optional equalities do not prove a required prefix.
The bound model supplies implicit `type` equality, including for a declared
type-prefixed index. Multi-column order must follow the index tuple in one direction. Scalar
aggregates use the same combined query context; array membership has its own
declared access capability.

`handle.sum(logger, { field, filter })` adds a numeric field over the scope:
absent and non-numeric values add nothing, an array adds each distinct element
once per record, and an empty scope sums to 0.

`handle.quartiles(logger, { field, filter })` returns observed numeric values at
zero-based ranks `round((count - 1) * p)` for `p = 0, .25, .5, .75, 1`.
Unlike interpolated percentiles, every returned quartile is a value in the
selected population. Filtering and retained-deletion scope apply before ranking;
absent/null values are excluded and an empty population returns `null`.
PostgreSQL and Durable Object SQLite perform ranking in SQL and return one
aggregate row, not the underlying population.

`distinctBy: { field, within }` chooses the lowest-ID record for each non-null
scalar field value in `within`, before the query's outer filter and pagination.
Missing/null keys remain independent records. Reads and aggregates use the same
SQL population, including model version and retained-deletion scope. This avoids
promoting a later duplicate merely because the first representative fails an
outer feasibility filter. Complete active model upgrades before using this
selection; Durable SQLite requires optimizer mode for its ranking subquery.

`seededOrder: { seed }` orders selected records by the unsigned FNV-1a hash of
`seed + ':' + id` over UTF-16 code units, then by ID for collisions. It is
mutually exclusive with `orderBy`; `limit`/`offset` page the resulting order.
Both supported SQL backends compute the rank after selection without sending
the population to application code. Sorting can still inspect every selected
record in SQL; this is not an O(limit) database-work guarantee. Durable SQLite
requires optimizer mode for this ordering.

A required `IN` on an index column whose earlier columns are fixed by equality
counts as fixed for ordering when it is the only `IN` in its alternative. With an
`orderBy` over the remaining columns and a finite `limit`, PostgreSQL executes it
as an ordered merge: one `LATERAL` index range per value, each limited to
`offset + limit` rows, then a final sort of those candidates. An unordered
multi-value `IN` on a native path or `id` is emitted as one `= ANY(array)`
predicate rather than an `OR` chain.

`refine` adds predicates over any declared field to the rows the narrowing
`filter` selects. Both share one SQL `WHERE`; field, operator and operand types
still come from the declaration, but a refinement needs no access path of its
own. Every alternative of `filter` must contain a selecting predicate (not only
`!=`/`NOT IN`); a refinement without such a filter does not compile. Ordering,
aggregate fields and pages are proven against `filter` alone.
`distinctBy: { field, within, refine }` splits its representative population
the same way. `find`, `findOne`, `select`, `findPage`, `count`, `distinct`,
`groupCount`, `range`, `sum` and `quartiles` accept `refine`; `removeWhere` does not.

`groupCount` defaults to one contribution per distinct array element per record.
Set `arrayMode: 'occurrences'` when repeated array entries must contribute
separately, such as a catalog's existing genre-label tally contract.

A page cursor received over a transport is passed as
`page: { size, after: { untrusted: cursor } }`. It is checked against the
model, query and storage view exactly like an in-process cursor; a mismatched
or malformed cursor, or a `created`/`modified`/`id` position of the wrong type,
fails with `invalid-query`. The binding is an unkeyed digest, not a signature:
a caller can construct a cursor for the same query with any position, so a
cursor never grants access beyond what the query itself allows.

### Enforced SQLite access paths

SQLite normally chooses its own index. Opt in per query with
`sqliteIndexSelection: 'declared'`, or set `indexSelection: 'declared'` in
`DurableSqliteDriver.fromStorage` options. A query can explicitly override that
default with `sqliteIndexSelection: 'optimizer'`. PostgreSQL ignores this
SQLite-specific choice and retains its native optimizer.

Declared mode resolves one compatible physical index from canonical declarations
and emits Drizzle SQL with `INDEXED BY`. It supports scalar equality prefixes,
conjunctive ranges (`$and` included), compatible forward/reverse ordering, projections,
count and keyset pages whose intervals meet those rules. `range` and `sum` use
the index that serves ordering by their field after the scope's equalities:
`range` seeks each end (two index entries, whatever the row count) and `sum`
reads every entry of that index range. Only a model handle's
narrowing `filter` selects the path; `refine` predicates test the selected rows
with any declared-field operator. A lone `IN`, which PostgreSQL executes as an
ordered merge, is not merged by SQLite, so declared mode still rejects it.
Main versioned reads use
head-only indexes; pinned views use historical indexes. Only the trusted model
type is SQL-literalized for partial-index preparation; user operands remain bound.
PostgreSQL writes the model type as a literal too: a reused prepared statement
switches to a cached generic plan, which cannot prove a bound `type = $1` matches
a per-type index's `WHERE type = 'x'` and would scan every row of the type.

The driver-wide default applies only to supported shapes with a compatible
declared index. OR, IN, null/presence predicates, search/relationship queries and
aggregates other than count, range and sum retain optimizer selection. Partition reads always
pin the partition's index (its head copy on main).
Collection-wide identity indexes require an identity predicate; ordering a
model-only listing by ID does not qualify them as a narrowing access path.
An explicit per-query `sqliteIndexSelection: 'declared'` remains strict:
unsupported shapes and incompatible paths fail with `invalid-query`.
A selected physical index that is missing still fails; it is never silently
replaced. Internal mutation reads are not covered by this option.
Existing physical indexes must already be provisioned. Enforcement chooses the
access path, not a row budget: matching rows and historical visibility checks still
cost reads, and the normal read guard remains active.

```typescript
const recent = await tasks.find(logger, {
  filter: {
    projectId: { operator: Operators.EQUAL, value: projectId },
    created: { operator: Operators.GREATER_THAN, value: since },
  },
  orderBy: { field: 'created', direction: 'DESC' },
  limit: 20,
});

const statuses = await tasks.distinct(logger, { field: 'status' });
const counts = await tasks.groupCount(logger, { field: 'status' });
const total = await tasks.count(logger, {
  filter: { status: { operator: Operators.EQUAL, value: 'open' } },
});
```

`range` accepts eligible numeric fields and returns `{ min, max }` or `null` for
an empty numeric result. `having` and `lacking` keep rows that do or do not have
a related model in the same partition. Each candidate is one seek on the
partition's index; a relationship's `filter` tests the related rows of that key,
like `refine`.

### Selected fields

`handle.select(logger, { fields: ['id', 'title'], filter, orderBy, limit })`
returns only the selected canonical model fields and enforces the same declared
query capabilities as `find`. Fields are a nonempty tuple of top-level model keys.
Missing optional fields remain absent; explicit nulls, nested JSON values, and
discriminated-union correlations among selected fields are preserved.

Current tag-discriminated models project fields in SQL, avoiding transfer of
unselected bodies. Models with upgrades or custom discriminator predicates read
and validate/upgrade full rows before projection so selection cannot bypass those
contracts. Both paths remain subject to invocation accounting; projection is not
a scan-budget exemption.

### Bounded model-inferred pages

`handle.findPage(logger, { filter, orderBy: [...], page: { size, after } })`
returns `DbResult<{ items: Model[]; nextCursor: PageCursor | undefined }>`.
The receiver's declaration supplies `Model`; callers cannot select a result
type. Ordering must include a declared unique key and present scalar fields,
with one compatible index supporting selection and ordering. An optional or
nullable ordering field is accepted only when every filter alternative contains
a required scalar comparison that excludes SQL NULL; an unfiltered nullable
cursor remains a compiler error.

Pages use keyset continuation, not offsets, automatic totals, or a collect-all
helper. Continuation seeks disjoint lexicographic intervals in order, at most one
statement per ordering term, stopping when the requested page is full. Equality
prefixes do not participate in each interval's physical ordering. A full last
page can return a cursor whose next page is empty. An undersized page has no
next cursor. Finite page sizes remain subject to driver and invocation budgets.
Pinned branch views may still inspect superseded revisions in the requested
interval, including beyond the live tail on a final short page. Main views use
current-head partial indexes instead. Native scan accounting includes all
visibility work performed by either view.

Cursors retain model/order identity in TypeScript and bind their serialized
position to the exact query, collection, model version, and storage view.
PostgreSQL drivers identify the view by connection target (role, host, port and
database, never the password), so a cursor transported between server instances
or across restarts continues against the same database and is rejected by
another database or branch. Durable SQLite views are identified per driver
incarnation: new transactions inherit the main view identity, branch cursors
cannot be reused against main or another branch, and recreating the driver
invalidates its cursors. A driver over an existing in-process database instance
has no identity beyond itself. Changing filter/order also invalidates the
cursor; page size can change between requests. A cursor is not a snapshot:
concurrent writes follow the selected source's visibility rules.

### Partition reads

```typescript
const post = social.bind(driver).partition('post');
const bundle = await post.get(logger, { key: [postId] });
const latest = await post.page(logger, { key: [postId], limit: 20 });
const older = await post.page(logger, {
  key: [postId],
  limit: 20,
  after: latest.isOk() ? latest.value.value.next : undefined,
  types: ['COMMENT'], // optional: narrows the returned union
});
```

Every partition read is one seek on the partition's `(key, created, id)` index
and a walk in order. `get` returns a model-keyed object with every participating
model's rows; a missing key has empty groups. `getMany` returns `{ key, models }`
entries in input order. `page` returns one ordered page across member types,
newest first by default (`direction: 'ASC'` for oldest first), and `next` when
the page is full: pass it as `after` for the following page, at any depth for the
same cost. A parent stored under its own id is one more point read. There is no
`refine` on partition reads; a model query filters one type.

### Full-text search

Declare a named `Index.fullText` and pass
`search: { index, text, mode: 'all' | 'any' | 'phrase' }` to a model query. Use
`orderBy: 'relevance'` for native best-first ranking. Search can be combined with
ordinary filters and used by `count`. Zero-token input is an `invalid-query`
failure rather than an empty successful search.
PostgreSQL uses TIN; SQLite uses FTS5. PGlite initializes the other declared
indexes without installing TIN, and explicitly rejects full-text queries in
both ordinary and transactional reads. Its full-text cases are skipped, not
replaced with native PostgreSQL `tsvector`, mock scores, or another search
implementation. Tokenization and numeric scores are backend-native.

## Storage cost and schema evolution

Durable Object SQLite bills every row written, and every index entry is a row
written, on each insert and each replace (a versioned replace writes a new
revision row). Rolled-back writes are billed too. Reads are billed far lower.
What a collection declares is therefore its write cost:

- **One framework default:** `(type, version, created)`, plus its head-only copy
  on versioned collections. Typed reads always narrow `type` and `version`, so it
  serves model listings, version filters and `created` order. Ordering or
  filtering by `modified` needs a declared index on the model.
- **Declared indexes are per model** (partial, `WHERE type = 'x'`): a row enters
  only its own model's indexes.
- **One index per partition**, across its members; non-members pay nothing.
- **Versioned collections keep a full copy of every index** beside its head-only
  copy. Branch (pinned) views, which back preview checkpoints, read through the
  full copies; without them every branch read would scan the table.
- **Head-only copies hold live rows only** (`WHERE … is_head = 1 AND purged = 0`,
  the main view's own predicate). Superseded and purged revisions never enter
  them, so `range` on a versioned table also reads one entry per end. A read
  over base columns (a model listing, a count by type) is answered from the
  index alone. A filter on a declared JSON field still visits each matching row,
  because its expression refers to `data`. The unique `_head_id_idx` keeps
  `is_head = 1` alone: it is the one-head-per-id constraint. Head indexes stored
  before this condition are rebuilt by `evolveIndexes`, one index per step.
- **No generated columns for declared models.** Partition keys and arrays are
  read from `data` through expression indexes. The old layout's `part_*`/`arr_*`
  columns were converted away in release 10.1.0 (both drivers); a table that
  still has them no longer starts.

Ordinary evolution only creates and drops indexes. On Durable Object SQLite a
non-unique index the declarations no longer include is dropped (dropping writes
no rows); a unique index is never removed implicitly. A declaration change that
would copy a populated table fails at startup with its row count and an estimate
of rows written; `DurableSqliteDriver.rebuildCollection` performs the copy as
explicit maintenance, never on request traffic. Building an index reads the whole
table, so schema work is not charged to the request's read budget; queries in the
same invocation still are.

### Changing an index on Durable Object SQLite

Ordinary initialization refuses an index whose declared definition changed
under the same name. Hosts run `DurableSqliteDriver.evolveIndexes(logger,
schema, { purgeSuperseded? })` with a storage revision upgrade, before their
collections initialize: it rebuilds each changed non-unique index and builds
each missing one, one index per transaction, so between steps every index
exists in its old or new form and pinned reads keep working; a pass cut short
resumes on the next start. On a versioned table `purgeSuperseded` first purges
superseded revisions of each id prefix (from the identity index alone), so the
builds read head rows only. It returns its steps (`IndexEvolution`), with rows
for purges and no durations: inside a Worker the clock does not advance during
synchronous SQLite work.

### Online PostgreSQL schema changes

Deployed schemas come from `drizzle-kit`'s diff, run online:
`planSchemaMaintenance` (in `drivers/postgres-schema-maintenance`) sorts the
statements push would run. Index builds run before the release with
`DrizzleDriver.buildIndexConcurrently` (`CREATE INDEX CONCURRENTLY IF NOT
EXISTS`, then a `pg_index.indisvalid` check and one rebuild of an invalid
index); index drops run after it with `dropIndexConcurrently`. An index whose
definition changes under the same name (drizzle-kit's drop and build of one
name) is one `replace-index` step: before the release
`prepareIndexReplacement` builds the new definition as `<name>__next` beside
the old index, and after it `completeIndexReplacement` drops the old index
concurrently and renames the staging index into its name under a lock timeout,
so the table is never without it and a unique rule never goes unenforced.
Other non-destructive statements go through `applySchemaStatement`, and any
other destructive statement is refused for a person to decide.
`recordless.web`'s `db:push` and `db:maintain` run this plan.

`DurableSqliteDriver.storageReport(logger, schemas)` reports what each
collection stores by model type (rows, head rows, payload bytes, largest
payload) and its layout. It reads every payload once and writes nothing; it is
maintenance work for operator paths, not request traffic.

To see what a query costs, run it against a populated local table and read
`rowsRead` from a `ReadBudget` around it, or the plan: `EXPLAIN QUERY PLAN` on
SQLite, `EXPLAIN (ANALYZE, BUFFERS)` on PostgreSQL. `__bench__/storage-layout/`
measures layouts and queries locally (Miniflare and a local PostgreSQL), with no
cloud resources.

## Stored model upgrades

A model that changes its stored shape bumps its `version` and declares an
`upgrade` from the earlier one: `fromVersion`, a `fromDiscriminator` that
recognizes an old row, a `transform` to the current shape and, when the
conversion writes other rows, a `convert`.

**Reads while rows are old.** `get`, `getMany`, `find`, `findOne`, `findPage`,
`select` and partition reads return old rows through `transform`, in memory,
on any source (driver, transaction, branch view). Old and current rows share
one ordered, limited page, with ID as the tie-breaker. Every model read returns
only the declared version and the upgrade's `fromVersion`; any other stored
version is absent. Aggregates (`count`, `distinct`, `groupCount`, `range`,
`sum`, `quartiles`), `removeWhere` and `getForOwner` (which refuses) see only
current rows, and `distinctBy` and `seededOrder` refuse while an upgrade is
declared: convert the rows before those readers depend on them.

**Writes while rows are old.** A row read through `transform` carries the
current version, so writing it back stores it converted. A model with
`convert` is different: its `transform` may lack what `convert` writes
elsewhere, so an old row reads with its old version and `replace` refuses it
(`invalid-query`) until the step converts it.

**Converting the stored rows.** `collection.bind(driver).models[type].upgrade
.step(logger, { maxRows, maxBytes })` converts the next rows and stops at
either bound; `collection.bind(driver).upgrade.step` steps every declared
upgrade of the collection in order, and `runPendingUpgrades(logger,
[bound…], limits)` several collections, sharing one set of limits. A step:

- walks the rows still at `fromVersion`, soft-deleted ones included, in
  `(created, id)` order through the
  framework's `(type, version, created)` index, keeping its cursor in a
  DAL-owned `dal-upgrade` row in the same collection: a restart resumes there;
- converts each row in its own short transaction (read, `convert` or
  `transform`, CAS replace at the current version). `convert` gets that
  transaction to write rows of any collection in the same database; returning
  `UpgradeRowRejected` leaves the row and reports it. A CAS conflict leaves the
  row for the next pass;
- checks `maxBytes` against the invocation's `ReadBudget` (or, without one,
  the rows it read itself) before each row, so it can pass the bound by its
  last row and what that row's conversion read;
- at the end of a pass counts the rows, live or deleted, still at
  `fromVersion`. None left:
  the marker records completion (`state: 'complete'`). Rows left and the pass
  converted something: another pass starts (`in-progress`). Rows left and the
  pass converted nothing: `stalled`, with the rejected rows in `rejected`;
  they need a person, and a later step walks once more.

Tombstones convert in place and stay deleted, keeping their `deleted` time.
Reads are scoped to the current version, `includeDeleted` included, so a
tombstone left at the old version would vanish from a lookup that guards a key
(a HealthKit sample deleted on the device) while the unique index still holds
it. A `convert` sees tombstones too (`deleted` set) and must not resurrect what
they stand for. `upgrade.status(logger)` reports the
marker's state and the remaining count. Hosts drive steps (a Durable Object
alarm per step, rescheduled while `more`; a job on PostgreSQL), never a request.
Once every database holding the collection reports `complete`, delete the
`upgrade` declaration; the old version's rows are then gone.

## Results, CAS, and retained deletion

Operations return `DbResult`: first inspect the Result, then read
`result.value.value`. Reads of one record carry `{ value, cas }`. Mutations use
explicit CAS when concurrency must be checked:

```typescript
const current = await tasks.get(logger, taskId);
if (current.isOk() && current.value.value !== undefined) {
  const { value, cas } = current.value.value;
  const replaced = await tasks.replace(
    logger,
    { ...value, status: 'done' },
    { cas },
  );
  // The caller handles replaced.isErr(), including CAS conflicts.
}
```

`remove(logger, id, { cas })` retains a soft-deletion tombstone and returns a
mutation result with `removed`. `restore` is explicit and CAS-aware; ordinary
writes do not silently resurrect deleted rows. Physical purge is a driver-level
maintenance capability, not an application-handle option.

`removeWhere(logger, { filter })` applies the declared filter and current model
version in one native bulk mutation, retaining matching live rows without
materializing them. It returns `DbResult<{ affected: number }>`; a repeat call
does not rewrite existing tombstones. Bind to the caller's transaction when
the deletion belongs to a larger atomic operation. Use `remove` with CAS for
an individual stale-writer check.

Deleted rows are excluded by default from reads, queries, aggregates, search,
and partition bundles. `includeDeleted: true` includes both live and retained
deleted rows. A unique value index declares `unique: true` and chooses
`uniquenessScope: 'allRecords' | 'liveRecords'`; restoration must reacquire any
released live-only claim atomically.

`DbQueryError.data.kind` distinguishes `database`, `invalid-query`,
`retired-view`, and `cas-conflict`. Do not convert a failure into a successful
empty result.

## Transactions and staged effects

`collection.bind(tx).models` joins the caller's transaction. There is no per-call
`{ tx }` override. `ModelHandleOf` names the operation surface; driver-bound
handles additionally expose the connection-only stored `upgrade` (below), which
runs its own transactions.

Only an explicit `commit()` saves a transaction. Leaving an `await using` scope
without it — by return, returned `Err` or throw — rolls back.

`DrizzleDriver.beginTransaction()` waits at most `acquireTimeoutMs` (driver
configuration, default 30 s) for a pool connection and `BEGIN`, then rejects
with `TX_BEGIN_TIMEOUT` (`TxBeginTimeoutErrorDescriptor`). postgres.js itself
queues for a connection without limit, so a pool whose connections are held or
lost would otherwise hang the caller. A connection that arrives after the
timeout rolls back at once and returns to the pool.

Handlers and workflows wrap only their database work in
`runtime.transact({ isolation? }, (tx) => work)`. Each attempt opens a fresh
committing cycle: `Ok` commits, `Err` or a throw rolls back. A serialization
failure or deadlock (SQLSTATE 40001/40P01, see `isRetryableTransactionError`)
from the work or at COMMIT repeats the whole attempt, at most four times in
total; the work therefore propagates DAL errors unchanged and maps them once at
its boundary. `createDriverTransactionRuntime({ driver, logger, isolation })`
sets the default isolation; `transact` may override it per call. Authentication,
validation and provider calls stay outside the callback: an attempt may run
more than once and cannot undo an external effect. Participants (`beforeCommit`
and `settle`) run once per attempt outcome.

The AI preview/commit engines drive cycles themselves through `begin`
(`TransactionCycleFactory`). Their cross-invocation effects are staged through
`cycle.effects`, activated only after durable commit, and discarded on rollback.
An activation failure cannot roll back an already durable transaction.

Use model handles directly for CRUD. A domain store is warranted when it owns a
multi-row invariant, not merely to repeat handle methods.

## Versioned construct views

`defineCollection(name, { versioned: true })` opts a participating Durable Object
collection into versioned storage. Public logical IDs stay unchanged; physical
rows are addressed by logical ID and revision. Ordinary collections avoid this
visibility machinery.

The driver owns branches and checkpoints. A branch pins committed state at
opening; successful checkpoints retain private writes, and failed checkpoints
discard only their writes. Query execution chooses visible winners before
filtering results, ordering, pagination, and aggregation. A newer nonmatching
version or tombstone cannot reveal an older matching row.

Main appends atomically retire the previous `is_head` flag and install one new
head per logical identity, including purge sentinels. Partial counterparts of
declared value indexes select only those heads. Historical rows and their indexes
remain intact for pinned views. Managed collection provisioning derives these
flags when reopening older versioned physical layouts and preserves existing
records, CAS, and pins. Externally managed stores require that provisioning before
the new reader is admitted; registering their schema alone does not upgrade disk.

Construct files and supporting records bind to the same checkpoint. Speculative
operations use short transactions; model/provider waits hold no SQL transaction.
Commit instead replays the script chain against current main within one bounded
transaction. Authoritative semantic checks and replay writes commit together or
roll back together. Private branch rows are never promoted.

Retirement rejects new admission through old handles with `retired-view`, drains
already-admitted storage operations, and then releases the pin. Idle history
collection retains each identity's newest committed version at or before the
oldest active pin plus newer versions. With no pins, current state remains;
retained tombstones are not historical garbage. Startup and ordinary requests do
not run GC.

The physical-layout cutover uses the driver's explicit
`migrateVersionedCollection` during downtime. Stop affected writers, preserve
committed IDs/content/CAS and legacy deletion identity, verify migration receipts,
and only then resume. It is not an automatic boot migration or a domain-row
version upgrade. The completed construct operator commands have been retired;
restore pre-cutover exports with the matching historical release and conversion
tooling before opening them with current readers.

SQLite initialization can replace legacy generated `val_*` text columns with
declared JSON expression indexes for the same paths. This rebuild preserves
stored JSON, IDs, timestamps, deletion markers, and CAS. Only the exact DAL-owned
non-unique legacy index is retired; unrelated indexes and constraints remain.
Unknown generated expressions, retyped columns, and removed paths still require
an explicit transition rather than silently discarding schema.

## PostgreSQL from Workers (Hyperdrive)

In a Cloudflare Worker or Durable Object, construct the driver with a
Hyperdrive binding's connection string and `pooler: 'hyperdrive'`:

```typescript
const driver = new DrizzleDriver({
  connectionString: env.HYPERDRIVE.connectionString,
  pooler: 'hyperdrive',
  maxConnections: 2,
  schemaManagement: 'external',
});
```

The driver then skips postgres.js type discovery and holds at most five client
connections. Like every postgres.js `DrizzleDriver`, it uses named prepared
statements. Its read-view identity
comes from the Hyperdrive configuration, because the connection string's host
changes per isolate. Hyperdrive owns origin TLS, so the configuration takes no
`ssl`. Hosts choose the path at composition. For the cells Workers, read
[Worker PostgreSQL](../recordless.web-cells/docs/worker-postgres.md) for the
binding, configuration, limits and caching policy.

## PostgreSQL over a client the host already holds (Bun `SQL`)

Where a platform hands the code a connected Bun `SQL` client (a database
binding whose host keeps the credentials and the connections), wrap it:

```typescript
import { createBunSqlDriver } from '@inkibra/dal-connection/bun-sql-driver';

const driver = createBunSqlDriver(env.APP_DB, { schemaManagement: 'external' });
```

The caller owns the client: `disconnect()` leaves it open. Statements go as
the client sends them, so a client behind a pooler that lends a connection
per transaction is set to unnamed statements (`prepare: false`) by whoever
opened it. `createDriver` remains the way to connect to a URL.

## Verification and implementation owners

Run package commands from this directory so `bunfig.toml` installs the schema
preload.

- `collection-builder.test.ts`: compiler proofs and real PGlite model/bundle behavior.
- `collection-builder.schema-runtime.test.ts`: validator and upgrade binding contracts.
- `drivers/durable-sqlite-driver.test.ts`: actual Workerd/SQLite driver scenarios.
- `__tests__/driver-contract-suite.ts`: shared driver behaviors.
- `access.ts` / `declarations.ts`: static eligibility and declaration contracts.
- `collection-builder.ts`: schema generation and source-bound model handles.
- `drivers/drizzle-driver.ts`: PostgreSQL query and mutation ownership.
- `drivers/durable-sqlite-driver.ts` / `durable-sqlite-store.ts`: SQLite operations,
  branch visibility, migration, and retention.

No benchmark result is implied by an index declaration. Inspect actual emitted
SQL and backend query plans when validating access-path use.
