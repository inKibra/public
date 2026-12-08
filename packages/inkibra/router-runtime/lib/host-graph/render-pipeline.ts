/**
 * The decl-side app render pipeline: codec decode → author render →
 * response finalization (route-policy resolution, presentation headers,
 * codec writes).
 *
 * This lives BEHIND `defineFrontend`, not in the router: the declaration
 * owns `contextCodecs` and `jwtConfig`, so the whole pipeline composes
 * inside the generic scope where `TCodecs` is still precise. Codec types
 * never cross a container seam — the container-level `FrontendRender`
 * contract stays `(request, { hostname, mountPath }) => Promise<Response>`
 * with nothing erased. The last factory-shaped frontend converted in the
 * host-graph cutover, so this module also owns the render result shapes and
 * route-policy resolution the deleted `create-frontend.ts` used to carry.
 */
import { createRuntimeLogger, type RuntimeLogger } from '../logger';
import type {
  AnyContextCodec,
  ContextCodecMap,
  ContextCodecMapDataTypes,
} from '@inkibra/router';
import {
  agentMarkdownHeaders,
  agentMarkdownRequest,
  applyRoutePolicyResponseHeaders,
  PAGE_PRESENTATION_CONTEXT_CHANGE_KEY,
  type PagePresentationSnapshot,
} from '@inkibra/site-driver-core';
import {
  cacheControlForbidsStorage,
  type OriginRoutePolicy,
  privateOriginRoutePolicy,
} from '@inkibra/site-driver-core/route-policy';
import {
  type JwtConfig,
  type ReadContextsResult,
  readContextsFromRequest,
  writeContextsToResponse,
} from '../context-transport';
import { buildRequestContext } from '../request-context';
import { createResponseContext } from '../response-context';

// ============================================================================
// Render result shapes (relocated here when create-frontend.ts was deleted)
// ============================================================================

/**
 * Filter codec map keys by scope
 */
type FilterKeysByScope<
  TCodecs extends ContextCodecMap,
  TScope extends string,
> = {
  [K in keyof TCodecs]: TCodecs[K]['scope'] extends TScope ? K : never;
}[keyof TCodecs];

/**
 * Context values grouped by scope
 *
 * @example
 * ```typescript
 * // Given codecs:
 * contextCodecs: {
 *   session: SessionCodec,      // scope: 'session'
 *   'user-prefs': PrefsCodec,   // scope: 'device'
 * }
 *
 * // Results in:
 * ContextByScope<TCodecs> = {
 *   session: { session: SessionData | undefined };
 *   device: { 'user-prefs': PrefsData | undefined };
 * }
 * ```
 */
export type ContextByScope<TCodecs extends ContextCodecMap> = {
  session: {
    [K in FilterKeysByScope<TCodecs, 'session'> & keyof TCodecs]:
      TCodecs[K]['_dataType'] | undefined;
  };
  device: {
    [K in FilterKeysByScope<TCodecs, 'device'> & keyof TCodecs]:
      TCodecs[K]['_dataType'] | undefined;
  };
};

/**
 * Final codec values grouped by scope for response materialization.
 */
export type FinalCodecContext<TCodecs extends ContextCodecMap> = {
  session: Partial<ContextCodecMapDataTypes<TCodecs>>;
  device: Partial<ContextCodecMapDataTypes<TCodecs>>;
  response: Record<string, unknown> & {
    [PAGE_PRESENTATION_CONTEXT_CHANGE_KEY]?: PagePresentationSnapshot;
  };
};

/**
 * Result from render function
 */
export type RenderResult<TCodecs extends ContextCodecMap> = {
  /** Complete HTML string (should include <!DOCTYPE html>) */
  html: string;
  /** Final render-produced codec values grouped by scope */
  finalCodecContext: FinalCodecContext<TCodecs>;
  /** Origin cache/edge policy derived from the executed SSR route. */
  routePolicy?: OriginRoutePolicy;
  /** Optional HTTP status for SSR branches that must preserve non-200 outcomes. */
  status?: number;
  /** Optional HTTP status text paired with status. */
  statusText?: string;
};

/**
 * Default policy when the render result carries none: private, tainted so
 * the omission is visible in the manifest instead of silently public.
 */
function defaultPrivateSsrPolicy(request: Request): OriginRoutePolicy {
  return privateOriginRoutePolicy({
    kind: 'ssr',
    routeClass: 'private',
    taints: [
      {
        code: 'private-default',
        message: 'SSR render did not provide routePolicy; defaulting private',
        path: new URL(request.url).pathname,
      },
    ],
  });
}

