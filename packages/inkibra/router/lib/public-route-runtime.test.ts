import { describe, expect, mock, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import {
  type AnyApiRoute,
  type ClientApiExecutionResult,
  createAPIRoute,
  createPublicAPIRoute,
  defineRouteSchema,
  isPublicApiRoute,
} from './api-route';
import type { ApplicationApiRouteHandler } from './app-route';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import {
  createGuardedPublicSsrImplementations,
  filterPublicLoaderApi,
  PublicSsrExecutionError,
} from './public-route-runtime';
import type { ApiImplementationsMap } from './query-runtime';
import { SerializableResult } from './result';

type AuthContext = { subject: string };

type RouteHandler = ApiImplementationsMap[string];
/**
 * Guard tests dispatch deliberately malformed args/ctx to prove the runtime
 * rejects them before reading either; raw params are the truthful type here.
 */
type RawDispatchHandler = {
  route: RouteHandler['route'];
  execute: (args: unknown, ctx: unknown) => Promise<unknown>;
};

const okResponse = SerializableResult.toOk(
  { ok: true as const },
  StatusCode.OK,
);

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

const authCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (data) => ({ kind: 'principal', value: data }) as const,
    subject: (credential) => credential.value.subject,
    lifetimeSeconds: (_credential, runtime) => runtime.principalValiditySeconds,
    envelope: (credential) => ({
      contextType: 'AUTH',
      session: credential.value.subject,
    }),
  },
  defaultValue: { subject: 'visitor' },
  schema: defineContextSchema<AuthContext>({
    dataValidator(input) {
      if (
        typeof input === 'object' &&
        input !== null &&
        'subject' in input &&
        typeof input.subject === 'string'
      ) {
        return okValidation({ subject: input.subject });
      }
      return { success: false, errors: [], data: input };
    },
  }),
});

const responseSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof okResponse
>({
  pathParams: () => okValidation({}),
  pathQuery: () => okValidation({}),
  body: () => okValidation(undefined),
  response: (input) => okValidation(input as typeof okResponse),
});

const publicStatusRoute = createPublicAPIRoute({
  name: 'PublicStatus',
  method: HttpMethod.GET,
  path: '/api/public-status',
  schema: responseSchema,
});

const contextualSessionRoute = createAPIRoute({
  name: 'NeedsAuth',
  method: HttpMethod.GET,
  path: '/api/needs-auth',
  schema: responseSchema,
  contextCodec: { auth: authCodec },
});

const codecFreePrivateRoute = createAPIRoute({
  name: 'CodecFreePrivate',
  method: HttpMethod.GET,
  path: '/api/private-codec-free',
  schema: responseSchema,
});

const wellKnownPublicApiRouteSymbol = Symbol.for(
  'inkibra.router.publicApiRoute',
);

function decorateWithWellKnownPublicApiRouteSymbol<TRoute extends AnyApiRoute>(
  route: TRoute,
): TRoute {
  Object.defineProperty(route, wellKnownPublicApiRouteSymbol, {
    value: true,
    enumerable: false,
  });
  return route;
}

const forgedContextualSessionRoute = decorateWithWellKnownPublicApiRouteSymbol(
  contextualSessionRoute,
);
const forgedCodecFreePrivateRoute = decorateWithWellKnownPublicApiRouteSymbol(
  codecFreePrivateRoute,
);

const undeclaredGlobalRoute = createPublicAPIRoute({
  name: 'UndeclaredGlobal',
  method: HttpMethod.GET,
  path: '/api/undeclared-global',
  schema: responseSchema,
});

type TestRoute =
  | typeof publicStatusRoute
  | typeof contextualSessionRoute
  | typeof codecFreePrivateRoute
  | typeof undeclaredGlobalRoute;

function createHandler<TRoute extends TestRoute>(
  route: TRoute,
  response: ClientApiExecutionResult<TRoute>,
) {
  const execute: ApplicationApiRouteHandler<TRoute>['execute'] = mock(
    async (_args, _ctx) => response,
  );
  return { route, execute } satisfies ApplicationApiRouteHandler<TRoute>;
}

function expectRouteHandler(value: unknown): RawDispatchHandler {
  expect(value).toBeDefined();
  expect(typeof value).toBe('object');
  expect(value).not.toBeNull();
  expect('execute' in (value as object)).toBe(true);
  const handler = value as { route?: unknown; execute?: unknown };
  expect(typeof handler.execute).toBe('function');
  return handler as RawDispatchHandler;
}

