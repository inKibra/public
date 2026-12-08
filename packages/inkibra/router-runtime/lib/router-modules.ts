const HSTS_VALUE = 'max-age=31536000; includeSubDomains; preload';

type LoggerLike = {
  readonly child?: (bindings: {
    readonly component: string;
    readonly protocol?: string;
  }) => LoggerLike;
  readonly info: (message: string, args?: unknown) => void;
};

type TimerHandle = ReturnType<typeof setTimeout>;

type HstsRouterModule = {
  readonly type: 'hsts';
};

type CompressionRouterModule = {
  readonly type: 'compression';
};

export type CorsOptions = {
  readonly allowedOrigins: readonly string[];
  readonly allowedMethods: readonly string[];
  readonly allowedHeaders: readonly string[];
  readonly exposeHeaders?: readonly string[];
  readonly allowCredentials?: boolean;
};

type CorsRouterModule = {
  readonly type: 'cors';
  readonly options: CorsOptions;
};

export type RequestLoggingOptions = {
  readonly logger: LoggerLike;
  readonly requestId?: boolean;
  readonly gcpTrace?: boolean;
  readonly cloudProjectName?: string;
  readonly timeoutMs?: number;
};

type RequestLoggingRouterModule = {
  readonly type: 'requestLogging';
  readonly options: RequestLoggingOptions;
};

type HealthCheckRouterModule = {
  readonly type: 'healthCheck';
  readonly path: string;
  readonly userAgentMatch: RegExp;
  readonly logIntervalMs: number;
};

export type DevPolicyVerifier = (
  request: Request,
  response: Response,
) => Response | Promise<Response>;

type DevPolicyVerifierRouterModule = {
  readonly type: 'devPolicyVerifier';
  readonly verify: DevPolicyVerifier;
};

export type RouterModule =
  | HstsRouterModule
  | CompressionRouterModule
  | CorsRouterModule
  | RequestLoggingRouterModule
  | HealthCheckRouterModule
  | DevPolicyVerifierRouterModule;

export type RootRedirect = {
  readonly domain: string;
  readonly basePath: string;
  readonly statusCode?: 301 | 302;
};

type RequestLoggingState = {
  readonly logger: LoggerLike;
  readonly requestId: boolean;
  readonly gcpTrace: boolean;
  readonly cloudProjectName: string;
  readonly timeoutMs: number;
};

type CorsState = {
  readonly allowedOrigins: ReadonlySet<string>;
  readonly allowedMethods: string;
  readonly allowedMethodSet: ReadonlySet<string>;
  readonly allowedHeaders: string;
  readonly allowedHeaderSet: ReadonlySet<string>;
  readonly exposeHeaders: string;
  readonly allowCredentials: boolean;
};

type HealthCheckState = {
  readonly path: string;
  readonly userAgentMatch: RegExp;
  readonly logIntervalMs: number;
  healthCheckCount: number;
  /** When the count began; the next check after `logIntervalMs` logs it. */
  countSince: number;
  firstHealthCheckLogged: boolean;
};

export type RouterModuleState = {
  readonly hsts: boolean;
  readonly compression: boolean;
  readonly cors?: CorsState;
  readonly requestLogging?: RequestLoggingState;
  readonly devPolicyVerifiers: readonly DevPolicyVerifier[];
  readonly healthChecks: HealthCheckState[];
};

export type RouterRequestRun = {
  readonly requestContext?: RequestLogContext;
  readonly timeoutId?: TimerHandle;
};

type RequestLogContext = {
  readonly requestId: string;
  readonly trace?: string;
  readonly startedAt: number;
  readonly pathname: string;
  readonly hostname: string;
  readonly userAgent: string | undefined;
};

export function hsts(): RouterModule {
  return { type: 'hsts' };
}

export function compression(): RouterModule {
  return { type: 'compression' };
}

export function cors(options: CorsOptions): RouterModule {
  return { type: 'cors', options };
}

export function requestLogging(options: RequestLoggingOptions): RouterModule {
  return { type: 'requestLogging', options };
}

export function devPolicyVerifier(verify: DevPolicyVerifier): RouterModule {
  return { type: 'devPolicyVerifier', verify };
}

export function healthCheck(
  path: string,
  userAgentMatch: RegExp,
  logIntervalMs = 30000,
): RouterModule {
  return { type: 'healthCheck', path, userAgentMatch, logIntervalMs };
}

function appendVary(headers: Headers, value: string): void {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('vary', value);
    return;
  }
  const values = existing.split(',').map((entry) => entry.trim().toLowerCase());
  if (!values.includes(value.toLowerCase())) {
    headers.set('vary', `${existing}, ${value}`);
  }
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

