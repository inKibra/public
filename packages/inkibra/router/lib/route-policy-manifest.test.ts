import { describe, expect, test } from 'bun:test';
import {
  type RoutePolicyManifest,
  type RoutePolicyManifestEntry,
  type RoutePolicyRule,
  routePolicyRulesFromManifest,
} from '@inkibra/site-driver-core/artifacts';
import { createElement } from 'react';
import type { IValidation } from 'typia/lib/module';
import { stringPathSchema } from '../__tests__/fixtures/path.schemas';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import {
  createAPIRoute,
  createPublicAPIRoute,
  defineRouteSchema,
} from './api-route';
import { createAppRouteTree } from './app-routes';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import { createApp } from './create-app';
import { defineAppSchema } from './create-app-shared';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
} from './event-stream-route';
import { SerializableResult } from './result';
import {
  collectAppRoutePolicyEntries,
  createRoutePolicyManifest,
} from './route-policy-manifest';
import { strategy } from './strategy';

const emptyRecord: Record<string, never> = {};
const okResponse = SerializableResult.toOk(
  { ok: true as const },
  StatusCode.OK,
);

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function TestPage() {
  return createElement('main', { 'data-route-policy-manifest': 'page' });
}

const SyncPage = strategy.sync(async () => ({ default: TestPage }));
const StaticPage = strategy.static(async () => ({ default: TestPage }));

const appSchema = defineAppSchema<Record<string, never>>({
  config: () => okValidation(emptyRecord),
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

const routeSchema = defineRouteSchema<
  Record<string, string>,
  Record<string, never>,
  undefined,
  typeof okResponse
>({
  pathParams(input) {
    if (typeof input === 'object' && input !== null) {
      return okValidation(
        Object.fromEntries(
          Object.entries(input).filter(
            ([, value]) => typeof value === 'string',
          ),
        ),
      );
    }
    return { success: false, errors: [], data: input };
  },
  pathQuery: () => okValidation(emptyRecord),
  body: () => okValidation(undefined),
  response: () => okValidation(okResponse),
});

const eventStreamSchema = defineEventStreamSchema({
  pathParams(input: unknown): IValidation<Record<string, string>> {
    if (typeof input === 'object' && input !== null) {
      return okValidation(
        Object.fromEntries(
          Object.entries(input).filter(
            ([, value]) => typeof value === 'string',
          ),
        ),
      );
    }
    return { success: false, errors: [], data: input };
  },
  pathQuery: () => okValidation(emptyRecord),
  eventTypes: () => okValidation({ tick: { count: 1 } }),
});

const publicStatusRoute = createPublicAPIRoute({
  name: 'PublicStatus',
  method: HttpMethod.GET,
  path: '/api/status/:statusId',
  schema: routeSchema,
});

const unbrandedPrivateRoute = createAPIRoute({
  name: 'UnbrandedPrivate',
  method: HttpMethod.GET,
  path: '/api/private/raw',
  schema: routeSchema,
});

const contextualReadRoute = createAPIRoute({
  name: 'ContextualRead',
  method: HttpMethod.GET,
  path: '/api/private/contextual-read/:recordId',
  schema: routeSchema,
  contextCodec: { auth: authCodec },
});

const contextualCreateRoute = createAPIRoute({
  name: 'ContextualCreate',
  method: HttpMethod.POST,
  path: '/api/private/contextual-create',
  schema: routeSchema,
  createsContextCodec: { auth: authCodec },
});

const activityStreamRoute = createEventStreamRoute({
  name: 'ActivityStream',
  path: '/api/events/:roomId',
  schema: eventStreamSchema,
});

function createStaticApp() {
  return createApp({
    appId: 'route-policy-manifest-static',
    schema: appSchema,
    routes: createAppRouteTree({})
      .public()
      .page({ component: StaticPage })
      .outlets(() => ({})),
    defaultConfig: emptyRecord,
  });
}

function createClientApp() {
  return createApp({
    appId: 'route-policy-manifest-client',
    schema: appSchema,
    routes: createAppRouteTree({})
      .public()
      .page({ component: SyncPage })
      .outlets(() => ({})),
    defaultConfig: emptyRecord,
  });
}

function createPrivateContextualApp() {
  return createApp({
    appId: 'route-policy-manifest-private',
    schema: appSchema,
    routes: createAppRouteTree({ auth: authCodec })
      .page({ component: SyncPage })
      .outlets(() => ({})),
    defaultConfig: emptyRecord,
  });
}

function createDeferredParamApp() {
  return createApp({
    appId: 'route-policy-manifest-deferred-param',
    schema: appSchema,
    routes: createAppRouteTree({ auth: authCodec })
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
                  ':memberId': segments
                    .leaf(':memberId', { schema: stringPathSchema })
                    .page({
                      component: SyncPage,
                    }),
                })),
            })),
        })),
      })),
    defaultConfig: emptyRecord,
  });
}

