/**
 * Host-graph router: `createRouter(hosts, infra, options?)`.
 *
 * Dispatch is DERIVED from the graph:
 *   1. Router modules (CORS preflight/forbidden-origin, health checks,
 *      observability) run first — the same module machinery the legacy
 *      config router used, so cutover changes dispatch, not middleware.
 *   2. Resolve the public hostname under the graph's ingress trust
 *      (`token` — X-Forwarded-Host only with a matching forwarded-token
 *      header; `never` — the URL hostname, forwarded headers ignored).
 *      There is no fail-open mode.
 *   3. Root redirects (config, host-matched) — BEFORE any mount, exactly
 *      where the legacy router served them.
 *   4. Static host labels. A host serves ONLY its own namespace: the
 *      derived site manifest, root assets, exact-path mounts, published
 *      static subtrees, API/webhook backends, then the longest-prefix app
 *      mount.
 *   5. Ordered dynamic host sources, in declaration order.
 *   6. Private not-found; unknown hosts are explicitly rejected.
 *
 * Deferred member constructors run ONCE here: `handlers(infra)` yields each
 * backend's handler maps — and, when the composition root passes a
 * constructed backend `fetch`, the router dispatches through the REAL
 * backend (webhooks, event streams, run context and all) instead of
 * re-wrapping the maps. `render(apis)` receives the constructed API handler
 * map its host provides — the same value the projection saw, so equivalence
 * is an identity, not an assertion.
 *
 * Responses stamp policy through the SAME helpers as the legacy router
 * (router-policies.ts): the cutover's byte-equivalence rests on one code
 * path, not two synchronized copies.
 */

import type {
  AnyApiRouteHandler,
  AnyEventStreamHandler,
} from '@inkibra/router';
import type { RuntimeAssetDescriptor } from '../asset';
import { WELL_KNOWN_MANIFEST_PATH } from '@inkibra/site-driver-core';
import { applyRoutePolicyResponseHeaders } from '@inkibra/site-driver-core/headers';
import type { OriginRoutePolicy } from '@inkibra/site-driver-core/route-policy';
import {
  privateOriginRoutePolicy,
  publicOriginRoutePolicy,
} from '@inkibra/site-driver-core/route-policy';
import { BACKEND_ROUTE_MATCH_HEADER, createBackend } from '../create-backend';
import type { WebhookHandler } from '../../type-webhook';
import {
  getRequestHost,
  getRequestHostname,
  type BackendRequestRouting,
  type RequestExecutionContext,
} from '../request-context';
import {
  beginRouterRequest,
  createRouterModuleState,
  endRouterRequest,
  finishRouterRequest,
  handleCorsForbiddenOrigin,
  handleCorsPreflight,
  handleHealthCheck,
  handleRootRedirect,
  type RootRedirect,
  type RouterModule,
  shutdownRouterModules,
} from '../router-modules';
import {
  applyRouterRoutePolicy,
  routerPrivatePolicy,
  routerStaticPolicy,
  serveDomainAsset,
} from '../router-policies';
import type {
  AnyBackendDecl,
  BackendHandlers,
  FrontendRender,
  RawResponder,
} from './declarations';
import type { HostDecl, HostDeclFor, HostGraphFor } from './host';
import type { AnyMount, MountContext } from './mounts';

// `HostRouterInfra = unknown` used to live here. It was the erasure's public
// face: the router now names the infra type it was handed and checks every
// mounted backend against it.

export type HostRouterRuntime = {
  readonly serveAsset: (
    request: Request,
    descriptor: RuntimeAssetDescriptor,
  ) => Response | Promise<Response>;
  readonly servePublishedAsset?: (
    request: Request,
    published: { readonly mountPath: string; readonly localDir: string },
  ) => Response | undefined | Promise<Response | undefined>;
};
export type HostRequestAuthorizer = (
  request: Request,
  context: { readonly hostname: string; readonly host: string },
) => Response | undefined | Promise<Response | undefined>;

