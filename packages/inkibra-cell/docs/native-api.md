# The native Cell API (`@inkibra-cell/cell`)

Spike 11 makes the Bun-shaped API the foundation. Cloudflare's APIs became
an adapter over it (`@inkibra-cell/cloudflare`), never the reverse. This
document is the API as it now stands: its types, semantics and status, what
changed from design v0.5, and examples. The spike's evidence is in
the native API spike.

| Package                                                              | What it is                                                                                                                                                                                         |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`cell/`](../cell/cell.ts) `@inkibra-cell/cell`                      | What an application imports: `cell()`, the context, the typed errors, `namespace()`, `config()`, `secret()`, `service()`, `database()`, `objectStore()`, `flag()`, `connect()`, `cellSqlStorage()` |
| [`executor/`](../executor/README.md)                                 | The live implementation inside a cell process: the context, named alarms, the loader, the input gate, gated I/O                                                                                    |
| [`cloudflare/`](../cloudflare/workers.ts) `@inkibra-cell/cloudflare` | Workers and Durable Object APIs, built only from the above                                                                                                                                         |
| [`cli/`](../cli/cell.ts) `@inkibra-cell/cli`                         | `bunx cell`: the manifest compiler, content-addressed deploys, flags, settings, namespace limits, rollback, status, the environment's ledger                                                       |

Status in this document: **built** (implemented and tested in spike 11 or
earlier), **declared** (part of the API and the manifest, not enforced or
served yet), **deferred** (named here, not built).

## 1. An application

One module exports a deployment's resources and loads without starting a
listener. The app process's `Bun.serve()` entry imports it and calls handles.

```ts
// resources.ts
import {
  cell,
  config,
  database,
  namespace,
  secret,
  service,
} from '@inkibra-cell/cell';

// Deploy-time configuration: one value per environment here; from the
// environment's variables through a validator in §4.
export const egress = config('egress', {
  default: { hosts: ['api.openai.com'] },
  preview: { hosts: [] }, // previews send nothing out
});

export const billing = service('billing', { deployment: 'billing' });
export const appDb = database('app', {
  adapter: 'postgres',
  url: secret('APP_DATABASE_URL'),
});

export const agents = namespace('agents', (environment) => ({
  outbound: { hosts: egress.resolve(environment).hosts },
  services: ['billing'],
  databases: ['app'],
  limits: { inFlight: 64, cpu: 0.5 },
}));

export const counters = cell(
  (ctx) => {
    ctx.sqlite.run('CREATE TABLE IF NOT EXISTS c (v INTEGER NOT NULL)');
    ctx.sqlite.run('INSERT INTO c SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM c)');
    return {
      increment() {
        ctx.sqlite.run('UPDATE c SET v = v + 1');
        return ctx.sqlite.query<{ v: number }>('SELECT v FROM c').get();
      },
    };
  },
  { id: 'counters', namespace: agents },
);
```

```ts
// http.ts (the app process)
import { counters } from './resources';
Bun.serve({
  routes: {
    '/count/:id': {
      POST: async (req) =>
        Response.json(await counters.get(req.params.id).increment()),
    },
  },
});
```

`bunx cell deploy --env <name>` builds the bundle, stores it under its
content hash, imports it in a fresh process, reads every declaration,
resolves policies and configuration from that environment's deploy-time
variables, validates the result, and writes the release: the bundle's hash
plus the manifest, with its release id (§6). The host enforces the manifest.

## 2. Cells

```ts
cell<M>(factory: (ctx: CellContext) => (M & Lifecycle) | Promise<M & Lifecycle>, options: {
  id: string;
  namespace?: Namespace;
  onDeploy?: { keys: readonly string[] };
}): CellDefinition<M>
```

- **The factory** runs at every activation. It may be async (a start hook):
  no call is delivered until it settles.
- **Methods are typed RPC.** `counters.get(key)` returns a `Handle<M>`; each
  call goes through the host to the cell's owner, on this node or another,
  and is async. Arguments and results are JSON values. A method may return
  an async iterable: each frame is gated and delivered in order.
- **Lifecycle handlers are not methods.** `alarm(info)` and `onDeploy(info)`
  are called by the runtime. A handle has no such member, and the executor
  refuses a call naming one (`CAPABILITY`).
- **Errors are in the signature.** `handle.method(...)` throws a `CellError`.
  `handle.$try.method(...)` answers a
  `CallResult<T> = { ok: true, value } | { ok: false, error: CallError }`,
  where `CallError` is one of:

  | Error (`code`)                                | Meaning                                                                           | Ran?                               |
  | --------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------- |
  | `CallCycleError` (`CALL_CYCLE`)               | the call would re-enter a cell waiting in the same chain (across deployments too) | no                                 |
  | `DeadlineExceededError` (`DEADLINE_EXCEEDED`) | the chain's deadline passed                                                       | maybe                              |
  | `OverloadedError` (`OVERLOADED`)              | the callee is at its namespace's in-flight limit                                  | no                                 |
  | `FencedError` (`FENCED`)                      | the caller or callee lost its authority mid-call                                  | nothing left the fenced side       |
  | `OutputGateError` (`OUTPUT_GATE`)             | the write before the call could not be made durable in time                       | no                                 |
  | `CapabilityError` (`CAPABILITY`)              | policy refused it (outbound host, caller, service, a lifecycle handler)           | no                                 |
  | `UnavailableError` (`UNAVAILABLE`)            | no owner was reached                                                              | no                                 |
  | `UnknownOutcomeError` (`UNKNOWN_OUTCOME`)     | the reply was lost                                                                | maybe: retry only idempotent calls |
  | `ApplicationError` (`APPLICATION`)            | the callee threw                                                                  | yes                                |

