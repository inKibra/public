/**
 * @inkibra/query-cache
 *
 * Query cache with:
 * - Entity storage by type:id
 * - Status tracking (ok, not-found, deleted, error)
 * - DSL query support
 * - Optimistic overlays (global + scoped): a whole version of an entity,
 *   or a change applied on top of whatever the server last said
 * - SSR serialize/hydrate (committed only)
 * - Subscription by DSL selection with scope support
 */

import { matchesFilters, type QueryParams } from '@inkibra/filters';

// Re-export the canonical filter/DSL surface for consumers.
export * from '@inkibra/filters';

// ============================================================================
// Types
// ============================================================================

export type EntityId = string;
export type EntityType = string;
export type EntityKey = `${EntityType}:${EntityId}`;

export type Immutable<T> = T extends
  string | number | boolean | bigint | symbol | null | undefined
  ? T
  : T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? { readonly [K in keyof T]: Immutable<T[K]> }
      : T;
export type OptimisticToken = symbol;
export type CacheEntity = { type: EntityType; id: EntityId };
/**
 * What a write shows before the server answers. A whole version replaces
 * what is under it. A change (`apply`) is made again on every read, on top
 * of the committed entity and the overlays before it, so a server read that
 * lands meanwhile shows with the change still on it, and removing an earlier
 * write's change leaves a later one's standing.
 */
type Overlay = {
  readonly token: OptimisticToken;
  /**
   * Its write was answered (`settle`): it stays until its entity is next
   * written (the read that follows the write), never falling back to the
   * value from before the write in between.
   */
  readonly settling?: true;
} & (
  | { readonly entry: CacheEntry }
  | {
      readonly type: EntityType;
      readonly id: EntityId;
      /** The entity with the change, or undefined to leave it as it is. */
      readonly apply: (current: Immutable<unknown>) => unknown;
    }
);

/** Readonly ownership boundary; development additionally enforces it at runtime. */
export function immutable<T>(value: T): Immutable<T> {
  if (process.env.NODE_ENV === 'production') return value as Immutable<T>;
  const seen = new WeakSet<object>();
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== 'object' || seen.has(item)) return;
    seen.add(item);
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(value);
  return value as Immutable<T>;
}

/** Create an independent mutable draft; cached references remain readonly. */
export function copyForEditing<T>(value: Immutable<T>): T {
  return structuredClone(value) as T;
}

/**
 * Canonical entity status:
 * - 'ok': Data is valid
 * - 'not-found': Entity does not exist (404)
 * - 'deleted': Entity was deleted
 * - 'error': Last fetch failed (canonical/persistent error)
 */
export type CacheStatus = 'ok' | 'not-found' | 'deleted' | 'error';

/**
 * Cache entry with data and status.
 * - data present + status: 'error' = "Stale with error" (Got before, now failing)
 * - data null + status: 'error' = "Hard error" (Never got it, failing)
 * - data present + status: 'ok' = Valid data
 * - data null + status: 'not-found' = Entity does not exist
 */
export type CacheEntry<T = unknown> = {
  readonly data: Immutable<T> | null;
  readonly status: CacheStatus;
  readonly updatedAt: number;
  readonly type: EntityType;
  readonly id: EntityId;
};

export type CacheConfig = {
  /** Default stale time in ms (default: 0 = always stale) */
  defaultStaleTime?: number;

  /** Per-type stale time overrides */
  staleTimeByType?: Record<EntityType, number>;
};

export type QueryCacheState = {
  entities: Record<EntityKey, CacheEntry>;
};

export type CacheSubscriber<T = unknown> = (
  entry: CacheEntry<T>,
  key: EntityKey,
) => void;

export type Selection = QueryParams & {
  type: EntityType;
  id?: EntityId;
};

/** Options for read operations */
export type ReadOptions = {
  /** Scopes to merge (default: ['global']) */
  scopes?: string[];
};

/** Subscriber registration with scopes */
type SubscriberRegistration = {
  callback: CacheSubscriber;
  scopes: string[];
};

// ============================================================================
// QueryCache Class
// ============================================================================

export class QueryCache {
  /** Committed entity storage */
  private _entities: Map<EntityKey, CacheEntry> = new Map();

