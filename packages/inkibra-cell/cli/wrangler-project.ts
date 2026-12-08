// A Wrangler project deployed to a fleet: `cell wrangler deploy`, run in the
// project's directory as `wrangler deploy` is (GitSpace's install kit runs
// it so for a direct install on Cell). The project's `wrangler.jsonc` is read
// into Cloudflare's upload shape (modules and metadata) and deployed with
// `deployUpload` (upload.ts), as the fleet's platform deploys a Worker
// uploaded to it, so both run the same Cloudflare adapter
// (../cloudflare/upload.ts) against the fleet's profile.
//
// The Worker is one deployment of the fleet, named after the script, and
// one environment of it, named by `--env`: the scripts of one install share
// that environment name, so a service binding (a deployment) reaches the
// other script's environment of the same name.
//
// Read from wrangler.jsonc:
//   name, main (with no_bundle: its directory's modules, by rules and
//   find_additional_modules), compatibility_date/flags, vars,
//   durable_objects (+ migrations), services, r2_buckets, artifacts, ai,
//   browser, images, worker_loaders, assets (its directory, binding,
//   run_worker_first, html_handling, not_found_handling), containers (each
//   class's Dockerfile, built into the fleet's bucket), routes (custom
//   domains and `host/*` zone routes: the environment's hostnames).
// workers_dev and preview_urls must be false: as on Cloudflare, the Worker
// answers at its routes alone (its environment has no name of its own on
// the fleet), and one with none only to the scripts bound to it.
// observability is the fleet's. Any other key is refused.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type {
  UploadBinding,
  UploadMetadata,
  UploadProfile,
} from '../cloudflare/upload';
import type { AssetOptions } from './assets';
import type { ContainerImages } from './containers';
import { deployUpload, type UploadModule } from './upload';
import type { Store } from './store';

export class WranglerProjectError extends Error {
  override readonly name = 'WranglerProjectError';
}

/** The keys a project may have; anything else is refused by name. */
const KEYS = new Set([
  '$schema',
  'name',
  'main',
  'no_bundle',
  'find_additional_modules',
  'rules',
  'compatibility_date',
  'compatibility_flags',
  'workers_dev',
  'preview_urls',
  'observability',
  'vars',
  'durable_objects',
  'migrations',
  'services',
  'r2_buckets',
  'artifacts',
  'ai',
  'browser',
  'images',
  'worker_loaders',
  'assets',
  'containers',
  'routes',
]);

/** Wrangler's module rule types, as Cloudflare's upload names them. */
const MODULE_TYPES: Readonly<Record<string, string>> = {
  ESModule: 'application/javascript+module',
  CommonJS: 'application/javascript',
  CompiledWasm: 'application/wasm',
  Text: 'text/plain',
  Data: 'application/octet-stream',
};

/** Wrangler's default rules, which a project's own extend unless one says `fallthrough: false`. */
const DEFAULT_RULES: readonly WranglerRule[] = [
  { type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] },
  { type: 'CommonJS', globs: ['**/*.cjs'] },
];

type WranglerRule = {
  type: string;
  globs: readonly string[];
  fallthrough?: boolean;
};

type Route =
  | string
  | {
      pattern: string;
      custom_domain?: boolean;
      zone_name?: string;
      zone_id?: string;
    };

/** A project as wrangler.jsonc declares it (the keys this reads). */
type WranglerConfig = {
  name?: string;
  main?: string;
  no_bundle?: boolean;
  find_additional_modules?: boolean;
  rules?: readonly WranglerRule[];
  compatibility_date?: string;
  compatibility_flags?: readonly string[];
  workers_dev?: boolean;
  preview_urls?: boolean;
  vars?: Record<string, unknown>;
  durable_objects?: {
    bindings?: readonly {
      name: string;
      class_name: string;
      script_name?: string;
    }[];
  };
  migrations?: unknown;
  services?: readonly {
    binding: string;
    service: string;
    entrypoint?: string;
  }[];
  r2_buckets?: readonly { binding: string; bucket_name: string }[];
  artifacts?: readonly { binding: string; namespace: string }[];
  ai?: { binding: string };
  browser?: { binding: string };
  images?: { binding: string };
  worker_loaders?: readonly { binding: string }[];
  assets?: {
    directory: string;
    binding?: string;
    run_worker_first?: boolean | string[];
    html_handling?: AssetOptions['htmlHandling'];
    not_found_handling?: AssetOptions['notFoundHandling'];
  };
  containers?: readonly {
    class_name: string;
    image: string;
    instance_type?: string;
    max_instances?: number;
  }[];
  routes?: readonly Route[];
};