### Interleaving and transactions

A cell runs one delivery at a time on one thread. **While a method awaits
I/O** (a fetch, a call, a timer, a socket read), other calls of the same
cell may run. That is how a Durable Object behaves, and it is why `fetch`
needs no wrapper. **Never inside a transaction:** while `ctx.transaction`
(or a `BEGIN` on `ctx.sqlite`) is open, the input gate delivers nothing else
to the cell, so no other call reads its uncommitted rows or writes into it.
`ctx.blockConcurrencyWhile(fn)` closes the gate for `fn`'s duration.
Synchronous code between awaits always runs to completion.

**A transaction opened while one is open fails** (the cell's own work: two
from one event, or one from work that outlived its invocation). A Durable
Object nests it as a savepoint; Cell does not yet (spike 12 measured 4
ConstructCell impulses in about 1 100 messages failing this way). Queueing it
behind the first is not the answer: ConstructCell awaits, inside a
transaction, work that opens another, and a queue deadlocks it (spike 12
tried it).

## 3. The context

```ts
type CellContext = {
  cell: string;
  key: string;
  sqlite: CellSqlite; // bun:sqlite, restricted
  transaction<T>(fn: (tx: { rollback(): void }) => Promise<T>): Promise<T>;
  alarms: CellAlarms;
  loader: CellLoader;
  env: Readonly<Record<string, unknown>>; // configuration for this environment; no secrets
  release: { id: string; deployment: string; environment: string };
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
};
```

### `ctx.sqlite` and the DAL (built)

`ctx.sqlite` is the cell's own database on bun:sqlite. Queries are
synchronous and local. Journaling, checkpoints, `ATTACH`, `VACUUM INTO`,
extension loading and the runtime's `_cf_*` tables are refused (cellguard).
`ctx.transaction` is one `BEGIN IMMEDIATE … COMMIT` around an async closure.

Domain code uses the DAL on it through `cellSqlStorage(ctx)`, the SQL
surface the DAL's SQLite driver takes:

```ts
import { cellSqlStorage } from '@inkibra-cell/cell';
import { DurableSqliteDriver } from '@inkibra/dal-connection/drivers/durable-sqlite-driver';
const driver = DurableSqliteDriver.fromStorage(cellSqlStorage(ctx), logger);
```

DAL transactions run on the cell's connection, so a named alarm set inside
one commits or rolls back with it.

### Outputs: write, then use `fetch`, sockets and databases (built)

Every outbound byte leaves only once the writes before it are durable and
the cell still owns its state. This covers:

- `fetch` (and SDKs that use it);
- a call to another cell or service;
- each chunk written to a socket (`connect()`, below) or a database
  connection (`database()`, §9);
- each frame of a streamed result.

No `ctx.io.run`. An output's outcome is unknown if the process dies after
sending it; work that must happen after a crash belongs in an alarm.

`connect(address)` (`@inkibra-cell/cell`) is outbound TCP as Web Streams,
through the host: opening and every write are gated. Code that uses
`node:net`, Bun's native TLS or `Bun.connect` reaches no network from the
executor's sandbox. Routing `Bun.connect` through the same path is open
work. A Bun-native database driver goes through `database()` instead.

### `ctx.alarms`: named, transactional alarms (built)

```ts
ctx.alarms.set(name: string, at: number | Date): void   // synchronous: a local write
ctx.alarms.get(name): number | null
ctx.alarms.delete(name): void
ctx.alarms.list(): { name: string; at: number }[]
// lifecycle handler
alarm(info: { name; scheduledAt; retryCount; isRetry }): unknown
```

- **Several per cell.** Each is a row of `_cf_ALARMS` in the cell's
  database, written on the cell's connection. Set inside a transaction, it
  commits or rolls back with the transaction's other writes. It is
  replicated, proven and restored with them.
- **celld still sees one alarm per cell.** `_cf_ALARM` is kept at the
  earliest named alarm, in the same statement sequence. So celld's core,
  wake entries, coverage and handoff rules are unchanged: an alarm whose
  owner died fires on whichever node takes the cell.
- **Firing.** Each due alarm runs `alarm(info)` once, in time order. A
  handler that succeeds consumes its alarm unless it re-armed it. A handler
  that throws retries that alarm alone, with celld's backoff (2 s × 2ⁿ), and
  drops it after six failures. While a handler runs, `get(name)` answers
  `null` unless the handler re-armed it.
- **A handler that outruns the alarm's deadline** (`CELLD_ALARM_DEADLINE_MS`,
  15 minutes) fails that firing, and the cell's executor is replaced in
  place, as a Durable Object is reset at its alarm's wall-clock limit; the
  retry runs on the fresh executor. Without the reset, the retry queued
  behind the still-running handler forever (spike 12's pilot found an alarm
  overdue that way; `drills/alarm-deadline.ts`).

### `onDeploy` (built)

```ts
cell(factory, { id: 'scheduler', onDeploy: { keys: ['main'] } })
// lifecycle handler
onDeploy(info: { release: Release; previous: string | null }): unknown
```

When a node adopts a release, it calls `onDeploy` on every declared key
through celld's dispatch, so the owner runs it. The cell records the release
in `_cf_DEPLOY`, so the hook runs once per release however many nodes ask.
A hook that throws runs again on the next ask. Use it to arm a cell's first
alarm: a scheduler that keeps itself going once started needs nothing
else, with no request and no cron.

