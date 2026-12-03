import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import {
  type AnyApiRoute,
  type ApiExecutionResult,
  type HandlerResult,
  type RouteCreatesContextCodecMap,
  type RouteClientContextType,
  type RouteResponse,
  createAPIRoute,
  defineRouteSchema,
  type RouteHandlerArgs,
} from './api-route';
import type {
  ApiRouteExecuteContext,
  ApiRouteHandler,
  ApiRouteHandlerContext,
  ClientTransportFailure,
} from './api-route-handler';
import type {
  ApplicationApiRouteHandler,
  ApplicationApiRouteImplementations,
  ApplicationRouteContextInput,
} from './app-route';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
} from './event-stream-route';
import { SerializableResult } from './result';

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

type AuthContext = { readonly subject: string };
type DeviceContext = { readonly deviceId: string };
type RouteOk = { readonly ok: true; readonly id: string };
type RouteError = { readonly type: 'RouteError'; readonly reason: string };

const emptyRecord: Record<string, never> = {};
const okResponse = SerializableResult.toOkWithMetadata(
  { ok: true, id: 'ok-1' } satisfies RouteOk,
  StatusCode.OK,
  { source: 'route' as const },
);
const errResponse = SerializableResult.toErr(
  { type: 'RouteError', reason: 'nope' } satisfies RouteError,
  StatusCode.BAD_REQUEST,
);

type TestRouteResponse = typeof okResponse | typeof errResponse;

const routeSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  TestRouteResponse
>({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  body: () => okValidation(undefined),
  response: (input) => okValidation(input as TestRouteResponse),
});

const authCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  defaultValue: { subject: 'visitor' } satisfies AuthContext,
  schema: defineContextSchema<AuthContext>({
    dataValidator: (input) => okValidation(input as AuthContext),
  }),
});

const deviceCodec = createContextCodec({
  name: 'device',
  scope: 'device',
  defaultValue: { deviceId: 'device-1' } satisfies DeviceContext,
  schema: defineContextSchema<DeviceContext>({
    dataValidator: (input) => okValidation(input as DeviceContext),
  }),
});
const signedAuthCodec = createContextCodec({
  name: 'signedauth',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (value) => ({ kind: 'principal', value }),
    subject: (credential) => credential.value.subject,
    lifetimeSeconds: () => 3600,
    envelope: () => ({ contextType: 'SIGNED_AUTH', session: 'SIGNED_AUTH' }),
  },
  defaultValue: { subject: 'signed-visitor' } satisfies AuthContext,
  schema: defineContextSchema<AuthContext>({
    dataValidator: (input) => okValidation(input as AuthContext),
  }),
});

const codecFreeRoute = createAPIRoute({
  name: 'CodecFreeExecutionResult',
  method: HttpMethod.GET,
  path: '/api/typecheck/codec-free',
  schema: routeSchema,
});

const contextRoute = createAPIRoute({
  name: 'ContextExecutionResult',
  method: HttpMethod.GET,
  path: '/api/typecheck/context',
  schema: routeSchema,
  contextCodec: { auth: authCodec, signedauth: signedAuthCodec },
  createsContextCodec: { auth: authCodec, device: deviceCodec },
});
declare const clientContext: RouteClientContextType<typeof contextRoute>;
const clientAuth: AuthContext = clientContext.auth;
void clientAuth;
// @ts-expect-error signed codecs are transport-owned and never client-supplied
const clientSignedAuth: AuthContext = clientContext.signedauth;
void clientSignedAuth;

declare const applicationContext: ApplicationRouteContextInput<
  typeof contextRoute
>;
const applicationAuth: AuthContext = applicationContext.auth;
void applicationAuth;
// @ts-expect-error signed codecs are transport-owned and never client-supplied
const applicationSignedAuth: AuthContext = applicationContext.signedauth;
void applicationSignedAuth;

function narrowCodecFreeResult(
  result: ApiExecutionResult<typeof codecFreeRoute>,
) {
  if (result.type === 'Ok') {
    const value: RouteOk = result.value;
    void value;
    // @ts-expect-error Ok branch does not expose an error payload
    void result.error;
  } else {
    const error: RouteError = result.error;
    void error;
    // @ts-expect-error Err branch does not expose a value payload
    void result.value;
  }
  // @ts-expect-error codec-free execution results do not expose framework ctx
  void result.ctx;
}

