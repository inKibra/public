/**
 * A Worker has no source tree to build from: it reads the frontend's
 * published manifest (`getClientManifest` in ship mode) or fails.
 */
import type { ClientBuildConfig } from './client-config';
import type { ClientManifestOptions } from './client-manifest';
import type { ClientBundleInfo } from './client-stub';

export async function buildClientManifestLocally(args: {
  clientConfig: ClientBuildConfig;
  options: ClientManifestOptions;
  cacheKey: string;
  legacySourcePatterns: string[] | undefined;
  shipCache: Map<string, ClientBundleInfo>;
}): Promise<ClientBundleInfo> {
  throw new Error(
    `[Manifest] ${args.clientConfig.clientDir} has no published manifest for this release, and a Worker cannot build one`,
  );
}

export function invalidateLocalClientBuilds(_clientDir?: string): void {}