/** Router-level concerns that are CONFIG, not graph facts: middleware
 *  modules, root redirects, the derived site-manifest responder, and the
 *  terminal handlers. Everything dispatch-shaped comes from the graph. */
export type HostRouterOptions = {
  readonly modules?: RouterModule[];
  readonly rootRedirects?: readonly RootRedirect[];
  /** Served at GET WELL_KNOWN_MANIFEST_PATH on EVERY labeled host — the
   *  derived member the reserved mount path exists for. */
  readonly siteManifest?: (ctx: {
    readonly hostname: string;
    readonly host: string;
  }) => Response | Promise<Response>;
  /** Runs after fail-closed host resolution and before every redirect, asset,
   *  backend, or app dispatch. Use for host/path access boundaries that must
   *  cover the entire graph uniformly. */
  readonly authorizeRequest?: HostRequestAuthorizer;
  /** Exact host resources such as feeds, robots, sitemap, manifests, and
   *  path redirects. Unlike static assets, responders receive the request and
   *  therefore own their method contract. */
  readonly resources?: Readonly<Record<string, RawResponder>>;
  readonly notFoundHandler?: (request: Request) => Response | Promise<Response>;
  readonly errorHandler?: (
    error: unknown,
    request: Request,
  ) => Response | Promise<Response>;
};

export type HostRouter = {
  readonly fetch: (
    request: Request,
    execution?: RequestExecutionContext,
  ) => Promise<Response>;
  readonly shutdown: () => void;
};

type ConstructedBackend = {
  readonly fetch: (
    request: Request,
    execution?: RequestExecutionContext,
    routing?: BackendRequestRouting,
  ) => Promise<Response>;
};

type ConstructedHost = {
  readonly host: HostDecl;
  readonly backends: readonly ConstructedBackend[];
  readonly renders: ReadonlyMap<string, FrontendRender>;
  /** Published mount path → local origin-fallback directory. */
  readonly publishedDirs: Readonly<Record<string, string>>;
};