  /** Optimistic overlays keyed by scope, then by entity key */
  private _optimistic: Map<string, Map<EntityKey, Overlay[]>> = new Map();
  /** Bumped whenever an overlay is added, settled or removed. */
  private _optimisticRevision = 0;
  /**
   * Merged entries as last made, by key and scopes: the same object while
   * the committed entry and the overlays are the same, so a reader that
   * compares by identity is not told of a change that is none.
   */
  private _merged = new Map<
    string,
    {
      readonly committed: CacheEntry | undefined;
      readonly layers: readonly Overlay[];
      readonly entry: CacheEntry | undefined;
    }
  >();
  private _listeners = new Set<(keys: ReadonlySet<EntityKey>) => void>();
  private _batch: Set<EntityKey> | undefined;

  /** Subscribers keyed by entity key or type */
  private _subscribers: Map<
    EntityKey | EntityType,
    Set<SubscriberRegistration>
  > = new Map();

  private _config: Required<CacheConfig>;

  constructor(config: CacheConfig = {}) {
    this._config = {
      defaultStaleTime: config.defaultStaleTime ?? 0,
      staleTimeByType: config.staleTimeByType ?? {},
    };
    // Initialize global scope
    this._optimistic.set('global', new Map());
  }

  // --------------------------------------------------------------------------
  // Helper: Merged Entry Resolution
  // --------------------------------------------------------------------------

  /**
   * Get the merged entry for a key, layering committed -> global -> scoped
   * overlays, each scope's in the order they were made. A whole version
   * replaces what is under it; a change is applied to it.
   */
  private _getMergedEntry<T>(
    key: EntityKey,
    scopes: string[] = ['global'],
  ): CacheEntry<T> | undefined {
    const committed = this._entities.get(key);
    const layers: Overlay[] = [];
    for (const scope of scopes) {
      const overlays = this._optimistic.get(scope)?.get(key);
      if (overlays) layers.push(...overlays);
    }
    const memoKey = `${key}\u0000${scopes.join('\u0000')}`;
    if (layers.length === 0) {
      this._merged.delete(memoKey);
      return committed as CacheEntry<T> | undefined;
    }
    const memo = this._merged.get(memoKey);
    if (
      memo &&
      memo.committed === committed &&
      memo.layers.length === layers.length &&
      memo.layers.every((layer, index) => layer === layers[index])
    )
      return memo.entry as CacheEntry<T> | undefined;
    let entry = committed;
    for (const layer of layers) {
      if ('entry' in layer) {
        entry = layer.entry;
        continue;
      }
      // A change needs something to change: an entity the cache does not
      // hold (or holds as gone) stays as it is.
      if (entry?.status !== 'ok' || entry.data === null) continue;
      const data = layer.apply(entry.data);
      if (data === undefined) continue;
      entry = immutable({
        data: data as Immutable<unknown>,
        status: 'ok',
        updatedAt: entry.updatedAt,
        type: layer.type,
        id: layer.id,
      });
    }
    this._merged.set(memoKey, { committed, layers, entry });
    return entry as CacheEntry<T> | undefined;
  }

  /**
   * Get all entity keys for a type from committed AND optimistic scopes.
   */
  private _getAllKeysForType(
    type: EntityType,
    scopes: string[],
  ): Set<EntityKey> {
    const keys = new Set<EntityKey>();

    // Committed keys
    for (const key of this._entities.keys()) {
      if (key.startsWith(`${type}:`)) {
        keys.add(key);
      }
    }

    // Optimistic keys from relevant scopes
    for (const scope of scopes) {
      const scopeMap = this._optimistic.get(scope);
      if (scopeMap) {
        for (const key of scopeMap.keys()) {
          if (key.startsWith(`${type}:`)) {
            keys.add(key);
          }
        }
      }
    }

    return keys;
  }

  // --------------------------------------------------------------------------
  // Entity Operations (Read)
  // --------------------------------------------------------------------------

  /**
   * Get an entity by type and id, with optional scope merging.
   */
  get<T>(
    type: EntityType,
    id: EntityId,
    options?: ReadOptions,
  ): CacheEntry<T> | undefined {
    const key: EntityKey = `${type}:${id}`;
    return this._getMergedEntry<T>(key, options?.scopes ?? ['global']);
  }

