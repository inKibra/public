import { describe, expect, test } from 'bun:test';
import type { DenzelAssetDescriptor } from '@inkibra/build-pack';
import { createAppRouteTree } from '@inkibra/router';
import { cacheControlForRouteClass } from '@inkibra/site-driver-core/route-policy';
import {
  defineBackend,
  defineFrontend,
  defineHost,
  defineHosts,
  mount,
  projectHostRoutePolicies,
} from '../lib/host-graph/index';

const PlainPage = () => null;

function descriptor(name: string): DenzelAssetDescriptor {
  return {
    kind: 'denzel-asset',
    url: `/${name}`,
    sourcePath: `/tmp/${name}`,
    contentType: 'application/json',
    immutable: false,
  };
}

function frontend(input: {
  appId: string;
  mountPath: string;
  assets?: Readonly<Record<string, DenzelAssetDescriptor>>;
}) {
  const routes = createAppRouteTree({})
    .public()
    .page({ component: PlainPage })
    .outlets(() => ({}));
  return defineFrontend({
    name: `${input.appId}-frontend`,
    surface: {
      app: {
        appId: input.appId,
        mountPath: input.mountPath,
        routes,
      },
    },
    assets: input.assets,
    contextCodecs: {},
    render: () => async () => new Response('fixture'),
  });
}

describe('host graph projection extensions', () => {
  test('projects only mount-matching webhook routes as private backend API entries', () => {
    const matchingBackend = defineBackend({
      name: 'matching-webhook-backend',
      apiRoutes: {},
      webhookRoutes: [{ method: 'POST', path: '/hooks/incoming' }],
      handlers: () => ({ apiHandlers: {} }),
    });
    const matchingGraph = defineHosts({
      hosts: {
        'webhook.example': defineHost({
          mounts: { '/hooks/incoming': mount.webhook(matchingBackend) },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    });
    const matchingEntries =
      projectHostRoutePolicies(matchingGraph)['webhook.example'] ?? [];

    expect(matchingEntries).toHaveLength(1);
    expect(matchingEntries[0]).toMatchObject({
      kind: 'api',
      path: '/hooks/incoming',
      pattern: '/hooks/incoming',
      method: 'POST',
      routeClass: 'api-private',
      cacheControl: 'no-store',
      publicIntent: false,
      clean: false,
      servedBy: 'backend',
    });
    expect(matchingEntries[0]?.taints.map((taint) => taint.code)).toEqual([
      'explicit-private',
    ]);
    expect(matchingEntries[0]?.notes.map((note) => note.code)).toEqual([
      'explicit-route-source',
    ]);

    const nonMatchingBackend = defineBackend({
      name: 'non-matching-webhook-backend',
      apiRoutes: {},
      webhookRoutes: [{ method: 'POST', path: '/hooks/elsewhere' }],
      handlers: () => ({ apiHandlers: {} }),
    });
    const nonMatchingGraph = defineHosts({
      hosts: {
        'webhook-mismatch.example': defineHost({
          mounts: { '/hooks/incoming': mount.webhook(nonMatchingBackend) },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    });
    expect(
      projectHostRoutePolicies(nonMatchingGraph)['webhook-mismatch.example'],
    ).toEqual([]);
  });

  test('projects frontend assets relative to both non-root and root app mounts', () => {
    const assetFrontend = frontend({
      appId: 'asset-app',
      mountPath: '/',
      assets: { 'x/manifest.json': descriptor('manifest.json') },
    });
    const graph = defineHosts({
      hosts: {
        'asset-mount.example': defineHost({
          mounts: { '/foo': mount.app(assetFrontend) },
        }),
        'asset-root.example': defineHost({
          mounts: { '/': mount.app(assetFrontend) },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    });

    const fooEntries =
      projectHostRoutePolicies(graph)['asset-mount.example'] ?? [];
    const rootEntries =
      projectHostRoutePolicies(graph)['asset-root.example'] ?? [];
    const fooAssetEntries = fooEntries.filter(
      (entry) => entry.pattern === '/foo/x/manifest.json',
    );
    const rootAssetEntries = rootEntries.filter(
      (entry) => entry.pattern === '/x/manifest.json',
    );

    expect(fooAssetEntries).toHaveLength(1);
    expect(fooAssetEntries[0]).toMatchObject({
      kind: 'ssr',
      pattern: '/foo/x/manifest.json',
      routeClass: 'public-ssr',
    });
    expect(rootAssetEntries).toHaveLength(1);
    expect(rootAssetEntries[0]).toMatchObject({
      kind: 'ssr',
      pattern: '/x/manifest.json',
      routeClass: 'public-ssr',
    });
  });

  test('projects app trees at both roots only when the host mount differs from app mountPath', () => {
    const inkApp = frontend({ appId: 'ink-app', mountPath: '/ink' });
    const graph = defineHosts({
      hosts: {
        'dual-root.example': defineHost({
          mounts: { '/': mount.app(inkApp) },
        }),
        'aligned-root.example': defineHost({
          mounts: { '/ink': mount.app(inkApp) },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    });

    const dualRootEntries =
      projectHostRoutePolicies(graph)['dual-root.example'] ?? [];
    const alignedEntries =
      projectHostRoutePolicies(graph)['aligned-root.example'] ?? [];
    const dualRootPatterns = dualRootEntries.map(
      (entry) => entry.pattern ?? entry.path,
    );
    const alignedPatterns = alignedEntries.map(
      (entry) => entry.pattern ?? entry.path,
    );

    expect(dualRootPatterns).toEqual(expect.arrayContaining(['/', '/ink']));
    expect(dualRootPatterns.filter((pattern) => pattern === '/')).toHaveLength(
      1,
    );
    expect(
      dualRootPatterns.filter((pattern) => pattern === '/ink'),
    ).toHaveLength(1);
    expect(alignedPatterns).toEqual(['/ink']);
  });

  test('published mounts retain their asset inventory while projecting one public-static subtree', () => {
    const assets = [
      descriptor('favicon.json'),
      descriptor('manifest.json'),
    ] as const;
    const graph = defineHosts({
      hosts: {
        'published.example': defineHost({
          mounts: { '/dist': mount.published({ assets }) },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    });
    const publishedMount = graph.hosts['published.example'].mounts['/dist'];

    expect(publishedMount).toMatchObject({ kind: 'published' });
    expect(publishedMount.assets).toEqual(assets);

    const entries = projectHostRoutePolicies(graph)['published.example'] ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'ssr',
      pattern: '/dist/*',
      routeClass: 'public-static',
      cacheControl: cacheControlForRouteClass('public-static'),
      publicIntent: true,
      clean: true,
      servedBy: 'router',
    });
  });
});
