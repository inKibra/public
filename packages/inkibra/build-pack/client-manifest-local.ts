/**
 * Local client builds: the development path of `getClientManifest`, which
 * builds a frontend's client bundle in a Bun subprocess when its sources
 * change and registers it for HMR. Bun-only; a Worker resolves
 * `#client-manifest-local` to `client-manifest-local.workerd.ts`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ClientBuildConfig } from './client-config';
import {
  getAssetBuildMode,
  isHmrEnabled,
  resolveClientPlugins,
} from './client-config';
import type { ClientManifestOptions } from './client-manifest';
import type { ClientBundleInfo } from './client-stub';
import { hmrRegistry } from './hmr';
import { getSourcesMtime, isManifestStale } from './mtime-check';
import { getServerPackageDir, readPackageJson } from './server-package-dir';

const BUILD_SCRIPT_PATH = path.join(import.meta.dir, 'client-build-script.ts');
// ============================================================================
// Internal State
// ============================================================================

/** In-flight build promises to prevent duplicate builds */
const buildPromises = new Map<string, Promise<ClientBundleInfo>>();

/** Track which frontends have been registered with HMR registry */
const hmrRegisteredFrontends = new Set<string>();

/** Cache of mtime check results to avoid repeated checks */
const mtimeCacheInvalidated = new Set<string>();

/**
 * Track which clients have been built since this server process started.
 * First request for each client forces a rebuild (ignores disk cache).
 * This ensures fresh builds on server restart without needing an explicit hook.
 */
const initializedClients = new Set<string>();

// ============================================================================
// Internal Helpers
// ============================================================================

/**
 * Find package.json by walking up from a file path.
 */
function findPackageDir(fromPath: string): string {
  let dir = path.dirname(fromPath);
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error(`Could not find package.json from ${fromPath}`);
}

/**
 * Read manifest from disk.
 */
async function readManifestFromDisk(
  manifestPath: string,
): Promise<ClientBundleInfo | null> {
  try {
    const content = await Bun.file(manifestPath).text();
    const manifest = JSON.parse(content) as ClientBundleInfo;
    return manifest;
  } catch {
    return null;
  }
}

/**
 * Build the client in a subprocess and return the manifest.
 */
