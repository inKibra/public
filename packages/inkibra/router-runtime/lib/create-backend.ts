/**
 * Backend - Unified handler collection for HTTP + internal calls
 *
 * Aggregates handler providers into a backend that provides:
 * - fetch() for HTTP request handling (Bun.serve)
 * - apiHandlers with typed execute() methods for direct calls
 * - streamHandlers for EventStream routes
 *
 * HTTP concerns (context codecs, body parsing, cookies) are handled here,
 * not in handler providers.
 */

import { TypedFormData } from '@inkibra/api-base/classes/typed-form-data';
import type { FileInputDescription } from '@inkibra/api-base/constants/file-input-description';
import {
  getMimeTypeEssence,
  MimeType,
  resolveAllowedMimeType,
} from '@inkibra/api-base/constants/mime-type';
import {
  type AnyApiRoute,
  type AnyApiRouteHandler,
  type AnyContextCodec,
  type AnyEventStreamHandler,
  type AnyEventStreamRoute,
  CONTEXT_DECODE_WARNINGS_SYMBOL,
  contextTransportKeys,
  type ContextCodecMap,
  type ContextDecodeWarning,
  deriveApiOriginRoutePolicy,
  forEachContextCodec,
  type EventStreamChannelFactory,
  type EventStreamEventTypes,
  type EventStreamYieldedEvent,
  formatEventStreamEvent,
  type Result,
  SerializableResult,
  STALE_CONTEXT_HEADER,
} from '@inkibra/router';
import { decodeQuery } from '@inkibra/router/constants';
import { applyRoutePolicyResponseHeaders } from '@inkibra/site-driver-core/headers';
import {
  type OriginRoutePolicy,
  privateOriginRoutePolicy,
} from '@inkibra/site-driver-core/route-policy';
import {
  contextDecodeWarningForRead,
  type JwtConfig,
  readContextFromRequest,
  writeContextToResponse,
} from './context-transport';
import {
  createRuntimeLogger,
  type RuntimeLogger,
  type RuntimeLogLevel,
} from './logger';
import type {
  WebhookHandler,
  WebhookHandlerContext,
  WebhookRoute,
} from '../type-webhook';
import type { BackendHandlerRunContext } from '../type-handler-run-context';

export type { JwtConfig } from './context-transport';

import {
  buildRequestContext,
  type RequestContext,
  type BackendRequestRouting,
  type RequestExecutionContext,
} from './request-context';
import {
  createErrorResponse as createBaseErrorResponse,
  createResponseContext,
} from './response-context';

export const BACKEND_ROUTE_MATCH_HEADER = 'X-Denzel-Backend-Route-Matched';
type MultipartFileDescription = {
  allowableMimeTypes: string[];
  maxCount?: number;
  required?: false;
};

function hasRequiredFileInput(fileInput: FileInputDescription): boolean {
  for (const rawFileDescription of Object.values(fileInput)) {
    const fileDescription = rawFileDescription as MultipartFileDescription;
    if (fileDescription.required !== false) {
      return true;
    }
  }
  return false;
}

function getMissingRequiredFileField(
  formData: FormData,
  fileInput: FileInputDescription,
): string | null {
  for (const [fieldName, rawFileDescription] of Object.entries(fileInput)) {
    const fileDescription = rawFileDescription as MultipartFileDescription;
    if (
      fileDescription.required !== false &&
      formData.getAll(fieldName).length === 0
    ) {
      return fieldName;
    }
  }
  return null;
}

/**
 * Exclude the exact query channels owned by the route's context codecs from
 * route-owned query validation.
 */
async function routeQueryEntries(
  requestUrl: URL,
  contextCodecs: ContextCodecMap | undefined,
): Promise<Record<string, string>> {
  const transportQueryKeys = new Set<string>();
  if (contextCodecs !== undefined) {
    await forEachContextCodec(contextCodecs, (_key, codec) => {
      transportQueryKeys.add(contextTransportKeys(codec).query);
    });
  }

  const entries: Record<string, string> = {};
  for (const [key, value] of requestUrl.searchParams) {
    if (!transportQueryKeys.has(key)) entries[key] = value;
  }
  return entries;
}