function normalizeHeaderName(header: string): string {
  return header.trim().toLowerCase();
}

function normalizeMethod(method: string): string {
  return method.trim().toUpperCase();
}

function createCorsState(options: CorsOptions): CorsState {
  const allowedOrigins = new Set(
    options.allowedOrigins.map(normalizeOrigin).filter(Boolean),
  );
  const allowedMethods = [
    ...new Set(options.allowedMethods.map(normalizeMethod).filter(Boolean)),
  ];
  const allowedHeaders = [
    ...new Map(
      options.allowedHeaders
        .map((header) => header.trim())
        .filter(Boolean)
        .map((header) => [normalizeHeaderName(header), header] as const),
    ).values(),
  ];
  const exposeHeaders = [
    ...new Set(options.exposeHeaders?.map((header) => header.trim()) ?? []),
  ].filter(Boolean);
  return {
    allowedOrigins,
    allowedMethods: allowedMethods.join(', '),
    allowedMethodSet: new Set(allowedMethods),
    allowedHeaders: allowedHeaders.join(', '),
    allowedHeaderSet: new Set(allowedHeaders.map(normalizeHeaderName)),
    exposeHeaders: exposeHeaders.join(', '),
    allowCredentials: options.allowCredentials ?? false,
  };
}

function getAllowedCorsOrigin(
  request: Request,
  corsState: CorsState,
): string | undefined {
  const origin = request.headers.get('origin');
  if (!origin) return undefined;
  const normalizedOrigin = normalizeOrigin(origin);
  return corsState.allowedOrigins.has(normalizedOrigin)
    ? normalizedOrigin
    : undefined;
}

function arePreflightHeadersAllowed(
  request: Request,
  corsState: CorsState,
): boolean {
  const requestedHeaders = request.headers.get(
    'access-control-request-headers',
  );
  if (!requestedHeaders) return true;
  return requestedHeaders
    .split(',')
    .map(normalizeHeaderName)
    .filter(Boolean)
    .every((header) => corsState.allowedHeaderSet.has(header));
}

function applyCorsHeaders(
  headers: Headers,
  origin: string,
  corsState: CorsState,
): void {
  headers.set('Access-Control-Allow-Origin', origin);
  if (corsState.allowCredentials) {
    headers.set('Access-Control-Allow-Credentials', 'true');
  }
  if (corsState.exposeHeaders.length > 0) {
    headers.set('Access-Control-Expose-Headers', corsState.exposeHeaders);
  }
  appendVary(headers, 'Origin');
}

function getLoggingHostname(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-host');
  const host =
    forwarded ?? request.headers.get('host') ?? new URL(request.url).host;
  return host.split(':')[0] ?? host;
}

function getPathname(request: Request): string {
  return new URL(request.url).pathname;
}

function normalizeRequestId(requestId: string): string {
  return requestId.trim().replaceAll('-', '');
}

function getRequestId(request: Request): string {
  const supplied =
    request.headers.get('X-Inkibra-Request-ID') ??
    request.headers.get('X-Request-ID');
  const normalized = supplied ? normalizeRequestId(supplied) : '';
  return normalized.length === 0
    ? crypto.randomUUID().replaceAll('-', '')
    : normalized;
}

function createRequestLogContext(
  request: Request,
  logging: RequestLoggingState,
): RequestLogContext {
  const requestId = getRequestId(request);
  return {
    requestId,
    trace: logging.gcpTrace
      ? `projects/${logging.cloudProjectName}/traces/${requestId}`
      : undefined,
    startedAt: performance.now(),
    pathname: getPathname(request),
    hostname: getLoggingHostname(request),
    userAgent: request.headers.get('user-agent') ?? undefined,
  };
}

function createRequestLogFields(
  request: Request,
  context: RequestLogContext,
  response?: Response,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    requestId: context.requestId,
    method: request.method,
    url: request.url,
    pathname: context.pathname,
    hostname: context.hostname,
    userAgent: context.userAgent,
    statusCode: response?.status,
    durationMs: Math.round(performance.now() - context.startedAt),
  };
  if (context.trace) {
    fields['logging.googleapis.com/trace'] = context.trace;
    fields['logging.googleapis.com/trace_sampled'] = true;
    fields.trace = context.trace;
  }
  return fields;
}

function isEventStreamRequest(request: Request): boolean {
  return request.headers.get('accept')?.includes('text/event-stream') ?? false;
}

