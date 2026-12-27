// A Worker uploaded as Cloudflare takes one (Workers for Platforms' script
// upload: its modules and its metadata) as a Cell deployment, with no
// `.cell.ts`: `workerFromUpload(module, metadata, profile)` reads the
// bindings from the metadata, as `fromWrangler` reads a wrangler file, and
// the fleet's profile says what Cloudflare would have provided: where R2
// buckets are, the Artifacts and browser images, which fleet deployments
// the services are, the outbound hosts. AI and mail are the fleet's
// capabilities (cloudflare/capabilities): the node runs them with the
// credentials it holds, and the profile carries none.
//
// `buildUpload` (../cli/upload.ts) writes the entry that calls it: the
// uploaded main module, its metadata and the fleet's profile.
//
// Metadata → Cell:
//   durable_object_namespace   a hosted class (a cell type, `cellTypeOf`), or another script's (`script_name`)
//   r2_bucket                  an object store the profile declares per bucket
//   artifacts                  the deployment's Artifacts namespace (profile.artifacts)
//   worker_loader              the node's Worker Loader
//   browser                    Browser Run (profile.browser)
//   ai                         the fleet's AI (the node's)
//   images                     the node's Images
//   assets                     the release's static assets (deployed beside the bundle)
//   plain_text / json          the value
//   secret_text                a secret of the environment (its value set by the org service)
//   service                    the fleet deployment the profile maps it to; a script the fleet does not run is left out
//   send_email                 the fleet's mail provider profile.sendEmail[name] names (its default when unlisted)
//   anything else              refused
// `migrations` is Cloudflare's record of classes: a class is hosted while a
// binding names it.

import {
  app,
  type ContainerOptions,
  type Namespace,
  type NamespacePolicy,
  namespace,
  objectStore,
  secret,
} from '../cell/index';
import type { BindingSpec } from './bindings';
import type { BrowserOptions } from './browser';
import type { BridgeOptions } from './bridge/fleet';
import type { InboundMailOptions } from './mail/inbound';
import type { ArtifactsCellOptions } from './artifacts';
import { worker, type WorkerModule } from './worker';
import { cellTypeOf } from './wrangler';

/** One binding of Cloudflare's script upload metadata. */
export type UploadBinding = { type: string; name: string } & Record<
  string,
  unknown
>;

/** Cloudflare's script upload metadata (the fields Cell reads). */
export type UploadMetadata = {
  main_module?: string;
  compatibility_date?: string;
  compatibility_flags?: readonly string[];
  bindings?: readonly UploadBinding[];
  /** Container classes (wrangler's `containers`): each a Durable Object class with a container. */
  containers?: readonly { class_name: string }[];
  migrations?: unknown;
  tags?: readonly string[];
};

/**
 * An object store's settings: a `gs://` store the node reaches with its own
 * identity; another (S3's API) with its credentials named, secrets of the
 * environment that only the node reads (no process is given them).
 */
export type StoreProfile = {
  endpoint: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
};

/** What a fleet provides for an uploaded Worker. */
export type UploadProfile = {
  /**
   * Where R2 buckets are: each `bucket_name` is a bucket of this store, or
   * the one `buckets` names for it (an S3 bucket's name is global: an R2
   * bucket's is the account's).
   */
  r2?: StoreProfile & { buckets?: Readonly<Record<string, string>> };
  /** Artifacts: the repositories' git origin (the environment's URL), their packs' store and bucket, the agent image. */
  artifacts?: {
    origin: string;
    packs: StoreProfile & { bucket: string };
    /** The packs' endpoint as the git containers reach it (default: `packs.endpoint`). */
    containerEndpoint?: string;
    image: string;
    instanceType?: string;
    /** The environment's bound on a repository's size, in bytes; unset, none (ArtifactsSettings.maxRepositoryBytes). */
    maxRepositoryBytes?: number;
    /** The environment's per-push size limit in bytes; unset, 64 MiB (ArtifactsSettings.maxPushBytes). */
    maxPushBytes?: number;
  };
  /** Browser Run: the session image. */
  browser?: Omit<BrowserOptions, 'cell'>;
  /** Services by Cloudflare script name: the fleet deployment that answers it. Unlisted: unbound. */
  services?: Readonly<Record<string, string>>;
  /** The fleet's mail provider each send_email binding sends with, by the binding's name. Unlisted: the fleet's default. */
  sendEmail?: Readonly<Record<string, string>>;
  /** Mail in (and queue batches) from a bridge, Cloudflare's or AWS SES's: the Worker's secret the bridge holds too. */
  bridge?: BridgeOptions;
  /** Mail in from a provider's webhook (Resend): the Worker's secrets that check and fetch it. */
  inbound?: InboundMailOptions;
  /** Where the Worker and its objects may send (default `any`, as on Workers). */
  outbound?: NamespacePolicy['outbound'];
  /** Each container class's image and instance type (wrangler's `containers[].image`, built or pulled at deploy). */
  containers?: Readonly<Record<string, ContainerOptions>>;
  /** How long one call to a Durable Object may take (default 5 minutes: Workers sets none). */
  objectDeadlineMs?: number;
  /** The object namespace's in-flight limit and the like. */
  limits?: NamespacePolicy['limits'];
};