function markBackendRouteMatched(response: Response): Response {
  if (response.status === 101) return response;
  try {
    response.headers.set(BACKEND_ROUTE_MATCH_HEADER, '1');
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set(BACKEND_ROUTE_MATCH_HEADER, '1');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function applyBackendRoutePolicy(
  response: Response,
  policy: OriginRoutePolicy,
): Response {
  if (response.status === 101) return response;
  try {
    applyRoutePolicyResponseHeaders(response.headers, { policy });
    return response;
  } catch {
    const headers = new Headers(response.headers);
    applyRoutePolicyResponseHeaders(headers, { policy });
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function apiRoutePolicy(
  route: AnyApiRoute,
  requestUrl: URL,
): OriginRoutePolicy {
  return deriveApiOriginRoutePolicy({
    routeName: route.name,
    route,
    path: route.path,
    runtimeAuthorizationQuery: requestUrl.searchParams.has('authorization'),
  });
}

function apiResponsePolicyForStatus(
  route: AnyApiRoute,
  policy: OriginRoutePolicy,
  status: number,
): OriginRoutePolicy {
  if (status >= 200 && status < 300) return policy;
  return privateOriginRoutePolicy({
    kind: 'api',
    routeClass: 'api-private',
    taints: [
      {
        code: 'private-default',
        message: 'Non-success API responses are always private and no-store.',
        routeName: route.name,
        path: route.path,
      },
    ],
  });
}

function privateEventStreamRoutePolicy(
  route: AnyEventStreamRoute,
): OriginRoutePolicy {
  return deriveApiOriginRoutePolicy({
    routeName: route.name,
    route,
    path: route.path,
  });
}

function privateWebhookRoutePolicy(route: WebhookRoute): OriginRoutePolicy {
  return privateOriginRoutePolicy({
    kind: 'api',
    routeClass: 'api-private',
    taints: [
      {
        code: 'private-default',
        message: 'Webhook responses are always private and no-store.',
        routeName: route.name,
        path: route.path,
      },
    ],
  });
}

function isResponseResult(
  value: unknown,
): value is { type: 'Ok' | 'Err'; statusCode: number } {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (!('type' in value) || !('statusCode' in value)) {
    return false;
  }
  return (
    (value.type === 'Ok' || value.type === 'Err') &&
    typeof value.statusCode === 'number'
  );
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function omitExecutionContext(
  executionResult: Record<string, unknown>,
): Record<string, unknown> {
  const response: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(executionResult)) {
    if (key !== 'ctx') {
      response[key] = value;
    }
  }
  return response;
}

function splitRouteExecutionResult(
  route: AnyApiRoute,
  executionResult: unknown,
): {
  response: unknown;
  createdContext?: Record<string, unknown>;
} {
  if (!isObjectRecord(executionResult)) {
    return { response: executionResult };
  }

  const response = Object.hasOwn(executionResult, 'ctx')
    ? omitExecutionContext(executionResult)
    : executionResult;
  const createsContextCodec = route.createsContextCodec as
    Record<string, AnyContextCodec> | undefined;
  const executionContext = executionResult.ctx;

  if (!createsContextCodec || !isObjectRecord(executionContext)) {
    return { response };
  }

  const createdContext: Record<string, unknown> = {};
  for (const key of Object.keys(createsContextCodec)) {
    if (Object.hasOwn(executionContext, key)) {
      createdContext[key] = executionContext[key];
    }
  }

  return { response, createdContext };
}

// ============================================================================
// Types
// ============================================================================

/**
 * Compile-time assertion helper that validates a handler map's keys match route names.
 *
 * - Returns `unknown` when valid (so it doesn't affect the original type)
 * - Returns `never` when invalid, causing the containing type to error
 */
type AssertHandlerNamesMatch<
  T extends Record<string, { route: { name: string } }>,
> = string extends keyof T
  ? unknown
  : T extends { [K in keyof T]: { route: { name: K } } }
    ? unknown
    : never;

/**
 * Stream handler name assertion (uses .route.name like API handlers)
 */
type AssertStreamHandlerNamesMatch<
  T extends Record<string, { route: { name: string } }>,
> = string extends keyof T
  ? unknown
  : T extends { [K in keyof T]: { route: { name: K } } }
    ? unknown
    : never;

type AssertWebhookHandlerNamesMatch<
  T extends Record<string, { route: { name: string } }>,
> = string extends keyof T
  ? unknown
  : T extends { [K in keyof T]: { route: { name: K } } }
    ? unknown
    : never;

/**
 * Backend configuration
 *
 * IMPORTANT: Use explicit keys, NOT spread, to preserve type information:
 *
 * ✅ Good:
 * ```typescript
 * apiHandlers: {
 *   login: loginHandlerProvider(deps),
 *   logout: logoutHandlerProvider(deps),
 * }
 * ```
 *
 * ❌ Bad (loses type info):
 * ```typescript
 * apiHandlers: {
 *   ...loginHandlerProvider(deps),
 *   ...logoutHandlerProvider(deps),
 * }
 * ```
 */
export type BackendRunContextArgs = {
  request: Request;
  requestContext: RequestContext;
  route: AnyApiRoute | AnyEventStreamRoute | WebhookRoute;
  logger: RuntimeLogger;
};

export type BackendRunContextBuilder<TRun extends BackendHandlerRunContext> = (
  args: BackendRunContextArgs,
) => Promise<TRun> | TRun;

export type BackendConfig<
  TApiHandlers extends Record<string, AnyApiRouteHandler>,
  TStreamHandlers extends Record<string, AnyEventStreamHandler> = Record<
    string,
    never
  >,
  TRun extends BackendHandlerRunContext = BackendHandlerRunContext,
  TWebhookHandlers extends Record<string, WebhookHandler> = Record<
    string,
    never
  >,
> = {
  name?: string;
  /** Optional logger (if omitted, a default logger is created) */
  logger?: RuntimeLogger;
  /** Log level for the default logger (ignored when logger is provided) */
  logLevel?: RuntimeLogLevel;
  /** API handlers - use explicit keys (route name as key) */
  apiHandlers: TApiHandlers;
  /** EventStream handlers - use explicit keys (handler name as key) */
  streamHandlers?: TStreamHandlers;
  /** Webhook handlers - use explicit keys (handler name as key) */
  webhookHandlers?: TWebhookHandlers;
  /** Channel factory for EventStream routes */
  channelFactory?: EventStreamChannelFactory;
  /**
   * JWT config for secure: 'signed' context codecs.
   * Required if any route uses a codec with secure: 'signed'.
   */
  jwtConfig?: JwtConfig;
  /** Include thrown handler messages in 500 response bodies. Development only. */
  includeErrorCause?: boolean;
  /**
   * Optional bridge for host-specific per-request run context.
   * Runs after route context codecs are decoded and before body parsing.
   * The returned value is exposed to handlers as ctx.run.
   */
  buildHandlerRunContext?: BackendRunContextBuilder<TRun>;
} & AssertHandlerNamesMatch<TApiHandlers> &
  AssertStreamHandlerNamesMatch<TStreamHandlers> &
  AssertWebhookHandlerNamesMatch<TWebhookHandlers>;

/**
 * Backend instance - preserves literal keys from handler types
 */
export type Backend<
  TApiHandlers extends Record<string, AnyApiRouteHandler>,
  TStreamHandlers extends Record<string, AnyEventStreamHandler> = Record<
    string,
    never
  >,
  TRun extends BackendHandlerRunContext = BackendHandlerRunContext,
  TWebhookHandlers extends Record<string, WebhookHandler> = Record<
    string,
    never
  >,
> = {
  /**
   * @internal
   */
  readonly __brand: 'Backend';
  /** @internal */
  readonly _runContextType?: TRun;

  /**
   * HTTP request handler - for Bun.serve
   *
   * Matches the request path against registered handlers and executes.
   */
  fetch: (
    request: Request,
    execution?: RequestExecutionContext,
    routing?: BackendRequestRouting,
  ) => Promise<Response>;

  /**
   * Typed API handlers - use .execute(args, ctx) for direct calls
   */
  apiHandlers: TApiHandlers;

  /**
   * Typed stream handlers
   */
  streamHandlers: TStreamHandlers;

  /**
   * Typed webhook handlers
   */
  webhookHandlers: TWebhookHandlers;

  /**
   * List of registered API handler names
   */
  apiHandlerNames: (keyof TApiHandlers & string)[];

  /**
   * List of registered stream handler names
   */
  streamHandlerNames: (keyof TStreamHandlers & string)[];

  /**
   * List of registered webhook handler names
   */
  webhookHandlerNames: (keyof TWebhookHandlers & string)[];
};

/**
 * Any backend - for use when specific handler types don't matter
 * (e.g., in createRouter where we just need fetch())
 */
export type AnyBackend = {
  readonly __brand: 'Backend';
  fetch: (
    request: Request,
    execution?: RequestExecutionContext,
    routing?: BackendRequestRouting,
  ) => Promise<Response>;
  apiHandlers: Record<string, AnyApiRouteHandler>;
  streamHandlers: Record<string, AnyEventStreamHandler>;
  webhookHandlers: Record<string, WebhookHandler>;

  apiHandlerNames: string[];
  streamHandlerNames: string[];
  webhookHandlerNames: string[];
};

/**
 * Registered EventStream handler - for external APIs
 * (Internal implementation uses InternalEventStreamHttpHandler)
 */
export type RegisteredEventStreamHandler = {
  /** Route name */
  name: string;
  /** Route path */
  path: string;
  /** URLPattern for matching */
  urlPattern: URLPattern;
  /** Handle an HTTP request */
  handle: (
    request: Request,
    pathParams: Record<string, string>,
    channelFactory?: EventStreamChannelFactory,
  ) => Promise<Response>;
};

/**
 * Internal HTTP wrapper - created by backend for each API handler
 */
type InternalHttpHandler = {
  route: AnyApiRoute;
  urlPattern: URLPattern;
  handle: (
    request: Request,
    pathParams: Record<string, string>,
    execution?: RequestExecutionContext,
    routing?: BackendRequestRouting,
  ) => Promise<Response>;
};

async function buildDecodedHandlerContext(args: {
  readonly request: Request;
  readonly pathParams: Record<string, string>;
  readonly execution?: RequestExecutionContext;
  readonly route: BackendRunContextArgs['route'];
  readonly contextCodec: ContextCodecMap | undefined;
  readonly routeLogger: RuntimeLogger;
  readonly jwtConfig: JwtConfig | undefined;
  readonly buildHandlerRunContext:
    BackendRunContextBuilder<BackendHandlerRunContext> | undefined;
}): Promise<
  | Readonly<{ kind: 'decoded'; context: Record<string | symbol, unknown> }>
  | Readonly<{ kind: 'stale'; codecs: readonly string[] }>
> {
  const requestContext = buildRequestContext(
    args.request,
    args.pathParams,
    args.execution,
  );
  const handlerContext: Record<string | symbol, unknown> = {};
  const decodeWarningsByCodec: Record<string, ContextDecodeWarning[]> = {};
  const staleCodecs: string[] = [];
  // A sign-in replaces the credentials it creates: a stale one the request
  // holds is not exchanged first, it decodes as the default. Otherwise a
  // client holding an old cookie it cannot renew could never sign in again.
  const created =
    'signIn' in args.route &&
    args.route.signIn &&
    args.route.createsContextCodec
      ? Object.keys(args.route.createsContextCodec)
      : [];
  if (args.contextCodec) {
    for (const [key, codec] of Object.entries(args.contextCodec)) {
      const readResult = await readContextFromRequest(
        requestContext,
        codec,
        args.jwtConfig,
      );
      if (!readResult.success) {
        if (readResult.error === 'stale' && !created.includes(key))
          staleCodecs.push(codec.name);
        if (readResult.error !== 'not_found' && readResult.error !== 'stale') {
          args.routeLogger.warn('Context decode error', {
            contextKey: key,
            codec: codec.name,
            error: readResult.error,
            ...(readResult.error === 'parse_error'
              ? { message: readResult.message }
              : {}),
            ...(readResult.error === 'validation_error'
              ? { errors: readResult.errors }
              : {}),
            requestId: args.request.headers.get('X-Request-ID') ?? undefined,
          });
        }
        decodeWarningsByCodec[key] = [contextDecodeWarningForRead(readResult)];
        handlerContext[key] = codec.defaultValue;
      } else {
        handlerContext[key] = readResult.value;
      }
    }
  }
  // The handler never runs for a stale credential: running it as the default
  // (a visitor) and again after the client's exchange would act twice.
  if (staleCodecs.length > 0) return { kind: 'stale', codecs: staleCodecs };
  if (args.buildHandlerRunContext) {
    handlerContext.run = await args.buildHandlerRunContext({
      request: args.request,
      requestContext,
      route: args.route,
      logger: args.routeLogger,
    });
  }
  handlerContext[CONTEXT_DECODE_WARNINGS_SYMBOL] = decodeWarningsByCodec;
  return { kind: 'decoded', context: handlerContext };
}

/** Asks the client to exchange its stale credentials and retry the request. */
function staleContextResponse(codecs: readonly string[]): Response {
  const response = createBaseErrorResponse('Credential must be renewed', 401);
  response.headers.set(STALE_CONTEXT_HEADER, codecs.join(', '));
  return response;
}

/**
 * Internal HTTP wrapper - created by backend for each EventStream handler
 */
type InternalEventStreamHttpHandler = {
  route: AnyEventStreamRoute;
  urlPattern: URLPattern;
  handle: (
    request: Request,
    pathParams: Record<string, string>,
    channelFactory?: EventStreamChannelFactory,
    execution?: RequestExecutionContext,
  ) => Promise<Response>;
};

type InternalWebhookHttpHandler = {
  route: WebhookRoute;
  urlPattern: URLPattern;
  handle: (
    request: Request,
    pathParams: Record<string, string>,
    execution?: RequestExecutionContext,
  ) => Promise<Response>;
};

// ============================================================================
// Implementation
// ============================================================================

/**
 * Create internal HTTP wrapper for a handler
 *
 * Handles all HTTP concerns:
 * - Context codec reading from cookies/headers
 * - Body parsing (JSON/FormData)
 * - Context codec writing to cookies
 * - Response generation
 */
function createHttpWrapper(
  handler: AnyApiRouteHandler,
  logger: RuntimeLogger,
  jwtConfig?: JwtConfig,
  buildHandlerRunContext?: BackendRunContextBuilder<BackendHandlerRunContext>,
  includeErrorCause?: boolean,
): InternalHttpHandler {
  const route = handler.route;
  const urlPattern = new URLPattern({ pathname: route.path });
  const routeLogger = logger.child({
    component: 'api',
    route: route.name,
    method: route.method,
    path: route.path,
  });
  const createsContextCodec = route.createsContextCodec as
    Record<string, AnyContextCodec> | undefined;

  return {
    route,
    urlPattern,

    handle: async (
      request: Request,
      pathParams: Record<string, string>,
      execution?: RequestExecutionContext,
      routing?: BackendRequestRouting,
    ): Promise<Response> => {
      const requestContext = buildRequestContext(
        request,
        pathParams,
        execution,
      );
      const responseContext = createResponseContext();
      const requestUrl = new URL(request.url);
      const routePolicy = apiRoutePolicy(route, requestUrl);
      const apiErrorResponse = (
        message: string,
        status?: number,
        details?: unknown,
      ) =>
        applyBackendRoutePolicy(
          createBaseErrorResponse(message, status, details),
          privateOriginRoutePolicy({
            kind: 'api',
            routeClass: 'api-private',
            taints: [
              {
                code: 'private-default',
                message:
                  'API error responses are fail-safe private and no-store.',
                routeName: route.name,
                path: route.path,
              },
            ],
          }),
        );

      const decoded = await buildDecodedHandlerContext({
        request,
        pathParams,
        execution,
        route,
        contextCodec: route.contextCodec,
        routeLogger,
        jwtConfig,
        buildHandlerRunContext,
      });
      if (decoded.kind === 'stale')
        return applyBackendRoutePolicy(
          staleContextResponse(decoded.codecs),
          privateOriginRoutePolicy({
            kind: 'api',
            routeClass: 'api-private',
            taints: [
              {
                code: 'private-default',
                message: 'Credential renewal responses are private.',
                routeName: route.name,
                path: route.path,
              },
            ],
          }),
        );
      const handlerContext = decoded.context;

      // Parse body
      let body: unknown;
      let files: TypedFormData<FileInputDescription> | undefined;
      const routeFileInput = route.fileInput as
        FileInputDescription | undefined;

      if (route.method !== 'GET' && route.method !== 'HEAD') {
        const rawContentType = request.headers.get('Content-Type') ?? '';
        const contentType = getMimeTypeEssence(rawContentType);

        if (
          route.hasFileInput &&
          contentType === MimeType.MULTIPART_FORM_DATA
        ) {
          try {
            const parameterIndex = rawContentType.indexOf(';');
            const normalizedContentType =
              parameterIndex === -1
                ? contentType
                : `${contentType}${rawContentType.slice(parameterIndex)}`;
            if (normalizedContentType !== rawContentType) {
              request.headers.set('Content-Type', normalizedContentType);
            }
            const formData = await request.formData();

            if (routeFileInput) {
              const allowedFileFields = new Set(Object.keys(routeFileInput));
              for (const [fieldName, value] of formData.entries() as Iterable<
                [string, FormDataEntryValue]
              >) {
                if (
                  value instanceof File &&
                  fieldName !== '__body__' &&
                  !allowedFileFields.has(fieldName)
                ) {
                  return apiErrorResponse(
                    `Unexpected multipart file field ${fieldName}`,
                    400,
                  );
                }
              }

              const missingRequiredFileField = getMissingRequiredFileField(
                formData,
                routeFileInput,
              );
              if (missingRequiredFileField !== null) {
                return apiErrorResponse(
                  `Missing required file for multipart field ${missingRequiredFileField}`,
                  400,
                );
              }

              for (const [fieldName, rawFileDescription] of Object.entries(
                routeFileInput,
              )) {
                const fileDescription =
                  rawFileDescription as MultipartFileDescription;
                const fileData = formData.getAll(fieldName);
                if (fileData.length === 0) {
                  continue;
                }

                for (const value of fileData) {
                  if (!(value instanceof File)) {
                    return apiErrorResponse(
                      `Expected file value for multipart field ${fieldName}`,
                      400,
                    );
                  }
                  if (
                    resolveAllowedMimeType(
                      value.type,
                      fileDescription.allowableMimeTypes,
                    ) === undefined
                  ) {
                    return apiErrorResponse(
                      `Unsupported MIME type ${value.type} for multipart field ${fieldName}`,
                      400,
                    );
                  }
                }

                if (
                  fileDescription.maxCount === undefined &&
                  fileData.length > 1
                ) {
                  return apiErrorResponse(
                    `Too many files for multipart field ${fieldName}`,
                    400,
                  );
                }
                if (
                  fileDescription.maxCount !== undefined &&
                  fileData.length > fileDescription.maxCount
                ) {
                  return apiErrorResponse(
                    `Too many files for multipart field ${fieldName}`,
                    400,
                  );
                }
              }
              files = TypedFormData.fromFormData(formData, routeFileInput);
            }

            const bodyField = formData.get('__body__');
            if (bodyField !== null) {
              if (typeof bodyField !== 'string') {
                return apiErrorResponse(
                  'Expected string value for multipart field __body__',
                  400,
                );
              }
              body = JSON.parse(bodyField);
            }
          } catch (parseError) {
            routeLogger.warn('Failed to parse multipart form data', {
              requestId: request.headers.get('X-Request-ID') ?? undefined,
              err: parseError,
            });
            return apiErrorResponse('Failed to parse form data', 400, {
              cause:
                parseError instanceof Error
                  ? parseError.message
                  : String(parseError),
            });
          }
        } else if (contentType === MimeType.APPLICATION_JSON) {
          try {
            const text = await request.text();
            if (text) {
              body = JSON.parse(text);
            }
            if (routeFileInput) {
              if (hasRequiredFileInput(routeFileInput)) {
                return apiErrorResponse(
                  'Expected multipart/form-data request for file route',
                  400,
                );
              }
              files = new TypedFormData(routeFileInput);
            }
          } catch {
            routeLogger.warn('Failed to parse JSON body', {
              requestId: request.headers.get('X-Request-ID') ?? undefined,
              contentType,
            });
            return apiErrorResponse('Failed to parse JSON body', 400);
          }
        } else if (routeFileInput) {
          if (hasRequiredFileInput(routeFileInput)) {
            return apiErrorResponse(
              'Expected multipart/form-data request for file route',
              400,
            );
          }
          files = new TypedFormData(routeFileInput);
        }
      } else if (routeFileInput) {
        if (hasRequiredFileInput(routeFileInput)) {
          return apiErrorResponse(
            'Expected multipart/form-data request for file route',
            400,
          );
        }
        files = new TypedFormData(routeFileInput);
      }

      const decodedPathQuery = decodeQuery(
        await routeQueryEntries(requestUrl, route.contextCodec),
      );
      const pathParamsValidation = route.validatePathParams(pathParams);
      if (!pathParamsValidation.success) {
        return apiErrorResponse('Request validation failed', 400, {
          part: 'pathParams',
          errors: pathParamsValidation.errors,
        });
      }
      const pathQueryValidation = route.validatePathQuery(decodedPathQuery);
      if (!pathQueryValidation.success) {
        return apiErrorResponse('Request validation failed', 400, {
          part: 'pathQuery',
          errors: pathQueryValidation.errors,
        });
      }
      let bodyValidation = route.validateBody(body);
      if (!bodyValidation.success && body === undefined) {
        bodyValidation = route.validateBody({});
      }
      if (!bodyValidation.success) {
        return apiErrorResponse('Request validation failed', 400, {
          part: 'body',
          errors: bodyValidation.errors,
        });
      }

      const args = {
        pathParams: pathParamsValidation.data,
        pathQuery: pathQueryValidation.data,
        body: bodyValidation.data,
        files,
      };

      let handlerResult: unknown;
      try {
        handlerResult = await handler.execute(args, handlerContext);
      } catch (handlerError) {
        routeLogger.error('API handler threw', {
          requestId: request.headers.get('X-Request-ID') ?? undefined,
          err: handlerError,
        });
        return apiErrorResponse(
          'Internal server error',
          500,
          includeErrorCause
            ? {
                cause:
                  handlerError instanceof Error
                    ? handlerError.message
                    : String(handlerError),
              }
            : undefined,
        );
      }

      const { response, createdContext } = splitRouteExecutionResult(
        route,
        handlerResult,
      );

      if (createsContextCodec && createdContext) {
        for (const [key, codec] of Object.entries(createsContextCodec)) {
          if (Object.hasOwn(createdContext, key)) {
            await writeContextToResponse(
              responseContext,
              codec,
              createdContext[key],
              jwtConfig,
              // The public hostname keys cookieDomains; behind a trusted
              // proxy the request URL names the origin instead.
              { hostname: routing?.hostname ?? requestContext.url.hostname },
            );
          }
        }
      }

      const resultStatus = isResponseResult(response)
        ? response.statusCode
        : 200;
      const responseInit: ResponseInit = SerializableResult.isRedirectOkResult(
        response,
      )
        ? {
            status: resultStatus,
            headers: { Location: response.meta.location },
          }
        : { status: resultStatus };
      return applyBackendRoutePolicy(
        responseContext.toJsonResponse(response, responseInit),
        apiResponsePolicyForStatus(route, routePolicy, resultStatus),
      );
    },
  };
}

/**
 * Create internal HTTP wrapper for an EventStream handler
 *
 * Handles all HTTP concerns:
 * - Context codec reading from cookies/headers
 * - SSE response stream creation
 * - Event formatting and streaming
 */
function createEventStreamHttpWrapper(
  handler: AnyEventStreamHandler,
  logger: RuntimeLogger,
  jwtConfig?: JwtConfig,
  buildHandlerRunContext?: BackendRunContextBuilder<BackendHandlerRunContext>,
): InternalEventStreamHttpHandler {
  const route = handler.route;
  const urlPattern = new URLPattern({ pathname: route.path });
  const routeLogger = logger.child({
    component: 'event-stream',
    route: route.name,
    path: route.path,
  });

  return {
    route,
    urlPattern,

    handle: async (
      request: Request,
      pathParams: Record<string, string>,
      channelFactory?: EventStreamChannelFactory,
      execution?: RequestExecutionContext,
    ): Promise<Response> => {
      const requestContext = buildRequestContext(
        request,
        pathParams,
        execution,
      );
      const responseContext = createResponseContext();
      const routePolicy = privateEventStreamRoutePolicy(route);

      // 1. Build handler context from decoded codecs and backend run hook
      const ctx: Record<string, unknown> = {};
      const decodeWarningsByCodec: Record<string, ContextDecodeWarning[]> = {};

      if (route.contextCodec) {
        for (const [key, codec] of Object.entries(
          route.contextCodec as Record<string, AnyContextCodec>,
        )) {
          const readResult = await readContextFromRequest(
            requestContext,
            codec,
            jwtConfig,
          );

          if (!readResult.success) {
            if (readResult.error === 'stale')
              return applyBackendRoutePolicy(
                staleContextResponse([codec.name]),
                routePolicy,
              );
            if (readResult.error !== 'not_found') {
              routeLogger.warn('Context decode error', {
                contextKey: key,
                codec: codec.name,
                error: readResult.error,
                ...(readResult.error === 'parse_error'
                  ? { message: readResult.message }
                  : {}),
                ...(readResult.error === 'validation_error'
                  ? { errors: readResult.errors }
                  : {}),
                requestId: request.headers.get('X-Request-ID') ?? undefined,
              });
            }

            decodeWarningsByCodec[key] = [
              contextDecodeWarningForRead(readResult),
            ];
            ctx[key] = codec.defaultValue;
          } else {
            ctx[key] = readResult.value;
          }
        }
      }

      (ctx as Record<PropertyKey, unknown>)[CONTEXT_DECODE_WARNINGS_SYMBOL] =
        decodeWarningsByCodec;

      // The stream ends when the client goes (its request aborts, or it
      // cancels the body) or the handler finishes. The run context's
      // request carries a signal for either, so a handler waiting on its
      // `request.signal` stops waiting: the generator cannot be returned
      // while it awaits.
      const streamEnded = new AbortController();
      if (buildHandlerRunContext) {
        ctx.run = await buildHandlerRunContext({
          request: new Request(request, {
            signal: AbortSignal.any([request.signal, streamEnded.signal]),
          }),
          requestContext,
          route,
          logger: routeLogger,
        });
      }

      for (const value of Object.values(ctx)) {
        if (isResponseResult(value)) {
          return applyBackendRoutePolicy(
            responseContext.toJsonResponse(value, { status: value.statusCode }),
            routePolicy,
          );
        }
      }

      // Validate route-owned input before opening the stream or invoking the
      // generator. Only the exact codec transport channels are excluded.
      const requestUrl = new URL(request.url);
      const pathParamsValidation = route.validatePathParams(pathParams);
      if (!pathParamsValidation.success) {
        return applyBackendRoutePolicy(
          createBaseErrorResponse('Request validation failed', 400, {
            part: 'pathParams',
            errors: pathParamsValidation.errors,
          }),
          routePolicy,
        );
      }
      const pathQueryValidation = route.validatePathQuery(
        decodeQuery(await routeQueryEntries(requestUrl, route.contextCodec)),
      );
      if (!pathQueryValidation.success) {
        return applyBackendRoutePolicy(
          createBaseErrorResponse('Request validation failed', 400, {
            part: 'pathQuery',
            errors: pathQueryValidation.errors,
          }),
          routePolicy,
        );
      }

      const args = {
        pathParams: pathParamsValidation.data,
        pathQuery: pathQueryValidation.data,
      };

      // 4. Create SSE response stream
      // Matching the old working Express/api-base implementation
      const HEARTBEAT_INTERVAL = 5000; // 5 seconds

      let isStreamActive = true;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let cleanupStarted = false;
      // eslint-disable-next-line typescript/no-explicit-any -- Required for flexible context typing
      let generator: AsyncGenerator<any, any, unknown> | null = null;

      const cleanupStream = (reason: unknown) => {
        if (cleanupStarted) return;
        cleanupStarted = true;
        isStreamActive = false;
        streamEnded.abort(reason);
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (generator) {
          generator.return(undefined).catch((error) => {
            routeLogger.error('Error closing generator', {
              err: error,
              reason,
            });
          });
        }
      };

      const stream = new ReadableStream({
        async start(controller) {
          const abort = () => {
            routeLogger.debug('Request aborted by client');
            cleanupStream('request-aborted');
            try {
              controller.close();
            } catch {
              // Already closed
            }
          };
          request.signal.addEventListener('abort', abort, { once: true });
          if (request.signal.aborted) {
            abort();
            return;
          }
          const encoder = new TextEncoder();

          const write = (data: string) => {
            if (!isStreamActive) {
              routeLogger.debug('Attempted write to closed stream');
              return false;
            }
            try {
              controller.enqueue(encoder.encode(data));
              return true;
            } catch (error) {
              routeLogger.error('Write error', { err: error });
              return false;
            }
          };

          const connectionEvent = formatEventStreamEvent({
            type: 'connection',
            data: { status: 'connected' },
          });
          routeLogger.debug('Sending connection event');
          write(connectionEvent);

          heartbeatTimer = setInterval(() => {
            if (isStreamActive) {
              const heartbeatEvent = formatEventStreamEvent({
                type: 'heartbeat',
                data: { timestamp: Date.now() },
              });
              routeLogger.trace('Sending heartbeat');
              write(heartbeatEvent);
            }
          }, HEARTBEAT_INTERVAL);

          try {
            generator = handler.execute(args, ctx, channelFactory);
            if (!isStreamActive) {
              return;
            }

            routeLogger.debug('Starting handler generator');

            let result = await generator.next();
            routeLogger.debug('First generator.next() returned', {
              done: result.done,
              hasValue: result.value !== undefined,
            });

            while (!result.done && isStreamActive) {
              const event =
                result.value as EventStreamYieldedEvent<EventStreamEventTypes>;

              const formatted = formatEventStreamEvent({
                type: String(event.event),
                data: event.data,
              });
              const legacyFormatted = `data: ${JSON.stringify({
                event: event.event,
                data: event.data,
              })}\n\n`;

              routeLogger.trace('Sending business event', {
                eventType: event.event,
              });

              if (!write(formatted) || !write(legacyFormatted)) {
                routeLogger.debug('Write failed, breaking loop');
                break;
              }

              routeLogger.trace('Waiting for next generator value');
              result = await generator.next();
              routeLogger.trace('generator.next() returned', {
                done: result.done,
                hasValue: result.value !== undefined,
              });
            }

            if (result.done) {
              const completionResult = result.value as Result<unknown, unknown>;
              routeLogger.debug('Generator completed', {
                isOk: completionResult?.isOk,
              });

              if (completionResult?.isOk) {
                const completeEvent = formatEventStreamEvent({
                  type: '__complete',
                  data: completionResult,
                });
                write(completeEvent);
              } else if (completionResult) {
                const errorEvent = formatEventStreamEvent({
                  type: '__error',
                  data: completionResult,
                });
                write(errorEvent);
              }
            }
          } catch (error) {
            routeLogger.error('EventStream handler error', { err: error });

            const errorEvent = formatEventStreamEvent({
              type: '__error',
              data: {
                type: 'Err',
                error: {
                  code: 'HANDLER_ERROR',
                  message:
                    error instanceof Error ? error.message : String(error),
                },
              },
            });
            write(errorEvent);
          } finally {
            routeLogger.debug('Cleaning up');
            cleanupStream('stream-finally');
            request.signal.removeEventListener('abort', abort);
            try {
              controller.close();
            } catch {
              // Already closed
            }
          }
        },

        cancel(reason) {
          routeLogger.debug('Stream cancelled by client', { reason });
          cleanupStream(reason);
        },
      });

      const response = new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Cache-Control',
        },
      });
      return applyBackendRoutePolicy(response, routePolicy);
    },
  };
}

/** The body as text, or `undefined` once it passes `maximumBytes`. */
async function readBoundedText(
  request: Request,
  maximumBytes: number,
): Promise<string | undefined> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    length += chunk.value.byteLength;
    if (length > maximumBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(chunk.value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

function createWebhookHttpWrapper(
  handler: WebhookHandler,
  logger: RuntimeLogger,
  buildHandlerRunContext?: BackendRunContextBuilder<BackendHandlerRunContext>,
): InternalWebhookHttpHandler {
  const route = handler.route;
  const urlPattern = new URLPattern({ pathname: route.path });
  const routeLogger = logger.child({
    component: 'webhook',
    route: route.name,
    method: route.method,
    path: route.path,
  });

  return {
    route,
    urlPattern,
    handle: async (
      request: Request,
      pathParams: Record<string, string>,
      execution?: RequestExecutionContext,
    ): Promise<Response> => {
      const requestContext = buildRequestContext(
        request,
        pathParams,
        execution,
      );
      const ctx: WebhookHandlerContext = {};
      const routePolicy = privateWebhookRoutePolicy(route);

      if (buildHandlerRunContext) {
        ctx.run = await buildHandlerRunContext({
          request,
          requestContext,
          route,
          logger: routeLogger,
        });
      }

      const url = new URL(request.url);
      const pathQuery = decodeQuery(Object.fromEntries(url.searchParams));
      const bodyText =
        handler.maxBodyBytes === undefined
          ? await request.text()
          : await readBoundedText(request, handler.maxBodyBytes);
      if (bodyText === undefined)
        return applyBackendRoutePolicy(
          new Response('Payload too large', { status: 413 }),
          routePolicy,
        );

      const response = await handler.handler(
        {
          body: bodyText,
          headers: request.headers,
          pathParams,
          pathQuery,
        },
        ctx,
      );
      return applyBackendRoutePolicy(response, routePolicy);
    },
  };
}

/**
 * Create a backend from handler providers
 *
 * Returns a typed backend where apiHandlers preserve their execute() method.
 *
 * @example
 * ```typescript
 * const backend = createBackend({
 *   apiHandlers: {
 *     login: loginHandlerProvider(deps),
 *     listBoards: listBoardsHandlerProvider(deps),
 *   },
 *   streamHandlers: {
 *     boardUpdates: boardUpdatesHandler(deps),
 *   },
 *   channelFactory,
 * });
 *
 * // HTTP handling
 * const response = await backend.fetch(request);
 *
 * // Direct calls
 * const result = await backend.apiHandlers.login.execute(args, ctx);
 * ```
 */
export function createBackend<
  TApiHandlers extends Record<string, AnyApiRouteHandler>,
  TStreamHandlers extends Record<string, AnyEventStreamHandler> = Record<
    string,
    never
  >,
  TRun extends BackendHandlerRunContext = BackendHandlerRunContext,
  TWebhookHandlers extends Record<string, WebhookHandler> = Record<
    string,
    never
  >,
>(
  config: BackendConfig<TApiHandlers, TStreamHandlers, TRun, TWebhookHandlers>,
): Backend<TApiHandlers, TStreamHandlers, TRun, TWebhookHandlers> {
  const {
    apiHandlers,
    buildHandlerRunContext,
    channelFactory,
    includeErrorCause,
    jwtConfig,
  } = config;
  const streamHandlers = (config.streamHandlers ?? {}) as TStreamHandlers;
  const webhookHandlers = (config.webhookHandlers ?? {}) as TWebhookHandlers;
  const backendName = config.name ?? 'Backend';
  const logger =
    config.logger?.child({
      component: 'router-runtime-backend',
      backend: backendName,
    }) ??
    createRuntimeLogger(
      backendName,
      {
        component: 'router-runtime-backend',
        backend: backendName,
      },
      config.logLevel ?? 'warn',
    );

  logger.info('Creating backend', {
    apiHandlerNames: Object.keys(apiHandlers),
    streamHandlerNames: Object.keys(streamHandlers),
    webhookHandlerNames: Object.keys(webhookHandlers),
  });

  const httpWrappers: InternalHttpHandler[] = Object.values(apiHandlers).map(
    (handler) =>
      createHttpWrapper(
        handler as AnyApiRouteHandler,
        logger,
        jwtConfig,
        buildHandlerRunContext,
        includeErrorCause,
      ),
  );
  // Create internal HTTP wrappers for EventStream handlers
  const streamWrappers: InternalEventStreamHttpHandler[] = Object.values(
    streamHandlers,
  ).map((handler) =>
    createEventStreamHttpWrapper(
      handler as AnyEventStreamHandler,
      logger,
      jwtConfig,
      buildHandlerRunContext,
    ),
  );

  const webhookWrappers: InternalWebhookHttpHandler[] = Object.values(
    webhookHandlers,
  ).map((handler) =>
    createWebhookHttpWrapper(
      handler as WebhookHandler,
      logger,
      buildHandlerRunContext,
    ),
  );

  type RouteMatch<TWrapper> =
    | { type: 'matched'; wrapper: TWrapper; params: Record<string, string> }
    | { type: 'malformed-path-parameter' }
    | { type: 'no-match' };

  type PathParameterDecodeResult =
    { type: 'decoded'; params: Record<string, string> } | { type: 'malformed' };

  function decodePathParameterGroups(
    groups: Record<string, string | undefined> | undefined,
  ): PathParameterDecodeResult {
    const params: Record<string, string> = {};

    for (const [name, value] of Object.entries(groups ?? {})) {
      if (value === undefined) continue;

      try {
        params[name] = decodeURIComponent(value);
      } catch {
        return { type: 'malformed' };
      }
    }

    return { type: 'decoded', params };
  }

  function malformedPathParameterResponse(): Response {
    return markBackendRouteMatched(
      applyBackendRoutePolicy(
        createBaseErrorResponse('Bad request', 400),
        privateOriginRoutePolicy({
          kind: 'api',
          routeClass: 'api-private',
          taints: [
            {
              code: 'private-default',
              message:
                'Malformed path parameter responses are private and no-store.',
            },
          ],
        }),
      ),
    );
  }

  /**
   * Match a request to an API handler
   */
  function matchApiHandler(request: Request): RouteMatch<InternalHttpHandler> {
    const url = new URL(request.url);

    for (const wrapper of httpWrappers) {
      // Check method first (fast)
      if (wrapper.route.method !== request.method) continue;

      // Then check path
      const match = wrapper.urlPattern.exec(url.pathname, url.origin);
      if (match) {
        const decodedParams = decodePathParameterGroups(match.pathname.groups);
        if (decodedParams.type === 'malformed') {
          return { type: 'malformed-path-parameter' };
        }

        return {
          type: 'matched',
          wrapper,
          params: decodedParams.params,
        };
      }
    }

    return { type: 'no-match' };
  }

  /**
   * Match a request to an EventStream handler
   */
  function matchStreamHandler(
    request: Request,
  ): RouteMatch<InternalEventStreamHttpHandler> {
    // EventStream requests are GET with Accept: text/event-stream
    if (request.method !== 'GET') return { type: 'no-match' };
    const accept = request.headers.get('Accept') ?? '';
    if (!accept.includes('text/event-stream')) return { type: 'no-match' };

    const url = new URL(request.url);

    for (const wrapper of streamWrappers) {
      const match = wrapper.urlPattern.exec(url.pathname, url.origin);
      if (match) {
        const decodedParams = decodePathParameterGroups(match.pathname.groups);
        if (decodedParams.type === 'malformed') {
          return { type: 'malformed-path-parameter' };
        }

        return {
          type: 'matched',
          wrapper,
          params: decodedParams.params,
        };
      }
    }

    return { type: 'no-match' };
  }

  function matchWebhookHandler(
    request: Request,
  ): RouteMatch<InternalWebhookHttpHandler> {
    const url = new URL(request.url);

    for (const wrapper of webhookWrappers) {
      if (wrapper.route.method !== request.method) continue;

      const match = wrapper.urlPattern.exec(url.pathname, url.origin);
      if (match) {
        const decodedParams = decodePathParameterGroups(match.pathname.groups);
        if (decodedParams.type === 'malformed') {
          return { type: 'malformed-path-parameter' };
        }

        return {
          type: 'matched',
          wrapper,
          params: decodedParams.params,
        };
      }
    }

    return { type: 'no-match' };
  }

  return {
    __brand: 'Backend' as const,
    apiHandlerNames: Object.keys(apiHandlers) as (keyof TApiHandlers &
      string)[],
    streamHandlerNames: Object.keys(streamHandlers) as (keyof TStreamHandlers &
      string)[],
    webhookHandlerNames: Object.keys(
      webhookHandlers,
    ) as (keyof TWebhookHandlers & string)[],

    // Original handlers - preserved from input
    apiHandlers,
    streamHandlers: streamHandlers as TStreamHandlers,
    webhookHandlers: webhookHandlers as TWebhookHandlers,

    fetch: async (
      request: Request,
      execution?: RequestExecutionContext,
      routing?: BackendRequestRouting,
    ): Promise<Response> => {
      // Try EventStream handlers first (more specific Accept header)
      const streamMatch = matchStreamHandler(request);
      switch (streamMatch.type) {
        case 'matched': {
          const response = await streamMatch.wrapper.handle(
            request,
            streamMatch.params,
            channelFactory,
            execution,
          );
          return markBackendRouteMatched(response);
        }
        case 'malformed-path-parameter':
          return malformedPathParameterResponse();
        case 'no-match':
          break;
      }

      // Try webhook handlers before API body parsing
      const webhookMatch = matchWebhookHandler(request);
      switch (webhookMatch.type) {
        case 'matched': {
          const response = await webhookMatch.wrapper.handle(
            request,
            webhookMatch.params,
            execution,
          );
          return markBackendRouteMatched(response);
        }
        case 'malformed-path-parameter':
          return malformedPathParameterResponse();
        case 'no-match':
          break;
      }

      // Try API handlers
      const apiMatch = matchApiHandler(request);
      switch (apiMatch.type) {
        case 'matched': {
          const response = await apiMatch.wrapper.handle(
            request,
            apiMatch.params,
            execution,
            routing,
          );
          return markBackendRouteMatched(response);
        }
        case 'malformed-path-parameter':
          return malformedPathParameterResponse();
        case 'no-match':
          break;
      }

      // No match - 404
      return applyBackendRoutePolicy(
        new Response(JSON.stringify({ error: 'Not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
        privateOriginRoutePolicy({
          kind: 'api',
          routeClass: 'api-private',
          taints: [
            {
              code: 'private-default',
              message: 'Unmatched backend responses are private and no-store.',
            },
          ],
        }),
      );
    },
  };
}

// ============================================================================
// Re-export for convenience
// ============================================================================

export { buildRequestContext };
