import { describe, expect, test } from 'bun:test';
import type {
  RoutePolicyManifest,
  RoutePolicyManifestEntry,
} from './artifacts';
import { parseRoutePolicyManifest } from './artifacts';
import type { SiteDriverRouteClass } from './route-class';
import {
  cacheControlForbidsStorage,
  cacheControlForRouteClass,
  effectiveWorkerRoutePolicy,
  hasRuntimeAuthorizationQuery,
  isStorableOriginStatus,
  PRIVATE_ROUTE_CACHE_CONTROL,
  privateOriginRoutePolicy,
  publicOriginRoutePolicy,
} from './route-policy';

const PUBLIC_SSR_CACHE_CONTROL =
  'public, max-age=60, stale-while-revalidate=300';
const PUBLIC_STATIC_CACHE_CONTROL = 'public, max-age=31536000, immutable';

function policyCore(policy: ReturnType<typeof effectiveWorkerRoutePolicy>) {
  return {
    kind: policy.kind,
    routeClass: policy.routeClass,
    cacheControl: policy.cacheControl,
    source: policy.source,
    cacheable: policy.cacheable,
  };
}

function completePrivateRoutePolicyEntry(): RoutePolicyManifestEntry {
  return {
    kind: 'ssr',
    routeName: 'privateAccount',
    path: '/account',
    pattern: '/account',
    method: 'GET',
    hydration: 'client',
    routeClass: 'private',
    cacheControl: cacheControlForRouteClass('private'),
    publicIntent: false,
    clean: false,
    servedBy: 'router',
    executedPatterns: ['/account'],
    deferredBoundaries: [
      {
        outletName: 'dashboard',
        outletPath: ['root', 'dashboard'],
        boundaryPattern: '/account/dashboard',
        selectedKeys: ['dashboard'],
        descendantPattern: '/account/dashboard/settings',
        source: 'executed-public-prefix',
      },
    ],
    taints: [
      {
        code: 'explicit-private',
        message: 'Route is intentionally private.',
        routeName: 'privateAccount',
        path: '/account',
        pattern: '/account',
        codecKeys: ['session'],
        scope: 'session',
      },
    ],
    notes: [
      {
        code: 'explicit-route-source',
        message: 'Route came from an explicit private source.',
        pattern: '/account',
        routeName: 'privateAccount',
        codecKeys: ['session'],
      },
    ],
  };
}

function completePublicRoutePolicyEntry(): RoutePolicyManifestEntry {
  return {
    kind: 'ssr',
    routeName: 'publicLanding',
    path: '/landing',
    pattern: '/landing',
    method: 'GET',
    hydration: 'client',
    routeClass: 'public-ssr',
    cacheControl: cacheControlForRouteClass('public-ssr'),
    publicIntent: true,
    clean: true,
    servedBy: 'router',
    executedPatterns: ['/landing'],
    deferredBoundaries: [
      {
        outletName: 'marketing',
        outletPath: ['root', 'marketing'],
        boundaryPattern: '/landing/feature',
        selectedKeys: ['feature'],
        descendantPattern: null,
        source: 'executed-public-prefix',
      },
    ],
    taints: [],
    notes: [
      {
        code: 'origin-policy-authoritative',
        message: 'Origin policy selected the public cache class.',
        pattern: '/landing',
        routeName: 'publicLanding',
        codecKeys: ['public'],
      },
    ],
  };
}

function routePolicyManifestWithEntries(
  entries: readonly RoutePolicyManifestEntry[],
): RoutePolicyManifest {
  return {
    version: 1,
    generatedAt: '2026-07-10T00:00:00.000Z',
    host: 'example.test',
    entries: [...entries],
  };
}

type RoutePolicyManifestInput = {
  version: unknown;
  generatedAt: string;
  host: string;
  entries: unknown[];
};

function routePolicyManifestInputWithEntries(
  entries: readonly unknown[],
): RoutePolicyManifestInput {
  return {
    version: 1,
    generatedAt: '2026-07-10T00:00:00.000Z',
    host: 'example.test',
    entries: [...entries],
  };
}

