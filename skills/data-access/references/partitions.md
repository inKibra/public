# Collection partitions

A partition is a named shared key across models in one collection: everything
about one post, one person or one mailbox. It is a query/index mechanism, not a
repository abstraction, physical-sharding promise, authorization check, or
transaction boundary.

## Declare the relationship at composition

Call `.addPartition('post', { key: [Key.text()] })` before registering models,
then map each model: `partitions: { post: ['postId'] }`, or `null` when the
model does not participate (omission is a type error). Related models can use
different fields, including object paths: a post's own `postId`, a reply's
`parentPostId`, a reaction's `target.postId`. Use real owner fields and brands,
not a new consumer-local string key. Keep declarations with the existing
collection composition, not per request.

## What it builds

One index per partition, across its member types: each member's key field(s),
then `created, id`, limited to the member types (plus a head-only copy on
versioned collections). All members of one key value sit together in key and
time order, so a read is one seek and an ordered walk. Non-member rows pay
nothing; each member row pays one entry, as a per-type index would.

The framework builds no per-type index from a mapping, and a key field is not an
indexed per-type path in the typed query surface. A model queried by its key on
its own ("this person's channels") declares `Index.value({ fields: ['personId'] })`
or a wider ordered index. Most partition members in the repository already do.

Adding a model to a partition changes the index expression: the partition's index
is rebuilt (one write per member row), never the table.

## Read through the bound collection

```typescript
const post = collection.bind(source).partition('post');
await post.get(logger, { key: [postId] }); // every member's rows, by model
await post.getMany(logger, { keys: [[a], [b]] }); // { key, models } per key
await post.page(logger, {
  key: [postId],
  limit: 20,
  direction: 'DESC', // default; 'ASC' for oldest first
  types: ['COMMENT'], // optional; narrows the returned union
  after: cursor, // the previous page's `next`
});
```

- `page` returns `{ rows, next? }`; `next` is present when the page is full. Keyset
  paging costs the same at any depth; prefer it to offsets.
- A filter on one member type that is a small share of a large partition walks
  past the other members; use that model's own declared index instead.
- A parent stored under its own id (the post) is one more `get`.
- There is no `refine` on partition reads. Filter a page in code, or query one
  model with its own index.
- Reads work on any source (`driver`, a transaction, a branch checkpoint) and pin
  the partition index on Durable Object SQLite.
- `listDistinctPartitionValues(logger, name, { types }?)` lists distinct keys; it
  is not paginated, so don't use it as a request-time listing of a large set.

Pass the actual branded key from the authorized operation even though the DAL's
key parameter is a string. A missing key must not become an empty string,
wildcard, or unscoped fallback. A matching key alone does not establish that the
requesting principal may read the aggregate.

## Sources

- [`collection-builder.ts`](../../../packages/inkibra/dal-connection/collection-builder.ts):
  `addPartition`, partition index derivation, bound `partition(name)`.
- [`partition-index.ts`](../../../packages/inkibra/dal-connection/partition-index.ts):
  the index and query expressions both drivers share.
- [`collection-builder.test.ts`](../../../packages/inkibra/dal-connection/collection-builder.test.ts):
  bundles and ordered pages on PGlite; `drivers/durable-sqlite-driver.test.ts` for
  Durable Object SQLite (pinned reads, branch views).
- [DAL README](../../../packages/inkibra/dal-connection/README.md#partition-reads).
