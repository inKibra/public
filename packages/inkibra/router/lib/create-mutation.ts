/**
 * createMutation - Mutation factory with cache integration
 *
 * Mutations define:
 * - apiRoutes: Which API route DEFINITIONS this mutation uses (not handlers)
 * - map: How to map input args to API calls + cache selections
 * - optimistic: Optional optimistic update logic (a whole version of one
 *   entity, until the server answers)
 * - optimisticUpdates: Optional changes shown at once on entities the cache
 *   holds, made again on top of whatever the server says meanwhile, and kept
 *   until what they changed is read again
 *
 * Execution happens via mutation() helper which binds actual handlers.
 */

import type { CacheEntity, Immutable } from '@inkibra/query-cache';
import type {
  AnyApiRoute,
  ClientApiExecutionResult,
  RouteHandlerArgs,
} from './api-route';
import type { Query, Selection } from './create-query';
import type { ApiRouteMap } from './app-route';

// ============================================================================
// Types
// ============================================================================

/**
 * Mutation mapping for a single API route
 */
export type MutationMapping<R extends AnyApiRoute, Ctx> = {
  /** Arguments to pass to the API handler */
  handle: [RouteHandlerArgs<R>, Ctx];
  /**
   * Cache selection(s) for what this mutation affects.
   * Accepts one or many selections to support updating multiple query scopes.
   */
  select: Selection | Selection[];
};

/** Entity contract comes from the declared routes, never callback inference. */
export type MutationEntity<TRoutes extends Record<string, AnyApiRoute>> =
  Extract<
    Extract<
      ClientApiExecutionResult<TRoutes[keyof TRoutes]>,
      { type: 'Ok' }
    >['value'],
    CacheEntity
  > &
    CacheEntity;
/**
 * Optimistic update function
 */
export type OptimisticUpdateFn<TArgs, TData extends CacheEntity> = (
  args: TArgs,
  currentData: Immutable<TData> | undefined,
) => TData | undefined;

/**
 * A change a mutation shows before the server answers, on one entity the
 * cache holds (`optimisticUpdate` makes one for a known entity type). It is
 * made again on every read, on top of the entity as the server last said it
 * and the changes before it: a read that lands while the write is under way
 * shows with the change still on it, quick changes add up, and a failed
 * write's change goes back alone. Once the write is answered it stays until
 * its entity is read again, so the screen never falls back in between.
 */
export type OptimisticUpdate = {
  readonly type: string;
  readonly id: string;
  /** The entity with the change, or undefined to leave it as it is. */
  readonly apply: (current: Immutable<unknown>) => unknown;
};

/** An `OptimisticUpdate` of an entity whose type is known. */
export function optimisticUpdate<T extends CacheEntity>(
  select: Pick<T, 'type' | 'id'>,
  /** Must not edit `current`; returns the changed entity, or undefined for no change. */
  apply: (current: Immutable<T>) => Immutable<T> | undefined,
): OptimisticUpdate {
  return {
    type: select.type,
    id: select.id,
    // The cache holds entities untyped; `select` names the type changed.
    apply: (current) => apply(current as Immutable<T>),
  };
}

/** What a mutation reads to say what it changes: the cache as it is now, other writes' changes included. */
export type OptimisticRead<TCtx> = {
  /** A shared query's answer as cached; undefined when it was never read. Reads nothing. */
  readonly query: <TArgs, TResult, TRoutes extends ApiRouteMap>(
    query: Query<TArgs, TResult, TCtx, TRoutes>,
    args: TArgs,
  ) => Immutable<TResult> | undefined;
  /** An entity as cached; undefined when the cache does not hold it. */
  readonly entity: <T extends CacheEntity>(
    select: Pick<T, 'type' | 'id'>,
  ) => Immutable<T> | undefined;
};

export type OptimisticUpdatesFn<TArgs, TCtx> = (
  args: TArgs,
  ctx: TCtx,
  read: OptimisticRead<TCtx>,
) => readonly OptimisticUpdate[];

/**
 * Mutation definition config - uses route DEFINITIONS, not handlers
 */
export type MutationDefinition<
  TApiRoutes extends Record<string, AnyApiRoute>,
  TArgs,
  _TResult,
  TCtx,
> = {
  /** API route definitions this mutation uses */
  apiRoutes: TApiRoutes;

  /** Map input args to API calls + selections */
  map: (
    args: TArgs,
    ctx: TCtx,
  ) => {
    [K in keyof TApiRoutes]: MutationMapping<TApiRoutes[K], TCtx>;
  };

  /** Optional optimistic update (before server response) */
  optimistic?: OptimisticUpdateFn<TArgs, MutationEntity<TApiRoutes>>;

  /**
   * Changes shown at once on entities the cache holds (`OptimisticUpdate`),
   * worked out from the cache as it is when the mutation runs. Use it when
   * the write changes entities its answer does not carry (logging something
   * a challenge counts), or when a read may land while it is under way.
   */
  optimisticUpdates?: OptimisticUpdatesFn<TArgs, TCtx>;
};

