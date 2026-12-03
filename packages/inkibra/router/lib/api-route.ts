/**
 * API Route Definition
 *
 * Type-safe API route definitions with schema validation, context codec support,
 * and handler type inference.
 */

import type { TypedFormData } from '@inkibra/api-base/classes/typed-form-data';
import type { IValidation } from 'typia/lib/module';
import { encodeQuery } from '../constants/common';
import type { HttpMethod } from '../constants/http-method';
import type { MimeType } from '../constants/mime-type';
import type { StatusCode } from '../constants/status-code';
import type { ClientTransportFailure } from './api-route-handler';
import type {
  AssertValidCodecMap,
  ContextCodecMap,
  ContextCodecMapDataTypes,
  ContextCodecMapErrorTypes,
  ContextCodecMapNonResponseDataTypes,
  ContextCodecMapPlainNonResponseDataTypes,
  ContextCodecMapResultTypes,
} from './context-codec';
import type { AnyEventStreamRoute } from './event-stream-route';
import type { Result, SerializableResult } from './result';

// ============================================================================
// Path Parameter Types
// ============================================================================

/**
 * Path parameter - string or number
 */
type PathParam = string | number;

/**
 * Extract path parameters from a path string
 * e.g., '/users/:id/posts/:postId' -> { id: PathParam, postId: PathParam }
 */
type PathParams<T extends string> =
  T extends `${infer _Start}:${infer Param}/${infer Rest}`
    ? { [K in Param | keyof PathParams<Rest>]: PathParam }
    : T extends `${infer _Start}:${infer Param}`
      ? { [K in Param]: PathParam }
      : Record<string, never>;

// ============================================================================
// Route Type Definitions
// ============================================================================

/**
 * Base query type
 */
type TBaseQuery = Record<string, unknown>;

/**
 * Base body type - undefined (no body) or a record
 */
type TBaseBody = Record<string, unknown> | undefined;

/**
 * Base response type - serializable result
 */
export type TBaseResponse = SerializableResult<unknown, unknown>;

/**
 * Named types for a route
 */
export type RouteNamedTypes<Path extends string> = {
  Name: string;
  Method: HttpMethod;
  PathParamsType: PathParams<Path>;
  PathQueryType: TBaseQuery;
  BodyType: TBaseBody;
  ResponseType: TBaseResponse;
};

// ============================================================================
// File Input Description
// ============================================================================

/**
 * Single file input description
 */
export type SingleFileInput<TMimeType extends MimeType = MimeType> = {
  allowableMimeTypes: TMimeType[];
  required?: false;
};

/**
 * Multiple files input description
 */
export type MultipleFilesInput<TMimeType extends MimeType = MimeType> = {
  allowableMimeTypes: TMimeType[];
  maxCount: number;
  required?: false;
};

/**
 * File input description for a route
 */
export type FileInputDescription = {
  [name: string]: SingleFileInput | MultipleFilesInput;
};

// ============================================================================
// Handler Types
// ============================================================================

/**
 * Arguments passed to a route handler
 */
export type HandlerArguments<
  Path extends string,
  RouteTypes extends RouteNamedTypes<Path>,
  TFileInput extends FileInputDescription | undefined = undefined,
> = {
  pathParams: RouteTypes['PathParamsType'];
  pathQuery: RouteTypes['PathQueryType'];
  body: RouteTypes['BodyType'];
  files: TFileInput extends FileInputDescription
    ? TypedFormData<TFileInput>
    : undefined;
};

/**
 * Add a complete framework-created context map to successful exact response
 * union members when the handler minted one.
 */
export type WithCreatedContext<T, TCreatedContext> = T extends {
  readonly type: 'Ok';
}
  ? T & { readonly ctx?: TCreatedContext }
  : T;

/**
 * Handler result for a route. A route that creates context may provide the
 * complete declared codec map on its successful result.
 */
export type HandlerResult<
  TResponse,
  TCreatesContextCodec extends ContextCodecMap | undefined,
> = TCreatesContextCodec extends ContextCodecMap
  ? WithCreatedContext<
      TResponse,
      ContextCodecMapDataTypes<TCreatesContextCodec>
    >
  : TResponse;

// ============================================================================
// API Route Schema
// ============================================================================

/**
 * Schema validators for an API route
 */
