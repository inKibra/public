/**
 * Query Runtime - Page-facing helpers for query/mutation execution
 *
 * Provides (renderer-neutral; the React hook useQuery is in query-runtime-react.ts):
 * - createQueryRuntime(...).runQuery(query, params, opts?) → [promise, optimistic?]
 * - mutation(plan, opts?) → { run, isPending, result }
 *
 * The runtime binds static query/mutation plans to actual API handlers
 * and executes them with proper caching and optimistic updates.
 */

import {
  type CacheEntity,
  createQueryCache,
  immutable,
  type Immutable,
  type QueryCache,
} from '@inkibra/query-cache';
import type { AnyApiRoute } from './api-route';
import type {
  ApiRouteImplementations as ApplicationApiRouteImplementations,
  ApiRouteMap,
  ApplicationRouteContextInput,
} from './app-route';
import type {
  Mutation,
  MutationEntity,
  MutationMapping,
} from './create-mutation';
import type {
  Query,
  QueryExecutionResults,
  RouteMapping,
  Selection,
} from './create-query';
import { buildQueryKey, QueryClient } from './query-client';
import { isSerializableResultErr } from './result';
import { isClientTransportFailure } from './api-route-handler';

// ============================================================================
// Query Runtime Symbol
// ============================================================================

/**
 * Symbol used to attach query runtime to ctx.
 * Hidden from normal object enumeration, keeps ctx clean for users.
 */
export const QUERY_RUNTIME = Symbol('query-runtime');

/**
 * A promise that never settles, returned as the committed result of queries
 * during SSR. `renderToString` is synchronous, so nothing can await it; the
 * client re-executes the query after hydration.
 */
/**
 * Pass as `useQuery`'s args to not run the query yet: a read that depends on
 * another read's result, or one a page starts only when the user opens it.
 * A skipped query executes nothing, reads no cache and stays pending, as it
 * does during SSR; passing real args runs it.
 */
export const skipQuery: unique symbol = Symbol('skip-query');
export type SkipQuery = typeof skipQuery;

export function ssrPendingPromise<T>(): Promise<Immutable<T>> {
  return new Promise<Immutable<T>>(() => {});
}

/**
 * Query runtime context attached to ctx via QUERY_RUNTIME symbol.
 * Contains everything needed for useQuery/useMutation to work.
 */
export type QueryRuntimeContext<
  TCtx = unknown,
  TApis extends ApiImplementationsMap = ApiImplementationsMap,
> = {
  client: QueryClient;
  apiImplementations: TApis;
  pageScope: string;
  ctx: TCtx;
  /** True while rendering on the server. Render-time query execution is
   *  suppressed during SSR: loaders are the only SSR data channel, so
   *  queries return a pending promise without firing their fetches. */
  ssr?: boolean;
};

/**
 * Type helper to add query runtime to a context type.
 */
export type WithQueryRuntime<
  TCtx,
  TApis extends ApiImplementationsMap,
> = TCtx & {
  [QUERY_RUNTIME]: QueryRuntimeContext<TCtx, TApis>;
};

// ============================================================================
// Types
// ============================================================================

/** Options for runQuery */
export type RunQueryOptions = {
  /** Override stale time (default from query config) */
  staleTime?: number;
  /** Use global optimistic overlays only (default: includes page scope) */
  globalOptimistic?: boolean;
};

/** Current reduced cache value, with explicit provenance and same-key refresh. */
export type QueryResultTuple<T> = [
  Promise<Immutable<T>>,
  Immutable<T> | undefined,
  { optimistic: boolean; refetch: () => Promise<Immutable<T>> },
];

/** Options for mutation binding */
export type MutationBindOptions = {
  /** Default scope for optimistic updates ('global' | string) */
  defaultScope?: 'global' | string;
};

/** Options for mutation execution */
export type MutationRunOptions = {
  /** Override optimistic scope */
  globalOptimistic?: boolean;
};

/** Bound mutation controller */
export type BoundMutation<TArgs, TResult> = {
  /** Execute the mutation */
  run: (args: TArgs, opts?: MutationRunOptions) => Promise<Immutable<TResult>>;
  /** Whether a mutation is currently in-flight */
  isPending: boolean;
  /** Most recently settled successful result, never an optimistic entity. */
  result: Immutable<TResult> | undefined;
  lastError: unknown;
};

/**
 * API implementations map - maps route names to their handlers
 */
export type ApiImplementationsMap<
  TApiRoutes extends Record<string, AnyApiRoute> = Record<string, AnyApiRoute>,
> = ApplicationApiRouteImplementations<TApiRoutes>;

export type AvailableRoutesFromImplementations<
  TApis extends ApiImplementationsMap,
> = {
  readonly [K in keyof TApis]: TApis[K]['route'];
};

