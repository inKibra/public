// `bunx cell manifest`: compiles a release manifest from an application
// bundle for one environment (spike 11). The bundle is imported in this
// process (its resource module loads without starting a listener, as the
// design asks); its `cell()`, `namespace()`, `service()`, `database()`,
// `objectStore()`, `config()`, `flag()` and `setting()` declarations are read
// from the runtime's registries.
//
// **Deploy time, not run time.** Namespace policy is resolved here, from the
// deploy-time environment (`vars`: what `bunx cell deploy --env <name>` was
// given, from the environment's `envs/` files), because the host enforces
// it; the manifest records the resolved values. Application code's runtime
// configuration and secrets stay separate (`env`, `secret()`): secrets stay
// names here and the host resolves them.
//
// usage: bun cli/manifest.ts --bundle FILE --deployment NAME --environment NAME [--out FILE]

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  type Config,
  type Environment,
  type NamespacePolicy,
  registry,
  resources,
  type SecretRef,
  type SettingSchema,
} from '../cell/cell';

type Setting = { secret: string } | { value: string };

const setting = (
  value: SecretRef | Config<string> | string,
  environment: Environment,
): Setting => {
  if (typeof value === 'string') return { value };
  if (value.kind === 'secret') return { secret: value.name };
  return { value: value.resolve(environment) };
};

export type Manifest = {
  release: string;
  deployment: string;
  environment: string;
  /** `storage`: the cell type's storage version (`cell/storage.ts`), when it declares one. */
  cells: Record<
    string,
    {
      namespace: string | null;
      onDeploy: string[];
      /** Methods only these callers may use (`CellOptions.restricted`). */
      restricted?: Record<string, string[]>;
      storage?: string;
      /** sqlite-vec on the type's connection (`CellOptions.sqliteVec`). */
      sqliteVec?: true;
      container?: {
        image: string;
        instanceType?: string;
        maxInstances?: number;
        runtime?: string;
        packs?: { mount: string; outbox: string };
      };
    }
  >;
  namespaces: Record<string, NamespacePolicy>;
  services: Record<string, { deployment: string }>;
  databases: Record<string, unknown>;
  objectStores: Record<string, unknown>;
  config: Record<string, unknown>;
  /** What the app process is given (`app()`): secrets as values, databases, object stores. */
  app: {
    secrets: string[];
    databases: string[];
    objectStores: string[];
    /** Where the app process's handlers may send (`app({ outbound })`); nowhere without it. */
    outbound?: 'any' | 'none' | { hosts: string[] };
  };
  flags: Record<string, { default: boolean }>;
  /** Each setting's default and JSON Schema: `settings set` validates against this, without running release code. */
  settings: Record<string, { default: unknown; schema: SettingSchema }>;
};

export class ManifestError extends Error {
  constructor(readonly problems: string[]) {
    super(`the release does not validate:\n  ${problems.join('\n  ')}`);
    this.name = 'ManifestError';
  }
}

const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

/** Every name a policy uses is declared; limits are positive numbers. */
export function validateManifest(
  manifest: Omit<Manifest, 'release'>,
): string[] {
  const problems: string[] = [];
  for (const [id, entry] of Object.entries(manifest.cells))
    if (
      entry.namespace !== null &&
      manifest.namespaces[entry.namespace] === undefined
    )
      problems.push(`cell ${id}: namespace ${entry.namespace} is not declared`);
  for (const [name, policy] of Object.entries(manifest.namespaces)) {
    for (const service of policy.services ?? [])
      if (manifest.services[service] === undefined)
        problems.push(`namespace ${name}: service ${service} is not declared`);
    for (const database of policy.databases ?? [])
      if (manifest.databases[database] === undefined)
        problems.push(
          `namespace ${name}: database ${database} is not declared`,
        );
    for (const store of policy.objectStores ?? [])
      if (manifest.objectStores[store] === undefined)
        problems.push(
          `namespace ${name}: object store ${store} is not declared`,
        );
    for (const caller of policy.callers ?? [])
      if (!/^(app|ingress|\*|namespace:[\w-]+|deployment:[\w-]+)$/.test(caller))
        problems.push(`namespace ${name}: caller ${caller} is not a caller`);
    for (const secret of policy.secrets ?? [])
      if (!SECRET_NAME.test(secret))
        problems.push(
          `namespace ${name}: secret ${secret}: capital letters, digits and underscores, starting with a letter`,
        );
    for (const [limit, value] of Object.entries(policy.limits ?? {}))
      if (typeof value !== 'number' || !(value > 0))
        problems.push(
          `namespace ${name}: limit ${limit} must be a positive number`,
        );
  }
  for (const database of manifest.app.databases)
    if (manifest.databases[database] === undefined)
      problems.push(`app: database ${database} is not declared`);
  for (const store of manifest.app.objectStores)
    if (manifest.objectStores[store] === undefined)
      problems.push(`app: object store ${store} is not declared`);
  for (const [name, store] of Object.entries(manifest.objectStores)) {
    const { endpoint, accessKeyId, secretAccessKey } = store as {
      endpoint: Setting;
      accessKeyId?: Setting;
      secretAccessKey?: Setting;
    };
    const native = 'value' in endpoint && endpoint.value.startsWith('gs://');
    if (!native && (accessKeyId === undefined || secretAccessKey === undefined))
      problems.push(
        `object store ${name}: an S3 endpoint needs accessKeyId and secretAccessKey (only a gs:// store goes without)`,
      );
  }
  for (const secret of manifest.app.secrets)
    if (!SECRET_NAME.test(secret))
      problems.push(
        `app: secret ${secret}: capital letters, digits and underscores, starting with a letter`,
      );
  return problems;
}