export type ApiRouteSchema<
  TPathParams extends Record<string, PathParam> = Record<string, PathParam>,
  TPathQuery extends TBaseQuery = TBaseQuery,
  TBody extends TBaseBody = TBaseBody,
  TResponse extends TBaseResponse = TBaseResponse,
> = {
  pathParams: (input: unknown) => IValidation<TPathParams>;
  pathQuery: (input: unknown) => IValidation<TPathQuery>;
  body: (input: unknown) => IValidation<TBody>;
  response: (input: unknown) => IValidation<TResponse>;
};

/**
 * Any schema type (for generic constraints)
 */
// eslint-disable-next-line typescript/no-explicit-any -- Required for generic schema constraints
export type AnyApiRouteSchema = ApiRouteSchema<any, any, any, any>;

/**
 * Generic route contract used by type macro schema markers.
 */
export type RouteSchemaContract<
  TPathParams extends Record<string, PathParam> = Record<string, PathParam>,
  TPathQuery extends TBaseQuery = TBaseQuery,
  TBody extends TBaseBody = TBaseBody,
  TResponse extends TBaseResponse = TBaseResponse,
> = {
  pathParams: TPathParams;
  pathQuery: TPathQuery;
  body: TBody;
  response: TResponse;
};

/**
 * Define a route schema with validators
 *
 * @example
 * ```typescript
 * export const getProfileSchema = defineRouteSchema({
 *   pathParams: typia.createValidate<GetProfile.PathParams>(),
 *   pathQuery: typia.createValidate<GetProfile.PathQuery>(),
 *   body: typia.createValidate<GetProfile.Body>(),
 *   response: typia.createValidate<GetProfile.Response>(),
 * });
 * ```
 */
export function defineRouteSchema<
  TPathParams extends Record<string, PathParam>,
  TPathQuery extends TBaseQuery,
  TBody extends TBaseBody,
  TResponse extends TBaseResponse,
>(
  schema: ApiRouteSchema<TPathParams, TPathQuery, TBody, TResponse>,
): ApiRouteSchema<TPathParams, TPathQuery, TBody, TResponse>;

/**
 * Marker overload for type macro expansion.
 *
 * Usage:
 *   defineRouteSchema<MyRouteContract>()
 */
export function defineRouteSchema<
  TContract extends RouteSchemaContract,
>(): ApiRouteSchema<
  TContract['pathParams'],
  TContract['pathQuery'],
  TContract['body'],
  TContract['response']
>;

export function defineRouteSchema(
  schema?: AnyApiRouteSchema,
): AnyApiRouteSchema {
  if (!schema) {
    throw new Error(
      'defineRouteSchema<T>() is a compile-time marker. Run `bun run prepare:schemas` and load the module through the build-pack schema loader.',
    );
  }

  return schema;
}

// ============================================================================
// API Route Class
// ============================================================================

/** Module-private authority minted only by createPublicAPIRoute. */
const PUBLIC_API_ROUTE: unique symbol = Symbol('inkibra.router.publicApiRoute');
declare const PUBLIC_API_ROUTE_BASE: unique symbol;
const publicApiRoutes = new WeakSet<object>();

export type PublicApiRouteBrand<TBaseRoute = unknown> = {
  readonly [PUBLIC_API_ROUTE]: true;
  readonly [PUBLIC_API_ROUTE_BASE]?: TBaseRoute;
};

export type ApiRouteConfig<
  Name extends string,
  Path extends string,
  Method extends HttpMethod,
  Schema extends AnyApiRouteSchema,
  TContextCodec extends ContextCodecMap | undefined = undefined,
  TCreatesContextCodec extends ContextCodecMap | undefined = undefined,
  TFileInput extends FileInputDescription | undefined = undefined,
> = {
  /** Unique name for the route */
  name: Name;
  /** HTTP method */
  method: Method;
  /** URL path pattern */
  path: Path;
  /** Schema with validators */
  schema: Schema;
  /** Context codecs this route reads (handler receives decoded values) */
  contextCodec?: TContextCodec;
  /** Context codecs this route can create (handler can return new values) */
  createsContextCodec?: TCreatesContextCodec;
  /**
   * A sign-in: it replaces the credentials it creates, so a stale one the
   * request carries is read as absent rather than renewed first (a client
   * holding a credential it cannot renew can still sign in).
   */
  signIn?: true;
  /** File input description (triggers FormData instead of JSON) */
  fileInput?: TFileInput;
} & (TContextCodec extends ContextCodecMap
  ? AssertRouteCodecMap<TContextCodec>
  : unknown) &
  (TCreatesContextCodec extends ContextCodecMap
    ? AssertRouteCodecMap<TCreatesContextCodec>
    : unknown);

