/**
 * EventStream Route Definition
 *
 * Type-safe EventStream (SSE) route definitions with schema validation,
 * completion types, and context codec support.
 */

import type { IValidation } from 'typia/lib/module';
import { encodeQuery } from '../constants/common';
import type { EventStreamEventTypes } from '../constants/event-stream';
import type {
  AnyApiRoute,
  AssertRouteCodecMap,
  RouterRouteKind,
} from './api-route';
import type {
  ContextCodecMap,
  ContextCodecMapNonResponseDataTypes,
  ContextCodecMapResultTypes,
} from './context-codec';
import { Err, Ok, type Result } from './result';

// ============================================================================
// Path Parameter Types
// ============================================================================

/**
 * Path parameter - string or number
 */
type PathParam = string | number;

/**
 * Extract path parameters from a path string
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
 * Named types for an EventStream route
 */
export type EventStreamRouteNamedTypes<Path extends string> = {
  Name: string;
  PathParamsType: PathParams<Path>;
  PathQueryType: TBaseQuery;
  EventTypes: object;
  CompletionData: unknown;
  CompletionError: unknown;
};

// ============================================================================
// Handler Types
// ============================================================================

/**
 * Arguments passed to an EventStream handler
 */
export type EventStreamHandlerArguments<
  Path extends string,
  RouteTypes extends EventStreamRouteNamedTypes<Path>,
> = {
  pathParams: RouteTypes['PathParamsType'];
  pathQuery: RouteTypes['PathQueryType'];
};

/**
 * EventStream event yielded by the handler
 */
export type EventStreamYieldedEvent<TEventTypes extends object> = {
  [K in keyof TEventTypes]: {
    event: K;
    data: TEventTypes[K];
  };
}[keyof TEventTypes];

/**
 * Completion result type - either success or error
 */
export type EventStreamCompletion<TData, TError> = Result<TData, TError>;

/**
 * EventStream handler generator function (server-side)
 *
 * The handler is an async generator that:
 * - `yield` sends events to the client
 * - `return` ends the stream with a typed completion result
 */
export type EventStreamHandlerGeneratorFunction<
  Path extends string,
  RouteTypes extends EventStreamRouteNamedTypes<Path>,
  TContext,
> = (
  args: EventStreamHandlerArguments<Path, RouteTypes>,
  ctx: TContext,
) => AsyncGenerator<
  EventStreamYieldedEvent<RouteTypes['EventTypes']>,
  EventStreamCompletion<
    RouteTypes['CompletionData'],
    RouteTypes['CompletionError']
  >,
  unknown
>;

// ============================================================================
// EventStream Route Schema
// ============================================================================

/**
 * Schema validators for an EventStream route
 */
export type EventStreamRouteSchema<
  TPathParams extends Record<string, PathParam> = Record<string, PathParam>,
  TPathQuery extends TBaseQuery = TBaseQuery,
  TEventTypes extends object = EventStreamEventTypes,
  TCompletionData = unknown,
  TCompletionError = unknown,
> = {
  pathParams: (input: unknown) => IValidation<TPathParams>;
  pathQuery: (input: unknown) => IValidation<TPathQuery>;
  eventTypes: (input: unknown) => IValidation<Partial<TEventTypes>>;
  completionData: (input: unknown) => IValidation<TCompletionData>;
  completionError: (input: unknown) => IValidation<TCompletionError>;
};

/**
 * Any schema type (for generic constraints)
 */
export type AnyEventStreamRouteSchema = EventStreamRouteSchema<
  // eslint-disable-next-line typescript/no-explicit-any -- Required for generic schema constraints
  any,
  // eslint-disable-next-line typescript/no-explicit-any -- Required for generic schema constraints
  any,
  // eslint-disable-next-line typescript/no-explicit-any -- Required for generic schema constraints
  any,
  // eslint-disable-next-line typescript/no-explicit-any -- Required for generic schema constraints
  any,
  // eslint-disable-next-line typescript/no-explicit-any -- Required for generic schema constraints
  any
>;

/**
 * Define an EventStream route schema with validators
 *
 * @example
 * ```typescript
 * export const renderStatusStreamSchema = defineEventStreamSchema({
 *   pathParams: typia.createValidate<RenderStatus.PathParams>(),
 *   pathQuery: typia.createValidate<RenderStatus.PathQuery>(),
 *   eventTypes: typia.createValidate<Partial<RenderStatus.Events>>(),
 *   completionData: typia.createValidate<RenderStatus.CompletionData>(),
 *   completionError: typia.createValidate<RenderStatus.CompletionError>(),
 * });
 * ```
 */
