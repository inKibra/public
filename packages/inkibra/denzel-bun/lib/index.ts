/**
 * @inkibra/denzel-bun - Library exports
 *
 * Bun-native HTTP server for @inkibra/router
 */

export * from '@inkibra/router-runtime';
export type { FrontendClientBuild } from './host-graph/client-manifest-asset';
export { clientManifestAsset } from './host-graph/client-manifest-asset';
// Create Router (host-graph entry point)
// ============================================================================
export { createRouter } from './create-router';
// ============================================================================
// HMR (Hot Module Replacement) - Dev Server
// ============================================================================
export type {
  DevServer,
  DevServerOptions,
  HmrClientMessage,
  HmrServer,
  HmrServerMessage,
  HmrServerOptions,
  HmrUpdate,
} from './hmr';
export { createDevServer, createHmrOptions, createHmrServer } from './hmr';
// Note: createEventStreamHandler is in @inkibra/router.
