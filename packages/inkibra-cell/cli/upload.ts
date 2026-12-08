// A Worker as Cloudflare uploads it (modules and metadata) deployed to a
// fleet: the platform's script uploads (../platform/service.ts) and
// Wrangler projects (wrangler-project.ts) both come here.
//
// `buildUpload`: the modules written to a directory, an entry that hands the
// main module, the metadata and the fleet's profile to `workerFromUpload`
// (../cloudflare/upload.ts), and Bun's build of it with Cloudflare's
// built-in modules mapped to the adapter's and Workers' module types
// (`.wasm` a `WebAssembly.Module`, as Workers imports it).
//
// `deployUpload`: the environment made if new, its hostnames added, the
// metadata's `secret_text` values and the profile's secrets set, the bundle
// built and deployed (with its container images and static assets), the
// nodes waited for, and, when asked, the release probed: one that does not
// answer is rolled back to the one before.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BunPlugin } from 'bun';
import { cloudflareOnCell } from '../cloudflare/plugin';
import {
  type UploadMetadata,
  type UploadProfile,
  uploadSecrets,
} from '../cloudflare/upload';
import type { AssetOptions } from './assets';
import type { ContainerImages } from './containers';
import {
  addDomain,
  createEnvironment,
  readRoutes,
  setOwnName,
  waitForGeneration,
} from './environments';
import { deploy, rollback, status, waitForNodes } from './release';
import { setSecrets } from './secrets';
import type { Store } from './store';

/** One module of an upload: its name (a path), its bytes and its Content-Type. */
export type UploadModule = { name: string; type: string; bytes: Uint8Array };

const UPLOAD = resolve(import.meta.dir, '../cloudflare/upload.ts');

/** Workers' module types: a `.wasm` import is a compiled module; `.bin` and `.txt`/`.html` are bytes and text. */
const workersModules: BunPlugin = {
  name: 'workers-modules',
  setup(build) {
    build.onLoad({ filter: /\.wasm$/ }, async (args) => ({
      contents: `export default new WebAssembly.Module(Buffer.from(${JSON.stringify(Buffer.from(await Bun.file(args.path).arrayBuffer()).toString('base64'))}, 'base64'));`,
      loader: 'js',
    }));
    build.onLoad({ filter: /\.bin$/ }, async (args) => ({
      contents: `export default Buffer.from(${JSON.stringify(Buffer.from(await Bun.file(args.path).arrayBuffer()).toString('base64'))}, 'base64').buffer;`,
      loader: 'js',
    }));
  },
};

export class BuildError extends Error {
  override readonly name = 'BuildError';
}

/** Builds the upload in `dir`; answers the bundle's path. */
export async function buildUpload(
  dir: string,
  modules: readonly UploadModule[],
  metadata: UploadMetadata,
  profile: UploadProfile,
): Promise<string> {
  const main = metadata.main_module ?? modules[0]?.name;
  if (main === undefined || !modules.some((module) => module.name === main))
    throw new BuildError(
      `the main module ${String(main)} is not among the uploaded modules`,
    );
  const sources = join(dir, 'modules');
  for (const module of modules) {
    const path = resolve(sources, module.name);
    if (!path.startsWith(`${resolve(sources)}/`))
      throw new BuildError(
        `a module's name leaves its directory: ${module.name}`,
      );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, module.bytes);
  }
  const entry = join(dir, 'entry.ts');
  writeFileSync(
    entry,
    [
      `import * as module from ${JSON.stringify(`./modules/${main}`)};`,
      `import { workerFromUpload } from ${JSON.stringify(UPLOAD)};`,
      `workerFromUpload(module, ${JSON.stringify(metadata)}, ${JSON.stringify(profile)});`,
      '',
    ].join('\n'),
  );
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    format: 'esm',
    plugins: [cloudflareOnCell, workersModules],
  });
  if (!built.success) throw new BuildError(built.logs.map(String).join('\n'));
  const bundle = join(dir, 'bundle.js');
  writeFileSync(bundle, await built.outputs[0]!.text());
  return bundle;
}

/** Why a release was not left live: its probe failed (and it was rolled back, when there was one before). */
export class UploadDeployError extends Error {
  override readonly name = 'UploadDeployError';
}

/** A release's health: whether it answered, and why not. */
export type UploadProbe = (
  host: string | undefined,
) => Promise<{ ok: true } | { ok: false; reason: string }>;