export class UploadError extends Error {
  override readonly name = 'UploadError';
}

const store = (name: string, settings: StoreProfile, bucket: string) =>
  objectStore(name, {
    endpoint: settings.endpoint,
    bucket,
    ...(settings.region === undefined ? {} : { region: settings.region }),
    ...(settings.accessKeyId === undefined
      ? {}
      : { accessKeyId: secret(settings.accessKeyId) }),
    ...(settings.secretAccessKey === undefined
      ? {}
      : { secretAccessKey: secret(settings.secretAccessKey) }),
  });

/** The secrets an upload's metadata names (`secret_text`), which the org service sets. */
export const uploadSecrets = (
  metadata: UploadMetadata,
): Record<string, string> =>
  Object.fromEntries(
    (metadata.bindings ?? [])
      .filter(
        (binding) =>
          binding.type === 'secret_text' && typeof binding.text === 'string',
      )
      .map((binding) => [binding.name, binding.text as string]),
  );

/** Runs an uploaded Worker module as this deployment. */
export function workerFromUpload(
  module: Readonly<Record<string, unknown>>,
  metadata: UploadMetadata,
  profile: UploadProfile,
): void {
  // What a profile once carried and the fleet now holds: refused, not ignored.
  for (const [key, why] of [
    [
      'ai',
      "the AI catalog and its credentials are the fleet's (cell capabilities set)",
    ],
    [
      'secrets',
      'no process is given the profile’s credentials: the node reads them',
    ],
  ] as const)
    if (key in profile) throw new UploadError(`profile.${key}: ${why}`);
  const bindings: Record<string, BindingSpec> = {};
  const durableObjects: Record<
    string,
    {
      class: new (state: never, env: never) => object;
      options: { namespace: Namespace; container?: ContainerOptions };
    }
  > = {};
  const secrets = new Set<string>();
  const objectStores: string[] = [];
  const outbound = profile.outbound ?? 'any';
  const deadlineMs = profile.objectDeadlineMs ?? 300_000;
  let artifacts:
    (ArtifactsCellOptions & { index?: { namespace: Namespace } }) | undefined;
  let browser: BrowserOptions | undefined;

  for (const binding of metadata.bindings ?? [])
    if (binding.type === 'secret_text') secrets.add(binding.name);
  for (const binding of metadata.bindings ?? [])
    if (binding.type === 'r2_bucket') {
      if (profile.r2 === undefined)
        throw new UploadError(
          `${binding.name}: this fleet has no R2 store (profile.r2)`,
        );
      const name = `r2-${String(binding.bucket_name)}`;
      if (!objectStores.includes(name)) {
        store(
          name,
          profile.r2,
          profile.r2.buckets?.[String(binding.bucket_name)] ??
            String(binding.bucket_name),
        );
        objectStores.push(name);
      }
    }
  if (
    (metadata.bindings ?? []).some((binding) => binding.type === 'artifacts')
  ) {
    if (profile.artifacts === undefined)
      throw new UploadError('an artifacts binding needs profile.artifacts');
    store(
      'artifacts-packs',
      profile.artifacts.packs,
      profile.artifacts.packs.bucket,
    );
    objectStores.push('artifacts-packs');
  }
  // The other deployments the upload's bindings reach (a service binding, or
  // another script's Durable Objects): its objects may call them too, as its
  // handlers may.
  const services = new Set<string>();
  for (const binding of metadata.bindings ?? []) {
    const script =
      binding.type === 'service'
        ? String(binding.service)
        : binding.type === 'durable_object_namespace' &&
            typeof binding.script_name === 'string' &&
            binding.script_name !== ''
          ? binding.script_name
          : undefined;
    const deployment =
      script === undefined ? undefined : profile.services?.[script];
    if (deployment !== undefined) services.add(deployment);
  }
  // One namespace for the Worker's objects (and the cells its bindings host).
  const objects = namespace('objects', {
    outbound,
    callers: ['ingress', 'app', 'namespace:objects'],
    secrets: [...secrets],
    objectStores,
    services: [...services],
    ...(profile.limits === undefined ? {} : { limits: profile.limits }),
  });

  for (const binding of metadata.bindings ?? []) {
    const { name } = binding;
    switch (binding.type) {
      case 'durable_object_namespace': {
        const className = String(binding.class_name);
        const cell = cellTypeOf(className);
        if (
          typeof binding.script_name === 'string' &&
          binding.script_name !== ''
        ) {
          const deployment = profile.services?.[binding.script_name];
          bindings[name] =
            deployment === undefined
              ? { $binding: 'unavailable' }
              : {
                  $binding: 'durable-object-namespace',
                  cell,
                  prefix: '',
                  service: deployment,
                  deployment,
                };
          break;
        }
        const Class = module[className];
        if (typeof Class !== 'function')
          throw new UploadError(
            `${name}: the module exports no class ${className}`,
          );
        // A container class runs its image in each object's container (`ctx.container`).
        const containerClass = (metadata.containers ?? []).some(
          (entry) => entry.class_name === className,
        );
        const container = containerClass
          ? profile.containers?.[className]
          : undefined;
        if (containerClass && container === undefined)
          throw new UploadError(
            `${className} is a container class: profile.containers names no image for it`,
          );
        durableObjects[cell] = {
          class: Class as new (state: never, env: never) => object,
          options: {
            namespace: objects,
            ...(container === undefined ? {} : { container }),
          },
        };
        bindings[name] = {
          $binding: 'durable-object-namespace',
          cell,
          prefix: '',
          deadlineMs,
        };
        break;
      }
      case 'r2_bucket':
        bindings[name] = {
          $binding: 'r2',
          objectStore: `r2-${String(binding.bucket_name)}`,
        };
        break;
      case 'artifacts': {
        const settings = profile.artifacts!;
        bindings[name] = {
          $binding: 'artifacts',
          namespace: String(binding.namespace),
          origin: settings.origin,
          objectStore: 'artifacts-packs',
          containerEndpoint:
            settings.containerEndpoint ?? settings.packs.endpoint,
          ...(settings.maxRepositoryBytes === undefined
            ? {}
            : { maxRepositoryBytes: settings.maxRepositoryBytes }),
          ...(settings.maxPushBytes === undefined
            ? {}
            : { maxPushBytes: settings.maxPushBytes }),
        };
        artifacts = {
          image: settings.image,
          ...(settings.instanceType === undefined
            ? {}
            : { instanceType: settings.instanceType }),
          namespace: objects,
          index: { namespace: objects },
        };
        break;
      }
      case 'worker_loader':
        // Its loads run on the node, each in a sandboxed process of its own
        // (docs/environments.md, "Worker Loader").
        bindings[name] = { $binding: 'worker-loader', isolation: 'node' };
        break;
      case 'browser':
        if (profile.browser === undefined)
          throw new UploadError(
            `${name}: a browser binding needs profile.browser`,
          );
        bindings[name] = { $binding: 'browser' };
        browser = { ...profile.browser, cell: { namespace: objects } };
        break;
      case 'ai':
        // The fleet's AI: the node runs it, with the credentials it holds.
        bindings[name] = { $binding: 'ai' };
        break;
      case 'images':
        bindings[name] = { $binding: 'images' };
        break;
      case 'assets':
        // The release's static assets, which the deploy carries beside the bundle.
        bindings[name] = { $binding: 'assets' };
        break;
      case 'plain_text':
        bindings[name] = { $binding: 'text', text: String(binding.text ?? '') };
        break;
      case 'json':
        bindings[name] = { $binding: 'json', json: binding.json };
        break;
      case 'secret_text':
        // A secret of the environment: the process is given it under its name.
        break;
      case 'service': {
        // A script the fleet does not run is left out of the env (code that checks `env.ASSETS` sees none).
        const deployment = profile.services?.[String(binding.service)];
        if (deployment !== undefined)
          bindings[name] = {
            $binding: 'service',
            service: deployment,
            deployment,
            // Its RPC reaches this named entrypoint of the other Worker (the default export when unset).
            ...(typeof binding.entrypoint === 'string'
              ? { entrypoint: binding.entrypoint }
              : {}),
          };
        break;
      }
      case 'send_email': {
        // The fleet's mail: the node sends, with the credentials it holds.
        const provider = profile.sendEmail?.[name];
        const { type: _type, name: _name, ...restrictions } = binding;
        bindings[name] = {
          $binding: 'send-email',
          ...(provider === undefined ? {} : { provider }),
          ...restrictions,
        };
        break;
      }
      default:
        throw new UploadError(
          `${name}: a ${binding.type} binding is not provided on Cell`,
        );
    }
  }

  const main = module.default;
  if (typeof main !== 'object' && typeof main !== 'function')
    throw new UploadError('the main module has no default export');
  // The Worker's own handlers use its stores too (env.BUCKET in fetch).
  app({ objectStores });
  worker(main as WorkerModule<never>, {
    exports: module,
    bindings,
    secrets: [...secrets],
    outbound,
    durableObjects,
    durableObjectIds: { namespace: objects },
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(browser === undefined ? {} : { browser }),
    ...(profile.bridge === undefined ? {} : { bridge: profile.bridge }),
    ...(profile.inbound === undefined ? {} : { inbound: profile.inbound }),
  });
}
