/**
 * Preload Runner
 *
 * Provides a clean, explicit API for configuring Bun preload scripts.
 * Reduces boilerplate in preload.ts files while keeping configuration visible.
 *
 * @example
 * ```typescript
 * import { createPreload } from '@inkibra/build-pack';
 *
 * createPreload({
 *   packageDir: import.meta.dir,
 *   matchScripts: ['server.ts', 'scripts', '.test.ts'],
 *   plugins: {
 *     loadSchemas: true,
 *     assetsPath: true,
 *     clientBuild: false,
 *   },
 *   // Paths are optional - derived from packageDir and package.json
 * });
 * ```
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { type BunPlugin, plugin } from 'bun';
import { setServerPackageDir } from './client-manifest';
import { assetsPathPlugin } from './plugins/assets-path-plugin';
import { clientBuildPlugin } from './plugins/client-build-plugin';
import { clientStubPlugin } from './plugins/client-stub-plugin';
import { loadSchemasPlugin } from './plugins/load-schemas-plugin';
import { bunMacrosPlugin } from './plugins/bun-macros-plugin';

// ============================================================================
// Types
// ============================================================================

/**
 * Plugin configuration for preload
 */
export type PreloadPlugins = {
  /** Load schema sources from the prepared schema cache (default: true). */
  loadSchemas?: boolean;
  /** Code mode transform plugin for .tool.ts files, as its owner exports it (default: none). */
  codeMode?: BunPlugin;
  /** Enable assets path resolution (default: true) */
  assetsPath?: boolean;
  /**
   * Enable client stub plugin for buildConfig extraction (default: true).
   * This is the new pattern - extracts buildConfig from .client.tsx files
   * without loading browser code.
   */
  clientStub?: boolean;
  /**
   * @deprecated Use buildConfig pattern with clientStub instead.
   * Enable legacy client build plugin for .client.tsx files (default: false).
   */
  clientBuild?: boolean;
  /** Enable code splitting for client bundles (default: true) */
  splitting?: boolean;
  /**
   * Per-frontend splitting overrides.
   * Keys are patterns to match against the client path.
   * Values are the splitting setting for that frontend.
   *
   * @example
   * ```typescript
   * splittingOverrides: {
   *   'my-ios-app': false,  // Disable splitting for iOS app (OTA needs single bundle)
   * }
   * ```
   */
  splittingOverrides?: Record<string, boolean>;
  /**
   * Per-frontend format overrides.
   * Keys are patterns to match against the client path.
   * Values are the format ('esm' | 'cjs' | 'iife') for that frontend.
   *
   * @example
   * ```typescript
   * formatOverrides: {
   *   'my-ios-app': 'cjs',  // Use CJS for iOS app (OTA loader can't handle ESM)
   * }
   * ```
   */
  formatOverrides?: Record<string, 'esm' | 'cjs' | 'iife'>;
  /**
   * Per-frontend minify overrides.
   * Keys are patterns to match against the client path.
   * Values are the minify setting for that frontend.
   */
  minifyOverrides?: Record<string, boolean>;
};

type ResolvedPreloadPlugins = Required<
  Omit<PreloadPlugins, 'codeMode' | 'loadSchemas'>
> & {
  codeMode: BunPlugin | null;
  loadSchemas: boolean;
};

/**
 * Path configuration for preload
 */
export type PreloadPaths = {
  /** Assets source directory (default: packageDir/assets) */
  assets?: string;
  /** Output directory (default: ./dist) */
  outdir?: string;
  /** Public path for URLs (default: /dist) */
  publicPath?: string;
  /** Public path for assets (default: /dist/assets) */
  assetsPublicPath?: string;
};

/**
 * Script matching configuration
 */
export type PreloadMatchScripts = {
  /**
   * Scripts that need full plugin support (server, dev, tests).
   * These get loadSchemas, assetsPath, AND clientBuild plugins.
   */
  server?: string[];
  /**
   * Scripts that only need build plugins (build-clients.ts).
   * These get loadSchemas and assetsPath, but NOT clientBuild.
   */
  buildClients?: string[];
};

/**
 * Configuration for createPreload
 */
export type PreloadConfig = {
  /** Package directory (typically import.meta.dir) */
  packageDir: string;

  /**
   * Script patterns to match.
   * Can be a simple array (applies to all scripts) or an object with server/buildClients keys.
   */
  matchScripts: string[] | PreloadMatchScripts;

  /** Plugin configuration (can override defaults per context) */
  plugins?: PreloadPlugins;

  /** Path configuration */
  paths?: PreloadPaths;
};

// ============================================================================
// Internal Helpers
// ============================================================================

/**
 * Check if current script matches any of the patterns
 */
function matchesScript(patterns: string[]): boolean {
  const candidates = new Set<string>();

  const argvPath = process.argv.at(1);
  if (argvPath) {
    candidates.add(argvPath);
  }

  if (typeof Bun !== 'undefined' && Array.isArray(Bun.argv)) {
    for (const arg of Bun.argv) {
      if (typeof arg === 'string' && arg.length > 0) {
        candidates.add(arg);
      }
    }
  }

  if (candidates.size === 0) {
    return false;
  }

  return patterns.some((pattern) =>
    [...candidates].some((candidate) => candidate.includes(pattern)),
  );
}

