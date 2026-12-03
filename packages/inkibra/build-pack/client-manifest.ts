/**
 * Client Manifest Management
 *
 * Provides on-demand client bundle building with mtime checking.
 * In production, fetches manifest from a remote URL.
 * In development, builds on-demand when sources change.
 *
 * IMPORTANT: Builds are executed in a subprocess so each client build gets
 * an isolated module graph.
 */

import {
  buildClientManifestLocally,
  invalidateLocalClientBuilds,
} from '#client-manifest-local';
import type { ClientBuildConfig } from './client-config';
import { getAssetBuildMode } from './client-config';
import type { ClientBundleInfo } from './client-stub';
import { getServerPackageDir, readPackageJson } from './server-package-dir';
export { getClientAssetTags } from './client-assets';

export { getServerPackageDir, setServerPackageDir } from './server-package-dir';

// ============================================================================
// Types
// ============================================================================

/**
 * Options for getClientManifest.
 *
 * Most configuration comes from the clientConfig (exported from .client.tsx).
 * Only environment-specific values need to be passed here.
 */
export type ClientManifestOptions = {
  /** Environment variables to inject into the build */
  envDefines: Record<string, string | undefined>;

  /**
   * Request hostname (e.g., "example.com") or `'no-site-worker'`.
   * In ship mode, used to fetch the published manifest at
   * `https://{hostname}/{clientDir}/manifest.json` (or manifestPath override)
   * before building locally — served from R2 by the Site Driver worker's
   * `siteAssets` handler. If the published manifest has a matching version,
   * the local build is skipped entirely (fast startup).
   * Pass `'no-site-worker'` for servers that will never have a published
   * asset origin (e.g., storybook, examples) to skip the fetch entirely.
   */
  hostname: string | 'no-site-worker';

  /** Force rebuild even if manifest is fresh */
  force?: boolean;
  /** Minify output (default: production only) */
  minify?: boolean;
  /** Source map generation (default: 'inline' in dev, 'none' in prod) */
  sourcemap?: 'none' | 'inline';
  /** Override manifest path (relative to hostname) */
  manifestPath?: string;
  /** Require worker manifest in ship mode (no local fallback) */
  requireManifest?: boolean;
};

// ============================================================================
// Legacy Types (for backwards compatibility)
// ============================================================================

/**
 * @deprecated Use ClientBuildConfig + ClientManifestOptions instead
 */
export type GetClientManifestOptions = {
  clientDir: string;
  entryPoint: string;
  envDefines: Record<string, string | undefined>;
  format?: 'esm' | 'iife';
  splitting?: boolean;
  minify?: boolean;
  sourcemap?: 'none' | 'inline';
  packageDir?: string;
  outputDir?: string;
  assetsPath?: string;
  sourcePatterns: string[];
  force?: boolean;
  hostname: string | 'no-site-worker';
};

// ============================================================================
// Internal State
// ============================================================================

/** Cache of fetched production manifests */
const prodManifestCache = new Map<string, ClientBundleInfo>();

/**
 * The release's published manifests, keyed by their path under the asset
 * origin (`dist/<clientDir>/manifest-<version>-<deployment>.json`), when a
 * Worker build embedded them (`publishedClientManifestsDefine` in
 * worker-build-target.ts). A Worker
 * cannot fetch its own zone's asset hosts (Cloudflare answers 522), and the
 * deploy builds it beside the frontends it publishes.
 */
declare const __INKIBRA_PUBLISHED_CLIENT_MANIFESTS__:
  Readonly<Record<string, ClientBundleInfo>> | undefined;

function bundledPublishedManifest(path: string): ClientBundleInfo | undefined {
  return typeof __INKIBRA_PUBLISHED_CLIENT_MANIFESTS__ === 'undefined'
    ? undefined
    : __INKIBRA_PUBLISHED_CLIENT_MANIFESTS__[path];
}

/**
 * Fetch manifest from production URL.
 */
async function fetchProductionManifest(
  url: string,
): Promise<ClientBundleInfo | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) {
      console.warn(`[Manifest] Failed to fetch ${url}: ${response.status}`);
      return null;
    }
    return (await response.json()) as ClientBundleInfo;
  } catch (error) {
    console.warn(`[Manifest] Error fetching ${url}:`, error);
    return null;
  }
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Get the client manifest, building if necessary.
 *
 * In ship mode, fetches the published manifest at
 * `https://{hostname}/{clientDir}/manifest.json` (served from R2 by the Site
 * Driver `siteAssets` handler). If it has a matching version, the local
 * build is skipped.
 *
 * In development, checks source file mtimes and rebuilds if stale.
 *
 * @example
 * ```typescript
 * // tempo.server.tsx
 * import { buildConfig } from './tempo.client.tsx';
 * import { getClientManifest, getClientAssetTags } from '@inkibra/build-pack';
 *
 * const manifest = await getClientManifest(buildConfig, {
 *   envDefines: { NODE_ENV },
 *   hostname: req.hostname,
 * });
 *
 * // In render:
 * {getClientAssetTags(manifest)}
 * ```
 */
export async function getClientManifest(
  clientConfig: ClientBuildConfig,
  options: ClientManifestOptions,
): Promise<ClientBundleInfo>;

/**
 * @deprecated Use the new signature: getClientManifest(clientConfig, options)
 */
export async function getClientManifest(
  options: GetClientManifestOptions,
): Promise<ClientBundleInfo>;

