// A Worker's wrangler file, read as a Cell deployment's bindings. The
// Worker's own file says what it binds; what only a Cell says (where
// another Worker is on this fleet, the classes' namespaces) comes beside
// it. A binding the file names and Cell does not read yet is refused,
// unless the deployment binds it itself or leaves it unbound by name. An
// unbound binding is not in the Worker's env, nor is one to a Worker the
// fleet has no deployment for: the Worker sees it is not there.
//
//   import wrangler from './wrangler.media.jsonc';
//   worker(module, {
//     ...fromWrangler(wrangler, {
//       deployments: { CONSTRUCT_CELL: 'construct' },
//       classes: { LiveVoiceSession: { class: LiveVoiceSession, options } },
//     }),
//     secrets,
//   });

import type { BindingSpec } from './bindings';
import type { WorkerOptions } from './worker';

type Hosted = NonNullable<WorkerOptions['durableObjects']>[string];

/** What Cell reads of a wrangler file (wrangler.jsonc). */
export type WranglerConfig = {
  readonly name: string;
  readonly durable_objects?: {
    readonly bindings: readonly {
      readonly name: string;
      readonly class_name: string;
      readonly script_name?: string;
    }[];
  };
  readonly services?: readonly {
    readonly binding: string;
    readonly service: string;
    readonly entrypoint?: string;
  }[];
  readonly images?: { readonly binding: string };
  readonly browser?: { readonly binding: string };
  readonly worker_loaders?: readonly { readonly binding: string }[];
  // Read for their names only: the deployment gives each, or leaves it unbound.
  readonly r2_buckets?: readonly { readonly binding: string }[];
  readonly kv_namespaces?: readonly { readonly binding: string }[];
  readonly d1_databases?: readonly { readonly binding: string }[];
  readonly hyperdrive?: readonly { readonly binding: string }[];
  /** Mail: the fleet's (its default provider, or the one the deployment's own binding names), with the file's restrictions. */
  readonly send_email?: readonly {
    readonly name: string;
    readonly destination_address?: string;
    readonly allowed_destination_addresses?: readonly string[];
    readonly allowed_sender_addresses?: readonly string[];
  }[];
  /** Workers AI: the fleet's (the node runs it, with the credentials it holds). */
  readonly ai?: { readonly binding: string };
  readonly [setting: string]: unknown;
};

/** What a Cell deployment adds to its wrangler file. */
export type OnCell = {
  /**
   * Where each binding to another Worker goes on this fleet, by binding
   * name: a service binding's deployment, or the deployment hosting a
   * Durable Object class (`script_name`). A binding without one (or with
   * '') is left out of the env.
   */
  readonly deployments?: Readonly<Record<string, string>>;
  /** The Durable Object classes this Worker hosts, by `class_name`. */
  readonly classes?: Readonly<Record<string, Hosted>>;
  /** Bindings the deployment gives itself, by name: they replace the file's. */
  readonly bindings?: Readonly<Record<string, BindingSpec>>;
  /** Bindings of the file the fleet does not provide: left out of the env. */
  readonly unbound?: readonly string[];
  /**
   * How long a request to one of the file's Durable Objects may take. On
   * Workers it runs as long as its caller waits; absent, a call has the
   * platform's default (10 s), which a long poll reaches.
   */
  readonly objectDeadlineMs?: number;
};

/**
 * Settings of a wrangler file that are Cloudflare's build, routing or
 * account (and Durable Object migrations, which a cell does not need):
 * nothing to bind.
 */
const PLATFORM = new Set([
  'name',
  'main',
  'find_additional_modules',
  'rules',
  'workers_dev',
  'minify',
  'compatibility_date',
  'compatibility_flags',
  'observability',
  'limits',
  'routes',
  'migrations',
  'placement',
  'account_id',
  'keep_vars',
]);
const READ = new Set([
  'durable_objects',
  'services',
  'images',
  'browser',
  'worker_loaders',
  'send_email',
  'ai',
]);
const NAMED = new Set([
  'r2_buckets',
  'kv_namespaces',
  'd1_databases',
  'hyperdrive',
]);