/**
 * The manifest, compiled in a fresh Bun process (the declarations live in
 * process-wide registries, so each bundle gets a process of its own), with
 * `vars` as that process's environment.
 */
export async function compileManifestIsolated(options: {
  bundle: string;
  deployment: string;
  environment: string;
  vars: Readonly<Record<string, string | undefined>>;
}): Promise<Manifest> {
  const child = Bun.spawn(
    [
      process.execPath,
      import.meta.path,
      '--bundle',
      options.bundle,
      '--deployment',
      options.deployment,
      '--environment',
      options.environment,
    ],
    {
      env: Object.fromEntries(
        Object.entries({
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ...options.vars,
        }).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    const reported = stderr
      .split('\n')
      .find((line) => line.startsWith('{"manifestError"'));
    const problems: string[] =
      reported === undefined
        ? [stderr.trim().slice(-500)]
        : (JSON.parse(reported) as { manifestError: string[] }).manifestError;
    throw new ManifestError(problems);
  }
  return JSON.parse(stdout) as Manifest;
}

export async function compileManifest(options: {
  bundle: string;
  deployment: string;
  environment: string;
  /** The deploy-time environment's variables (default: this process's). */
  vars?: Readonly<Record<string, string | undefined>>;
}): Promise<Manifest> {
  const environment: Environment = {
    name: options.environment,
    vars: options.vars ?? process.env,
  };
  await import(resolve(options.bundle));
  const declared = resources();
  const cells: Manifest['cells'] = {};
  for (const [id, definition] of registry())
    cells[id] = {
      namespace: definition.options.namespace?.name ?? null,
      onDeploy: [...(definition.options.onDeploy?.keys ?? [])],
      ...(definition.options.restricted === undefined
        ? {}
        : {
            restricted: Object.fromEntries(
              Object.entries(definition.options.restricted).map(
                ([method, callers]) => [method, [...callers]],
              ),
            ),
          }),
      ...(definition.options.storage === undefined
        ? {}
        : { storage: definition.options.storage.version }),
      ...(definition.options.sqliteVec === true ? { sqliteVec: true } : {}),
      // The image as declared; the deploy resolves it to the reference it saved (`cli/containers.ts`).
      ...(definition.options.container === undefined
        ? {}
        : { container: { ...definition.options.container } }),
    };
  const namespaces: Manifest['namespaces'] = {};
  for (const [name, namespace] of declared.namespaces)
    namespaces[name] = namespace.resolve(environment);
  const services: Manifest['services'] = {};
  for (const [name, service] of declared.services)
    services[name] = { deployment: service.deployment };
  const databases: Manifest['databases'] = {};
  for (const [name, database] of declared.databases)
    databases[name] = {
      adapter: database.adapter,
      url: setting(database.url, environment),
      ...(database.pool === undefined ? {} : { pool: database.pool }),
    };
  const objectStores: Manifest['objectStores'] = {};
  for (const [name, store] of declared.objectStores) {
    const { accessKeyId, secretAccessKey } = store.settings;
    objectStores[name] = {
      endpoint: setting(store.settings.endpoint, environment),
      bucket: setting(store.settings.bucket, environment),
      region: store.settings.region ?? 'us-east-1',
      ...(accessKeyId === undefined
        ? {}
        : { accessKeyId: setting(accessKeyId, environment) }),
      ...(secretAccessKey === undefined
        ? {}
        : { secretAccessKey: setting(secretAccessKey, environment) }),
      ...(store.settings.exposeCredentials === true
        ? { exposeCredentials: true }
        : {}),
    };
  }
  const config: Manifest['config'] = {};
  for (const [name, value] of declared.configs)
    config[name] = value.resolve(environment);
  const flags: Manifest['flags'] = {};
  for (const [name, flag] of declared.flags)
    flags[name] = { default: flag.default };
  const settings: Manifest['settings'] = {};
  for (const [name, value] of declared.settings)
    settings[name] = { default: value.default, schema: value.schema };
  const app = declared.app ?? { secrets: [], databases: [], objectStores: [] };
  const body = {
    deployment: options.deployment,
    environment: options.environment,
    cells,
    namespaces,
    services,
    databases,
    objectStores,
    config,
    app,
    flags,
    settings,
  };
  const problems = validateManifest(body);
  if (problems.length > 0) throw new ManifestError(problems);
  const release = createHash('sha256')
    .update(readFileSync(options.bundle))
    .update(JSON.stringify(body))
    .digest('hex')
    .slice(0, 32);
  return { release, ...body };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      bundle: { type: 'string' },
      deployment: { type: 'string' },
      environment: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (
    values.bundle === undefined ||
    values.deployment === undefined ||
    values.environment === undefined
  )
    throw new Error(
      'usage: bun cli/manifest.ts --bundle FILE --deployment NAME --environment NAME [--out FILE]',
    );
  try {
    const manifest = await compileManifest({
      bundle: values.bundle,
      deployment: values.deployment,
      environment: values.environment,
    });
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    if (values.out === undefined) process.stdout.write(text);
    else writeFileSync(values.out, text);
  } catch (error) {
    // `deploy` reads this from stderr.
    const problems =
      error instanceof ManifestError
        ? error.problems
        : [error instanceof Error ? error.message : String(error)];
    process.stderr.write(`${JSON.stringify({ manifestError: problems })}\n`);
    process.exit(2);
  }
  // The bundle may have started timers at import; the manifest is written.
  process.exit(0);
}