/**
 * Register plugins based on configuration
 */
function registerPlugins(
  config: {
    packageDir: string;
    plugins: ResolvedPreloadPlugins;
    paths: Required<PreloadPaths>;
  },
  context: 'server' | 'buildClients',
) {
  const { plugins, paths, packageDir } = config;

  if (plugins.loadSchemas) plugin(loadSchemasPlugin);

  if (plugins.codeMode && context === 'server') {
    plugin(plugins.codeMode);
  }

  // Register assetsPath if enabled
  if (plugins.assetsPath) {
    plugin(
      assetsPathPlugin({
        assetsPath: paths.assets,
        outdir: paths.outdir,
        publicPath: paths.assetsPublicPath,
      }),
    );
  }

  // Register clientStub for server context (new buildConfig pattern)
  if (plugins.clientStub && context === 'server') {
    plugin(clientStubPlugin());
  }

  // Register legacy clientBuild only for server context (deprecated)
  if (plugins.clientBuild && context === 'server') {
    console.warn(
      '[Preload] clientBuild plugin is deprecated. ' +
        'Migrate to buildConfig pattern with getClientManifest().',
    );
    plugin(
      clientBuildPlugin({
        outdir: paths.outdir,
        publicPath: paths.publicPath,
        buildScriptPath: `${packageDir}/build-clients.ts`,
        assetsPath: paths.assets,
        assetsPublicPath: paths.assetsPublicPath,
        splitting: plugins.splitting,
        splittingOverrides: plugins.splittingOverrides,
        formatOverrides: plugins.formatOverrides,
        minifyOverrides: plugins.minifyOverrides,
      }),
    );
  }
  plugin(bunMacrosPlugin);
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Create and configure a preload for Bun.
 *
 * This function checks if the current script matches any configured patterns
 * and registers the appropriate plugins.
 *
 * @example
 * ```typescript
 * // Simple usage - same plugins for all matched scripts
 * createPreload({
 *   packageDir: import.meta.dir,
 *   matchScripts: ['server', 'dev.ts', '.test.ts'],
 * });
 *
 * // Advanced usage - different plugins for server vs build-clients
 * createPreload({
 *   packageDir: import.meta.dir,
 *   matchScripts: {
 *     server: ['server', 'dev.ts', 'start.ts', '.test.ts'],
 *     buildClients: ['build-clients.ts'],
 *   },
 * });
 * ```
 */
export function createPreload(config: PreloadConfig): void {
  const { packageDir, matchScripts, plugins = {}, paths = {} } = config;

  // Resolve plugin defaults
  const resolvedPlugins: ResolvedPreloadPlugins = {
    loadSchemas: plugins.loadSchemas ?? true,
    codeMode: plugins.codeMode ?? null,
    assetsPath: plugins.assetsPath ?? true,
    clientStub: plugins.clientStub ?? true, // New default: enabled
    clientBuild: plugins.clientBuild ?? false, // Deprecated: disabled by default
    splitting: plugins.splitting ?? true,
    splittingOverrides: plugins.splittingOverrides ?? {},
    formatOverrides: plugins.formatOverrides ?? {},
    minifyOverrides: plugins.minifyOverrides ?? {},
  };

  // Read package.json for assetsPublicPath override
  let pkgAssetsPublicPath: string | undefined;
  try {
    const pkgPath = path.join(packageDir, 'package.json');
    const pkgContent = fs.readFileSync(pkgPath, 'utf-8');
    const pkg = JSON.parse(pkgContent) as {
      assetsPublicPath?: string;
    };
    pkgAssetsPublicPath = pkg.assetsPublicPath;
  } catch {
    // Ignore errors reading package.json
  }

  // Resolve path defaults (derive from package.json where possible)
  const resolvedPaths: Required<PreloadPaths> = {
    assets: paths.assets ?? `${packageDir}/assets`,
    outdir: paths.outdir ?? './dist',
    publicPath: paths.publicPath ?? '/dist',
    assetsPublicPath:
      paths.assetsPublicPath ?? pkgAssetsPublicPath ?? '/dist/assets',
  };

  const resolvedConfig = {
    packageDir,
    plugins: resolvedPlugins,
    paths: resolvedPaths,
  };

  // Handle simple array format (all scripts get server treatment)
  if (Array.isArray(matchScripts)) {
    if (matchesScript(matchScripts)) {
      const packageName = packageDir.split('/').pop() || 'unknown';
      console.error(`[Preload] Running preload for ${packageName}`);
      // Set server package dir for client manifest builds
      setServerPackageDir(packageDir);
      registerPlugins(resolvedConfig, 'server');
    }
    return;
  }

  // Handle object format with server/buildClients distinction
  const { server = [], buildClients = [] } = matchScripts;

  if (matchesScript(server)) {
    const packageName = packageDir.split('/').pop() || 'unknown';
    console.error(`[Preload] Running preload for ${packageName} (server)`);
    // Set server package dir for client manifest builds
    setServerPackageDir(packageDir);
    registerPlugins(resolvedConfig, 'server');
    return;
  }

  if (matchesScript(buildClients)) {
    const packageName = packageDir.split('/').pop() || 'unknown';
    console.error(
      `[Preload] Running preload for ${packageName} (build-clients)`,
    );
    registerPlugins(resolvedConfig, 'buildClients');
    return;
  }
}
