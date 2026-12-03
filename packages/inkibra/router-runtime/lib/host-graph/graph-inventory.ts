/**
 * Graph-derived build inventories (Phase 7).
 *
 * The host graph is the single owner of publish/build membership. The build
 * script (`build-frontends.ts`) consumes THESE functions as its actual
 * inputs, and golden-d asserts the same outputs against a full graph walk
 * and the on-disk asset tree — so a hand list drifting from the graph fails
 * the build itself, not just a golden.
 */
import type { RuntimeAssetDescriptor } from '../asset';
import type { FrontendAsset } from './declarations';
import type { HostGraph } from './host';

export type GraphAssetObservation = {
  readonly hostLabel: string;
  /** Host-root-relative key (app-mount assets are prefixed by their mount). */
  readonly key: string;
  readonly value: FrontendAsset | RuntimeAssetDescriptor;
};

/**
 * Every asset the graph declares: host-root assets, published-mount
 * descriptors, and app-mount frontend assets (host-root-prefixed) — the
 * one walk golden-d and the build inventories share.
 */
export function walkGraphAssets(
  graph: HostGraph,
): readonly GraphAssetObservation[] {
  const observations: GraphAssetObservation[] = [];
  for (const [hostLabel, host] of Object.entries(graph.hosts)) {
    for (const [key, value] of Object.entries(host.assets)) {
      observations.push({ hostLabel, key, value });
    }
    for (const [mountPath, mountValue] of Object.entries(host.mounts)) {
      if (mountValue.kind === 'published') {
        for (const descriptor of mountValue.assets ?? []) {
          observations.push({
            hostLabel,
            key: `${mountPath}${descriptor.url}`,
            value: descriptor,
          });
        }
        continue;
      }
      if (mountValue.kind !== 'app') {
        continue;
      }
      for (const [key, value] of Object.entries(mountValue.frontend.assets)) {
        const hostRootKey =
          mountPath === '/' ? key : `${mountPath.slice(1)}/${key}`;
        observations.push({ hostLabel, key: hostRootKey, value });
      }
    }
  }
  return observations;
}

/**
 * The stable-named descriptors published into the `/dist` subtree — the
 * copy loop's input, deduplicated by served URL across hosts (several hosts
 * publish the same domain icon set).
 */
export function collectGraphPublishedDescriptors(
  graph: HostGraph,
): readonly RuntimeAssetDescriptor[] {
  const byUrl = new Map<string, RuntimeAssetDescriptor>();
  for (const host of Object.values(graph.hosts)) {
    for (const mountValue of Object.values(host.mounts)) {
      if (mountValue.kind !== 'published') {
        continue;
      }
      for (const descriptor of mountValue.assets ?? []) {
        byUrl.set(descriptor.url, descriptor);
      }
    }
  }
  return [...byUrl.values()];
}

/**
 * clientDirs whose BUILT manifests the graph serves as handler-backed
 * assets (`<clientDir>/manifest.json` callbacks). Each of these requires a
 * client build; the build script fails when one is missing.
 */
export function requiredManifestClientDirs(
  graph: HostGraph,
): readonly string[] {
  const dirs = new Set<string>();
  for (const observation of walkGraphAssets(graph)) {
    if (typeof observation.value !== 'function') {
      continue;
    }
    const match = /^(.+)\/manifest\.json$/.exec(observation.key);
    if (match?.[1] !== undefined) {
      dirs.add(match[1]);
    }
  }
  return [...dirs].sort();
}