type CompletionValidatorField<T, K extends string> = [T] extends [void]
  ? { [P in K]?: (input: unknown) => IValidation<T> }
  : { [P in K]: (input: unknown) => IValidation<T> };
type OptionalValidatedType<TSchema, TKey extends PropertyKey> =
  TSchema extends Record<
    TKey,
    (input: unknown) => IValidation<infer TValidated>
  >
    ? TValidated
    : void;

export function defineEventStreamSchema<
  const TSchema extends {
    pathParams: (input: unknown) => IValidation<Record<string, PathParam>>;
    pathQuery: (input: unknown) => IValidation<TBaseQuery>;
    eventTypes: (input: unknown) => IValidation<object>;
    completionData?: (input: unknown) => IValidation<unknown>;
    completionError?: (input: unknown) => IValidation<unknown>;
  },
>(
  schema: TSchema,
): EventStreamRouteSchema<
  ValidatedType<TSchema['pathParams']>,
  ValidatedType<TSchema['pathQuery']>,
  Extract<UnwrapPartial<ValidatedType<TSchema['eventTypes']>>, object>,
  OptionalValidatedType<TSchema, 'completionData'>,
  OptionalValidatedType<TSchema, 'completionError'>
>;

export function defineEventStreamSchema<
  TPathParams extends Record<string, PathParam>,
  TPathQuery extends TBaseQuery,
  TEventTypes extends object,
  TCompletionData = void,
  TCompletionError = void,
>(
  schema: {
    pathParams: (input: unknown) => IValidation<TPathParams>;
    pathQuery: (input: unknown) => IValidation<TPathQuery>;
    eventTypes: (input: unknown) => IValidation<Partial<TEventTypes>>;
  } & CompletionValidatorField<TCompletionData, 'completionData'> &
    CompletionValidatorField<TCompletionError, 'completionError'>,
): EventStreamRouteSchema<
  TPathParams,
  TPathQuery,
  TEventTypes,
  TCompletionData,
  TCompletionError
>;

/**
 * Marker overload for type macro expansion.
 *
 * Usage:
 *   defineEventStreamSchema<{
 *     pathParams: Params;
 *     pathQuery: Query;
 *     eventTypes: Events;
 *     completionData: Done;
 *     completionError: Err;
 *   }>()
 */
export function defineEventStreamSchema<
  TContract extends {
    pathParams: Record<string, PathParam>;
    pathQuery: TBaseQuery;
    eventTypes: object;
    completionData: unknown;
    completionError: unknown;
  },
>(): EventStreamRouteSchema<
  TContract['pathParams'],
  TContract['pathQuery'],
  TContract['eventTypes'],
  TContract['completionData'],
  TContract['completionError']
>;

export function defineEventStreamSchema(schema?: {
  pathParams: (input: unknown) => IValidation<Record<string, PathParam>>;
  pathQuery: (input: unknown) => IValidation<TBaseQuery>;
  eventTypes: (input: unknown) => IValidation<Partial<EventStreamEventTypes>>;
  completionData?: (input: unknown) => IValidation<unknown>;
  completionError?: (input: unknown) => IValidation<unknown>;
}): AnyEventStreamRouteSchema {
  if (!schema) {
    throw new Error(
      'defineEventStreamSchema<T>() is a compile-time marker. Run `bun run prepare:schemas` and load the module through the build-pack schema loader.',
    );
  }

  const validateVoidCompletion = (input: unknown): IValidation<void> =>
    input === undefined
      ? { success: true, data: undefined }
      : { success: false, errors: [], data: input };

  return {
    ...schema,
    completionData: schema.completionData ?? validateVoidCompletion,
    completionError: schema.completionError ?? validateVoidCompletion,
  };
}

// ============================================================================
// EventStream Route Class
// ============================================================================

/**
 * Configuration for creating an EventStream route
 */
export type EventStreamRouteConfig<
  Name extends string,
  Path extends string,
  Schema extends AnyEventStreamRouteSchema,
  TContextCodec extends ContextCodecMap | undefined = undefined,
> = {
  /** Unique name for the route */
  name: Name;
  /** URL path pattern */
  path: Path;
  /** Schema with validators */
  schema: Schema;
  /** Context codecs this route reads (handler receives decoded values) */
  contextCodec?: TContextCodec;
} & (TContextCodec extends ContextCodecMap
  ? AssertRouteCodecMap<TContextCodec>
  : unknown);

/**
 * Extract validated type from a validator function
 */
