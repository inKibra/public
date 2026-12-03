import {
  applyEdgePolicyHeaders,
  PRIVATE_ROUTE_CACHE_CONTROL,
} from '@inkibra/site-driver-core';

/** Build a fail-closed artifact response that intermediaries cannot retain. */
export function privateArtifactResponse(
  body: BodyInit | null,
  init: ResponseInit,
): Response {
  const headers = new Headers(init.headers);
  headers.set('Cache-Control', PRIVATE_ROUTE_CACHE_CONTROL);
  applyEdgePolicyHeaders(headers, { routeClass: 'private' });
  return new Response(body, { ...init, headers });
}