export type PublicApiRouteConfig<
  Name extends string,
  Path extends string,
  Method extends HttpMethod,
  Schema extends AnyApiRouteSchema,
  TFileInput extends FileInputDescription | undefined = undefined,
> = Omit<
  ApiRouteConfig<Name, Path, Method, Schema, undefined, undefined, TFileInput>,
  'contextCodec' | 'createsContextCodec'
> & {
  contextCodec?: never;
  createsContextCodec?: never;
};

/**
 * Extract validated type from a validator function
 */
export type ValidatedType<V> = V extends (
  input: unknown,
) => IValidation<infer T>
  ? T
  : never;

/**
 * Inferred types from a schema
 */
export type InferredRouteTypes<
  Name extends string,
  Schema extends AnyApiRouteSchema,
> = {
  Name: Name;
  Method: HttpMethod;
  PathParamsType: ValidatedType<Schema['pathParams']>;
  PathQueryType: ValidatedType<Schema['pathQuery']>;
  BodyType: ValidatedType<Schema['body']>;
  ResponseType: ValidatedType<Schema['response']>;
};

type RouteTypesFromConfig<
  Name extends string,
  Path extends string,
  Method extends HttpMethod,
  Schema extends AnyApiRouteSchema,
> = InferredRouteTypes<Name, Schema> & {
  Method: Method;
  PathParamsType: PathParams<Path> &
    InferredRouteTypes<Name, Schema>['PathParamsType'];
  PathQueryType: TBaseQuery & InferredRouteTypes<Name, Schema>['PathQueryType'];
  BodyType: TBaseBody & InferredRouteTypes<Name, Schema>['BodyType'];
  ResponseType: TBaseResponse &
    InferredRouteTypes<Name, Schema>['ResponseType'];
};

export type ResponseMembersWithTopLevelCtx<T> = T extends unknown
  ? 'ctx' extends keyof T
    ? T
    : never
  : never;

export type AssertNoTopLevelExecutionCtx<T> = [
  ResponseMembersWithTopLevelCtx<T>,
] extends [never]
  ? unknown
  : never;

export type ResponseMembersWithTopLevelOrigin<T> = T extends unknown
  ? 'origin' extends keyof T
    ? T
    : never
  : never;

export type AssertNoTopLevelTransportOrigin<T> = [
  ResponseMembersWithTopLevelOrigin<T>,
] extends [never]
  ? unknown
  : never;

export type AssertNoRunCodecKey<C extends ContextCodecMap | undefined> =
  Extract<keyof C, 'run'> extends never ? unknown : never;

export type AssertRouteCodecMap<C extends ContextCodecMap> =
  AssertValidCodecMap<C> & AssertNoRunCodecKey<C>;

export type ApiRouteKind = 'api';
export type RouterRouteKind = ApiRouteKind | 'event-stream';
export type AnyRouterRoute = AnyApiRoute | AnyEventStreamRoute;

/**
 * API Route - represents an HTTP endpoint
 */
export class ApiRoute<
  Path extends string,
  T extends RouteNamedTypes<Path>,
  TContextCodec extends ContextCodecMap | undefined = undefined,
  TCreatesContextCodec extends ContextCodecMap | undefined = undefined,
  TFileInput extends FileInputDescription | undefined = undefined,
  TContextErrors extends
    SerializableResult.ErrWithStatusCode<unknown, StatusCode> | never = never,
