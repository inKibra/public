import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import type { IValidation } from 'typia/lib/module';
import { stringPathSchema } from '../__tests__/fixtures/path.schemas';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import {
  createAPIRoute,
  createPublicAPIRoute,
  defineRouteSchema,
  isApiRoute,
} from './api-route';
import { createAppRouteTree } from './app-routes';
import { AppShell, runServerSideRender } from './app-shell-server';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import { createApp, prepare } from './create-app';
import { defineAppSchema } from './create-app-shared';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
  isEventStreamRoute,
} from './event-stream-route';
import { createSegmentSource } from './location-source';
import { SerializableResult } from './result';
import { matchAppRoute } from './route-matcher';
import {
  deriveApiOriginRoutePolicy,
  deriveSsrOriginRoutePolicy,
} from './route-policy';
import { strategy } from './strategy';

const PRIVATE_CACHE = 'no-store';
const PUBLIC_SSR_CACHE = 'public, max-age=60, stale-while-revalidate=300';
const PUBLIC_STATIC_CACHE = 'public, max-age=31536000, immutable';

const emptyRecord: Record<string, never> = {};
const okResponse = SerializableResult.toOk(
  { ok: true as const },
  StatusCode.OK,
);

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function PlainPage() {
  return createElement('main', { 'data-route-policy-page': 'plain' }, 'plain');
}

const SyncPage = strategy.sync(async () => ({ default: PlainPage }));
const StaticPage = strategy.static(async () => ({ default: PlainPage }));

const appSchema = defineAppSchema<Record<string, never>>({
  config: () => okValidation(emptyRecord),
});