export async function getClientManifest(
  configOrOptions: ClientBuildConfig | GetClientManifestOptions,
  maybeOptions?: ClientManifestOptions,
): Promise<ClientBundleInfo> {
  // Handle both signatures
  let clientConfig: ClientBuildConfig;
  let options: ClientManifestOptions;
  let isLegacy = false;

  if (maybeOptions !== undefined) {
    // New signature: getClientManifest(clientConfig, options)
    clientConfig = configOrOptions as ClientBuildConfig;
    options = maybeOptions;
  } else if ('sourcePatterns' in configOrOptions) {
    // Legacy signature: getClientManifest(options)
    isLegacy = true;
    const legacyOptions = configOrOptions as GetClientManifestOptions;
    clientConfig = {
      clientDir: legacyOptions.clientDir,
      entryPoint: legacyOptions.entryPoint,
      splitting: legacyOptions.splitting,
      format: legacyOptions.format,
    };
    options = {
      envDefines: legacyOptions.envDefines,
      hostname: legacyOptions.hostname,
      force: legacyOptions.force,
      minify: legacyOptions.minify,
      sourcemap: legacyOptions.sourcemap,
    };
  } else {
    // New signature requires options with hostname
    throw new Error(
      '[Manifest] getClientManifest requires options with hostname. ' +
        'Usage: getClientManifest(buildConfig, { envDefines: {...}, hostname: req.hostname })',
    );
  }

  const cacheKey = options.manifestPath
    ? `${clientConfig.clientDir}:${options.manifestPath}`
    : clientConfig.clientDir;
  const buildMode = getAssetBuildMode();
  const requireManifest =
    options.requireManifest ??
    (buildMode === 'ship' && options.hostname !== 'no-site-worker');

  // Ship mode: fetch from worker and cache (or build once on first request)
  if (buildMode === 'ship') {
    // Check local cache first
    const cached = prodManifestCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    // Try fetching the published manifest (skip if no asset origin configured)
    if (options.hostname !== 'no-site-worker') {
      const manifestPath =
        options.manifestPath ?? `${clientConfig.clientDir}/manifest.json`;
      const normalizedManifestPath = manifestPath.replace(/^\//, '');
      const manifestUrl = `https://${options.hostname}/${normalizedManifestPath}`;

      // Compare against the SERVER package's version, not the client package's.
      // A published manifest is stamped with the server version (the local-build
      // path below reads it from `getServerPackageDir()`) and its object key
      // comes from `getVersionedManifestPath`, which uses `getServerVersion()`.
      // Reading the CLIENT package's version here could only ever match a
      // frontend whose entry point happens to live inside the server package —
      // so DJMC's OTA manifests 500'd on every deployed host with "worker has
      // v7.0.0-preview-…, local is v0.2.0-preview-…" (djmc-app's own version).
      // Computed here rather than via `getServerVersion()` — that lives in
      // `./version`, which lazily requires this module, so importing it
      // statically would close an import cycle. Same precedence, same result.
      const localVersion =
        process.env.ASSET_VERSION ??
        readPackageJson(getServerPackageDir()).version ??
        '0.0.0';

      const manifest =
        bundledPublishedManifest(normalizedManifestPath) ??
        (await fetchProductionManifest(manifestUrl));
      if (manifest && manifest.version === localVersion) {
        console.log(
          `[Manifest] Using cached manifest from worker for ${clientConfig.clientDir} (v${localVersion})`,
        );
        prodManifestCache.set(cacheKey, manifest);
        return manifest;
      }
      if (manifest) {
        console.log(
          `[Manifest] Version mismatch for ${clientConfig.clientDir}: worker has v${manifest.version}, local is v${localVersion}`,
        );
        if (requireManifest) {
          throw new Error(
            `[Manifest] Worker manifest version mismatch for ${clientConfig.clientDir}: worker has v${manifest.version}, local is v${localVersion}`,
          );
        }
      } else {
        console.log(
          `[Manifest] Worker returned no manifest for ${clientConfig.clientDir} (${manifestUrl})`,
        );
        if (requireManifest) {
          throw new Error(
            `[Manifest] Worker returned no manifest for ${clientConfig.clientDir} (${manifestUrl})`,
          );
        }
      }
    }

    // Fall through to local build
  }

  return buildClientManifestLocally({
    clientConfig,
    options,
    cacheKey,
    legacySourcePatterns: isLegacy
      ? (configOrOptions as GetClientManifestOptions).sourcePatterns
      : undefined,
    shipCache: prodManifestCache,
  });
}

/**
 * Clear the production manifest cache.
 * Useful for testing or forcing a refresh.
 */
export function clearManifestCache(clientDir?: string): void {
  if (clientDir) prodManifestCache.delete(clientDir);
  else prodManifestCache.clear();
  invalidateLocalClientBuilds(clientDir);
}

/**
 * Clear the HMR mtime cache for a specific frontend.
 * Called by HMR registry when triggering rebuilds.
 * @internal
 */
export function clearMtimeCache(clientDir: string): void {
  invalidateLocalClientBuilds(clientDir);
}

/**
 * Get app manifest info for legacy single-file OTA updates (iOS).
 */
export function getClientAppManifestInfo(manifest: ClientBundleInfo) {
  return {
    url: manifest.entryUrl,
    hash: manifest.entryHash,
    fullHash: manifest.entryFullHash,
  };
}
