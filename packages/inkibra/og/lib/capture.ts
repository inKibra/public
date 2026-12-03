import {
  DEFAULT_OG_VIEWPORT,
  type OgCacheMetadata,
  type OgCaptureRequest,
  type OgCaptureResult,
  type OgCaptureServiceConfig,
  type OgViewport,
} from './types';

export type OgFetch = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

function normalizeViewport(viewport?: Partial<OgViewport>): OgViewport {
  return {
    width: viewport?.width ?? DEFAULT_OG_VIEWPORT.width,
    height: viewport?.height ?? DEFAULT_OG_VIEWPORT.height,
    deviceScaleFactor:
      viewport?.deviceScaleFactor ?? DEFAULT_OG_VIEWPORT.deviceScaleFactor,
  };
}

export function normalizeOgCaptureRequest(
  request: Partial<OgCaptureRequest> & {
    pageUrl: string;
    tenantId: string;
  },
): OgCaptureRequest {
  return {
    pageUrl: request.pageUrl,
    tenantId: request.tenantId,
    viewport: normalizeViewport(request.viewport),
    cacheKey: request.cacheKey,
  };
}

export function createOgCacheKey(request: OgCaptureRequest): string {
  const viewport = request.viewport;
  return [
    request.tenantId,
    request.pageUrl,
    `${viewport.width}x${viewport.height}@${viewport.deviceScaleFactor ?? 1}`,
  ].join('::');
}

export function createOgCacheMetadata(args: {
  request: OgCaptureRequest;
  ttl: number;
  contentType: string;
}): OgCacheMetadata {
  return {
    tenantId: args.request.tenantId,
    pageUrl: args.request.pageUrl,
    capturedAt: Date.now(),
    contentType: args.contentType,
    ttl: args.ttl,
  };
}

export function buildBrowserRenderingScreenshotRequest(
  request: OgCaptureRequest,
): Record<string, unknown> {
  return {
    url: request.pageUrl,
    viewport: {
      width: request.viewport.width,
      height: request.viewport.height,
      deviceScaleFactor: request.viewport.deviceScaleFactor ?? 1,
    },
    screenshotOptions: {
      type: 'png',
      fullPage: false,
    },
  };
}

function normalizeImageBytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

export async function captureOgImageWithRestApi(args: {
  config: OgCaptureServiceConfig;
  request: OgCaptureRequest;
  fetcher?: OgFetch;
}): Promise<Extract<OgCaptureResult, { status: 'miss' | 'error' }>> {
  const endpoint =
    args.config.endpoint ??
    `https://api.cloudflare.com/client/v4/accounts/${args.config.accountId}/browser-rendering/screenshot`;
  const response = await (args.fetcher ?? fetch)(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${args.config.apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(buildBrowserRenderingScreenshotRequest(args.request)),
  });

  if (!response.ok) {
    return {
      status: 'error',
      reason: `Browser Rendering screenshot failed with ${response.status}`,
    };
  }

  const contentType = response.headers.get('content-type') ?? 'image/png';
  return {
    status: 'miss',
    imageBytes: normalizeImageBytes(await response.arrayBuffer()),
    metadata: createOgCacheMetadata({
      request: args.request,
      ttl: 0,
      contentType,
    }),
  };
}