### `ctx.loader` (built)

```ts
ctx.loader.load({
  modules: Record<string, string | { js } | { text } | { json }>,
  main: string,
  env?: Record<string, unknown>,          // the loaded code's only capabilities
  outbound?: null | { hosts: string[] },  // default null: no network
  isolation?: 'vm' | 'thread',            // default 'vm'
  timeoutMs?: number,                     // vm: synchronous budget per call (default 1000)
}): { call(method, args, entrypoint?); entrypoint<T>(name?): T; dispose() }
```

- **`vm`** (default): `node:vm` source-text modules in a context of their
  own, in the cell's thread.
  - Globals are the web platform's data and stream APIs: `URL`,
    `TextEncoder`, `Request`/`Response`, `crypto`, `performance`, the streams
    and events. The context also gets the cell's gated timers and `env`.
  - It gets `fetch` only when `outbound` grants hosts, and then the cell's
    mediated fetch, limited to them.
  - Modules import only each other (bare or relative specifiers, static or
    `import()`).
  - Each call's synchronous part runs under `vm`'s timeout, and the cell's
    input gate meters its time as the cell's.
  - Not a security boundary on its own: code that escapes the context has
    the cell's permissions, and the sandbox and the host's policy are the
    backstop.
- **`thread`**: a Bun Worker thread with its own heap, stopped when idle,
  for code that needs real separation. Its fetches are relayed to the
  cell's mediated fetch, limited to `outbound`. Its CPU is not metered as
  the cell's.
- Either way the loaded code belongs to its cell: replies resume the caller
  through the cell's input gate, and dropping or fencing the cell disposes
  it.

What each mode costs, measured in spike 11:

| Mode     | Load and first call p50 | Warm call p50 | Memory per live instance | A spinning call                          |
| -------- | ----------------------- | ------------- | ------------------------ | ---------------------------------------- |
| `vm`     | 0.40 ms                 | 2.8 µs        | 0.11 MiB                 | stopped at its 50 ms limit after 50.9 ms |
| `thread` | 9.6 ms                  | 26 µs         | 1.6 MiB                  | only by `dispose()` (`terminate`)        |

### `ctx.env` and `ctx.release` (built)

`env` holds the deployment's configuration for this environment: the
`config()` modules' resolved values, plus the deployment's own settings
file. It never holds secrets. `release` names the release, deployment and
environment the activation runs under.

## 4. Namespaces and configuration: deploy time and run time

```ts
namespace(name, policy | ((environment) => policy))
type NamespacePolicy = {
  outbound?: 'any' | 'none' | { hosts: string[] };   // 'host', 'host:port', '*.suffix'
  callers?: Caller[];      // 'app' | 'ingress' | `namespace:${n}` | `deployment:${d}` | '*'
  services?: string[];
  databases?: string[];
  objectStores?: string[];
  limits?: { inFlight?; cpu?; cpuThrottle?; cpuEvictS?; cellsPerProcess?; memoryMiB?; storageMiB? };
};
type Environment = { name: string; vars: Record<string, string | undefined> };  // the deploy-time environment
config<T>(name, { fromEnvironment: (vars, environment) => Validation<T> }): Config<T>
config<T>(name, { default: T, [environment]: T }): Config<T>
secret(name): SecretRef                     // resolved by the host at run time, never in the manifest
```

**Deploy time.** A namespace's policy is evaluated when the manifest is
built, because the host enforces it. The values come from the
**deploy-time environment**, the way recordless.web's `config.ts` reads its
environment:

- `bunx cell deploy --env <name>` runs under `scripts/env-run.sh <name>`,
  which renders that environment's `envs/` files (sops-decrypted) into
  variables;
- a typed config module reads them through a validator (Typia in inKibra's
  layer, from a `.schemas.ts` file);
- `namespace()` uses the values;
- the manifest records the **resolved** policy (and each `config()` value),
  so what the host enforces is what the release says;
- a variable that does not validate fails the deploy, naming the variable.

```ts
// deploy-config.ts (inKibra layer; spike 11's example, since removed)
export type ConstructsDeployEnv = {
  CONSTRUCTS_MEMORY_MIB: string & tags.Pattern<'^[1-9][0-9]{1,4}$'>;
  CONSTRUCTS_OUTBOUND: string &
    tags.Pattern<'^([a-z0-9.*-]+(:[0-9]+)?(,[a-z0-9.*-]+(:[0-9]+)?)*)?$'>;
};
// deploy-config.schemas.ts
export const validateConstructsDeployEnv =
  typia.createValidate<ConstructsDeployEnv>();

export const constructsDeploy = config('constructs-deploy', {
  fromEnvironment: (vars) => {
    const validated = validateConstructsDeployEnv(vars);
    if (!validated.success) return validated;
    return {
      success: true,
      data: {
        memoryMiB: Number(validated.data.CONSTRUCTS_MEMORY_MIB),
        outbound: validated.data.CONSTRUCTS_OUTBOUND.split(',').filter(
          (h) => h !== '',
        ),
      },
    };
  },
});
export const constructs = namespace('constructs', (environment) => {
  const values = constructsDeploy.resolve(environment);
  return {
    outbound: { hosts: values.outbound },
    limits: { memoryMiB: values.memoryMiB },
  };
});
```

**Run time.** Application code's own configuration and its secrets stay
separate from policy:

