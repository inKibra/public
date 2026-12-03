import { describe, expect, test } from 'bun:test';
import type { RoutePolicyManifestEntry } from './artifacts';
import {
  buildSiteDriverSiteManifest,
  parseSiteDriverSiteManifest,
  toPublicRouteRules,
} from './site-manifest';

function routePolicyEntry(
  pattern: string,
  routeClass: RoutePolicyManifestEntry['routeClass'],
): RoutePolicyManifestEntry {
  return {
    kind: 'ssr',
    pattern,
    routeClass,
    cacheControl: 'public, max-age=60',
    publicIntent: true,
    clean: true,
    servedBy: 'router',
    taints: [],
    notes: [],
  };
}

describe('buildSiteDriverSiteManifest', () => {
  test('returns the literal-preserving manifest on the valid path', () => {
    const input = {
      deploymentId: 'deploy-2026-07-31' as const,
      siteName: 'Example Site' as const,
      canonicalHost: 'www.example.test' as const,
      feeds: [
        {
          key: 'main',
          path: '/feed-main.xml',
          format: 'rss' as const,
          title: 'Main feed',
          visibility: 'public' as const,
        },
      ],
    };

    const manifest = buildSiteDriverSiteManifest(input);

    expect(manifest).toBe(input);
    expect(manifest).toEqual(input);
    const deploymentId: 'deploy-2026-07-31' = manifest.deploymentId;
    const siteName: 'Example Site' = manifest.siteName;
    expect(deploymentId).toBe('deploy-2026-07-31');
    expect(siteName).toBe('Example Site');
  });

  test('rejects an empty deploymentId', () => {
    expect(() => buildSiteDriverSiteManifest({ deploymentId: '' })).toThrow(
      /deploymentId/i,
    );
  });

  test('rejects feed paths outside the reserved feed convention', () => {
    expect(() =>
      buildSiteDriverSiteManifest({
        deploymentId: 'deploy-1',
        feeds: [
          {
            key: 'main',
            path: '/feeds/main.xml',
            format: 'rss',
            title: 'Main feed',
          },
        ],
      }),
    ).toThrow(/invalid feed path/i);
  });

  test('rejects duplicate feed keys', () => {
    expect(() =>
      buildSiteDriverSiteManifest({
        deploymentId: 'deploy-1',
        feeds: [
          {
            key: 'main',
            path: '/feed-main.xml',
            format: 'rss',
            title: 'Main feed',
          },
          {
            key: 'main',
            path: '/feed-updates.xml',
            format: 'atom',
            title: 'Updates feed',
          },
        ],
      }),
    ).toThrow(/duplicate.*feed key|feed key.*duplicate/i);
  });

  test('rejects URL-shaped canonicalHost values', () => {
    expect(() =>
      buildSiteDriverSiteManifest({
        deploymentId: 'deploy-1',
        canonicalHost: 'https://www.example.test',
      }),
    ).toThrow(/canonicalHost/i);
  });

  test('accepts a public-only rules allowlist', () => {
    const manifest = buildSiteDriverSiteManifest({
      deploymentId: 'deploy-1',
      publicRouteRules: [
        { pattern: '/blog/:slug', routeClass: 'public-ssr' },
        { pattern: '/dist/*', routeClass: 'public-static' },
      ],
    });
    expect(manifest.publicRouteRules).toHaveLength(2);
  });

  test('rejects non-rooted publicRouteRules patterns', () => {
    expect(() =>
      buildSiteDriverSiteManifest({
        deploymentId: 'deploy-1',
        publicRouteRules: [{ pattern: 'blog/*', routeClass: 'public-ssr' }],
      }),
    ).toThrow(/rooted/i);
  });

  test('rejects non-public classes on the wire', () => {
    expect(() =>
      buildSiteDriverSiteManifest({
        deploymentId: 'deploy-1',
        publicRouteRules: [{ pattern: '/account', routeClass: 'private' }],
      }),
    ).toThrow(/PUBLIC classes only/);
  });

  test('rejects publicRouteRules targeting reserved paths', () => {
    for (const pattern of [
      '/.well-known/site-driver.json',
      '/sitemap.xml',
      '/feed-main.xml',
    ]) {
      expect(() =>
        buildSiteDriverSiteManifest({
          deploymentId: 'deploy-1',
          publicRouteRules: [{ pattern, routeClass: 'public-ssr' }],
        }),
      ).toThrow(/reserved path/i);
    }
  });
});

describe('parseSiteDriverSiteManifest', () => {
  test('returns shape Err for non-JSON recursive values and invariant Err for valid wire data', () => {
    const shapeInvalid: unknown = {
      deploymentId: 'deploy-1',
      webManifest: { content: { unsafe: () => 'not JSON' } },
    };
    const shapeResult = parseSiteDriverSiteManifest(shapeInvalid);

    expect(shapeResult.isErr()).toBe(true);
    expect(shapeResult.isErr() ? shapeResult.error.kind : undefined).toBe(
      'shape',
    );

    const invariantInvalid: unknown = {
      deploymentId: 'deploy-1',
      feeds: [
        {
          key: 'main',
          path: '/feed-main.xml',
          format: 'rss',
          title: 'Main',
        },
        {
          key: 'main',
          path: '/feed-updates.xml',
          format: 'atom',
          title: 'Updates',
        },
      ],
    };
    const invariantResult = parseSiteDriverSiteManifest(invariantInvalid);

    expect(invariantResult.isErr()).toBe(true);
    if (!invariantResult.isErr()) {
      throw new Error('Expected duplicate feed key to produce an error');
    }
    expect(invariantResult.error.kind).toBe('invariant');
    if (invariantResult.error.kind !== 'invariant') {
      throw new Error(
        'Expected duplicate feed key to produce an invariant error',
      );
    }
    expect(invariantResult.error.message).toMatch(/duplicate feed key/i);
  });
});

describe('toPublicRouteRules', () => {
  test('deduplicates identical pattern and route-class pairs', () => {
    expect(
      toPublicRouteRules([
        routePolicyEntry('/blog/:slug', 'public-ssr'),
        routePolicyEntry('/blog/:slug', 'public-ssr'),
      ]),
    ).toEqual([{ pattern: '/blog/:slug', routeClass: 'public-ssr' }]);
  });

  test('rejects a pattern that maps to conflicting route classes', () => {
    expect(() =>
      toPublicRouteRules([
        routePolicyEntry('/account', 'private'),
        routePolicyEntry('/account', 'public-ssr'),
      ]),
    ).toThrow(/pattern|route.?class|conflict/i);
  });

  test('sorts output deterministically and drops non-public classes', () => {
    const shuffledEntries = [
      routePolicyEntry('/z-last', 'public-static'),
      routePolicyEntry('/a-first', 'public-ssr'),
      routePolicyEntry('/m-middle', 'private'),
    ];

    // /m-middle is private: conflict detection sees it, the WIRE drops it —
    // the manifest is a positive allowlist with private default at the edge.
    expect(toPublicRouteRules(shuffledEntries)).toEqual([
      { pattern: '/a-first', routeClass: 'public-ssr' },
      { pattern: '/z-last', routeClass: 'public-static' },
    ]);
  });
});