function privateRoutePolicyEntryInput(
  overrides: Record<string, unknown>,
): unknown {
  return {
    ...completePrivateRoutePolicyEntry(),
    ...overrides,
  };
}

function publicRoutePolicyEntryInput(
  overrides: Record<string, unknown>,
): unknown {
  return {
    ...completePublicRoutePolicyEntry(),
    ...overrides,
  };
}

function routePolicyTaintInput(
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  return {
    code: 'explicit-private',
    message: 'Route is intentionally private.',
    pattern: '/account',
    routeName: 'privateAccount',
    codecKeys: ['session'],
    scope: 'session',
    ...overrides,
  };
}

function routePolicyNoteInput(
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  return {
    code: 'origin-policy-authoritative',
    message: 'Origin policy selected the public cache class.',
    pattern: '/landing',
    routeName: 'publicLanding',
    codecKeys: ['public'],
    ...overrides,
  };
}

function deferredBoundaryInput(
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  return {
    outletName: 'marketing',
    outletPath: ['root', 'marketing'],
    boundaryPattern: '/landing/feature',
    selectedKeys: ['feature'],
    descendantPattern: null,
    source: 'executed-public-prefix',
    ...overrides,
  };
}

const malformedRoutePolicyManifestCases: readonly {
  name: string;
  manifest: unknown;
  expectedError: RegExp;
}[] = [
  {
    name: 'wrong version',
    manifest: {
      ...routePolicyManifestInputWithEntries([
        completePrivateRoutePolicyEntry(),
      ]),
      version: 2,
    },
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'empty entries',
    manifest: routePolicyManifestInputWithEntries([]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'missing required route class',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({ routeClass: undefined }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'missing pattern and path identity',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({ pattern: undefined, path: undefined }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'unknown kind',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({ kind: 'page' }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'unknown route class',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({ routeClass: 'public' }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'unknown servedBy',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({ servedBy: 'cdn' }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'api kind with ssr-only class',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({ kind: 'api', servedBy: 'backend' }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'ssr kind served by backend',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({ servedBy: 'backend' }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'event stream not served by event-stream',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({
        kind: 'event-stream',
        routeClass: 'api-private',
        servedBy: 'router',
      }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'private route with public cache-control',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({
        cacheControl: cacheControlForRouteClass('public-ssr'),
      }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'public route without public intent',
    manifest: routePolicyManifestInputWithEntries([
      publicRoutePolicyEntryInput({ publicIntent: false }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'public route without clean marker',
    manifest: routePolicyManifestInputWithEntries([
      publicRoutePolicyEntryInput({ clean: false }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'public route with taint',
    manifest: routePolicyManifestInputWithEntries([
      publicRoutePolicyEntryInput({
        taints: [routePolicyTaintInput({})],
      }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'malformed nested taint',
    manifest: routePolicyManifestInputWithEntries([
      privateRoutePolicyEntryInput({
        taints: [routePolicyTaintInput({ code: 'unknown-taint' })],
      }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'malformed nested note',
    manifest: routePolicyManifestInputWithEntries([
      publicRoutePolicyEntryInput({
        notes: [routePolicyNoteInput({ message: '' })],
      }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'malformed nested deferred boundary',
    manifest: routePolicyManifestInputWithEntries([
      publicRoutePolicyEntryInput({
        deferredBoundaries: [
          deferredBoundaryInput({ descendantPattern: 'relative-child' }),
        ],
      }),
    ]),
    expectedError: /Invalid RoutePolicyManifest/,
  },
  {
    name: 'conflicting same-pattern rules',
    manifest: routePolicyManifestWithEntries([
      {
        ...completePrivateRoutePolicyEntry(),
        path: '/same',
        pattern: '/same',
      },
      {
        ...completePublicRoutePolicyEntry(),
        path: '/same',
        pattern: '/same',
      },
    ]),
    expectedError:
      /RoutePolicyManifest route rule conflict for \/same: private vs public-ssr/,
  },
];

describe('site-driver-core route policy', () => {
  test('maps every route class to its cache-control contract', () => {
    const cases: Array<{
      routeClass: SiteDriverRouteClass;
      expectedCacheControl: string;
    }> = [
      {
        routeClass: 'public-static',
        expectedCacheControl: PUBLIC_STATIC_CACHE_CONTROL,
      },
      {
        routeClass: 'public-ssr',
        expectedCacheControl: PUBLIC_SSR_CACHE_CONTROL,
      },
      {
        routeClass: 'api-public-cache',
        expectedCacheControl: PUBLIC_SSR_CACHE_CONTROL,
      },
      {
        routeClass: 'private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      },
      {
        routeClass: 'api-private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      },
      {
        routeClass: 'metadata',
        expectedCacheControl: PUBLIC_SSR_CACHE_CONTROL,
      },
      { routeClass: 'blob', expectedCacheControl: PUBLIC_SSR_CACHE_CONTROL },
    ];

    for (const { routeClass, expectedCacheControl } of cases) {
      expect(cacheControlForRouteClass(routeClass)).toBe(expectedCacheControl);
    }
  });

  test('builds public and private origin policies from class-owned cache strings', () => {
    const publicPolicy = publicOriginRoutePolicy({
      kind: 'ssr',
      routeClass: 'public-static',
      cacheTags: ['site:alpha', 'page:home'],
      notes: [
        {
          code: 'response-codec-ignored',
          message: 'Presentation codecs are discoverability-only.',
        },
      ],
    });

    expect(publicPolicy).toEqual({
      kind: 'ssr',
      routeClass: 'public-static',
      cacheControl: PUBLIC_STATIC_CACHE_CONTROL,
      cacheTags: ['site:alpha', 'page:home'],
      taints: [],
      notes: [
        {
          code: 'response-codec-ignored',
          message: 'Presentation codecs are discoverability-only.',
        },
      ],
    });

    const privatePolicy = privateOriginRoutePolicy({
      kind: 'api',
      taints: [
        {
          code: 'context-codec-read',
          message: 'Context-reading APIs are private.',
          codecKeys: ['auth'],
          scope: 'session',
        },
      ],
    });

    expect(privatePolicy).toEqual({
      kind: 'api',
      routeClass: 'api-private',
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      taints: [
        {
          code: 'context-codec-read',
          message: 'Context-reading APIs are private.',
          codecKeys: ['auth'],
          scope: 'session',
        },
      ],
      notes: [],
    });
  });

  test('parses no-store and private directives without substring false positives', () => {
    const cases: Array<{
      value: string | null | undefined;
      expectedForbidsStorage: boolean;
    }> = [
      { value: undefined, expectedForbidsStorage: false },
      { value: null, expectedForbidsStorage: false },
      { value: '', expectedForbidsStorage: false },
      { value: 'public, max-age=60', expectedForbidsStorage: false },
      { value: 'public, max-age=60, no-store', expectedForbidsStorage: true },
      { value: 'No-Store', expectedForbidsStorage: true },
      { value: 'private, max-age=0', expectedForbidsStorage: true },
      { value: 'public, no-storage=1', expectedForbidsStorage: false },
      { value: 'public, private-token=abc', expectedForbidsStorage: false },
    ];

    for (const { value, expectedForbidsStorage } of cases) {
      expect(cacheControlForbidsStorage(value)).toBe(expectedForbidsStorage);
    }
  });

  test('detects only the exact runtime authorization query key', () => {
    const cases: Array<{ url: string; expectedHasAuthorization: boolean }> = [
      {
        url: 'https://example.com/api?authorization=token',
        expectedHasAuthorization: true,
      },
      {
        url: 'https://example.com/api?authorization=',
        expectedHasAuthorization: true,
      },
      {
        url: 'https://example.com/api?foo=1&authorization=token',
        expectedHasAuthorization: true,
      },
      {
        url: 'https://example.com/api?Authorization=token',
        expectedHasAuthorization: false,
      },
      {
        url: 'https://example.com/api?authorizationToken=token',
        expectedHasAuthorization: false,
      },
      {
        url: 'https://example.com/api?x-authorization=token',
        expectedHasAuthorization: false,
      },
      {
        url: 'https://example.com/api?foo=authorization',
        expectedHasAuthorization: false,
      },
      {
        url: 'https://example.com/api?redirect=https%3A%2F%2Fapp.example%2F%3Fauthorization%3Dtoken',
        expectedHasAuthorization: false,
      },
    ];

    for (const { url, expectedHasAuthorization } of cases) {
      expect(hasRuntimeAuthorizationQuery(new URL(url))).toBe(
        expectedHasAuthorization,
      );
    }
  });

  test('runtime authorization forces API policy private without matching unrelated query keys', () => {
    const authorized = effectiveWorkerRoutePolicy({
      requestUrl: new URL('https://example.com/api/public?authorization=token'),
      originRouteClass: 'api-public-cache',
      originCacheControl: PUBLIC_SSR_CACHE_CONTROL,
      fallbackRouteClass: 'api-public-cache',
    });

    expect(policyCore(authorized)).toEqual({
      kind: 'api',
      routeClass: 'api-private',
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      source: 'runtime-authorization-query',
      cacheable: false,
    });
    expect(authorized.taints.map((taint) => taint.code)).toEqual([
      'runtime-authorization-query',
    ]);

    const unrelatedQueryKey = effectiveWorkerRoutePolicy({
      requestUrl: new URL(
        'https://example.com/api/public?authorizationToken=token',
      ),
      originRouteClass: 'api-public-cache',
      originCacheControl: PUBLIC_SSR_CACHE_CONTROL,
      fallbackRouteClass: 'api-public-cache',
    });

    expect(policyCore(unrelatedQueryKey)).toEqual({
      kind: 'api',
      routeClass: 'api-public-cache',
      cacheControl: PUBLIC_SSR_CACHE_CONTROL,
      source: 'origin',
      cacheable: true,
    });
  });

  test('origin no-store overrides a public fallback even when route class is missing', () => {
    const policy = effectiveWorkerRoutePolicy({
      requestUrl: new URL('https://example.com/public-page'),
      originCacheControl: 'public, max-age=60, no-store',
      fallbackRouteClass: 'public-ssr',
    });

    expect(policyCore(policy)).toEqual({
      kind: 'ssr',
      routeClass: 'private',
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      source: 'origin',
      cacheable: false,
    });
    expect(policy.notes.map((note) => note.code)).toEqual([
      'origin-policy-authoritative',
    ]);
  });

  test('private origin route class overrides cacheable origin headers', () => {
    const policy = effectiveWorkerRoutePolicy({
      requestUrl: new URL('https://example.com/account'),
      originRouteClass: 'private',
      originCacheControl: PUBLIC_SSR_CACHE_CONTROL,
      fallbackRouteClass: 'public-ssr',
      fallbackTaints: [
        {
          code: 'glob-conflict',
          message: 'Route rules disagreed for /account.',
          path: '/account',
        },
      ],
    });

    expect(policyCore(policy)).toEqual({
      kind: 'ssr',
      routeClass: 'private',
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      source: 'glob-conflict',
      cacheable: false,
    });
    expect(policy.taints.map((taint) => taint.code)).toEqual([
      'glob-conflict',
      'glob-conflict',
    ]);
  });

  test('public origin route classes require exact canonical cache-control to stay cacheable', () => {
    const cases: Array<{
      name: string;
      originRouteClass: SiteDriverRouteClass;
      originCacheControl?: string | null;
      fallbackRouteClass: SiteDriverRouteClass;
      expectedKind: 'ssr' | 'api';
      expectedRouteClass: SiteDriverRouteClass;
      expectedCacheControl: string;
      expectedSource: 'origin' | 'default-private';
      expectedCacheable: boolean;
    }> = [
      {
        name: 'public SSR with missing Cache-Control',
        originRouteClass: 'public-ssr',
        fallbackRouteClass: 'public-ssr',
        expectedKind: 'ssr',
        expectedRouteClass: 'private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public SSR with empty Cache-Control',
        originRouteClass: 'public-ssr',
        originCacheControl: '',
        fallbackRouteClass: 'public-ssr',
        expectedKind: 'ssr',
        expectedRouteClass: 'private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public SSR with arbitrary malformed Cache-Control',
        originRouteClass: 'public-ssr',
        originCacheControl: 'cache-this-for-a-while',
        fallbackRouteClass: 'public-ssr',
        expectedKind: 'ssr',
        expectedRouteClass: 'private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public SSR with wrong-class public Cache-Control',
        originRouteClass: 'public-ssr',
        originCacheControl: PUBLIC_STATIC_CACHE_CONTROL,
        fallbackRouteClass: 'public-ssr',
        expectedKind: 'ssr',
        expectedRouteClass: 'private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public SSR with no-store Cache-Control',
        originRouteClass: 'public-ssr',
        originCacheControl: 'no-store',
        fallbackRouteClass: 'public-ssr',
        expectedKind: 'ssr',
        expectedRouteClass: 'private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public API with missing Cache-Control',
        originRouteClass: 'api-public-cache',
        fallbackRouteClass: 'api-public-cache',
        expectedKind: 'api',
        expectedRouteClass: 'api-private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public API with empty Cache-Control',
        originRouteClass: 'api-public-cache',
        originCacheControl: '',
        fallbackRouteClass: 'api-public-cache',
        expectedKind: 'api',
        expectedRouteClass: 'api-private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public API with arbitrary malformed Cache-Control',
        originRouteClass: 'api-public-cache',
        originCacheControl: 'cache-this-for-a-while',
        fallbackRouteClass: 'api-public-cache',
        expectedKind: 'api',
        expectedRouteClass: 'api-private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public API with wrong-class public Cache-Control',
        originRouteClass: 'api-public-cache',
        originCacheControl: PUBLIC_STATIC_CACHE_CONTROL,
        fallbackRouteClass: 'api-public-cache',
        expectedKind: 'api',
        expectedRouteClass: 'api-private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public API with no-store Cache-Control',
        originRouteClass: 'api-public-cache',
        originCacheControl: 'no-store',
        fallbackRouteClass: 'api-public-cache',
        expectedKind: 'api',
        expectedRouteClass: 'api-private',
        expectedCacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
        expectedSource: 'default-private',
        expectedCacheable: false,
      },
      {
        name: 'public SSR with canonical Cache-Control',
        originRouteClass: 'public-ssr',
        originCacheControl: PUBLIC_SSR_CACHE_CONTROL,
        fallbackRouteClass: 'public-ssr',
        expectedKind: 'ssr',
        expectedRouteClass: 'public-ssr',
        expectedCacheControl: PUBLIC_SSR_CACHE_CONTROL,
        expectedSource: 'origin',
        expectedCacheable: true,
      },
      {
        name: 'public API with canonical Cache-Control',
        originRouteClass: 'api-public-cache',
        originCacheControl: PUBLIC_SSR_CACHE_CONTROL,
        fallbackRouteClass: 'api-public-cache',
        expectedKind: 'api',
        expectedRouteClass: 'api-public-cache',
        expectedCacheControl: PUBLIC_SSR_CACHE_CONTROL,
        expectedSource: 'origin',
        expectedCacheable: true,
      },
      {
        name: 'public static with canonical Cache-Control',
        originRouteClass: 'public-static',
        originCacheControl: PUBLIC_STATIC_CACHE_CONTROL,
        fallbackRouteClass: 'public-static',
        expectedKind: 'ssr',
        expectedRouteClass: 'public-static',
        expectedCacheControl: PUBLIC_STATIC_CACHE_CONTROL,
        expectedSource: 'origin',
        expectedCacheable: true,
      },
    ];

    for (const {
      name,
      originRouteClass,
      originCacheControl,
      fallbackRouteClass,
      expectedKind,
      expectedRouteClass,
      expectedCacheControl,
      expectedSource,
      expectedCacheable,
    } of cases) {
      const policy = effectiveWorkerRoutePolicy({
        requestUrl: new URL(`https://example.com/${name.replaceAll(' ', '-')}`),
        originRouteClass,
        originCacheControl,
        fallbackRouteClass,
      });

      expect(policyCore(policy)).toEqual({
        kind: expectedKind,
        routeClass: expectedRouteClass,
        cacheControl: expectedCacheControl,
        source: expectedSource,
        cacheable: expectedCacheable,
      });
    }
  });

  test('missing, malformed, and mismatched fallback policies fail closed unless origin and fallback agree', () => {
    const missingOrigin = effectiveWorkerRoutePolicy({
      requestUrl: new URL('https://example.com/account'),
      fallbackRouteClass: 'private',
    });

    expect(policyCore(missingOrigin)).toEqual({
      kind: 'ssr',
      routeClass: 'private',
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      source: 'default-private',
      cacheable: false,
    });
    expect(missingOrigin.taints.map((taint) => taint.code)).toEqual([
      'glob-fallback-private',
    ]);

    const malformedOrigin = effectiveWorkerRoutePolicy({
      requestUrl: new URL('https://example.com/account'),
      originRouteClass: 'not-a-route-class' as SiteDriverRouteClass,
      originCacheControl: PUBLIC_SSR_CACHE_CONTROL,
      fallbackRouteClass: 'private',
    });

    expect(policyCore(malformedOrigin)).toEqual({
      kind: 'ssr',
      routeClass: 'private',
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      source: 'default-private',
      cacheable: false,
    });

    const conflictingFallback = effectiveWorkerRoutePolicy({
      requestUrl: new URL('https://example.com/account'),
      fallbackRouteClass: 'public-ssr',
      fallbackTaints: [
        {
          code: 'glob-conflict',
          message: 'Conflicting route-rule fallbacks are private.',
          path: '/account',
        },
      ],
    });

    expect(policyCore(conflictingFallback)).toEqual({
      kind: 'ssr',
      routeClass: 'private',
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      source: 'glob-conflict',
      cacheable: false,
    });

    const validPublicOrigin = effectiveWorkerRoutePolicy({
      requestUrl: new URL('https://example.com/public-page'),
      originRouteClass: 'public-ssr',
      originCacheControl: PUBLIC_SSR_CACHE_CONTROL,
      fallbackRouteClass: 'public-ssr',
    });

    expect(policyCore(validPublicOrigin)).toEqual({
      kind: 'ssr',
      routeClass: 'public-ssr',
      cacheControl: PUBLIC_SSR_CACHE_CONTROL,
      source: 'origin',
      cacheable: true,
    });

    const publicClassMismatch = effectiveWorkerRoutePolicy({
      requestUrl: new URL('https://example.com/static-page'),
      originRouteClass: 'public-static',
      originCacheControl: PUBLIC_STATIC_CACHE_CONTROL,
      fallbackRouteClass: 'public-ssr',
    });

    expect(policyCore(publicClassMismatch)).toEqual({
      kind: 'ssr',
      routeClass: 'private',
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      source: 'glob-conflict',
      cacheable: false,
    });
  });
});

describe('parseRoutePolicyManifest', () => {
  test('accepts complete private and public entries', () => {
    const manifest = routePolicyManifestWithEntries([
      completePrivateRoutePolicyEntry(),
      completePublicRoutePolicyEntry(),
    ]);

    expect(parseRoutePolicyManifest(manifest)).toEqual(manifest);
  });

  for (const {
    name,
    manifest,
    expectedError,
  } of malformedRoutePolicyManifestCases) {
    test(`rejects ${name}`, () => {
      expect(() => parseRoutePolicyManifest(manifest)).toThrow(expectedError);
    });
  }
});

describe('isStorableOriginStatus', () => {
  const storable = [200, 201, 204, 206, 299, 301, 302, 307, 308];
  const notStorable = [
    199, 300, 303, 304, 305, 400, 401, 403, 404, 405, 410, 429, 500, 502, 503,
    530,
  ];

  for (const status of storable) {
    test(`${status} is storable`, () => {
      expect(isStorableOriginStatus(status)).toBe(true);
    });
  }

  for (const status of notStorable) {
    test(`${status} is NOT storable`, () => {
      expect(isStorableOriginStatus(status)).toBe(false);
    });
  }

  test('negative proof: heuristically cacheable negatives stay excluded', () => {
    // RFC 9111 §4.2.2 permits caching 404/405/410 heuristically; the owner
    // predicate deliberately refuses them — cached negatives are a separate
    // decision, never a side effect of widening to redirects.
    for (const status of [404, 405, 410]) {
      expect(isStorableOriginStatus(status)).toBe(false);
    }
  });
});
