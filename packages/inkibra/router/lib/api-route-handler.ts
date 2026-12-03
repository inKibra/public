/**
 * API Route Handler - Router-level handler abstraction
 *
 * Execute context remains raw context values for transport/query callers.
 * Handler context is resolved ctxResult per context codec.
 */

import type { IValidation } from 'typia/lib/module';
import type { Immutable } from '@inkibra/query-cache';
import { StatusCode } from '../constants/status-code';
import type {
  AnyApiRoute,
  ApiExecutionResult,
  ClientApiExecutionResult,
  RouteContextResultType,
  RouteContextType,
  RouteCreatedContext,
  RouteExecutionResponse,
  TBaseResponse,
  RouteHandlerArgs,
} from './api-route';
import {
  type AnyContextCodec,
  CONTEXT_DECODE_WARNINGS_SYMBOL,
  type ContextCodec,
  type ContextDecodeWarning,
  resolveContextResult,
} from './context-codec';
import { SerializableResult } from './result';
import type { StorageScope } from './transport';

// ============================================================================
// Handler Types
// ============================================================================

/**
 * User-authored handler function type.
 */
export type ApiRouteHandlerFunction<R extends AnyApiRoute, THandlerContext> = (
  args: RouteHandlerArgs<R>,
  ctxResult: THandlerContext,
) => Promise<ApiExecutionResult<R>>;

export type ApiRouteRunContext<TRun> = {
  run: TRun;
};

/**
 * The execute and handler contexts of a handler that has a run context. Plain
 * intersections, so they stay resolvable while `TRun` is a type parameter: a
 * runtime package can bind its handlers to a host's run context it does not
 * know (`Run extends { logger: Logger }`) and still read `ctx.run`.
 */
export type ApiRouteRunExecuteContext<
  R extends AnyApiRoute,
  TRun,
> = RouteContextType<R> & ApiRouteRunContext<TRun>;

export type ApiRouteRunHandlerContext<
  R extends AnyApiRoute,
  TRun,
> = RouteContextResultType<R> & ApiRouteRunContext<TRun>;

/**
 * When no run context is declared (`TRun = never`) the run part contributes
 * nothing. It must be `unknown` (intersection identity), NOT
 * `Record<string, never>`: an empty-record constraint would force every
 * codec-declared context key to `never` and make the context uninhabitable.
 * The check is deferred while `TRun` is generic; generic code uses the run
 * forms above.
 */
export type ApiRouteExecuteContext<
  R extends AnyApiRoute,
  TRun = never,
> = RouteContextType<R> &
  ([TRun] extends [never] ? unknown : ApiRouteRunContext<TRun>);

export type ApiRouteHandlerContext<
  R extends AnyApiRoute,
  TRun = never,
> = RouteContextResultType<R> &
  ([TRun] extends [never] ? unknown : ApiRouteRunContext<TRun>);

function appendRunContext<THandlerContext>(
  ctxResult: Record<string, unknown>,
  ctx: object,
): THandlerContext {
  // `run` is a compile-time-reserved codec key (AssertNoRunCodecKey), so the
  // decoded route context can never legitimately own it; invocation metadata
  // always wins without any hasOwn precedence check.
  if ('run' in ctx) {
    ctxResult.run = ctx.run;
  }

  return ctxResult as THandlerContext;
}

/**
 * Build the typed execute context for a run-aware handler invocation.
 *
 * `ApiRouteExecuteContext` is conditional on `TRun`, so callers holding a
 * generic `TRun` cannot assemble it structurally. This overload is the
 * contract-owner boundary for that assembly; the implementation carries no
 * casts and simply spreads the route context with the run metadata.
 */
export function buildApiRouteExecuteContext<R extends AnyApiRoute, TRun>(
  routeContext: RouteContextType<R>,
  run: TRun,
): ApiRouteExecuteContext<R, TRun>;
export function buildApiRouteExecuteContext(
  routeContext: object,
  run: unknown,
): unknown {
  return { ...routeContext, run };
}

/**
 * Split a handler execution result into its response and the created-context
 * values declared by the route's `createsContextCodec`.
 */