  /**
   * Check if entity is stale based on config.
   * Note: Staleness is typically decided by queries, but this helper is available.
   */
  isStale(type: EntityType, id: EntityId, options?: ReadOptions): boolean {
    const entry = this.get(type, id, options);
    if (!entry) return true;

    const staleTime =
      this._config.staleTimeByType[type] ?? this._config.defaultStaleTime;
    return Date.now() - entry.updatedAt > staleTime;
  }

  // --------------------------------------------------------------------------
  // Entity Operations (Write - Committed)
  // --------------------------------------------------------------------------

  /**
   * Set an entity with data (status: 'ok')
   */
  set<T>(type: EntityType, id: EntityId, data: T): void {
    const key: EntityKey = `${type}:${id}`;
    const entry: CacheEntry<T> = {
      data: data as Immutable<T>,
      status: 'ok',
      updatedAt: Date.now(),
      type,
      id,
    };
    this._entities.set(key, immutable(entry));
    this._retireSettled(key);
    this._notify(key);
  }

  /**
   * Set canonical status for an entity (e.g., 'not-found', 'deleted', 'error')
   * Optionally preserves existing data for stale-with-error scenarios.
   */
  setStatus(
    type: EntityType,
    id: EntityId,
    status: CacheStatus,
    preserveData = false,
  ): void {
    const key: EntityKey = `${type}:${id}`;
    const existing = this._entities.get(key);

    const entry: CacheEntry = {
      data: preserveData && existing ? existing.data : null,
      status,
      updatedAt: Date.now(),
      type,
      id,
    };
    this._entities.set(key, immutable(entry));
    this._retireSettled(key);
    this._notify(key);
  }

  /**
   * Delete an entity from committed storage
   */
  delete(type: EntityType, id: EntityId): boolean {
    const key: EntityKey = `${type}:${id}`;
    const deleted = this._entities.delete(key);
    if (deleted) {
      this._retireSettled(key);
      this._notify(key);
    }
    return deleted;
  }

  /**
   * The entity was written by the server's word: the overlays of answered
   * writes (`settle`) on it are done. Those of writes still under way stay.
   */
  private _retireSettled(key: EntityKey): void {
    for (const scopeMap of this._optimistic.values()) {
      const overlays = scopeMap.get(key);
      if (!overlays?.some((overlay) => overlay.settling)) continue;
      const remaining = overlays.filter((overlay) => !overlay.settling);
      if (remaining.length) scopeMap.set(key, remaining);
      else scopeMap.delete(key);
      this._optimisticRevision++;
    }
  }

  // --------------------------------------------------------------------------
  // Optimistic Operations
  // --------------------------------------------------------------------------

  /** Install a full entity version. Each mutation owns its token. */
  setOptimistic<T>(
    type: EntityType,
    id: EntityId,
    data: T,
    scope = 'global',
    token: OptimisticToken = Symbol('optimistic'),
  ): OptimisticToken {
    const key: EntityKey = `${type}:${id}`;
    let scopeMap = this._optimistic.get(scope);
    if (!scopeMap) {
      scopeMap = new Map();
      this._optimistic.set(scope, scopeMap);
    }
    const overlays = scopeMap.get(key) ?? [];
    const entry: CacheEntry<T> = {
      data: data as Immutable<T>,
      status: 'ok',
      updatedAt: Date.now(),
      type,
      id,
    };
    scopeMap.set(key, [...overlays, { token, entry: immutable(entry) }]);
    this._optimisticRevision++;
    this._notify(key);
    return token;
  }

  /**
   * Install a change to an entity the cache holds: made again on every read,
   * on top of the committed entity and the overlays before it, until its
   * token is retired (`commit`, `settle`, `removeOptimistic`). `apply`
   * returns the entity with the change, or undefined to leave it as it is;
   * it must not edit what it is given.
   */
  updateOptimistic<T>(
    type: EntityType,
    id: EntityId,
    apply: (current: Immutable<T>) => Immutable<T> | undefined,
    scope = 'global',
    token: OptimisticToken = Symbol('optimistic'),
  ): OptimisticToken {
    const key: EntityKey = `${type}:${id}`;
    let scopeMap = this._optimistic.get(scope);
    if (!scopeMap) {
      scopeMap = new Map();
      this._optimistic.set(scope, scopeMap);
    }
    scopeMap.set(key, [
      ...(scopeMap.get(key) ?? []),
      {
        token,
        type,
        id,
        // The cache holds entities untyped; the caller names the type it changes.
        apply: (current) => apply(current as Immutable<T>),
      },
    ]);
    this._optimisticRevision++;
    this._notify(key);
    return token;
  }

