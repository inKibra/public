/**
 * The generic client-manifest endpoint: every frontend's
 * `<clientDir>/manifest.json` callback was the same five lines closing over
 * a different build descriptor. The HOST places this value at its pinned
 * URL; the frontend contributes only its build descriptor — which its
 * declaration already owns.
 */
import type { ClientBuildConfig } from '@inkibra/build-pack/client-config';
import {
  type ClientManifestOptions,
  getClientManifest,
} from '@inkibra/build-pack/client-manifest';
import { getVersionedManifestPath } from '@inkibra/build-pack/manifest-path';
import type { RawResponder } from '@inkibra/router-runtime';

/** The build descriptor a frontend pairs with its client entry. This helper
 *  is the contract's owner; frontends declare their descriptor `satisfies`
 *  it and the decl's `build` field carries it. `envDefines` is derived from
 *  the manifest reader's own options — never restated. */
export type FrontendClientBuild = {
  readonly name: string;
  readonly buildConfig: ClientBuildConfig;
  readonly getEnvDefines: () => ClientManifestOptions['envDefines'];
};

export function clientManifestAsset(build: FrontendClientBuild): RawResponder {
  return async ({ hostname }) =>
    Response.json(
      await getClientManifest(build.buildConfig, {
        envDefines: build.getEnvDefines(),
        hostname,
        manifestPath: getVersionedManifestPath(build.buildConfig.clientDir),
      }),
    );
}
