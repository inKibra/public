// OG capture/extract library surface.
//
// The V1 tenant OG worker (worker entry, tenant routing, screenshot/video
// capture, durable object) was removed once it had zero consumers; the
// site-driver-workers OG handler is the production path. Only the shared
// capture/extract library remains here.

export {
  buildBrowserRenderingScreenshotRequest,
  captureOgImageWithRestApi,
  createOgCacheKey,
  createOgCacheMetadata,
  normalizeOgCaptureRequest,
} from './lib/capture';
export {
  extractOgDocument,
  extractOgTags,
  extractOgTemplate,
} from './lib/extract';

// Shared library types
export type {
  OgCacheMetadata,
  OgCaptureRequest,
  OgCaptureResult,
  OgCaptureServiceConfig,
  OgTagExtraction,
  OgTenant,
  OgVideoCaptureRequest,
  OgVideoCaptureResult,
  OgVideoFrame,
  OgViewport,
} from './lib/types';
export { DEFAULT_OG_VIEWPORT } from './lib/types';
