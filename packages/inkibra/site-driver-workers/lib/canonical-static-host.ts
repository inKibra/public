import type { SiteDriverConfig } from '@inkibra/site-driver-core';

/**
 * One URL per marketing page: a GET or HEAD on a static-site alias host
 * (`staticSiteCanonicalHosts`) moves permanently to its canonical host, path
 * and query kept. Other methods pass through, so nothing a form posts is
 * dropped by a redirect.
 */
export function redirectToCanonicalStaticHost(
  request: Request,
  url: URL,
  config: Pick<SiteDriverConfig, 'staticSiteCanonicalHosts'>,
): Response | undefined {
  const canonical = config.staticSiteCanonicalHosts?.[url.hostname];
  if (!canonical || canonical === url.hostname) return undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
  return new Response(null, {
    status: 301,
    headers: {
      location: `https://${canonical}${url.pathname}${url.search}`,
      'cache-control': 'public, max-age=3600',
    },
  });
}