/** A project read: what its deploy uploads, and where it answers. */
export type WranglerProject = {
  name: string;
  modules: UploadModule[];
  metadata: UploadMetadata;
  /** Container classes' images (absolute Dockerfile paths, or references) and instance types. */
  containers: Record<
    string,
    { image: string; instanceType?: string; maxInstances?: number }
  >;
  assets?: AssetOptions;
  /** The hostnames its routes name: custom domains, and `host` of a `host/*` zone route. */
  hostnames: string[];
  /** Other scripts its bindings reach (services, other scripts' Durable Objects). */
  scripts: string[];
};

/** Paths under `dir`, relative to it. */
function files(dir: string, under = ''): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = under === '' ? entry.name : `${under}/${entry.name}`;
      return entry.isDirectory() ? files(dir, path) : [path];
    },
  );
}

/** Reads the project in `dir` (its `wrangler.jsonc`, or `wrangler.json`). */
export function readWranglerProject(dir: string): WranglerProject {
  const root = resolve(dir);
  const file = ['wrangler.jsonc', 'wrangler.json']
    .map((name) => join(root, name))
    .find((path) => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
  if (file === undefined)
    throw new WranglerProjectError(`${root} has no wrangler.jsonc`);
  const config = Bun.JSONC.parse(readFileSync(file, 'utf8')) as WranglerConfig;
  const unknown = Object.keys(config).filter((key) => !KEYS.has(key));
  if (unknown.length > 0)
    throw new WranglerProjectError(
      `${file}: Cell does not deploy ${unknown.join(', ')}`,
    );
  const { name, main } = config;
  if (name === undefined || main === undefined)
    throw new WranglerProjectError(`${file}: name and main are required`);
  if (config.no_bundle !== true)
    throw new WranglerProjectError(
      `${file}: Cell deploys a built project (no_bundle: true); build it first`,
    );
  for (const key of ['workers_dev', 'preview_urls'] as const)
    if (config[key] === true)
      throw new WranglerProjectError(
        `${file}: ${key} must be false (a Worker on Cell answers at its routes alone)`,
      );

  // Modules: main and, with find_additional_modules, every file of its
  // directory a rule types (a project's rule comes first; `fallthrough:
  // false` stops at it, as Wrangler's does).
  const base = dirname(resolve(root, main));
  const rules: WranglerRule[] = [...(config.rules ?? [])];
  if (rules.every((rule) => rule.fallthrough !== false))
    rules.push(...DEFAULT_RULES);
  const typeOf = (path: string) => {
    for (const rule of rules)
      if (rule.globs.some((glob) => new Bun.Glob(glob).match(path))) {
        const type = MODULE_TYPES[rule.type];
        if (type === undefined)
          throw new WranglerProjectError(
            `${file}: Cell does not load ${rule.type} modules`,
          );
        return type;
      }
    return undefined;
  };
  const mainName = relative(base, resolve(root, main));
  const names =
    config.find_additional_modules === true
      ? files(base).filter((path) => typeOf(path) !== undefined)
      : [mainName];
  const modules = names.map((path) => ({
    name: path,
    type: typeOf(path) ?? MODULE_TYPES.ESModule!,
    bytes: new Uint8Array(readFileSync(join(base, path))),
  }));
  if (!modules.some((module) => module.name === mainName))
    throw new WranglerProjectError(`${file}: main ${main} matches no rule`);

  const bindings: UploadBinding[] = [];
  const scripts = new Set<string>();
  for (const [key, value] of Object.entries(config.vars ?? {}))
    bindings.push(
      typeof value === 'string'
        ? { type: 'plain_text', name: key, text: value }
        : { type: 'json', name: key, json: value },
    );
  for (const binding of config.durable_objects?.bindings ?? []) {
    bindings.push({
      type: 'durable_object_namespace',
      name: binding.name,
      class_name: binding.class_name,
      ...(binding.script_name === undefined
        ? {}
        : { script_name: binding.script_name }),
    });
    if (binding.script_name !== undefined) scripts.add(binding.script_name);
  }
  for (const service of config.services ?? []) {
    bindings.push({
      type: 'service',
      name: service.binding,
      service: service.service,
      ...(service.entrypoint === undefined
        ? {}
        : { entrypoint: service.entrypoint }),
    });
    scripts.add(service.service);
  }
  for (const bucket of config.r2_buckets ?? [])
    bindings.push({
      type: 'r2_bucket',
      name: bucket.binding,
      bucket_name: bucket.bucket_name,
    });
  for (const artifacts of config.artifacts ?? [])
    bindings.push({
      type: 'artifacts',
      name: artifacts.binding,
      namespace: artifacts.namespace,
    });
  for (const key of ['ai', 'browser', 'images'] as const) {
    const binding = config[key];
    if (binding !== undefined)
      bindings.push({ type: key, name: binding.binding });
  }
  for (const loader of config.worker_loaders ?? [])
    bindings.push({ type: 'worker_loader', name: loader.binding });

  let assets: AssetOptions | undefined;
  if (config.assets !== undefined) {
    const { directory, binding } = config.assets;
    assets = {
      directory: resolve(root, directory),
      ...(config.assets.run_worker_first === undefined
        ? {}
        : { runWorkerFirst: config.assets.run_worker_first }),
      ...(config.assets.html_handling === undefined
        ? {}
        : { htmlHandling: config.assets.html_handling }),
      ...(config.assets.not_found_handling === undefined
        ? {}
        : { notFoundHandling: config.assets.not_found_handling }),
      ...(config.compatibility_date === undefined
        ? {}
        : { compatibilityDate: config.compatibility_date }),
    };
    if (binding !== undefined) bindings.push({ type: 'assets', name: binding });
  }

  const containers: WranglerProject['containers'] = {};
  for (const container of config.containers ?? []) {
    // A Dockerfile is the project's; a registry reference is pulled as it is.
    const dockerfile =
      container.image.startsWith('.') || container.image.endsWith('Dockerfile');
    containers[container.class_name] = {
      image: dockerfile ? resolve(root, container.image) : container.image,
      ...(container.instance_type === undefined
        ? {}
        : { instanceType: container.instance_type }),
      ...(container.max_instances === undefined
        ? {}
        : { maxInstances: container.max_instances }),
    };
  }

  const hostnames = (config.routes ?? []).map((route) => {
    const pattern = typeof route === 'string' ? route : route.pattern;
    if (typeof route !== 'string' && route.custom_domain === true) {
      if (pattern.includes('/'))
        throw new WranglerProjectError(
          `${file}: a custom domain is a hostname, not ${pattern}`,
        );
      return pattern;
    }
    // A zone route answers its host on every path; Cell routes hostnames.
    const host = /^([^/]+)\/\*$/u.exec(pattern)?.[1];
    if (host === undefined)
      throw new WranglerProjectError(
        `${file}: Cell routes whole hostnames: ${pattern} is not host/*`,
      );
    return host;
  });

  return {
    name,
    modules,
    metadata: {
      main_module: mainName,
      ...(config.compatibility_date === undefined
        ? {}
        : { compatibility_date: config.compatibility_date }),
      ...(config.compatibility_flags === undefined
        ? {}
        : { compatibility_flags: config.compatibility_flags }),
      bindings,
      ...(config.containers === undefined
        ? {}
        : {
            containers: config.containers.map((container) => ({
              class_name: container.class_name,
            })),
          }),
      ...(config.migrations === undefined
        ? {}
        : { migrations: config.migrations }),
    },
    containers,
    ...(assets === undefined ? {} : { assets }),
    hostnames,
    scripts: [...scripts],
  };
}

/** Deploys the project in `dir` to the fleet: its deployment (the script's name), environment `env`. */
export async function deployWranglerProject(options: {
  dir: string;
  store: Store;
  fleet: string;
  env: string;
  /** What the fleet provides (../cloudflare/upload.ts). Its `services` gain each script the project reaches, as itself. */
  profile: UploadProfile;
  profileSecrets?: Readonly<Record<string, string>>;
  /** The deployment a script is (default: its name). */
  deploymentOf?: (script: string) => string;
  images?: ContainerImages;
  log?: (line: string) => void;
}) {
  const project = readWranglerProject(options.dir);
  const deploymentOf = options.deploymentOf ?? ((script: string) => script);
  const profile: UploadProfile = {
    ...options.profile,
    services: {
      ...Object.fromEntries(
        project.scripts.map((script) => [script, deploymentOf(script)]),
      ),
      ...options.profile.services,
    },
    containers: { ...options.profile.containers, ...project.containers },
  };
  if (
    Object.keys(project.containers).length > 0 &&
    options.images === undefined
  )
    throw new WranglerProjectError(
      `${project.name} has containers: the fleet's image store is required`,
    );
  const deployed = await deployUpload({
    store: options.store,
    fleet: options.fleet,
    deployment: deploymentOf(project.name),
    name: options.env,
    modules: project.modules,
    metadata: project.metadata,
    profile,
    ...(options.profileSecrets === undefined
      ? {}
      : { profileSecrets: options.profileSecrets }),
    hostnames: project.hostnames,
    // workers_dev is false: as on Cloudflare, the Worker answers at its routes alone, and one with none
    // (a sandbox, a release channel) only to the scripts bound to it.
    ownName: false,
    ...(options.images === undefined ? {} : { images: options.images }),
    ...(project.assets === undefined ? {} : { assets: project.assets }),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
  return { project: project.name, ...deployed };
}
