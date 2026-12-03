// A Workers `env` built from a cell's configuration (spike 11; spike 8 built
// it in the runtime). Values that are objects with a `$binding` kind become
// Workers bindings, each over a native piece; every other value is passed
// through as configuration.
//
//   { "$binding": "durable-object-namespace", "cell": "constructcell", "prefix": "construct/" }
//       -> native cell handles (workers.ts)
//   { "$binding": "r2", "objectStore": "attachments" }
//   { "$binding": "r2", "endpoint": "...", "bucket": "b", "accessKeyId": "...", "secretAccessKey": "...", "region": "..." }
//       -> the native object-store client (r2.ts)
//   { "$binding": "s3", "objectStore": "attachments" }   (or the settings inline, as r2's)
//       -> Bun's own S3 client for the same bucket, in an app process
//   { "$binding": "send-email", "url": "http://127.0.0.1:19996/send" }
//       -> a mail provider adapter (email.ts)
//   { "$binding": "send-email", "provider": "ses", "region": "us-east-1", "accessKeyId": "SES_KEY", "secretAccessKey": "SES_SECRET" }
//   { "$binding": "send-email", "provider": "smtp", "host": "smtp.example.com", "port": 587, "security": "starttls", "username": "SMTP_USER", "password": "SMTP_PASSWORD" }
//   { "$binding": "send-email", "provider": "resend", "key": "RESEND_KEY" }
//       -> the same binding over Amazon SES, an SMTP server or Resend
//          (mail/providers.ts); credentials are env entries it names. Any
//          send-email binding takes Wrangler's restrictions
//          (`allowed_sender_addresses`, `allowed_destination_addresses`,
//          `destination_address`)
//   { "$binding": "send-email", "bridge": "https://cell-bridge.example.workers.dev", "secret": "BRIDGE_SECRET" }
//       -> the Cloudflare bridge (bridge/worker.ts), which sends with
//          Cloudflare's own binding; `secret` names the env entry holding
//          the secret the bridge holds too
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
//   { "$binding": "ai", "providers": { ... }, "models": { ... } }
//       -> Cloudflare's `Ai` binding over the fleet's providers: Workers AI
//          over REST, AWS (Bedrock, Polly, Transcribe, Textract), Deepgram,
//          Exa, TypeSafe (ai/binding.ts)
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
import { S3Client, SQL } from 'bun';
import { type AiSpec, aiBinding } from './ai/binding';
import { connect } from '../cell/sockets';
import type { SendRestrictions } from './mail/message';
import {
  resendMailProvider,
  sesMailProvider,
  smtpMailProvider,
} from './mail/providers';
import {
  type CallOptions,
  CapabilityError,
  type CellContext,
  handleOver,
  nodeFetch,
  resources,
  runtimeCall,
} from '../cell/cell';
import {
  objectStoreClient,
  type ResolvedObjectStore,
} from '../cell/object-store';
import { D1_CELL, D1Database, type D1CellMethods } from './d1';
import {
  bridgeMailProvider,
  httpMailProvider,
  sendEmailBinding,
} from './email';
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
        // A declared object store (its credentials resolved by the host for
        // the namespace), or the settings inline (spike 8's configuration).
        const declared =
          typeof value.objectStore === 'string' ? value.objectStore : undefined;
        const client =
          declared !== undefined
            ? lazyClient(declared)
            : objectStoreClient({
                endpoint: text(value, 'endpoint'),
                bucket: text(value, 'bucket'),
                accessKeyId: text(value, 'accessKeyId'),
                secretAccessKey: text(value, 'secretAccessKey'),
                region:
                  typeof value.region === 'string' ? value.region : 'us-east-1',
              });
        env[name] = r2Bucket(client);
        break;
      }
      case 's3':
        env[name] = s3Binding(name, value, ctx);
        break;
      case 'send-email': {
        const secret =
          (field: string): (() => string) =>
          () => {
            const key = value[field];
            const found = typeof key === 'string' ? raw[key] : undefined;
            if (typeof found !== 'string' || found === '')
              throw new Error(
                `send_email: the secret ${String(key)} (${field}) is not in this env`,
              );
            return found;
          };
        const optional = (field: string) =>
          typeof value[field] === 'string' ? secret(field)() : undefined;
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
        const provider =
          value.provider === 'ses'
            ? sesMailProvider(() => ({
                region: text(value, 'region'),
                accessKeyId: secret('accessKeyId')(),
                secretAccessKey: secret('secretAccessKey')(),
                ...(typeof value.sessionToken === 'string'
                  ? { sessionToken: secret('sessionToken')() }
                  : {}),
                ...(typeof value.endpoint === 'string'
                  ? { endpoint: value.endpoint }
                  : {}),
                ...(typeof value.configurationSet === 'string'
                  ? { configurationSet: value.configurationSet }
                  : {}),
              }))
            : value.provider === 'smtp'
              ? smtpMailProvider(
                  () => ({
                    host: text(value, 'host'),
                    port: typeof value.port === 'number' ? value.port : 587,
                    security:
                      value.security === 'tls' || value.security === 'none'
                        ? value.security
                        : 'starttls',
                    ...(typeof value.username === 'string'
                      ? { username: optional('username') as string }
                      : {}),
                    ...(typeof value.password === 'string'
                      ? { password: optional('password') as string }
                      : {}),
                    ...(typeof value.helo === 'string'
                      ? { helo: value.helo }
                      : {}),
                  }),
                  connect,
                )
              : value.provider === 'resend'
                ? resendMailProvider(() => ({
                    key: secret('key')(),
                    ...(typeof value.baseUrl === 'string'
                      ? { baseUrl: value.baseUrl }
                      : {}),
                  }))
                : typeof value.bridge === 'string'
                  ? bridgeMailProvider(
                      value.bridge,
                      () =>
                        raw[
                          typeof value.secret === 'string' ? value.secret : ''
                        ],
                    )
                  : httpMailProvider(text(value, 'url'));
        env[name] = sendEmailBinding(provider, restrictions);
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
      case 'ai':
        // The fleet's providers, their credentials read from this env when called (ai/binding.ts).
        env[name] = aiBinding(value as unknown as AiSpec, () => raw);
        break;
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
function s3Binding(
  name: string,
  spec: Spec,
  ctx: CellContext | undefined,
): unknown {
  if (ctx !== undefined)
    return new Proxy(
      {},
      {
        get: (_target, property) => {
          if (property === 'then' || typeof property === 'symbol')
            return undefined;
          return () => {
            throw new CapabilityError(
              `${name}.${property}: Bun's S3 client is an app process's; in a cell, bind the bucket as r2 (its requests are then the cell's outputs)`,
            );
          };
        },
      },
    );
  const declared =
    typeof spec.objectStore === 'string' ? spec.objectStore : undefined;
  const settings = (): ResolvedObjectStore => {
    if (declared === undefined)
      return {
        endpoint: text(spec, 'endpoint'),
        bucket: text(spec, 'bucket'),
        accessKeyId: text(spec, 'accessKeyId'),
        secretAccessKey: text(spec, 'secretAccessKey'),
        region: typeof spec.region === 'string' ? spec.region : 'us-east-1',
      };
    const store = resources().objectStores.get(declared);
    if (store === undefined)
      throw new Error(
        `s3 binding: no objectStore(${JSON.stringify(declared)}) is declared`,
      );
    const resolved = store.resolved();
    // Bun's client signs for itself: it needs the keys, which the node keeps
    // unless the store exposes them.
    if (resolved.accessKeyId === undefined)
      throw new CapabilityError(
        `${name}: Bun's S3 client signs for itself, and objectStore(${JSON.stringify(declared)}) keeps its keys on the node; bind it as r2, or declare it with exposeCredentials: true`,
      );
    return resolved;
  };
  // Made at its first use: the store's settings are the process's once it runs.
  let client: S3Client | undefined;
  return new Proxy({} as S3Client, {
    get(_target, property) {
      if (property === 'then') return undefined;
      client ??= new S3Client(settings());
      const value = Reflect.get(client, property, client) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(client)
        : value;
    },
  });
}

/** A declared object store's client, resolved on first use (inside the cell). */
function lazyClient(name: string) {
  const store = resources().objectStores.get(name);
  if (store === undefined)
    throw new Error(
      `r2 binding: no objectStore(${JSON.stringify(name)}) is declared`,
    );
  let client: ReturnType<typeof objectStoreClient> | undefined;
  const resolve = () => {
    client ??= store.client();
    return client;
  };
  return new Proxy({} as ReturnType<typeof objectStoreClient>, {
    get:
      (_target, method: string) =>
      (...args: unknown[]) =>
        (
          resolve()[method as keyof ReturnType<typeof objectStoreClient>] as (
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
