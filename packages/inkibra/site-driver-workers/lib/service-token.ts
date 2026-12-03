/**
 * Attach CF Access service-token headers so origin Access applications that
 * require a service token let the worker's subrequests through.
 *
 * Secrets are bound as `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` at
 * deploy time. Absent secrets = no-op (dev / unauthenticated origins).
 */
export function applyServiceTokenHeaders(
  request: Request,
  env: Record<string, unknown>,
): void {
  const clientId = env.CF_ACCESS_CLIENT_ID;
  const clientSecret = env.CF_ACCESS_CLIENT_SECRET;
  if (typeof clientId === 'string' && typeof clientSecret === 'string') {
    request.headers.set('CF-Access-Client-Id', clientId);
    request.headers.set('CF-Access-Client-Secret', clientSecret);
  }
}

/**
 * Attach the forwarded-host trust token so the origin honors the worker's
 * `X-Forwarded-Host`. The origin (denzel-bun `createRouter`) verifies this
 * against its per-deployment `forwardedHostToken`. Bound as
 * `SITE_DRIVER_FORWARDED_HOST_TOKEN` at deploy time; absent secret = no-op
 * (workerless / local origins that declare no token expectation).
 */
export function applyForwardedHostToken(
  request: Request,
  env: Record<string, unknown>,
): void {
  const token = env.SITE_DRIVER_FORWARDED_HOST_TOKEN;
  if (typeof token === 'string' && token.length > 0) {
    request.headers.set('X-Site-Driver-Forwarded-Token', token);
  }
}

/** Attach the private PDF-template authorization token to origin and browser requests. */
export function applyPdfRenderToken(
  request: Request,
  env: Record<string, unknown>,
): void {
  const token = env.SITE_DRIVER_PDF_RENDER_TOKEN;
  if (typeof token === 'string' && token.length > 0) {
    request.headers.set('X-Inkibra-Pdf-Render', token);
  }
}

/**
 * Read the effective request hostname. Worker entry always strips any
 * client-provided `X-Forwarded-Host` before forwarding, so at subrequest
 * origination time we trust `url.hostname`.
 */
export function getRequestHost(request: Request): string {
  return new URL(request.url).hostname;
}