function narrowCreatedContextResult(
  result: ApiExecutionResult<typeof contextRoute>,
) {
  if (result.type === 'Ok') {
    const value: RouteOk = result.value;
    const status: StatusCode.OK = result.statusCode;
    const meta: { readonly source: 'route' } | undefined = result.meta;
    const subject: string | undefined = result.ctx?.auth?.subject;
    const deviceId: string | undefined = result.ctx?.device?.deviceId;
    void [value, status, meta, subject, deviceId];
    // @ts-expect-error undeclared context keys are not available
    void result.ctx.missing;
  } else {
    const error: RouteError = result.error;
    const status: StatusCode.BAD_REQUEST = result.statusCode;
    void [error, status];
    // @ts-expect-error error arms do not expose created context
    void result.ctx;
    // @ts-expect-error Err branch does not expose a value payload
    void result.value;
  }
}

type ContextHandlerResult = HandlerResult<
  RouteResponse<typeof contextRoute>,
  RouteCreatesContextCodecMap<typeof contextRoute>
>;

const completeCreatedContextResult: ContextHandlerResult = {
  ...okResponse,
  ctx: {
    auth: { subject: 'created-subject' },
    device: { deviceId: 'created-device' },
  },
};
void completeCreatedContextResult;

const omittedCreatedContextResult: ContextHandlerResult = okResponse;
void omittedCreatedContextResult;

const missingCreatedContextKey: ContextHandlerResult = {
  ...okResponse,
  // @ts-expect-error a present created context must include every declared key
  ctx: { auth: { subject: 'created-subject' } },
};
void missingCreatedContextKey;

const mismatchedCreatedContextValue: ContextHandlerResult = {
  ...okResponse,
  ctx: {
    // @ts-expect-error each created context key must carry its codec's value type
    auth: { deviceId: 'wrong-value-shape' },
    device: { deviceId: 'created-device' },
  },
};
void mismatchedCreatedContextValue;

const topLevelCtxResponse = SerializableResult.toOk(
  {
    ok: true,
  },
  StatusCode.OK,
) as typeof okResponse & { readonly ctx: { readonly leaked: true } };
const topLevelCtxSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof topLevelCtxResponse
>({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  body: () => okValidation(undefined),
  response: () => okValidation(topLevelCtxResponse),
});

// @ts-expect-error route response members cannot reserve top-level framework ctx
createAPIRoute({
  name: 'TopLevelCtxRejected',
  method: HttpMethod.GET,
  path: '/api/typecheck/top-level-ctx',
  schema: topLevelCtxSchema,
});

const domainTransportErrorResponse = SerializableResult.toErr(
  { type: 'TransportError', message: 'domain collision' },
  StatusCode.BAD_REQUEST,
);
const domainTransportErrorSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof domainTransportErrorResponse
>({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  body: () => okValidation(undefined),
  response: () => okValidation(domainTransportErrorResponse),
});

createAPIRoute({
  name: 'DomainTransportErrorAllowed',
  method: HttpMethod.GET,
  path: '/api/typecheck/domain-transport-error',
  schema: domainTransportErrorSchema,
});

const frameworkOriginCollisionResponse = {
  ...domainTransportErrorResponse,
  origin: 'client-transport' as const,
};
const frameworkOriginCollisionSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof frameworkOriginCollisionResponse
>({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  body: () => okValidation(undefined),
  response: () => okValidation(frameworkOriginCollisionResponse),
});

// @ts-expect-error route responses cannot reserve the client transport origin
createAPIRoute({
  name: 'FrameworkOriginCollisionRejected',
  method: HttpMethod.GET,
  path: '/api/typecheck/framework-origin-collision',
  schema: frameworkOriginCollisionSchema,
});

// @ts-expect-error API contextCodec cannot declare reserved run key
createAPIRoute({
  name: 'RunReadContextRejected',
  method: HttpMethod.GET,
  path: '/api/typecheck/run-read',
  schema: routeSchema,
  contextCodec: { run: authCodec },
});

// @ts-expect-error API createsContextCodec cannot declare reserved run key
createAPIRoute({
  name: 'RunCreatedContextRejected',
  method: HttpMethod.POST,
  path: '/api/typecheck/run-create',
  schema: routeSchema,
  createsContextCodec: { run: authCodec },
});

