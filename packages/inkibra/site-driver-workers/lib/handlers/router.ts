import type { SiteDriverConfig } from '@inkibra/site-driver-core';
import { hasRuntimeAuthorizationQuery } from '@inkibra/site-driver-core/route-policy';
import { getSiteManifest } from '../site-manifest';
import {
  createOriginRequest,
  type RouterCacheProps,
  renderRouterResponse,
} from './router-render';

const AUTH_HEADERS = ['authorization', 'cookie'] as const;

/**
 * Gateway: runs on every request (Wrangler `exports.default.cache.enabled`
 * is `false`) — this is the fail-closed boundary. It resolves tenant/
 * deployment identity and decides whether a request is even eligible to be
 * served from Workers Cache. Credentialed, authorization-query, non-GET, and
 * manifest-unresolvable requests never reach `CachedRouter` (see
 * `./cached-router.ts`) — they are rendered here, uncached, exactly as
 * before this response is computed.
 *
 * Eligible requests are dispatched to the cache-enabled inner entrypoint via
 * `ctx.exports.CachedRouter({ props }).fetch(request)`. On a cache hit
 * there, that call never runs CachedRouter's code — no Worker execution, no
 * origin fetch.
 */
export async function handleRouterRequest(
  request: Request,
  env: Record<string, unknown>,
  ctx: ExecutionContext,
  config: SiteDriverConfig,
): Promise<Response> {
  const url = new URL(request.url);
  const host = url.hostname;
  const runtimeAuth = hasRuntimeAuthorizationQuery(url);
  const requestHasCredentials = AUTH_HEADERS.some((header) =>
    request.headers.has(header),
  );

  const currentManifest =
    request.method === 'GET'
      ? await getSiteManifest(env, config, host, ctx)
      : undefined;

  // `ctx.exports` is typed non-optional, but Workers Cache's ctx.exports
  // self-loopback is a very new platform surface — some runtimes (notably
  // Miniflare as of this writing) don't populate it yet. Guard defensively
  // rather than trust the ambient type: an absent loopback here means
  // "run uncached, exactly like before this migration" — never a crash.
  const cachedRouter = ctx.exports?.CachedRouter;
  const cacheEligible =
    !runtimeAuth &&
    !requestHasCredentials &&
    currentManifest !== undefined &&
    cachedRouter !== undefined;

  if (!cacheEligible) {
    return renderRouterResponse({
      request,
      env,
      ctx,
      config,
      host,
      requestHasCredentials,
      deploymentId: currentManifest?.deploymentId,
      publicRouteRules: currentManifest?.publicRouteRules,
    });
  }

  const props: RouterCacheProps = {
    host,
    deploymentId: currentManifest.deploymentId,
  };
  return cachedRouter({ props }).fetch(request);
}

// Exported for tests and OG self-heal.
export { AUTH_HEADERS, createOriginRequest };