function entryByPattern(manifest: RoutePolicyManifest, pattern: string) {
  const entry = manifest.entries.find(
    (candidate) => candidate.pattern === pattern,
  );
  if (!entry) throw new Error(`Missing manifest entry for ${pattern}`);
  return entry;
}

function entryByRouteName(manifest: RoutePolicyManifest, routeName: string) {
  const entry = manifest.entries.find(
    (candidate) => candidate.routeName === routeName,
  );
  if (!entry) throw new Error(`Missing manifest entry for ${routeName}`);
  return entry;
}

function manifestSortKey(entry: RoutePolicyManifest['entries'][number]) {
  return [
    entry.kind,
    entry.method ?? '',
    entry.pattern ?? '',
    entry.routeName ?? '',
  ].join('\u0000');
}

const manifestMetadataEntry = {
  kind: 'ssr',
  pattern: '/metadata-conflict',
  hydration: 'client',
  routeClass: 'public-ssr',
  cacheControl: 'public, max-age=60, stale-while-revalidate=300',
  publicIntent: true,
  clean: true,
  servedBy: 'router',
  executedPatterns: ['', '/metadata-conflict'],
  deferredBoundaries: [
    {
      outletName: 'member',
      outletPath: ['main', 'member'],
      boundaryPattern: '/metadata-conflict',
      selectedKeys: ['auth'],
      descendantPattern: '/:memberId',
      source: 'executed-public-prefix',
    },
  ],
  taints: [
    {
      code: 'private-default',
      message: 'Public marker must be confirmed before cacheable handling.',
      path: '/metadata-conflict',
    },
  ],
  notes: [
    {
      code: 'deferred-descendant-ignored',
      message: 'Deferred descendant metadata is carried for diagnostics.',
    },
  ],
} satisfies RoutePolicyManifestEntry;

const manifestMetadataEntryWithReorderedKeys = {
  notes: [
    {
      message: 'Deferred descendant metadata is carried for diagnostics.',
      code: 'deferred-descendant-ignored',
    },
  ],
  taints: [
    {
      path: '/metadata-conflict',
      message: 'Public marker must be confirmed before cacheable handling.',
      code: 'private-default',
    },
  ],
  deferredBoundaries: [
    {
      source: 'executed-public-prefix',
      descendantPattern: '/:memberId',
      selectedKeys: ['auth'],
      boundaryPattern: '/metadata-conflict',
      outletPath: ['main', 'member'],
      outletName: 'member',
    },
  ],
  executedPatterns: ['', '/metadata-conflict'],
  servedBy: 'router',
  clean: true,
  publicIntent: true,
  cacheControl: 'public, max-age=60, stale-while-revalidate=300',
  routeClass: 'public-ssr',
  hydration: 'client',
  pattern: '/metadata-conflict',
  kind: 'ssr',
} satisfies RoutePolicyManifestEntry;