export type RequiredRoutesAvailable<
  TRequired extends ApiRouteMap,
  TAvailable extends ApiRouteMap,
> = TAvailable extends TRequired ? unknown : never;

/**
 * Canonical page-facing query helper.
 */
export type RunQueryFn<TCtx, TAvailableRoutes extends ApiRouteMap> = <
  TArgs,
  TResult,
  TRoutes extends ApiRouteMap,
>(
  query: Query<TArgs, TResult, TCtx, TRoutes> &
    RequiredRoutesAvailable<TRoutes, TAvailableRoutes>,
  args: TArgs,
  options?: RunQueryOptions,
) => QueryResultTuple<TResult>;

/**
 * Canonical page-facing mutation helper.
 */
export type MutationFn<TCtx, TAvailableRoutes extends ApiRouteMap> = <
  TArgs,
  TResult,
  TRoutes extends ApiRouteMap,
>(
  mutationPlan: Mutation<TArgs, TResult, TCtx, TRoutes> &
    RequiredRoutesAvailable<TRoutes, TAvailableRoutes>,
  options?: MutationBindOptions,
) => BoundMutation<TArgs, TResult>;

export type QueryRuntime<TCtx, TAvailableRoutes extends ApiRouteMap> = {
  runQuery: RunQueryFn<TCtx, TAvailableRoutes>;
  /**
   * The query's answer as the cache holds it now: each entity its current
   * version, with writes shown ahead of the server (optimistic); undefined
   * when one of its routes was never read. Reads nothing, whatever its age.
   */
  cached: <TArgs, TResult, TRoutes extends ApiRouteMap>(
    query: Query<TArgs, TResult, TCtx, TRoutes> &
      RequiredRoutesAvailable<TRoutes, TAvailableRoutes>,
    args: TArgs,
  ) => Immutable<TResult> | undefined;
  mutation: MutationFn<TCtx, TAvailableRoutes>;
  cache: QueryCache;
  client: QueryClient;
};

/**
 * The cache entry a query's route reads under: the route (by its key, the
 * implementation's name), not the query. Two queries that read the same
 * route with the same arguments and selection share one entry and one
 * request, whichever surface runs them.
 */
export function routeQueryName(routeKey: string): string {
  return `route:${routeKey}`;
}

export function readQuerySnapshot<
  TArgs,
  TResult,
  TCtx,
  TRoutes extends ApiRouteMap,
>(
  client: QueryClient,
  query: Query<TArgs, TResult, TCtx, TRoutes>,
  args: TArgs,
  ctx: TCtx,
  scopes: string[] | 'global',
): { value: Immutable<TResult> | undefined; optimistic: boolean } {
  const mapping = query._definition.map(args, ctx);
  const results: Record<string, unknown> = {};
  let optimistic = false;
  let hasFailure = false;
  for (const routeKey of query.routeKeys) {
    const mapped = mapping[routeKey];
    const key = buildQueryKey(
      routeQueryName(String(routeKey)),
      mapped.select,
      mapped.handle[0],
      scopes,
    );
    const snapshot = client.getRouteSnapshot(
      key,
      mapped.select,
      scopes,
      mapped.projection,
    );
    if (!snapshot.available) return { value: undefined, optimistic: false };
    results[String(routeKey)] = snapshot.data;
    optimistic ||= snapshot.optimistic;
    hasFailure ||= isSerializableResultErr(snapshot.data);
  }
  try {
    const value = query._definition.reduce
      ? query._definition.reduce(results as QueryExecutionResults<TRoutes>)
      : (results as TResult);
    return { value: immutable(value), optimistic };
  } catch (error) {
    // Expected response failures reject the execution promise; do not also
    // throw them during render before AwaitResult can handle that rejection.
    if (hasFailure) return { value: undefined, optimistic: false };
    throw error;
  }
}

// ============================================================================
// Query Runtime Factory
// ============================================================================

/**
 * Create query runtime helpers bound to API implementations and context.
 *
 * The returned helpers enforce at compile-time that queries/mutations
 * only use routes that are available in the page's apiImplementations.
 *
 * `runQuery` is imperative and returns a point-in-time cache snapshot.
 * React components use `useQuery` to subscribe to subsequent cache changes.
 *
 * @example
 * ```typescript
 * const { runQuery, mutation } = createQueryRuntime({
 *   ctx: { session },
 *   pageScope: 'board-page',
 *   apiImplementations,
 * });
 *
 * const [boardsPromise, boardsCurrent, boardsState] = runQuery(boardsQuery, { status: 'active' });
 * const updateBoard = mutation(updateBoardMutation);
 * ```
 */
