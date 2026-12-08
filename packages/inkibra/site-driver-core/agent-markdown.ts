/**
 * Pages for AI agents. A page whose presentation carries `markdown` answers
 * with it, instead of its HTML, when the request prefers `text/markdown` or
 * asks for the page's `.md` address (`/index.md` for the home page). These are
 * URL and header conventions shared by every site; which page a path names is
 * the router's business.
 */

/** The `.md` address of a page path. */
export function agentMarkdownPath(pagePath: string): string {
  return pagePath === '/' ? '/index.md' : `${pagePath.replace(/\/+$/u, '')}.md`;
}

/** The page path a `.md` address names, or undefined for any other address. */
export function pagePathOfAgentMarkdown(pathname: string): string | undefined {
  if (!pathname.endsWith('.md')) return undefined;
  if (pathname === '/index.md') return '/';
  return pathname.slice(0, -'.md'.length) || undefined;
}

/** True when the Accept header ranks Markdown at least as high as HTML. */
export function prefersAgentMarkdown(accept: string | null): boolean {
  let markdown = 0;
  let html = 0;
  for (const entry of (accept ?? '').toLowerCase().split(',')) {
    const [type = '', ...params] = entry.split(';').map((part) => part.trim());
    const qParam = params.find((param) => param.startsWith('q='));
    const q = qParam ? Number.parseFloat(qParam.slice(2)) : 1;
    if (!Number.isFinite(q)) continue;
    if (type === 'text/markdown') markdown = Math.max(markdown, q);
    if (type === 'text/html' || type === 'application/xhtml+xml') {
      html = Math.max(html, q);
    }
  }
  return markdown > 0 && markdown >= html;
}

/**
 * What a request asks of a page's agent version: nothing, the Markdown by
 * content negotiation, or the Markdown by its `.md` address (rendered as the
 * page path it names).
 */
export type AgentMarkdownRequest =
  | { readonly kind: 'none' }
  | { readonly kind: 'accept' }
  | { readonly kind: 'address'; readonly pagePath: string };

export function agentMarkdownRequest(request: Request): AgentMarkdownRequest {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return { kind: 'none' };
  }
  const pagePath = pagePathOfAgentMarkdown(new URL(request.url).pathname);
  if (pagePath !== undefined) return { kind: 'address', pagePath };
  return prefersAgentMarkdown(request.headers.get('accept'))
    ? { kind: 'accept' }
    : { kind: 'none' };
}

/**
 * Headers for a page's Markdown answer: never indexed, canonical to the HTML
 * page. A `.md` address is its own URL and caches publicly; a negotiated
 * answer shares the page's URL, so only the browser keeps it.
 */
export function agentMarkdownHeaders(
  canonicalUrl: string | undefined,
  via: 'address' | 'accept' = 'address',
): Headers {
  const headers = new Headers({
    'Content-Type': 'text/markdown; charset=utf-8',
    Vary: 'Accept',
    'Cache-Control':
      via === 'address' ? 'public, max-age=300' : 'private, max-age=300',
    'X-Robots-Tag': 'noindex',
  });
  if (canonicalUrl) headers.set('Link', `<${canonicalUrl}>; rel="canonical"`);
  return headers;
}
