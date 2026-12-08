// A Workers `env` built from a cell's configuration (spike 11; spike 8 built
// it in the runtime). Values that are objects with a `$binding` kind become
// Workers bindings, each over a native piece; every other value is passed
// through as configuration.
//
//   { "$binding": "durable-object-namespace", "cell": "constructcell", "prefix": "construct/" }
//       -> native cell handles (workers.ts)
//   { "$binding": "r2", "objectStore": "attachments" }
//       -> the native object-store client (r2.ts): each operation goes to
//          the node, which holds the store's credentials (or reaches a
//          `gs://` store with its own identity)
//   { "$binding": "send-email", "provider": "staging" }   (`provider`: the fleet's default when absent)
//       -> Cloudflare's send_email binding (email.ts): a message is checked
//          as Cloudflare checks it, with Wrangler's restrictions
//          (`allowed_sender_addresses`, `allowed_destination_addresses`,
//          `destination_address`), and the node sends it with the fleet's
//          provider of that name (SES, SMTP, Resend, the Cloudflare bridge:
//          mail/providers.ts), with the credentials the node holds
//          (cloudflare/capabilities). The binding carries no setting and
//          no credential of the provider.
//   { "$binding": "worker-loader", "isolation": "vm" | "thread" | "node", "hostCalls"?, "engine"?: "workerd" | "quickjs" }
//       -> `ctx.loader` in the cell (loader.ts), or with "node" (and always
//          in a Worker's app process) the node's loader helper
//          (node-loader.ts): the loaded code in a process with no secrets.
//          `hostCalls: true` says so to the Worker (`env.LOADER.hostCalls`),
//          which may then pass loaded code functions to call back
//   { "$binding": "service", "service": "billing" }
//       -> a `Fetcher` over the native `service()`: another Worker of the
//          fleet (a service binding)
//   { "$binding": "workflow", "workflow": "order-fulfilment" }
//       -> Cloudflare's Workflow binding (`create`, `get`, an instance's
//          `status`, `sendEvent`, ...): the instances of that workflow of
//          this deployment (workflows.ts), or with `service` another's
//   { "$binding": "assets" }
//       -> Cloudflare's assets binding (`env.ASSETS.fetch(request)`): the
//          release's static assets (`cell deploy --assets DIR`), from the node
//   { "$binding": "images" }
//       -> Cloudflare's Images binding, carried out by the node's image
//          helper (images.ts, ../images)
//   { "$binding": "d1", "database": "main" }
//       -> a D1 database: a cell of this deployment (d1.ts), or of the
//          deployment a `service` names (a database several Workers bind)
//   { "$binding": "kv", "namespace": "sessions" }
//       -> a KV namespace: a cell of this deployment (kv.ts), or of the
//          deployment a `service` names
//   { "$binding": "hyperdrive", "database": "app" }
//       -> a connection string to the node's database proxy, for the
//          Worker's own Postgres driver (hyperdrive.ts)
//   { "$binding": "queue", "queue": "jobs" }
//       -> a queue's producer: the queue is a cell of this deployment
//          (queues.ts), or of the deployment a `service` names (its consumer)
//   { "$binding": "database", "database": "app" }
//       -> Bun's `SQL`, connected to the host's database socket (the host
//          holds the credentials and the connections): opened once for the
//          app process, once per cell
//   { "$binding": "ai" }
//       -> Cloudflare's `Ai` binding over the fleet's AI (ai/binding.ts):
//          the node runs the fleet's catalog of providers (Workers AI over
//          REST, AWS, Deepgram, Exa, TypeSafe: ai/catalog.ts) with the
//          credentials it holds (cloudflare/capabilities)
//   { "$binding": "artifacts", "namespace": "default", "origin": "https://…", "objectStore": "artifacts" }
//       -> Cloudflare's Artifacts binding: the namespace's repositories are
//          cells of this deployment (artifacts.ts, ../artifacts), or with
//          `service` of another deployment's
//   { "$binding": "text", "text": "…" }   { "$binding": "json", "json": … }
//       -> the value itself (Workers' `plain_text` and `json` bindings)
//   { "$binding": "unavailable" }   (a binding Cell does not provide)
//
// A bundle may also declare bindings in code (`declareBindings`, which
// `worker()` uses): they apply over the configuration's.
//
// Every binding reaches the outside world only through the cell's mediated
// I/O, so each of its effects is an output the gate releases once the writes
// before it are durable and the cell is still owned.