export function splitRouteExecutionResult<R extends AnyApiRoute>(
  route: R,
  executionResult: ApiExecutionResult<R>,
): {
  response: RouteExecutionResponse<R>;
  createdContext?: RouteCreatedContext<R>;
};
export function splitRouteExecutionResult(
  route: AnyApiRoute,
  executionResult: TBaseResponse & { readonly ctx?: object },
): { response: TBaseResponse; createdContext?: object } {
  if (route.createsContextCodec === undefined) {
    return { response: executionResult };
  }

  const { ctx, ...response } = executionResult;
  return ctx === undefined ? { response } : { response, createdContext: ctx };
}

/**
 * Handler configuration.
 */
export type ApiRouteHandlerConfig<R extends AnyApiRoute, THandlerContext> = {
  /** The route this handler is for */
  route: R;
  /** The handler function */
  handler: ApiRouteHandlerFunction<R, THandlerContext>;
};

/**
 * Created handler type.
 */
export type ApiRouteHandler<
  R extends AnyApiRoute,
  TExecuteContext,
  THandlerContext,
> = {
  /** The route this handler is for */
  route: R;
  /** Execute the handler with given args and raw execute context */
  readonly execute: (
    args: RouteHandlerArgs<R>,
    ctx: TExecuteContext,
  ) => Promise<ApiExecutionResult<R>>;
  /** Phantom type marker for handler-facing context result */
  readonly _handlerContextType?: THandlerContext;
};

/**
 * Transport-level failure surfaced by client-side api handlers.
 *
 * `createApiHandler(...).execute` resolves with the route's declared response
 * when the request round-trips, but network failures, unparseable payloads,
 * and response-validation failures resolve with this Err result instead.
 * Callers MUST narrow on the discriminant (`type === 'Ok'` for Ok-only
 * response types) before touching `.value`.
 */
type ClientTransportError =
  | {
      type: 'TransportError';
      message: string;
      /**
       * What failed, where the transport knows: the request never reached a
       * server (`network`, `timeout`), or the server answered 5xx (`server`).
       */
      cause?: 'network' | 'timeout' | 'server';
    }
  | { type: 'ParseError'; message: string }
  | { type: 'ValidationError'; errors: IValidation.IError[] };

export type ClientTransportFailure = SerializableResult.ErrWithStatusCode<
  ClientTransportError,
  StatusCode.INTERNAL_SERVER_ERROR
> & {
  readonly origin: 'client-transport';
};

type ClientResultLike = {
  readonly type: 'Ok' | 'Err';
  readonly origin?: undefined;
};

export function createClientTransportFailure(
  error: ClientTransportError,
): ClientTransportFailure {
  return {
    ...SerializableResult.toErr(error, StatusCode.INTERNAL_SERVER_ERROR),
    origin: 'client-transport',
  };
}

export function clientTransportFailureMessage(
  failure: Immutable<ClientTransportFailure>,
): string {
  switch (failure.error.type) {
    case 'TransportError':
    case 'ParseError':
      return failure.error.message;
    case 'ValidationError':
      return 'Response validation failed';
  }
}

/**
 * Positive classifier for framework transport failures. Narrow with this
 * FIRST; only after excluding transport failures may consumers narrow on
 * product route error discriminants (`.error.code` etc.).
 */
export function isClientTransportFailure<
  TResult extends ClientResultLike | Immutable<ClientTransportFailure>,
>(
  result: TResult,
): result is Extract<TResult, Immutable<ClientTransportFailure>> {
  return result.origin === 'client-transport';
}

/**
 * Client-side api handler type.
 *
 * Unlike server-side `ApiRouteHandler`, `execute` here can resolve with a
 * `ClientTransportFailure` in addition to the route's declared response, so
 * consuming code is forced to handle transport failures.
 */
export type ClientApiRouteHandler<
  R extends AnyApiRoute,
  TExecuteContext,
  THandlerContext,
> = {
  /** The route this handler is for */
  route: R;
  /** Execute the request with given args and raw execute context */
  readonly execute: (
    args: RouteHandlerArgs<R>,
    ctx: TExecuteContext,
    options?: { signal?: AbortSignal },
  ) => Promise<ClientApiExecutionResult<R>>;
  /** Phantom type marker for handler-facing context result */
  readonly _handlerContextType?: THandlerContext;
};

