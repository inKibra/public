/**
 * A page's query, observed without a renderer: the router's `useQuery`
 * (`query-runtime-react.ts`) as a plain object a host binds to its own
 * reactivity. It reads through the page's query runtime (`ctx[QUERY_RUNTIME]`:
 * the page's routes only, its optimistic scope), keeps the same promise while
 * nothing it reads changes, starts again when an invalidation touches one of
 * its selections (a mutation's), and reports the cached value with its
 * provenance. The NSH binding wraps it in a signal.
 */
import type { Immutable } from '@inkibra/query-cache';
import type { Query, Selection } from './create-query';
import {
  type ApiImplementationsMap,
  type AvailableRoutesFromImplementations,
  createQueryRuntime,
  QUERY_RUNTIME,
  readQuerySnapshot,
  type RequiredRoutesAvailable,
  type RunQueryOptions,
  type SkipQuery,
  skipQuery,
  type WithQueryRuntime,
} from './query-runtime';
import type { ApiRouteMap } from './app-route';
import type { QueryClient } from './query-client';

export type QueryObservation<TResult> = {
  /** The read: the cached value's promise, the same until an invalidation. */
  readonly promise: Promise<Immutable<TResult>>;
  /** The value in the cache now (with optimistic overlays), if any. */
  readonly value: Immutable<TResult> | undefined;
  readonly optimistic: boolean;
};

export type QueryObserver<TResult> = {
  readonly current: () => QueryObservation<TResult>;
  /** Called when the observation changes (an invalidation, a write). */
  readonly subscribe: (listener: () => void) => () => void;
  /** Reads again now, past the stale time. */
  readonly refetch: () => Promise<Immutable<TResult>>;
  readonly dispose: () => void;
};

export function observeQuery<
  TCtx,
  TApis extends ApiImplementationsMap,
  TArgs,
  TResult,
  TRoutes extends ApiRouteMap,
>(
  ctx: Pick<WithQueryRuntime<TCtx, TApis>, typeof QUERY_RUNTIME>,
  query: Query<TArgs, TResult, TCtx, TRoutes> &
    RequiredRoutesAvailable<TRoutes, AvailableRoutesFromImplementations<TApis>>,
  args: TArgs | SkipQuery,
  options?: RunQueryOptions,
): QueryObserver<TResult> {
  const runtime = ctx[QUERY_RUNTIME];
  if (!runtime)
    throw new Error(
      'observeQuery: ctx is missing QUERY_RUNTIME. Use the ctx from page props.',
    );
  const { client, apiImplementations, pageScope } = runtime;
  const userCtx = runtime.ctx;
  const scopes: string[] | 'global' =
    options?.globalOptimistic || !pageScope ? 'global' : ['global', pageScope];
  const pageRuntime = createQueryRuntime(
    { ctx: userCtx, apiImplementations, pageScope, ssr: runtime.ssr },
    client,
  );
  const skipped = args === skipQuery;
  const selections = skipped ? [] : query.getSelections(args as TArgs, userCtx);
  const never = new Promise<Immutable<TResult>>(() => {});

  const run = () => {
    if (skipped || runtime.ssr) return never;
    const promise = pageRuntime.runQuery(query, args as TArgs, options)[0];
    // Owned here; a later reader still gets the rejection.
    void promise.catch(() => undefined);
    return promise;
  };
  const snapshot = () =>
    skipped || runtime.ssr
      ? { value: undefined, optimistic: false }
      : readQuerySnapshot(client, query, args as TArgs, userCtx, scopes);

  const versionOf = () =>
    selections
      .map((selection) => client.getSelectionVersion(selection))
      .join(',');
  let version = versionOf();
  let observation: QueryObservation<TResult> = {
    promise: run(),
    ...snapshot(),
  };
  const listeners = new Set<() => void>();
  const changed = () => {
    const next = versionOf();
    // An invalidation: read again (the cache entry is stale now).
    const promise = next !== version ? run() : observation.promise;
    version = next;
    observation = { promise, ...snapshot() };
    for (const listener of listeners) listener();
  };
  const unsubscribes = selections.map((selection) =>
    client.subscribeToSelection(selection, scopes, { onDataChange: changed }),
  );

  return {
    current: () => observation,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refetch: () => {
      for (const selection of selections)
        client.invalidateBySelection(selection);
      const promise = run();
      observation = { promise, ...snapshot() };
      for (const listener of listeners) listener();
      return promise;
    },
    dispose: () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
      listeners.clear();
    },
  };
}