async function buildClientNew(
  clientConfig: ClientBuildConfig,
  options: ClientManifestOptions,
  sourcePackageDir: string,
  serverPackageDir: string,
  outputDir: string,
  publicPath: string,
  assetsPublicPath: string,
  version: string,
): Promise<ClientBundleInfo> {
  console.log(`[Manifest] Building ${clientConfig.clientDir} in subprocess...`);

  const buildMode = getAssetBuildMode();
  const minify = options.minify ?? buildMode === 'ship';
  const sourcemap =
    options.sourcemap ?? (buildMode === 'ship' ? 'none' : 'inline');
  const splitting = clientConfig.splitting ?? true;
  const format = clientConfig.format ?? 'esm';
  const plugins = resolveClientPlugins(clientConfig.plugins);

  if (!clientConfig.entryPoint) {
    throw new Error(
      `[Manifest] No entryPoint in clientConfig for ${clientConfig.clientDir}. ` +
        'Make sure you import buildConfig from the .client.tsx file.',
    );
  }

  // Build CLI arguments
  // Assets come from source package, output goes to server package
  const cmd = [
    'bun',
    'run',
    BUILD_SCRIPT_PATH,
    '--entry-point',
    clientConfig.entryPoint,
    '--output-dir',
    outputDir,
    '--public-path',
    publicPath,
    '--package-dir',
    sourcePackageDir,
    '--assets-path',
    path.join(sourcePackageDir, 'assets'),
    '--assets-outdir',
    path.join(serverPackageDir, 'dist'),
    '--assets-public-path',
    assetsPublicPath,
    '--sourcemap',
    sourcemap,
    '--format',
    format,
    '--env-defines',
    JSON.stringify(options.envDefines),
    '--plugins',
    JSON.stringify(plugins),
  ];

  // Always pass version for manifest version tracking
  cmd.push('--version', version);

  if (minify) {
    cmd.push('--minify');
  }
  if (splitting) {
    cmd.push('--splitting');
  }
  if (clientConfig.inlineCss) {
    cmd.push('--inline-css');
  }
  if (clientConfig.otaManifest) {
    cmd.push('--ota-manifest');
  }
  if (clientConfig.cssAssetRoots && clientConfig.cssAssetRoots.length > 0) {
    if (clientConfig.inlineCss) {
      throw new Error(
        `[Manifest] ${clientConfig.clientDir}: cssAssetRoots requires extracted CSS (inlineCss: false)`,
      );
    }
    cmd.push('--css-asset-roots', clientConfig.cssAssetRoots.join(','));
  }
  cmd.push(
    '--invalid-split-esm-policy',
    clientConfig.invalidSplitEsmPolicy ?? 'warn-and-rebuild-without-splitting',
  );

  console.log('[Manifest] Spawning build process...');

  const proc = Bun.spawn({
    cmd,
    cwd: sourcePackageDir,
    stdout: 'inherit',
    stderr: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: process.env.NODE_ENV || 'development',
      INKIBRA_CLIENT_BUILD_SUBPROCESS: '1',
    },
  });

  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(`[Manifest] Build process exited with code ${exitCode}`);
  }

  // Read the manifest that was just written
  const manifestPath = path.join(outputDir, 'manifest.json');
  const manifest = await readManifestFromDisk(manifestPath);

  if (!manifest) {
    throw new Error(
      `Build completed but manifest not found at ${manifestPath}`,
    );
  }

  console.log(`[Manifest] Built ${clientConfig.clientDir} successfully`);
  return manifest;
}