async function expectPublicSsrRejection(
  handler: RawDispatchHandler,
  expected: { routeName: string; reason: 'contextual' | 'unbranded' },
) {
  try {
    await handler.execute({ attempted: true }, { auth: null });
    throw new Error('guarded handler unexpectedly dispatched');
  } catch (error) {
    expect(error).toBeInstanceOf(PublicSsrExecutionError);
    expect(error).toMatchObject({
      name: 'PublicSsrExecutionError',
      message: `Public SSR cannot execute ${expected.reason} API route "${expected.routeName}" before hydration`,
    });
  }
}

describe('public route runtime helpers', () => {
  test('public loader filter exposes only declared branded-public implementations', () => {
    const publicHandler = createHandler(publicStatusRoute, okResponse);
    const contextualHandler = createHandler(
      forgedContextualSessionRoute,
      okResponse,
    );
    const codecFreeHandler = createHandler(
      forgedCodecFreePrivateRoute,
      okResponse,
    );
    const undeclaredHandler = createHandler(undeclaredGlobalRoute, okResponse);

    expect(
      Object.getOwnPropertySymbols(forgedContextualSessionRoute),
    ).toContain(wellKnownPublicApiRouteSymbol);
    expect(Object.getOwnPropertySymbols(forgedCodecFreePrivateRoute)).toContain(
      wellKnownPublicApiRouteSymbol,
    );
    expect(isPublicApiRoute(forgedContextualSessionRoute)).toBe(false);
    expect(isPublicApiRoute(forgedCodecFreePrivateRoute)).toBe(false);

    const filtered = filterPublicLoaderApi(
      {
        publicStatus: publicStatusRoute,
        contextualSession: forgedContextualSessionRoute,
        codecFreePrivate: forgedCodecFreePrivateRoute,
      },
      {
        publicStatus: publicHandler,
        contextualSession: contextualHandler,
        codecFreePrivate: codecFreeHandler,
        undeclaredGlobal: undeclaredHandler,
      },
    );

    expect(Object.keys(filtered)).toEqual(['publicStatus']);
    expect(filtered.publicStatus).toBe(publicHandler);
    expect(filtered).not.toHaveProperty('contextualSession');
    expect(filtered).not.toHaveProperty('codecFreePrivate');
    expect(filtered).not.toHaveProperty('undeclaredGlobal');
  });

  test('public SSR guard preserves declared bindings but rejects private handlers before dispatch', async () => {
    const publicHandler = createHandler(publicStatusRoute, okResponse);
    const contextualHandler = createHandler(
      forgedContextualSessionRoute,
      okResponse,
    );
    const codecFreeHandler = createHandler(
      forgedCodecFreePrivateRoute,
      okResponse,
    );
    const undeclaredHandler = createHandler(undeclaredGlobalRoute, okResponse);

    const guarded = createGuardedPublicSsrImplementations(
      {
        publicStatus: publicStatusRoute,
        contextualSession: forgedContextualSessionRoute,
        codecFreePrivate: forgedCodecFreePrivateRoute,
      },
      {
        publicStatus: publicHandler,
        contextualSession: contextualHandler,
        codecFreePrivate: codecFreeHandler,
        undeclaredGlobal: undeclaredHandler,
      },
    );

    expect(Object.keys(guarded)).toEqual([
      'publicStatus',
      'contextualSession',
      'codecFreePrivate',
    ]);
    expect(guarded.publicStatus).toBe(publicHandler);

    const guardedContextual = expectRouteHandler(guarded.contextualSession);
    const guardedCodecFree = expectRouteHandler(guarded.codecFreePrivate);

    await expectPublicSsrRejection(guardedContextual, {
      routeName: 'NeedsAuth',
      reason: 'contextual',
    });
    await expectPublicSsrRejection(guardedCodecFree, {
      routeName: 'CodecFreePrivate',
      reason: 'unbranded',
    });

    expect(contextualHandler.execute).not.toHaveBeenCalled();
    expect(codecFreeHandler.execute).not.toHaveBeenCalled();
    expect(undeclaredHandler.execute).not.toHaveBeenCalled();

    await expect(
      publicHandler.execute(
        { pathParams: {}, pathQuery: {}, body: undefined, files: undefined },
        {},
      ),
    ).resolves.toBe(okResponse);
    expect(publicHandler.execute).toHaveBeenCalledTimes(1);
  });
});
