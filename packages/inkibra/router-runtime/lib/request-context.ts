/**
 * Request Context - Provides typed access to HTTP request data
 *
 * Used by context transport helpers to read router-owned codecs from requests.
 */

// ============================================================================
// Request Context Type
// ============================================================================

/** Platform-neutral capability bound to one request, never cached with a router. */
export type RequestExecutionContext = {
  readonly waitUntil: (operation: Promise<unknown>) => void;
};

/**
 * What the host graph resolved about a request before dispatching it to a
 * backend. `hostname` is the public hostname: behind a trusted proxy it comes
 * from `X-Forwarded-Host`, not the request URL, and it keys
 * `JwtConfig.cookieDomains` when the backend writes context cookies.
 */
export type BackendRequestRouting = {
  readonly hostname: string;
};

/**
 * Request context provides structured access to HTTP request data
 */
export type RequestContext = {
  /** Hosting capability for this request only. */
  readonly execution?: RequestExecutionContext;
  /** HTTP headers */
  readonly headers: Headers;
  /** Parsed cookies (first occurrence wins per RFC 6265 ordering) */
  readonly cookies: Map<string, string>;
  /**
   * Every value for each cookie name, in header order. Browsers can hold
   * multiple cookies with the same name (host-only vs Domain variants,
   * differing paths) and send them all; auth reads need to consider each.
   */
  readonly cookiesAll: Map<string, string[]>;
  /** Path parameters from URL pattern match */
  readonly pathParams: Record<string, string>;
  /** Query parameters from URL */
  readonly query: URLSearchParams;
  /** Raw Bun/Web Request object */
  readonly raw: Request;
  /** Request URL */
  readonly url: URL;
  /** HTTP method */
  readonly method: string;
};

// ============================================================================
// Cookie Parsing
// ============================================================================

/**
 * Parse cookies from Cookie header.
 *
 * Duplicate names are preserved in `all` (header order); the flat map keeps
 * the FIRST occurrence, which RFC 6265 orders as the most specific cookie.
 */
function parseCookies(cookieHeader: string | null): {
  first: Map<string, string>;
  all: Map<string, string[]>;
} {
  const first = new Map<string, string>();
  const all = new Map<string, string[]>();

  if (!cookieHeader) {
    return { first, all };
  }

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const [name, ...rest] = pair.trim().split('=');
    if (name) {
      const value = decodeURIComponent(rest.join('=')); // Handle values with = in them
      if (!first.has(name)) {
        first.set(name, value);
      }
      const list = all.get(name);
      if (list) {
        list.push(value);
      } else {
        all.set(name, [value]);
      }
    }
  }

  return { first, all };
}

// ============================================================================
// Factory Function
// ============================================================================

/**
 * Build a request context from a Bun/Web Request
 *
 * @param request - The incoming HTTP request
 * @param pathParams - Path parameters extracted from URL pattern match
 *
 * @example
 * ```typescript
 * const ctx = buildRequestContext(request, { userId: '123' });
 * const authCookie = ctx.cookies.get('auth');
 * const acceptHeader = ctx.headers.get('Accept');
 * ```
 */
export function buildRequestContext(
  request: Request,
  pathParams: Record<string, string> = {},
  execution?: RequestExecutionContext,
): RequestContext {
  const url = new URL(request.url);
  const { first, all } = parseCookies(request.headers.get('Cookie'));

  return {
    execution,
    headers: request.headers,
    cookies: first,
    cookiesAll: all,
    pathParams,
    query: url.searchParams,
    raw: request,
    url,
    method: request.method,
  };
}

// ============================================================================
// Utility Functions
// ============================================================================

/** Resolve the request hostname, trusting X-Forwarded-Host only with a matching token. */
export function getRequestHostname(
  request: Request,
  forwardedHostToken?: string,
): string {
  const forwardedHost = request.headers.get('x-forwarded-host');
  const forwardedHostTrusted =
    forwardedHostToken !== undefined &&
    request.headers.get('x-site-driver-forwarded-token') === forwardedHostToken;

  if (forwardedHost && forwardedHostTrusted) {
    const firstHost = forwardedHost
      .split(',')
      .map((part) => part.trim())
      .find((part) => part.length > 0);
    if (firstHost) {
      // Reconciled zerbly-app getEffectiveHost normalization: a forwarded
      // value may carry a scheme prefix; strip it so the URL parse below
      // yields the bare lowercase hostname (port stripped) either way.
      const bareHost = firstHost.includes('://')
        ? firstHost.slice(firstHost.indexOf('://') + '://'.length)
        : firstHost;
      try {
        return new URL(`http://${bareHost}`).hostname;
      } catch {
        return bareHost.toLowerCase();
      }
    }
  }

  return new URL(request.url).hostname;
}

/**
 * Like `getRequestHostname`, but returns the request AUTHORITY — hostname
 * plus `:port` when the port is nonstandard for the scheme (`new URL().host`
 * semantics). Same forwarded-host trust rules. Needed by handlers that mint
 * absolute URLs a client must fetch back through the SAME authority (e.g.
 * OTA manifests served from a local dev server on an allocated port).
 */
export function getRequestHost(
  request: Request,
  forwardedHostToken?: string,
): string {
  const forwardedHost = request.headers.get('x-forwarded-host');
  const forwardedHostTrusted =
    forwardedHostToken !== undefined &&
    request.headers.get('x-site-driver-forwarded-token') === forwardedHostToken;

  if (forwardedHost && forwardedHostTrusted) {
    const firstHost = forwardedHost
      .split(',')
      .map((part) => part.trim())
      .find((part) => part.length > 0);
    if (firstHost) {
      const bareHost = firstHost.includes('://')
        ? firstHost.slice(firstHost.indexOf('://') + '://'.length)
        : firstHost;
      try {
        return new URL(`http://${bareHost}`).host;
      } catch {
        return bareHost.toLowerCase();
      }
    }
  }

  return new URL(request.url).host;
}

/** Return the request pathname and query string. */
export function getRequestPath(request: Request): string {
  const url = new URL(request.url);
  return `${url.pathname}${url.search}`;
}

/**
 * Get a header value with type narrowing
 */
export function getHeader(
  ctx: RequestContext,
  name: string,
): string | undefined {
  return ctx.headers.get(name) ?? undefined;
}

/**
 * Get a cookie value
 */
export function getCookie(
  ctx: RequestContext,
  name: string,
): string | undefined {
  return ctx.cookies.get(name);
}

/**
 * Get a path parameter
 */
export function getPathParam(
  ctx: RequestContext,
  name: string,
): string | undefined {
  return ctx.pathParams[name];
}

/**
 * Get a query parameter
 */
export function getQueryParam(
  ctx: RequestContext,
  name: string,
): string | undefined {
  return ctx.query.get(name) ?? undefined;
}

/**
 * Get all query parameters as an object
 */
export function getQueryParams(ctx: RequestContext): Record<string, string> {
  const params: Record<string, string> = {};
  ctx.query.forEach((value, key) => {
    params[key] = value;
  });
  return params;
}
