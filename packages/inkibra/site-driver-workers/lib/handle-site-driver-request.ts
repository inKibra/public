import {
  isFeedPath,
  parseSiteDriverOgImagePath,
  parseSiteDriverPdfPath,
  SITEMAP_PATH,
  type SiteDriverConfig,
} from '@inkibra/site-driver-core';
import { findRouteForRequest, type SiteDriverWorkerEnv } from './config';
import { handleCdnRequest } from './handlers/cdn';
import { handleFeedRequest } from './handlers/feeds';
import { handleOgImageRequest } from './handlers/og';
import { handlePdfRequest } from './handlers/pdf';
import { handleRouterRequest } from './handlers/router';
import { handleSiteAssetsRequest } from './handlers/site-assets';
import { handleSitemapRequest } from './handlers/sitemap';
import { handleStaticSiteRequest } from './handlers/static-site';

/**
 * Path-convention and route-table dispatch, shared by the deployed default
 * entrypoint and tests. The `staticSite` route is the SEB-loader lane for
 * handler-backed root assets on marketing hosts: Pages is tried first, then a
 * manifest-authorized public pathname may fall through to the router, replacing
 * Phase 7 deploy-derived exact-path routes.
 * Deliberately NOT exported from `worker.ts` — every named export of that
 * module becomes a required `ctx.exports` key via `Cloudflare.GlobalProps.mainModule`
 * (see `worker-configuration.d.ts`), and this is an internal dispatch helper, not
 * a Workers Cache entrypoint.
 */
export async function handleSiteDriverRequest(
  request: Request,
  env: SiteDriverWorkerEnv,
  ctx: ExecutionContext,
  config: SiteDriverConfig,
): Promise<Response> {
  const url = new URL(request.url);

  if (config.excludeHostnames?.includes(url.hostname)) {
    return new Response('Host not handled', { status: 404 });
  }

  // Strip any client-provided X-Forwarded-Host before anything else.
  // Downstream code reads the verified hostname from url.hostname.
  stripForwardedHostHeader(request);

  // Path-convention dispatch: generated artifacts → feeds → sitemap. These run
  // before the route-table lookup so they work regardless of which worker route
  // handler they would otherwise resolve to.
  if (parseSiteDriverOgImagePath(url.pathname)) {
    const response = await handleOgImageRequest(request, env, ctx, config);
    if (response) return response;
  }
  if (parseSiteDriverPdfPath(url.pathname)) {
    const response = await handlePdfRequest(request, env, ctx, config);
    if (response) return response;
  }
  if (isFeedPath(url.pathname)) {
    return handleFeedRequest(request, env, ctx, config);
  }
  if (url.pathname === SITEMAP_PATH) {
    return handleSitemapRequest(request, env, ctx, config);
  }

  const route = findRouteForRequest(config, url);
  switch (route?.handler) {
    case 'cdn':
      return handleCdnRequest(request, env, ctx, config);
    case 'siteAssets':
      return handleSiteAssetsRequest(request, env, config);
    case 'staticSite':
      return handleStaticSiteRequest(request, env, ctx, config);
    default:
      return handleRouterRequest(request, env, ctx, config);
  }
}

function stripForwardedHostHeader(request: Request): void {
  // Cloudflare Workers permit Request header mutation on the inbound request.
  // Strip any client-provided `X-Forwarded-Host` so downstream handlers
  // cannot be tricked into trusting a forged value. All handlers derive the
  // tenant-identifying host from `url.hostname` directly.
  try {
    request.headers.delete('x-forwarded-host');
  } catch {
    // If the runtime rejects mutation, downstream still reads url.hostname;
    // the forged header is simply ignored because nothing consumes it.
  }
}
