/**
 * Query Runtime: React bindings.
 *
 * useQuery runs a query plan through the page's query runtime and subscribes
 * the component to cache and optimistic-overlay changes. The runtime itself
 * (createQueryRuntime, QUERY_RUNTIME) is renderer-neutral: query-runtime.ts.
 */

import { immutable } from '@inkibra/query-cache';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { observeQueryView, type QueryView } from './query-view';
import type { AnyApiRoute } from './api-route';
import type { ApiRouteMap, ApplicationRouteContextInput } from './app-route';
import type {
  Query,
  QueryExecutionResults,
  RouteMapping,
} from './create-query';
import {
  type ApiImplementationsMap,
  type AvailableRoutesFromImplementations,
  createQueryRuntime,
  QUERY_RUNTIME,
  type QueryResultTuple,
  readQuerySnapshot,
  routeQueryName,
  type RequiredRoutesAvailable,
  type RunQueryOptions,
  type SkipQuery,
  skipQuery,
  ssrPendingPromise,
  type WithQueryRuntime,
} from './query-runtime';

/** Fallback for non-serializable args: each render gets a fresh key, degrading to pre-memo behavior. */
let unstableArgsKeyCounter = 0;

/**
 * React hook for executing queries with live optimistic updates.
 *
 * Uses useSyncExternalStore internally to subscribe to cache/overlay changes,
 * so the component re-renders when optimistic data changes.
 *
 * @example
 * ```typescript
 * const [tasksPromise, optimisticTasks] = useQuery(
 *   ctx,
 *   tasksQuery,
 *   { boardId },
 *   { staleTime: 30000 }
 * );
 * ```
 */