function resolveFrontendRoutePolicy(
  policy: OriginRoutePolicy | undefined,
  request: Request,
  status: number | undefined,
): OriginRoutePolicy {
  if (status !== undefined && (status < 200 || status > 299)) {
    const path = new URL(request.url).pathname;
    return privateOriginRoutePolicy({
      kind: 'ssr',
      routeClass: 'private',
      taints: [
        {
          code: 'private-default',
          message: `Non-success SSR response for ${path} returned ${status}; frontend SSR response is private and no-store.`,
          path,
        },
      ],
    });
  }

  if (!policy) return defaultPrivateSsrPolicy(request);

  const cleanPublicSsr =
    policy.kind === 'ssr' &&
    (policy.routeClass === 'public-ssr' ||
      policy.routeClass === 'public-static') &&
    policy.taints.length === 0 &&
    !cacheControlForbidsStorage(policy.cacheControl);
  if (cleanPublicSsr) return policy;

  const validPrivateSsr =
    policy.kind === 'ssr' &&
    policy.routeClass === 'private' &&
    cacheControlForbidsStorage(policy.cacheControl);
  if (validPrivateSsr) return policy;

  return privateOriginRoutePolicy({
    kind: 'ssr',
    routeClass: 'private',
    taints:
      policy.taints.length > 0
        ? policy.taints
        : defaultPrivateSsrPolicy(request).taints,
    notes: policy.notes,
  });
}

/**
 * The context an app render receives. `hostname` and `mountPath` come from
 * the router (the mount RELATIONSHIP owns the mount-path fact; a tree that
 * self-addresses elsewhere declares that separately on its surface).
 * `codecContext` is decoded by the pipeline from the declaration's own
 * codecs — typed by the SAME `TCodecs` the declaration supplied, so a render
 * demanding a context its declaration never declared is a compile error.
 */
export type AppRenderContext<
  TCodecs extends ContextCodecMap = Record<never, never>,
> = {
  readonly hostname: string;
  readonly mountPath: string;
  readonly codecContext: ContextByScope<TCodecs>;
};

/**
 * What a declaration's author render may produce: a finished Response
 * (redirects, non-HTML branches) or the structured hydrated-page result the
 * pipeline finalizes (codec writes, policy headers, status plumbing).
 */
export type AppRender<TCodecs extends ContextCodecMap> = (
  request: Request,
  ctx: AppRenderContext<TCodecs>,
) =>
  Response | RenderResult<TCodecs> | Promise<Response | RenderResult<TCodecs>>;

/**
 * Composes an author render into the container-level render contract. The
 * returned function is what mounts dispatch through: decode → render →
 * (finalize | passthrough).
 */
export function composeAppRender<TCodecs extends ContextCodecMap>(input: {
  name: string;
  contextCodecs: TCodecs | undefined;
  jwtConfig: JwtConfig | undefined;
  render: AppRender<TCodecs>;
}): (
  request: Request,
  ctx: { readonly hostname: string; readonly mountPath: string },
) => Promise<Response> {
  const { name, contextCodecs, jwtConfig, render } = input;
  const logger = createRuntimeLogger(
    name,
    {
      component: 'router-runtime-frontend',
      contextCodecKeys: contextCodecs ? Object.keys(contextCodecs) : undefined,
    },
    'warn',
  );

  const renderOnce = async (
    request: Request,
    codecContext: ContextByScope<TCodecs>,
    ctx: { readonly hostname: string; readonly mountPath: string },
  ): Promise<Response | RenderResult<TCodecs>> => {
    try {
      return await render(request, {
        hostname: ctx.hostname,
        mountPath: ctx.mountPath,
        codecContext,
      });
    } catch (err) {
      logger.error('Render error', {
        requestUrl: request.url,
        requestId: request.headers.get('X-Request-ID') ?? undefined,
        userAgent: request.headers.get('user-agent') ?? undefined,
        err,
      });
      throw err;
    }
  };

  return async (request, ctx) => {
    // 1. Decode contexts from the request, grouped by scope.
    const decoded = await decodeCodecContext(request, contextCodecs, jwtConfig);

    // 2. A page's agent version. Its `.md` address renders the page path it
    //    names; `Accept: text/markdown` renders the page itself. The rendered
    //    route's presentation decides whether there is Markdown. A `.md`
    //    address whose page has none renders as the address it is.
    const agent = agentMarkdownRequest(request);
    if (agent.kind === 'address') {
      const page = await renderOnce(
        withPathname(request, agent.pagePath),
        decoded.codecContext,
        ctx,
      );
      const markdown =
        page instanceof Response
          ? undefined
          : agentMarkdownResponse(notFoundStatus(page), agent.kind);
      if (markdown) return markdown;
    }

    // 3. Author render — full TCodecs precision, no erasure. A page that
    //    rendered its not-found state answers 404.
    const rendered = await renderOnce(request, decoded.codecContext, ctx);
    const result =
      rendered instanceof Response ? rendered : notFoundStatus(rendered);

    // 4. A Response is final (redirect / non-HTML branch): the author took
    //    responsibility for the whole exchange; nothing to finalize.
    if (result instanceof Response) {
      return result;
    }
    if (agent.kind === 'accept') {
      const markdown = agentMarkdownResponse(result, agent.kind);
      if (markdown) return markdown;
    }
    return finalizeRenderResult({
      request,
      hostname: ctx.hostname,
      result,
      contextErrors: decoded.contextErrors,
      staleContextKeys: decoded.staleContextKeys,
      contextCodecs,
      jwtConfig,
      logger,
    });
  };
}

