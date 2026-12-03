import {
  applyEdgePolicyHeaders,
  EDGE_POLICY_HEADER,
  PAGE_PRESENTATION_HEADER,
  type PagePresentationData,
  parseEdgePolicyHeader,
  parsePagePresentationHeader,
  type RoutePolicyRule,
  type SiteDriverConfig,
} from '@inkibra/site-driver-core';
import {
  effectiveWorkerRoutePolicy,
  isPublicCacheableRouteClass,
  isStorableOriginStatus,
  PRIVATE_ROUTE_CACHE_CONTROL,
  type RoutePolicyTaint,
} from '@inkibra/site-driver-core/route-policy';
import {
  getDiscoveryBindingName,
  getPreviewRecordTtlSeconds,
  isNoindexDeployment,
  type RouteClassResolution,
  resolveRouteClassForPathWithDiagnostics,
} from '../config';
import {
  createPagePresentationRecord,
  deletePagePresentationRecord,
  getDiscoveryNamespace,
  putPagePresentationRecord,
  shouldPersistPagePresentationRecord,
} from '../discovery-registry';
import {
  applyForwardedHostToken,
  applyServiceTokenHeaders,
} from '../service-token';

const CLOUDFLARE_SECURITY_COOKIE_NAMES: Record<string, true> = {
  CF_Authorization: true,
  CF_Clearance: true,
};

/** Cache-Tag prefixes for scoped purge — see `CachedRouter.invalidateHost`
 *  in `./cached-router.ts`. */
const CACHE_TAG_HOST_PREFIX = 'site-driver-host:';
const CACHE_TAG_DEPLOYMENT_PREFIX = 'site-driver-deployment:';

/** `ctx.props` carried across the gateway → CachedRouter dispatch. This is
 *  the explicit deployment/tenant keying: Workers Cache includes `ctx.props`
 *  in the cache key, so a manifest publish (new deploymentId) partitions the
 *  cache automatically — no `?__sdg=` query trick needed. */
export type RouterCacheProps = {
  host: string;
  deploymentId: string;
};

/** Cache-Tag values for a host, optionally scoped further to one
 *  deployment. Shared by response tagging (`CachedRouter.fetch`) and purge
 *  (`CachedRouter.invalidateHost`) so the two stay in lockstep — a response
 *  tagged here is exactly what a later purge with the same arguments here
 *  will invalidate. */
export function routerCacheTags(host: string, deploymentId?: string): string[] {
  const tags = [`${CACHE_TAG_HOST_PREFIX}${host}`];
  if (deploymentId) {
    tags.push(`${CACHE_TAG_DEPLOYMENT_PREFIX}${deploymentId}`);
  }
  return tags;
}

/**
 * Proxies to `config.origin` with tenant-identifying X-Forwarded-Host,
 * shapes the response's route-class/cache headers, and persists
 * current-generation public presentation records for feed/sitemap
 * discovery. Shared by the gateway's uncached bypass path
 * (`handleRouterRequest` in `./router.ts`) and `CachedRouter`'s cache-miss
 * path (`./cached-router.ts`) — the exact same policy computation applies
 * either way; `cacheTag` is set only by the cached path, and a
 * credential-tainted response always ends up `Cache-Control: no-store`
 * regardless of caller, so bypass responses are never accidentally
 * cacheable even though this function does not special-case them.
 *
 * Deliberately free of any `cloudflare:workers` import — this module is
 * imported directly by Bun-run unit tests, which cannot resolve that
 * runtime-only specifier. Only `./cached-router.ts` (bundled and run inside
 * a real Workers runtime) imports `WorkerEntrypoint`.
 */