import { rpcStub } from './rpc';
import { serviceRpcCall } from './service-rpc';
import { SQL } from 'bun';
import { aiBinding } from './ai/binding';
import { nodeAiBackend } from './ai/node';
import { connect } from '../cell/sockets';
import type { SendRestrictions } from './mail/message';
import {
  type CallOptions,
  CapabilityError,
  type CellContext,
  handleOver,
  nodeFetch,
  resources,
  runtimeCall,
} from '../cell/cell';
import type { ObjectStoreClient } from '../cell/object-store';
import { D1_CELL, D1Database, type D1CellMethods } from './d1';
import { nodeMailProvider, sendEmailBinding } from './email';
import { browserBinding } from './browser';
import { hyperdriveBinding } from './hyperdrive';
import { nodeLoader } from './node-loader';
import { workflowBinding } from './workflows';
import { imagesBinding } from './images';
import { kvNamespace } from './kv';
import { queueProducer } from './queues';
import { workerLoaderBinding } from './loader';
import { workerdLoaderBinding } from './workerd-loader';
import { r2Bucket } from './r2';
import { artifactsNamespaceBinding } from './artifacts';
import { durableObjectNamespace } from './workers';

type Spec = Record<string, unknown> & { $binding: string };

const isSpec = (value: unknown): value is Spec =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as Spec).$binding === 'string';

const text = (spec: Spec, field: string): string => {
  const value = spec[field];
  if (typeof value !== 'string')
    throw new Error(`binding ${spec.$binding}: ${field} must be a string`);
  return value;
};

/**
 * Builds a Workers `env` from configuration. `ctx` is the cell's (bindings
 * that need the cell, the Worker Loader, are unavailable without one: an
 * app process).
 */