function withPathname(request: Request, pathname: string): Request {
  const url = new URL(request.url);
  url.pathname = pathname;
  return new Request(url, request);
}

/** A page whose presentation says `notFound` answers 404, unless it chose a status. */
function notFoundStatus<TCodecs extends ContextCodecMap>(
  result: RenderResult<TCodecs>,
): RenderResult<TCodecs> {
  if (result.status !== undefined) return result;
  const presentation =
    result.finalCodecContext.response?.[PAGE_PRESENTATION_CONTEXT_CHANGE_KEY]
      ?.data;
  return presentation?.notFound
    ? { ...result, status: 404, statusText: 'Not Found' }
    : result;
}

/** A rendered page's agent Markdown, when the page has one and rendered fine. */
function agentMarkdownResponse<TCodecs extends ContextCodecMap>(
  result: RenderResult<TCodecs>,
  via: 'address' | 'accept',
): Response | undefined {
  const presentation =
    result.finalCodecContext.response?.[PAGE_PRESENTATION_CONTEXT_CHANGE_KEY]
      ?.data;
  const ok =
    result.status === undefined ||
    (result.status >= 200 && result.status < 300);
  if (!ok || presentation?.markdown === undefined) return undefined;
  return new Response(presentation.markdown, {
    status: 200,
    headers: agentMarkdownHeaders(presentation.canonicalUrl, via),
  });
}

type DecodedCodecContext<TCodecs extends ContextCodecMap> = {
  codecContext: ContextByScope<TCodecs>;
  contextErrors: ReadContextsResult<TCodecs>['errors'];
  /** Signed contexts presented stale: the client exchanges them, not the render. */
  staleContextKeys: ReadonlySet<string>;
};

async function decodeCodecContext<TCodecs extends ContextCodecMap>(
  request: Request,
  contextCodecs: TCodecs | undefined,
  jwtConfig: JwtConfig | undefined,
): Promise<DecodedCodecContext<TCodecs>> {
  // Producer blessing: this module owns ContextByScope construction. The
  // grouping loop below fills exactly the keys the codec map declares; the
  // no-codec branch's only lawful TCodecs instantiation is keyless.
  const codecContext = {
    session: {},
    device: {},
  } as ContextByScope<TCodecs>;
  if (!contextCodecs) {
    return { codecContext, contextErrors: [], staleContextKeys: new Set() };
  }
  const requestContext = buildRequestContext(request);
  const { values, errors, decodeWarnings } = await readContextsFromRequest(
    requestContext,
    contextCodecs,
    jwtConfig,
  );
  // Widened WRITE VIEWS of the same objects (mapped types carry implicit
  // index signatures, so no cast is needed): Object.entries erased the
  // key↔codec relation, and the loop restores it by construction — it fills
  // exactly the keys the codec map declares, each from its own codec's value.
  const sessionView: Record<string, unknown> = codecContext.session;
  const deviceView: Record<string, unknown> = codecContext.device;
  for (const [key, codec] of Object.entries(contextCodecs) as [
    string,
    AnyContextCodec,
  ][]) {
    const value = values[key];
    if (codec.scope === 'session') {
      sessionView[key] = value;
    } else {
      deviceView[key] = value;
    }
  }
  const staleContextKeys = new Set(
    Object.entries(decodeWarnings)
      .filter(([, warnings]) =>
        warnings?.some((warning) => warning.type === 'ContextStale'),
      )
      .map(([key]) => key),
  );
  return { codecContext, contextErrors: errors, staleContextKeys };
}

