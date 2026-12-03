# @inkibra/query-cache

Caching system with committed storage and optimistic scoped overlays, DSL-based querying with filters and sorting, staleness tracking, and SSR hydration support. Includes entity status tracking and multi-scope subscriber management.

## Install

```bash
bun add @inkibra/query-cache
```

## Optimistic entity views

The cache owns both committed entities and full-entity optimistic versions.
Reads resolve scopes in the supplied order (global, then page scope), with
the latest write winning within each scope, before filtering/sorting/limiting.
They expose deeply readonly data; development writes recursively freeze it.
Production reads do not copy or freeze values.

Selections inherit the canonical `QueryParams` filter contract, including
recursive `$and` / `$or` groups. These groups evaluate the resolved entity,
not each optimistic version independently.

```ts
const token = cache.setOptimistic('Task', task.id, optimisticTask, 'page');
const entries = cache.query('Task', params, { scopes: ['global', 'page'] });

// Failure: remove only this mutation's overlays.
cache.removeOptimistic(token);

// Success: install server entities and remove the token in one transition.
cache.commit(token, [canonicalTask]);
```

Use the optional fifth `setOptimistic` argument to share a token across keys.
`subscribeChanges` reports affected keys once per transaction, even when a
rollback removes an optimistic-only entity. `hasOptimistic` reports overlay
contribution, including exclusion of a previously matching entity.

Each subscriber and change listener is isolated: a throwing observer cannot
skip other callbacks or mask the transaction's original write error. Observer
errors are rethrown in microtasks after synchronous notification delivery.

The router consumes this cache rather than maintaining a second overlay store.
See the [query-system reference](../../../docs/design/inkibra-query-system.md)
for reduced query snapshots, explicit refresh and mutation lifecycle semantics.

## License

MIT