export function useQuery<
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
): QueryResultTuple<TResult> {
  const runtime = ctx[QUERY_RUNTIME];
  if (!runtime) {
    throw new Error(
      'useQuery: ctx is missing QUERY_RUNTIME. ' +
        'Make sure you are using ctx from page props.',
    );
  }

  const { client, apiImplementations, pageScope } = runtime;
  const userCtx = runtime.ctx;

  // Compute scopes
  const globalOnly = options?.globalOptimistic ?? false;
  const scopes: string[] | 'global' =
    globalOnly || !pageScope ? 'global' : ['global', pageScope];

  // Get selections for subscription. `getSelections` returns one Selection per
  // mapped route, so the indexed read is the only thing that can be absent.
  // A skipped query (`skipQuery`) behaves as an SSR render: no selections,
  // no execution, no snapshot.
  const active: { readonly args: TArgs } | null =
    args === skipQuery ? null : { args };
  const selections = active ? query.getSelections(active.args, userCtx) : [];

  // Execute the query (fetch). During SSR, loaders are the only data
  // channel: skip execution entirely and render pending. All hooks below
  // must still run unconditionally (hook rules), so the SSR branch lives
  // inside the memo.
  const staleTime = options?.staleTime ?? query.config.staleTime;
  const definition = query._definition;

  // Invalidation signal for the memo below. Bumped by optimistic writes,
  // clearOptimistic, and invalidateBySelection — not by fetch settlement —
  // so a settled query keeps a stable promise identity across renders while
  // an invalidation forces a rebuild (and fetchQuery then sees the entry
  // stale and refetches).
  //
  // Every route in a composed query contributes its own selection, and a
  // mutation invalidates only the selection types it actually touched.
  // Tracking just the first selection therefore stranded every sibling route:
  // a query over {members, invitations} rebuilt on membership mutations but
  // never on invitation mutations, so created/resent/revoked invitations kept
  // rendering the pre-mutation list until an unrelated remount. Aggregate
  // every selection's version so any invalidation the query depends on busts
  // the memo exactly once.
  const revision = useSyncExternalStore<string>(
    (onStoreChange) => {
      const unsubscribes = selections.map((selection) =>
        client.subscribeToSelection(selection, scopes, {
          onDataChange: () => onStoreChange(),
        }),
      );
      return () => {
        for (const unsubscribe of unsubscribes) {
          unsubscribe();
        }
      };
    },
    () =>
      `${client.revision}:` +
      selections
        .map((selection) => client.getSelectionVersion(selection))
        .join(','),
    () => '',
  );
  const selectionVersion = selections
    .map((selection) => client.getSelectionVersion(selection))
    .join(',');

  // Key the composed promise on everything that changes WHAT is fetched.
  // Without this memo the IIFE below built a brand-new promise on every
  // render: consumers keyed on promise identity (AwaitResult's [resolve]
  // effect) churned state per render, and at staleTime 0 every render
  // after a settle became a fresh network fetch. Args are route payloads
  // (JSON-serializable by construction); a failing stringify degrades to
  // per-render identity, which is the old behavior. Note: mapping also
  // closes over ctx — ctx-driven mapping changes without an args change
  // ride the next invalidation or remount, matching how deps-style hooks
  // treat context here.
  let argsKey: string;
  try {
    argsKey = active
      ? (JSON.stringify(active.args) ?? 'undefined')
      : 'skip-query';
  } catch {
    argsKey = `unstable:${++unstableArgsKeyCounter}`;
  }
  const scopesKey = scopes === 'global' ? 'global' : scopes.join(',');

  const committedPromise = useMemo(() => {
    if (runtime.ssr || !active) {
      return ssrPendingPromise<TResult>();
    }
    const mapping = definition.map(active.args, userCtx);
    const promise = (async () => {
      const results: Record<string, unknown> = {};

      const handlerPromises = Object.entries(mapping).map(
        async ([key, routeMapping]) => {
          const handler = apiImplementations[key];
          if (!handler) {
            throw new Error(
              `useQuery: No handler for route "${key}". ` +
                `Available: ${Object.keys(apiImplementations).join(', ')}`,
            );
          }

          const [handlerArgs, handlerCtx] = (
            routeMapping as RouteMapping<
              AnyApiRoute,
              ApplicationRouteContextInput<AnyApiRoute>
            >
          ).handle;
          const selection = (
            routeMapping as RouteMapping<
              AnyApiRoute,
              ApplicationRouteContextInput<AnyApiRoute>
            >
          ).select;
          const queryName = routeQueryName(key);

          const result = await client.fetchQuery(handler, handlerArgs, {
            selection,
            queryName,
            optimisticScopes: scopes,
            staleTime,
            context: handlerCtx,
          });

          results[key] = result;
        },
      );

      await Promise.all(handlerPromises);

      if (definition.reduce) {
        return immutable(
          definition.reduce(results as QueryExecutionResults<TRoutes>),
        );
      }

      return immutable(results as TResult);
    })();
    // The hook starts work before a nested AwaitResult necessarily mounts.
    // Own its rejection immediately, but return the original rejected promise
    // so a delayed consumer still receives the error rather than a fallback.
    void promise.catch(() => undefined);
    return promise;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- argsKey stands in for args (serialized); selectionVersion is the invalidation signal.
  }, [query, argsKey, staleTime, scopesKey, selectionVersion, runtime.ssr]);

  const snapshot = useMemo(
    () =>
      runtime.ssr || !active
        ? { value: undefined, optimistic: false }
        : readQuerySnapshot(client, query, active.args, userCtx, scopes),
    [client, query, argsKey, userCtx, scopesKey, revision, runtime.ssr],
  );
  const refetch = useCallback(() => {
    if (!active) return ssrPendingPromise<TResult>();
    for (const selection of query.getSelections(active.args, userCtx)) {
      client.invalidateBySelection(selection);
    }
    return createQueryRuntime(
      {
        ctx: userCtx,
        apiImplementations,
        pageScope,
        ssr: runtime.ssr,
      },
      client,
    ).runQuery(query, active.args, options)[0];
  }, [
    client,
    query,
    argsKey,
    userCtx,
    apiImplementations,
    pageScope,
    runtime.ssr,
    scopesKey,
    staleTime,
  ]);
  return [
    committedPromise,
    snapshot.value,
    {
      optimistic: snapshot.optimistic,
      refetch,
    },
  ];
}

/**
 * A query view (`defineQueryView`) as `useQuery` reads a query: each read
 * its own query, observed side by side through the page's query runtime;
 * the view's promise, its value once every read has one, and whether any is
 * optimistic. A view reads the same names whatever its arguments.
 */
export function useQueryView<TArgs, TView>(
  ctx: Pick<
    WithQueryRuntime<unknown, ApiImplementationsMap>,
    typeof QUERY_RUNTIME
  >,
  view: QueryView<TArgs, TView>,
  args: TArgs,
): QueryResultTuple<TView> {
  const argsKey = JSON.stringify(args);
  const runtime = ctx[QUERY_RUNTIME];
  const observer = useMemo(
    () => observeQueryView(ctx, view, args),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- argsKey stands in for args (serialized); the runtime for ctx.
    [runtime, view, argsKey],
  );
  useEffect(() => () => observer.dispose(), [observer]);
  const observation = useSyncExternalStore(
    observer.subscribe,
    observer.current,
    observer.current,
  );
  return [
    observation.promise,
    observation.value,
    { optimistic: observation.optimistic, refetch: observer.refetch },
  ];
}
