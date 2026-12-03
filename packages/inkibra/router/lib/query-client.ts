import { type FilterExpression, Operators } from '@inkibra/filters';
import {
  createQueryCache,
  immutable,
  type CacheEntity,
  type Immutable,
  type OptimisticToken,
  type QueryCache,
} from '@inkibra/query-cache';
import type {
  AnyApiRoute,
  ClientApiExecutionResult,
  RouteHandlerArgs,
} from './api-route';
import { isClientTransportFailure } from './api-route-handler';
import type {
  ApplicationApiRouteHandler,
  ApplicationRouteContextInput,
} from './app-route';
import type { Selection } from './create-query';
import type { OptimisticUpdate } from './create-mutation';
import { isSerializableResultOk } from './result';

// ============================================================================
// Types
// ============================================================================

export type QueryPhase =
  | 'idle'
  | 'loading'
  | 'optimistic'
  | 'success'
  | 'revalidating'
  | 'revalidationError'
  | 'error';

export type QueryKey = string;

export type QueryState<TData = unknown, TError = unknown> = {
  data: TData | undefined;
  last: TData | undefined;
  error: TError | undefined;
  phase: QueryPhase;
  updatedAt: number;
};

export type QueryObserver<TData = unknown, TError = unknown> = {
  onStateChange: (state: QueryState<TData, TError>) => void;
};

export type QueryOptions = {
  staleTime?: number;
  optimisticScopes?: Array<string> | 'global' | false;
};

type QueryEntry<TData = unknown, TError = unknown> = {
  state: QueryState<TData, TError>;
  observers: Set<QueryObserver<TData, TError>>;
  promise: Promise<TData> | null;
  selection?: Selection;
  latestResponse?: TData;
  invalidationVersion: number;
  /** Restored from an earlier run (`hydrate`): answered once, then read again. */
  restored?: boolean;
  /** Read again behind a restored answer and changed: the next ask gets it as is. */
  answerOnce?: boolean;
};

/**
 * What a client keeps across runs of an app (`dehydrate`, `hydrate`): each
 * read's latest successful response, by its query key. JSON throughout.
 */
export type QueryClientSnapshot = {
  readonly entries: readonly {
    readonly key: string;
    readonly response: unknown;
    readonly updatedAt: number;
  }[];
};

function idleQueryState<TData, TError>(): QueryState<TData, TError> {
  return {
    data: undefined,
    last: undefined,
    error: undefined,
    phase: 'idle',
    updatedAt: 0,
  };
}

// ============================================================================
// Helpers
// ============================================================================

function hashSelection(selection?: Selection): string {
  if (!selection) return '';
  const hasFilter = 'filter' in selection && selection.filter;
  const sortedFilter = hasFilter
    ? Object.fromEntries(
        Object.entries(
          selection.filter as FilterExpression<Record<string, unknown>>,
        ).sort(([a], [b]) => a.localeCompare(b)),
      )
    : undefined;

  // Create a safe copy for stringify without undefined filter if it wasn't present
  const safeSelection = { ...selection };
  if (hasFilter) {
    (safeSelection as { filter: unknown }).filter = sortedFilter;
  }

  return JSON.stringify(safeSelection);
}

function buildQueryKey(
  name: string,
  selection?: Selection,
  args?: unknown,
  scopes?: QueryOptions['optimisticScopes'],
): QueryKey {
  return JSON.stringify({
    name,
    selection: selection ? hashSelection(selection) : undefined,
    args,
    scopes,
  });
}

function isCacheableEntity(value: unknown): value is CacheEntity {
  return (
    value !== null &&
    typeof value === 'object' &&
    'id' in value &&
    typeof value.id === 'string' &&
    'type' in value &&
    typeof value.type === 'string'
  );
}

export { buildQueryKey, hashSelection };

/** The entities a response's value carries: itself, or those it lists. */
function entitiesOf(value: unknown): CacheEntity[] {
  if (isCacheableEntity(value)) return [value];
  return Array.isArray(value) ? value.filter(isCacheableEntity) : [];
}

function pushToCache(cache: QueryCache, value: unknown) {
  for (const entity of entitiesOf(value))
    cache.set(entity.type, entity.id, entity);
}

// ============================================================================
// QueryClient
// ============================================================================

/** Observer for selection+scope changes (overlay and cache updates) */
export type SelectionObserver<TData = unknown> = {
  onDataChange: (data: TData | undefined) => void;
};