  /**
   * How many times the overlays have changed (one added, settled, retired):
   * what a reader compares to know a write is showing, or stopped showing,
   * ahead of the server.
   */
  get optimisticRevision(): number {
    return this._optimisticRevision;
  }

  /** Whether any entity of the type has an overlay in these scopes. */
  hasOptimisticType(type: EntityType, options?: ReadOptions): boolean {
    for (const scope of options?.scopes ?? ['global']) {
      for (const key of this._optimistic.get(scope)?.keys() ?? [])
        if (key.startsWith(`${type}:`)) return true;
    }
    return false;
  }

  /** Remove only this mutation's versions. */
  removeOptimistic(token: OptimisticToken): void {
    this.transaction(() => {
      for (const scopeMap of this._optimistic.values()) {
        for (const [key, overlays] of scopeMap) {
          const remaining = overlays.filter(
            (overlay) => overlay.token !== token,
          );
          if (remaining.length === overlays.length) continue;
          if (remaining.length) scopeMap.set(key, remaining);
          else scopeMap.delete(key);
          this._optimisticRevision++;
          this._notify(key);
        }
      }
    });
  }

  /** Canonical writes and token retirement are one observable transition. */
  commit<T extends CacheEntity>(
    token: OptimisticToken,
    entities: readonly T[],
  ): void {
    this.transaction(() => {
      for (const entity of entities) this.set(entity.type, entity.id, entity);
      this.removeOptimistic(token);
    });
  }

  /**
   * The write was answered. Its canonical entities go in, which retires its
   * overlays on them; its overlays on entities the answer did not carry stay
   * until each is next written (the read the write causes), so what the
   * member did does not disappear between the answer and that read. A write
   * that failed is `removeOptimistic` instead: its change goes back.
   */
  settle<T extends CacheEntity>(
    token: OptimisticToken,
    entities: readonly T[],
  ): void {
    this.transaction(() => {
      for (const scopeMap of this._optimistic.values()) {
        for (const [key, overlays] of scopeMap) {
          if (!overlays.some((overlay) => overlay.token === token)) continue;
          scopeMap.set(
            key,
            overlays.map((overlay) =>
              overlay.token === token
                ? { ...overlay, settling: true as const }
                : overlay,
            ),
          );
          this._optimisticRevision++;
        }
      }
      for (const entity of entities) this.set(entity.type, entity.id, entity);
    });
  }

  transaction(write: () => void): void {
    if (this._batch) {
      write();
      return;
    }
    const keys = new Set<EntityKey>();
    this._batch = keys;
    try {
      write();
    } finally {
      this._batch = undefined;
      for (const key of keys) this._notifySubscribers(key);
      if (keys.size) this._notifyListeners(keys);
    }
  }

  subscribeChanges(
    listener: (keys: ReadonlySet<EntityKey>) => void,
  ): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  getScopes(): string[] {
    return [...this._optimistic.keys()];
  }

  /** Includes overlays removing a previously matching entity from the result. */
  hasOptimistic(selection: Selection, options?: ReadOptions): boolean {
    const scopes = options?.scopes ?? ['global'];
    if (!scopes.some((scope) => this._optimistic.get(scope)?.size))
      return false;
    const keys =
      selection.id !== undefined
        ? new Set<EntityKey>([`${selection.type}:${selection.id}`])
        : new Set<EntityKey>(
            [
              ...this.query(selection.type, selection, { scopes }),
              ...this.query(selection.type, selection, { scopes: [] }),
            ].map((entry): EntityKey => `${entry.type}:${entry.id}`),
          );
    for (const key of keys) {
      for (const scope of scopes) {
        if (this._optimistic.get(scope)?.get(key)?.length) return true;
      }
    }
    return false;
  }