type ValidatedType<V> = V extends (input: unknown) => IValidation<infer T>
  ? T
  : never;

/**
 * Unwrap Partial<T> to get T
 */
type UnwrapPartial<T> = T extends Partial<infer U> ? U : T;

/**
 * Inferred types from a schema
 */
export type InferredEventStreamRouteTypes<
  Name extends string,
  Schema extends AnyEventStreamRouteSchema,
> = {
  Name: Name;
  PathParamsType: ValidatedType<Schema['pathParams']>;
  PathQueryType: ValidatedType<Schema['pathQuery']>;
  EventTypes: UnwrapPartial<ValidatedType<Schema['eventTypes']>>;
  CompletionData: ValidatedType<Schema['completionData']>;
  CompletionError: ValidatedType<Schema['completionError']>;
};

type EventStreamRouteTypesFromConfig<
  Name extends string,
  Path extends string,
  Schema extends AnyEventStreamRouteSchema,
> = InferredEventStreamRouteTypes<Name, Schema> & {
  PathParamsType: PathParams<Path> &
    InferredEventStreamRouteTypes<Name, Schema>['PathParamsType'];
  PathQueryType: TBaseQuery &
    InferredEventStreamRouteTypes<Name, Schema>['PathQueryType'];
};

export type EventStreamRouteKind = Extract<RouterRouteKind, 'event-stream'>;
export type AnyRouteWithEventStreams = AnyApiRoute | AnyEventStreamRoute;

/**
 * EventStream Route - represents a Server-Sent Event endpoint
 */
export class EventStreamRoute<
  Path extends string,
  T extends EventStreamRouteNamedTypes<Path>,
  TContextCodec extends ContextCodecMap | undefined = undefined,