export function createQueryRuntime<TCtx, TApis extends ApiImplementationsMap>(
  context: {
    ctx: TCtx;
    pageScope?: string;
    apiImplementations: TApis;
    /** Suppress render-time query execution (SSR renders show pending). */
    ssr?: boolean;
  },
  clientOrCache?: QueryClient | QueryCache,
): QueryRuntime<TCtx, AvailableRoutesFromImplementations<TApis>> {
  // Accept either a QueryClient or QueryCache
  const client =
    clientOrCache instanceof QueryClient
      ? clientOrCache
      : new QueryClient(clientOrCache ?? createQueryCache());

  // Compute scopes for reading: ['global'] or ['global', pageScope]
  const getScopes = (globalOnly: boolean): string[] | 'global' => {
    if (globalOnly || !context.pageScope) return 'global';
    return ['global', context.pageScope];
  };

  /**
   * Execute a query by binding handlers from apiImplementations.
   * Returns a snapshot [promise, optimisticValue] - does NOT subscribe to updates.
   *
   * For live optimistic updates, use the `useQuery` hook instead.
   */
  const runQuery: RunQueryFn<
    TCtx,
    AvailableRoutesFromImplementations<TApis>
  > = <TArgs, TResult, TQueryRoutes extends ApiRouteMap>(
    query: Query<TArgs, TResult, TCtx, TQueryRoutes> &
      RequiredRoutesAvailable<
        TQueryRoutes,
        AvailableRoutesFromImplementations<TApis>
      >,
    args: TArgs,
    options?: RunQueryOptions,
  ): QueryResultTuple<TResult> => {
    if (context.ssr) {
      // SSR: loaders are the only server-side data channel. Render pending
      // without firing fetches (results could never reach the HTML anyway).
      return [
        ssrPendingPromise<TResult>(),
        undefined,
        {
          optimistic: false,
          refetch: () => ssrPendingPromise<TResult>(),
        },
      ];
    }
    const scopes = getScopes(options?.globalOptimistic ?? false);
    const staleTime = options?.staleTime ?? query.config.staleTime;

    // Get the mapping
    const definition = query._definition;
    const mapping = definition.map(args, context.ctx);
    const implementations: TApis = context.apiImplementations;

    // Execute all handlers in parallel
    const committedPromise = (async () => {
      const results: Record<string, unknown> = {};

      const handlerPromises = Object.entries(mapping).map(
        async ([key, routeMapping]) => {
          const handler = implementations[key];
          if (!handler) {
            throw new Error(
              `runQuery: No handler for route "${key}". ` +
                `Available: ${Object.keys(context.apiImplementations).join(', ')}`,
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

          // Execute via client for caching/deduplication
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

      // Apply reduce if provided
      if (definition.reduce) {
        return immutable(
          definition.reduce(results as QueryExecutionResults<TQueryRoutes>),
        );
      }

      return immutable(results as TResult);
    })();

    const snapshot = readQuerySnapshot(
      client,
      query,
      args,
      context.ctx,
      scopes,
    );
    return [
      committedPromise,
      snapshot.value,
      {
        optimistic: snapshot.optimistic,
        refetch: () => {
          for (const selection of query.getSelections(args, context.ctx)) {
            client.invalidateBySelection(selection);
          }
          return runQuery(query, args, options)[0];
        },
      },
    ];
  };

  /**
   * Bind a mutation for execution
   */
  const mutation: MutationFn<
    TCtx,
    AvailableRoutesFromImplementations<TApis>
  > = <TArgs, TResult, TMutationRoutes extends ApiRouteMap>(
    mutationPlan: Mutation<TArgs, TResult, TCtx, TMutationRoutes> &
      RequiredRoutesAvailable<
        TMutationRoutes,
        AvailableRoutesFromImplementations<TApis>
      >,
    options?: MutationBindOptions,
  ): BoundMutation<TArgs, TResult> => {
    let pendingCount = 0;
    let result: Immutable<TResult> | undefined;
    let lastError: unknown;

    const defaultScope = options?.defaultScope ?? 'global';

    const run = async (
      args: TArgs,
      runOptions?: MutationRunOptions,
    ): Promise<Immutable<TResult>> => {
      pendingCount++;
      lastError = undefined;
      const token = Symbol(mutationPlan.name);
      const generation = client.generation;
      const scope = runOptions?.globalOptimistic ? 'global' : defaultScope;

      // `select` is required on every MutationMapping, so this only needs the
      // one field it reads — declaring that shape keeps the three call sites
      // below free of `as MutationMapping<AnyApiRoute, ...>` laundering.
      const selectionsOf = (routeMapping: {
        select: Selection | Selection[];
      }): Selection[] =>
        Array.isArray(routeMapping.select)
          ? routeMapping.select
          : [routeMapping.select];
      const affected: Selection[] = [];
      const results: Record<string, unknown> = {};
      let failed: unknown;

      try {
        const definition = mutationPlan._definition;
        const mapping = definition.map(args, context.ctx);
        const implementations: TApis = context.apiImplementations;

        if (mutationPlan._optimisticUpdates) {
          const scopes = scope === 'global' ? 'global' : ['global', scope];
          const updates = mutationPlan._optimisticUpdates(args, context.ctx, {
            query: (query, queryArgs) =>
              readQuerySnapshot(client, query, queryArgs, context.ctx, scopes)
                .value,
            entity: <T extends CacheEntity>(select: Pick<T, 'type' | 'id'>) =>
              client.getData<T>(select, scopes),
          });
          // One change for whoever watches, however many entities it touches.
          client.cache.transaction(() => {
            for (const update of updates)
              client.updateOptimistic(update, scope, token);
          });
        }

        if (mutationPlan._optimistic) {
          const selection = mutationPlan
            .getAffectedSelections(args, context.ctx)
            .find((select) => 'id' in select);
          const currentData = selection
            ? client.getData<MutationEntity<TMutationRoutes>>(
                selection,
                scope === 'global' ? 'global' : ['global', scope],
              )
            : undefined;
          const entity = mutationPlan._optimistic(args, currentData);
          if (entity !== undefined)
            client.applyOptimistic(entity, scope, token);
        }

        // Execute all handlers sequentially (mutations preserve order)
        for (const [key, routeMapping] of Object.entries(mapping)) {
          const handler = implementations[key];
          if (!handler) {
            throw new Error(
              `mutation: No handler for route "${key}". ` +
                `Available: ${Object.keys(context.apiImplementations).join(', ')}`,
            );
          }

          const [handlerArgs, handlerCtx] = (
            routeMapping as MutationMapping<
              AnyApiRoute,
              ApplicationRouteContextInput<AnyApiRoute>
            >
          ).handle;
          const handlerResult = await handler.execute(handlerArgs, handlerCtx);
          results[key] = handlerResult;
          if (
            isSerializableResultErr(handlerResult) ||
            isClientTransportFailure(handlerResult)
          ) {
            failed = handlerResult;
          }

          affected.push(...selectionsOf(routeMapping));
        }

        // Answered: what the answers carry is canonical now. Changes shown
        // on what they did not carry stay until that is read again (the
        // invalidation below); a refused write's changes go back.
        if (mutationPlan._optimisticUpdates && failed === undefined)
          client.settle(token, Object.values(results), generation);
        else client.commit(token, Object.values(results), generation);
        // A run that started before clearAll must not refresh the next identity.
        if (generation === client.generation)
          for (const select of affected) client.invalidateBySelection(select);
        const settled = immutable(results as TResult);
        if (failed !== undefined) lastError = failed;
        else result = settled;
        return settled;
      } catch (error) {
        client.commit(token, Object.values(results), generation);
        if (generation === client.generation)
          for (const select of affected) client.invalidateBySelection(select);
        lastError = error;
        throw error;
      } finally {
        pendingCount--;
      }
    };

    // Return a getter-based object so isPending/result are always current
    return {
      run,
      get isPending() {
        return pendingCount > 0;
      },
      get result() {
        return result;
      },
      get lastError() {
        return lastError;
      },
    };
  };

  return {
    runQuery,
    cached: (query, args) =>
      readQuerySnapshot(client, query, args, context.ctx, getScopes(false))
        .value,
    mutation,
    cache: client.cache,
    client,
  };
}

/**
 * `runtime.runQuery`, answering from the cache when it holds the query's
 * answer, whatever its age (`QueryRuntime.cached`: writes shown ahead of the
 * server included), and reading nothing then; a query the cache does not
 * hold is read as usual. For making a screen's value again at once when a
 * write starts or stops showing (`observeRead`'s `optimistic.read`).
 */
export function cachedReads<TCtx, TAvailableRoutes extends ApiRouteMap>(
  runtime: QueryRuntime<TCtx, TAvailableRoutes>,
): RunQueryFn<TCtx, TAvailableRoutes> {
  return (query, args, options) => {
    const held = runtime.cached(query, args);
    if (held === undefined) return runtime.runQuery(query, args, options);
    return [
      Promise.resolve(held),
      held,
      {
        optimistic: false,
        refetch: () => runtime.runQuery(query, args, options)[2].refetch(),
      },
    ];
  };
}

/**
 * A page's query runtime, from the `ctx` its props carry (`ctx[QUERY_RUNTIME]`):
 * what its handlers and effects read and write through, sharing the page's
 * cache, scope and context with its `useQuery` reads.
 */
export function pageQueryRuntime<TCtx, TApis extends ApiImplementationsMap>(
  ctx: Pick<WithQueryRuntime<TCtx, TApis>, typeof QUERY_RUNTIME>,
): QueryRuntime<TCtx, AvailableRoutesFromImplementations<TApis>> {
  const page = ctx[QUERY_RUNTIME];
  return createQueryRuntime(page, page.client);
}
