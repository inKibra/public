import {
  isPagePresentationData,
  type PagePresentationData,
  type PagePresentationSnapshot,
} from './page-presentation';
import type { SiteDriverRouteClass } from './route-class';
import type { OriginRoutePolicy } from './route-policy';

export const PAGE_PRESENTATION_HEADER = 'Page-Presentation';
export const EDGE_POLICY_HEADER = 'Edge-Policy';

export type EdgePolicy = {
  routeClass?: SiteDriverRouteClass;
  canonicalKey?: string;
  discoverability?: {
    sitemap?: boolean;
    feed?: boolean;
    og?: boolean;
  };
  rateLimitClass?: string;
};

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  const b64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLength);
  if (typeof atob === 'function') {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

function encodeJsonHeader(value: unknown): string {
  const json = JSON.stringify(value);
  return bytesToBase64Url(new TextEncoder().encode(json));
}

function decodeJsonHeader<T>(value: string): T {
  const json = new TextDecoder('utf-8').decode(base64UrlToBytes(value));
  return JSON.parse(json) as T;
}

/**
 * The header carries the facts the edge acts on. The page's content for
 * readers (its agent Markdown and JSON-LD) stays in the body it belongs to.
 */
export function serializePagePresentationHeader(
  value: PagePresentationData,
): string {
  const {
    markdown: _markdown,
    structuredData: _structuredData,
    ...edgeFacts
  } = value;
  return encodeJsonHeader(edgeFacts);
}

export function parsePagePresentationHeader(
  value: string | null | undefined,
): PagePresentationData | undefined {
  if (!value) return undefined;
  try {
    const decoded = decodeJsonHeader<unknown>(value);
    return isPagePresentationData(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export function serializeEdgePolicyHeader(value: EdgePolicy): string {
  return encodeJsonHeader(value);
}

export function parseEdgePolicyHeader(
  value: string | null | undefined,
): EdgePolicy | undefined {
  if (!value) return undefined;
  try {
    return decodeJsonHeader<EdgePolicy>(value);
  } catch {
    return undefined;
  }
}

export function applyEdgePolicyHeaders(
  headers: Headers,
  policy: EdgePolicy,
): void {
  headers.set(EDGE_POLICY_HEADER, serializeEdgePolicyHeader(policy));
}

export function applyPagePresentationHeaders(
  headers: Headers,
  presentation: PagePresentationData,
): void {
  headers.set(
    PAGE_PRESENTATION_HEADER,
    serializePagePresentationHeader(presentation),
  );
}

export type PresentationEdgePolicyInput = {
  snapshot?: PagePresentationSnapshot;
  canonicalKey?: string;
  rateLimitClass?: string;
};

export type RoutePolicyResponseHeaderInput = PresentationEdgePolicyInput & {
  policy: OriginRoutePolicy;
};

export function deriveEdgePolicyFromPresentation(
  input: PresentationEdgePolicyInput,
): Omit<EdgePolicy, 'routeClass'> | undefined {
  const data = input.snapshot?.data;
  if (!data && !input.canonicalKey && !input.rateLimitClass) {
    return undefined;
  }

  return {
    canonicalKey: input.canonicalKey,
    discoverability: data
      ? {
          sitemap: data.sitemap?.include,
          feed: data.feeds?.some((feed) => feed.visibility !== 'private'),
          og: data.og?.hasTemplate,
        }
      : undefined,
    rateLimitClass: input.rateLimitClass,
  };
}

export function deriveRoutePolicyEdgePolicy(
  input: RoutePolicyResponseHeaderInput,
): EdgePolicy {
  return {
    routeClass: input.policy.routeClass,
    ...deriveEdgePolicyFromPresentation(input),
  };
}

export function applyRoutePolicyResponseHeaders(
  headers: Headers,
  input: RoutePolicyResponseHeaderInput,
): void {
  headers.set('Cache-Control', input.policy.cacheControl);
  // The origin's responses reach the Site Driver worker THROUGH a
  // Cloudflare-proxied hostname (the tunnel record). That inner zone edge
  // default-caches redirect statuses and rewrites `max-age` per the zone's
  // Browser Cache TTL (observed live: 60 → 14400 on a 302, which the
  // worker's exact-canonical-Cache-Control rule then correctly degrades to
  // private). The Site Driver worker is THE edge cache — the inner hop must
  // never store or rewrite. `Cloudflare-CDN-Cache-Control: no-store` is
  // consumed AND stripped by the first Cloudflare edge it crosses, so the
  // worker (and Workers Cache) see only the canonical `Cache-Control`.
  // On workerless lanes (local dev) it reaches clients as inert noise.
  headers.set('Cloudflare-CDN-Cache-Control', 'no-store');

  if (input.policy.cacheTags?.length) {
    headers.set('Cache-Tag', input.policy.cacheTags.join(','));
  }

  if (input.snapshot?.data) {
    applyPagePresentationHeaders(headers, input.snapshot.data);
  }

  applyEdgePolicyHeaders(headers, deriveRoutePolicyEdgePolicy(input));
}
