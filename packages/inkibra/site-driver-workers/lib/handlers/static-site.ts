import {
  agentMarkdownHeaders,
  agentMarkdownPath,
  prefersAgentMarkdown,
  type SiteDriverConfig,
} from '@inkibra/site-driver-core';
import { matchesPathPattern } from '../config';
import { getSiteManifest } from '../site-manifest';
import { handleRouterRequest } from './router';
/**
 * Static-site handler: proxy the request to `config.staticSiteOrigin` (e.g. a
 * Cloudflare Pages project). This is the SEB-loader lane for handler-backed
 * root assets on marketing hosts, replacing Phase 7 deploy-derived exact-path
 * routes: a GET/HEAD response that cannot satisfy the requester falls through
 * to the router when the per-host manifest authorizes the pathname as public.
 *
 * "Cannot satisfy" is either a real 404 OR the SPA-fallback signature — the
 * static origin answered `text/html` to a request whose Accept header never
 * asked for HTML (Pages projects serve their index shell with 200 for EVERY
 * unknown path, so a script/JSON fetch swallowed by the shell is the only
 * observable "miss"). Document navigations (Accept: text/html) and real
 * static assets (non-HTML content types, e.g. favicons) never fall through.
 */
/**
 * The static site's own `/sitemap.xml`, when it publishes one (an XML 200);
 * otherwise undefined and the Site Driver's generated sitemap answers.
 */
export async function fetchStaticSiteSitemap(
  request: Request,
  config: SiteDriverConfig,
): Promise<Response | undefined> {
  if (!config.staticSiteOrigin) return undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
  const response = await fetch(
    new Request(new URL('/sitemap.xml', config.staticSiteOrigin).toString(), {
      method: request.method,
    }),
  );
  const contentType = (
    response.headers.get('content-type') ?? ''
  ).toLowerCase();
  return response.ok && contentType.includes('xml') ? response : undefined;
}

/**
 * A page's Markdown copy for an agent that sends `Accept: text/markdown`:
 * the static site publishes it beside the page as `<path>.md` (`/index.md`
 * for `/`). Undefined when the page has none, so the HTML answers.
 */
async function staticMarkdownCopy(
  request: Request,
  url: URL,
  config: SiteDriverConfig & { staticSiteOrigin: string },
): Promise<Response | undefined> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
  if (/\.[a-z0-9]+$/iu.test(url.pathname)) return undefined;
  if (!prefersAgentMarkdown(request.headers.get('accept'))) return undefined;
  const copy = await fetch(
    new Request(
      new URL(
        agentMarkdownPath(url.pathname),
        config.staticSiteOrigin,
      ).toString(),
      { method: request.method },
    ),
  );
  if (!copy.ok) return undefined;
  const headers = new Headers(copy.headers);
  agentMarkdownHeaders(`${url.origin}${url.pathname}`, 'accept').forEach(
    (value, key) => headers.set(key, value),
  );
  return new Response(copy.body, { status: 200, headers });
}

export async function handleStaticSiteRequest(
  request: Request,
  env: Record<string, unknown>,
  ctx: ExecutionContext,
  config: SiteDriverConfig,
): Promise<Response> {
  if (!config.staticSiteOrigin) {
    return new Response(
      'Site Driver misconfigured: staticSiteOrigin missing for staticSite route',
      { status: 500 },
    );
  }
  const url = new URL(request.url);
  const markdown = await staticMarkdownCopy(request, url, {
    ...config,
    staticSiteOrigin: config.staticSiteOrigin,
  });
  if (markdown) return markdown;
  const target = new URL(url.pathname + url.search, config.staticSiteOrigin);
  // Reuse the inbound method/headers/body; the static origin serves purely by
  // path, so no tenant-identifying header is forwarded.
  const pagesResponse = await fetch(new Request(target.toString(), request));
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return pagesResponse;
  }
  const pagesContentType = (
    pagesResponse.headers.get('content-type') ?? ''
  ).toLowerCase();
  // An HTML DOCUMENT navigation is signalled by an explicit, non-rejected
  // (q>0) text/html or application/xhtml+xml entry. `*/*` alone (script,
  // fetch, image requests) is NOT a document signal, and `text/html;q=0`
  // explicitly REJECTS HTML — substring checks get both wrong.
  const requestWantsHtmlDocument = (request.headers.get('accept') ?? '')
    .toLowerCase()
    .split(',')
    .some((entry) => {
      const [mediaType = '', ...params] = entry.split(';');
      if (
        mediaType.trim() !== 'text/html' &&
        mediaType.trim() !== 'application/xhtml+xml'
      ) {
        return false;
      }
      for (const param of params) {
        const [key = '', value = ''] = param.split('=');
        if (key.trim() === 'q' && Number.parseFloat(value) === 0) {
          return false;
        }
      }
      return true;
    });
  const spaFallbackMismatch =
    pagesContentType.includes('text/html') && !requestWantsHtmlDocument;
  if (pagesResponse.status !== 404 && !spaFallbackMismatch) {
    return pagesResponse;
  }
  try {
    const manifest = await getSiteManifest(env, config, url.hostname, ctx);
    if (
      manifest?.publicRouteRules?.some((rule) =>
        matchesPathPattern(url.pathname, rule.pattern),
      )
    ) {
      return handleRouterRequest(request, env, ctx, config);
    }
  } catch {
    // Manifest failures fall through to the fail-safe below.
  }
  // Fail-safe. A real Pages 404 passes through untouched (even an HTML 404
  // body — its status is already honest). But an SPA-shell mismatch (200 +
  // HTML shell) means the requester asked for a script/JSON/asset and Pages
  // answered with its index shell — returning that would hand `text/html`
  // to a `<script>` tag, which the browser executes as garbage (or worse,
  // silently no-ops). Fail clean and uncacheable instead.
  // A mismatched shell for a path that names a file (`/app.js`, `/data.json`)
  // is a missing asset. A path without a file extension (`/`, `/pricing`) is
  // a page the static site serves: the shell is the right answer to curl,
  // link unfurlers and agents that send `Accept: */*`.
  const namesAFile =
    /\.[a-z0-9]+$/iu.test(url.pathname) && !/\.html?$/iu.test(url.pathname);
  if (spaFallbackMismatch && pagesResponse.status !== 404 && namesAFile) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'cache-control': 'no-store' },
    });
  }
  return pagesResponse;
}
