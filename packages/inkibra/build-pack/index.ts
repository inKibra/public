// Client build configuration (exported from .client.tsx files)

// Client build runner (new API for reducing boilerplate)
export type {
  ClientBuildPaths,
  ClientBuildPlugins as ClientBuildRunnerPlugins,
  ClientBuildRunnerConfig,
} from './client-build-runner';
export { createClientBuildRunner } from './client-build-runner';
export type {
  AssetBuildMode,
  ClientBuildConfig,
  ClientBuildPlugins,
} from './client-config';
export {
  defaultClientPlugins,
  getAssetBuildMode,
  isHmrEnabled,
  isShipMode,
  resolveClientPlugins,
} from './client-config';
// NOTE: defineClientBuild is intentionally NOT exported here.
// Import it from '@inkibra/build-pack/client-config' in .client.tsx files
// to avoid bundling server-only code into the browser bundle.
// Client manifest (on-demand builds with mtime checking)
export type {
  ClientManifestOptions,
  GetClientManifestOptions,
} from './client-manifest';
export {
  clearManifestCache,
  getClientAppManifestInfo,
  getClientAssetTags,
  getClientManifest,
  getServerPackageDir,
  setServerPackageDir,
} from './client-manifest';
export type { OtaAssetManifest } from './client-manifest-urls';
export { withAbsoluteAssetUrls } from './client-manifest-urls';
// Client stub exports (types only - functions moved to client-manifest)
export type {
  AppManifestInfo,
  ChunkInfo,
  ClientBundleInfo,
} from './client-stub';
// Generic code binding marker
export { defineCodeBinding } from './code-binding';
export type { DenzelAssetDescriptor } from './denzel-asset';
export { isDenzelAssetDescriptor } from './denzel-asset';
// HMR (Hot Module Replacement) plugins
export type { ReactRefreshPluginOptions } from './hmr';
export { createHmrRuntimePlugin, createReactRefreshPlugin } from './hmr';
export { getVersionedManifestPath } from './manifest-path';
// Mtime checking utilities
export { getSourcesMtime, isManifestStale } from './mtime-check';
// Plugins
export { assetsPathPlugin } from './plugins/assets-path-plugin';
// CLI args (for build-clients.ts scripts)
export type {
  ChunkOutput,
  ClientBuildCliArgs,
  ClientBuildResult,
  ClientBuildResultWithChunks,
} from './plugins/client-build-cli-args';
export { parseClientBuildArgs } from './plugins/client-build-cli-args';
export { clientBuildPlugin } from './plugins/client-build-plugin';
export { clientStubPlugin } from './plugins/client-stub-plugin';
export {
  createLoadSchemasPlugin,
  loadSchemasPlugin,
} from './plugins/load-schemas-plugin';
// Preload runner (new API for reducing boilerplate)
export type {
  PreloadConfig,
  PreloadMatchScripts,
  PreloadPaths,
  PreloadPlugins,
} from './preload-runner';
export { createPreload } from './preload-runner';
export { buildBunTarget } from './bun-build-target';
export {
  buildWorkerTarget,
  buildWorkerTargetOnBun,
  createWorkerdWasmPlugin,
  type WorkerdWasmPlugin,
  externalizeWorkerdNodeCompatPlugin,
  publishedClientManifestsDefine,
} from './worker-build-target';
// Version utilities
export {
  getAssetBasePath,
  getPackageVersion,
  getPackageVersionSync,
  getServerVersion,
  setServerVersion,
} from './version';
// Versioned assets middleware
export type { VersionedAssetsMiddlewareOptions } from './versioned-assets-middleware';
export {
  connectVersionedAssets,
  createVersionedAssetsMiddleware,
} from './versioned-assets-middleware';