/** What `observeRead` reports: the read's value as it built it. */
export type ReadObserver<TResult> = {
  readonly current: () => {
    /** The read in flight, or the last one; the same until an invalidation. */
    readonly promise: Promise<TResult>;
    /** The last read's value, if one finished. */
    readonly value: TResult | undefined;
    /** The value shows a write ahead of the server (`optimistic`). */
    readonly optimistic: boolean;
  };
  /** Called when the value changes or a read starts again. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Reads again now: its selections are invalidated, so past the stale time. */
  readonly refetch: () => Promise<TResult>;
  readonly dispose: () => void;
};

/**
 * Observes a read made of several of the client's reads whose set depends on
 * what earlier ones returned (a loader: a membership, then its Base's
 * challenges, then each enrollment's check-ins), which one `createQuery`'s
 * fixed route map cannot say. The read's own requests go through the client
 * (`fetchQuery`, each with its selection), so they are cached and shared;
 * this reads it once and again whenever one of `selections` is invalidated,
 * as `observeQuery` does for a query. A cache write that is not an
 * invalidation (its own reads arriving) does not read it again.
 *
 * With `optimistic`, a write shown ahead of the server (a mutation's
 * `optimisticUpdates`) shows here at once: the value is made again from the
 * cache whenever such a change starts or stops showing on one of its entity
 * types. The server's reads carry on beside it, and their value replaces it.
 */
export function observeRead<TResult>(input: {
  readonly client: QueryClient;
  /** What the read depends on; invalidation goes by selection type. */
  readonly selections: readonly Selection[];
  readonly read: () => Promise<TResult>;
  readonly optimistic?: {
    /** The entity types whose optimistic changes the value shows. */
    readonly types: readonly string[];
    /**
     * The same value from the cache as it is now, without reading from the
     * server (`QueryRuntime.cached`), changes included.
     */
    readonly read: () => Promise<TResult>;
  };
}): ReadObserver<TResult> {
  const { client, selections, read, optimistic } = input;
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const listener of listeners) listener();
  };
  let value: TResult | undefined;
  let shownAhead = false;
  let promise: Promise<TResult>;
  /** Changes showing on its entity types now. */
  const showing = () =>
    optimistic?.types.some((type) => client.cache.hasOptimisticType(type)) ??
    false;
  let cachedRun = 0;
  const runCached = () => {
    if (!optimistic) return;
    const mine = ++cachedRun;
    void optimistic.read().then(
      (result) => {
        // A later one, or the server's read, was shown since.
        if (mine !== cachedRun) return;
        value = result;
        shownAhead = showing();
        tell();
      },
      () => undefined,
    );
  };
  const run = (): Promise<TResult> => {
    const next = read();
    void next.then(
      (result) => {
        if (promise !== next) return;
        // The server's word: a value made from the cache before it is older.
        cachedRun++;
        value = result;
        shownAhead = false;
        tell();
        // Writes still under way show on top of it.
        if (showing()) runCached();
      },
      () => undefined,
    );
    return next;
  };
  const versionOf = () =>
    selections
      .map((selection) => client.getSelectionVersion(selection))
      .join(',');
  let version = versionOf();
  promise = run();
  const unsubscribes = selections.map((selection) =>
    client.subscribeToSelection(selection, 'global', {
      onDataChange: () => {
        const next = versionOf();
        if (next === version) return;
        version = next;
        promise = run();
        tell();
      },
    }),
  );
  // A change started or stopped showing on one of its entity types.
  let overlays = client.cache.optimisticRevision;
  const overlayUnsubscribes = (optimistic?.types ?? []).map((type) =>
    client.subscribeToSelection({ type }, 'global', {
      onDataChange: () => {
        const next = client.cache.optimisticRevision;
        if (next === overlays) return;
        overlays = next;
        runCached();
      },
    }),
  );
  return {
    current: () => ({ promise, value, optimistic: shownAhead }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refetch: () => {
      for (const selection of selections)
        client.invalidateBySelection(selection);
      return promise;
    },
    dispose: () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
      for (const unsubscribe of overlayUnsubscribes) unsubscribe();
      listeners.clear();
    },
  };
}