> {
  readonly #name: T['Name'];
  readonly #method: T['Method'];
  readonly #path: Path;
  readonly #pathParamsValidator: (
    input: unknown,
  ) => IValidation<T['PathParamsType']>;
  readonly #pathQueryValidator: (
    input: unknown,
  ) => IValidation<T['PathQueryType']>;
  readonly #bodyValidator: (input: unknown) => IValidation<T['BodyType']>;
  readonly #responseValidator: (
    input: unknown,
  ) => IValidation<T['ResponseType'] | TContextErrors>;
  readonly #contextCodec: TContextCodec;
  readonly #createsContextCodec: TCreatesContextCodec;
  readonly #signIn: boolean;
  readonly #fileInput: TFileInput;

  constructor(config: {
    name: T['Name'];
    method: T['Method'];
    path: Path;
    pathParamsValidator: (input: unknown) => IValidation<T['PathParamsType']>;
    pathQueryValidator: (input: unknown) => IValidation<T['PathQueryType']>;
    bodyValidator: (input: unknown) => IValidation<T['BodyType']>;
    responseValidator: (
      input: unknown,
    ) => IValidation<T['ResponseType'] | TContextErrors>;
    contextCodec?: TContextCodec;
    createsContextCodec?: TCreatesContextCodec;
    signIn?: true;
    fileInput?: TFileInput;
  }) {
    this.#signIn = config.signIn === true;
    this.#name = config.name;
    this.#method = config.method;
    this.#path = config.path;
    this.#pathParamsValidator = config.pathParamsValidator;
    this.#pathQueryValidator = config.pathQueryValidator;
    this.#bodyValidator = config.bodyValidator;
    this.#responseValidator = config.responseValidator;
    this.#contextCodec = config.contextCodec as TContextCodec;
    this.#createsContextCodec =
      config.createsContextCodec as TCreatesContextCodec;
    this.#fileInput = config.fileInput as TFileInput;
  }

  /** Route name */
  get name(): T['Name'] {
    return this.#name;
  }

  /** Owner route kind */
  get routeKind(): ApiRouteKind {
    return 'api';
  }

  /** HTTP method */
  get method(): T['Method'] {
    return this.#method;
  }

  /** URL path pattern */
  get path(): Path {
    return this.#path;
  }

  /** Context codecs this route reads */
  get contextCodec(): TContextCodec {
    return this.#contextCodec;
  }

  /** Context codecs this route can create */
  get createsContextCodec(): TCreatesContextCodec {
    return this.#createsContextCodec;
  }

  /** A sign-in (`ApiRouteConfig.signIn`). */
  get signIn(): boolean {
    return this.#signIn;
  }

  /** File input description */
  get fileInput(): TFileInput {
    return this.#fileInput;
  }

  /** Whether this route accepts file uploads */
  get hasFileInput(): boolean {
    return this.#fileInput !== undefined;
  }

  /** Validate path parameters */
  validatePathParams(input: unknown): IValidation<T['PathParamsType']> {
    return this.#pathParamsValidator(input);
  }

  /** Validate path query */
  validatePathQuery(input: unknown): IValidation<T['PathQueryType']> {
    return this.#pathQueryValidator(input);
  }

  /** Validate body */
  validateBody(input: unknown): IValidation<T['BodyType']> {
    return this.#bodyValidator(input);
  }

  /** Validate response */
  validateResponse(
    input: unknown,
  ): IValidation<T['ResponseType'] | TContextErrors> {
    return this.#responseValidator(input);
  }

  /** Construct full path with params and query */
  constructPath(args: {
    pathParams: T['PathParamsType'];
    pathQuery: T['PathQueryType'];
  }): string {
    let fullPath = this.#path as string;
    const pathQueryStr = args.pathQuery
      ? `?${encodeQuery(args.pathQuery)}`
      : '';

    if (args.pathParams !== undefined) {
      for (const [param, value] of Object.entries(
        args.pathParams as Record<string, PathParam>,
      )) {
        fullPath = fullPath.replace(
          `:${param}`,
          encodeURIComponent(`${value}`),
        );
      }
    }

    return `${fullPath}${pathQueryStr}`;
  }
}

// ============================================================================
// Route Factory
// ============================================================================

/**
 * Created API route type
 */
export type CreatedApiRoute<
  Name extends string,
  Path extends string,
  Method extends HttpMethod,
  Schema extends AnyApiRouteSchema,
  TContextCodec extends ContextCodecMap | undefined = undefined,
  TCreatesContextCodec extends ContextCodecMap | undefined = undefined,
  TFileInput extends FileInputDescription | undefined = undefined,
> = ApiRoute<
  Path,
  RouteTypesFromConfig<Name, Path, Method, Schema>,
  TContextCodec,
  TCreatesContextCodec,
  TFileInput
>;

export type CreatedPublicApiRoute<
  Name extends string,
  Path extends string,
  Method extends HttpMethod,
  Schema extends AnyApiRouteSchema,
  TFileInput extends FileInputDescription | undefined = undefined,