- `ctx.env` holds the deployment's runtime configuration;
- `secret()` names are resolved by the host on the node, from its protected
  store, never by the deploy tooling and never into the manifest;
- flags, settings and namespace limits change at run time without a release
  (§7).

The host enforces the resolved policy:

| Policy                                   | Enforced where                                                                                                                                                                | Default (namespace declared)                       | Changes               |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------- |
| `outbound`                               | before a fetch or socket leaves, before the gate (`CAPABILITY`, nothing sent)                                                                                                 | `any`                                              | release only          |
| `callers`                                | when a call reaches the owner; the host names the caller from the calling executor, the app process, a verified service signature or the ingress, never from application data | the app, the ingress, this deployment's namespaces | release only          |
| `services`, `databases`, `objectStores`  | when the cell uses one, and when the host hands it a database identity or object-store credentials at activation                                                              | none                                               | release only          |
| `limits.inFlight`                        | the host refuses calls past it (`OVERLOADED`)                                                                                                                                 | the host's 32                                      | release, or live (§7) |
| `limits.cpu`, `cpuThrottle`, `cpuEvictS` | spike 10's CPU rule, per cell                                                                                                                                                 | the host's                                         | release, or live      |
| `limits.cellsPerProcess`, `memoryMiB`    | a process takes no more cells past `cellsPerProcess`; the memory rule as in §7                                                                                                | the host's                                         | release, or live      |

A cell whose class names no namespace is unrestricted, as before.

## 5. `service()`: calls between deployments (built)

```ts
const billing = service('billing', { deployment: 'billing' });
await billing.cell<Billing.Account>('account').get('main').charge(id, 1); // a cell call
await billing.call({ cell: 'account', key: 'main' }, 'charge', [id, 1], {
  deadlineMs: 300,
});
await billing.fetch('https://billing.internal/ledger/charge', {
  method: 'POST',
  body,
}); // its app process
```

Cell's own transport-level primitive, like a Cloudflare service binding.
The host provides each of these:

| Concern              | How                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Routing              | the service directory names each deployment's nodes; the receiving node routes a cell call to its owner with celld's dispatch                                                              |
| Policy               | the caller's namespace must grant the service; the callee's must list `deployment:<caller>`                                                                                                |
| Gating               | the call is an output of the calling cell                                                                                                                                                  |
| Deadlines and cycles | the chain travels with the call; its stack names cells with their deployment                                                                                                               |
| Caller identity      | HMAC-SHA-256 over the deployment, target and chain with the environment's service key, verified by the receiving node, which names the caller itself (`x-cell-caller` for the app process) |

`@inkibra/router` builds typed contracts on top with a transport adapter, in
inKibra's layer. Cell never depends on the router:

```ts
// service-transport.ts (inKibra layer; spike 11's example, since removed)
export const createServiceTransport = (service: Service, logger: Logger) =>
  createFetchTransport({
    baseUrl: `https://${service.deployment}.internal`,
    fetch: (r) => service.fetch(r),
    logger,
    appName: `service-${service.name}`,
  });

const charge = createServiceTransport(billing, logger).createApiHandler(
  ledgerRoutes.charge,
);
const result = await charge.execute(
  { body: { id, amount }, files: undefined, pathParams: {}, pathQuery: {} },
  {},
);
```

`createServiceCellTransport(service, cell, key)` does the same for routes a
cell serves (a router backend in a cell, as ConstructCell serves its
routes), over `service.cell(...).get(key)`.

## 6. Releases: content-addressed, one head per environment (built)

```
bunx cell deploy --deployment D --env E (--entry resources.ts | --bundle FILE) [--wait] --store s3://bucket
bunx cell rollback --deployment D --env E [--from RELEASE] [--reason TEXT] [--wait] --store s3://bucket
bunx cell status --deployment D --env E --store s3://bucket
bunx cell log --deployment D --env E [--last N] --store s3://bucket
```

A release is a bundle plus a manifest. The bundle is stored once, under its
SHA-256. **Changing only an environment value and deploying again reuses
the stored bundle**: nothing is rebuilt or uploaded, only a new manifest and
release record are written. So a policy-only change is a cheap release, and
it still goes through:

- the same **validation** (every name a policy uses is declared; limits are
  positive; the config modules validate);
- the same **ledger** (one entry per release, saying whether the bundle
  was uploaded and which parts of the manifest changed).

Deploying the same code and environment again changes nothing. The release
store, in the environment's bucket:

```
deployments/<d>/bundles/<sha256>.js           content-addressed bundles (written once)
deployments/<d>/bundles/<sha256>.js.gz        the same, gzipped: the release record says `encoding: gzip`;
                                              the node decompresses and checks the script's SHA-256