/** Builds (or reuses the fresh on-disk build of) a client bundle. */
export async function buildClientManifestLocally(args: {
  clientConfig: ClientBuildConfig;
  options: ClientManifestOptions;
  cacheKey: string;
  /** The legacy signature's source globs for the staleness check. */
  legacySourcePatterns: string[] | undefined;
  /** The ship-mode manifest cache, filled after a ship-mode build. */
  shipCache: Map<string, ClientBundleInfo>;
}): Promise<ClientBundleInfo> {
  const { clientConfig, options, cacheKey, legacySourcePatterns, shipCache } =
    args;
  // Derive paths from entryPoint and server package
  if (!clientConfig.entryPoint) {
    throw new Error(
      `[Manifest] No entryPoint in clientConfig for ${clientConfig.clientDir}. ` +
        'Make sure you import buildConfig from the .client.tsx file.',
    );
  }

  // Source package - where the client code lives (for assets, etc.)
  const sourcePackageDir = findPackageDir(clientConfig.entryPoint);

  // Server package - where we output builds and get version from
  const serverPackageDir = getServerPackageDir();
  const serverPkg = readPackageJson(serverPackageDir);
  const version = serverPkg.version ?? '0.0.0';

  // Output to server's dist folder (not source package)
  const outputDir = path.join(serverPackageDir, 'dist', clientConfig.clientDir);
  const publicPath = `/dist/${clientConfig.clientDir}`;
  const assetsPublicPath = serverPkg.assetsPublicPath ?? '/dist/assets';
  const manifestPath = path.join(outputDir, 'manifest.json');

  // Check if this is the first request for this client since server startup
  const isFirstRequestSinceStartup = !initializedClients.has(cacheKey);
  if (isFirstRequestSinceStartup) {
    initializedClients.add(cacheKey);
    console.log(
      `[Manifest] First request for ${clientConfig.clientDir} since startup - forcing rebuild`,
    );
  }

  // Check if cache was explicitly invalidated (e.g., by HMR or clearManifestCache)
  const wasCacheInvalidated = mtimeCacheInvalidated.has(cacheKey);
  if (wasCacheInvalidated) {
    mtimeCacheInvalidated.delete(cacheKey);
    console.log(
      `[Manifest] Cache invalidated for ${clientConfig.clientDir} - forcing rebuild`,
    );
  }

  // Check if we need to rebuild
  // Force rebuild on first request since startup (ignores disk cache)
  let needsRebuild =
    options.force || isFirstRequestSinceStartup || wasCacheInvalidated;

  if (!needsRebuild) {
    // Subsequent requests: check if manifest exists and is fresh
    const existing = await readManifestFromDisk(manifestPath);
    if (existing) {
      // Check mtime of files in watchDirs (relative to source package)
      const watchDirs = existing.watchDirs;
      if (watchDirs && watchDirs.length > 0) {
        // Convert watchDirs to glob patterns
        const sourcePatterns = watchDirs.map((dir) => `${dir}/**/*.{ts,tsx}`);
        const sourcesMtime = await getSourcesMtime(
          sourcePatterns,
          sourcePackageDir,
        );
        needsRebuild = await isManifestStale(manifestPath, sourcesMtime);
      } else if (legacySourcePatterns !== undefined) {
        // Legacy: use sourcePatterns from options
        const sourcesMtime = await getSourcesMtime(
          legacySourcePatterns,
          sourcePackageDir,
        );
        needsRebuild = await isManifestStale(manifestPath, sourcesMtime);
      } else {
        // No watchDirs and not legacy - use existing manifest
        needsRebuild = false;
      }

      if (!needsRebuild) {
        return existing;
      }
    } else {
      // No manifest exists, need to build
      needsRebuild = true;
    }
  }

  // Prevent duplicate builds
  const existingPromise = buildPromises.get(cacheKey);
  if (existingPromise) {
    return existingPromise;
  }

  const buildPromise = buildClientNew(
    clientConfig,
    options,
    sourcePackageDir,
    serverPackageDir,
    outputDir,
    publicPath,
    assetsPublicPath,
    version,
  );
  buildPromises.set(cacheKey, buildPromise);

  try {
    const manifest = await buildPromise;

    // Register with HMR registry if in HMR mode
    if (isHmrEnabled() && !hmrRegisteredFrontends.has(cacheKey)) {
      const watchDirs = manifest.watchDirs;

      if (!clientConfig.entryPoint) {
        throw new Error(
          'Client config entryPoint is required for HMR registration',
        );
      }
      hmrRegistry.register({
        entryPoint: clientConfig.entryPoint,
        name: clientConfig.clientDir,
        watchDirs: (watchDirs ?? [clientConfig.clientDir]).map((dir) =>
          path.resolve(sourcePackageDir, dir),
        ),
        rebuild: async () => {
          // Mark for forced rebuild on next request
          mtimeCacheInvalidated.add(cacheKey);
          // Clear the manifest cache to force re-read after rebuild
          shipCache.delete(cacheKey);

          // Trigger rebuild
          const rebuilt = await buildClientNew(
            clientConfig,
            options,
            sourcePackageDir,
            serverPackageDir,
            outputDir,
            publicPath,
            assetsPublicPath,
            version,
          );

          return rebuilt;
        },
      });

      hmrRegisteredFrontends.add(cacheKey);
      console.log(`[HMR Registry] Registered: ${clientConfig.clientDir}`);
    }

    // In ship mode, cache the manifest after first build
    if (getAssetBuildMode() === 'ship') {
      shipCache.set(cacheKey, manifest);
    }

    return manifest;
  } finally {
    buildPromises.delete(cacheKey);
  }
}

/** Mark local builds stale: one frontend, or every HMR-registered one. */
export function invalidateLocalClientBuilds(clientDir?: string): void {
  if (clientDir) {
    mtimeCacheInvalidated.add(clientDir);
    return;
  }
  for (const key of hmrRegisteredFrontends) mtimeCacheInvalidated.add(key);
}