> = CreatedApiRoute<
  Name,
  Path,
  Method,
  Schema,
  undefined,
  undefined,
  TFileInput
> &
  PublicApiRouteBrand<
    CreatedApiRoute<
      Name,
      Path,
      Method,
      Schema,
      undefined,
      undefined,
      TFileInput
    >
  >;

export type IsPublicApiRoute<R> = R extends PublicApiRouteBrand ? true : false;

export type PublicApiRouteMap<T extends Record<string, unknown>> = {
  [K in keyof T as T[K] extends PublicApiRouteBrand ? K : never]: T[K];
};

/**
 * Create a type-safe API route
 *
 * @example
 * ```typescript
 * // Route that reads context
 * export const getProfile = createAPIRoute({
 *   name: 'getProfile',
 *   method: HttpMethod.GET,
 *   path: '/api/profiles/:id',
 *   schema: getProfileSchema,
 *   contextCodec: { session: SessionCodec },
 * });
 *
 * // Route that creates context (e.g., login)
 * export const login = createAPIRoute({
 *   name: 'login',
 *   method: HttpMethod.POST,
 *   path: '/api/auth/login',
 *   schema: loginSchema,
 *   createsContextCodec: { session: SessionCodec },
 * });
 *
 * // Route with file uploads
 * export const uploadVideo = createAPIRoute({
 *   name: 'uploadVideo',
 *   method: HttpMethod.POST,
 *   path: '/api/videos',
 *   schema: uploadVideoSchema,
 *   fileInput: {
 *     video: { allowableMimeTypes: [MimeType.VIDEO_MP4] },
 *   },
 *   contextCodec: { session: SessionCodec },
 * });
 * ```
 */
export function createAPIRoute<
  const Name extends string,
  const Path extends string,
  const Method extends HttpMethod,
  Schema extends AnyApiRouteSchema,
  TContextCodec extends ContextCodecMap | undefined = undefined,
  TCreatesContextCodec extends ContextCodecMap | undefined = undefined,
  TFileInput extends FileInputDescription | undefined = undefined,
>(
  config: ApiRouteConfig<
    Name,
    Path,
    Method,
    Schema,
    TContextCodec,
    TCreatesContextCodec,
    TFileInput
  > &
    AssertNoTopLevelExecutionCtx<
      RouteTypesFromConfig<Name, Path, Method, Schema>['ResponseType']
    > &
    AssertNoTopLevelTransportOrigin<
      RouteTypesFromConfig<Name, Path, Method, Schema>['ResponseType']
    >,
): CreatedApiRoute<
  Name,
  Path,
  Method,
  Schema,
  TContextCodec,
  TCreatesContextCodec,
  TFileInput
> {
  return new ApiRoute<
    Path,
    RouteTypesFromConfig<Name, Path, Method, Schema>,
    TContextCodec,
    TCreatesContextCodec,
    TFileInput
  >({
    name: config.name,
    method: config.method,
    path: config.path,
    pathParamsValidator: config.schema.pathParams,
    pathQueryValidator: config.schema.pathQuery,
    bodyValidator: config.schema.body,
    responseValidator: config.schema.response,
    contextCodec: config.contextCodec,
    createsContextCodec: config.createsContextCodec,
    ...(config.signIn ? { signIn: config.signIn } : {}),
    fileInput: config.fileInput,
  });
}

export function createPublicAPIRoute<
  const Name extends string,
  const Path extends string,
  const Method extends HttpMethod,
  Schema extends AnyApiRouteSchema,
  TFileInput extends FileInputDescription | undefined = undefined,
>(
  config: PublicApiRouteConfig<Name, Path, Method, Schema, TFileInput> &
    AssertNoTopLevelExecutionCtx<
      RouteTypesFromConfig<Name, Path, Method, Schema>['ResponseType']
    > &
    AssertNoTopLevelTransportOrigin<
      RouteTypesFromConfig<Name, Path, Method, Schema>['ResponseType']
    >,
): CreatedPublicApiRoute<Name, Path, Method, Schema, TFileInput> {
  const route = createAPIRoute<
    Name,
    Path,
    Method,
    Schema,
    undefined,
    undefined,
    TFileInput
  >(config);

  Object.defineProperty(route, PUBLIC_API_ROUTE, {
    value: true,
    enumerable: false,
  });
  publicApiRoutes.add(route);

  // The symbol brand is attached immediately above with defineProperty, and the
  // base route was constructed through the same path as createAPIRoute.
  const brandedRoute = route as CreatedPublicApiRoute<
    Name,
    Path,
    Method,
    Schema,
    TFileInput
  >;

  return brandedRoute;
}