function shouldCompress(request: Request, response: Response): boolean {
  if (request.headers.get('x-no-compression') !== null) return false;
  if (request.headers.get('accept')?.includes('text/event-stream')) {
    return false;
  }
  if (
    response.headers
      .get('content-type')
      ?.toLowerCase()
      .includes('text/event-stream')
  ) {
    return false;
  }
  if (!request.headers.get('accept-encoding')?.toLowerCase().includes('gzip')) {
    return false;
  }
  if (response.headers.has('content-encoding')) return false;
  if (
    response.status < 200 ||
    response.status === 204 ||
    response.status === 304
  ) {
    return false;
  }
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  return (
    contentType.includes('text/') ||
    contentType.includes('json') ||
    contentType.includes('javascript') ||
    contentType.includes('xml')
  );
}
async function gzipResponse(response: Response): Promise<Response> {
  const stream = response.body?.pipeThrough(new CompressionStream('gzip'));
  if (!stream) return response;
  const headers = new Headers(response.headers);
  headers.set('Content-Encoding', 'gzip');
  headers.delete('Content-Length');
  appendVary(headers, 'Accept-Encoding');
  // Workerd otherwise compresses these already-encoded bytes a second time.
  // Standard Fetch implementations ignore the additional response option.
  const init: ResponseInit & { encodeBody: 'manual' } = {
    status: response.status,
    statusText: response.statusText,
    headers,
    encodeBody: 'manual',
  };
  return new Response(stream, init);
}

export function createRouterModuleState(
  modules: readonly RouterModule[],
): RouterModuleState {
  let hstsEnabled = false;
  let compressionEnabled = false;
  let requestLoggingState: RequestLoggingState | undefined;
  let corsState: CorsState | undefined;
  const devPolicyVerifiers: DevPolicyVerifier[] = [];
  const healthModuleConfigs: HealthCheckRouterModule[] = [];

  for (const module of modules) {
    if (module.type === 'hsts') {
      hstsEnabled = true;
      continue;
    }
    if (module.type === 'compression') {
      compressionEnabled = true;
      continue;
    }
    if (module.type === 'cors') {
      corsState = createCorsState(module.options);
      continue;
    }
    if (module.type === 'requestLogging') {
      requestLoggingState = {
        logger:
          module.options.logger.child?.({
            component: 'http-logging',
            protocol: 'http',
          }) ?? module.options.logger,
        requestId: module.options.requestId ?? true,
        gcpTrace: module.options.gcpTrace ?? false,
        cloudProjectName: module.options.cloudProjectName ?? '',
        timeoutMs: module.options.timeoutMs ?? 30000,
      };
      continue;
    }
    if (module.type === 'devPolicyVerifier') {
      devPolicyVerifiers.push(module.verify);
      continue;
    }
    healthModuleConfigs.push(module);
  }

  // No timer: a router can be built per request (a Worker's domain router
  // is, around its request's infra), and one interval per router outlives
  // it in a long-lived process. The count is logged by the first check
  // after its interval instead.
  const healthChecks = healthModuleConfigs.map<HealthCheckState>((module) => ({
    path: module.path,
    userAgentMatch: module.userAgentMatch,
    logIntervalMs: module.logIntervalMs,
    healthCheckCount: 0,
    countSince: Date.now(),
    firstHealthCheckLogged: false,
  }));

  return {
    hsts: hstsEnabled,
    compression: compressionEnabled,
    cors: corsState,
    requestLogging: requestLoggingState,
    devPolicyVerifiers,
    healthChecks,
  };
}

export function beginRouterRequest(
  request: Request,
  state: RouterModuleState,
): RouterRequestRun {
  if (!state.requestLogging) return {};
  const requestContext = createRequestLogContext(request, state.requestLogging);
  if (isEventStreamRequest(request)) return { requestContext };
  const timeoutId = setTimeout(() => {
    state.requestLogging?.logger.info(
      'Denzel HTTP Request Timed Out:',
      createRequestLogFields(request, requestContext),
    );
  }, state.requestLogging.timeoutMs);
  timeoutId.unref?.();
  return { requestContext, timeoutId };
}

