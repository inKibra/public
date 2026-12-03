/**
 * Origin route-policy and static-file helpers shared by the legacy config
 * router and the host-graph router. ONE implementation: the cutover's
 * byte-equivalence claims rest on both routers stamping responses through
 * the same functions, not on two copies kept in sync.
 */

import { isRuntimeAssetDescriptor, type RuntimeAssetDescriptor } from './asset';
import { applyRoutePolicyResponseHeaders } from '@inkibra/site-driver-core/headers';
import type { OriginRoutePolicy } from '@inkibra/site-driver-core/route-policy';
import {
  cacheControlForbidsStorage,
  isStorableOriginStatus,
  privateOriginRoutePolicy,
  publicOriginRoutePolicy,
} from '@inkibra/site-driver-core/route-policy';

export function routerPrivatePolicy(
  request: Request,
  message: string,
): OriginRoutePolicy {
  return privateOriginRoutePolicy({
    kind: 'ssr',
    routeClass: 'private',
    taints: [
      {
        code: 'private-default',
        message,
        path: new URL(request.url).pathname,
      },
    ],
  });
}

export function routerStaticPolicy(
  request: Request,
  response: Response,
): OriginRoutePolicy {
  if (cacheControlForbidsStorage(response.headers.get('Cache-Control'))) {
    return routerPrivatePolicy(
      request,
      'Static response explicitly forbids storage.',
    );
  }
  return publicOriginRoutePolicy({
    kind: 'ssr',
    routeClass: 'public-static',
  });
}

/**
 * Domain assets are public cacheable documents by definition — favicons,
 * client manifests, `.well-known` files. The handler type only receives the
 * verified hostname (never the Request), so per-user variance is
 * unrepresentable; anything stateful must be a backend route (see
 * `createWebhookHandler`). The policy is derived from the ACTUAL response on
 * every branch (redirects included — the 302 is constructed before policy):
 * a response that explicitly forbids storage, or whose status is not
 * storable (isStorableOriginStatus: 2xx + intentional redirects), degrades
 * to private/no-store so the origin never claims public on a response the
 * edge would refuse to store.
 */
export function routerDomainAssetPolicy(
  request: Request,
  response: Response,
  options?: { immutable?: boolean },
): OriginRoutePolicy {
  if (cacheControlForbidsStorage(response.headers.get('Cache-Control'))) {
    return routerPrivatePolicy(
      request,
      'Domain asset response explicitly forbids storage.',
    );
  }
  if (!isStorableOriginStatus(response.status)) {
    return routerPrivatePolicy(
      request,
      'Domain asset response status is not storable.',
    );
  }
  // A descriptor whose public URL is content-hashed serves bytes that can
  // never change at this path: classify public-static so the canonical
  // immutable Cache-Control applies. Everything else keeps the mutable
  // public-ssr sentinel.
  if (options?.immutable) {
    return publicOriginRoutePolicy({
      kind: 'ssr',
      routeClass: 'public-static',
    });
  }
  return publicOriginRoutePolicy({ kind: 'ssr', routeClass: 'public-ssr' });
}

/**
 * Domain assets are public documents served through shared caches — a
 * Set-Cookie on one is always a bug (per-user state belongs on backend
 * routes). Strip and log rather than let a cookie leak into a publicly
 * cached response.
 */
export function stripDomainAssetCookies(
  response: Response,
  pathname: string,
): Response {
  if (!response.headers.has('Set-Cookie')) {
    return response;
  }
  console.error(
    '[Router] Domain asset response attempted to set cookies; stripped',
    {
      path: pathname,
    },
  );
  try {
    response.headers.delete('Set-Cookie');
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.delete('Set-Cookie');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export function applyRouterRoutePolicy(
  response: Response,
  policy: OriginRoutePolicy,
): Response {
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

/**
 * Serve one domain asset through a runtime-provided descriptor reader or a
 * platform-neutral hostname responder.
 */
export async function serveDomainAsset(
  request: Request,
  asset: unknown,
  hostname: string,
  host: string,
  serveDescriptor: (
    request: Request,
    descriptor: RuntimeAssetDescriptor,
  ) => Response | Promise<Response>,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (isRuntimeAssetDescriptor(asset)) {
    const assetResponse = await serveDescriptor(request, asset);
    const servedAtHashedName =
      asset.immutable &&
      pathname.split('/').pop() === asset.url.split('/').pop();
    return applyRouterRoutePolicy(
      assetResponse,
      routerDomainAssetPolicy(request, assetResponse, {
        immutable: servedAtHashedName,
      }),
    );
  }

  if (typeof asset === 'function') {
    const handler = asset as (ctx: {
      hostname: string;
      host: string;
      request: Request;
    }) => Response | Promise<Response>;
    const assetResponse = await handler({ hostname, host, request });
    return applyRouterRoutePolicy(
      stripDomainAssetCookies(assetResponse, pathname),
      routerDomainAssetPolicy(request, assetResponse),
    );
  }

  console.error('[Router] Domain asset value is not servable', {
    path: pathname,
  });
  const invalidResponse = new Response('Domain asset misconfigured', {
    status: 500,
    headers: { 'Content-Type': 'text/plain' },
  });
  return applyRouterRoutePolicy(
    invalidResponse,
    routerDomainAssetPolicy(request, invalidResponse),
  );
}
