import type {
  SiteDriverConfig,
  SiteDriverSiteManifest,
} from '@inkibra/site-driver-core';
import {
  type RouterCacheProps,
  renderRouterResponse,
  routerCacheTags,
} from './router-render';

type DefaultExport = Cloudflare.Exports['default'];
type CachedRouterExport = Cloudflare.Exports['CachedRouter'];

/**
 * Minimal `ExecutionContext` test double for code paths that never reach
 * `ctx.exports.CachedRouter` (e.g. requests short-circuited before router
 * dispatch, or explicitly credentialed/bypass-path requests). Use
 * `createRouterTestExecutionContext` instead for anything that exercises
 * the cache-eligible dispatch path.
 */
export function createTestExecutionContext(args?: {
  props?: unknown;
  waitUntil?: (promise: Promise<unknown>) => void;
}): ExecutionContext {
  return {
    waitUntil: args?.waitUntil ?? (() => {}),
    passThroughOnException() {},
    abort() {},
    props: args?.props ?? {},
    exports: {
      default: unusedDefaultLoopback(),
      CachedRouter: unusedCachedRouterLoopback(),
    },
    tracing: noopTracing(),
    mapVirtualHost: unusedMapVirtualHost,
  };
}

/**
 * `ExecutionContext` test double whose `ctx.exports.CachedRouter` is wired
 * to a working loopback: it replicates the real `CachedRouter.fetch()` (see
 * `./cached-router.ts`) by calling the same shared `renderRouterResponse`
 * with the same Cache-Tag scheme, without needing `cloudflare:workers`
 * (unresolvable under Bun — see `./cached-router.ts`'s module comment) or a
 * live Workers Cache.
 *
 * This proves dispatch correctness: fail-closed gating (which requests the
 * gateway routes here at all), `ctx.props` plumbing, and Cache-Control/
 * Cache-Tag shaping. It does NOT simulate Workers Cache's HIT/MISS/UPDATING
 * skip-execution semantics — every call here really executes, exactly like
 * a permanent cache MISS. That behavior can only be proven against a live
 * deployed preview (see the goal's "Workers Cache live behavior matrix"
 * requirement).
 */
export function createRouterTestExecutionContext(args: {
  env: Record<string, unknown>;
  config: SiteDriverConfig;
  calls?: RouterCacheProps[];
  publicRouteRules?: SiteDriverSiteManifest['publicRouteRules'];
  waitUntil?: (promise: Promise<unknown>) => void;
}): ExecutionContext {
  const ctx: ExecutionContext = {
    waitUntil: args.waitUntil ?? (() => {}),
    passThroughOnException() {},
    abort() {},
    props: {},
    exports: {
      default: unusedDefaultLoopback(),
      CachedRouter: cachedRouterLoopback(args, () => ctx),
    },
    tracing: noopTracing(),
    mapVirtualHost: unusedMapVirtualHost,
  };
  return ctx;
}

/**
 * Real, behaviorally faithful `ctx.exports.CachedRouter` loopback. Its
 * declared type (`CachedRouterExport`) is Cloudflare's generated Cap'n
 * Proto RPC provider type, marshaled at runtime by the real Workers
 * platform — no plain JS object can honestly reconstruct that shape ahead
 * of time, so the object built here is asserted to it at one documented
 * boundary. Every field on the object itself is a real implementation, not
 * a stub: only the exact generated RPC surface (e.g. `invalidateHost` as an
 * RPC stub method) is approximated, and this package's tests never call it.
 */
function cachedRouterLoopback(
  args: {
    env: Record<string, unknown>;
    config: SiteDriverConfig;
    calls?: RouterCacheProps[];
    publicRouteRules?: SiteDriverSiteManifest['publicRouteRules'];
  },
  getCtx: () => ExecutionContext,
): CachedRouterExport {
  const loopback = (opts: { props?: RouterCacheProps }) => ({
    fetch: async (request: Request): Promise<Response> => {
      if (!opts.props) {
        throw new Error('CachedRouter loopback called without props');
      }
      args.calls?.push(opts.props);
      return renderRouterResponse({
        request,
        env: args.env,
        ctx: getCtx(),
        config: args.config,
        host: opts.props.host,
        requestHasCredentials: false,
        deploymentId: opts.props.deploymentId,
        publicRouteRules: args.publicRouteRules,
        cacheTag: routerCacheTags(
          opts.props.host,
          opts.props.deploymentId,
        ).join(','),
      });
    },
  });
  return loopback as unknown as CachedRouterExport;
}

/** `ctx.exports.CachedRouter` loopback for tests that never dispatch
 *  through it — throws if a code path unexpectedly reaches it. */
function unusedCachedRouterLoopback(): CachedRouterExport {
  const stub = {
    fetch: async (): Promise<Response> => {
      throw new Error('ctx.exports.CachedRouter is not wired in this test');
    },
  };
  return Object.assign(
    (_opts?: { props?: RouterCacheProps }) => stub,
    stub,
  ) as unknown as CachedRouterExport;
}

/** `ctx.exports.default` loopback: unused by every test in this package
 *  (nothing dispatches back into the gateway entrypoint from within
 *  itself), but required to satisfy `Cloudflare.Exports`, which includes
 *  every top-level export of `worker.ts`. Same RPC-marshaling rationale as
 *  {@link cachedRouterLoopback}. */
function unusedDefaultLoopback(): DefaultExport {
  const stub = {
    fetch: async (): Promise<Response> => {
      throw new Error('ctx.exports.default is not wired in tests');
    },
    connect: (): never => {
      throw new Error('ctx.exports.default is not wired in tests');
    },
  };
  return Object.assign(
    (_opts?: { props?: unknown }) => stub,
    stub,
  ) as unknown as DefaultExport;
}

class NoopSpan implements Span {
  readonly isTraced = false;

  setAttribute(_key: string, _value: boolean | number | string): this {
    return this;
  }

  setAttributes(
    _attributes: Record<string, boolean | number | string | undefined>,
  ): this {
    return this;
  }

  spanContext(): TracingSpanContext {
    return { traceId: '', spanId: '', traceFlags: 0 };
  }

  recordException(_exception: Parameters<Span['recordException']>[0]): void {}

  updateName(_name: string): this {
    return this;
  }

  setStatus(_status: TracingSpanStatus): this {
    return this;
  }

  end(): void {}
}

function unusedMapVirtualHost(): never {
  throw new Error('ctx.mapVirtualHost is not wired in tests');
}

function noopTracing(): Tracing {
  const noopSpan = new NoopSpan();
  const runSpan = <T, A extends unknown[]>(
    _name: string,
    callback: (span: Span, ...args: A) => T,
    ...args: A
  ): T => callback(noopSpan, ...args);
  return {
    enterSpan: runSpan,
    startActiveSpan: runSpan,
    startSpan: () => noopSpan,
    getActiveSpan: () => undefined,
    withActiveSpan: <T, A extends unknown[]>(
      _span: Span,
      callback: (...args: A) => T,
      ...args: A
    ): T => callback(...args),
    Span: NoopSpan,
  };
}
