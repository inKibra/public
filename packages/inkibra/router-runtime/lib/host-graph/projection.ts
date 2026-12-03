/**
 * Pure policy projection over a host graph.
 *
 * host graph → per-host `RoutePolicyManifestEntry[]`, derived exclusively
 * from mount KINDS and mount PATHS — never from member names. Output is
 * canonically sorted, so permuting a host's member declaration order can
 * never change the projection (the permutation suite pins this).
 *
 * The projection is a positive public-cache allowlist: webhook mounts and
 * private members contribute their explicit private entries or nothing at
 * all; the edge defaults private for anything unlisted.
 */

import {
  collectApiRoutePolicyEntries,
  collectAppRoutePolicyEntries,
} from '@inkibra/router';
import type { RoutePolicyManifestEntry } from '@inkibra/site-driver-core/artifacts';
import { cacheControlForRouteClass } from '@inkibra/site-driver-core/route-policy';
import type { HostGraph } from './host';
import type { AnyMount } from './mounts';

const PUBLIC_SSR_CACHE_CONTROL = cacheControlForRouteClass('public-ssr');
const PUBLIC_STATIC_CACHE_CONTROL = cacheControlForRouteClass('public-static');

/**
 * Project every static host of the graph. Dynamic sources resolve hosts at
 * request time; their policies are published per-host by the serving member
 * (they cannot be statically enumerated here, and must not be guessed).
 */
export function projectHostRoutePolicies(
  graph: HostGraph,
): Readonly<Record<string, readonly RoutePolicyManifestEntry[]>> {
  const byHost: Record<string, readonly RoutePolicyManifestEntry[]> = {};
  for (const [hostname, host] of Object.entries(graph.hosts)) {
    const entries: RoutePolicyManifestEntry[] = [];
    for (const assetPath of Object.keys(host.assets)) {
      entries.push(publicSsrPathEntry(`/${assetPath}`, 'host root asset'));
    }
    for (const [mountPath, member] of Object.entries(host.mounts)) {
      entries.push(...projectMount(mountPath, member));
    }
    // Canonical sort: permuting member declaration order can never change
    // the projection (entry identity = pattern/method/kind/routeName).
    byHost[hostname] = [...entries].sort((left, right) => {
      const leftKey = `${left.pattern ?? left.path ?? ''}\u0000${left.method ?? ''}\u0000${left.kind}\u0000${left.routeName ?? ''}`;
      const rightKey = `${right.pattern ?? right.path ?? ''}\u0000${right.method ?? ''}\u0000${right.kind}\u0000${right.routeName ?? ''}`;
      return leftKey.localeCompare(rightKey);
    });
  }
  return byHost;
}

/** Resolve a mount-relative asset key to a host-absolute path. Named
 *  because the '/'-mount case is non-obvious: '/' + 'a.js' = '/a.js',
 *  while '/tt' + 'a.js' = '/tt/a.js'. */
function joinMountPath(mountPath: string, relativeKey: string): string {
  return mountPath === '/' ? `/${relativeKey}` : `${mountPath}/${relativeKey}`;
}