export function handleHealthCheck(
  request: Request,
  state: RouterModuleState,
): Response | null {
  const pathname = getPathname(request);
  for (const health of state.healthChecks) {
    if (
      request.method === 'GET' &&
      pathname === health.path &&
      health.userAgentMatch.test(request.headers.get('user-agent') ?? '')
    ) {
      const now = Date.now();
      if (!health.firstHealthCheckLogged) {
        state.requestLogging?.logger.info('Denzel Server Reported Healthy.');
        health.firstHealthCheckLogged = true;
        health.countSince = now;
      } else {
        health.healthCheckCount++;
        const elapsed = now - health.countSince;
        if (elapsed >= health.logIntervalMs) {
          state.requestLogging?.logger.info(
            `Number of health checks passed last ${Math.round(elapsed / 1000)} seconds: ${health.healthCheckCount}`,
          );
          health.healthCheckCount = 0;
          health.countSince = now;
        }
      }
      return new Response('OK', { status: 200 });
    }
  }
  return null;
}

export function handleRootRedirect(
  request: Request,
  redirects: readonly RootRedirect[],
  hostname: string,
): Response | null {
  const url = new URL(request.url);
  if (url.pathname !== '/') return null;
  const redirect = redirects.find((entry) => entry.domain === hostname);
  if (!redirect) return null;
  return new Response(null, {
    status: redirect.statusCode ?? 302,
    headers: { Location: `${redirect.basePath}${url.search}` },
  });
}

export function handleCorsPreflight(
  request: Request,
  state: RouterModuleState,
): Response | null {
  if (!state.cors || request.method !== 'OPTIONS') return null;
  const allowedOrigin = getAllowedCorsOrigin(request, state.cors);
  if (!allowedOrigin) {
    if (!request.headers.has('origin')) return null;
    const deniedHeaders = new Headers();
    appendVary(deniedHeaders, 'Origin');
    return new Response(null, { status: 403, headers: deniedHeaders });
  }
  const requestedMethod = normalizeMethod(
    request.headers.get('access-control-request-method') ?? '',
  );
  if (
    requestedMethod.length === 0 ||
    !state.cors.allowedMethodSet.has(requestedMethod) ||
    !arePreflightHeadersAllowed(request, state.cors)
  ) {
    const deniedHeaders = new Headers();
    appendVary(deniedHeaders, 'Origin');
    return new Response(null, { status: 403, headers: deniedHeaders });
  }
  const headers = new Headers();
  applyCorsHeaders(headers, allowedOrigin, state.cors);
  headers.set('Access-Control-Allow-Methods', state.cors.allowedMethods);
  headers.set('Access-Control-Allow-Headers', state.cors.allowedHeaders);
  return new Response(null, { status: 204, headers });
}

export function handleCorsForbiddenOrigin(
  request: Request,
  state: RouterModuleState,
): Response | null {
  if (!state.cors || request.method === 'OPTIONS') return null;
  if (!request.headers.has('origin')) return null;
  if (getAllowedCorsOrigin(request, state.cors)) return null;
  const deniedHeaders = new Headers();
  appendVary(deniedHeaders, 'Origin');
  return new Response(null, { status: 403, headers: deniedHeaders });
}

export async function finishRouterRequest(
  request: Request,
  response: Response,
  state: RouterModuleState,
  run: RouterRequestRun,
): Promise<Response> {
  let next = response;
  // An upgrade is a native transport response, not an HTTP body to reconstruct.
  // In particular, standard Response cannot represent status 101 or its socket.
  const upgraded = response.status === 101;
  if (
    !upgraded &&
    (state.hsts ||
      state.cors ||
      (state.requestLogging?.requestId && run.requestContext))
  ) {
    const headers = new Headers(next.headers);
    if (run.requestContext && state.requestLogging?.requestId) {
      headers.set('X-Request-ID', run.requestContext.requestId);
    }
    if (state.hsts) {
      headers.set('Strict-Transport-Security', HSTS_VALUE);
    }
    if (
      state.cors &&
      request.method !== 'OPTIONS' &&
      request.headers.has('origin')
    ) {
      appendVary(headers, 'Origin');
      const allowedOrigin = getAllowedCorsOrigin(request, state.cors);
      if (allowedOrigin) {
        applyCorsHeaders(headers, allowedOrigin, state.cors);
      }
    }
    next = new Response(next.body, {
      status: next.status,
      statusText: next.statusText,
      headers,
    });
  }

  if (!upgraded && state.compression && shouldCompress(request, next)) {
    next = await gzipResponse(next);
  }
  if (!upgraded) {
    for (const verify of state.devPolicyVerifiers) {
      next = await verify(request, next);
    }
  }

  if (state.requestLogging && run.requestContext) {
    state.requestLogging.logger.info(
      'Denzel HTTP Request Handled:',
      createRequestLogFields(request, run.requestContext, next),
    );
  }
  return next;
}

export function endRouterRequest(run: RouterRequestRun): void {
  if (run.timeoutId) clearTimeout(run.timeoutId);
}