describe('route policy manifest generation', () => {
  test('derives SSR, API, and event stream entries from route definitions through matcher and policy logic', () => {
    const manifest: RoutePolicyManifest = createRoutePolicyManifest({
      host: 'example.com',
      generatedAt: '2026-07-10T00:00:00.000Z',
      appEntries: [
        ...collectAppRoutePolicyEntries({
          ...createStaticApp(),
          mountPath: '/static',
        }),
        ...collectAppRoutePolicyEntries({
          ...createClientApp(),
          mountPath: '/client',
        }),
        ...collectAppRoutePolicyEntries({
          ...createPrivateContextualApp(),
          mountPath: '/account',
        }),
        ...collectAppRoutePolicyEntries({
          ...createDeferredParamApp(),
          mountPath: '/orgs',
        }),
      ],
      apiRoutes: {
        contextualCreate: contextualCreateRoute,
        contextualRead: contextualReadRoute,
        publicStatus: publicStatusRoute,
        unbrandedPrivate: unbrandedPrivateRoute,
      },
      eventStreamRoutes: { activityStream: activityStreamRoute },
    });

    expect(manifest.version).toBe(1);
    expect(manifest.host).toBe('example.com');
    expect(manifest.generatedAt).toBe('2026-07-10T00:00:00.000Z');

    expect(entryByPattern(manifest, '/static')).toMatchObject({
      kind: 'ssr',
      pattern: '/static',
      hydration: 'static',
      routeClass: 'public-static',
      publicIntent: true,
      clean: true,
      servedBy: 'router',
    });

    expect(entryByPattern(manifest, '/client')).toMatchObject({
      kind: 'ssr',
      pattern: '/client',
      hydration: 'client',
      routeClass: 'public-ssr',
      publicIntent: true,
      clean: true,
      servedBy: 'router',
    });

    const privateContextual = entryByPattern(manifest, '/account');
    expect(privateContextual).toMatchObject({
      kind: 'ssr',
      pattern: '/account',
      hydration: 'client',
      routeClass: 'private',
      publicIntent: false,
      clean: false,
      servedBy: 'router',
    });
    expect(privateContextual.taints.map((taint) => taint.code)).toContain(
      'missing-public-marker',
    );

    const paramEntry = entryByPattern(manifest, '/orgs/:orgId');
    expect(paramEntry).toMatchObject({
      kind: 'ssr',
      pattern: '/orgs/:orgId',
      hydration: 'client',
      routeClass: 'public-ssr',
      publicIntent: true,
      clean: true,
      servedBy: 'router',
      executedPatterns: ['', '/:orgId', '/:orgId'],
      deferredBoundaries: [
        {
          outletName: 'member',
          outletPath: ['main', 'member'],
          boundaryPattern: '/:orgId',
          selectedKeys: ['auth'],
          descendantPattern: '/:memberId',
          source: 'executed-public-prefix',
        },
      ],
    });
    expect(paramEntry.taints).toEqual([]);
    expect(paramEntry.notes.map((note) => note.code)).toContain(
      'deferred-descendant-ignored',
    );
    expect(
      manifest.entries.some(
        (entry) => entry.pattern === '/orgs/:orgId/:memberId',
      ),
    ).toBe(false);

    expect(entryByRouteName(manifest, 'publicStatus')).toMatchObject({
      kind: 'api',
      routeName: 'publicStatus',
      pattern: '/api/status/:statusId',
      method: HttpMethod.GET,
      routeClass: 'api-public-cache',
      publicIntent: true,
      clean: true,
      servedBy: 'backend',
    });

    const unbranded = entryByRouteName(manifest, 'unbrandedPrivate');
    expect(unbranded).toMatchObject({
      kind: 'api',
      pattern: '/api/private/raw',
      method: HttpMethod.GET,
      routeClass: 'api-private',
      publicIntent: false,
      clean: false,
      servedBy: 'backend',
    });
    expect(unbranded.taints.map((taint) => taint.code)).toContain(
      'unbranded-api',
    );

    const contextualRead = entryByRouteName(manifest, 'contextualRead');
    expect(contextualRead).toMatchObject({
      kind: 'api',
      pattern: '/api/private/contextual-read/:recordId',
      method: HttpMethod.GET,
      routeClass: 'api-private',
      servedBy: 'backend',
    });
    expect(contextualRead.taints.map((taint) => taint.code)).toContain(
      'context-codec-read',
    );

    const contextualCreate = entryByRouteName(manifest, 'contextualCreate');
    expect(contextualCreate).toMatchObject({
      kind: 'api',
      pattern: '/api/private/contextual-create',
      method: HttpMethod.POST,
      routeClass: 'api-private',
      servedBy: 'backend',
    });
    expect(contextualCreate.taints.map((taint) => taint.code)).toContain(
      'context-codec-create',
    );

    const eventStream = entryByRouteName(manifest, 'activityStream');
    expect(eventStream).toMatchObject({
      kind: 'event-stream',
      routeName: 'activityStream',
      pattern: '/api/events/:roomId',
      routeClass: 'api-private',
      publicIntent: false,
      clean: false,
      servedBy: 'event-stream',
    });
    expect(eventStream.taints.map((taint) => taint.code)).toContain(
      'event-stream',
    );
    expect(eventStream).not.toHaveProperty('method');
  });

  test('orders entries deterministically and deduplicates repeated route definitions', () => {
    const manifest = createRoutePolicyManifest({
      appEntries: [
        ...collectAppRoutePolicyEntries({
          ...createDeferredParamApp(),
          mountPath: '/orgs',
        }),
        ...collectAppRoutePolicyEntries({
          ...createStaticApp(),
          mountPath: '/static',
        }),
        ...collectAppRoutePolicyEntries({
          ...createStaticApp(),
          mountPath: '/static',
        }),
      ],
      apiRoutes: {
        unbrandedPrivate: unbrandedPrivateRoute,
        publicStatus: publicStatusRoute,
      },
    });

    const keys = manifest.entries.map(manifestSortKey);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(keys.length);
    expect(
      manifest.entries.filter((entry) => entry.pattern === '/static'),
    ).toHaveLength(1);
  });

  test('rejects an empty registry rather than emitting a silently private manifest', () => {
    expect(() => createRoutePolicyManifest({})).toThrow(/empty|route/i);
  });

  test('rejects conflicting entries with the same pattern and method', () => {
    const conflictingPublic = createPublicAPIRoute({
      name: 'ConflictingPublic',
      method: HttpMethod.GET,
      path: '/api/conflict',
      schema: routeSchema,
    });
    const conflictingPrivate = createAPIRoute({
      name: 'ConflictingPrivate',
      method: HttpMethod.GET,
      path: '/api/conflict',
      schema: routeSchema,
    });

    expect(() =>
      createRoutePolicyManifest({
        apiRoutes: {
          conflictingPrivate,
          conflictingPublic,
        },
      }),
    ).toThrow(/conflict|same pattern/i);
  });

  test('rejects same-identity manifest entries when nested metadata differs', () => {
    const cases: Array<{ name: string; entry: RoutePolicyManifestEntry }> = [
      {
        name: 'nested taint path differs',
        entry: {
          ...manifestMetadataEntry,
          taints: [
            {
              code: 'private-default',
              message:
                'Public marker must be confirmed before cacheable handling.',
              path: '/metadata-conflict/different',
            },
          ],
        },
      },
      {
        name: 'nested note message differs',
        entry: {
          ...manifestMetadataEntry,
          notes: [
            {
              code: 'deferred-descendant-ignored',
              message: 'Deferred descendant metadata changed.',
            },
          ],
        },
      },
      {
        name: 'nested deferred metadata differs',
        entry: {
          ...manifestMetadataEntry,
          deferredBoundaries: [
            {
              outletName: 'member',
              outletPath: ['main', 'member'],
              boundaryPattern: '/metadata-conflict',
              selectedKeys: ['auth', 'workspace'],
              descendantPattern: '/:memberId',
              source: 'executed-public-prefix',
            },
          ],
        },
      },
    ];

    for (const { name, entry } of cases) {
      let conflictError: unknown;
      try {
        createRoutePolicyManifest({
          appEntries: [manifestMetadataEntry, entry],
        });
      } catch (error) {
        conflictError = error;
      }
      expect(`${name}: ${String(conflictError)}`).toMatch(/metadata conflict/i);
    }
  });

  test('deduplicates same-identity manifest entries with reordered nested metadata keys', () => {
    const manifest = createRoutePolicyManifest({
      appEntries: [
        manifestMetadataEntry,
        manifestMetadataEntryWithReorderedKeys,
      ],
    });
    const reversedManifest = createRoutePolicyManifest({
      appEntries: [
        manifestMetadataEntryWithReorderedKeys,
        manifestMetadataEntry,
      ],
    });

    expect(manifest.entries).toHaveLength(1);
    expect(reversedManifest.entries).toHaveLength(1);
    expect(manifest.entries).toEqual(reversedManifest.entries);
    expect(manifest.entries[0]).toEqual(manifestMetadataEntry);
  });

  test('projects manifest entries to narrow route rules without leaking policy details', () => {
    const manifest = createRoutePolicyManifest({
      appEntries: [
        ...collectAppRoutePolicyEntries({
          ...createStaticApp(),
          mountPath: '/static',
        }),
        ...collectAppRoutePolicyEntries({
          ...createClientApp(),
          mountPath: '/client',
        }),
        ...collectAppRoutePolicyEntries({
          ...createPrivateContextualApp(),
          mountPath: '/account',
        }),
      ],
      apiRoutes: { publicStatus: publicStatusRoute },
    });

    const rules: RoutePolicyRule[] = routePolicyRulesFromManifest(manifest);

    expect(rules).toEqual([
      { pattern: '/account', routeClass: 'private' },
      { pattern: '/api/status/:statusId', routeClass: 'api-public-cache' },
      { pattern: '/client', routeClass: 'public-ssr' },
      { pattern: '/static', routeClass: 'public-static' },
    ]);
    for (const rule of rules) {
      expect(Object.keys(rule).sort()).toEqual(['pattern', 'routeClass']);
    }
  });

  test('changes a public app entry to private when the public marker is removed', () => {
    const publicApp = createDeferredParamApp();
    const { __public: _removedPublicMarker, ...markerRemovedRoutes } =
      publicApp.routes;
    const markerRemovedApp = createApp({
      ...publicApp,
      routes: markerRemovedRoutes,
    });

    const publicEntry = entryByPattern(
      createRoutePolicyManifest({
        appEntries: collectAppRoutePolicyEntries({
          ...publicApp,
          mountPath: '/orgs',
        }),
      }),
      '/orgs/:orgId',
    );
    const markerRemovedEntry = entryByPattern(
      createRoutePolicyManifest({
        appEntries: collectAppRoutePolicyEntries({
          ...markerRemovedApp,
          mountPath: '/orgs',
        }),
      }),
      '/orgs/:orgId',
    );

    expect(publicEntry).toMatchObject({
      routeClass: 'public-ssr',
      publicIntent: true,
      clean: true,
    });
    expect(markerRemovedEntry).toMatchObject({
      routeClass: 'private',
      publicIntent: false,
      clean: false,
    });
    expect(markerRemovedEntry.taints.map((taint) => taint.code)).toContain(
      'missing-public-marker',
    );
  });
});