function projectMount(
  mountPath: string,
  member: AnyMount,
): RoutePolicyManifestEntry[] {
  switch (member.kind) {
    case 'app': {
      const surface = member.frontend.surface;
      const assetEntries = Object.keys(member.frontend.assets).map((key) =>
        publicSsrPathEntry(joinMountPath(mountPath, key), 'frontend asset'),
      );
      if ('app' in surface) {
        // The mount RELATIONSHIP owns the mount path; the app's inner
        // mountPath is superseded by where the host actually mounted it.
        const entries = collectAppRoutePolicyEntries({
          appId: surface.app.appId,
          mountPath,
          routes: surface.app.routes,
        });
        const treeBase = surface.app.mountPath;
        if (treeBase !== undefined && treeBase !== mountPath) {
          // The tree is rooted elsewhere than the host mounted it (e.g. a
          // root-mounted app whose tree self-addresses under '/ink'): both
          // pattern roots serve, so both are projected. ABSENCE of the
          // surface mountPath means "the tree addresses at the mount key" —
          // the common case declares the fact zero extra times.
          entries.push(
            ...collectAppRoutePolicyEntries({
              appId: surface.app.appId,
              mountPath: treeBase,
              routes: surface.app.routes,
            }),
          );
        }
        return [...entries, ...assetEntries];
      }
      return [rawSurfaceEntry(mountPath, surface.routeClass), ...assetEntries];
    }
    case 'raw':
      return [rawSurfaceEntry(mountPath, member.routeClass)];
    case 'file':
      return [publicSsrPathEntry(mountPath, 'file mount')];
    case 'script':
      // Loader scripts are mutable at their stable path: public-ssr. Their
      // embed CORS headers are serving semantics, not cache policy.
      return [publicSsrPathEntry(mountPath, 'script mount')];
    case 'document':
      return member.routeClass === 'public-ssr'
        ? [publicSsrPathEntry(mountPath, 'document mount')]
        : [privatePathEntry(mountPath, 'document mount declared private')];
    case 'published': {
      const pattern = mountPath === '/' ? '/*' : `${mountPath}/*`;
      return [
        {
          kind: 'ssr',
          pattern,
          hydration: 'static',
          routeClass: 'public-static',
          cacheControl: PUBLIC_STATIC_CACHE_CONTROL,
          publicIntent: true,
          clean: true,
          servedBy: 'router',
          taints: [],
          notes: [
            {
              code: 'explicit-route-source',
              message:
                'Published subtree: content-hashed objects, immutable at their paths.',
              pattern,
            },
          ],
        },
      ];
    }
    case 'apis':
      return collectApiRoutePolicyEntries({
        apiRoutes: member.backend.apiRoutes,
        eventStreamRoutes: member.backend.eventStreamRoutes,
      });
    case 'webhook':
      // Positive allowlist: webhooks are never publicly cacheable. Their
      // explicit private entries are still published (path-derived, from
      // the backend's static webhook route decls at THIS mount path) so the
      // edge rule set and the origin agree on the private classification.
      return member.backend.webhookRoutes
        .filter((route) => route.path === mountPath)
        .map((route) => webhookPrivateEntry(route));
  }
}

function rawSurfaceEntry(
  pattern: string,
  routeClass: 'public-ssr' | 'private',
): RoutePolicyManifestEntry {
  if (routeClass === 'private') {
    return privatePathEntry(pattern, 'raw surface declared private');
  }
  return {
    kind: 'ssr',
    pattern,
    hydration: 'client',
    routeClass: 'public-ssr',
    cacheControl: PUBLIC_SSR_CACHE_CONTROL,
    publicIntent: true,
    clean: true,
    servedBy: 'router',
    taints: [],
    notes: [
      {
        code: 'explicit-route-source',
        message: 'Raw surface: no route tree; class declared at definition.',
        pattern,
      },
    ],
  };
}

function publicSsrPathEntry(
  pattern: string,
  source: string,
): RoutePolicyManifestEntry {
  return {
    kind: 'ssr',
    pattern,
    hydration: 'static',
    routeClass: 'public-ssr',
    cacheControl: PUBLIC_SSR_CACHE_CONTROL,
    publicIntent: true,
    clean: true,
    servedBy: 'router',
    taints: [],
    notes: [
      {
        code: 'explicit-route-source',
        message: `Derived from host graph (${source}); mutable at a stable path.`,
        pattern,
      },
    ],
  };
}

function privatePathEntry(
  pattern: string,
  reason: string,
): RoutePolicyManifestEntry {
  return {
    kind: 'ssr',
    pattern,
    hydration: 'client',
    routeClass: 'private',
    cacheControl: 'no-store',
    publicIntent: false,
    clean: false,
    servedBy: 'router',
    taints: [
      {
        code: 'explicit-private',
        message: reason,
        pattern,
      },
    ],
    notes: [],
  };
}

function webhookPrivateEntry(route: {
  readonly method: string;
  readonly path: string;
}): RoutePolicyManifestEntry {
  return {
    kind: 'api',
    path: route.path,
    pattern: route.path,
    method: route.method,
    routeClass: 'api-private',
    cacheControl: 'no-store',
    publicIntent: false,
    clean: false,
    servedBy: 'backend',
    taints: [
      {
        code: 'explicit-private',
        message: 'Webhook mount: private by construction.',
        path: route.path,
      },
    ],
    notes: [
      {
        code: 'explicit-route-source',
        message:
          'Derived from host graph (webhook mount); not an App/API route definition.',
        pattern: route.path,
      },
    ],
  };
}