/** Deploys an upload to `deployment`'s environment `name`, made if new. */
export async function deployUpload(options: {
  store: Store;
  fleet: string;
  deployment: string;
  /** The environment's name (made with effects on when it does not exist). */
  name: string;
  modules: readonly UploadModule[];
  metadata: UploadMetadata;
  /** What the fleet provides; `{hostname}` in it becomes the environment's first hostname. */
  profile: UploadProfile;
  /** Values of the profile's secrets, set on the environment with the metadata's `secret_text`. */
  profileSecrets?: Readonly<Record<string, string>>;
  /** Hostnames the environment answers beyond its own (custom domains; `*.` and `*--` patterns too). */
  hostnames?: readonly string[];
  /** `false`: the environment has no name of its own on the fleet, and answers only at `hostnames` (default true). */
  ownName?: boolean;
  images?: ContainerImages;
  assets?: AssetOptions;
  /** Asked once the nodes run the release; a failure rolls it back. */
  probe?: UploadProbe;
  log?: (line: string) => void;
}): Promise<{
  environment: string;
  seq: number | null;
  hostnames: string[];
}> {
  const { store, fleet, deployment, name } = options;
  const log = options.log ?? (() => {});
  const routes = await readRoutes(store, fleet);
  let route = routes?.routes.environments.find(
    (entry) =>
      entry.deployment === deployment &&
      entry.name === name &&
      entry.state !== 'deleted',
  );
  const ownName = options.ownName !== false;
  if (route === undefined) {
    const made = await createEnvironment(store, fleet, deployment, name, {
      switches: { effects: 'on' },
      ...(ownName ? {} : { ownName: false }),
    });
    await waitForGeneration(store, fleet, made.generation, {
      timeoutMs: 60_000,
      intervalMs: 200,
    });
    route = made.route;
    log(`${deployment}/${name}: environment ${route.id}`);
  } else if ((route.ownName !== false) !== ownName) {
    const changed = await setOwnName(store, fleet, deployment, name, ownName);
    await waitForGeneration(store, fleet, changed.generation, {
      timeoutMs: 60_000,
      intervalMs: 200,
    });
    route = changed.route;
    log(
      `${deployment}/${name}: ${ownName ? 'its own name back' : 'no name of its own'}`,
    );
  }
  const hostnames = [...route.hostnames];
  for (const hostname of options.hostnames ?? []) {
    if (hostnames.includes(hostname)) continue;
    const added = await addDomain(store, fleet, deployment, name, hostname);
    await waitForGeneration(store, fleet, added.generation, {
      timeoutMs: 60_000,
      intervalMs: 200,
    });
    hostnames.push(hostname);
    log(`${deployment}/${name}: domain ${hostname}`);
  }
  const secrets = {
    ...(options.profileSecrets ?? {}),
    ...uploadSecrets(options.metadata),
  };
  if (Object.keys(secrets).length > 0)
    await setSecrets(store, fleet, deployment, route.id, secrets);

  const dir = mkdtempSync(join(tmpdir(), 'cell-upload-'));
  try {
    // The profile's `{hostname}` is the environment's own (an Artifacts origin is its URL).
    const host = options.hostnames?.[0] ?? route.hostnames[0] ?? '';
    const profile = JSON.parse(
      JSON.stringify(options.profile).replaceAll('{hostname}', host),
    ) as UploadProfile;
    const bundle = await buildUpload(
      dir,
      options.modules,
      options.metadata,
      profile,
    );
    const before = await status(store, deployment, route.id, 1);
    const deployed = await deploy({
      store,
      bundle,
      app: bundle,
      deployment,
      environment: route.id,
      name,
      vars: {},
      ...(options.images === undefined ? {} : { images: options.images }),
      ...(options.assets === undefined ? {} : { assets: options.assets }),
    });
    if (deployed.seq !== null)
      await waitForNodes(store, deployment, route.id, deployed.seq, {
        timeoutMs: 180_000,
      });
    if (options.probe !== undefined) {
      const healthy = await options.probe(host || undefined);
      if (!healthy.ok) {
        // A release that does not answer is reverted to the one before.
        if (before.head === null)
          throw new UploadDeployError(
            `the release did not answer: ${healthy.reason}; there is no release before it`,
          );
        await rollback(store, deployment, route.id, {
          reason: `health probe: ${healthy.reason}`,
        });
        const reverted = await status(store, deployment, route.id, 1);
        await waitForNodes(store, deployment, route.id, reverted.seq, {
          timeoutMs: 180_000,
        });
        throw new UploadDeployError(
          `the release did not answer: ${healthy.reason}; it was rolled back`,
        );
      }
    }
    return { environment: route.id, seq: deployed.seq, hostnames };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
