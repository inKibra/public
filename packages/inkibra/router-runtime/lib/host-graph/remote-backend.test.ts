import { describe, expect, test } from 'bun:test';
import { Logger } from '@inkibra/logger';
import {
  createAPIRoute,
  createApiRouteHandler,
  createContextCodec,
  createPublicAPIRoute,
  defineContextSchema,
  defineRouteSchema,
  HttpMethod,
  type RouteHandlerArgs,
  SerializableResult,
} from '@inkibra/router';
import { createBackend } from '../create-backend';
import { defineBackend } from './declarations';
import { defineHost, defineHosts } from './host';
import { mount } from './mounts';
import {
  createRemoteBackendTransport,
  defineRemoteBackend,
  type RemoteBackendInfra,
} from './remote-backend';
import { createHostGraphRouter } from './router';

type HealthResponse = SerializableResult<{ ok: true }, never>;
const emptyRecord: Record<string, never> = {};
const healthResponse: HealthResponse = SerializableResult.toOk(
  { ok: true as const },
  200,
);
const healthSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  HealthResponse
>({
  pathParams: () => ({ success: true, data: emptyRecord }),
  pathQuery: () => ({ success: true, data: emptyRecord }),
  body: () => ({ success: true, data: undefined }),
  response: () => ({ success: true, data: healthResponse }),
});
const healthRoute = createPublicAPIRoute({
  name: 'remoteHealth',
  method: HttpMethod.GET,
  path: '/api/remote/health',
  schema: healthSchema,
});

describe('defineRemoteBackend', () => {
  const remote = defineRemoteBackend({
    name: 'remote-health',
    apiRoutes: { health: healthRoute },
  });

  test('serves each route through the transport, keyed by route name', () => {
    const created: string[] = [];
    const handlers = remote.handlers({
      remoteApis: {
        createApiHandler: (route) => {
          created.push(route.name);
          return { route, remote: true };
        },
      },
    });
    expect(created).toEqual(['remoteHealth']);
    expect(handlers.apiHandlers).toEqual({
      remoteHealth: { route: healthRoute, remote: true },
    });
  });

  test('a request for a remote route is not answered or forwarded here', async () => {
    let calls = 0;
    const router = createHostGraphRouter<RemoteBackendInfra>(
      defineHosts({
        hosts: {
          'app.example.test': defineHost({
            assets: {},
            mounts: { '/apis/remote': mount.apis(remote) },
          }),
        },
        trustForwardedHost: { mode: 'never' },
      }),
      {
        remoteApis: {
          createApiHandler: (route) => ({
            route,
            execute: async () => {
              calls += 1;
              return healthResponse;
            },
          }),
        },
      },
      { serveAsset: () => new Response(null, { status: 500 }) },
    );
    const response = await router.fetch(
      new Request('https://app.example.test/api/remote/health'),
    );
    expect(response.status).toBe(404);
    expect(calls).toBe(0);
  });
});

describe('createRemoteBackendTransport', () => {
  type Visitor = { readonly id: string };
  const visitorCodec = createContextCodec({
    name: 'visitor',
    scope: 'session',
    secure: 'signed',
    signing: {
      classify: (data: Visitor | null) =>
        data === null ? { kind: 'absent' } : { kind: 'principal', value: data },
      subject: (credential) => credential.value.id,
      lifetimeSeconds: () => 60,
      envelope: (credential) => ({
        contextType: 'VISITOR',
        session: credential.value.id,
      }),
    },
    schema: defineContextSchema<Visitor | null>({
      dataValidator: (input: unknown) =>
        input === null
          ? { success: true as const, data: null }
          : typeof input === 'object' &&
              'id' in input &&
              typeof input.id === 'string'
            ? { success: true as const, data: { id: input.id } }
            : {
                success: false as const,
                data: input,
                errors: [{ path: '$input', expected: 'Visitor', value: input }],
              },
    }),
    defaultValue: null,
  });
  const identifyRoute = createAPIRoute({
    name: 'identify',
    method: HttpMethod.GET,
    path: '/api/identify',
    schema: healthSchema,
    createsContextCodec: { visitor: visitorCodec },
  });
  const serving = createHostGraphRouter(
    defineHosts({
      hosts: {
        'auth.example.test': defineHost({
          mounts: {
            '/api': mount.apis(
              defineBackend({
                name: 'Identify',
                apiRoutes: { identify: identifyRoute },
                handlers: () => {
                  const built = createBackend({
                    name: 'Identify',
                    jwtConfig: {
                      secret: 'remote-backend-secret',
                      issuer: 'remote-backend-test',
                      authenticatedValiditySeconds: 60,
                      visitorValiditySeconds: 60,
                    },
                    apiHandlers: {
                      identify: createApiRouteHandler({
                        route: identifyRoute,
                        handler: async () => ({
                          ...healthResponse,
                          ctx: { visitor: { id: 'visitor-1' } },
                        }),
                      }),
                    },
                  });
                  return { apiHandlers: built.apiHandlers, fetch: built.fetch };
                },
              }),
            ),
          },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    }),
    undefined,
    { serveAsset: () => new Response(null, { status: 500 }) },
  );

  test("a remote call returns the context the route created, as a local handler's ctx", async () => {
    const remote = createRemoteBackendTransport({
      baseUrl: 'https://auth.example.test',
      fetch: (request) => serving.fetch(request),
      logger: Logger.createLogger('remote-backend-test', {}, 'error'),
      appName: 'remote-backend-test',
    });
    const handler = remote.createApiHandler(identifyRoute) as {
      execute: (
        args: RouteHandlerArgs<typeof identifyRoute>,
        ctx: object,
      ) => Promise<unknown>;
    };
    const result = await handler.execute(
      { pathParams: {}, pathQuery: {}, body: undefined, files: undefined },
      {},
    );
    expect(result).toEqual({
      ...healthResponse,
      ctx: { visitor: { id: 'visitor-1' } },
    });
  });

  test('a route that creates no context answers its response unchanged', async () => {
    const remote = createRemoteBackendTransport({
      baseUrl: 'https://auth.example.test',
      fetch: async () => Response.json(healthResponse),
      logger: Logger.createLogger('remote-backend-test', {}, 'error'),
      appName: 'remote-backend-test',
    });
    const handler = remote.createApiHandler(healthRoute) as {
      execute: (
        args: RouteHandlerArgs<typeof healthRoute>,
        ctx: object,
      ) => Promise<unknown>;
    };
    expect(
      await handler.execute(
        { pathParams: {}, pathQuery: {}, body: undefined, files: undefined },
        {},
      ),
    ).toEqual(healthResponse);
  });
});