// ============================================================================
// Handler Factory
// ============================================================================

/**
 * Create an API route handler: without a run context, with run context
 * `TRun` (concrete, or a type parameter of a generic factory), or with
 * explicit execute and handler contexts.
 */
export function createApiRouteHandler<R extends AnyApiRoute>(
  config: ApiRouteHandlerConfig<R, RouteContextResultType<R>>,
): ApiRouteHandler<R, RouteContextType<R>, RouteContextResultType<R>>;
export function createApiRouteHandler<R extends AnyApiRoute, TRun>(
  config: ApiRouteHandlerConfig<R, ApiRouteRunHandlerContext<R, TRun>>,
): ApiRouteHandler<
  R,
  ApiRouteRunExecuteContext<R, TRun>,
  ApiRouteRunHandlerContext<R, TRun>
>;
export function createApiRouteHandler<
  R extends AnyApiRoute,
  TRun,
  TExecuteContext extends object = ApiRouteExecuteContext<R, TRun>,
  THandlerContext = ApiRouteHandlerContext<R, TRun>,
>(
  config: ApiRouteHandlerConfig<R, THandlerContext>,
): ApiRouteHandler<R, TExecuteContext, THandlerContext>;
export function createApiRouteHandler<R extends AnyApiRoute, THandlerContext>(
  config: ApiRouteHandlerConfig<R, THandlerContext>,
): ApiRouteHandler<R, object, THandlerContext> {
  return {
    route: config.route,
    execute: async (args, ctx) => {
      const routeContextCodec = config.route.contextCodec as
        Record<string, AnyContextCodec> | undefined;

      if (!routeContextCodec) {
        return config.handler(args, appendRunContext({}, ctx));
      }

      const rawCtx = (ctx ?? {}) as Record<string, unknown>;
      const decodeWarningsByCodec = (
        ctx as
          | {
              [CONTEXT_DECODE_WARNINGS_SYMBOL]?: Record<
                string,
                readonly ContextDecodeWarning[]
              >;
            }
          | undefined
      )?.[CONTEXT_DECODE_WARNINGS_SYMBOL];

      const ctxResultEntries = await Promise.all(
        Object.entries(routeContextCodec).map(async ([key, codec]) => {
          const result = await resolveContextResult(
            codec as ContextCodec<
              string,
              StorageScope,
              unknown,
              unknown,
              unknown
            >,
            {
              value: rawCtx[key],
              decodeWarnings: decodeWarningsByCodec?.[key],
            },
          );
          return [key, result] as const;
        }),
      );

      const ctxResult = appendRunContext<THandlerContext>(
        Object.fromEntries(ctxResultEntries),
        ctx,
      );
      return config.handler(args, ctxResult);
    },
  };
}

// ============================================================================
// Type Utilities
// ============================================================================

/**
 * Any API route handler (for generic constraints)
 */
// eslint-disable-next-line typescript/no-explicit-any -- Required for generic route constraints
export type AnyApiRouteHandler = ApiRouteHandler<AnyApiRoute, any, any>;

/**
 * Extract route type from an API handler
 */
export type ApiHandlerRoute<H> =
  // eslint-disable-next-line typescript/no-explicit-any -- Required for generic route constraints
  H extends ApiRouteHandler<infer R, any, any> ? R : never;

/**
 * Extract handler-facing context type from an API handler.
 *
 * `TExecuteContext` sits in a contravariant position (the `execute` parameter),
 * so the match slot MUST be `any`, not `unknown`: `(ctx: Real) => R` is only
 * assignable to `(ctx: unknown) => R` when `Real` is itself `unknown`, which a
 * real handler's execute context never is — with `unknown` here the pattern
 * never matches a concrete handler and `run` collapses. Same reasoning as
 * `ApiHandlerRoute` above.
 */
export type ApiHandlerContext<H> =
  H extends ApiRouteHandler<
    AnyApiRoute,
    // eslint-disable-next-line typescript/no-explicit-any -- contravariant match slot — see doc comment
    any,
    infer C
  >
    ? C
    : never;