deployments/<d>/releases/<release>.json       release records: bundle hash, manifest, who, when
deployments/<d>/envs/<env>/ledger/<n>.json    every change to the environment, in order
deployments/<d>/envs/<env>/state.json         the state after the newest entry: a cache
deployments/<d>/envs/<env>/health/<node>.json what each node has applied, and its per-release counts
```

A manifest:

```json
{
  "release": "7376e075…",
  "deployment": "web",
  "environment": "test",
  "cells": { "agent": { "namespace": "agents", "onDeploy": ["main"] } },
  "namespaces": {
    "agents": {
      "outbound": { "hosts": ["127.0.0.1:36939"] },
      "services": ["billing"],
      "databases": ["app"],
      "limits": { "inFlight": 64 }
    }
  },
  "services": { "billing": { "deployment": "billing" } },
  "databases": {
    "app": { "adapter": "postgres", "url": { "secret": "APP_DATABASE_URL" } }
  },
  "objectStores": {},
  "config": { "egress": { "hosts": ["127.0.0.1:36939"] } },
  "flags": { "fast-lane": { "default": false } },
  "settings": { "follow-up-hours": { "default": 24 } }
}
```

**The environment's ledger** (`cli/ledger.ts`; the design is
[`deployment-graph.md`](deployment-graph.md)) is the one thing nodes follow.
Its state names the **head**, the release every cell runs, the release
before it, and the values that change without a release (§7).

- **Code moves all at once.** A deploy makes its release the head with one
  ledger entry. There is no canary of code: new behaviour ships behind a
  flag and is rolled out by percentage (§7).
- **The only commit is creating `ledger/<n>` when it does not exist**
  (`If-None-Match: *` on S3, R2 and MinIO, a generation precondition on
  Cloud Storage, a lock file in a directory store). Two writers cannot both
  create it; the loser reads the environment again and decides again. A
  write that was retried after it landed finds its own operation id in the
  entry, so nothing is applied twice.
- **Each entry carries the state it leaves and the hash of the entry before
  it.** `state.json` is a cache of the newest. Every reader looks for the
  next entry and rolls forward, so a writer that died between the two
  objects loses nothing.
- **`rollback`** makes the release before the head the head again. With
  `--from RELEASE` it applies only while the head is still that release, so
  a rollback decided twice applies once. It moves the code only: flags and
  settings changed since stay.
- **`status`** shows the head, the entry each node has applied, the cells
  each node runs on each release, and the newest ledger entries. **`log`**
  prints the ledger.
- **`--wait`** returns once every serving node has applied the entry and
  moved its cells.

**A node** (`INKIBRA_CELL_RELEASES=s3://bucket/deployments/<d>`,
`INKIBRA_CELL_ENVIRONMENT=<env>`) reads the environment's state every
`INKIBRA_CELL_STATE_POLL_MS` (5 000). For a new head it fetches the bundle by
content address, checks its SHA-256, builds an executor host that enforces
its manifest, and then **switches each running cell in place**: the same
node, ownership epoch and database, only its executor replaced.

- The switch holds the cell's gate alone, so it waits for the calls and
  alarm firing in flight and holds new ones for the moment it takes.
- **A node switches a few cells at a time**
  (`INKIBRA_CELL_SWITCH_CONCURRENCY`, 4), never all of them together.
- A host that is no longer the head shuts down once its cells have left.
- `onDeploy` runs when a release becomes the head.
- The app process belongs to the node, not to a release: a deploy does not
  move it.
- The node writes what it has applied to `envs/<env>/health/<node>.json`
  at once, again when its last cell has moved, and its per-release counts
  (calls, errors by code, starts, alarms, cells and processes) every
  `INKIBRA_CELL_HEALTH_REPORT_S` (30).

Measured (`drills/releases.ts`, the archived results): three
nodes, 40 cells under traffic, the node polling every 500 ms.

- After a deploy, every answer came from the new release within 2 s, and
  every node had applied the entry and moved its cells within 1.1 s of the
  first check.
- A broken release (`hit` throws) was rolled back; no call failed 2 s
  later. A second rollback against the same release changed nothing.
- 160 switches, all succeeded. Every acknowledged write was read back.

Still configured per node: secrets (`INKIBRA_CELL_SECRETS_FILE`), the
service directory and key (`INKIBRA_CELL_SERVICES`,
`INKIBRA_CELL_SERVICE_KEY`) and the bindings file. Without
`INKIBRA_CELL_RELEASES` a node runs the bundle and manifest it was given
(`INKIBRA_CELL_BUNDLE`, `INKIBRA_CELL_MANIFEST`); with `INKIBRA_CELL_STATE`
(the same URL form) it still takes its flags, settings and limits from the
environment's state.

## 7. Changes without a release

Three tiers:

| Tier                 | What                                                                                         | How it changes                                                                                        | Why                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 1. Behaviour         | `flag()`s and typed `setting()`s                                                             | **instantly**: `bunx cell flags set`, `bunx cell settings set`                                        | code decides what they mean; values only choose among behaviours the release already has |
| 2. Operational knobs | a namespace's **limits only**: in-flight caps, CPU, memory, idle eviction, cells per process | **instantly, audited**: `bunx cell namespace set <ns> limits.memoryMiB=384`                           | they cannot widen what code may do                                                       |
| 3. Permissions       | outbound hosts, callers, services, databases, object stores                                  | **release only**: a deploy (§6), however small; there is no runtime override, and the CLI refuses one | they widen what code may do                                                              |

```ts
export const newPlanner = flag('new-planner', { default: false });
newPlanner.enabled(tenantId); // boolean
newPlanner.evaluate(tenantId); // { flag, enabled, version, reason }

export const trainerFollowUps = setting('trainer-follow-ups', {
  validate: validateTrainerFollowUps, // Typia, from a .schemas.ts file: { delayHours; latestLocalHour; content }
  schema: trainerFollowUpsSchema, // typia.json.schema<TrainerFollowUps, '3.1'>(), the same file
  default: { delayHours: 24, latestLocalHour: 20, content: 'Checking in…' },
});
trainerFollowUps.get(tenantId); // the value now (a rollout's, for subjects in it)
trainerFollowUps.evaluate(tenantId); // { setting, value, version, source }
```