export function createHostGraphRouter<TInfra>(
  graph: NoInfer<HostGraphFor<TInfra>>,
  infra: TInfra,
  runtime: HostRouterRuntime,
  options: HostRouterOptions = {},
): HostRouter {
  const constructed = new Map<string, ConstructedHost>();
  // Backend decls are constructed ONCE per decl (a decl mounted on many
  // hosts, or as both apis and webhook, is one runtime backend). Two caches
  // because the two products differ: `handlers(infra)` is the decl's OWN
  // constructor and MUST run once — under decl-owned construction a second
  // call is a second live backend — while ConstructedBackend is the
  // router's dispatch wrapper around that result.
  const handlersCache = new Map<AnyBackendDecl, BackendHandlers>();
  const backendCache = new Map<AnyBackendDecl, ConstructedBackend>();
  for (const [hostname, host] of Object.entries(graph.hosts)) {
    constructed.set(
      hostname,
      constructHost(host, infra, handlersCache, backendCache),
    );
  }
  const dynamicHosts = graph.dynamicHosts.map((source) => ({
    source,
    constructed: constructHost(source.host, infra, handlersCache, backendCache),
  }));

  const moduleState = createRouterModuleState(options.modules ?? []);
  const rootRedirects = options.rootRedirects ?? [];
  const errorHandler =
    options.errorHandler ??
    ((error: unknown, request: Request) => {
      const url = new URL(request.url);
      console.error('[Router] Request error', {
        path: url.pathname,
        method: request.method,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      return new Response('Internal Server Error', { status: 500 });
    });

  const fetch = async (
    request: Request,
    execution?: RequestExecutionContext,
  ): Promise<Response> => {
    const run = beginRouterRequest(request, moduleState);
    const finish = (response: Response): Promise<Response> =>
      finishRouterRequest(request, response, moduleState, run);
    try {
      const preflightResponse = handleCorsPreflight(request, moduleState);
      if (preflightResponse) {
        return await finish(preflightResponse);
      }

      const forbiddenOriginResponse = handleCorsForbiddenOrigin(
        request,
        moduleState,
      );
      if (forbiddenOriginResponse) {
        return await finish(forbiddenOriginResponse);
      }

      const healthCheckResponse = handleHealthCheck(request, moduleState);
      if (healthCheckResponse) {
        return await finish(
          applyRouterRoutePolicy(
            healthCheckResponse,
            routerPrivatePolicy(
              request,
              'Router health responses are private and no-store.',
            ),
          ),
        );
      }

      const trustToken =
        graph.trustForwardedHost.mode === 'token'
          ? graph.trustForwardedHost.token
          : undefined;
      const hostname =
        trustToken !== undefined
          ? getRequestHostname(request, trustToken)
          : new URL(request.url).hostname;
      // The same authority WITH :port — RawResponders that mint absolute
      // URLs need it (local dev servers live on allocated nonstandard ports).
      const host =
        trustToken !== undefined
          ? getRequestHost(request, trustToken)
          : new URL(request.url).host;

      const authorizationResponse = await options.authorizeRequest?.(request, {
        hostname,
        host,
      });
      if (authorizationResponse) {
        return await finish(
          applyRouterRoutePolicy(
            authorizationResponse,
            routerPrivatePolicy(
              request,
              'Request denied by host authorization policy.',
            ),
          ),
        );
      }

      const rootRedirectResponse = handleRootRedirect(
        request,
        rootRedirects,
        hostname,
      );
      if (rootRedirectResponse) {
        return await finish(
          applyRouterRoutePolicy(
            rootRedirectResponse,
            routerPrivatePolicy(
              request,
              'Router root redirects are private and no-store.',
            ),
          ),
        );
      }

      const staticHost = constructed.get(hostname);
      if (staticHost) {
        return await finish(
          await serveHost(
            request,
            hostname,
            host,
            staticHost,
            runtime,
            options,
            execution,
          ),
        );
      }

      for (const entry of dynamicHosts) {
        if (await entry.source.resolve(hostname)) {
          return await finish(
            await serveHost(
              request,
              hostname,
              host,
              entry.constructed,
              runtime,
              options,
              execution,
            ),
          );
        }
      }

      for (const source of graph.dynamicSources) {
        const resolution = await source.resolve(hostname);
        if (resolution !== undefined) {
          return await finish(
            await source.serve(request, resolution, execution),
          );
        }
      }

      // Unknown host: explicit rejection — no member of the graph serves
      // this hostname, so nothing (APIs included) is reachable on it.
      return await finish(
        finalize(
          new Response('Not Found', { status: 404 }),
          privateOriginRoutePolicy({
            kind: 'ssr',
            taints: [
              {
                code: 'private-default',
                message: `No host in the graph serves "${hostname}".`,
                path: new URL(request.url).pathname,
              },
            ],
          }),
        ),
      );
    } catch (error) {
      return await finish(
        applyRouterRoutePolicy(
          await errorHandler(error, request),
          routerPrivatePolicy(
            request,
            'Router error responses are private and no-store.',
          ),
        ),
      );
    } finally {
      endRouterRequest(run);
    }
  };

  return {
    fetch,
    shutdown: () => shutdownRouterModules(moduleState),
  };
}

function constructHost<TInfra>(
  host: HostDeclFor<TInfra>,
  infra: TInfra,
  handlersCache: Map<AnyBackendDecl, BackendHandlers>,
  backendCache: Map<AnyBackendDecl, ConstructedBackend>,
): ConstructedHost {
  const backends: ConstructedBackend[] = [];
  const apiHandlerUnion: Record<string, unknown> = {};
  const publishedDirs: Record<string, string> = {};
  const seenDecls = new Set<AnyBackendDecl>();

  for (const [mountPath, member] of Object.entries(host.mounts)) {
    if (member.kind === 'published') {
      if (member.localDir !== undefined) {
        publishedDirs[mountPath] = member.localDir;
      }
      continue;
    }
    if (member.kind !== 'apis' && member.kind !== 'webhook') {
      continue;
    }
    let handlers = handlersCache.get(member.backend);
    if (handlers === undefined) {
      handlers = member.backend.handlers(infra);
      handlersCache.set(member.backend, handlers);
    }
    Object.assign(apiHandlerUnion, handlers.apiHandlers);
    if (seenDecls.has(member.backend)) {
      continue;
    }
    seenDecls.add(member.backend);
    const cached = backendCache.get(member.backend);
    if (cached) {
      backends.push(cached);
      continue;
    }
    // A composition root that passes the constructed backend's fetch gets
    // REAL dispatch (webhooks, event streams, run context). The wrap-away
    // fallback keeps primitive-phase fixtures working without one.
    const built: ConstructedBackend = handlers.fetch
      ? { fetch: handlers.fetch }
      : createBackend({
          name: handlers.name,
          logger: handlers.logger,
          apiHandlers: coerceApiHandlers(handlers.apiHandlers),
          streamHandlers: coerceStreamHandlers(handlers.streamHandlers),
          webhookHandlers: coerceWebhookHandlers(handlers.webhookHandlers),
          channelFactory: handlers.channelFactory,
          jwtConfig: handlers.jwtConfig,
          buildHandlerRunContext:
            handlers.buildHandlerRunContext ??
            (({ logger, request }) => ({
              logger,
              hostname: new URL(request.url).hostname,
            })),
        });
    backendCache.set(member.backend, built);
    backends.push(built);
  }

  const renders = new Map<string, FrontendRender>();
  for (const [mountPath, member] of Object.entries(host.mounts)) {
    if (member.kind !== 'app') {
      continue;
    }
    // The render's apis are the SAME constructed handler union the host's
    // apis mounts produced (host static checks guarantee coverage).
    renders.set(mountPath, member.frontend.renderErased(apiHandlerUnion));
  }

  return { host, backends, renders, publishedDirs };
}

async function serveHost(
  request: Request,
  hostname: string,
  requestHost: string,
  constructed: ConstructedHost,
  runtime: HostRouterRuntime,
  options: HostRouterOptions,
  execution?: RequestExecutionContext,
): Promise<Response> {
  const { host, backends, renders, publishedDirs } = constructed;
  const pathname = new URL(request.url).pathname;
  const shouldServeStatic =
    request.method === 'GET' || request.method === 'HEAD';

  const resource = options.resources?.[pathname];
  if (resource) {
    return finalize(
      await resource({ hostname, host: requestHost, request, execution }),
      mountPolicy('public-ssr', pathname),
    );
  }

  // 1. The derived site manifest: every labeled host serves it (the mount
  //    path is reserved in defineHost precisely because the graph owns it).
  if (
    options.siteManifest &&
    request.method === 'GET' &&
    pathname === WELL_KNOWN_MANIFEST_PATH
  ) {
    return options.siteManifest({ hostname, host: requestHost });
  }

  // 2. Host root assets (favicons, touch icons, manifest aliases) at exact
  //    root paths — GET/HEAD only, same as the legacy asset branch; other
  //    methods fall through to backends/apps exactly as before.
  if (shouldServeStatic) {
    const rootAssetKey = pathname.startsWith('/')
      ? pathname.slice(1)
      : pathname;
    const rootAsset = host.assets[rootAssetKey];
    if (rootAsset !== undefined) {
      return serveDomainAsset(
        request,
        rootAsset,
        hostname,
        requestHost,
        runtime.serveAsset,
      );
    }
  }

  // 3. Exact-path mounts (file, script, document, raw).
  const exact = host.mounts[pathname];
  if (exact !== undefined) {
    const response = await serveExactMount(
      request,
      exact,
      hostname,
      requestHost,
      pathname,
      shouldServeStatic,
      runtime,
      execution,
    );
    if (response) {
      return response;
    }
  }

  // 4. Published static subtrees (content-hashed build output) — served
  //    BEFORE backends, where the legacy staticDirs lived.
  if (
    shouldServeStatic &&
    runtime.servePublishedAsset &&
    Object.keys(publishedDirs).length > 0
  ) {
    const published = matchPublishedDir(pathname, publishedDirs);
    if (published) {
      const response = await runtime.servePublishedAsset(request, published);
      if (response) {
        return applyRouterRoutePolicy(
          response,
          routerStaticPolicy(request, response),
        );
      }
    }
  }

  // 5. API/webhook mounts (URLPattern matching inside the backends).
  for (const backend of backends) {
    // The resolved public hostname, not the URL's: behind Site Driver the URL
    // names the origin, and cookie domains are keyed by the public host.
    const response = await backend.fetch(request, execution, { hostname });
    if (response.headers.get(BACKEND_ROUTE_MATCH_HEADER) === '1') {
      response.headers.delete(BACKEND_ROUTE_MATCH_HEADER);
      return response;
    }
    if (response.status !== 404) {
      return response;
    }
  }

  // 6. Longest-prefix app mount.
  let bestMountPath: string | undefined;
  for (const mountPath of renders.keys()) {
    const isPrefix =
      mountPath === '/' ||
      pathname === mountPath ||
      pathname.startsWith(`${mountPath}/`);
    if (
      isPrefix &&
      (bestMountPath === undefined || mountPath.length > bestMountPath.length)
    ) {
      bestMountPath = mountPath;
    }
  }
  if (bestMountPath !== undefined) {
    // Frontend-declared assets (mount-relative keys) serve BEFORE the
    // render — the legacy asset-before-mount witness behavior.
    if (shouldServeStatic && pathname !== bestMountPath) {
      const mountMember = host.mounts[bestMountPath];
      if (mountMember?.kind === 'app') {
        const relativeKey =
          bestMountPath === '/'
            ? pathname.slice(1)
            : pathname.slice(bestMountPath.length + 1);
        const declAsset = mountMember.frontend.assets[relativeKey];
        if (declAsset !== undefined) {
          return serveDomainAsset(
            request,
            declAsset,
            hostname,
            requestHost,
            runtime.serveAsset,
          );
        }
      }
    }
    const render = renders.get(bestMountPath);
    if (render) {
      // The mount RELATIONSHIP owns the mount-path fact: the render learns
      // where it is mounted from the key that mounted it, nowhere else.
      return render(request, { hostname, mountPath: bestMountPath });
    }
  }

  if (host.fallback !== undefined) {
    return finalize(
      await host.fallback({ hostname, host: requestHost, request, execution }),
      mountPolicy('private', pathname),
    );
  }

  const notFound = options.notFoundHandler
    ? await options.notFoundHandler(request)
    : new Response('Not Found', { status: 404 });
  return finalize(
    notFound,
    privateOriginRoutePolicy({
      kind: 'ssr',
      taints: [
        {
          code: 'private-default',
          message: `Host "${hostname}" has no mount serving this path.`,
          path: pathname,
        },
      ],
    }),
  );
}

async function serveExactMount(
  request: Request,
  member: AnyMount,
  hostname: string,
  host: string,
  pathname: string,
  shouldServeStatic: boolean,
  runtime: HostRouterRuntime,
  execution?: RequestExecutionContext,
): Promise<Response | undefined> {
  const ctx: MountContext = {
    hostname,
    mount: { kind: member.kind, path: pathname },
    resolve: (relative: string) =>
      pathname === '/' ? `/${relative}` : `${pathname}/${relative}`,
  };

  switch (member.kind) {
    case 'file':
      if (!shouldServeStatic) return undefined;
      return serveDomainAsset(
        request,
        member.asset,
        hostname,
        host,
        runtime.serveAsset,
      );
    case 'script': {
      if (!shouldServeStatic) return undefined;
      const response = await serveDomainAsset(
        request,
        member.asset,
        hostname,
        host,
        runtime.serveAsset,
      );
      // Embed CORS BY CONSTRUCTION: a script mount exists to be loaded from
      // third-party origins, so the headers are the kind's contract.
      response.headers.set('Access-Control-Allow-Origin', '*');
      response.headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
      response.headers.set('Timing-Allow-Origin', '*');
      return response;
    }
    case 'document': {
      const body = await member.body(ctx);
      const response = new Response(body, {
        headers: { 'Content-Type': member.contentType },
      });
      return finalize(response, mountPolicy(member.routeClass, pathname));
    }
    case 'raw': {
      const response = await member.render({
        hostname,
        host,
        request,
        execution,
      });
      return finalize(response, mountPolicy(member.routeClass, pathname));
    }
    default:
      return undefined;
  }
}

function matchPublishedDir(
  pathname: string,
  publishedDirs: Readonly<Record<string, string>>,
): { readonly mountPath: string; readonly localDir: string } | undefined {
  let match:
    { readonly mountPath: string; readonly localDir: string } | undefined;
  for (const [rawMountPath, localDir] of Object.entries(publishedDirs)) {
    const mountPath =
      rawMountPath === '' || rawMountPath === '/'
        ? ''
        : rawMountPath.replace(/\/+$/, '');
    if (
      mountPath !== '' &&
      pathname !== mountPath &&
      !pathname.startsWith(`${mountPath}/`)
    ) {
      continue;
    }
    if (!match || mountPath.length > match.mountPath.length) {
      match = { mountPath, localDir };
    }
  }
  return match;
}

function mountPolicy(
  routeClass: 'public-ssr' | 'private',
  pathname: string,
): OriginRoutePolicy {
  if (routeClass === 'private') {
    return privateOriginRoutePolicy({
      kind: 'ssr',
      taints: [
        {
          code: 'explicit-private',
          message: 'Mount declared private in the host graph.',
          path: pathname,
        },
      ],
    });
  }
  return publicOriginRoutePolicy({ kind: 'ssr', routeClass: 'public-ssr' });
}

function finalize(response: Response, policy: OriginRoutePolicy): Response {
  if (response.status === 101) return response;
  try {
    applyRoutePolicyResponseHeaders(response.headers, { policy });
    return response;
  } catch {
    const headers = new Headers(response.headers);
    applyRoutePolicyResponseHeaders(headers, { policy });
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function coerceApiHandlers(
  handlers: Record<string, unknown>,
): Record<string, AnyApiRouteHandler> {
  const result: Record<string, AnyApiRouteHandler> = {};
  for (const [name, handler] of Object.entries(handlers)) {
    if (!handler || typeof handler !== 'object' || !('route' in handler)) {
      throw new TypeError(
        `Backend handler "${name}" is not a created API route handler`,
      );
    }
    // Narrowed by the shape check above; the created-handler brand is
    // established by createApiRouteHandler at construction.
    result[name] = handler as AnyApiRouteHandler;
  }
  return result;
}

function coerceStreamHandlers(
  handlers: Record<string, unknown> | undefined,
): Record<string, AnyEventStreamHandler> {
  const result: Record<string, AnyEventStreamHandler> = {};
  for (const [name, handler] of Object.entries(handlers ?? {})) {
    if (!handler || typeof handler !== 'object' || !('route' in handler)) {
      throw new TypeError(
        `Backend stream handler "${name}" is not a created event-stream handler`,
      );
    }
    result[name] = handler as AnyEventStreamHandler;
  }
  return result;
}

function coerceWebhookHandlers(
  handlers: Record<string, unknown> | undefined,
): Record<string, WebhookHandler> {
  const result: Record<string, WebhookHandler> = {};
  for (const [name, handler] of Object.entries(handlers ?? {})) {
    if (!handler || typeof handler !== 'object' || !('route' in handler)) {
      throw new TypeError(
        `Backend webhook handler "${name}" is not a created webhook handler`,
      );
    }
    result[name] = handler as WebhookHandler;
  }
  return result;
}