/**
 * Created mutation type - a plan that can be executed via mutation() helper
 *
 * TApiRoutes is preserved to allow type-safe constraint checking
 */
export type Mutation<
  TArgs,
  TResult,
  TCtx,
  TApiRoutes extends Record<string, AnyApiRoute> = Record<string, AnyApiRoute>,
> = {
  /** Unique name derived from apiRoutes keys */
  readonly name: string;

  /** The route keys this mutation requires */
  readonly routeKeys: ReadonlyArray<keyof TApiRoutes>;

  /** Get the selections this mutation affects */
  getAffectedSelections(args: TArgs, ctx: TCtx): Selection[];

  /** Internal: the mutation definition */
  readonly _definition: MutationDefinition<TApiRoutes, TArgs, TResult, TCtx>;

  /** Internal: optimistic update function */
  readonly _optimistic?: OptimisticUpdateFn<TArgs, MutationEntity<TApiRoutes>>;

  /** Internal: changes shown on top of the cache until read again */
  readonly _optimisticUpdates?: OptimisticUpdatesFn<TArgs, TCtx>;
};

// ============================================================================
// Factory
// ============================================================================

/**
 * Create a mutation definition (plan)
 *
 * The mutation is a static plan that defines:
 * - Which routes it needs (by definition, not handler)
 * - How to map args to API calls
 * - How to apply optimistic updates
 *
 * Execution happens via mutation() helper which binds actual handlers.
 *
 * @example
 * ```typescript
 * // Define a mutation plan with route definitions
 * export const updateCardMutation = createMutation({
 *   apiRoutes: { updateCard: updateCardRoute }, // Route definition
 *
 *   map: (args: { cardId: string; data: CardUpdate }, ctx) => ({
 *     updateCard: {
 *       handle: [{ pathParams: { cardId: args.cardId }, body: args.data }, ctx],
 *       select: { type: 'Card', id: args.cardId },
 *     },
 *   }),
 *
 *   optimistic: (args, current) => ({ ...current, ...args.data }),
 * });
 *
 * // In a page component (mutation is provided by router):
 * const updateCard = mutation(updateCardMutation, { defaultScope: 'page' });
 * await updateCard.run({ cardId, data: { title: 'New title' } });
 * ```
 */
export function createMutation<
  TApiRoutes extends Record<string, AnyApiRoute>,
  TArgs,
  TResult = {
    [K in keyof TApiRoutes]: ClientApiExecutionResult<TApiRoutes[K]>;
  },
  TCtx = unknown,
>(
  definition: MutationDefinition<TApiRoutes, TArgs, TResult, TCtx>,
): Mutation<TArgs, TResult, TCtx, TApiRoutes> {
  // Derive name from apiRoutes keys
  const name = `mutation:${Object.keys(definition.apiRoutes).sort().join('+')}`;
  const routeKeys = Object.keys(definition.apiRoutes) as Array<
    keyof TApiRoutes
  >;

  const mutation: Mutation<TArgs, TResult, TCtx, TApiRoutes> = {
    name,
    routeKeys,

    getAffectedSelections(args, ctx) {
      const mapping = definition.map(args, ctx);
      const selections: Selection[] = [];
      for (const routeMapping of Object.values(mapping)) {
        const select = (routeMapping as MutationMapping<AnyApiRoute, TCtx>)
          .select;
        if (Array.isArray(select)) {
          selections.push(...select);
        } else {
          selections.push(select);
        }
      }
      return selections;
    },

    _definition: definition,
    _optimistic: definition.optimistic,
    ...(definition.optimisticUpdates
      ? { _optimisticUpdates: definition.optimisticUpdates }
      : {}),
  };

  return mutation;
}

// ============================================================================
// Type Helpers
// ============================================================================

/**
 * Extract the args type from a mutation
 */
export type MutationArgs<M> =
  M extends Mutation<infer A, infer _R, infer _C, infer _Routes> ? A : never;

/**
 * Extract the result type from a mutation
 */
export type MutationResult<M> =
  M extends Mutation<infer _A, infer R, infer _C, infer _Routes> ? R : never;

/**
 * Extract the context type from a mutation
 */
export type MutationContext<M> =
  M extends Mutation<infer _A, infer _R, infer C, infer _Routes> ? C : never;

/**
 * Extract the required API routes from a mutation
 */
export type MutationApiRoutes<M> =
  M extends Mutation<infer _A, infer _R, infer _C, infer R> ? R : never;

/**
 * Any mutation (for generic constraints)
 */
// eslint-disable-next-line typescript/no-explicit-any -- Required for generic constraints
export type AnyMutation = Mutation<any, any, any, any>;