export async function renderRouterResponse(args: {
  request: Request;
  env: Record<string, unknown>;
  ctx: ExecutionContext;
  config: SiteDriverConfig;
  host: string;
  requestHasCredentials: boolean;
  deploymentId: string | undefined;
  publicRouteRules: readonly RoutePolicyRule[] | undefined;
  cacheTag?: string;
}): Promise<Response> {
  const { request, env, ctx, config, host, requestHasCredentials } = args;
  const url = new URL(request.url);
  const fallback = resolveRouteClassForPathWithDiagnostics(
    args.publicRouteRules,
    url.pathname,
  );
  const fallbackTaints = routeClassFallbackTaints(fallback, url.pathname);

  const originRequest = createOriginRequest(request, config.origin, host);
  applyServiceTokenHeaders(originRequest, env);
  applyForwardedHostToken(originRequest, env);
  const originResponse = await fetch(originRequest);

  const headers = cloneResponseHeadersWithoutCloudflareAccessCookies(
    originResponse.headers,
  );
  const responseHasCookies = readSetCookie(headers).length > 0;
  const credentialTainted = requestHasCredentials || responseHasCookies;
  const edgePolicy = parseEdgePolicyHeader(headers.get(EDGE_POLICY_HEADER));
  const effectivePolicy = effectiveWorkerRoutePolicy({
    requestUrl: url,
    originRouteClass: edgePolicy?.routeClass,
    originCacheControl: headers.get('Cache-Control'),
    fallbackRouteClass: fallback.routeClass,
    fallbackTaints,
  });
  // The old `successfulOriginResponse` boolean conflated four jobs; they are
  // deliberately separate facts now:
  //   1. storability   — may the edge STORE this status? (isStorableOriginStatus:
  //                      2xx + intentional redirects; owner: site-driver-core)
  //   2. class/CC retention — may we keep the origin's route class and
  //                      Cache-Control? (storable + credential-free)
  //   3. presentation  — discovery records describe PAGES, so they remain
  //                      strictly 2xx-gated; a storable 302 must never publish
  //                      or retain a presentation record.
  //   4. error shaping — text/plain + nosniff is for ERROR bodies (>= 400),
  //                      not for 3xx responses, which keep their own headers.
  const storableStatus = isStorableOriginStatus(originResponse.status);
  const successfulOriginResponse =
    originResponse.status >= 200 && originResponse.status < 300;
  const originConfirmedCacheable =
    storableStatus &&
    !credentialTainted &&
    effectivePolicy.source === 'origin' &&
    effectivePolicy.cacheable;
  const policyRouteClass =
    storableStatus && !credentialTainted
      ? effectivePolicy.routeClass
      : effectivePolicy.routeClass === 'api-public-cache' ||
          effectivePolicy.routeClass === 'api-private'
        ? 'api-private'
        : 'private';
  const finalRouteClass =
    effectivePolicy.source === 'glob-fallback' &&
    isPublicCacheableRouteClass(policyRouteClass)
      ? 'private'
      : policyRouteClass;
  const finalCacheControl =
    finalRouteClass === effectivePolicy.routeClass &&
    storableStatus &&
    !credentialTainted
      ? effectivePolicy.cacheControl
      : PRIVATE_ROUTE_CACHE_CONTROL;
  const publishablePresentation =
    originConfirmedCacheable && successfulOriginResponse;
  headers.set('Cache-Control', finalCacheControl);
  if (args.cacheTag && originConfirmedCacheable) {
    headers.set('Cache-Tag', args.cacheTag);
  }
  if (originResponse.status >= 400) {
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    headers.set('X-Content-Type-Options', 'nosniff');
  }
  applyEdgePolicyHeaders(headers, {
    ...edgePolicy,
    discoverability: publishablePresentation
      ? edgePolicy?.discoverability
      : undefined,
    routeClass: finalRouteClass,
  });
  headers.set('X-Site-Driver-Route-Class', finalRouteClass);
  if (isNoindexDeployment(config)) {
    headers.set('X-Robots-Tag', 'noindex');
  }

  if (edgePolicy?.canonicalKey) {
    headers.set('X-Site-Driver-Canonical-Key', edgePolicy.canonicalKey);
  }
  const discoverability = publishablePresentation
    ? [
        edgePolicy?.discoverability?.sitemap ? 'sitemap' : undefined,
        edgePolicy?.discoverability?.feed ? 'feed' : undefined,
        edgePolicy?.discoverability?.og ? 'og' : undefined,
      ].filter(
        (value): value is 'sitemap' | 'feed' | 'og' => value !== undefined,
      )
    : [];
  if (discoverability.length > 0) {
    headers.set('X-Site-Driver-Discoverability', discoverability.join(','));
  } else {
    headers.delete('X-Site-Driver-Discoverability');
  }

  const presentation = parsePagePresentationHeader(
    headers.get(PAGE_PRESENTATION_HEADER),
  );
  if (presentation?.title) {
    headers.set('X-Site-Driver-Presentation-Title', presentation.title);
  }

  persistPresentationRecord({
    env,
    config,
    ctx,
    host,
    pathname: url.pathname,
    status: originResponse.status,
    method: request.method,
    presentation,
    publishable: publishablePresentation,
    deploymentId: args.deploymentId,
  });

  return new Response(originResponse.body, {
    status: originResponse.status,
    statusText: originResponse.statusText,
    headers,
  });
}