const unionApiContextCodec:
  { readonly auth: typeof authCodec } | { readonly run: typeof authCodec } =
  Math.random() > 0.5 ? { auth: authCodec } : { run: authCodec };
createAPIRoute({
  name: 'UnionRunReadContextRejected',
  method: HttpMethod.GET,
  path: '/api/typecheck/union-run-read',
  schema: routeSchema,
  contextCodec: unionApiContextCodec,
});

const unionApiCreatesContextCodec:
  { readonly auth: typeof authCodec } | { readonly run: typeof authCodec } =
  Math.random() > 0.5 ? { auth: authCodec } : { run: authCodec };
createAPIRoute({
  name: 'UnionRunCreateContextRejected',
  method: HttpMethod.GET,
  path: '/api/typecheck/union-run-create',
  schema: routeSchema,
  createsContextCodec: unionApiCreatesContextCodec,
});

const streamSchema = defineEventStreamSchema<
  Record<string, never>,
  Record<string, never>,
  {
    readonly progress: { readonly done: boolean };
    readonly connection: { status: 'connected'; timestamp?: number };
    readonly disconnect: { reason?: string; timestamp?: number };
    readonly heartbeat: { timestamp: number };
    readonly error: { message: string; code?: string; details?: unknown };
  },
  { readonly complete: true },
  { readonly type: 'StreamError' }
>({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  eventTypes: (input) =>
    okValidation(
      input as Partial<{ readonly progress: { readonly done: boolean } }>,
    ),
  completionData: () => okValidation({ complete: true }),
  completionError: () => okValidation({ type: 'StreamError' }),
});

// @ts-expect-error event-stream contextCodec cannot declare reserved run key
createEventStreamRoute({
  name: 'RunStreamContextRejected',
  path: '/api/typecheck/run-stream',
  schema: streamSchema,
  contextCodec: { run: authCodec },
});

const unionStreamContextCodec:
  { readonly auth: typeof authCodec } | { readonly run: typeof authCodec } =
  Math.random() > 0.5 ? { auth: authCodec } : { run: authCodec };
createEventStreamRoute({
  name: 'UnionRunStreamContextRejected',
  path: '/api/typecheck/union-run-stream',
  schema: streamSchema,
  contextCodec: unionStreamContextCodec,
});

type RunContext = { readonly requestId: string };
declare const serverHandlerWithRun: ApiRouteHandler<
  typeof contextRoute,
  ApiRouteExecuteContext<typeof contextRoute, RunContext>,
  ApiRouteHandlerContext<typeof contextRoute, RunContext>
>;

const ssrWrappedApplicationHandler: ApplicationApiRouteHandler<
  typeof contextRoute
> = {
  route: contextRoute,
  execute: (args, ctx) =>
    serverHandlerWithRun.execute(
      args as RouteHandlerArgs<typeof contextRoute>,
      {
        ...(ctx as ApiRouteExecuteContext<typeof contextRoute>),
        run: { requestId: 'request-1' },
      },
    ),
};
void ssrWrappedApplicationHandler;

declare const codecFreeHandler: ApplicationApiRouteHandler<
  typeof codecFreeRoute
>;
declare const contextHandler: ApplicationApiRouteHandler<typeof contextRoute>;
const validApplicationMap: ApplicationApiRouteImplementations<{
  readonly context: typeof contextRoute;
}> = { context: contextHandler };
void validApplicationMap;

const wrongRouteApplicationMap: ApplicationApiRouteImplementations<{
  readonly context: typeof contextRoute;
}> = {
  // @ts-expect-error map keys must be paired with their exact route handler
  context: codecFreeHandler,
};
void wrongRouteApplicationMap;

type ExhaustiveError =
  ApiExecutionResult<typeof codecFreeRoute> | ClientTransportFailure;

function handleRouteErrors(result: ExhaustiveError): string {
  if (result.type === 'Ok') return result.value.id;

  switch (result.error.type) {
    case 'RouteError':
      return result.error.reason;
    case 'TransportError':
      return result.error.message;
    case 'ParseError':
      return result.error.message;
    case 'ValidationError':
      return String(result.error.errors.length);
    default:
      return assertNever(result.error);
  }
}

void narrowCodecFreeResult;
void narrowCreatedContextResult;
void handleRouteErrors;
void (undefined as unknown as RouteHandlerArgs<AnyApiRoute>);
