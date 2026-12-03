/**
 * Shared OG library types consumed by both worker and client-side lib.
 *
 * Invariant: nothing here imports from the worker; these types are pure
 * domain primitives that worker/config.ts and any future lib code can
 * depend on without creating cycles.
 */

// ---------------------------------------------------------------------------
// Tenant routing
// ---------------------------------------------------------------------------

/**
 * A tenant maps an incoming hostname to a capture origin.
 * `captureOrigin` is the URL the headless browser navigates to — callers
 * are responsible for ensuring it resolves to the correct environment.
 */
export type OgTenant = {
  /** Logical tenant identifier, e.g. "acme" */
  id: string;
  /** Hostname pattern(s) this tenant owns, e.g. "acme.com" */
  hostnames: string[];
  /** Base URL used to build the page URL for the screenshot, e.g. "https://acme.com" */
  captureOrigin: string;
};

// ---------------------------------------------------------------------------
// Capture requests and results
// ---------------------------------------------------------------------------

export type OgCaptureServiceConfig = {
  accountId: string;
  apiToken: string;
  endpoint?: string;
};

/**
 * Parameters describing a single OG image capture request.
 * All fields are intentionally loose (no required path structure) so the
 * worker and any test harness can populate them without shared coupling.
 */
export type OgCaptureRequest = {
  /** Absolute URL of the page to capture */
  pageUrl: string;
  /** Desired output dimensions */
  viewport: OgViewport;
  /** Tenant context for routing and cache namespacing */
  tenantId: string;
  /** Optional cache key override; defaults to a deterministic hash of pageUrl */
  cacheKey?: string;
};

export type OgViewport = {
  width: number;
  height: number;
  /** Device pixel ratio; defaults to 1 */
  deviceScaleFactor?: number;
};

/** Standard OG image dimensions — 1.91:1 aspect ratio */
export const DEFAULT_OG_VIEWPORT: OgViewport = {
  width: 1200,
  height: 630,
  deviceScaleFactor: 1,
} as const;

export type OgCaptureResult =
  | { status: 'hit'; imageBytes: Uint8Array; metadata: OgCacheMetadata }
  | { status: 'miss'; imageBytes: Uint8Array; metadata: OgCacheMetadata }
  | { status: 'error'; reason: string };

export type OgVideoCaptureRequest = OgCaptureRequest & {
  durationMs: number;
  frameRate?: number;
};

export type OgVideoFrame = {
  timestampMs: number;
  imageBytes: Uint8Array;
  contentType: string;
};

export type OgVideoCaptureResult =
  | {
      status: 'ok';
      frames: OgVideoFrame[];
      frameRate: number;
      durationMs: number;
    }
  | {
      status: 'error';
      reason: string;
    };

// ---------------------------------------------------------------------------
// Cache metadata
// ---------------------------------------------------------------------------

/**
 * Metadata stored alongside a cached OG image.
 * `capturedAt` is epoch-ms so it survives JSON round-trips without timezone
 * ambiguity.
 */
export type OgCacheMetadata = {
  tenantId: string;
  pageUrl: string;
  capturedAt: number;
  /** Content-Type of the stored image, e.g. "image/png" */
  contentType: string;
  /** TTL in seconds applied when the entry was written */
  ttl: number;
};

// ---------------------------------------------------------------------------
// Extraction helpers
// ---------------------------------------------------------------------------

/**
 * Structured OG tag extraction result. All fields are optional because any
 * real page may omit any tag; callers must handle absence explicitly rather
 * than receiving a null-filled record.
 */
export type OgTagExtraction = {
  title?: string;
  description?: string;
  imageUrl?: string;
  url?: string;
  siteName?: string;
  type?: string;
};