  /**
   * Clear all optimistic overlays for a scope
   */
  clearScope(scope: string): void {
    const scopeMap = this._optimistic.get(scope);
    if (scopeMap) {
      const keys = Array.from(scopeMap.keys());
      scopeMap.clear();
      this._optimisticRevision++;
      // Notify all affected keys
      for (const key of keys) {
        this._notify(key);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Query Operations (DSL)
  // --------------------------------------------------------------------------

  /**
   * Query entities by type and optional DSL params, with scope merging.
   */
  query<T>(
    type: EntityType,
    params?: QueryParams,
    options?: ReadOptions,
  ): Array<CacheEntry<T>> {
    const scopes = options?.scopes ?? ['global'];
    const allKeys = this._getAllKeysForType(type, scopes);
    const results: Array<CacheEntry<T>> = [];

    for (const key of allKeys) {
      const entry = this._getMergedEntry<T>(key, scopes);
      if (!entry) continue;

      // Skip entries that are not 'ok' status
      if (entry.status !== 'ok') continue;
      if (entry.data === null) continue;

      // Apply filter if provided
      if (params?.filter) {
        const entity = entry.data as Record<string, unknown>;
        if (!matchesFilters(entity, params.filter)) continue;
      }

      results.push(entry);
    }

    // Apply sorting if provided
    if (params?.sortKey) {
      const direction = params.sort === 'asc' ? 1 : -1;
      const sortKey = params.sortKey;
      results.sort((a, b) => {
        const aVal = (a.data as Record<string, unknown>)[sortKey];
        const bVal = (b.data as Record<string, unknown>)[sortKey];
        // Compare values (handle string, number, date-like comparisons)
        if (aVal == null && bVal == null) return 0;
        if (aVal == null) return 1 * direction;
        if (bVal == null) return -1 * direction;
        if (aVal < bVal) return -1 * direction;
        if (aVal > bVal) return 1 * direction;
        return 0;
      });
    }

    // Apply limit if provided
    if (params?.limit) {
      return results.slice(0, params.limit);
    }

    return results;
  }

  // --------------------------------------------------------------------------
  // Subscriptions
  // --------------------------------------------------------------------------

  /**
   * Subscribe to a specific entity with scope support.
   */
  subscribe<T>(
    type: EntityType,
    id: EntityId,
    callback: CacheSubscriber<T>,
    options?: ReadOptions,
  ): () => void {
    const key: EntityKey = `${type}:${id}`;
    return this._addSubscriber(
      key,
      callback as CacheSubscriber,
      options?.scopes ?? ['global'],
    );
  }

  /**
   * Subscribe to all entities of a type with scope support.
   */
  subscribeToType<T>(
    type: EntityType,
    callback: CacheSubscriber<T>,
    options?: ReadOptions,
  ): () => void {
    return this._addSubscriber(
      type,
      callback as CacheSubscriber,
      options?.scopes ?? ['global'],
    );
  }

  /**
   * Subscribe to entities matching a selection (DSL-based) with scope support.
   */
  subscribeToSelection<T>(
    selection: Selection,
    callback: CacheSubscriber<T>,
    options?: ReadOptions,
  ): () => void {
    const scopes = options?.scopes ?? ['global'];

    if (selection.id) {
      // Specific entity
      return this.subscribe(selection.type, selection.id, callback, options);
    }

    // Type-based subscription with filter
    const wrappedCallback: CacheSubscriber = (entry, key) => {
      if (entry.status !== 'ok' || entry.data === null) return;
      if (selection.filter) {
        const entity = entry.data as Record<string, unknown>;
        if (!matchesFilters(entity, selection.filter)) return;
      }
      callback(entry as CacheEntry<T>, key);
    };

    return this._addSubscriber(selection.type, wrappedCallback, scopes);
  }

  private _addSubscriber(
    key: EntityKey | EntityType,
    callback: CacheSubscriber,
    scopes: string[],
  ): () => void {
    if (!this._subscribers.has(key)) {
      this._subscribers.set(key, new Set());
    }

    const registration: SubscriberRegistration = { callback, scopes };
    this._subscribers.get(key)!.add(registration);

    return () => {
      this._subscribers.get(key)?.delete(registration);
    };
  }

  private _notify(key: EntityKey): void {
    if (this._batch) {
      this._batch.add(key);
      return;
    }
    this._notifySubscribers(key);
    const keys = new Set([key]);
    this._notifyListeners(keys);
  }

  private _notifyListeners(keys: ReadonlySet<EntityKey>): void {
    for (const listener of this._listeners) {
      try {
        listener(keys);
      } catch (error) {
        // Observer failures must not interrupt delivery or replace write errors.
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  private _notifySubscribers(key: EntityKey): void {
    // Parse type from key
    const colonIndex = key.indexOf(':');
    const type = key.substring(0, colonIndex) as EntityType;

    // Notify specific key subscribers
    const keySubscribers = this._subscribers.get(key);
    if (keySubscribers) {
      for (const reg of keySubscribers) {
        const entry = this._getMergedEntry(key, reg.scopes);
        if (entry) {
          try {
            reg.callback(entry, key);
          } catch (error) {
            queueMicrotask(() => {
              throw error;
            });
          }
        }
      }
    }

    // Notify type subscribers
    const typeSubscribers = this._subscribers.get(type);
    if (typeSubscribers) {
      for (const reg of typeSubscribers) {
        const entry = this._getMergedEntry(key, reg.scopes);
        if (entry) {
          try {
            reg.callback(entry, key);
          } catch (error) {
            queueMicrotask(() => {
              throw error;
            });
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Invalidation
  // --------------------------------------------------------------------------

  /**
   * Invalidate an entity (marks as stale by setting updatedAt to 0)
   */
  invalidate(type: EntityType, id: EntityId): void {
    const key: EntityKey = `${type}:${id}`;
    const entry = this._entities.get(key);
    if (entry) {
      this._entities.set(key, immutable({ ...entry, updatedAt: 0 }));
      this._notify(key);
    }
  }

  /**
   * Invalidate all entities of a type
   */
  invalidateType(type: EntityType): void {
    for (const [key, entry] of Array.from(this._entities.entries())) {
      if (key.startsWith(`${type}:`)) {
        this._entities.set(key, immutable({ ...entry, updatedAt: 0 }));
        this._notify(key);
      }
    }
  }

  /**
   * Clear all committed data (does not clear optimistic)
   */
  clear(): void {
    const keys = Array.from(this._entities.keys());
    this._entities.clear();
    // Notify subscribers that entities were cleared
    for (const key of keys) {
      this._notify(key);
    }
  }

  /**
   * Clear everything including optimistic overlays
   */
  clearAll(): void {
    // Collect all keys from committed and optimistic before clearing
    const allKeys = new Set<EntityKey>();
    for (const key of this._entities.keys()) {
      allKeys.add(key);
    }
    for (const scopeMap of this._optimistic.values()) {
      for (const key of scopeMap.keys()) {
        allKeys.add(key);
      }
    }

    this._entities.clear();
    this._optimistic.clear();
    this._optimistic.set('global', new Map());
    this._merged.clear();
    this._optimisticRevision++;

    // Notify subscribers that entities were cleared
    for (const key of allKeys) {
      this._notify(key);
    }
  }

  // --------------------------------------------------------------------------
  // SSR Serialization (Committed Only)
  // --------------------------------------------------------------------------

  /**
   * Serialize cache state for SSR hydration (committed only, excludes optimistic)
   */
  serialize(): string {
    const state: QueryCacheState = {
      entities: Object.fromEntries(this._entities),
    };
    return JSON.stringify(state);
  }

  /**
   * Hydrate cache from serialized state (committed only)
   */
  hydrate(serialized: string): void {
    const state: QueryCacheState = JSON.parse(serialized);
    for (const [key, entry] of Object.entries(state.entities)) {
      this._entities.set(key as EntityKey, immutable(entry));
    }
  }

  /**
   * Get raw state (for embedding in HTML) - committed only
   */
  getState(): QueryCacheState {
    return {
      entities: Object.fromEntries(this._entities),
    };
  }

  /**
   * Hydrate from state object (committed only)
   */
  hydrateFromState(state: QueryCacheState): void {
    for (const [key, entry] of Object.entries(state.entities)) {
      this._entities.set(key as EntityKey, immutable(entry));
    }
  }
}

// ============================================================================
// Factory
// ============================================================================

export function createQueryCache(config?: CacheConfig): QueryCache {
  return new QueryCache(config);
}

// ============================================================================
// Default Export
// ============================================================================

export default QueryCache;
