import {
  decodeSiteDriverConfigBinding,
  type SiteDriverWorkerBindingEnv,
} from './lib/config';
import { handleSiteDriverRequest } from './lib/handle-site-driver-request';
import { CachedRouter } from './lib/handlers/cached-router';

export default {
  async fetch(
    request: Request,
    env: SiteDriverWorkerBindingEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const config = await decodeSiteDriverConfigBinding(
      env.SITE_DRIVER_CONFIG_GZIP_BASE64,
    );
    return handleSiteDriverRequest(request, env, ctx, config);
  },
};

// Cache-enabled inner entrypoint (Workers Cache, see wrangler `exports`
// config). Re-exported here — not just from lib/handlers/cached-router —
// because Workers Cache's `ctx.exports` typing and Wrangler's `exports` map
// both key off this module's own top-level exports. This module's exports
// are deliberately limited to `default` and `CachedRouter` — every named
// export here becomes a required `ctx.exports` key via
// `Cloudflare.GlobalProps.mainModule` in `worker-configuration.d.ts`, so
// internal dispatch logic lives in `./lib/handle-site-driver-request.ts`
// instead of being exported from this file.
export { CachedRouter };