// ============================================================================
// Type Extraction Utilities
// ============================================================================

/**
 * Any API route (for generic constraints)
 * Must include all 6 type parameters to match ApiRoute class
 */
// eslint-disable-next-line typescript/no-explicit-any -- Required for generic route constraints
export type AnyApiRoute = ApiRoute<string, any, any, any, any, any>;

export function isApiRoute<R extends AnyRouterRoute>(
  route: R,
): route is Extract<R, AnyApiRoute> {
  return route.routeKind === 'api';
}

export function isPublicApiRoute(route: unknown): route is PublicApiRouteBrand {
  if (typeof route !== 'object' || route === null) return false;
  const candidate = route as {
    contextCodec?: unknown;
    createsContextCodec?: unknown;
    [PUBLIC_API_ROUTE]?: unknown;
  };
  return (
    publicApiRoutes.has(route) &&
    candidate[PUBLIC_API_ROUTE] === true &&
    candidate.contextCodec === undefined &&
    candidate.createsContextCodec === undefined
  );
}

export function isContextualApiRoute(route: AnyApiRoute): boolean {
  return (
    route.contextCodec !== undefined || route.createsContextCodec !== undefined
  );
}

type NormalizeApiRoute<R> =
  R extends PublicApiRouteBrand<infer TBaseRoute> ? TBaseRoute : R;

type ApiRouteParts<R> = R extends unknown
  ? NormalizeApiRoute<R> extends ApiRoute<
      infer Path,
      infer Types,
      infer TContextCodec,
      infer TCreatesContextCodec,
      infer TFileInput,
      infer TContextErrors
    >
    ? Types extends RouteNamedTypes<Path>
      ? {
          readonly path: Path;
          readonly types: Types;
          readonly contextCodec: TContextCodec;
          readonly createsContextCodec: TCreatesContextCodec;
          readonly fileInput: TFileInput;
          readonly contextErrors: TContextErrors;
        }
      : never
    : never
  : never;

type ApiRouteHandlerFnFromParts<TParts> = TParts extends {
  readonly path: infer Path extends string;
  readonly types: infer Types;
  readonly fileInput: infer TFileInput;
}
  ? Types extends RouteNamedTypes<Path>
    ? TFileInput extends FileInputDescription | undefined
      ? (
          args: HandlerArguments<Path, Types, TFileInput>,
        ) => Promise<Result<unknown, unknown>>
      : never
    : never
  : never;

type RouteTypesFromParts<TParts> = TParts extends {
  readonly path: infer Path extends string;
  readonly types: infer Types;
}
  ? Types extends RouteNamedTypes<Path>
    ? {
        PathParams: Types['PathParamsType'];
        PathQuery: Types['PathQueryType'];
        Body: Types['BodyType'];
        Response: Types['ResponseType'];
      }
    : never
  : never;

type RouteHandlerArgsFromParts<TParts> = TParts extends {
  readonly path: infer Path extends string;
  readonly types: infer Types;
  readonly fileInput: infer TFileInput;
}
  ? Types extends RouteNamedTypes<Path>
    ? TFileInput extends FileInputDescription | undefined
      ? HandlerArguments<Path, Types, TFileInput>
      : never
    : never
  : never;

type RouteResponseFromParts<TParts> = TParts extends {
  readonly types: {
    readonly ResponseType: infer TResponse extends TBaseResponse;
  };
}
  ? TResponse
  : never;

type RouteContextTypeFromParts<TParts> = TParts extends {
  readonly contextCodec: infer TContextCodec;
}
  ? TContextCodec extends ContextCodecMap
    ? ContextCodecMapNonResponseDataTypes<TContextCodec>
    : Record<string, never>
  : never;

type RouteContextResultTypeFromParts<TParts> = TParts extends {
  readonly contextCodec: infer TContextCodec;
}
  ? TContextCodec extends ContextCodecMap
    ? ContextCodecMapResultTypes<TContextCodec>
    : Record<string, never>
  : never;