const shell = createElement(AppShell, {
  lang: 'en',
  clientScript: null,
  children: [
    createElement(
      AppShell.Head,
      { key: 'head' },
      createElement('title', null, 'route policy test'),
    ),
    createElement(AppShell.Body, {
      key: 'body',
      children: createElement(AppShell.MountPoint, null),
    }),
  ],
});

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
  schema: defineContextSchema<{ subject: string }>({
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

const deviceCodec = createContextCodec({
  name: 'device',
  scope: 'device',
  defaultValue: { deviceId: 'default-device' },
  schema: defineContextSchema<{ deviceId: string }>({
    dataValidator(input) {
      if (
        typeof input === 'object' &&
        input !== null &&
        'deviceId' in input &&
        typeof input.deviceId === 'string'
      ) {
        return okValidation({ deviceId: input.deviceId });
      }
      return { success: false, errors: [], data: input };
    },
  }),
});

const routeSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof okResponse
>({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  body: () => okValidation(undefined),
  response: () => okValidation(okResponse),
});

const eventStreamSchema = defineEventStreamSchema({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  eventTypes: () => okValidation({ tick: { count: 1 } }),
});

const publicApiRoute = createPublicAPIRoute({
  name: 'PublicStatus',
  method: HttpMethod.GET,
  path: '/api/public/status',
  schema: routeSchema,
});

const codecFreePrivateRoute = createAPIRoute({
  name: 'CodecFreePrivate',
  method: HttpMethod.GET,
  path: '/api/private/codec-free',
  schema: routeSchema,
});

const contextualReadRoute = createAPIRoute({
  name: 'ContextualRead',
  method: HttpMethod.GET,
  path: '/api/private/contextual-read',
  schema: routeSchema,
  contextCodec: { auth: authCodec },
});

const createsContextRoute = createAPIRoute({
  name: 'CreatesContext',
  method: HttpMethod.POST,
  path: '/api/private/contextual-create',
  schema: routeSchema,
  createsContextCodec: { auth: authCodec },
});

const eventStreamRoute = createEventStreamRoute({
  name: 'ActivityStream',
  path: '/api/events/activity',
  schema: eventStreamSchema,
});

function expectPrivateNoStore(
  policy: {
    routeClass: string;
    cacheControl: string;
    taints: readonly { code: string }[];
  },
  expectedTaint: string,
) {
  expect(policy.routeClass).toBe('private');
  expect(policy.cacheControl).toBe(PRIVATE_CACHE);
  expect(policy.taints.map((taint) => taint.code)).toContain(expectedTaint);
}

function expectApiPrivateNoStore(
  policy: {
    routeClass: string;
    cacheControl: string;
    taints: readonly { code: string }[];
  },
  expectedTaint: string,
) {
  expect(policy.routeClass).toBe('api-private');
  expect(policy.cacheControl).toBe(PRIVATE_CACHE);
  expect(policy.taints.map((taint) => taint.code)).toContain(expectedTaint);
}

describe('router origin route-policy derivation', () => {
  test('route owners expose positive route identity for API and event stream policies', () => {
    expect(publicApiRoute.routeKind).toBe('api');
    expect(codecFreePrivateRoute.routeKind).toBe('api');
    expect(contextualReadRoute.routeKind).toBe('api');
    expect(createsContextRoute.routeKind).toBe('api');
    expect(eventStreamRoute.routeKind).toBe('event-stream');

    expect(isApiRoute(publicApiRoute)).toBe(true);
    expect(isApiRoute(codecFreePrivateRoute)).toBe(true);
    expect(isApiRoute(contextualReadRoute)).toBe(true);
    expect(isApiRoute(createsContextRoute)).toBe(true);
    expect(isApiRoute(eventStreamRoute)).toBe(false);
    expect(isEventStreamRoute(eventStreamRoute)).toBe(true);
    expect(isEventStreamRoute(publicApiRoute)).toBe(false);
    expect(isEventStreamRoute(contextualReadRoute)).toBe(false);
  });

  test('classifies clean public static and client SSR prefixes while treating response codecs as notes only', () => {
    const staticRoutes = createAppRouteTree({})
      .public()
      .page({ component: StaticPage })
      .outlets(() => ({}));
    const staticMatch = matchAppRoute(
      staticRoutes,
      new URL('https://example.com/'),
    );
    const staticPolicy = deriveSsrOriginRoutePolicy({
      match: staticMatch,
      requestUrl: new URL('https://example.com/'),
      hydration: 'static',
    });

    expect(staticPolicy).toMatchObject({
      kind: 'ssr',
      routeClass: 'public-static',
      cacheControl: PUBLIC_STATIC_CACHE,
      publicIntent: true,
      clean: true,
      hydration: 'static',
    });
    expect(staticPolicy.taints).toEqual([]);
    expect(staticPolicy.notes.map((note) => note.code)).toContain(
      'response-codec-ignored',
    );
    expect(staticPolicy.inspection).toMatchObject({
      executedPatterns: [''],
      deferredBoundaries: [],
      responseCodecKeys: ['page-presentation'],
    });

    const clientRoutes = createAppRouteTree({})
      .public()
      .page({ component: SyncPage })
      .outlets(() => ({}));
    const clientMatch = matchAppRoute(
      clientRoutes,
      new URL('https://example.com/'),
    );
    const clientPolicy = deriveSsrOriginRoutePolicy({
      match: clientMatch,
      requestUrl: new URL('https://example.com/'),
      hydration: 'client',
    });

    expect(clientPolicy).toMatchObject({
      kind: 'ssr',
      routeClass: 'public-ssr',
      cacheControl: PUBLIC_SSR_CACHE,
      publicIntent: true,
      clean: true,
      hydration: 'client',
    });
    expect(clientPolicy.taints).toEqual([]);
    expect(clientPolicy.notes.map((note) => note.code)).toContain(
      'response-codec-ignored',
    );
    expect(clientPolicy.inspection.responseCodecKeys).toEqual([
      'page-presentation',
    ]);
  });

  test('treats ordinary private routes and public-marker loss as private no-store', () => {
    const privateRoutes = createAppRouteTree({})
      .page({ component: SyncPage })
      .outlets(() => ({}));
    const privatePolicy = deriveSsrOriginRoutePolicy({
      match: matchAppRoute(privateRoutes, new URL('https://example.com/')),
      requestUrl: new URL('https://example.com/'),
      hydration: 'client',
    });

    expectPrivateNoStore(privatePolicy, 'missing-public-marker');
    expect(privatePolicy.clean).toBe(false);
    expect(privatePolicy.publicIntent).toBe(false);

    const publicRoutes = createAppRouteTree({})
      .public()
      .page({ component: SyncPage })
      .outlets((outlets) => ({
        main: outlets.outlet('main').segments((segments) => ({
          section: segments.leaf('section').page({ component: SyncPage }),
        })),
      }));
    const markerRemovedRoutes = { ...publicRoutes, __public: undefined };
    const markerRemovedPolicy = deriveSsrOriginRoutePolicy({
      match: matchAppRoute(
        markerRemovedRoutes,
        new URL('https://example.com/section'),
      ),
      requestUrl: new URL('https://example.com/section'),
      hydration: 'client',
    });

    expectPrivateNoStore(markerRemovedPolicy, 'missing-public-marker');
    expect(markerRemovedPolicy.clean).toBe(false);
    expect(markerRemovedPolicy.publicIntent).toBe(false);
  });

  test('ignores private deferred descendants for the public parent policy while recording the boundary', () => {
    const routes = createAppRouteTree({ auth: authCodec })
      .public()
      .page({ component: SyncPage })
      .outlets((outlets) => ({
        main: outlets.outlet('main').segments((segments) => ({
          ':orgId': segments
            .segment(':orgId', { schema: stringPathSchema })
            .page({ component: SyncPage })
            .outlets((nestedOutlets) => ({
              member: nestedOutlets
                .deferred('member', {
                  context: ['auth'] as const,
                  resolve: async () => {},
                })
                .segments((segments) => ({
                  ':childId': segments
                    .leaf(':childId', { schema: stringPathSchema })
                    .page({
                      component: SyncPage,
                    }),
                })),
            })),
        })),
      }));

    const match = matchAppRoute(routes, new URL('https://example.com/o42/c17'));
    const mainBranch = match.outlets.main;
    expect(mainBranch?.kind).toBe('segment');
    if (!mainBranch || mainBranch.kind !== 'segment') {
      throw new Error(
        'Expected main outlet to match the public parent segment',
      );
    }
    const deferredBranch = Object.values(mainBranch.outlets).find(
      (branch) => branch?.kind === 'deferred',
    );
    expect(deferredBranch?.kind).toBe('deferred');
    if (!deferredBranch || deferredBranch.kind !== 'deferred') {
      throw new Error('Expected member outlet to stop at a deferred boundary');
    }
    expect(deferredBranch.childMatch?.public).toBe(false);
    expect(match.routeShape.publicPrefix).toBe(true);
    expect(match.routeShape.executedPatterns).not.toContain('/:childId');

    const policy = deriveSsrOriginRoutePolicy({
      match,
      requestUrl: new URL('https://example.com/o42/c17'),
      hydration: 'client',
    });

    expect(policy).toMatchObject({
      routeClass: 'public-ssr',
      cacheControl: PUBLIC_SSR_CACHE,
      publicIntent: true,
      clean: true,
    });
    expect(policy.taints).toEqual([]);
    expect(policy.notes.map((note) => note.code)).toEqual(
      expect.arrayContaining([
        'deferred-descendant-ignored',
        'response-codec-ignored',
      ]),
    );
    expect(policy.inspection.deferredBoundaries).toEqual([
      {
        outletName: 'member',
        outletPath: ['main', 'member'],
        boundaryPattern: '/:orgId',
        selectedKeys: ['auth'],
        descendantPattern: '/:childId',
        source: 'executed-public-prefix',
      },
    ]);
    expect(policy.inspection.executedPatterns).toEqual([
      '',
      '/:orgId',
      '/:orgId',
    ]);
  });

  test('classifies API routes by factory provenance, codecs, runtime auth, and event streams', () => {
    const publicPolicy = deriveApiOriginRoutePolicy({
      routeName: 'publicStatus',
      route: publicApiRoute,
      path: publicApiRoute.constructPath({
        pathParams: emptyRecord,
        pathQuery: emptyRecord,
      }),
    });
    expect(publicPolicy).toMatchObject({
      routeClass: 'api-public-cache',
      cacheControl: PUBLIC_SSR_CACHE,
    });
    expect(publicPolicy.taints).toEqual([]);

    const privateCases = [
      {
        name: 'unbranded codec-free API route',
        policy: deriveApiOriginRoutePolicy({
          routeName: 'codecFree',
          route: codecFreePrivateRoute,
          path: codecFreePrivateRoute.constructPath({
            pathParams: emptyRecord,
            pathQuery: emptyRecord,
          }),
        }),
        taint: 'unbranded-api',
      },
      {
        name: 'context-reading API route',
        policy: deriveApiOriginRoutePolicy({
          routeName: 'contextualRead',
          route: contextualReadRoute,
          path: contextualReadRoute.constructPath({
            pathParams: emptyRecord,
            pathQuery: emptyRecord,
          }),
        }),
        taint: 'context-codec-read',
      },
      {
        name: 'context-creating API route',
        policy: deriveApiOriginRoutePolicy({
          routeName: 'createsContext',
          route: createsContextRoute,
          path: createsContextRoute.constructPath({
            pathParams: emptyRecord,
            pathQuery: emptyRecord,
          }),
        }),
        taint: 'context-codec-create',
      },
      {
        name: 'public API route with runtime authorization query',
        policy: deriveApiOriginRoutePolicy({
          routeName: 'publicStatus',
          route: publicApiRoute,
          path: `${publicApiRoute.constructPath({
            pathParams: emptyRecord,
            pathQuery: emptyRecord,
          })}?authorization=bearer-token`,
          runtimeAuthorizationQuery: true,
        }),
        taint: 'runtime-authorization-query',
      },
      {
        name: 'event stream route',
        policy: deriveApiOriginRoutePolicy({
          routeName: 'activityStream',
          route: eventStreamRoute,
          path: eventStreamRoute.constructPath({
            pathParams: emptyRecord,
            pathQuery: emptyRecord,
          }),
        }),
        taint: 'event-stream',
      },
    ];

    for (const privateCase of privateCases) {
      expectApiPrivateNoStore(privateCase.policy, privateCase.taint);
    }
  });

  test('runServerSideRender applies runtime authorization taint before public context redaction', async () => {
    const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
      .public()
      .page({ component: SyncPage })
      .outlets(() => ({}));
    const app = createApp({
      appId: 'route-policy-public-shell',
      schema: appSchema,
      routes,
      defaultConfig: emptyRecord,
    });

    const publicResult = await runServerSideRender(
      {
        preparedApp: prepare(app),
        source: createSegmentSource('https://example.com/?feature=public'),
        mountPath: '/',
        apiImplementations: {},
        mountPointId: 'route-policy-root',
        hydration: 'client',
        sessionContext: { auth: { subject: 'server-secret-subject' } },
        deviceContext: { device: { deviceId: 'server-secret-device' } },
        initialSessionStorage: { authToken: 'stored-secret-token' },
        initialDeviceStorage: { deviceToken: 'stored-secret-device' },
      },
      shell,
    );
    const expectedPublicPolicy = deriveSsrOriginRoutePolicy({
      match: matchAppRoute(routes, new URL('http://localhost/?feature=public')),
      requestUrl: new URL('http://localhost/?feature=public'),
      hydration: 'client',
    });

    expect(publicResult.routePolicy).toEqual(expectedPublicPolicy);
    expect(publicResult.routePolicy).toMatchObject({
      kind: 'ssr',
      routeClass: 'public-ssr',
      cacheControl: PUBLIC_SSR_CACHE,
      publicIntent: true,
      clean: true,
      hydration: 'client',
    });
    expect(publicResult.routePolicy.taints).toEqual([]);
    expect(publicResult.routePolicy.routeShape).toEqual(
      publicResult.routeShape,
    );
    expect(publicResult.finalCodecContext.session).toEqual({});
    expect(publicResult.finalCodecContext.device).toEqual({});
    expect(publicResult.html).not.toContain('server-secret-subject');
    expect(publicResult.html).not.toContain('stored-secret-token');
    expect(publicResult.html).not.toContain('server-secret-device');

    const privateResult = await runServerSideRender(
      {
        preparedApp: prepare(app),
        source: createSegmentSource('https://example.com/?authorization=token'),
        mountPath: '/',
        apiImplementations: {},
        mountPointId: 'route-policy-root',
        hydration: 'client',
        sessionContext: { auth: { subject: 'server-secret-subject' } },
        deviceContext: { device: { deviceId: 'server-secret-device' } },
        initialSessionStorage: {},
        initialDeviceStorage: {},
      },
      shell,
    );

    expectPrivateNoStore(
      privateResult.routePolicy,
      'runtime-authorization-query',
    );
    expect(privateResult.routePolicy).toMatchObject({
      kind: 'ssr',
      publicIntent: true,
      clean: false,
      hydration: 'client',
      taints: [
        expect.objectContaining({
          code: 'runtime-authorization-query',
          path: '/',
        }),
      ],
    });
    expect(privateResult.routePolicy.routeShape).toEqual(
      privateResult.routeShape,
    );
    expect(privateResult.finalCodecContext.session).toEqual({
      auth: { subject: 'server-secret-subject' },
    });
    expect(privateResult.finalCodecContext.device).toEqual({
      device: { deviceId: 'server-secret-device' },
    });
    expect(privateResult.html).not.toContain('authorization=token');
    expect(privateResult.html).not.toContain('token');
  });
});