export class QueryClient {
  #cache: QueryCache;
  #queries = new Map<QueryKey, QueryEntry>();
  #revision = 0;
  // Advanced by clearAll. Work started under an older generation cannot write.
  #generation = 0;
  // Subscription keyed by `${type}::${scopesHash}` for selection+scope reactive updates
  #selectionObservers = new Map<string, Set<SelectionObserver>>();
  // Per-selection-type monotonic version, bumped on observer notification
  #selectionVersions = new Map<string, number>();

  constructor(cache?: QueryCache) {
    this.#cache = cache ?? createQueryCache();
    this.#cache.subscribeChanges((keys) => {
      this.#revision++;
      const types = new Set(
        [...keys].map((key) => key.slice(0, key.indexOf(':'))),
      );
      for (const type of types) this.#notifySelectionObservers({ type }, false);
    });
  }

  get cache(): QueryCache {
    return this.#cache;
  }

  get revision(): number {
    return this.#revision;
  }

  get generation(): number {
    return this.#generation;
  }

  /**
   * Subscribe to data changes for a selection+scopes combination.
   * This is used by runQuery to get live updates when overlays or cache change.
   *
   * Must be called at component render time (hook-safe).
   */
  subscribeToSelection<TData>(
    selection: Selection,
    scopes: QueryOptions['optimisticScopes'],
    observer: SelectionObserver<TData>,
  ): () => void {
    const subKey = this.#selectionSubscriptionKey(selection, scopes);
    let observers = this.#selectionObservers.get(subKey);
    if (!observers) {
      observers = new Set();
      this.#selectionObservers.set(subKey, observers);
    }
    observers.add(observer as SelectionObserver);
    return () => {
      observers?.delete(observer as SelectionObserver);
      if (observers?.size === 0) {
        this.#selectionObservers.delete(subKey);
      }
    };
  }

  /**
   * Invalidation version only. Cache writes update the snapshot revision but
   * never restart an otherwise settled network request.
   */
  getSelectionVersion(selection: Selection): number {
    return this.#selectionVersions.get(selection.type) ?? 0;
  }

  #selectionSubscriptionKey(
    selection: Selection,
    scopes: QueryOptions['optimisticScopes'],
  ): string {
    const scopesPart =
      scopes === 'global'
        ? 'global'
        : scopes === false
          ? 'none'
          : Array.isArray(scopes)
            ? scopes.join(',')
            : 'all';
    return `${selection.type}::${scopesPart}::${hashSelection(selection)}`;
  }

  #notifySelectionObservers(selection: Selection, invalidate = true) {
    if (invalidate)
      this.#selectionVersions.set(
        selection.type,
        (this.#selectionVersions.get(selection.type) ?? 0) + 1,
      );
    for (const [key, observers] of this.#selectionObservers.entries()) {
      if (!key.startsWith(`${selection.type}::`)) continue;

      // Notify observers - they will call getSnapshot to get fresh data
      for (const observer of observers) {
        observer.onDataChange(undefined); // Signal change, component will re-snapshot
      }
    }
  }

  getQueryState<TData, TError>(
    key: QueryKey,
  ): Immutable<QueryState<TData, TError>> | undefined {
    return this.#queries.get(key)?.state as
      Immutable<QueryState<TData, TError>> | undefined;
  }

  subscribe<TData, TError>(
    key: QueryKey,
    observer: QueryObserver<TData, TError>,
  ): () => void {
    let entry = this.#queries.get(key);
    if (!entry) {
      entry = {
        state: idleQueryState(),
        observers: new Set(),
        promise: null,
        invalidationVersion: 0,
      };
      this.#queries.set(key, entry);
    }
    // Cast needed because Map stores unknown/unknown
    (entry.observers as unknown as Set<QueryObserver<TData, TError>>).add(
      observer,
    );
    return () =>
      (entry?.observers as unknown as Set<QueryObserver<TData, TError>>).delete(
        observer,
      );
  }

  applyOptimistic<T extends CacheEntity>(
    entity: T,
    scope: string,
    token: OptimisticToken,
  ): void {
    this.#cache.setOptimistic(entity.type, entity.id, entity, scope, token);
  }

  /** A change on top of the cached entity (`QueryCache.updateOptimistic`). */
  updateOptimistic(
    update: OptimisticUpdate,
    scope: string,
    token: OptimisticToken,
  ): void {
    this.#cache.updateOptimistic(
      update.type,
      update.id,
      update.apply,
      scope,
      token,
    );
  }

  removeOptimistic(token: OptimisticToken): void {
    this.#cache.removeOptimistic(token);
  }

  /**
   * Publish an answered mutation's canonical responses, and keep its changes
   * (`updateOptimistic`) on the entities those did not carry until each is
   * read again (`QueryCache.settle`). A run that started before `clearAll`
   * publishes nothing and its changes go.
   */
  settle(
    token: OptimisticToken,
    responses: readonly unknown[],
    generation: number,
  ): void {
    if (generation !== this.#generation) {
      this.#cache.removeOptimistic(token);
      return;
    }
    this.#cache.settle(
      token,
      responses.flatMap((response) =>
        isSerializableResultOk(response) ? entitiesOf(response.value) : [],
      ),
    );
  }

  /**
   * Publish a mutation's canonical responses and retire its token. A run that
   * started before `clearAll` publishes nothing: its responses belong to the
   * cleared identity.
   */
  commit(
    token: OptimisticToken,
    responses: readonly unknown[],
    generation: number,
  ): void {
    if (generation !== this.#generation) {
      this.#cache.removeOptimistic(token);
      return;
    }
    this.#cache.transaction(() => {
      for (const response of responses) {
        if (isSerializableResultOk(response))
          pushToCache(this.#cache, response.value);
      }
      this.#cache.removeOptimistic(token);
    });
  }

  /**
   * Forget everything: stored responses, committed entities and optimistic
   * versions. Requests and mutation runs started earlier cannot write
   * afterwards; their own callers still receive their results. Mounted
   * queries are invalidated and refetch with their current context. Call on
   * logout or account switch.
   *
   * Data already held in React state (for example a settled `AwaitResult`
   * value) is outside the client; remount those trees on identity change.
   */
  clearAll(): void {
    this.#generation++;
    const types = new Set<string>();
    for (const key of this.#selectionObservers.keys())
      types.add(key.slice(0, key.indexOf('::')));
    const previous = Array.from(this.#queries.entries());
    this.#queries.clear();
    this.#cache.clearAll();
    this.#revision++;
    for (const [key, entry] of previous) {
      if (entry.selection) types.add(entry.selection.type);
      if (entry.observers.size === 0) continue;
      // Keep direct key subscribers attached to the replacement entry.
      this.#queries.set(key, {
        state: idleQueryState(),
        observers: entry.observers,
        promise: null,
        selection: entry.selection,
        invalidationVersion: 0,
      });
      this.#notify(key);
    }
    for (const type of types) this.#notifySelectionObservers({ type });
  }

  /**
   * Project entity-shaped successes through the cache. `entity-list` rebuilds
   * membership from the selection; otherwise the response owns membership and
   * order while each listed entity reads its current cache version.
   */
  getRouteSnapshot(
    key: QueryKey,
    selection: Selection,
    scopes: QueryOptions['optimisticScopes'],
    projection?: 'entity-list' | 'response',
  ): { data: unknown; available: boolean; optimistic: boolean } {
    const response = this.#queries.get(key)?.latestResponse;
    if (response === undefined)
      return { data: undefined, available: false, optimistic: false };
    if (!isSerializableResultOk(response)) {
      return { data: response, available: true, optimistic: false };
    }
    const options = { scopes: this.#readScopes(scopes) };
    if (isCacheableEntity(response.value)) {
      const entitySelection = {
        type: response.value.type,
        id: response.value.id,
      };
      const entry = this.#cache.get(
        entitySelection.type,
        entitySelection.id,
        options,
      );
      if (entry?.status !== 'ok' || entry.data === null) {
        return { data: undefined, available: false, optimistic: false };
      }
      return {
        data: { ...response, value: entry.data },
        available: true,
        optimistic: this.#cache.hasOptimistic(entitySelection, options),
      };
    }
    if (
      Array.isArray(response.value) &&
      response.value.every(isCacheableEntity)
    ) {
      if (projection === 'entity-list') {
        return {
          data: {
            ...response,
            value: this.#cache
              .query(
                selection.type,
                'id' in selection
                  ? {
                      filter: {
                        id: { operator: Operators.EQUAL, value: selection.id },
                      },
                    }
                  : selection,
                options,
              )
              .map((entry) => entry.data),
          },
          available: true,
          optimistic: this.#cache.hasOptimistic(selection, options),
        };
      }
      let optimistic = false;
      const value: unknown[] = [];
      for (const item of response.value) {
        const entry = this.#cache.get(item.type, item.id, options);
        optimistic ||= this.#cache.hasOptimistic(item, options);
        // Missing entries are eviction, not removal. Explicit removals may
        // shorten a server page; only a refetch can fill its missing slots.
        if (
          entry?.status === 'deleted' ||
          entry?.status === 'not-found' ||
          (entry?.status === 'ok' && entry.data === null)
        )
          continue;
        value.push(entry?.status === 'ok' ? entry.data : item);
      }
      return { data: { ...response, value }, available: true, optimistic };
    }
    return { data: response, available: true, optimistic: false };
  }

  invalidateBySelection(selection: Selection) {
    for (const [key, entry] of Array.from(this.#queries.entries())) {
      if (entry.selection && entry.selection.type === selection.type) {
        entry.invalidationVersion++;
        entry.state = { ...entry.state, updatedAt: 0 };
        this.#notify(key);
      }
    }

    // Notify selection-based subscribers so runQuery re-renders
    this.#notifySelectionObservers(selection);
  }

  /**
   * The latest successful responses, newest first (at most `limit`), to keep
   * for the next run of the app (`hydrate`). Responses only: optimistic
   * versions, failures and reads in flight are not kept. With `maxBytes`,
   * what fits in that many bytes as JSON, newest first: a read too big for
   * what is left is skipped, and an older smaller one may still fit (a
   * phone's storage has a quota; a skipped read is read again at launch).
   */
  dehydrate(
    options: { readonly limit?: number; readonly maxBytes?: number } = {},
  ): QueryClientSnapshot {
    const limit = options.limit ?? 200;
    const entries: QueryClientSnapshot['entries'][number][] = [];
    for (const [key, entry] of this.#queries) {
      if (
        entry.state.phase !== 'success' ||
        !isSerializableResultOk(entry.latestResponse)
      )
        continue;
      entries.push({
        key,
        response: entry.latestResponse,
        updatedAt: entry.state.updatedAt,
      });
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    const newest = entries.slice(0, limit);
    const budget = options.maxBytes;
    if (budget === undefined) return { entries: newest };
    let left = budget;
    const kept = newest.filter((entry) => {
      // UTF-8 bytes of its JSON, with the comma between entries.
      const size = new TextEncoder().encode(JSON.stringify(entry)).length + 1;
      if (size > left) return false;
      left -= size;
      return true;
    });
    return { entries: kept };
  }

  /**
   * Restores what an earlier run kept (`dehydrate`), before any read. Each
   * restored read answers at once the first time it is asked for and is read
   * again behind it: the app shows what it showed last time, then what is
   * current. Keys already read in this run are left alone.
   */
  hydrate(snapshot: QueryClientSnapshot): void {
    this.#cache.transaction(() => {
      for (const kept of snapshot.entries) {
        if (
          this.#queries.has(kept.key) ||
          !isSerializableResultOk(kept.response)
        )
          continue;
        const response = immutable(kept.response);
        this.#queries.set(kept.key, {
          state: {
            data: response,
            last: undefined,
            error: undefined,
            phase: 'success',
            updatedAt: kept.updatedAt,
          },
          observers: new Set(),
          promise: null,
          latestResponse: response,
          invalidationVersion: 0,
          restored: true,
        });
        pushToCache(this.#cache, kept.response.value);
      }
    });
    this.#revision++;
  }

  async fetchQuery<R extends AnyApiRoute>(
    handler: ApplicationApiRouteHandler<R>,
    args: RouteHandlerArgs<R>,
    options?: QueryOptions & {
      selection?: Selection;
      queryName?: string;
      context?: ApplicationRouteContextInput<R>;
    },
  ): Promise<Immutable<ClientApiExecutionResult<R>>> {
    const key = buildQueryKey(
      options?.queryName ?? handler.route.path,
      options?.selection,
      args,
      options?.optimisticScopes,
    );
    const entry = this.#ensureEntry<
      Immutable<ClientApiExecutionResult<R>>,
      unknown
    >(key, options?.selection);
    if (entry.answerOnce && entry.state.data !== undefined) {
      entry.answerOnce = false;
      return entry.state.data;
    }
    // Restored from an earlier run: answered now, read again behind it. A
    // different answer tells the selection's observers, whose next ask gets
    // it without another request. One still fresh for this read (kept less
    // than its stale time ago) is used as any fresh read is: not read again.
    const restored = entry.state.data;
    if (
      entry.restored &&
      restored !== undefined &&
      Date.now() - entry.state.updatedAt < (options?.staleTime ?? 0)
    ) {
      entry.restored = false;
      return restored;
    }
    if (entry.restored && restored !== undefined) {
      entry.restored = false;
      entry.state = { ...entry.state, updatedAt: 0 };
      const selection = options?.selection;
      void this.fetchQuery(handler, args, options).then(
        (current) => {
          if (
            selection === undefined ||
            JSON.stringify(current) === JSON.stringify(restored)
          )
            return;
          entry.answerOnce = true;
          this.#notifySelectionObservers(selection);
        },
        () => undefined,
      );
      return restored;
    }
    const isStale =
      entry.state.updatedAt === 0 ||
      Date.now() - entry.state.updatedAt > (options?.staleTime ?? 0);
    if (
      !isStale &&
      entry.state.data !== undefined &&
      entry.state.phase === 'success'
    ) {
      return entry.state.data;
    }

    if (entry.promise) return entry.promise;

    const nextPhase =
      entry.state.data !== undefined ? 'revalidating' : 'loading';
    entry.state = { ...entry.state, phase: nextPhase };
    this.#notify(key);

    const promise = (async () => {
      const generation = this.#generation;
      try {
        while (true) {
          const requestVersion = entry.invalidationVersion;
          try {
            const routeResponse = immutable(
              await handler.execute(
                args,
                options?.context ?? ({} as ApplicationRouteContextInput<R>),
              ),
            );
            // Cleared while in flight: the response belongs to the forgotten
            // identity. Return it to this caller only; publish nothing.
            if (generation !== this.#generation) return routeResponse;
            // Invalidation during a request requires a new read. Do not publish a
            // pre-invalidation response over a mutation's canonical cache value.
            if (requestVersion !== entry.invalidationVersion) continue;
            entry.latestResponse = routeResponse;

            if (isSerializableResultOk(routeResponse)) {
              entry.state = {
                ...entry.state,
                data: routeResponse,
                last: entry.state.last ?? entry.state.data,
                error: undefined,
                phase: 'success',
                updatedAt: Date.now(),
              };
              this.#cache.transaction(() =>
                pushToCache(this.#cache, routeResponse.value),
              );
            } else if (isClientTransportFailure(routeResponse)) {
              entry.state = {
                ...entry.state,
                error: routeResponse,
                phase: entry.state.data ? 'revalidationError' : 'error',
                updatedAt: Date.now(),
              };
            } else {
              // An error the route answered (not signed in, refused, a
              // server failure) is this read's answer, but never fresh: the
              // next ask reads again rather than keep a refusal for the
              // stale time.
              entry.state = {
                ...entry.state,
                data: routeResponse,
                last: entry.state.last ?? entry.state.data,
                error: undefined,
                phase: 'success',
                updatedAt: 0,
              };
            }
            this.#notify(key);
            this.#revision++;
            if (options?.selection)
              this.#notifySelectionObservers(options.selection, false);
            return routeResponse;
          } catch (err) {
            if (generation !== this.#generation) throw err;
            if (requestVersion !== entry.invalidationVersion) continue;
            entry.state = {
              ...entry.state,
              error: err,
              phase: entry.state.data ? 'revalidationError' : 'error',
              updatedAt: Date.now(),
            };
            this.#notify(key);
            throw err;
          }
        }
      } finally {
        entry.promise = null;
      }
    })();

    entry.promise = promise;
    return promise;
  }

  getData<T>(selection: Selection, scopes?: QueryOptions['optimisticScopes']) {
    return this.#resolveData<T>(selection, scopes);
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  #ensureEntry<TData, TError>(
    key: QueryKey,
    selection?: Selection,
  ): QueryEntry<TData, TError> {
    let entry = this.#queries.get(key) as QueryEntry<TData, TError> | undefined;
    if (!entry) {
      entry = {
        state: idleQueryState(),
        observers: new Set(),
        promise: null,
        invalidationVersion: 0,
        selection,
      };
      // Cast to unknown needed for Map type compatibility
      this.#queries.set(key, entry as unknown as QueryEntry<unknown, unknown>);
    } else if (selection && !entry.selection) {
      entry.selection = selection;
    }
    return entry;
  }

  #notify(key: QueryKey) {
    const entry = this.#queries.get(key);
    if (!entry) return;
    for (const observer of entry.observers) {
      observer.onStateChange(entry.state);
    }
  }

  #readScopes(scopes: QueryOptions['optimisticScopes']): string[] {
    if (scopes === false) return [];
    if (scopes === 'global') return ['global'];
    if (scopes)
      return ['global', ...scopes.filter((scope) => scope !== 'global')];
    return this.#cache.getScopes();
  }

  #resolveData<T>(
    selection: Selection | undefined,
    scopes: QueryOptions['optimisticScopes'],
  ): Immutable<T> | undefined {
    if (!selection) return undefined;
    const options = { scopes: this.#readScopes(scopes) };
    if ('id' in selection) {
      const entry = this.#cache.get<T>(selection.type, selection.id, options);
      return entry?.status === 'ok' ? (entry.data ?? undefined) : undefined;
    }
    return this.#cache
      .query(selection.type, selection, options)
      .map((entry) => entry.data) as Immutable<T>;
  }
}