type RouteContextErrorsFromParts<TParts> = TParts extends {
  readonly contextCodec: infer TContextCodec;
  readonly contextErrors: infer TContextErrors;
}
  ? | TContextErrors
    | (TContextCodec extends ContextCodecMap
        ? ContextCodecMapErrorTypes<TContextCodec>
        : never)
  : never;

type RouteContextCodecMapFromParts<TParts> = TParts extends {
  readonly contextCodec: infer TContextCodec;
}
  ? TContextCodec
  : never;

type RouteCreatesContextCodecMapFromParts<TParts> = TParts extends {
  readonly createsContextCodec: infer TCreatesContextCodec;
}
  ? TCreatesContextCodec
  : never;

/**
 * Handler function signature for an API route
 *
 * Extracts the correct args type (including files when applicable) from the route.
 * Used by both RequiredApiImplementations and FetchTransport.createApiHandler
 * to ensure consistent typing across the system.
 *
 * @example
 * ```typescript
 * // Type of handler for loginRoute
 * type LoginHandler = ApiRouteHandlerFn<typeof loginRoute>;
 * // (args: { pathParams: ..., pathQuery: ..., body: LoginRequest, files: undefined }) => Promise<Result<...>>
 * ```
 */
export type ApiRouteHandlerFn<TRoute extends AnyApiRoute> =
  ApiRouteHandlerFnFromParts<ApiRouteParts<TRoute>>;

/**
 * Extract types from an ApiRoute instance
 */
export type RouteTypes<R> = RouteTypesFromParts<ApiRouteParts<R>>;

/**
 * Extract handler arguments type from a route
 */
export type RouteHandlerArgs<R> = RouteHandlerArgsFromParts<ApiRouteParts<R>>;

/**
 * Extract response type from a route
 */
export type RouteResponse<R> = RouteResponseFromParts<ApiRouteParts<R>>;

/**
 * Extract context data type from a route (decoded values the handler receives)
 */
export type RouteContextType<R> = RouteContextTypeFromParts<ApiRouteParts<R>>;

/**
 * Extract handler-facing context result type from a route.
 */
export type RouteContextResultType<R> = RouteContextResultTypeFromParts<
  ApiRouteParts<R>
>;

/**
 * Extract context error types from a route (union of all codec errors)
 */
export type RouteContextErrors<R> = RouteContextErrorsFromParts<
  ApiRouteParts<R>
>;

/**
 * Extract the context codec map from a route
 */
export type RouteContextCodecMap<R> = RouteContextCodecMapFromParts<
  ApiRouteParts<R>
>;

/**
 * Context a browser route execution may supply directly. Signed credentials
 * remain transport-owned and response-scoped values never enter requests.
 */
export type RouteClientContextType<R extends AnyApiRoute> =
  RouteContextCodecMap<R> extends ContextCodecMap
    ? ContextCodecMapPlainNonResponseDataTypes<RouteContextCodecMap<R>>
    : Record<string, never>;

/**
 * Extract the creates context codec map from a route
 */
export type RouteCreatesContextCodecMap<R> =
  RouteCreatesContextCodecMapFromParts<ApiRouteParts<R>>;

export type RouteCreatedContext<R extends AnyApiRoute> =
  RouteCreatesContextCodecMap<R> extends ContextCodecMap
    ? ContextCodecMapDataTypes<RouteCreatesContextCodecMap<R>>
    : never;
/**
 * Everything a route handler's execute can resolve with:
 * - the route response, with a complete codec-declared created context on
 *   successful results where the route creates context;
 * - context enforcement failures, Result-shaped, only when the route's codecs
 *   declare error types.
 */
export type RouteContextErrorResult<R extends AnyApiRoute> = [
  RouteContextErrors<R>,
] extends [never]
  ? never
  : SerializableResult.ErrWithStatusCode<RouteContextErrors<R>, StatusCode>;

export type ApiExecutionResult<R extends AnyApiRoute> =
  | HandlerResult<RouteResponse<R>, RouteCreatesContextCodecMap<R>>
  | RouteContextErrorResult<R>;

export type RouteExecutionResponse<R extends AnyApiRoute> =
  RouteResponse<R> | RouteContextErrorResult<R>;

export type ClientApiExecutionResult<R extends AnyApiRoute> =
  ApiExecutionResult<R> | RouteResponse<R> | ClientTransportFailure;