export function createBindings(
  configuration: Readonly<Record<string, unknown>>,
  ctx?: CellContext,
): Record<string, unknown> {
  const raw = { ...configuration, ...declared() };
  const env: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!isSpec(value)) {
      env[name] = value;
      continue;
    }
    switch (value.$binding) {
      case 'durable-object-namespace':
        env[name] = durableObjectNamespace({
          cell: text(value, 'cell'),
          prefix: typeof value.prefix === 'string' ? value.prefix : '',
          ...(typeof value.service === 'string'
            ? { service: value.service }
            : {}),
          ...(typeof value.deadlineMs === 'number'
            ? { deadlineMs: value.deadlineMs }
            : {}),
        });
        break;
      case 'service':
        env[name] = serviceBinding(
          text(value, 'service'),
          typeof value.entrypoint === 'string' ? value.entrypoint : '',
        );
        break;
      case 'd1': {
        const target = { cell: D1_CELL, key: text(value, 'database') };
        const service =
          typeof value.service === 'string' ? value.service : undefined;
        env[name] = new D1Database(() =>
          handleOver<D1CellMethods>((method, args) =>
            callCell(service, target, method, args),
          ),
        );
        break;
      }
      case 'kv': {
        const service =
          typeof value.service === 'string' ? value.service : undefined;
        env[name] = kvNamespace(
          text(value, 'namespace'),
          (target, method, args) => callCell(service, target, method, args),
        );
        break;
      }
      case 'queue': {
        const service =
          typeof value.service === 'string' ? value.service : undefined;
        env[name] = queueProducer(
          text(value, 'queue'),
          (target, method, args) => callCell(service, target, method, args),
          typeof value.deliveryDelay === 'number' ? value.deliveryDelay : 0,
        );
        break;
      }
      case 'workflow': {
        const service =
          typeof value.service === 'string' ? value.service : undefined;
        env[name] = workflowBinding(
          text(value, 'workflow'),
          (target, method, args) => callCell(service, target, method, args),
        );
        break;
      }
      case 'browser': {
        // Browser Run: the environment's registry and session cells (browser.ts).
        const service =
          typeof value.service === 'string' ? value.service : undefined;
        env[name] = browserBinding((target, method, args, options) =>
          callCell(service, target, method, args, options),
        );
        break;
      }
      case 'hyperdrive':
        env[name] = hyperdriveBinding(text(value, 'database'));
        break;
      case 'assets':
        // The release's static assets, answered by the node as it answers
        // a request no Worker sees (html handling, `_headers`, `_redirects`).
        env[name] = {
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            nodeFetch('assets', new Request(input, init)),
        };
        break;
      case 'images':
        env[name] = imagesBinding({
          fetch: (input, init) => nodeFetch('images', new Request(input, init)),
        });
        break;
      case 'database': {
        // Opened when first used: a cell whose namespace does not grant
        // the database fails where it uses it, not as it starts.
        const database = text(value, 'database');
        env[name] = lazySql(() => databaseBinding(database, ctx));
        break;
      }
      case 'r2': {
        // A declared object store: the node holds its credentials (or, for
        // `gs://`, reaches it with its own identity) and does each operation.
        if (typeof value.objectStore !== 'string')
          throw new CapabilityError(
            `${name}: an r2 binding names a declared store ({ objectStore: '<name>' }, objectStore() in the deployment); its endpoint and credentials are the node's`,
          );
        env[name] = r2Bucket(lazyClient(value.objectStore));
        break;
      }
      case 's3':
        throw new CapabilityError(
          `${name}: Bun's S3 client signs with the store's keys, and only the node holds them; bind the store as r2 ({ $binding: 'r2', objectStore: '<name>' })`,
        );
      case 'send-email': {
        // The fleet's mail (its capabilities): the node sends with the
        // provider the binding names, with the credentials it holds.
        const settings = Object.keys(value).filter((key) =>
          CREDENTIALED_MAIL.has(key),
        );
        if (settings.length > 0)
          throw new CapabilityError(
            `${name}: send_email names the fleet's mail provider ({ provider: '<name>' }); its settings (${settings.join(', ')}) and credentials are the fleet's (cell capabilities set)`,
          );
        const restrictions: SendRestrictions = {
          ...(typeof value.destination_address === 'string'
            ? { destination_address: value.destination_address }
            : {}),
          ...(Array.isArray(value.allowed_destination_addresses)
            ? {
                allowed_destination_addresses:
                  value.allowed_destination_addresses as string[],
              }
            : {}),
          ...(Array.isArray(value.allowed_sender_addresses)
            ? {
                allowed_sender_addresses:
                  value.allowed_sender_addresses as string[],
              }
            : {}),
        };
        env[name] = sendEmailBinding(
          nodeMailProvider(
            (request) => nodeFetch('mail', request),
            typeof value.provider === 'string' ? value.provider : undefined,
          ),
          restrictions,
        );
        break;
      }
      case 'worker-loader':
        // In the node's sandbox for a Worker's app process (which has no
        // loader of its own) and when asked for; otherwise in the cell.
        // There, workerd runs it (Cloudflare's runtime), unless the binding
        // waits on host calls (`hostCalls`, Cell's own) or asks for the
        // QuickJS helper: docs/environments.md, "Worker Loader".
        env[name] =
          ctx === undefined || value.isolation === 'node'
            ? value.engine === 'quickjs' ||
              (value.engine !== 'workerd' && value.hostCalls === true)
              ? workerLoaderBinding(
                  nodeLoader(),
                  'vm',
                  value.hostCalls === true,
                )
              : workerdLoaderBinding((request) => nodeFetch('workerd', request))
            : workerLoaderBinding(
                ctx.loader,
                value.isolation === 'thread' ? 'thread' : 'vm',
              );
        break;
      case 'ai': {
        // The fleet's AI (its capabilities): the node runs the catalog,
        // with the credentials it holds (ai/node.ts).
        const settings = Object.keys(value).filter((key) => key !== '$binding');
        if (settings.length > 0)
          throw new CapabilityError(
            `${name}: an ai binding is its name alone; its providers (${settings.join(', ')}) and credentials are the fleet's (cell capabilities set)`,
          );
        env[name] = aiBinding(
          nodeAiBackend({
            fetch: (request) => nodeFetch('ai', request),
            connect: (address, options) =>
              connect(address, { ...options, node: 'ai' }),
          }),
        );
        break;
      }
      case 'artifacts':
        env[name] = artifactsNamespaceBinding(
          text(value, 'namespace'),
          typeof value.service === 'string' ? value.service : undefined,
        );
        break;
      case 'text':
        // Workers' `plain_text` (and a `vars` string): the value itself.
        env[name] = text(value, 'text');
        break;
      case 'json':
        // Workers' `json` binding: the value itself.
        env[name] = value.json;
        break;
      case 'unavailable':
        env[name] = unavailable(name);
        break;
      default:
        throw new Error(`binding ${name}: unknown kind ${value.$binding}`);
    }
  }
  return env;
}

const DECLARED = Symbol.for('inkibra-cell.cloudflare.bindings');
const bindingGlobals = globalThis as {
  [DECLARED]?: Record<string, BindingSpec>;
};
const declared = (): Record<string, BindingSpec> =>
  bindingGlobals[DECLARED] ?? {};

/** A binding as a bundle declares it: one of the kinds above. */
export type BindingSpec = Spec;

/** Bindings the bundle declares in code: every env built in this process has them. */
export function declareBindings(
  specs: Readonly<Record<string, BindingSpec>>,
): void {
  bindingGlobals[DECLARED] = { ...declared(), ...specs };
}

/** A call to a cell of this deployment, or of the deployment a declared `service()` names. */
function callCell(
  service: string | undefined,
  target: { cell: string; key: string },
  method: string,
  args: unknown[],
  options?: CallOptions,
): Promise<unknown> {
  if (service === undefined) return runtimeCall(target, method, args, options);
  const other = resources().services.get(service);
  if (other === undefined)
    throw new CapabilityError(
      `${target.cell}: no service(${JSON.stringify(service)}) is declared`,
    );
  return other.call(target, method, args, options);
}