```
bunx cell flags set new-planner --env production --rollout 25 [--target tenant-1] [--kill | --unkill]
bunx cell settings set trainer-follow-ups --env production delayHours=6 latestLocalHour=19 [--rollout 10]
bunx cell namespace set constructs --env production limits.memoryMiB=384 limits.inFlight=16
bunx cell live rollback --env production [--to N]
bunx cell status --env production
```

- **Flags.** A consistent percentage rollout: a subject (a cell, a tenant)
  is on when its hash bucket for the flag (0–100, the same everywhere) is
  below the rollout. Targets are always on. The kill switch wins over
  everything.
- **Settings.** A schema (a validator) and a default live in code; the value
  changes at runtime. A `--rollout` gives a new value to that share of
  subjects only, by the same hash.

**Guardrails**:

- **Validated against the code's schema.** `settings set` merges the given
  fields over the current value, then validates the result against the
  setting's JSON Schema, which the manifest records (Typia emits it from the
  setting's type, beside its validator). The CLI never runs release code
  (spike 12; it imported the release's bundle in spike 11). A value that
  does not validate is refused. A cell validates again
  on read and falls back to the default (`source: 'invalid-live-value'`).
  Flags and limits must be declared by the current release; limits are
  positive numbers.
- **Environment-scoped, versioned, audited.**
  - Every change is one ledger entry carrying the whole set of values as a
    new version, with who and when.
  - Two writers at once each get their own entry, and the second applies
    to the first's result: neither change is lost.
- **One-command rollback.** `live rollback` restores an earlier version as
  a new one, so the ledger stays honest.
- **Visible next to releases.** `status` shows the head, the values'
  version, and releases and live changes in one ledger.
- **Workflow replay.** A decision that must replay records what it used:
  `evaluate()` answers the value with the live version. Read it inside a
  workflow step, so the step's recorded result carries it and a replay
  reuses the recorded value, not the current one.
- **Cells read current values on their next call, with no restart.**
  - Each node follows the environment's state (§6) and pushes a new
    version to every process, so the next call sees it.
  - A namespace limit applies in the host at once (spike 12): `inFlight`
    and CPU to the next call; `cellsPerProcess` and `memoryMiB` to the next
    placement (a process takes no more cells past `cellsPerProcess`, or
    once its resident size passes three quarters of `memoryMiB`, and is
    killed past all of it). Idle eviction is celld's own and node-wide
    (`CELLD_IDLE_EVICT_S`); a per-namespace `idleEvictS` existed in spikes
    12 and 13 and was removed for it.
  - Measured: a flag change reached a cell's next call 348–396 ms after the
    CLI wrote it, a setting 474–491 ms, with the node polling every 500 ms.
- **Never secrets.** Values are stored in clear in the bucket and shown in
  `status`. Secrets are `secret()`, resolved by the host.

**Where the values live.** In the environment's state, in its bucket, with
the head. They share its scope (one deployment, one environment), its
readers (every node of the environment already reads that bucket) and its
ledger. A dedicated config service would add a dependency every node needs
at startup, for no gain at this scale. A node that cannot read the bucket
keeps the last values it has (the defaults at first).

## 8. Process model

Spikes 9–10's process model stands:

- many cells per executor process;
- processes sized by CPU as well as memory;
- idle eviction;
- per-cell limits;
- bytecode executors.

The per-cell knobs now come from the namespace (§4). The host-wide defaults
remain the policy's (`INKIBRA_CELL_<KNOB>`).

## 9. `database()`: host-pooled, gated (built, Postgres)

```ts
export const appDb = database('app', {
  adapter: 'postgres',
  url: secret('APP_DATABASE_URL'),
});
// in a cell whose namespace grants 'app':
const sql = new SQL({ ...appDb.options(), max: 2, idleTimeout: 5 }); // Bun's own driver
await sql`INSERT INTO orders (id) VALUES (${id})`;
```

The DAL chooses the driver: Bun's `SQL` here, unchanged.

- **The socket.** `options()` names the host's local socket for the cell's
  process (`/run/cell/db.sock`) and a per-activation identity. Bun's SQL
  driver connects over a Unix socket (`path`); spike 11 checked this first.
- **Pooling and credentials.** The host answers the client's startup
  itself, holds the credentials, and keeps a pool of authenticated server
  connections (SCRAM-SHA-256, MD5 or cleartext). A session holds one server
  connection while it is connected (session pooling); when it disconnects
  idle, the host resets it with `DISCARD ALL` and keeps it.
- **Gating.** Before each chunk the cell sends reaches the database, the
  host takes the cell's write position and waits for the output gate, as
  for a socket write.
- **Fencing.** Fencing a cell closes its sessions, and the database rolls
  back what they had open.
- **TLS to the server**, by the URL's `sslmode`
  ([`environments.md`](environments.md), "The database connection").
- **Not yet:** named prepared statements (pooling is per transaction, so a
  cell's statements are unnamed), MySQL and SQLite adapters, `CancelRequest`.

## 10. Other resources

| Resource                                         | Status                                                                                                                                                            | Notes                                                                                                                                                                                                                                                                               |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `objectStore(name, settings)`                    | built                                                                                                                                                             | S3 signing over the mediated fetch; settings and credentials resolved by the host per namespace grant (`client()`); the R2 binding is built on it                                                                                                                                   |
| `sendEmail`                                      | app code                                                                                                                                                          | a pluggable `MailProvider` (`{ send(message) → { messageId } }`) called with `fetch`, so each send is gated; the provider is not decided; inbound mail arrives through the provider's webhook at the app process. The Cloudflare `send_email` binding is an adapter over a provider |
| `flag()`, `setting()`                            | built                                                                                                                                                             | changes without a release (§7)                                                                                                                                                                                                                                                      |
| `secret(name)`                                   | built for databases and object stores                                                                                                                             | resolved by the host; never in the manifest or `env`. Secrets granted to cells by namespace (`ctx.secrets`) are not built                                                                                                                                                           |
| `workflow()`, `cron()`                           | **deferred; use `@inkibra/workflow`**                                                                                                                             | §13 example 3                                                                                                                                                                                                                                                                       |
| SQLite `database()` cell                         | deferred                                                                                                                                                          |                                                                                                                                                                                                                                                                                     |
| WebSocket hibernation and SSE replay             | **deferred: next**                                                                                                                                                | the cell owns behaviour, the host keeps the connection; frames wake the cell                                                                                                                                                                                                        |
| `kv()`                                           | deferred                                                                                                                                                          | celld's KV service cell, its JavaScript rewritten to this API                                                                                                                                                                                                                       |
| `queue()`                                        | deferred                                                                                                                                                          | celld's queue rules, consumers in the app process                                                                                                                                                                                                                                   |
| `container()`                                    | deferred                                                                                                                                                          | the workflow-operation container's replacement                                                                                                                                                                                                                                      |
| projections                                      | deferred                                                                                                                                                          | a change feed from cell revisions into shared Postgres: new work                                                                                                                                                                                                                    |
| checkpoints and copies                           | first version built (spike 12): `bunx cell export`, `checkpoint create`, `backup`, `import` into a separate environment that starts paused with effects off (§14) |                                                                                                                                                                                                                                                                                     |
| facets                                           | deferred                                                                                                                                                          | as designed                                                                                                                                                                                                                                                                         |
| cell storage: versions, migrations, housekeeping | built (`cell/storage.ts`, [`cell-migrations.md`](cell-migrations.md))                                                                                             | a graph of versions per environment; cells catch up when next used                                                                                                                                                                                                                  |

Suggested order after this spike:

1. WebSocket hibernation and SSE replay.
2. `kv()`.
3. `queue()`.
4. Releases and migrations (with retained code for open workflow runs).
5. Projections.
6. Checkpoints and copies.
7. `container()`, when the workflow-operation container's replacement is
   needed.

## 11. The Cloudflare adapter

Every Cloudflare API is built from a native piece:

| Cloudflare                                            | Native piece                                                                      |
| ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| `DurableObjectState`                                  | `ctx` (`durableObjectState(ctx, env)`)                                            |
| `state.storage.sql`, `transactionSync`, `transaction` | `ctx.sqlite` (`cellSqlStorage`), `ctx.transaction`                                |
| `state.storage.get/put/list/delete`                   | a table of the cell's database (`cloudflare_kv`), on `ctx.sqlite`                 |
| `setAlarm`/`getAlarm`/`deleteAlarm`, `alarm()`        | the named alarm `durable-object` and the cell's `alarm` handler                   |
| `env.NS.idFromName(n).get().fetch()`                  | a cell handle (`handleOver`) carrying `fetch`                                     |
| `env.LOADER`                                          | `ctx.loader` (`vm` by default; `"isolation": "thread"` on the binding)            |
| R2                                                    | `objectStoreClient`                                                               |
| `send_email`                                          | a `MailProvider`                                                                  |
| `cloudflare:sockets` `connect()`                      | the native `connect()`                                                            |
| `env`                                                 | `createBindings(ctx.env, ctx)`: `$binding` specs in configuration become bindings |

A Durable Object class becomes a native cell with
`durableObjectCell(id, (state, env) => new Class(state, env))`.
ConstructCell runs that way, unchanged (spike results).

## 12. v0.5 → now

| Area                   | v0.5                                          | Now                                                                                                                                                                                 |
| ---------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary API            | `cell(ctx => methods)`                        | the same, with lifecycle handlers out of the RPC surface and the errors typed (`$try`)                                                                                              |
| Storage                | `ctx.sqlite`; write grouping undecided        | `ctx.sqlite` and `ctx.transaction`; the DAL over them (`cellSqlStorage`)                                                                                                            |
| Outputs                | gate on fetch, RPC, responses, frames         | plus raw sockets and host-pooled database connections; outbound hosts by namespace                                                                                                  |
| Alarms                 | `ctx.alarm.set(timestamp)`, one per cell      | named and transactional, several per cell, plus `onDeploy`                                                                                                                          |
| `workflow()`, `cron()` | resources of Cell                             | deferred; `@inkibra/workflow` on named alarms                                                                                                                                       |
| `database()`           | a SQLite database cell                        | a host-pooled, gated connection for a Bun-native driver; the SQLite cell deferred                                                                                                   |
| `postgres()`           | a resource                                    | folded into `database()`                                                                                                                                                            |
| Dynamic code           | `node:vm` in the cell                         | `ctx.loader`, `vm` or `thread`, capabilities passed explicitly                                                                                                                      |
| Process model          | one process per cell, pooling later           | many cells per process, CPU-sized, idle eviction, per-cell limits, bytecode (spikes 9–10); knobs in namespace policy                                                                |
| `namespace()`          | declared in app code, compiled to permissions | the same, resolved from the deploy-time environment (typed, validated config modules) into the manifest; limits overridable live                                                    |
| Releases               | a pointer, a rollout controller               | content-addressed: a policy-only change reuses the bundle; one head per environment and a ledger of every change; code moves at once and behaviour by flags (`deployment-graph.md`) |
| Flags                  | `flag()` with percentage rollout              | built, with targets and a kill switch; plus typed `setting()`s; both changed live, validated, versioned, audited, rolled back                                                       |
| `service()`            | typed service binding                         | Cell's transport primitive; `@inkibra/router` builds contracts over it                                                                                                              |
| Email                  | `sendEmail()` helper                          | a provider adapter in app code; inbound through the provider's webhook                                                                                                              |
| Cloudflare APIs        | to be removed over time                       | kept, as an adapter over native pieces                                                                                                                                              |

## 13. Examples

**1. A counter:** §1.

**2. A ConstructCell-shaped cell.** Native: private SQLite through the DAL,
an impulse driven by a named alarm, model calls through `fetch`, mail
through a provider, a script through the loader.

```ts
export const constructs = cell(
  async (ctx) => {
    const driver = DurableSqliteDriver.fromStorage(cellSqlStorage(ctx), logger);
    await initializeConstructStorage(logger, driver);
    return {
      async ingest(perception: Perception) {
        await ctx.transaction(async () => {
          await admit(driver, perception);
          ctx.alarms.set('impulse', Date.now()); // with the admission, or not at all
        });
        return { admitted: true };
      },
      async alarm(info) {
        if (info.name === 'impulse')
          await runImpulse(driver, {
            model: (body) => fetch(MODEL_URL, { method: 'POST', body }), // gated
            mail: (message) => mailProvider.send(message), // gated
            script: (code) =>
              ctx.loader
                .load({ modules: code, main: 'main.js' })
                .call('run', []),
          });
      },
    };
  },
  { id: 'constructs', namespace: agents },
);
```

The real ConstructCell runs today through the Cloudflare adapter, unchanged
(`recordless.web-cells/entrypoints/construct.cell.ts`).

**3. A workflow host on named alarms** (inKibra layer,
spike 11's `workflow-host.ts`, since removed: no inKibra package hosts
`@inkibra/workflow` on Cell's alarms yet):

```ts
export const workflows = workflowHost('workflows', logger, {
  definitions,
  schedules,
});
// = cell(async (ctx) => {
//     const driver = DurableSqliteDriver.fromStorage(cellSqlStorage(ctx), logger);
//     const alarms = cellAlarmRegistry(ctx);              // @inkibra/cell's registry over ctx.alarms
//     const runtime = await createWorkflowCellRuntime({ context: { address, database: driver, alarms: alarms.registry }, logger, definitions, schedules });
//     return { invoke: (i) => runtime.invoke(i), alarm: (info) => alarms.dispatch(info), onDeploy: () => undefined };
//   }, { id: 'workflows', onDeploy: { keys: ['main'] } });
```

**4. A namespace from the deploy-time environment:** §4 (`constructs`,
from `CONSTRUCTS_MEMORY_MIB` and `CONSTRUCTS_OUTBOUND`, Typia-validated),
and §1 (`egress`, one value per environment). The `preview` manifest's
outbound hosts are `[]` with no code change.

**6. A behaviour change without a release:** §7 (`trainer-follow-ups`).

**5. A router transport over `service()`:** §5.

## 14. Checkpoints and copies (spike 12, first version)

```
bunx cell export <scope> --nodes A,B,C --out cell.sqlite
bunx cell checkpoint create --deployment D --env E --nodes A,B,C [--cells-store URL] --store s3://bucket
bunx cell checkpoint list --deployment D --store s3://bucket
bunx cell backup --deployment D --checkpoint ID --to s3://other-bucket --store s3://bucket
bunx cell import --deployment D --checkpoint ID --env dev-copy [--from URL] [--effects-allow host:port,...] --store s3://bucket
bunx cell env set --deployment D --env dev-copy [--paused false] [--effects on] [--effects-allow host:port,...] --store s3://bucket
```

- **Export.** A node answers `/cell-export/<scope>` on its internal
  listener with the cell's database as one SQLite file. The node running
  the cell sends the exact epoch it has published; any other node sends
  the cell's newest replica from the bucket. Dormant cells are not woken.
- **A checkpoint** is every cell of the deployment exported, each at its own
  durable moment within the checkpoint's window, under
  `deployments/<d>/checkpoints/<id>/`, with a manifest naming the release
  and each cell's epoch, size and SHA-256. Cells share no clock: a
  checkpoint is not a cross-cell snapshot, which Durable Objects do not
  offer either.
- **A backup** copies a checkpoint, with the release record and bundle it
  names, to another store, checking every file's hash.
- **An import** makes a separate environment from a checkpoint, with one
  ledger entry. Its head is the checkpoint's release, and it starts
  **paused** (every
  alarm held, unconsumed) with **effects off** (no fetch, socket, service
  call or database leaves a cell, except to `effectsAllow`). Its nodes
  (`INKIBRA_CELL_SEED_CHECKPOINT=<id>`) seed each cell the first time they
  start it with nothing restored: the node reads the copy and sends its
  tables to the cell's own executor (`__import`), one transaction through
  the cell's own connection, so the replica captures it like any write.
  FTS5 tables arrive with their index as it was. celld's alarm rows are
  left out; the cell's named alarms arm them again.
- **The runtime's methods** (`__alarm`, `__deploy`, `__import`) are refused
  to every caller but the runtime (spike 11 left them reachable by any
  caller allowed to call the cell).
