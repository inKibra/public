import {
  EDGE_POLICY_HEADER,
  parseEdgePolicyHeader,
  type RoutePolicyRule,
  type SiteDriverConfig,
} from '@inkibra/site-driver-core';
import {
  effectiveWorkerRoutePolicy,
  isPublicCacheableRouteClass,
} from '@inkibra/site-driver-core/route-policy';
import {
  resolveOriginRequestTarget,
  resolveRouteClassForPathWithDiagnostics,
} from '../config';
import {
  applyForwardedHostToken,
  applyPdfRenderToken,
  applyServiceTokenHeaders,
} from '../service-token';

export type ValidatedPublicOriginPage = {
  response: Response;
  html?: string;
};

/**
 * Fetch a canonical page directly from the configured origin and accept it only
 * when the live response supplies the exact canonical public route policy.
 */
export async function fetchValidatedPublicOriginPage(args: {
  env: Record<string, unknown>;
  config: SiteDriverConfig;
  host: string;
  canonicalPage: URL;
  publicRouteRules: readonly RoutePolicyRule[] | undefined;
  readHtml?: boolean;
  authorizePdfRender?: boolean;
}): Promise<ValidatedPublicOriginPage | undefined> {
  if (
    args.canonicalPage.protocol !== 'https:' ||
    args.canonicalPage.hostname !== args.host
  ) {
    return undefined;
  }

  try {
    const target = resolveOriginRequestTarget(args.env, args.config, args.host);
    const originUrl = new URL(
      args.canonicalPage.pathname + args.canonicalPage.search,
      target.origin,
    );
    const request = new Request(originUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'X-Forwarded-Host': args.host,
        'X-Forwarded-Proto': 'https',
        Accept: 'text/html',
      },
    });
    applyServiceTokenHeaders(request, args.env);
    applyForwardedHostToken(request, args.env);
    if (args.authorizePdfRender) {
      applyPdfRenderToken(request, args.env);
    }

    const response = await target.fetch(request);
    if (response.type === 'opaqueredirect' || !response.ok) return undefined;

    const fallback = resolveRouteClassForPathWithDiagnostics(
      args.publicRouteRules,
      args.canonicalPage.pathname,
    );
    const edgePolicy = parseEdgePolicyHeader(
      response.headers.get(EDGE_POLICY_HEADER),
    );
    const effectivePolicy = effectiveWorkerRoutePolicy({
      requestUrl: args.canonicalPage,
      originRouteClass: edgePolicy?.routeClass,
      originCacheControl: response.headers.get('Cache-Control'),
      fallbackRouteClass: fallback.routeClass,
      fallbackTaints:
        fallback.source === 'conflict-private'
          ? [
              {
                code: 'glob-conflict',
                message:
                  'Same-specificity route-rule fallback matches disagree; the worker fails closed.',
                path: args.canonicalPage.pathname,
              },
            ]
          : [],
    });
    if (
      effectivePolicy.source !== 'origin' ||
      !effectivePolicy.cacheable ||
      !isPublicCacheableRouteClass(effectivePolicy.routeClass)
    ) {
      return undefined;
    }

    if (args.readHtml) {
      return { response, html: await response.text() };
    }
    await response.body?.cancel();
    return { response };
  } catch {
    return undefined;
  }
}