/**
 * A service binding (`Fetcher`): requests go to the other deployment's app
 * through `service()`; every other member is an RPC method of its
 * `entrypoint` (its default export when ''), carried as Workers carries it
 * (service-rpc.ts).
 */
function serviceBinding(name: string, entrypoint: string) {
  const other = () => {
    const found = resources().services.get(name);
    if (found === undefined)
      throw new CapabilityError(
        `service binding: no service(${JSON.stringify(name)}) is declared`,
      );
    return found;
  };
  return rpcStub(
    (method, args) =>
      serviceRpcCall(
        (request) => other().fetch(request),
        entrypoint,
        method,
        args,
      ),
    {
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        return other().fetch(new Request(input, init));
      },
      [Symbol.toStringTag]: `Fetcher(${name})`,
    },
    undefined,
  );
}

// The app process's database clients, by database: opened once and kept
// (the host holds the real connections). A cell has its own, so the host
// knows whose writes are whose.
const APP_DATABASES = Symbol.for('inkibra-cell.cloudflare.databases');
const databaseGlobals = globalThis as { [APP_DATABASES]?: Map<string, SQL> };

function databaseBinding(name: string, ctx: CellContext | undefined): SQL {
  const database = resources().databases.get(name);
  if (database === undefined)
    throw new Error(
      `database binding: no database(${JSON.stringify(name)}) is declared`,
    );
  // Bun's client connects on its first query.
  if (ctx !== undefined) return new SQL(database.options());
  databaseGlobals[APP_DATABASES] ??= new Map();
  let client = databaseGlobals[APP_DATABASES].get(name);
  if (client === undefined) {
    client = new SQL({ ...database.options(), max: 16 });
    databaseGlobals[APP_DATABASES].set(name, client);
  }
  return client;
}

/** Bun's `SQL` (a tagged-template function with methods), opened on its first use. */
function lazySql(open: () => SQL): SQL {
  let client: SQL | undefined;
  const resolve = (): SQL => {
    client ??= open();
    return client;
  };
  return new Proxy((() => {}) as unknown as SQL, {
    apply: (_target, _self, args) =>
      Reflect.apply(
        resolve() as unknown as (...a: unknown[]) => unknown,
        undefined,
        args,
      ),
    get: (_target, property) => {
      // Looking at the binding (a spread, a log, an await) opens nothing.
      if (typeof property === 'symbol' || property === 'then') return undefined;
      const opened = resolve();
      const member: unknown = Reflect.get(opened, property, opened);
      return typeof member === 'function' ? member.bind(opened) : member;
    },
  });
}

/**
 * A bucket as Bun's own S3 client (`S3Client`: `file()`, `write()`,
 * streams, multipart, presigned URLs), for code written to that instead of
 * R2's interface. It signs with the store's credentials and sends through
 * the node's proxy, which Bun's clients take from the environment; the
 * endpoint is among the hosts the Worker may reach, or the node refuses.
 *
 * An app process's only. A cell's requests to a bucket are its outputs,
 * each held behind its storage writes, and Bun's client would send them
 * itself: there the bucket is the `r2` binding, or `objectStore().client()`.
 */
/** What a send_email binding once carried itself: a provider's settings and credentials, now the fleet's. */
const CREDENTIALED_MAIL = new Set([
  'bridge',
  'secret',
  'url',
  'region',
  'accessKeyId',
  'secretAccessKey',
  'sessionToken',
  'endpoint',
  'configurationSet',
  'host',
  'port',
  'security',
  'username',
  'password',
  'helo',
  'key',
  'baseUrl',
]);

/** A declared object store's client, resolved on first use (inside the cell). */
function lazyClient(name: string) {
  const store = resources().objectStores.get(name);
  if (store === undefined)
    throw new Error(
      `r2 binding: no objectStore(${JSON.stringify(name)}) is declared`,
    );
  let client: ObjectStoreClient | undefined;
  const resolve = () => {
    client ??= store.client();
    return client;
  };
  return new Proxy({} as ObjectStoreClient, {
    get:
      (_target, method: string) =>
      (...args: unknown[]) =>
        (
          resolve()[method as keyof ObjectStoreClient] as (
            ...a: unknown[]
          ) => unknown
        )(...args),
  });
}

function unavailable(name: string) {
  return new Proxy(
    {},
    {
      get: (_target, property) => {
        if (property === 'then' || typeof property === 'symbol')
          return undefined;
        return () => {
          throw new CapabilityError(
            `${name}.${property}: this binding is not available on Cell`,
          );
        };
      },
    },
  );
}