async function finalizeRenderResult<TCodecs extends ContextCodecMap>(input: {
  request: Request;
  /** The host graph's resolved public hostname; keys cookieDomains. */
  hostname: string;
  result: RenderResult<TCodecs>;
  contextErrors: ReadContextsResult<TCodecs>['errors'];
  staleContextKeys: ReadonlySet<string>;
  contextCodecs: TCodecs | undefined;
  jwtConfig: JwtConfig | undefined;
  logger: RuntimeLogger;
}): Promise<Response> {
  const { request, result, contextErrors, contextCodecs, jwtConfig, logger } =
    input;
  const routePolicy: OriginRoutePolicy = resolveFrontendRoutePolicy(
    result.routePolicy,
    request,
    result.status,
  );

  const responseContext = createResponseContext();
  responseContext.setHeader('Content-Type', 'text/html; charset=utf-8');

  // The render result is the source of truth: app-shell only populates
  // finalCodecContext.response['page-presentation'] when the ROUTE TREE
  // declares the response-scoped codec.
  const pagePresentation =
    result.finalCodecContext.response?.[PAGE_PRESENTATION_CONTEXT_CHANGE_KEY];
  const presentationHeaders = new Headers();
  applyRoutePolicyResponseHeaders(presentationHeaders, {
    policy: routePolicy,
    snapshot: pagePresentation,
    canonicalKey: `page:${new URL(request.url).pathname}`,
  });
  presentationHeaders.forEach((value, key) => {
    responseContext.setHeader(key, value);
  });
  // The same URL answers Markdown to agents that ask for it.
  if (pagePresentation?.data.markdown !== undefined) {
    responseContext.setHeader('Vary', 'Accept');
  }

  const writesDenzelManagedContext =
    routePolicy.routeClass !== 'public-ssr' &&
    routePolicy.routeClass !== 'public-static';
  const { hostname } = input;

  // Malformed request contexts reset to their codec defaults in the response.
  if (contextCodecs && contextErrors.length > 0) {
    for (const error of contextErrors) {
      logger.warn('Malformed context value', {
        codec: error.codec,
        error: error.error,
        requestUrl: request.url,
        requestId: request.headers.get('X-Request-ID') ?? undefined,
        userAgent: request.headers.get('user-agent') ?? undefined,
      });
    }
    const resetValues: Partial<ContextCodecMapDataTypes<TCodecs>> = {};
    // Same widened write view as the decode loop: entries erased the
    // key↔codec relation; each write restores a declared key's own default.
    const resetView: Record<string, unknown> = resetValues;
    for (const error of contextErrors) {
      const codecEntry = Object.entries(contextCodecs).find(
        ([, c]) => c.name === error.codec,
      );
      if (codecEntry) {
        const [key, codec] = codecEntry;
        resetView[key] = codec.defaultValue;
      }
    }
    if (writesDenzelManagedContext) {
      await writeContextsToResponse(
        responseContext,
        contextCodecs,
        resetValues,
        jwtConfig,
        {
          hostname,
        },
      );
    }
  }

  // Final render-produced codec values. A stale signed context is left as the
  // browser holds it: writing its default would sign the person out instead
  // of letting the client exchange it.
  if (contextCodecs && writesDenzelManagedContext) {
    const finalValues: Partial<ContextCodecMapDataTypes<TCodecs>> = {
      ...result.finalCodecContext.session,
      ...result.finalCodecContext.device,
    };
    // Widened write view of the same object, as in the decode loop.
    const finalView: Record<string, unknown> = finalValues;
    for (const key of input.staleContextKeys) delete finalView[key];
    await writeContextsToResponse(
      responseContext,
      contextCodecs,
      finalValues,
      jwtConfig,
      { hostname },
    );
  }

  if (result.status !== undefined) {
    return responseContext.toResponse(result.html, {
      status: result.status,
      statusText: result.statusText,
    });
  }
  return responseContext.toResponse(result.html);
}