/**
 * Clone request for origin. Strip any client-provided `X-Forwarded-Host` and
 * set it from the verified hostname so the origin can trust the value.
 */
export function createOriginRequest(
  request: Request,
  originBaseUrl: string,
  host: string,
): Request {
  const incoming = new URL(request.url);
  const target = new URL(incoming.pathname + incoming.search, originBaseUrl);
  const headers = new Headers(request.headers);
  headers.delete('x-forwarded-host');
  headers.set('X-Forwarded-Host', host);
  headers.set('X-Forwarded-Proto', incoming.protocol.replace(':', ''));
  return new Request(target.toString(), {
    method: request.method,
    headers,
    body: request.body,
    redirect: 'manual',
  });
}

function persistPresentationRecord(args: {
  env: Record<string, unknown>;
  config: SiteDriverConfig;
  ctx: ExecutionContext;
  host: string;
  pathname: string;
  status: number;
  method: string;
  presentation: PagePresentationData | undefined;
  publishable: boolean;
  deploymentId: string | undefined;
}): void {
  if (args.method !== 'GET') return;
  const bindingName = getDiscoveryBindingName(args.config);
  const namespace = bindingName
    ? getDiscoveryNamespace(args.env, bindingName)
    : undefined;
  if (!namespace) return;

  if (args.status === 404 || args.status === 410 || !args.publishable) {
    args.ctx.waitUntil(
      deletePagePresentationRecord(namespace, args.host, args.pathname),
    );
    return;
  }

  if (!args.presentation) {
    args.ctx.waitUntil(
      deletePagePresentationRecord(namespace, args.host, args.pathname),
    );
    return;
  }
  if (!args.deploymentId) {
    args.ctx.waitUntil(
      deletePagePresentationRecord(namespace, args.host, args.pathname),
    );
    return;
  }
  if (shouldPersistPagePresentationRecord(args.presentation)) {
    const canonicalUrl =
      args.presentation.canonicalUrl ?? `https://${args.host}${args.pathname}`;
    args.ctx.waitUntil(
      putPagePresentationRecord(
        namespace,
        createPagePresentationRecord({
          host: args.host,
          path: args.pathname,
          canonicalUrl,
          deploymentId: args.deploymentId,
          presentation: args.presentation,
        }),
        getPreviewRecordTtlSeconds(args.config),
      ),
    );
  } else {
    args.ctx.waitUntil(
      deletePagePresentationRecord(namespace, args.host, args.pathname),
    );
  }
}

type HeadersWithSetCookie = Headers & {
  getSetCookie?: () => string[];
};

function readSetCookie(headers: Headers): string[] {
  const withSetCookie = headers as HeadersWithSetCookie;
  if (typeof withSetCookie.getSetCookie === 'function') {
    return withSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function cloneResponseHeadersWithoutCloudflareAccessCookies(
  headers: Headers,
): Headers {
  const cloned = new Headers(headers);
  const setCookies = readSetCookie(headers);
  if (setCookies.length === 0) {
    return cloned;
  }

  cloned.delete('set-cookie');
  for (const setCookie of setCookies) {
    const cookieName = setCookie.match(/^\s*([^=;\s]+)=/)?.[1];
    if (cookieName && CLOUDFLARE_SECURITY_COOKIE_NAMES[cookieName]) {
      continue;
    }
    cloned.append('set-cookie', setCookie);
  }
  return cloned;
}

function routeClassFallbackTaints(
  fallback: RouteClassResolution,
  pathname: string,
): readonly RoutePolicyTaint[] {
  if (fallback.source !== 'conflict-private') {
    return [];
  }

  return [
    {
      code: 'glob-conflict',
      message:
        'Same-specificity route-rule fallback matches disagree; the worker fails closed.',
      path: pathname,
    },
  ];
}