/** The cell type of a Durable Object class: its name in kebab case, without a trailing `Cell` (`LiveVoiceSession` is `live-voice-session`). */
export function cellTypeOf(className: string): string {
  return className
    .replace(/Cell$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();
}

export class WranglerError extends Error {
  override readonly name = 'WranglerError';
}

/** A Worker's bindings and hosted classes from its wrangler file and what Cell adds. */
export function fromWrangler(
  config: WranglerConfig,
  onCell: OnCell = {},
): Required<Pick<WorkerOptions, 'bindings' | 'durableObjects'>> {
  const own = onCell.bindings ?? {};
  const unbound = new Set(onCell.unbound ?? []);
  const bindings: Record<string, BindingSpec> = {};
  const durableObjects: Record<string, Hosted> = {};
  const deploymentOf = (binding: string) => {
    const deployment = onCell.deployments?.[binding];
    return deployment === undefined || deployment === ''
      ? undefined
      : deployment;
  };
  const bind = (name: string, spec: BindingSpec | undefined) => {
    if (name in own || unbound.has(name) || spec === undefined) return;
    bindings[name] = spec;
  };

  for (const setting of Object.keys(config))
    if (!PLATFORM.has(setting) && !READ.has(setting) && !NAMED.has(setting))
      throw new WranglerError(
        `${config.name}: ${setting} is not read from a wrangler file on Cell`,
      );
  // Kinds Cell does not take from the file: each binding is the
  // deployment's to give, or to leave unbound.
  for (const name of [
    ...(config.r2_buckets ?? []).map((entry) => entry.binding),
    ...(config.kv_namespaces ?? []).map((entry) => entry.binding),
    ...(config.d1_databases ?? []).map((entry) => entry.binding),
    ...(config.hyperdrive ?? []).map((entry) => entry.binding),
  ]) {
    if (name in own) continue;
    if (!unbound.has(name))
      throw new WranglerError(
        `${config.name}: ${name} is not bound from a wrangler file on Cell: bind it in the deployment, or list it as unbound`,
      );
  }

  const deadline =
    onCell.objectDeadlineMs === undefined
      ? {}
      : { deadlineMs: onCell.objectDeadlineMs };
  for (const binding of config.durable_objects?.bindings ?? []) {
    const cell = cellTypeOf(binding.class_name);
    if (binding.script_name === undefined) {
      const hosted = onCell.classes?.[binding.class_name];
      if (hosted === undefined)
        throw new WranglerError(
          `${config.name}: ${binding.name} binds ${binding.class_name}, which this Worker hosts: give its class in classes`,
        );
      durableObjects[cell] = hosted;
      bind(binding.name, {
        $binding: 'durable-object-namespace',
        cell,
        prefix: '',
        ...deadline,
      });
      continue;
    }
    const deployment = deploymentOf(binding.name);
    bind(
      binding.name,
      deployment === undefined
        ? undefined
        : {
            $binding: 'durable-object-namespace',
            cell,
            prefix: '',
            service: deployment,
            ...deadline,
          },
    );
  }
  for (const [className, hosted] of Object.entries(onCell.classes ?? {}))
    durableObjects[cellTypeOf(className)] = hosted;

  for (const service of config.services ?? []) {
    const deployment = deploymentOf(service.binding);
    bind(
      service.binding,
      deployment === undefined
        ? undefined
        : {
            $binding: 'service',
            service: deployment,
            ...(service.entrypoint === undefined
              ? {}
              : { entrypoint: service.entrypoint }),
          },
    );
  }
  if (config.images !== undefined)
    bind(config.images.binding, { $binding: 'images' });
  // AI and mail: the fleet's capabilities, which the node provides with
  // credentials of its own, as Cloudflare does.
  if (config.ai !== undefined) bind(config.ai.binding, { $binding: 'ai' });
  for (const { name, ...restrictions } of config.send_email ?? [])
    bind(name, { $binding: 'send-email', ...restrictions });
  // Browser Run: the deployment's own (its image is `WorkerOptions.browser`).
  if (config.browser !== undefined)
    bind(config.browser.binding, { $binding: 'browser' });
  // In the node's loader helper, its host calls answered while a script
  // waits (docs/environments.md, "Worker Loader").
  for (const loader of config.worker_loaders ?? [])
    bind(loader.binding, {
      $binding: 'worker-loader',
      isolation: 'node',
      hostCalls: true,
    });

  // A send_email binding the deployment gives keeps the file's restrictions: they are the Worker's own.
  const given: Record<string, BindingSpec> = { ...own };
  for (const entry of config.send_email ?? []) {
    const spec = given[entry.name];
    if (spec?.$binding !== 'send-email') continue;
    const { name: _name, ...restrictions } = entry;
    given[entry.name] = { ...spec, ...restrictions };
  }
  return { bindings: { ...bindings, ...given }, durableObjects };
}
