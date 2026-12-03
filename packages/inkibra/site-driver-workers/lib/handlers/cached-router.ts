import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  decodeSiteDriverConfigBinding,
  type SiteDriverWorkerBindingEnv,
} from '../config';
import { getSiteManifest } from '../site-manifest';
import {
  type RouterCacheProps,
  renderRouterResponse,
  routerCacheTags,
} from './router-render';

/**
 * Cache-enabled inner entrypoint (Workers Cache — see the
 * `exports.CachedRouter.cache.enabled = true` block in the deploy CLI's
 * synthesized wrangler.toml). Cloudflare checks the tiered cache in front of
 * this entrypoint before invoking it; on a HIT this `fetch` never runs, so
 * the origin is never touched. Reached only via
 * `ctx.exports.CachedRouter({ props }).fetch(request)` from
 * `handleRouterRequest` in `./router.ts` — never directly from a route.
 *
 * Isolated in its own module (rather than living beside the gateway) so
 * that `cloudflare:workers` — a runtime-only specifier Bun cannot resolve —
 * is imported only by code that always runs inside a real Workers runtime
 * (bundled into worker.ts, executed under workerd/Miniflare). Bun-run unit
 * tests import the gateway and `renderRouterResponse` directly and never
 * reach this file.
 */
export class CachedRouter extends WorkerEntrypoint<
  SiteDriverWorkerBindingEnv,
  RouterCacheProps
> {
  async fetch(request: Request): Promise<Response> {
    const { host, deploymentId } = this.ctx.props;
    const config = await decodeSiteDriverConfigBinding(
      this.env.SITE_DRIVER_CONFIG_GZIP_BASE64,
    );
    const manifest = await getSiteManifest(this.env, config, host, this.ctx);
    return renderRouterResponse({
      request,
      env: this.env,
      ctx: this.ctx,
      config,
      host,
      requestHasCredentials: false,
      deploymentId,
      publicRouteRules: manifest?.publicRouteRules,
      cacheTag: routerCacheTags(host, deploymentId).join(','),
    });
  }

  /**
   * Scoped purge: invalidates every cached response for one tenant, or one
   * tenant+deployment. Purge is scoped to this entrypoint's own cache by
   * Cloudflare's guarantee — this can never affect another entrypoint's or
   * another tenant's cache. A custom RPC method bypasses the cache
   * automatically, so calling this is never itself cached.
   */
  async invalidateHost(host: string, deploymentId?: string): Promise<void> {
    await this.ctx.cache?.purge({ tags: routerCacheTags(host, deploymentId) });
  }
}