> {
  readonly #name: T['Name'];
  readonly #path: Path;
  readonly #pathParamsValidator: (
    input: unknown,
  ) => IValidation<T['PathParamsType']>;
  readonly #pathQueryValidator: (
    input: unknown,
  ) => IValidation<T['PathQueryType']>;
  readonly #eventTypesValidator: (
    input: unknown,
  ) => IValidation<Partial<T['EventTypes']>>;
  readonly #completionDataValidator: (
    input: unknown,
  ) => IValidation<T['CompletionData']>;
  readonly #completionErrorValidator: (
    input: unknown,
  ) => IValidation<T['CompletionError']>;
  readonly #contextCodec: TContextCodec;

  constructor(config: {
    name: T['Name'];
    path: Path;
    pathParamsValidator: (input: unknown) => IValidation<T['PathParamsType']>;
    pathQueryValidator: (input: unknown) => IValidation<T['PathQueryType']>;
    eventTypesValidator: (
      input: unknown,
    ) => IValidation<Partial<T['EventTypes']>>;
    completionDataValidator: (
      input: unknown,
    ) => IValidation<T['CompletionData']>;
    completionErrorValidator: (
      input: unknown,
    ) => IValidation<T['CompletionError']>;
    contextCodec?: TContextCodec;
  }) {
    this.#name = config.name;
    this.#path = config.path;
    this.#pathParamsValidator = config.pathParamsValidator;
    this.#pathQueryValidator = config.pathQueryValidator;
    this.#eventTypesValidator = config.eventTypesValidator;
    this.#completionDataValidator = config.completionDataValidator;
    this.#completionErrorValidator = config.completionErrorValidator;
    this.#contextCodec = config.contextCodec as TContextCodec;
  }

  /** Route name */
  get name(): T['Name'] {
    return this.#name;
  }

  /** Owner route kind */
  get routeKind(): EventStreamRouteKind {
    return 'event-stream';
  }

  /** URL path pattern */
  get path(): Path {
    return this.#path;
  }

  /** Context codecs this route reads */
  get contextCodec(): TContextCodec {
    return this.#contextCodec;
  }

  /** Validate path parameters */
  validatePathParams(input: unknown): IValidation<T['PathParamsType']> {
    return this.#pathParamsValidator(input);
  }

  /** Validate path query */
  validatePathQuery(input: unknown): IValidation<T['PathQueryType']> {
    return this.#pathQueryValidator(input);
  }

  /** Validate event data */
  validateEvent(input: unknown): IValidation<Partial<T['EventTypes']>> {
    return this.#eventTypesValidator(input);
  }

  /** Validate completion data */
  validateCompletionData(input: unknown): IValidation<T['CompletionData']> {
    return this.#completionDataValidator(input);
  }

  /** Validate completion error */
  validateCompletionError(input: unknown): IValidation<T['CompletionError']> {
    return this.#completionErrorValidator(input);
  }

  /** Construct full path with params and query */
  constructPath(args: {
    pathParams: T['PathParamsType'];
    pathQuery: T['PathQueryType'];
    authorization?: string;
  }): string {
    let fullPath = this.#path as string;
    const query = new URLSearchParams(encodeQuery(args.pathQuery));
    if (args.authorization) {
      query.set('authorization', args.authorization);
    }
    const encodedQuery = query.toString();
    const pathQueryStr = encodedQuery ? `?${encodedQuery}` : '';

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
 * Created EventStream route type
 */
export type CreatedEventStreamRoute<
  Name extends string,
  Path extends string,
  Schema extends AnyEventStreamRouteSchema,
  TContextCodec extends ContextCodecMap | undefined = undefined,
> = EventStreamRoute<
  Path,
  EventStreamRouteTypesFromConfig<Name, Path, Schema>,
  TContextCodec
>;

/**
 * Create a type-safe EventStream route
 *
 * @example
 * ```typescript
 * export namespace RenderStatus {
 *   export type PathParams = { renderJobId: string };
 *   export type PathQuery = {};
 *
 *   export type Events = {
 *     progress: { overall: number; stage: string };
 *     delta: { text: string };
 *   };
 *
 *   export type CompletionData = { output: RenderOutput };
 *   export type CompletionError = { code: string; message: string };
 * }
 *
 * export const renderStatusStream = createEventStreamRoute({
 *   name: 'RenderStatusStream',
 *   path: '/api/render/:renderJobId/status',
 *   schema: renderStatusStreamSchema,
 *   contextCodec: { auth: AuthCodec },
 * });
 * ```
 */
export function createEventStreamRoute<
  const Name extends string,
  const Path extends string,
  Schema extends AnyEventStreamRouteSchema,
  TContextCodec extends ContextCodecMap | undefined = undefined,
>(
  config: EventStreamRouteConfig<Name, Path, Schema, TContextCodec>,
): CreatedEventStreamRoute<Name, Path, Schema, TContextCodec> {
  return new EventStreamRoute<
    Path,
    EventStreamRouteTypesFromConfig<Name, Path, Schema>,
    TContextCodec
  >({
    name: config.name,
    path: config.path,
    pathParamsValidator: config.schema.pathParams,
    pathQueryValidator: config.schema.pathQuery,
    eventTypesValidator: config.schema.eventTypes,
    completionDataValidator: config.schema.completionData,
    completionErrorValidator: config.schema.completionError,
    contextCodec: config.contextCodec,
  });
}

// ============================================================================
// Type Extraction Utilities
// ============================================================================

/**
 * Any EventStream route (for generic constraints)
 */
// eslint-disable-next-line typescript/no-explicit-any -- Required for generic route constraints
export type AnyEventStreamRoute = EventStreamRoute<string, any, any>;

export function isEventStreamRoute<R extends AnyRouteWithEventStreams>(
  route: R,
): route is Extract<R, AnyEventStreamRoute> {
  return route.routeKind === 'event-stream';
}

/** Extract the owner-declared event payload map from a route validator. */
export type EventStreamRouteEventTypes<R> = R extends {
  validateEvent(input: unknown): IValidation<infer TPartialEvents>;
}
  ? UnwrapPartial<TPartialEvents>
  : never;

/** Extract route arguments from the owner route's path constructor. */
export type EventStreamRouteArgs<R> = R extends {
  constructPath(args: infer TArgs): string;
}
  ? TArgs extends {
      pathParams: infer TPathParams;
      pathQuery: infer TPathQuery;
    }
    ? { pathParams: TPathParams; pathQuery: TPathQuery }
    : never
  : never;

/** Extract successful completion data from the owner validator. */
export type EventStreamRouteCompletionData<R> = R extends {
  validateCompletionData(input: unknown): IValidation<infer TData>;
}
  ? TData
  : never;

/** Extract failed completion data from the owner validator. */
export type EventStreamRouteCompletionError<R> = R extends {
  validateCompletionError(input: unknown): IValidation<infer TError>;
}
  ? TError
  : never;

/** Extract the complete public type contract from an EventStream route. */
export type EventStreamRouteTypes<R> = {
  PathParams: EventStreamRouteArgs<R>['pathParams'];
  PathQuery: EventStreamRouteArgs<R>['pathQuery'];
  EventTypes: EventStreamRouteEventTypes<R>;
  CompletionData: EventStreamRouteCompletionData<R>;
  CompletionError: EventStreamRouteCompletionError<R>;
};

export type EventStreamRouteCompletion<R> = EventStreamCompletion<
  EventStreamRouteCompletionData<R>,
  EventStreamRouteCompletionError<R>
>;

export type EventStreamWireFrame = {
  readonly event: string;
  readonly data: string;
};

export type EventStreamParsedEvent<R extends AnyEventStreamRoute> = {
  [K in Extract<keyof EventStreamRouteEventTypes<R>, string>]: {
    readonly type: 'event';
    readonly event: K;
    readonly data: EventStreamRouteEventTypes<R>[K];
  };
}[Extract<keyof EventStreamRouteEventTypes<R>, string>];

export type EventStreamWireFailure = {
  readonly type: 'invalid';
  readonly event: string;
  readonly reason:
    | 'invalid-json'
    | 'invalid-event'
    | 'invalid-completion-discriminant'
    | 'invalid-completion-payload';
  readonly message: string;
};

export type ParsedEventStreamWireFrame<R extends AnyEventStreamRoute> =
  | EventStreamParsedEvent<R>
  | {
      readonly type: 'completion';
      readonly event: '__complete' | '__error';
      readonly result: EventStreamRouteCompletion<R>;
    }
  | {
      readonly type: 'control';
      readonly event: 'connection' | 'heartbeat';
      readonly data: unknown;
    }
  | EventStreamWireFailure;

export function validateEventStreamRouteEvent<R extends AnyEventStreamRoute>(
  route: R,
  event: string,
  data: unknown,
): EventStreamParsedEvent<R> | EventStreamWireFailure {
  const validation = route.validateEvent({ [event]: data });
  if (!validation.success || !Object.hasOwn(validation.data, event)) {
    return {
      type: 'invalid',
      event,
      reason: 'invalid-event',
      message: `EventStream event "${event}" failed route validation`,
    };
  }

  return {
    type: 'event',
    event,
    data: Reflect.get(validation.data, event),
  } as EventStreamParsedEvent<R>;
}

export function parseEventStreamWireFrame<R extends AnyEventStreamRoute>(
  route: R,
  frame: EventStreamWireFrame,
): ParsedEventStreamWireFrame<R> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch {
    return {
      type: 'invalid',
      event: frame.event,
      reason: 'invalid-json',
      message: `EventStream frame "${frame.event}" is not valid JSON`,
    };
  }

  if (frame.event === 'connection' || frame.event === 'heartbeat') {
    return { type: 'control', event: frame.event, data: parsed };
  }

  if (frame.event === '__complete' || frame.event === '__error') {
    const expectedType = frame.event === '__complete' ? 'Ok' : 'Err';
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('type' in parsed) ||
      parsed.type !== expectedType
    ) {
      return {
        type: 'invalid',
        event: frame.event,
        reason: 'invalid-completion-discriminant',
        message: `EventStream frame "${frame.event}" must contain a ${expectedType} result`,
      };
    }

    if (expectedType === 'Ok') {
      const validation = route.validateCompletionData(
        'value' in parsed ? parsed.value : undefined,
      );
      return validation.success
        ? {
            type: 'completion',
            event: frame.event,
            result: Ok(validation.data),
          }
        : {
            type: 'invalid',
            event: frame.event,
            reason: 'invalid-completion-payload',
            message: 'EventStream completion data failed route validation',
          };
    }

    const validation = route.validateCompletionError(
      'error' in parsed ? parsed.error : undefined,
    );
    return validation.success
      ? { type: 'completion', event: frame.event, result: Err(validation.data) }
      : {
          type: 'invalid',
          event: frame.event,
          reason: 'invalid-completion-payload',
          message: 'EventStream completion error failed route validation',
        };
  }

  return validateEventStreamRouteEvent(route, frame.event, parsed);
}

/**
 * Extract execute-context data type from an EventStream route.
 */
export type EventStreamRouteContextType<R> =
  R extends EventStreamRoute<infer _Path, infer _T, infer TContextCodec>
    ? TContextCodec extends ContextCodecMap
      ? ContextCodecMapNonResponseDataTypes<TContextCodec>
      : Record<string, never>
    : never;

/**
 * Extract handler-facing context result type from an EventStream route.
 */
export type EventStreamRouteContextResultType<R> =
  R extends EventStreamRoute<infer _Path, infer _T, infer TContextCodec>
    ? TContextCodec extends ContextCodecMap
      ? ContextCodecMapResultTypes<TContextCodec>
      : Record<string, never>
    : never;
