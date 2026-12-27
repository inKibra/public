# Environments and previews on a shared celld

inKibra/core#1483. Built on [`deployment-graph.md`](deployment-graph.md).
The first part is built and drilled on a local fleet; ["Built so far"](#built-so-far)
says which part, and what differs from the design below.

## Goal

One fleet hosts many environments. A preview is a CLI command: no machine
definition, no DNS record, no edge change.

- A node serves every environment the fleet lists. Environments never share
  a process, a cell or a secret.
- A request's hostname picks its environment.
- A preview is a lazy fork of a named checkpoint of another environment,
  with effects off, and it costs almost nothing when idle.

## Today (from the code)

|                                           | Today                                                                                                                                      | File                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| What a node follows                       | one deployment and one environment (`INKIBRA_CELL_RELEASES`, `INKIBRA_CELL_ENVIRONMENT`)                                                   | `bun_engine.rs` (`ReleaseSource`)             |
| Releases                                  | a pointer with a stable release and a canary; a host per release, started with a template and two warm processes when the pointer names it | `bun_engine.rs`, `executor/src/host.rs`       |
| Cell identity                             | `cell/key` becomes the scope `cell:key`; celld allows `[A-Za-z0-9_.:$-]`, up to 255 bytes                                                  | `bun_engine.rs`, `logic/cell.rs`              |
| App process                               | one per node, from a fixed entry; not part of a release                                                                                    | `bun_engine.rs`                               |
| Secrets                                   | node-wide: one plaintext map, held by the host                                                                                             | `executor/src/host.rs`, `manifest.rs`         |
| Copies                                    | a checkpoint exports every cell; a node seeds each never-stored cell from it, after the cell's code has started                            | `cli/checkpoint.ts`, `bun_engine.rs` (`seed`) |
| Deleting a cell                           | celld has no cell deletion; only a cell's owner can delete safely                                                                          | `cell_cli.rs`                                 |
| Effects, pausing, limits, flags, settings | per environment                                                                                                                            | `cli/`                                        |

## The design

### Names and ids

- **Fleet:** one celld cluster and celld's own records, under
  `fleets/<fleet>/`. Shared by every environment on it.
- **Deployment:** an application, `deployments/<d>/`.
- **Environment:** it has a **name** and an **id**.
  - The name (`pr-123`) is what people type and what its hostname uses.
  - The id is unique to one creation of the environment. By default it is
    the name plus a time-based hash (`pr-123-20261111-k3f9`); a developer
    may supply one.
  - **An id is never accepted twice.** Creating `pr-123` again gives a new
    id, so the same name and URL with empty data. Nothing left over from an
    earlier id can be picked up.
  - The id names the environment's records, `deployments/<d>/envs/<id>/`,
    and is part of every cell's scope.

Names: lowercase letters, digits and single hyphens, starting and ending
with a letter or digit. `<name>--<d>` must fit a 63-character DNS label.

### Cell identity includes the environment

A cell's scope becomes `<cell>:<d>$<env-id>$<key>`: the environment is the
start of the key. The host builds it. App code still
names cells `cell/key`, sees its own key without the environment, and can
never name another environment's. celld treats keys as opaque, so
ownership, replication and handoff are unchanged.

**The engine refuses to start any cell of an environment it doesn't list as
active:** on a request, an alarm, or a call from another cell.

### Processes

- **An executor host per (deployment, environment, release),** with that
  environment's secrets, config, database grants and limits. A process
  never holds two environments' cells.
- **A host starts with its first cell,** not when the release is named. An
  environment that isn't marked `protected` keeps no warm processes.
- **One app process per environment,** started on its first request and
  stopped when idle. It is replaced when the head changes.
- **A node caps the environments it runs at once.** Past the cap, the least
  recently used unprotected environment's processes stop. Its cells are
  evicted as idle cells are.
- **Each environment is applied by its own task,** so one environment's
  slow or failing load doesn't delay another's deploy, rollback or
  deletion.
- Catching up runs in the storage runner (`cell-migrations.md`), so an
  environment needs a host only for its head.

### Routing by hostname

- **The fleet has a routing domain**, set in its configuration
  (`inkibra.dev` is the example used here). Every environment gets
  `<name>--<d>.<routing-domain>`.
- **The routing domain is for routing, not for sites.** Its operator lists
  it on the Public Suffix List, as `workers.dev` and `pages.dev` are, so
  browsers treat each hostname under it as a separate site. Until that
  listing reaches browsers, apps must not set cookies for the routing
  domain itself.
- **A real site uses its own domain.** `cell env domain add app.example.com
--env production` adds the hostname to the routing table, registers it
  with the edge through the edge adapter, and prints the CNAME for its
  owner to create.
- **An environment can turn its routing-domain hostname off,** so a site
  isn't served from two origins.

**The fleet's routing table,** `routing/<fleet>/routes.json`:

```json
{
  "generation": 42,
  "environments": [
    {
      "deployment": "constructs",
      "name": "dev",
      "id": "dev-20261101-a1b2",
      "hostnames": ["dev--constructs.inkibra.dev", "app.example.com"],
      "state": "active"
    },
    {
      "deployment": "constructs",
      "name": "pr-123",
      "id": "pr-123-20261111-k3f9",
      "hostnames": ["pr-123--constructs.inkibra.dev"],
      "state": "active"
    },
    {
      "deployment": "constructs",
      "name": "pr-98",
      "id": "pr-98-20261102-9x0q",
      "state": "deleted"
    }
  ]
}
```

It is written only by the CLI, with a conditional write on `generation`.

- **Every node reads the generation every 30 s,** and fetches the table
  only if it changed. The request path never reads the bucket.
- **Each node reports the generation it holds,** in `/healthz` and its
  lease record.
- **The node's entry point** reads `Host`, finds the environment, and
  proxies to its app process, starting it if needed. An unknown, stopped or
  deleted host gets `404` with `Retry-After: 30`.
- **The edge** needs one wildcard record for the routing domain and one
  rule sending every hostname to the nodes. Nothing changes per
  environment.
- **A request's scheme is the edge's to say.** The node's entry point
  speaks plain HTTP, so an app's request names `http:` unless the node is
  told the proxy in front of it sets `X-Forwarded-Proto` on every request,
  replacing a client's own (`INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO=1`).
  Every fleet node is told so at boot: its app listener admits only the
  fleet's own network, so a request from outside came through the fleet's
  ingress (a Cloudflare Tunnel, or an operator's load balancer). An ingress
  that passes a client's header through lets the client name its own
  scheme. Then a Worker's `request.url` names
  `https:` for a request made over TLS, as on Workers, which a Worker that
  checks its request's origin relies on (GitSpace's MCP endpoint). The
  node tells the app process with a header of its own (`x-cell-scheme`),
  which the Worker never sees and a client cannot send. Only the scheme is
  taken: the host stays the request's `Host`, since Cloudflare passes a
  client's `X-Forwarded-Host` through
  (`drills/request-scheme.ts`).

A call between cells carries its environment and resolves within it. A
`service()` call to another deployment resolves to that deployment's
environment of the same name, or fails.

### Lifecycle

```
cell env create pr-123 --deployment constructs --fork dev@<checkpoint> [--id ID]
cell deploy --deployment constructs --env pr-123
cell env stop pr-123        processes stop; data and URL kept
cell env start pr-123
cell env delete pr-123 --yes
cell env restore pr-123@<id>
```

| You want                                | You do                             | What happens                          |
| --------------------------------------- | ---------------------------------- | ------------------------------------- |
| A fresh environment under the same name | delete, then create                | a new id: the same URL, empty data    |
| To keep an environment for later        | stop it                            | its processes stop and its data stays |
| To undo a delete                        | restore it within the grace period | the id becomes active again           |

**`env create`:**

1. Start the environment's ledger (a `fork` entry, or an empty one), with
   effects off and its quota.
2. Add it to the routing table.
3. Wait until every node reports that generation, then print the URL.

**`env delete`:**

1. Record `delete` in the ledger and mark the id `deleted` in the routing
   table. Nodes stop routing it, refuse to start its cells, and stop its
   processes.
2. Its data is kept for a grace period (7 days by default), during which
   `env restore` brings it back.
3. Then the nodes purge it. **Each cell is deleted by the node that owns
   it,** under celld's fencing, after its rows have left the shared
   replication log. A CLI process doesn't delete cell storage.
4. The `deleted` entry stays in the routing table. An id is never reused.

Every step is recorded, so anyone can resume a deletion that was
interrupted. A node that is unreachable can't hold the cells' leases, so it
can't serve them.

Deleting requires `--yes`. A `protected` environment refuses it without
`--force`.

**Who may do this:** anyone who can write the bucket. Every action is a
ledger entry naming who did it.

### Lazy fork

A `fork` entry names a source environment and one of its checkpoints. When
a cell of the fork starts for the first time, the node seeds it from the
checkpoint's copy of the same `cell:key`.

- **Seeding happens before any code runs.** The checkpoint's file becomes
  the cell's database, ledger included, so the cell is at the checkpoint's
  storage version.
- **The checkpoint's manifest says which cells it holds.** A cell that
  isn't listed starts empty. A read that fails is an error and is retried;
  it is never taken for "not in the checkpoint".
- **"Never stored" is decided by the cell's ledger,** whose first row is
  written with the seed or with `create`.
- Only cells that are used are copied. The source is never written.
- The fork starts with the source's graph as of the fork, so its cells have
  a path. The checkpoint counts toward what the source must retain.

### Isolation

| Concern          | Mechanism                                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data             | the scope's environment id                                                                                                                                     |
| Processes        | executor hosts and the app process per environment                                                                                                             |
| Secrets          | a sealed set per environment, each value bound to that environment (`deployment-graph.md`). A new environment has none until they are set or copied in by name |
| Outbound effects | per environment, as today; **off by default** for a new environment                                                                                            |
| Databases        | per-environment grants; a preview has none unless granted                                                                                                      |
| Capacity         | an environment quota: active cells, CPU share, storage, and write rate                                                                                         |

### What stays shared

celld's own machinery: leases, replication, the node log, the move budget.
A preview's writes go through the same replication log as every other
environment's, which is why its quota limits its write rate. An environment
that must not be affected belongs on its own fleet.

### Debugging

```
cell dev debug --deployment D --fleet F --env E --store URL [--for 2h] [--port 6499]
  worker  (cell-corp-p5hl)  ws://127.0.0.1:6499/
  objects (cell-corp-p5hl)  ws://127.0.0.1:6500/
  objects (cell-corp-fr3b)  ws://127.0.0.1:6501/
```

A debugger (VS Code's Bun extension, `"request": "attach"` with the `url`;
debug.bun.sh) attaches to an environment's processes on the fleet: its
Worker's app process on each node and its Durable Objects' executors.

- **A session is a ledger entry.** `cell dev debug` writes the environment's
  `debug` switch, `{ until, tokenSha256, by }`, with a random token it keeps
  (`cli/live.ts`, `openDebugSession`). Ctrl-C ends it with another entry; at
  `until` (2 hours by default, at most 8) it ends on its own. Only an
  unprotected environment has one: whoever may release to it may debug it.
- **The node runs the head on a debugging host while it lasts**: the same
  release under the key `<release>@debug`, so its cells move to it and back
  as on a release switch, and `onDeploy` does not run again. That host's
  processes start with Bun's inspector on `inspect.sock` in their own socket
  directory (`BUN_INSPECT=ws+unix:///run/cell/inspect.sock`), on their own
  rather than forked from the template, and its delivery deadline, the wait
  for durability and the stall limit last until the session ends: a pause at
  a breakpoint fails nothing. Other environments on the same nodes are as
  they were.
- **The way in is a node's public listener**, on any hostname it serves:
  `GET /_cell/debug/<deployment>/<environment>/targets` lists the processes
  with an inspector on every node, and
  `/_cell/debug/<deployment>/<environment>/<node>/<app|exec>/<n>` is a
  WebSocket to one of them. Both need `Authorization: Bearer <token>`; anything
  else is 401. A node passes a connection to a process on another node to that
  node's internal listener (`/peer/debug/...`), signed as a peer.
- **What a pause still meets**: an edge in front of the fleet ends a request
  it has waited on too long (Cloudflare: 100 s), and a caller's own timeout
  is its own. The fleet does not give up on it.

`drills/debug.ts` runs it on two local nodes: a Worker and a Durable Object on
the other node held 95 s at breakpoints, read, stepped and answered; a wrong
token, a protected environment and another environment refused or untouched;
the inspectors gone when the session ends.

## Cutover

The single-environment settings (`INKIBRA_CELL_RELEASES`,
`INKIBRA_CELL_ENVIRONMENT`, `INKIBRA_CELL_APP_ENTRY`,
`INKIBRA_CELL_SEED_CHECKPOINT`, `INKIBRA_CELL_SECRETS_FILE`) and the release
pointer's canary are replaced by the routing table and each environment's
state: no aliases.

## Tests

- **Local fleet:**
  - two environments on the same nodes, with the same `cell/key`, hold
    separate data and never share a process;
  - routing by hostname; an unknown host gets `404`;
  - `env create` waits for every node;
  - a preview forks on first use, before any code runs; its source is
    unchanged; a failed checkpoint read is retried and never yields an
    empty cell;
  - delete then create under the same name: a new id, no old data, even
    with an alarm due on a deleted cell and a node partitioned during the
    delete;
  - restore within the grace period;
  - a preview can't open a secret sealed for another environment;
  - the cap on running environments stops the least recently used.
- **A hosted fleet:** a shared environment and two previews under traffic,
  a runtime roll, and a preview's quota holding while the shared
  environment stays healthy.

## Built so far

Drilled on three local nodes over one bucket: `drills/environments.ts`
(the archived results: two environments of one deployment on
the same nodes, each on its own release) and `drills/fork.ts`
(the archived results: a preview forked from a checkpoint).

**The fleet and its routing table** (`cli/environments.ts`).
`routing/<fleet>/routes.json` lists every environment: deployment, name, id,
hostnames, and `active`, `stopped` or `deleted`. It is written with a
condition on its version. A node reads it every 30 s
(`INKIBRA_CELL_ROUTES_POLL_MS`) and writes the generation it holds to
`routing/<fleet>/nodes/<node>.json`. (Not `fleets/`: celld's own records for
a fleet are often under `fleets/<name>/` of the same bucket.)

```sh
bunx cell fleet init --fleet dev --routing-domain example.dev --store URL
bunx cell env create pr-123 --deployment web --fleet dev --store URL   # waits for every node
bunx cell deploy --bundle cells.js --app app.js --deployment web --fleet dev --env pr-123 --store URL
bunx cell env stop|start pr-123 ...      bunx cell env delete pr-123 --yes ...
bunx cell env restore pr-123-20261111-0p4t ...      bunx cell env list --fleet dev --store URL
```

With `--fleet`, every command's `--env` is the environment's name; its
records are under its id (`deployments/<d>/envs/<id>/`). A new environment
has effects off unless `--effects on`.

**A node of a fleet** (`INKIBRA_CELL_FLEET=s3://bucket`,
`INKIBRA_CELL_FLEET_NAME`, `INKIBRA_CELL_APP_LISTEN`) starts with no
environment and runs each one the table lists as active: its own watcher of
the environment's state, its own release hosts (so its own executor
processes), its own app process. A node without `INKIBRA_CELL_FLEET` runs
one environment as before (`INKIBRA_CELL_RELEASES`,
`INKIBRA_CELL_ENVIRONMENT`), by the same code with an empty key prefix.

**Keys.** A host knows its environment's prefix. It adds it to every call
that leaves one of its processes (a cell's or the app's) and takes it off
the key a cell is told it has.

**The app** is part of the release (`cell deploy --app`, stored by content
address beside the bundle). The node's public port routes by the request's
`Host` to the environment's app process, which starts on the first request
and is replaced when the head moves. An unknown hostname gets `404` with
`Retry-After: 30`.

**Refusal.** A cell whose key names no active environment is refused before
anything is claimed or restored for it: a request, a due alarm, a wake hint
from the bucket scan. (A cell refused for its storage, as in
[`cell-migrations.md`](cell-migrations.md), is now refused at the same
point. Before, each try claimed the cell anew, ten ownership writes a
second for a cell with a due alarm.)

A caller is told why: `NO_ENVIRONMENT` for a cell whose environment the
fleet does not run, `MIGRATION_REQUIRED` (with the reason) for one whose
storage is behind.

**Stop and delete.** The node stops the environment's running cells through
celld, as evictions (writes flushed, alarms kept), then ends its processes.
An alarm that comes due meanwhile is not run. The stop does not wait for
an alarm that is about to fire: this needed one change to celld's core,
which otherwise keeps a cell with an alarm in the next hour resident
(`UPSTREAM.md`).

**Measured on the local fleet** (routes read every second there, not every
30 s): `env create` returned in about 1 s; stopping an environment with 14
running cells took 0.7 s; a deleted environment's cell with an alarm due was
stopped in 0.5 s, its alarm did not run for the 20 s it was deleted, and it
ran 1.5 s after the restore, on the cell's second ownership epoch.

**Lazy fork.** `cell checkpoint create --fleet F --env main` copies that
environment's cells only. `cell env create pr-9 --fork main@<checkpoint>`
makes an environment whose head is the checkpoint's release, with the
source's storage graph, effects off and alarms held (`paused`; `cell env
set --paused false` lets them fire).

When a node starts a cell of the fork that has never been stored (celld
restored nothing for it), it reads the checkpoint's manifest (once per
environment) and, if the cell is listed, its copy, checked against the
manifest's hash. The copy's tables go to the cell's executor as a file in
the cell's directory; the executor writes them in one transaction through
the cell's own connection before anything else, so celld replicates the
seed like any write. Then:

- a cell type without declared storage starts its code on the seeded data;
- a copy with a storage version is seeded in a catch-up process (no
  application code), moved to the fork's head there, and then started.

So a release with a migration, deployed to the preview only, runs that
migration on each copied cell as the cell is first used. In the drill, 20
entries written on storage v1 in `main` were read in the preview on v2
with the new column filled, and `main` stayed on v1.

A manifest or copy that cannot be read, or does not match its hash, fails
the cell's start; the next start reads it again. (The drill overwrote a
copy: 19 starts failed with "does not match its manifest", and the cell
started with its 5 entries once the copy was put back.) After the preview
was stopped and started, its cells had the copy, the preview's own writes
and the migrated schema, and nothing was seeded a second time. Seeding a
60 KiB cell took about 50 ms.

`cell import` (a separate environment on its own nodes,
`INKIBRA_CELL_SEED_CHECKPOINT`) seeds the same way now.

Differences from the design above: "never stored" is celld's "nothing to
restore", not the cell's ledger. The fork takes the source's storage graph
as it is when the fork is made, not as it was at the checkpoint. The fork
runs the checkpoint's release as it was built for the source (its
configuration resolved for the source's name) until its first deploy.

**Secrets per environment** (`cli/secrets.ts`, `crates/celld/secrets.rs`;
drilled by `drills/secrets.ts`, the archived results). `cell fleet
init --key-out FILE` makes the fleet's key pair: the public key goes in
the bucket, the private key in a file the operator gives the nodes
(`INKIBRA_CELL_FLEET_KEY_FILE`). `cell secrets set NAME=VALUE --env E`
seals each value to the public key, bound to the deployment, the
environment's id and the name, writes the environment's next secret set
(immutable, by its hash) and a ledger entry naming it. A node opens the set
the state names and swaps it in for the environment's hosts.

On a fleet, an environment's hosts get nothing from the node's own
`INKIBRA_CELL_SECRETS_FILE` or `INKIBRA_CELL_ENV_FILE`: only its own set.
In the drill a second environment on the same nodes could not use the
first's object-store credentials; the first's sealed set, written into the
second's state, opened nothing ("sealed for another environment"); a
rotation reached every node in about half a second with no release; and no
object in the bucket or event line held a value.

`cell secrets copy NAME --from ENV` makes a name a **reference** to
another environment's secret (of another deployment with
`--from-deployment`). Nothing is copied: the node opens the source's value,
as the source's, and follows the source when it rotates (250 ms in the
drill). The reference is an entry in the target's ledger. The last command
wins: `secrets set` replaces a reference with the environment's own value,
and `secrets copy` replaces an own value with a reference. Anyone who can
write the bucket can add a reference, as they can deploy.

Not built: rotation for a running cell's object-store credentials (a cell
keeps the ones it started with; database pools are rebuilt).

**Services between deployments** (`drills/services.ts`,
the archived results). On a fleet, `service()` to another
deployment stays on the fleet: a cell call goes through celld's dispatch to
the target environment's cell, and a fetch to the target environment's app
on the same node. The receiver sees the caller as `deployment:<name>`,
named by the node, and its namespace's `callers` decide as before.

Which environment of the other deployment a call reaches is the calling
environment's to say, never the calling code's:

- by default, the one of the same name (`web/pr-12` calls `billing/pr-12`);
- `cell services bind billing --to main --env pr-12` names another;
- with neither, the call fails and says how to bind one.

A deployment on another fleet is reached as before (the node's service
directory and key, `/svc/`).

**Secrets as values, and the app's env.** A namespace's `secrets: [...]`
puts those secrets in its cells' `ctx.env`, by name; `app({ secrets,
databases, objectStores })` gives the app process the same, read with
`appEnv()`. Values are the environment's own. The host sends the app its env
before the application is imported and again when the secrets change; a
cell gets the values current when it starts.

**Workers** (`cloudflare/worker.ts`; `drills/workers.ts`,
the archived results). A Cloudflare Worker runs as a deployment's
app process. One bundle is the deployment's cells and its app (`cell deploy
--worker FILE`), and declares what the Worker binds to:

```ts
import module, { Counter } from './shop.worker'; // the Worker, as written for Cloudflare

database('app', { adapter: 'postgres', url: secret('DATABASE_URL') });
worker(module, {
  bindings: {
    COUNTER: { $binding: 'durable-object-namespace', cell: 'counter' },
    APP_DB: { $binding: 'database', database: 'app' },
    BILLING: { $binding: 'service', service: 'billing' },
  },
  secrets: ['API_TOKEN'],
  durableObjects: {
    counter: { class: Counter, options: { namespace: counters } },
  },
});
```

- **`fetch(request, env, ctx)`** is served in the app process. `env` is the
  configuration and declared secrets with the bindings over them, built
  once and kept until the secrets change. `ctx.waitUntil` work is finished
  before the process leaves.
- **A service binding** is a `service()`: another Worker is another
  deployment on the fleet, and the calling environment picks which of its
  environments it reaches. The callee's request has the URL the caller
  named.
- **A Durable Object class** is hosted as a cell. A namespace binding with
  `service` reaches another Worker's class (`script_name` on Workers). An
  object's name is any string: one that is not a cell key as it stands is
  carried encoded, and `state.id.name` is the name.
- **Bodies stream, as on Workers**, both ways on every hop: a client's
  request and the response to it, a service binding's (the node passes
  the parts to the other app as they come), a Durable Object's (a body
  still being written after 5 ms is carried under a handle and pulled or
  pushed in parts by calls, `cloudflare/streamed-body.ts`), a static
  asset's and a container port's response. An event stream from an object
  arrives event by event. The workers drill's checks 18–22, the assets
  drill's check 6 and the containers drill's check 2 time where the parts
  land.
- **A Worker's `Response`** keeps a `FormData` or `Blob` body's content
  type whichever of `.body` and `.headers` is read first, as on Workers
  (Bun's loses it when `.body` is read first; FLUX.2's multipart input
  reads both).
- **A database binding** is Bun's `SQL`, handed over already connected to
  the node's database socket. The node holds the password and the real
  connections and pools them per transaction; the Worker's process keeps
  one client, each cell its own. A cell's writes to the database wait for
  its own writes to be durable; the app process has nothing to wait for.

In the drill, a request for the front door's hostname went front Worker,
service binding, shop Worker, Durable Object and back, from every node. A
read through the Worker's database binding took 1.3 ms at the median, 1.7
ms through the front door as well (Postgres on the same machine). The
database's password was in no process's environment and no stored object.

**WebSockets** (`cloudflare/websockets.ts`; the same drill). A Durable
Object accepts a client's WebSocket as on Cloudflare (`new
WebSocketPair()`, `state.acceptWebSocket(server, tags)`, a `101` with the
client end, `webSocketMessage` and `webSocketClose`, `getWebSockets(tag)`,
`serializeAttachment`). Who holds what:

- **The client's connection** is held by the Worker's app process on the
  node the client reached. It is never in the cell.
- **The cell** keeps the socket's handle, tags and attachment in its own
  database. The handle names the node that holds the connection.
- **A client's frame** is a call to the cell, in the order the client sent
  them. It starts the cell if it was asleep.
- **A frame the cell sends** is an output: the gate releases it once the
  cell's writes before it are durable, in order, and it goes to the node
  the handle names (over the internal listener when that is another node).

So an object can sleep with its sockets open, and can move to another
node without its clients noticing. In the drill, three clients connected
through three different nodes (one through another Worker's namespace
binding) shared a room held by one object; the object was put to sleep and
the next frame started a new instance that still listed all three; a
close reached the others; 20 frames arrived once each, in order.

What to know:

- An environment does not rest while its app process holds a socket. A
  release replaces the app process, and a node that is replaced takes its
  app process with it: the client reconnects.
- A frame whose handler writes takes as long as making that write durable
  (about half a second in the drill, which waits for the bucket).
- An attachment is JSON. `setWebSocketAutoResponse` does nothing. A socket
  accepted with `ws.accept()` (no hibernation) lives in the cell's memory:
  if the cell restarts, the client is closed. The node that holds the
  connection asks the cell after such a socket every 10 s and closes the
  client when the cell no longer has it, so a client that only listens
  is told within about 20 s of its cell's node dying (19.5 s in the front
  door drill). A hibernatable socket is not asked after: its cell may
  sleep.
- **The other way round:** when a cell's frame cannot be given to the
  socket's holder (that node is gone), the cell is told its client left
  (`webSocketClose`, or the socket's `close` event, code 1006). It learns
  this only when it next sends.
- **A Worker's own handler may keep a socket** (`pair[1].accept()` in
  `fetch`, no Durable Object): the app process holds the connection as
  that object, and it lasts as long as the process (a release, or the
  node, ends it). A media Worker's dictation socket has this shape.
  `drills/websockets.ts` check 7: such a socket greets, answers text and
  bytes and closes; another is carried to a peer and back until the peer
  leaves.
- A cell can reach `/cell-ws-out` on any node's internal listener with a
  handle; handles are unguessable, and the listener is the fleet's own.
- An upgrade forwarded through a _service binding_ to another Worker is
  not supported (a service fetch is a request and a response); a namespace
  binding to that Worker's object is.

**The Cloudflare bridge** (`cloudflare/bridge/`; `drills/bridge.ts`).
Some things only Cloudflare delivers: mail for a domain it routes, mail
sent as a domain set up with it, and the events on its Queues. The bridge
is one small Worker in a Cloudflare account (5 KiB, no state, nothing of
the application in it) that carries those to and from a fleet:

| Direction | On Cloudflare                                                                           | On the fleet                                                                                                              |
| --------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Mail out  | the bridge sends with its own `send_email` binding and answers what Cloudflare answered | the node posts a Worker's message to the bridge: a mail provider of the fleet's (`{ kind: 'bridge', url, secret }`)       |
| Mail in   | Email Routing hands a message to the bridge's `email()`                                 | the Worker's own `email()` handler runs on it; a rejection or a forward it decides is carried out by the bridge           |
| Queues    | the bridge consumes a Queue (Email Sending's delivery events, or any other)             | the Worker's own `queue()` handler runs on each batch; each message is acknowledged or retried as it decided              |

`worker(module, { bridge: { secret: 'BRIDGE_SECRET' } })` turns the fleet
side on. A Worker written for Cloudflare keeps its `email()` and `queue()`
handlers and its `env.EMAIL.send()` calls as they are.

- **Each side takes requests only from the other.** Every request either
  way carries an HMAC of its time, method, path and body under a secret
  both hold; one older than five minutes is refused.
- **Setup.** `cell bridge init --fleet-url URL --out DIR [--queue NAME]`
  makes that secret, seals it into the environment (which checks what the
  bridge delivers in), and writes what `wrangler deploy` needs (the bundle,
  the configuration, the secret for `wrangler secret put`). Mail out is the
  fleet's: the bridge is one of its mail providers (`{ kind: 'bridge',
  url, secret }`, `cell capabilities set`), and the node signs with the
  secret it holds. Deploying the Worker and pointing Email Routing
  and Email Sending at it happen in the Cloudflare account, with its own
  credentials: the command prints those steps and does none of them.
- **Cloudflare is optional.** A fleet without a bridge has no mail and no
  Cloudflare Queues, and nothing else changes.

In the drill the bridge runs in workerd (Miniflare) with the bindings it
has on Cloudflare, and a Worker with a mailbox (a Durable Object) runs on
a fleet of three nodes. A structured message with an attachment and a raw
message both reach Cloudflare's binding as sent, and the mailbox has the
id it answered; a sender Cloudflare does not allow is refused and the
mailbox is told why. Inbound mail is in the mailbox; a rejection and a
forward are carried out. Seven queue messages are recorded, one of them
on its second delivery. Unsigned and wrongly signed requests are refused
on both sides.

What to know:

- Mail out has run against Cloudflare: inKibra's mail bridges
  (deployments/01-inkibra-cell, "Mail") send Zerbly mail with attachments
  for environments on the corp fleet. Mail in and queues have run only in
  the drill (Miniflare's email trigger and queues are local).
- A bridge without `FLEET_URL` only sends mail.
- Delivery is at least once on every leg. A mailbox that sends, then
  moves to another node before recording the answer, sends again: the
  bridge has no memory of what it sent. Inbound mail and queue messages
  the fleet did not answer for are left with Cloudflare, to come again.
- A message's size is Cloudflare's limit (25 MiB); the drill's are small.
- `message.reply()` is not available through the bridge: send a message.
- An earlier version consumed a Cloudflare Queue from a cell, over the
  Queue's HTTP pull API. It was never run against Cloudflare, and the
  bridge replaces it.

**Durable Objects as Cloudflare has them** (`cloudflare/workers.ts`,
`rpc.ts`, `rpc-carriers.ts`, `do-sql.ts`, `storage.ts`, `websockets.ts`;
`bun drills/do-conformance.ts`). Cloudflare's documentation is the spec,
and Cloudflare itself the judge: the conformance drill deploys one Worker
(`drills/fixtures/do-conformance/`) to Cloudflare as `cell-conf-do`, runs
eighteen checks against it, records the reports
(`fixtures/do-conformance/cloudflare.json`), deletes it, and runs the same
Worker on a Cell node and compares (`--only a,b` runs some). All eighteen
report the same.

- **RPC.** A stub's members other than `fetch`, `id` and `name` are RPC
  methods (`env.NS.getByName(n).method(args)`), and `await stub.prop`
  reads an accessor. Values are copied as Workers copies them: structured
  clone, plus `ReadableStream` (streamed both ways, over the
  streamed-body calls), `Request`, `Response` and `Headers`; a function or
  an `RpcTarget` in a result is a stub that calls back into the object
  until the result is disposed (`rpcTarget`, `rpcDispose`); passed as an
  argument, the callee's stub calls back into the caller (below). Only prototype
  methods and accessors are reachable (`The RPC receiver does not
implement the method "x".`), an exception keeps its built-in class, name
  and message, a class instance that is not an `RpcTarget` is refused with
  a `DataCloneError` `DOMException`, and an object result has
  `Symbol.dispose`.
- **`ctx.exports`** (on `DurableObjectState` and a Worker's `ctx`):
  `worker(module, { exports })` with the module's namespace registers each
  `WorkerEntrypoint` class as a loopback binding
  (`ctx.exports.Name({ props })`, a fresh instance per call, its values
  copied as RPC copies them) and each hosted Durable Object class as its
  namespace. A loopback stub names itself to the node
  (`Symbol.for('inkibra-cell.loopback')`: `{ export, props }`).
- **Ids** are Workers' shape: 64 hex digits, the first 16 naming the
  namespace, so `idFromString` refuses another namespace's id with
  Cloudflare's message. `newUniqueId()` keys its object by the id
  (`u.<hex>`). A named object's id reaches it through the deployment's
  `durable-object-ids` cell, which each named object writes its id to
  when it runs; an id no object has run under is refused (on Cloudflare it
  would make a new object without a name). A class without `fetch`
  answers its stub's `fetch` with Workers' `Handler does not export a
fetch() function.`
- **SQL storage** runs every statement of an `exec` (bun:sqlite prepares
  only the first), refuses `BEGIN`, `SAVEPOINT` and the rest with
  Workers' message, checks the number of bindings, and words SQLite's
  errors as Workers does (`… at offset 0: SQLITE_ERROR`, `(extended:
SQLITE_CONSTRAINT_UNIQUE)`). `transaction(txn => …)` gives the storage
  API as `txn`, with `rollback()`.
- **WebSockets**: `setWebSocketAutoResponse` answers a hibernatable
  socket's matching message without the handler (the cell answers it:
  set it in the constructor, it is not kept while the object sleeps),
  `getWebSocketAutoResponseTimestamp`; attachments are structured clones,
  at most 16,384 bytes serialized; a dropped connection (1006) is not
  clean.
- **Calls back along a chain.** A Durable Object may call itself through
  its own stub, or be called back by an object it called (A -> B -> A), as
  on Workers: the Workers engine's cells interleave their events, so a
  call waiting at its I/O lets the new one run (`executor/src/host.rs`;
  do-conformance `reentry`, recorded on Cloudflare). GitSpace's project
  object runs its queued operations this way. A cell that runs one event
  at a time (`INKIBRA_CELL_INTERLEAVE=0`) still refuses the cycle
  (`CallCycleError`), since it would wait on itself.
- **Request signals** (`enable_request_signal`,
  `request_signal_passthrough`): a client going away aborts the Worker's
  `request.signal`, and a request passed to a stub carries its signal: its
  abort fails the fetch and aborts the object's `request.signal`.
- **Functions and `RpcTarget`s as arguments** (do-conformance
  `callbacks`): the callee gets a stub that calls back into the caller,
  where the target stays. Each call that passes targets opens a callback
  session on the object; the object's stub queues a call there, the caller
  takes it (`rpcCallbacks`, a long poll it holds while the session lives),
  runs it and answers (`rpcAnswer`); a callback's own arguments and answer
  travel as RPC values (streams, stubs). As on Workers, a stub received as
  an argument is disposed when the call returns (`RPC stub used after
being disposed.`) unless the callee `dup()`ed it; the target's disposer
  runs on the caller once the object let go of every handle, and the
  caller's poll ends with the session. A stub passed on to another object
  stays the caller's own. `ctx.exports` loopback entrypoints follow the
  same lifetimes in process. A cell that runs one event at a time
  (`INKIBRA_CELL_INTERLEAVE=0`) cannot be called back while its call waits.
- **Stub lifetimes and pipelining** (`pipelining`): every stub of a
  function or `RpcTarget` has `dup()`, each handle disposed on its own; a
  Durable Object stub has no disposer, as on Workers. A call's promise is a
  real promise whose members reach into the result
  (`await stub.counter(5).add(2)`, `await stub.make().prop`).
- **Streams both ways** (`streams`): a `ReadableStream` is streamed as a
  body; a `WritableStream` (argument or result) is written through a stub
  of its writer, and its close and abort reach the original.
- **`ctx.abort(reason)`** (`lifecycle`): the call that aborted fails with
  `Error(reason)`, the caller's stub stays broken with it, and a new stub
  reaches the object started afresh (in-memory state gone, storage kept).
  A call that arrives while the old executor goes is not run there: its
  caller sends it again. `storage.sync()` resolves once writes are
  durable, and an alarm that throws is retried with `retryCount` 1,
  `isRetry` true (both recorded on Cloudflare).
- **Workers globals** (`globals`): `FixedLengthStream` and
  `IdentityTransformStream` with Workers' errors, and the Cache API
  (`caches.default`, `caches.open`; `cloudflare/cache.ts`): kept in memory
  per process (an app process, a cell), up to 64 MiB, least recently used
  first, with Workers' rules for what is kept (GET only, no `no-store`,
  `private` or bare `Set-Cookie`; 206 and `Vary: *` refused) and for how
  long (`s-maxage`, `max-age`, `Expires`). On Workers the cache is a data
  center's, shared by its isolates; here a process's own, so a put in one
  process is a miss in another (a miss is always allowed).
- **RPC through a service binding** (`service`; a second Worker,
  `fixtures/do-conformance/svc.ts`, recorded on Cloudflare as
  `cell-conf-do-svc`): every member of a service binding but `fetch` is an
  RPC method of the other Worker's default `WorkerEntrypoint`, or of the
  binding's named `entrypoint` (`cloudflare/service-rpc.ts`). A top-level
  call opens one service fetch to the other deployment's app process and
  keeps it as a duplex channel (the request body carries the caller's
  frames, the response body the callee's), over which the same calls run as
  to a Durable Object's cell: so a result's stub, a stream it returns and a
  function it calls back all reach the same process, as the callee's
  execution context on Workers lasts until the caller lets go. The caller
  ends the channel once the call has answered and nothing it handed out is
  held; the callee then disposes of what it kept. Only a request the node
  marks as another deployment's service call opens a channel. A default
  export that is a `WorkerEntrypoint` class serves `fetch` with a fresh
  instance, as on Workers.
- Also known, not in the drill: `jurisdiction()` is the namespace itself;
  `aiGatewayLogId` and tracing spans are absent.

**Mail in without Cloudflare** (`cloudflare/bridge/ses.ts`,
`cloudflare/mail/inbound.ts`, `aws/ses-inbound.ts`; `bun test
cloudflare/mail`). Two more ways for a message to reach the Worker's own
`email()` handler, which stays as it is written for Cloudflare:

| From       | How                                                                                                                              | Turned on by                                                                                                                                  |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Amazon SES | a receipt rule stores the message in S3 and calls a Lambda, which posts it to the Worker, signed as the Cloudflare bridge signs  | `bridge: { secret: 'BRIDGE_SECRET' }`, and `sesInboundBridge` (Pulumi) or `cell bridge ses init` and `deploy`                                 |
| Resend     | its `email.received` webhook reaches the Worker itself (`/__cell/inbound/resend`), which fetches the message from Resend's API    | `inbound: { resend: { webhookSecret: 'RESEND_WEBHOOK_SECRET', apiKey: 'RESEND_API_KEY', domain: 'inbox.example.com' } }`, names of its secrets |

`bridge` and `inbound` are `worker()`'s options, and an uploaded Worker's
profile's. The secrets are the Worker's own (`secret_text`).

- **What the Worker is not given.** SES and Resend accept a message and
  report what they found. As Email Routing does, the adapters refuse one
  with neither SPF nor DKIM, or one that fails DMARC where its From domain's
  policy is `quarantine` or `reject` (SES names the policy; for Resend's it is
  looked up in DNS), and through SES one with a virus or spam. The sender is not
  told, nor when `setReject()` is called: the provider has taken the message.
  It is logged with its id, and stays in the bucket (7 days) or in Resend.
- **Who a message is from.** The first `Authentication-Results` line is the
  receiving server's (`amazonses.com`, or `resend.com`, which the adapter
  writes from Resend's results); any below it came with the message, and its
  sender can write anything there. The receipt rule needs scanning on
  (`scanEnabled`): without it there are no results, and the Lambda fails.
- **Who it is for.** SES names the envelope's recipients. Resend names the
  message's headers', so only addresses at `domain` count, and a message
  sent to one in Bcc may name none.
- **At least once.** A message can come again: Resend repeats a webhook that
  was not answered with a 2xx, Lambda tries three times, and a signed request
  is good for five minutes. A handler that must act once keeps the
  `Message-ID`s it has seen.
- **What the fleet did not take.** A message SES has accepted is tried for a
  few minutes, then its event goes to the `undelivered` queue, for as long as
  its MIME is kept. To deliver one again:
  `aws lambda invoke --function-name F --invocation-type Event --payload "$(jq -c .requestPayload record.json)" --cli-binary-format raw-in-base64-out /dev/null`,
  `record.json` being the message's body.
- **`forward()`** through SES sends from `forwardFrom`, with the author in
  Reply-To: SES sends only from identities of the account's. A failure is
  logged. Through Resend it throws.
- **Limits.** A webhook of 1 MiB, a message of 40 MiB (SES's own): more is
  not read. `manageRuleSet: true` replaces the account's active receipt rule
  set; an account that already receives mail gives `false`.
- Not verified here against SES, Lambda or Resend: the tests have stand-ins.

**Mail out** (`cloudflare/email.ts`, `mail/`; `bun test cloudflare/mail`;
`bun drills/mail-record.ts`). The `send_email` binding checks a message as
Cloudflare's Email Service does, in its order and with its words, then
hands it to the node, which sends it with one of the fleet's mail
providers (its capabilities: "The node's capabilities", below):

```jsonc
{ "$binding": "send-email" }                               // the fleet's default provider
{ "$binding": "send-email", "provider": "bridge-staging" } // the fleet's provider of that name
```

The binding carries the provider's name and Wrangler's restrictions,
never its settings or credentials; one that does is refused. The fleet
declares the providers, and the node holds their credentials:

```jsonc
"mail": {
  "providers": {
    "ses": { "kind": "ses", "region": "us-east-1", "accessKeyId": "SES_KEY", "secretAccessKey": "SES_SECRET" },
    "smtp": { "kind": "smtp", "host": "smtp.example.com", "port": 587, "security": "starttls", "username": "SMTP_USER", "password": "SMTP_PASSWORD" },
    "resend": { "kind": "resend", "key": "RESEND_KEY" },
    "bridge-staging": { "kind": "bridge", "url": "https://cell-mail-bridge-staging.example.com", "secret": "MAIL_BRIDGE_STAGING" }
  },
  "default": "ses"
}
```

- **Cloudflare's checks, recorded.** `drills/mail-record.ts` deploys
  `cell-conf-mail` with four bindings (none, `allowed_sender_addresses`,
  `allowed_destination_addresses`, `destination_address`) and records how
  Cloudflare refuses 28 messages (none is delivered: each fails before a
  message leaves). Cell's binding refuses the 20 that are the binding's to
  refuse with the same class, message and `code`; the other 8 Cloudflare
  refused for its account's own reasons (an unverified recipient, a domain
  not onboarded), which on Cell are the provider's. The order: the
  argument's shape (`TypeError`s, workerd's words), the addresses
  (`E_VALIDATION_ERROR`), the sender (`E_SENDER_NOT_VERIFIED`, `email from
X not allowed`), each recipient (`E_RECIPIENT_NOT_ALLOWED`), the limits
  (50 recipients, 32 attachments), the custom headers (Email Service's
  allowlist and `X-` headers), the content. A raw `EmailMessage` with an
  empty recipient goes to `destination_address`, and needs `From` and
  `Message-ID` (`E_FIELD_MISSING`). Wrangler's restrictions are kept when
  the deployment gives the binding (`fromWrangler`).
- **Providers.** SES (API v2, SigV4): every message as MIME
  (`Content.Raw`), Bcc only in the envelope. SMTP: TLS, STARTTLS or plain,
  AUTH PLAIN or LOGIN, each recipient, dot-stuffed data, over the cell's
  `connect()`. Resend: its fields; a raw message is read into them (text,
  HTML, attachments). Each provider's refusals are Email Service's codes
  (SES's `MessageRejected` is `E_DELIVERY_FAILED`, an SMTP 550 to `RCPT`
  is `E_RECIPIENT_NOT_ALLOWED`, ...). The tests send the same structured
  message (named addresses, cc, bcc, reply-to, custom headers, a PDF and
  an inline image), the same raw message and the same refused sender
  through each, against stand-ins for SES's and Resend's APIs and a local
  SMTP server.
- Not verified against SES or Resend themselves (no credentials yet), nor
  STARTTLS against a real server. The node reaches the provider: it need
  not be among the Worker's `outbound` hosts.
- Differences: the message id is the provider's (SES's, Resend's, the
  Message-ID an SMTP message carries), not Cloudflare's; a message without
  `text` or `html` is refused (`E_VALIDATION_ERROR`) where Cloudflare's
  order of that check is unrecorded.

**AI** (`cloudflare/ai/`; `bun test cloudflare/ai`; `bun
drills/ai-record.ts`). `env.AI` is Cloudflare's `Ai` binding over the
fleet's AI. An app binds it by name, as on Cloudflare (`{ "$binding":
"ai" }`; Wrangler's `"ai": { "binding": "AI" }` is read from the file);
the node runs the fleet's catalog of providers with the credentials it
holds, and the binding reaches it through the node (`ai/node.ts`; a
WebSocket run is a connection to the node, which holds the provider's
socket and relays). A binding that carries providers or credentials is
refused. The fleet's catalog (its capabilities' `ai`):

```jsonc
"ai": {
  "providers": {
    "cloudflare": { "kind": "cloudflare", "accountId": "…", "token": "CF_AI_TOKEN" },
    "aws": { "kind": "aws", "region": "us-east-1", "accessKeyId": "AWS_AI_KEY", "secretAccessKey": "AWS_AI_SECRET" },
    "deepgram": { "kind": "deepgram", "key": "DEEPGRAM_KEY" },
    "exa": { "kind": "exa", "key": "EXA_KEY" },
    "typesafe": { "kind": "typesafe", "key": "TYPESAFE_KEY" }
  },
  "models": {
    "amazon.nova-lite-v1:0": { "provider": "aws", "task": "Text Generation" },
    "polly/generative": { "provider": "aws", "task": "Text-to-Speech" },
    "transcribe/streaming": { "provider": "aws", "task": "Automatic Speech Recognition" },
    "@cf/deepgram/aura-2-en": { "provider": "deepgram", "task": "Text-to-Speech", "model": "aura-2-en" }
  },
  "toMarkdown": "aws",
  "websearch": "exa"
}
```

Configuring the providers (their fields, credentials and permissions,
alias rows, verifying) is in [ai-providers.md](ai-providers.md).

- **`run(model, inputs, options)`.** A model the catalog names runs on its
  provider, for its task; any other id goes to the Cloudflare provider if
  the fleet has one (`@cf/…`, `typesafe/jev`), and with none it is
  Workers AI's `5007: No such model <id> or task` (an
  `InferenceUpstreamError` named `AiError`). Every provider answers the
  model's raw response: `returnRawResponse` hands it over, a `websocket`
  run answers its 101, and otherwise a JSON answer is the object and audio
  or an event stream is a `ReadableStream`, as Workers AI's binding
  answers. `signal`, `extraHeaders`, `gateway` (the Cloudflare provider
  through AI Gateway) and multipart inputs (FLUX.2) are carried.
- **`models(params)`** lists what the catalog offers in Workers AI's shape
  and task names and ids (`ai/tasks.ts`, recorded), filtered by `task`,
  `search` and `author`; with the Cloudflare provider, Cloudflare's own
  catalog follows the catalog's rows.
- **`toMarkdown`** (both forms, `transform`, `supported`) and
  **`websearch`** (the request `agents/websearch` makes; the gateway's
  answer and failure shapes) run on the provider the configuration names.
- **Providers.** Workers AI over REST (`/ai/run`, Nova-3's stream as a
  WebSocket, `/ai/models/search`, `/ai/tomarkdown`, `/ai/websearch`). AWS:
  Bedrock's Converse as a chat completion and its event stream as Workers
  AI's (`data:` lines, `[DONE]`); decisions (Clef's `state` and typed
  `questions`) on a Bedrock model, answered in Clef's shape (`noul`,
  `choice` with `probabilities` and `confidence`, `score` with its
  `legend`); Nova Canvas as `{ image }`, from JSON or FLUX.2's multipart;
  Polly as Aura-2 (`text`, `speaker`, `encoding`); Transcribe's streaming
  API behind a socket that speaks Nova-3's protocol (binary linear16
  frames, `Finalize`, `CloseStream`; `Results` and `Metadata` back);
  Textract's DetectDocumentText for `toMarkdown`, laid out as Workers AI
  lays it out (`## Contents`, `### Page N`), HTML converted here. Deepgram
  (Nova-3 batch and streaming, Aura-2), Exa (websearch), TypeSafe (Jev,
  wrapped as Workers AI wraps it). AWS signing and the event-stream codec
  are `ai/aws.ts` (SigV4 checked against AWS's test suite).
- **Text embeddings** ([embeddings.md](embeddings.md)). The node's own
  models (`@inkibra/encoders/…`, provider `encoders`) are embedded on the
  node by `cell-embedd`, in Workers AI's input and answer; Cloudflare's
  embedding models go to its REST API unchanged; Bedrock's Titan and
  Cohere Embed answer the same shape. `ai/catalog.embeddings.test.ts` holds them to
  Cloudflare's published schemas for bge: 14 tests.
- **Recorded shapes.** `drills/ai-record.ts` deploys `cell-conf-ai` with an
  `ai` binding, runs each task GitSpace uses (Aura-2 raw and plain,
  Whisper, FLUX.1 and FLUX.2 multipart, Clef, Clef-flash, Jev, text
  generation whole and streamed, `toMarkdown` of HTML and a PDF,
  `supported`, `models`, `websearch` with and without a provider, a bad
  gateway, an unknown model, bad input, and a Nova-3 stream of recorded
  speech), writes `drills/fixtures/ai/cloudflare.json` and deletes the
  Worker. `ai/binding.test.ts` holds each provider, behind a stand-in for
  its API, to those shapes, each call through the node's helper as an app
  makes it: 23 tests.
- **On a node** (`bun drills/ai-mail.ts`): a Worker that binds `AI` and
  `EMAIL` by name, with no secret and no outbound host, on a fleet whose
  capabilities are a stand-in for Workers AI's REST API (replaying the
  recorded answers) and an SMTP server on the machine. From
  the Worker's handler and from a Durable Object: Aura-2 raw, Whisper, a
  Nova-3 WebSocket, `toMarkdown`, `websearch`, `models()`, an unknown
  model, a message with an attachment and a Bcc (in the envelope only,
  AUTH with the secret), and a refused sender (nothing sent): 19 of 19.
- **Not verified against the providers themselves** until the fleet has
  credentials: Workers AI's REST API (the token needs Workers AI and AI
  Gateway permissions), AWS (Bedrock, Polly, Transcribe, Textract),
  Deepgram, Exa and TypeSafe. TypeSafe's own envelope is taken to be the
  System One result Workers AI wraps.
- **Decisions and differences.** The node reaches the providers, as
  Cloudflare does: they need not be among a Worker's `outbound` hosts.
  `gateway()`,
  `aiSearch()` and `autorag()` are refused with a message that says so.
  A native provider's answers have Workers AI's shape, not its values
  (token counts, ids, a decision's probabilities are the provider's own).
  Transcribe takes linear16 only and has nothing to flush on `Finalize`.
  Textract reads single-page PDFs and images synchronously; a
  multi-page PDF needs its asynchronous API (not built) and is a
  conversion `error`. `queueRequest` (batch) is not provided.

**The node's capabilities** (`cloudflare/capabilities/`, `cli/capabilities.ts`;
`bun test cloudflare`). Credentials belong to the node, never to an app.
What Cloudflare provides a Worker with credentials of its own (Workers AI,
Email Service), a fleet provides the same way: it declares its
capabilities once, and an app binds them by name.

```jsonc
// cell capabilities set --fleet F --file capabilities.json --secrets values.json --store URL
{
  "ai": { "providers": { "cloudflare": { "kind": "cloudflare", "accountId": "…", "token": "CF_AI_TOKEN" } } },
  "mail": { "providers": { "ses": { "kind": "ses", "region": "us-east-1", "accessKeyId": "SES_KEY", "secretAccessKey": "SES_SECRET" } } }
}
```

- **The credentials are the nodes'.** A provider names each credential;
  `cell capabilities set` seals each value to the fleet's key, bound to the
  fleet (`$capabilities`, the fleet's name, its name), into
  `routing/<fleet>/capabilities.json`, beside the routing table. A value
  must be given for every name, or the document is refused; `capabilities
  show` lists the names, never a value. inKibra's fleets declare theirs in
  their stack (deployments/01-inkibra-cell: `ai`, and each tier's mail
  bridge as `bridge-<tier>`).
- **The node runs them.** Its capabilities helper
  (`cloudflare/capabilities/helper.ts`), one process per node, started with
  the first request and gone when idle, is given the document with each
  credential opened, on its stdin (in no file and no environment), and
  started again when the document changes (read at most every 15 s). An
  app's `ai` and `send_email` bindings reach it through the node
  (`nodeFetch('ai' | 'mail')`, and for a WebSocket run a connection the
  node makes, from a cell or an app process alike).
- **An app holds none of it.** Its bindings carry names only, its
  environment no credential of a capability, and its `outbound` hosts
  need not name a provider. A binding that carries a provider's settings
  or keys is refused, with where they belong (`cloudflare/bindings.test.ts`).
- **Object stores** keep theirs as #1599 made them: a store's keys are
  secrets of the environment that only the node reads (no process is
  given them), and a `gs://` store is reached with the node's own
  identity, with no keys at all.

**Images** (`images/`, `cloudflare/images.ts`; `bun images/drill.ts`).
Cloudflare's Images binding is part of the node: `{ $binding: 'images' }`
in a Worker's bindings, and nothing to deploy. A Worker's
`env.IMAGES.input(...).transform(...).draw(...).output(...)` and
`info(...)` are unchanged.

- **The work is done by the node's image helper**, one process per node,
  started by the first request any of its environments makes and gone
  after five idle minutes. A large decode is in no cell's and no Worker's
  memory. One helper serves every environment on the node: a fleet is one
  owner's.
- **The engine** is libvips (sharp). HEIC and HEIF are decoded first by
  libheif in WebAssembly: sharp's prebuilt libvips reads their metadata and
  cannot decode HEVC (checked: it fails on the repository's HEIC fixture).
- **A request to it is not an output.** It stays on the node, so it does
  not wait at the output gate.
- **The libvips version is the node runtime's.** A roll to a new runtime
  can change what an image comes out as.

What it carries out: `info`; `transform` with `width`, `height`, `fit`
(`scale-down`, `contain`, `cover`, `crop`, `pad`, `squeeze`), `gravity`
(a side, `center`, `auto`, `entropy`), `background`, `rotate`, `flip`,
`blur`, `sharpen`, `brightness`, `contrast`, `saturation`; `draw` with a
position, `opacity`, `repeat` and a composite mode; `output` to JPEG, PNG,
GIF, WebP, AVIF or raw pixels, with `quality` and `background`. Inputs:
JPEG, PNG, GIF, WebP, AVIF, TIFF, SVG, HEIC.

What it refuses, as an `ImagesError`, rather than skip: `border`, `trim`,
`segment`, `gamma`, `gravity: 'face'` or a point, `repeat: 'x' | 'y'`,
`text()`, hosted images.

In the drill, on three nodes, a Worker converts the repository's HEIC
fixture to JPEG through the binding on every node, and from a Durable
Object; a cover resize and a draw give the sizes and pixels asked for; an
unsupported option and bytes that are not an image reach the Worker as
`ImagesError` with their codes; each node has one helper, started by its
first request. A 12-megapixel JPEG (3.6 MiB) is resized to 1600 wide in 128 ms
at the median, through the binding.

What to know:

- It has not been compared with Cloudflare's output. Sizes and formats
  follow Cloudflare's documented meaning; pixels will differ (`blur` is a
  radius there and a sigma here: half of it), and the refusal code for an
  unsupported option (9400) is the helper's own.
- An animation stays one through at most one transform, to GIF or WebP;
  with a draw or a second step its first frame is used.
- The HEIC fixture is 32 by 24: how long libheif in WebAssembly takes on a
  phone's photograph, and how much memory, is not measured.
- A request is at most 64 MiB, and its images reach the helper as base64
  through the node.

**Containers** (`executor/container.ts`, `crates/celld/container.rs`;
`bun drills/containers.ts`). A cell type may declare a container: each cell
of the type can run one, on the node that owns the cell, and reach its
ports. It is Cloudflare's `ctx.container`, on celld's own container engine
(Docker's API; Podman serves the same).

```ts
cell(
  (ctx) => ({
    async run() {
      if (!ctx.container.running)
        ctx.container.start({ env: { MODE: 'batch' } });
      return (
        await ctx.container.getTcpPort(8080).fetch('http://tool/work')
      ).json();
    },
  }),
  {
    id: 'tool',
    container: { image: './tool/Dockerfile', instanceType: 'basic' },
  },
);
```

A Durable Object has it as `state.container`, and Cloudflare's own
`Container` class (`@cloudflare/containers`) runs on it unchanged.

- **The image** is a Dockerfile's path or an image reference. `cell deploy`
  builds or pulls it, saves it by its image ID (a tar that sets no name),
  names it `celld-image:<its config digest>` and puts it in the fleet's
  bucket (`--cells-store`, `--cells-prefix`); a node loads it from there
  the first time it is needed. A node never talks to a registry. A
  release names nothing else (no registry reference, no other tag).
- **Lifetime.** The container belongs to the cell on the node that owns
  it. It stays while the cell sleeps, under an inactivity timeout (ten
  seconds after the cell's idle eviction unless the object sets one with
  `setInactivityTimeout()`, as Cloudflare stops it shortly after its
  Durable Object goes inactive), and the cell finds it running when it
  wakes. A cell that moves to another node starts a new one, and the old
  node's is destroyed; its disk is temporary, as on Cloudflare. An
  environment that is stopped or deleted takes its containers with it.
- **Outputs.** Starting, stopping and signalling a container, and every
  request to one of its ports, wait at the output gate, in the order the
  cell made them: a container is never told of a write that was not kept.
  The node carries a request to the port; the cell has no network of its
  own.
- **Isolation.** A container has no capabilities, a process ceiling, and
  its instance type's CPU and memory. celld fences the container bridges:
  a container may reach the Internet (when started with `enableInternet`)
  and nothing of the node or its network (its own public addresses
  included). The operator's `CELLD_CONTAINER_RUNTIME` is every
  container's; without one, a type can name an OCI runtime (`runtime:
'runsc'` for gVisor), and a type that names another than the operator's
  is refused. The fence runs in the node's own image: one the node builds
  from Alpine pinned by digest (with `nftables`), used by the ID its build
  answers, or one `CELLD_FENCE_IMAGE` pins by digest; never a release's,
  since it runs with the host's network and `NET_ADMIN`, and a node whose
  fence fails starts no container and loads no release's image. An image
  tar from the bucket is checked before it is loaded: every path canonical
  and once (PAX and GNU long names read as Docker reads them), one image,
  no name anywhere (`manifest.json`, `repositories`, `index.json`), its
  config hashing to the digest, and every runnable manifest it holds
  having that config. It is loaded untagged; the node tags it only once
  the ID the engine reports is one the tar answers for, and containers
  start by that ID. The egress proxy and
  resolver have limits: 256 connections per container and 4096 per node, 8
  intercepted requests in flight per container (each body up to 64 MiB,
  the response too, held until written; a container that reads nothing of
  a response for 30 s loses the connection), 512 MiB of intercepted bodies
  on the node, a request head within 10 s (a kept-alive connection's next
  one too) and a TLS handshake within 10 s, 200 DNS queries per container
  per second and 256 in flight; DNS answers over TCP too. One tenant (a
  deployment) holds at most a quarter of the node's connections, DNS
  queries and body bytes. A bridged WebSocket holds a connection's share
  and one of its container's 32 bridges for its life, carries messages up
  to Cloudflare's 32 MiB (a larger one closes it with 1009, "Message is too
  large"), is pinged every 30 s and closed after 90 s without a frame, and
  queues 8 of the cell's frames (its sends wait up to 30 s for room). IPv6
  is off in containers under the default runtime.
- **Sockets and WebSockets to a port.** `getTcpPort(port).connect()` is a
  raw socket (the `cloudflare:sockets` shape), one of the cell's sockets:
  the node dials the container, opening it and every write wait at the
  output gate. In a Durable Object, `getTcpPort(port).fetch()` with
  `Upgrade: websocket` answers 101 with `response.webSocket`, as on
  Cloudflare (the adapter's WebSocket client over that socket); a native
  cell uses `connect()`.
- **Outbound interception** (`crates/celld/container_egress.rs`), as
  Cloudflare's: `interceptOutboundHttp(addr, fetcher)` (a hostname, a
  `*` glob, an address, `address:port` or a CIDR; port 80 unless named),
  `interceptAllOutboundHttp(fetcher)` (`0.0.0.0/0` and `::/0` on port 80)
  and `interceptOutboundHttps(addr, fetcher)` (port 443 unless named).
  Before or after `start()`; until the container stops; the same target
  again replaces its `Fetcher`; the first registered match wins, so a
  hostname registered before the catch-all keeps its requests; 128 entries
  (a hostname costs two, an address or CIDR one), and Cloudflare's error
  past them. Without the Internet, an intercepted name resolves to a
  placeholder (every name does under `*`, the catch-all, or a `/0` target)
  and every other lookup times out. For HTTPS the node writes its CA to
  Cloudflare's path, `/etc/cloudflare/certs/cloudflare-containers-ca.crt`,
  and the container must trust it, as on Cloudflare.

  How: on a node that reaches its bridges, the fence redirects every TCP
  connection a container opens to the node's proxy on the bridge's
  gateway, and every DNS query to the node's resolver there (each
  container's `resolv.conf` names its gateway). Each node has its own two
  bridges (`celldo<hash>`, `celldi<hash>`, from its name), so nodes that
  share an engine bind their own gateways. The proxy knows the container
  by its address and the destination by the connection's NAT record;
  where an intercept could apply it reads the request's `Host` or the TLS
  server name; a match serves the connection as HTTP (over TLS with a leaf
  the node's CA signs) and hands each request to the owning cell as the
  runtime's `__container_outbound`, which runs the `Fetcher`. Any other
  connection passes to its destination when the container has the
  Internet and the destination is public, and is closed otherwise; the
  offline bridge forwards nothing. The table lives on the node and names
  each `Fetcher`: a loopback export (`ctx.exports.Name({ props })`, the
  `@cloudflare/containers` `ContainerProxy`) or a service binding by name,
  so it answers after the cell's eviction (the request wakes the cell);
  any other object by number, for the activation that registered it.
  `worker(module, { exports: { ContainerProxy } })` gives a Worker its
  `ctx.exports`, so the class's `outboundByHost`, `outbound`,
  `outboundHandlers`, `allowedHosts` and `deniedHosts` run unchanged.

- **Packs** (`crates/celld/container_packs.rs`; Cell's own, not
  Cloudflare's, for the Artifacts cells). A type that declares
  `container.packs: { mount, outbox }` gets two directories in each
  container: `mount`, read-only, where `ctx.container.packs.attach([{
sha256, name, key? }])` hard-links files from the node's
  content-addressed cache, fetching a missing one from the environment's
  pack storage in the fleet's bucket (`packs/<deployment>/<environment>/`
  then `key`, the sha256 without one), streamed and its hash checked, and
  answers for each file whether it came from the cache or storage and its
  size; with `{ store: name }`, the files live in an object store the
  cell's namespace grants (only the name leaves the cell: the host
  resolves the grant, with its secrets, keys as given; its identity is the
  grant and a hash of its credentials; an endpoint on a local or private
  address is refused unless the operator sets
  `CELLD_PACK_STORE_ALLOW_LOCAL=1`), as the head decided for Artifacts; and
  `outbox`, the container's own tmpfs (`CELLD_PACK_OUTBOX_MB`, 1 GiB,
  charged to the container, never the node's disk), from which
  `packs.adopt(name, { sha256?, key?, store? })` takes a file the
  container wrote (a name may have subdirectories): read inside the
  container, only if it is a regular file (a link or a FIFO is refused,
  a read that stalls a minute is cut off, and one past the outbox's size
  is refused and nothing kept), hashed as it arrives,
  checked, uploaded to `key` (unless `upload: false`), and only then
  admitted to the cache and removed from the outbox, answering once the
  upload is durable; called again with the same sha256 after the file left
  the outbox, it answers the same. `packs.detach(names)` unlinks.
  Linked files are 0444 and owned by the node under a read-only bind: the
  container cannot change or remove them, and it sees only what its cell
  attached; names are relative and stay inside the mount. A hash is not a
  credential: a cell links a cached file only once its own storage (the
  object store, or the fleet bucket's environment prefix) has proven it
  holds it, by an adopt or a checked download, so one tenant never gets
  another's pack by naming its hash, and `from: 'cache'` says only that
  this storage proved it before. The cache keeps under
  `CELLD_PACK_CACHE_BYTES` (10 GiB), evicting the least recently used of
  the files no container links (a linked one frees nothing); a container
  may have a quarter of it linked; a download is at most the cache's size,
  within 15 minutes, no part slower than a minute; downloads of one hash
  from one storage are serialized, no lock is held across storage I/O, and a node
  that starts again clears its containers' directories and half-written
  files. An
  idle eviction keeps the cell's ownership on its node, so a cell wakes on
  the node whose cache it warmed; only a move (a lost or draining node)
  takes it to a cold one.

In the drill, on three nodes with Docker: the deploy saves the image; a
cell starts its container in 1.1 s and a 100 KB body goes there and back
through another node; a response streams back as the container writes it;
a raw socket to another port carries bytes both ways; an environment that
is stopped takes its container with it; an exit code reaches the cell
through `monitor()`; `destroy()` and a fresh start give a new container;
Cloudflare's `Container` class, unchanged, starts a container from a
request to its Durable Object and is answered by it, and the object's and
a client's WebSockets reach the container's port; a cell whose node is
stopped has a new container on another node 1.8 s later; nothing is left
running at the end. On a node with its own Linux Docker (the drill run in
a privileged Docker-in-Docker container), check 9 adds interception: a
container without the Internet resolves an intercepted name and its POST
reaches the cell's `Fetcher` with URL, method and body; an unintercepted
request fails; HTTPS reaches the `Fetcher` with the node's CA; the
catch-all and its precedence; a replaced `Fetcher`; the 128-entry limit
and its error; a new container has no intercepts; with the Internet, an
unintercepted request reaches `example.com` while the node and
`169.254.169.254` stay fenced; and `@cloudflare/containers`'
`outboundByHost` through `ContainerProxy`. Check 10 runs packs: a file
the container wrote is adopted into the cache and the fleet's storage,
attached read-only (writing and removing it fail), refused when unknown or
named outside the mount, detached, and fetched from storage by a container
on another node. Check 11 runs the rest of Cloudflare's `ctx.container`:
`start()`'s refusals; `image`, `instance` (the container's memory limit is
the type's) and labels with `inspect()`; `setInactivityTimeout()`'s limits;
and `exec()` case by case.

What to know:

- **Not carried out:** snapshots (`snapshotContainer`, `snapshotDirectory`,
  `start({ containerSnapshot })`): they fail, saying so. A request's body to
  a port is sent whole.
- **`exec()`** (`executor/container-exec.ts`) is Cloudflare's: its checks
  and messages (workerd's), `stdin` piped or streamed, `stdout`/`stderr`
  piped, ignored (drained on the node) or combined, `cwd`, `user`, `env`
  with nothing inherited but `PATH` (the node wraps the command in `env
-i`, when the image has `/usr/bin/env`), `signal` (`SIGKILL` on abort, an
  `AbortError` when already aborted), `pty` with `resize()` and `isPty`,
  `kill()`, `exitCode`, and `output()` once. Its streams travel as container
  operations: starting it, its stdin, `kill()` and `resize()` wait at the
  output gate; reading its output does not. `pid` and `kill()` are the
  container's when the image has `/bin/sh` (a shell records the pid before
  it becomes the command); without one, `pid` is the engine's host pid.
- **`start()`** checks its options as workerd does (labels: 10, names 1-16
  bytes, values up to 64; `image` and `containerSnapshot` exclusive; an
  instance type by name or `{ vcpu, memoryMib, diskMb }`, with Cloudflare's
  `TypeError`s and `RangeError`s). `instance` sizes that run (vCPU and
  memory; disk is not limited). `images` is the class's one image, under
  `default` (Cloudflare names them in its `images` config, which Cell does
  not read yet); `start({ image })` takes it and refuses any other through
  `monitor()`. `inspect()` answers the image and labels, `null` when none
  runs. `setInactivityTimeout()` throws a `TypeError` for 0 or less and
  rejects past 6 hours, as Cloudflare's.
- **Against Cloudflare.** `drills/fixtures/containers-cloudflare/` is
  the same echo image under a Worker whose Durable Object runs the drill's
  cases on `ctx.container` (`worker.js`); `results.json` is what
  Cloudflare answered (Worker `cell-conf-containers`, deleted after), and
  checks 9 and 11 hold a Cell node to those values: `start()`'s and
  `exec()`'s refusals word for word, `exec()`'s outputs, exit codes, env,
  stdin, combined and ignored output, resize, kill and abort, `inspect()`,
  `images` (empty), `setInactivityTimeout()`'s rejections and messages, and
  every interception case (a lookup before an intercept times out; the
  intercepted name resolves; the request reaches the `Fetcher` with URL,
  method and body; HTTPS with the CA at Cloudflare's path; the catch-all
  and its precedence; replacement; the 128-entry error; nothing after the
  container stops). Where they differ: an intercepted request for `/`
  reaches Cloudflare's `Fetcher` as `http://host` and Cell's as
  `http://host/` (Bun's `Request` normalizes the URL); Cloudflare's
  placeholder address is `11.9.0.1`, Cell's the bridge's gateway;
  Cloudflare's container runs in a VM with no `memory.max` cgroup file, so
  an instance type shows there as the VM's memory and here as the
  container's cgroup limit; and Cloudflare's PTY answered an immediate
  `stty size` with `stty: standard input` (its resize after a second
  answered as Cell's does), which Cell does not reproduce.
- **Where an instance runs.** On the Cell node that owns the cell, through
  that node's engine, and nowhere else (decision, 2026-11-25). Workloads
  that need Docker themselves run on separate machines, not in Cell
  containers.
- **Inactivity without a timeout.** Cloudflare stops a container shortly
  after its Durable Object goes inactive; Cell stops it ten seconds after
  the cell's idle eviction (which itself waits for the cell to be idle).
- **Interception needs a node that reaches its bridges.** A node that
  dials published ports (`CELLD_CONTAINER_PUBLISH`, for Docker Desktop,
  where the engine runs in a virtual machine beside the node) records an
  intercept and does not apply it, and logs that, as it does not enforce
  `enableInternet: false`: a class with outbound handlers still runs in
  development there. The drill on Docker Desktop checks that; the
  interception checks run on Linux Docker: `drills/dind/run.sh
drills/containers.ts` runs the drill, its nodes and a Docker daemon in
  one privileged container.
- **A node that dials published ports chooses them.** The engine in a
  virtual machine beside the node cannot see the node's sockets, and
  picks host ports from the node's ephemeral range, which the node's own
  connections (and its other processes: a `wrangler dev` was one) use at
  any moment; such a port never reaches the container. The node publishes
  each `EXPOSE`d port on loopback at a port it chose below that range
  (10000-19999) and found free by binding it.
- **Interception differences.** An intercepted request and its response
  cross whole (up to 64 MiB each); a WebSocket upgrade through an intercept is
  bridged: when the `Fetcher` answers 101 with a socket, the node keeps the
  container's connection and the cell carries the frames both ways (each
  one a container operation out, a runtime call in) and the close. A placeholder answers `A` with the bridge's gateway and
  `AAAA` with no address (the bridges have no IPv6). With the Internet, a
  name resolves through the node's resolvers (the operator's
  `CELLD_CONTAINER_DNS`, else the node's own), and an intercepted name
  that does not exist resolves to the placeholder. A connection to a port
  an intercept names waits up to 10 s for its first bytes (a protocol
  whose server speaks first stalls that long there). The node's CA lives
  as long as its process (a restarted node reaps its containers).
- **gVisor** (`runsc`) has not been run by us with the egress redirect.
- **Never two containers for one object.** A node that loses a cell stops
  its container before the cell can start anywhere else: a move or a stop
  destroys it before ownership is released; a node whose lease is about to
  lapse unrenewed (partitioned from its storage, stalled) stops every
  container when less than 30% of the TTL remains, refuses new starts
  until it renews, and peers take its cells only at expiry; a process that
  exits (a self-fence, a fatal error) removes them on its way out; celld
  killed with its machine alive leaves them until systemd's
  `ExecStopPost` removes them (`aws/startup.sh`), and a celld that starts
  again removes any its previous process left before it serves. Checks 13
  (a partitioned owner: its container stopped 6.4 s after the cut, with a 10 s TTL, before the lease lapsed; the
  object started on a peer, never two at once) and 14 (celld killed and
  started again) run on Linux Docker.
- **A node that is killed** takes its containers with it on a fleet,
  where each node has its own engine. Where nodes share an engine
  (development, a test fleet), a peer removes a dead node's containers
  once its lease is no longer live (`CELLD_CONTAINER_SWEEP_S`, 60 s; a
  container younger than two periods is left), and the objects start new
  ones where they move; a node that starts again also removes its own. A
  node that is stopped removes them as its cells move (26 s for three
  nodes in the drill). Check 12 kills a node with a running container.
- **Images.** The deploy builds a Dockerfile or pulls a reference (a
  registry's, such as ECR, with the deploying machine's credentials) and
  saves it in the bucket; a node streams it from the bucket into its
  engine, so an image need not fit in the node's memory. The deploy's own
  save still holds the image whole.
- A sleeping cell's container is destroyed when its inactivity timeout
  passes, and the cell is not told until it wakes.

**D1** (`cloudflare/d1.ts`, `cli/d1.ts`; `bun drills/d1.ts`). A D1 database
is a cell: its SQLite file is the cell's, so one node owns it at a time,
it is replicated, checkpointed, forked and restored as any cell is, and a
write is acknowledged once it is durable. `{ $binding: 'd1', database:
'notes' }` gives a Worker `env.DB`, Cloudflare's client (`prepare`, `bind`,
`run`, `all`, `first`, `raw`, `batch`, `exec`, `withSession`), unchanged.

- **Whose database.** A `d1` binding names a database of the Worker's own
  deployment, or with `service: 'other'` one of another deployment's (a
  database several Workers bind). The owning Worker's `d1` option names the
  namespace that says who may call it.
- **An operator** reaches it with `cell d1 execute NAME --command SQL` and
  `cell d1 migrations apply NAME --dir DIR` (the `.sql` files not yet
  applied, in name order, each in one transaction with its record in
  `d1_migrations`, as Wrangler's). The migration record is the operator's
  alone: a Worker bound to the database runs SQL, and cannot call the
  methods that apply a migration or list what was applied.
- **What follows Cloudflare:** a batch and an `exec` are each one
  transaction; a result's `meta`; the error families (`D1_ERROR`,
  `D1_TYPE_ERROR`, `D1_EXEC_ERROR`, `D1_COLUMN_NOTFOUND`) with their
  `cause`; how values bind (a typed array by its elements, `NaN` as NULL);
  100,000 rows and 32 MiB a result.

The design and its rules are celld's own D1. What differs is the engine:
Bun's SQLite does not say where a statement's text ends, so statements are
split here, by SQLite's rules for strings, quoted names, comments and a
trigger's body; and `rows_read` is the rows returned, not the rows scanned.

In the drill, on three nodes: migrations apply once; a Worker writes and
reads on every node (a read takes 1 ms through the Worker); a batch whose
second statement fails keeps neither; a refusal reaches the Worker with
its family; a Durable Object and another deployment's Worker use the same
database; `d1 execute` answers rows; and after the node that owns the
database is killed, all 20 writes acknowledged before it are there through
another node, 8 s later (the owner's lease).

What to know: `dump()` is refused (the database is a cell: `cell export`).
There are no read replicas, so a session's bookmark is always satisfied.
One database is one cell on one node: its throughput is one SQLite's.
While a database moves, a call fails with `D1_ERROR` and the routing
failure's text; callers retry.

**KV** (`cloudflare/kv.ts`; `bun drills/kv.ts`). A KV namespace is a cell
too: `{ $binding: 'kv', namespace: 'sessions' }` gives a Worker Cloudflare's
`get`, `getWithMetadata`, `put`, `delete` and `list`. The namespace cell and
the client are celld's own code, unchanged
(`crates/celld/js/services/kv.js`, written to run in more than one engine);
the adapter is the host it runs against.

- **Reads are consistent**: a write is there for the next read, on any
  node. (Cloudflare's contract allows a minute of staleness; this is
  stronger, and a Worker must not come to rely on it if it also runs
  there.)
- **Limits are Cloudflare's**: 512-byte keys, 25 MiB values, 1024 bytes of
  metadata, an expiry of a minute or more, 1000 keys a list page.
- **Every value is stored in the namespace's cell.** celld puts values
  over 1 MiB in the fleet's bucket; here they are rows like any other, so
  a large value costs its size in the cell's database and in each copy of
  it.
- As D1: `service` binds another deployment's namespace, and the owning
  Worker's `kv` option says who may call it.

In the drill, on three nodes: a value written through one node is read
through the others at once, with its metadata; a list is ordered, by
prefix, in pages; 2 MiB of bytes come back as written (315 ms there and
back); a long key and a short expiry are refused with Cloudflare's
messages; and after the node that owns the namespace is killed, all 20
acknowledged writes are there through another node, 10 s later.

An operator has `cell kv namespaces|list|get|put|delete` ("Operator
commands", below). Not built: a namespace of more than one cell (a
namespace's throughput is one cell's).

**Queues** (`cloudflare/queues.ts`; `bun drills/queues.ts`). A queue is a
cell as well. `{ $binding: 'queue', queue: 'jobs' }` gives a Worker
Cloudflare's producer (`send`, `sendBatch`, `metrics`), and
`worker(module, { queues: { consumers: [{ queue: 'jobs', … }] } })` has its
batches reach the Worker's `queue()` handler, with Wrangler's consumer
settings (batch size and timeout, retries, retry delay, concurrency,
dead-letter queue).

- **The broker is celld's.** The queue's cell and the producer's client
  are `crates/celld/js/services/queue.js`, and every decision the broker
  makes (which rows to lease, when to wake, what a retry, an expiry or a
  purge does) is celld's Rust, `celld_logic::queue`. The broker asks for a
  decision synchronously, inside a storage transaction, so the node cannot
  answer it over the host channel: the same function celld's engines call
  is built as a library (`crates/policy`, `libcellpolicy.so`, beside the
  guard) and loaded into the cell's process.
- **Where a queue lives.** In the deployment that consumes it; a producer
  in another deployment binds it with `service`, as D1 and KV. A queue
  nobody consumes (a dead-letter queue) keeps what it is sent for four
  days.
- **Delivery.** The cell leases a batch and hands it to its own
  deployment's app process, on the node the cell is on (`appFetch`, an
  output: it waits at the gate, so a batch is handed over only once its
  lease is durable). The app answers at once, runs `queue()`, and settles
  the lease with a call back to the cell. Only one of the deployment's own
  cells can make that request: the node names the caller, and removes that
  header from anything that comes from outside.
- **At least once.** A send is acknowledged once it is durable. An app
  process that dies holding a batch settles nothing; the lease ends (five
  minutes and eleven seconds, celld's sum) and the messages are delivered
  again. A handler that throws keeps the acks it made.
- **An operator** has `cell queue info|pause|resume|purge|peek|redrive`.
  Those are the operator's alone, and a settlement is the consumer's: a
  Worker that may produce to the queue (its own, or another deployment's
  the namespace admits) can send and read the queue's metrics, and is
  refused the rest.

In the drill, on three nodes: a message sent through each node is
consumed on its first delivery; 40 sent as a batch are consumed in batches
of at most five; a job that fails once comes again as attempt 2; one that
always fails is in the dead-letter queue after two retries; another
deployment produces to the queue, and is refused when it tries to purge
the queue or settle a lease, as the queue's own Worker is refused a purge;
a forged batch from outside is a 404;
a paused queue holds its message and a resumed one delivers it; and after
the node that owns the queue is killed holding 30 messages, all 30 are
consumed through the others, 11 s later.

Not built: a pull consumer (HTTP pull), and a consumer in a different
deployment from the queue's cell. Not measured: throughput.

**The database connection** (`executor/src/dbproxy.rs`). The node's proxy
connects to Postgres as the URL's `sslmode` says:

| `sslmode`                  | Connection                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `disable`                  | Plain.                                                                                                                 |
| `prefer`                   | Encrypted if the server can, the certificate not checked.                                                              |
| `require`                  | Encrypted, the certificate not checked.                                                                                |
| `verify-ca`, `verify-full` | Encrypted, the certificate checked against the public roots (or the PEM file `sslrootcert` names) and the host's name. |
| not given                  | `verify-full`; `disable` for a server on the node itself.                                                              |

A pool belongs to one environment on one node (8 connections unless the
`database()` declaration says otherwise), and a connection idle for 30 s is
closed when the pool is next used. So a database sees up to nodes ×
running environments × pool size connections. Run against PlanetScale
(Postgres 17, `max_connections` 25 with 3 reserved) with three nodes, the Workers drill
passed through PlanetScale's own PgBouncer (port 6432) and ran out of
connections when it went to Postgres directly (port 5432): put a pooler
with a server-side limit in front, or size the pools to the database.

**Hyperdrive** (`cloudflare/hyperdrive.ts`, `executor/src/dbproxy.rs`).
`{ $binding: 'hyperdrive', database: 'app' }` gives a Worker
`env.HYPERDRIVE.connectionString`, for the Postgres driver it already has
(postgres.js, pg), as on Cloudflare. The string names a host that exists
only in the Worker's process: a connection to it, by `node:net` or by
`connect()` of `cloudflare:sockets`, goes to the node's database proxy.
The node still holds the credentials and the pool and gates what a cell
sends; the user in the string is the process's identity on that socket.
Bun's own client (`Bun.SQL`) opens its sockets natively, past both, so the
string also names the socket itself (`?path=`): `new SQL(env.HYPERDRIVE.connectionString)`
connects to it directly (workers drill, check 16). postgres.js sends the
parameter in its startup, which the proxy does not read.

Such a driver prepares **named statements**, once per connection, and the
proxy lends a server connection for one transaction at a time. So the
proxy follows them, as PgBouncer and Hyperdrive do:

- a statement's name on the server is made from its text and parameter
  types, so every session that prepares the same statement shares it;
- a `Parse` for one the server connection already has is not sent again;
- a `Bind` or `Describe` of one it does not have is preceded by its
  `Parse`, whose answer the cell never sees;
- a connection that has gathered 2000 statements is closed, not kept.

`PREPARE` and `DEALLOCATE` written as SQL are not followed, and session
state (`SET`, `LISTEN`, advisory locks across transactions) is still not
available.

The DAL drill below runs its suite a second time this way, on the DAL's
own Drizzle driver (postgres.js, every statement named), in a Worker and
in a Durable Object: 9 of 9 each, against Postgres 16 on the machine. The
web application's Workers use it ([`web-compatibility.md`](web-compatibility.md)).
On the soak's fleet on GCP the same suite passes against PlanetScale,
directly and through its PgBouncer, in both places and on both drivers
(`recordless.web-workers/__tests__/cell/gcp-features.ts`, "On GCP" below). The local stand-in
(PGlite, one session for every connection) cannot run it: two connections
preparing one name collide there.

**The DAL on a database binding** (`recordless.web-workers/__tests__/cell/dal-drill.ts`, its app in
`fixtures/dal/`). `@inkibra/dal-connection`'s `createBunSqlDriver(env.APP_DB)`
makes a DAL driver over the binding's client. The drill runs spike 5's
construct behavior (the same functions that run on a Durable Object's
SQLite) on Postgres, once in a Worker's app process and once in a Durable
Object, on a three-node local fleet: schema statements, transactions (read,
insert, compare-and-swap, commit), a filtered and ordered query, a read of
several ids, an abandoned transaction, a stale compare-and-swap, a count,
and 8 transactions at once on one sequence, each retried until it commits
(no gap, no duplicate). The same behavior also runs on the Durable
Object's own SQLite, through the DAL's driver over `state.storage` as
ConstructCell's storage does: admissions once and in order, 620 of them in
the audit, a transaction that fails part way leaving nothing, deliveries
recorded once, and, after a release reopens the object, its storage taken
up again with what it held.

| Database                                          | Worker | Durable Object |
| ------------------------------------------------- | ------ | -------------- |
| PGlite on the machine (one transaction at a time) | 9 of 9 | 9 of 9         |
| Postgres 16 on the machine (Docker)               | 9 of 9 | 9 of 9         |
| PlanetScale Postgres 17, directly, TLS verified   | 9 of 9 | 9 of 9         |
| PlanetScale through its PgBouncer                 | 9 of 9 | 9 of 9         |

What it showed:

- **Unnamed statements cost little here.** Postgres planned each of the
  DAL's 8 kinds of read and write in 0.05 to 0.16 ms (`EXPLAIN ANALYZE`).
- **The output gate and a statement.** A statement a cell sends waits
  only for the cell's own writes that are not yet proven durable:

  | Statement (database on the machine)                       | Time                                                   |
  | --------------------------------------------------------- | ------------------------------------------------------ |
  | before the call wrote anything to the cell's storage      | under 1 ms                                             |
  | the first after a write                                   | 6 to 270 ms (until the node has shipped and proven it) |
  | the ones after it, nothing new written                    | under 1 ms                                             |
  | the first after a write, in a cell a new release reopened | 6 to 270 ms                                            |

  Two things made every statement wait about 265 ms before this drill.
  The database's ticket did not say whether the call had written. And
  celld asked for a new proof for each output of a call that had written,
  though the proof it had already covered it; it now releases those at
  once (`UPSTREAM.md`). That needed a fix under it: a cell's positions
  count one database connection's changes, so a cell reopened by a release
  counted again from the start, below what was on record as proven. Run
  without that fix, a reopened cell's writes were released in under 1 ms,
  unproven. The fault harness (spike 8's `construct-workload-spike --smoke`, since removed: kills,
  drains, pauses, takeovers under load) passes with both changes: no
  acknowledged write lost, no output after a later owner's restore.

- **A call's deadline.** A call to a cell has 10 s unless the caller says
  otherwise, and a Durable Object on Workers has no such limit: a namespace
  binding takes `deadlineMs`.
- **The DAL on Postgres** reports a stale compare-and-swap as kind
  `database` with the message "CAS mismatch", not `cas-conflict`.

Not built: the Images binding.

**Custom domains.** `cell env domain add NAME HOSTNAME` (and `remove`): a
hostname belongs to one environment, and a name under the routing domain
cannot be taken. The nodes route it. Registering the hostname and its
certificate at the edge is the operator's, by hand, until there is an edge
adapter.

**An idle environment has no process** (`drills/idle.ts`,
the archived results). celld keeps a cell resident until the node
needs the room, so an unused preview would keep its executors and its warm
pool on every node. On a fleet, when nothing of an environment has run on
a node for `INKIBRA_CELL_IDLE_MS` (5 minutes: no call, alarm, start or
request to its app), the node puts its resident cells to sleep (evictions),
then ends its app, executors and pool. It keeps following the
environment's state, less often (`INKIBRA_CELL_IDLE_POLL_MS`, 30 s), and
notes a new release without starting anything. The environment's next cell
or request builds its head again on that node. In the drill that took 55
to 110 ms; a call that woke an environment answered in 81 ms and a web
request in 134 ms; the environment in use on the same nodes answered 107
of 107 calls and never rested.

An alarm due while the environment rests wakes it. An app connection that
is open but carries nothing for the idle time is cut with the app process.

**Purge.** `cell env purge ID --yes` removes a deleted environment's data
once the 7 days have passed (`--force`: now): its cells' objects and wake
entries in the fleet's cell store, its records and its secret sets. The
command waits until every node holds the deletion. No node can own one of
these cells then (each refuses the environment and has stopped what it
ran), and the id is never used again, so the objects are deleted from
outside celld. The entry stays in the routing table, marked purged.
Checkpoints taken of the environment are kept. Purge is a command: nothing
runs it when the 7 days pass. It lists the whole cell store to find the
environment's objects.

**On the hosted fleet** (`soak/environments.ts`,
the archived results). The soak's three spot VMs in fleet mode
(`soak/pulumi.sh config set mode fleet`: `startup.sh` gives a node the
fleet's store, name and key and no workload of its own), over Cloud
Storage, ran three environments of one deployment: `main`, a preview on
another release, and a preview forked from a checkpoint of `main`.

|                                                  |                                                   |
| ------------------------------------------------ | ------------------------------------------------- |
| `env create` until every node held it            | 30 s and 29 s (the table is read every 30 s)      |
| A deploy until every node applied it             | 5 s                                               |
| A secret set until every node opened it          | 11 s                                              |
| The fork, unused, with no process on any node    | within 45 s of the 60 s idle time set for the run |
| Its next call (waking it)                        | 0.85 s; building the head took 0.5 s              |
| Stopping a deleted environment's cells, per node | 0.65 to 0.75 s                                    |

Then every node was replaced, one at a time, by `ops/roll.sh` (26
minutes), while `main` and the first preview took traffic. The new nodes
read the routing table, ran every environment, routed its hostnames and
opened `main`'s secrets. Of 10,165 calls during the roll, 436 failed: 430
were the drill's own tunnel to a node being deleted, 4 were `503` and 2
had no usable answer. All 10,145 acknowledged writes were in their cells
at the end. The first preview was then deleted and purged (4 cells, 31
objects), and the other two still answered. No node recorded a routing,
environment, release or secrets error.

**The soak** (`soak/fleet-soak.ts`, the archived results): 84
minutes on the same three spot VMs, with everything above running
together. Four deployments shared the fleet and took traffic throughout:
`shop` (cells whose storage moved v1 to v4), `web` (cells that charge
`billing` through `service()`), `billing` (cells and an app) and `site`
(cells behind an app, reached by hostname). Every 8 minutes a preview of
`shop` was made and unmade: forked from a fresh checkpoint with a secret
copied in, the next storage version deployed to it and run, rolled back
with `--restore`, a cell restored from a checkpoint in place, then deleted
and purged. Each of the three storage versions went to `shop/main` under
traffic after its rehearsal. Every node was replaced once, one at a time
(24 minutes), during cycles 2 to 5.

|                                                                                                    |                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checks                                                                                             | 42 of 42 passed                                                                                                                                                        |
| Calls                                                                                              | 37,876                                                                                                                                                                 |
| Acknowledged writes, all in their cells at the end                                                 | 37,765                                                                                                                                                                 |
| Failed calls                                                                                       | 111, all requests to `site`'s app through the drill's tunnel to a node being replaced. Calls to `shop` and `web` were retried by the drill for up to 20 s; none failed |
| Previews made, forked, migrated, restored, deleted and purged                                      | 10                                                                                                                                                                     |
| Cells seeded from checkpoints / recovery points taken / restores, on the nodes running at the end  | 21 / 16 / 7                                                                                                                                                            |
| `shop/main` at the end                                                                             | 16 cells, all at `account-v4`; `account-v1` retired                                                                                                                    |
| The environment left alone for 80 minutes                                                          | rested on every node; its next call answered in 1.0 s with its data                                                                                                    |
| Routing, environment, release, secrets or recovery-point errors, stranded cells, paused migrations | none                                                                                                                                                                   |

The soak delivers the fleet's private key to a node from the bucket's
`secrets/`, as it delivers its other node secrets. That is the soak's
shortcut: with the key in the same bucket, write access to the bucket
does read a secret back.

**Not built yet:**

- **Quotas, and a cap on running environments.**
- **An edge adapter.**

**A deployment's cell classes are its own.** The node starts from a
deployment of celld's in the bucket (`celld-node/app`), which used to
list every cell class any deployment on the fleet used. It lists none
now: with the Bun engine a cell's class is one its environment's release
declares, and nothing reads the list. Every local drill passes with it
empty, the built-in `d1`, `kv` and `queue` cells and a Worker's own
Durable Object classes included, so a new deployment needs no change to
the fleet.

**On GCP** (`recordless.web-workers/__tests__/cell/gcp-features.ts`). The soak's fleet (three spot VMs over
Cloud Storage, runtime `artifacts/cell-c4832b3d1a2c.tar.gz`) runs, through
IAP tunnels from an operator's machine:

- **KV**: a value written through one node is read through the others,
  with its metadata.
- **D1**: migrations applied by `cell d1 migrations apply`; a note written
  through one node is read through another and by a second deployment.
- **Queues**: 24 messages sent through every node and from a second
  deployment are each consumed on their first delivery.
- **Images**: HEIC to JPEG through each node's helper, from a Worker and a
  Durable Object.
- **Postgres**: the DAL suite (9 steps) eight ways: PlanetScale directly
  and through its PgBouncer; on the database binding and by Hyperdrive
  (named statements); in a Worker and in a Durable Object.
- **Containers**: a cell starts its container on the node's own Docker
  (bridge addresses, the fence image), from the image the deploy saved in
  the bucket under the fleet's prefix; a 100 KB body goes there and back.
  First start 6 s.

Then every node is replaced, one at a time (`ops/roll.sh`, about 30
minutes), while a paused queue holds 15 messages. On the three new nodes:
the KV value, the D1 note and a Durable Object's count are there; the 15
held messages are consumed when the queue resumes; images convert, the
DAL suite passes by Hyperdrive, and the container starts again. 20 of 20
checks.

### Worker Loader

Code a Worker loads at runtime (Cloudflare's Worker Loader binding) can run
in two places.

| `isolation`    | Where the loaded code runs                                                 | What it could reach if it broke out                          |
| -------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `vm`, `thread` | Inside the cell, in a `node:vm` context or a thread (`executor/loader.ts`) | The cell: its secrets, its database connection, its storage  |
| `node`         | In the node's loader helper, a separate process (`loader/`)                | Nothing: the helper holds no secret, no database, no network |

`node:vm` is not a security boundary, so `vm` and `thread` suit code the
deployment trusts as much as itself. A Worker's app process has no loader
of its own, so there the binding always uses the helper.

**The helper.** `cell-loaderd` is one process per environment per node,
started on the first load and ended when the environment stops. The node
starts it under bubblewrap with every namespace unshared (so no network),
a read-only `/usr`, no environment variables, no capabilities, and one
writable directory, which holds its socket. It runs the loaded code on
[djs](https://github.com/earendil-works/djs), a small JavaScript engine in
Rust (pinned by commit in `loader/Cargo.toml`), one VM per load with a
memory limit (64 MiB by default) and a time limit per step; code that
reaches either ends, and no `catch` of its own sees it. Cells and the app process reach it as they reach the
image helper (`nodeFetch('loader', …)`). A helper keeps at most 512 loads;
past that, the load longest unused goes, unless every one is in the middle
of a call. A load unused for ten minutes is dropped, and a helper with no
loads exits after five; the caller loads the code again when it next calls
it.

**What loaded code is given.** Values cross as data with their types kept
(`Date`, `Map`, `Set`, `RegExp`, bytes, `bigint`, errors;
`loader/engine/codec.js`).
A function in `env`, or among a call's arguments, crosses as a
_capability_: the loaded code calls it and waits, the call is carried out
in the caller (the cell or the app process), as the caller, and the answer
goes back. This is the only way loaded code affects anything, and each
effect is the caller's own, checked as any effect of the caller's is.
`fn.sync(…)` in the loaded code is the same call answered before it
returns. The loaded code has no `fetch`, no `process`, and no module but
those it was loaded with and `cloudflare:workers` (for `env`).

The binding says whether the loader takes functions:
`env.LOADER.hostCalls === true`. Cloudflare's own binding takes service
bindings, not plain functions, so a Worker that wants both passes
functions only when it sees the flag.

**Writing a waiting load out.** While loaded code waits on a capability,
nothing of it runs, and the helper can write its whole state out: about
20 KB for a small script. The caller asks for it from inside the function
being waited on (`loaded.snapshot()`), stores the bytes where it stores
anything else, and later reads them back (`env.LOADER.restore(snapshot,
env)`, then `resume()`), on any node. The loaded code goes on from the same
wait with everything it held in memory. The call it was waiting on is
asked again, so a capability must tolerate being called twice for the step
in flight when the node died. A snapshot is what the load's memory has
beyond the memory every load starts from. It loads only into the loader
build that wrote it; a restore into another build is refused, and the
caller runs the code again from its start. A load that was handed
functions in an answer (a file's `read`) is not written out: only `env`'s
functions are given again.

**What a call may do once.** Code that has asked its caller for anything is
never run again by the loader: if its helper is lost, the call fails.
Answers to calls made together reach the code in the order the caller gave
them.

**The web application's code mode.** The application's sandbox executor
(`recordless.web-cells`, `celld-sandbox-script-executor.ts`) runs a script
the model wrote in the Worker Loader. On Cloudflare a loaded Worker cannot
wait on its host, so the executor runs the script again from the top for
every host call, each time with one more answer. When the binding says
`hostCalls`, the executor passes the script one function and runs it once.
The web deployments on a fleet (`construct` and `social`) declare the
binding as `{ isolation: 'node', hostCalls: true }`, so scripts run in the
helper and not beside construct's secrets. `recordless.web-workers/__tests__/cell/loader-sandbox.test.ts` runs the application's executor both ways against a real
helper: the same host calls in the same order, the same notes and the same
errors (handled, unhandled, and never awaited); a script with ten tool
calls takes 14 loads and 52 ms run again, 1 load and 9 ms waiting in
place.

Code mode has still not run on a fleet. The front-door drill now sends a
construct a message, and the impulse starts, but its first step asks the
Zerbly Worker to admit the construct's usage, and Zerbly refuses a
construct it did not create (403), so the impulse ends before a model is
asked anything. Getting further needs a construct made through Zerbly's
own flow (an account, an organization, a plan), which the drill does not
set up.

Not built: `globalOutbound` other than `null` (pass a function that makes
the request instead), and a limit on how much processor time one environment's helper
may use in total.

`drills/loader.ts` 1–8, three nodes, every check passing:

- A Worker's fetch handler loads code and calls it, on every node; a
  `Date`, bytes and a `Map` come back as themselves. The first load on a
  node takes 131 ms (it starts the helper); after that, loading a module
  and calling it takes 4 ms (on a busy machine).
- Loaded code calls functions the Worker passed: one after another, two at
  once, and one synchronously.
- Loaded code sees no `fetch`, `process`, `Bun`, `require` or `WebSocket`,
  cannot import `node:fs` or `bun:sqlite`, and finds nothing of the
  Worker's secret. Each helper process has no environment variables and a
  network namespace of its own.
- Code that never stops ends with an error at its time limit; the Worker
  answers the next request with the same helper process.
- A Durable Object loads code the same way, and inside
  `blockConcurrencyWhile` too: the loaded code calls back and finishes
  while a second request to the object waits its turn. (A callback is the
  answer to the object's own request to the helper, so the object admits
  nothing for it.)
- A second environment of the same Worker gets its own helper on each
  node; stopping that environment ends it.
- A Durable Object's loaded code runs six steps and the object writes it
  out at each. The node is killed while the code waits on step 3. On
  another node the object reads it back (25 KB) and the code finishes with
  the values it held: steps 0 to 2 ran once on the first node, step 3 was
  asked again, and 4 and 5 ran on the second. 8 s from the kill to the
  answer, nearly all of it the fleet noticing the dead node.

**Cloudflare's Worker Loader, in processes.** Every other load on the node
(`isolation: 'node'` without `hostCalls`, every app process's, and so an
uploaded Worker's `worker_loader`: GitSpace's `CODEMODE_LOADER`) runs in a
Bun process of its own, for code nobody has vouched for. It has what a
Worker has (`cloudflare:workers`, WebSockets, `nodejs_compat` when its
flags ask), and under that all of Bun.

- **Where.** One sandbox per environment per node, started with its first
  load: bubblewrap with every namespace unshared (no network), Landlock, a
  read-only `/usr` and the loader, no environment of the node's, no
  capabilities (`executor/src/sandbox.rs`, `launch.rs`). A template in it
  has the loader's modules loaded, and is forked for each load
  (`template.rs`), one ahead of need. A node needs no compiler or C headers
  for it: `template-fork.c` includes and links nothing. A runtime ships the loader as one
  file (`ops/artifact.sh`).
- **What a load reaches.** Its own slot: a directory for its files and the
  socket the node asks through. The template's forks are kept from each
  other by a Landlock domain each and by a system call filter
  (`loader/bun/confine.ts`), which goes up once the fork's socket listens
  and before any request is served. No process is started; no socket of
  any kind is made, connected, bound or listened on; no other process is
  signalled, scheduled, limited or shared memory with; no namespace, mount,
  ptrace, bpf, io_uring or perf. The node's requests carry a key the fork
  read once and deleted.
- **What a load may use.** 30 s of processor time without a word from its
  caller and 128 MiB of its own memory, read four times a second
  (`executor/src/loader.rs`); past either, or idle for five minutes, it is
  ended. An environment's loads share 256 MiB for files and number at most
  256 on a node.
- **How.** The caller has a client per load (`cloudflare/bun-loader.ts`)
  and reaches its process through the node (`nodeFetch('loaded-workers',
  …)`); the process reaches the caller only by its asking. What a caller
  passes crosses as data (bytes, dates, maps, sets, bigints, errors,
  Requests, Responses and streams keep their types), except what has
  methods (an `RpcTarget`, a service binding, `ctx.exports.Name({ props })`,
  a plain object with functions): that stays with the caller as a
  capability, and the loaded code gets an object whose `fetch` and methods
  come back to the caller, run there as the caller, and answer. The caller
  answers for what it passed that load, by the methods it had. A
  capability's `fetch` that answers 101 with a WebSocket gives the loaded
  code a live socket; its frames cross both ways. A stream either side
  cancels is cancelled at its source. Work given to `ctx.waitUntil` still
  reaches the caller for 30 s after the answer.
- **A call that is lost** (its process ended, or the node no longer has the
  load) runs again, once, in another process, when nothing it did can have
  left the sandbox: no capability of the caller's ran since it was sent, and
  no socket or stream of the caller's was written to, closed or cancelled. One
  that called out fails instead, and so does one carrying a stream or a
  body, which is sent once. The rule is the workerd loader's
  (`cloudflare/workerd-loader-lifecycle.qnt`), and `cloudflare/loader.ts`
  holds scripts to it too. A load over its limits fails with that, and is
  not run again.
- **Not as on Cloudflare.** Compatibility dates are not read, nor any flag
  but `nodejs_compat`; the engine is Bun's, not workerd's.
- **On a developer's machine** that is not Linux, `loader/bun/local.ts`
  gives each load a plain process, with nothing between it and the machine.
- **Outbound.** `globalOutbound: null`: none. Left out, as on Cloudflare,
  the network: here the caller's own `fetch`, so the Worker's (or the
  object's namespace's) outbound policy decides where loaded code may go. A
  binding as `globalOutbound` is that binding's `fetch`. WebAssembly
  modules (`{ wasm }`), data, JSON and text modules load as their values.
- **For the caller's own objects**: a Durable Object's fetch to itself (a
  capability calling back into the object that loaded the code, as
  GitSpace's `BrowserSessionCdp` does) is answered in place, and a
  `WebSocketPair` made answering it, or answering a loopback entrypoint's
  `fetch`, is _local_: the caller holds the client's end in this process.

**Decision: two loaders.** Scripts that wait on the caller's functions and
are written out while they wait need an engine whose whole state is a
value: djs. Whole Workers need a whole runtime, and the kernel between them
and the node: Bun, sandboxed as the executors are. workerd did the second
until runtimes built before this; a release carries the caller's side of
the loader it was built with, so nodes still answer `nodeFetch('workerd',
…)` with one (`loader/workerd/`), until every environment has a release
that does not ask for it.

Not carried across (refused, saying so): a bare function (pass an
`RpcTarget` or a binding), and a function or `RpcTarget` the loaded code
returns (Cell holds no stub of loaded code). Nor is a WebSocket in a loaded
Worker's answer: the Worker that loads it has to accept the socket.

`drills/loader.ts` 9–10 (12 of 12 routes), the same probe (`fixtures/loader/probe.ts`) on
real Cloudflare (`drills/loader-record.ts`, recorded in
`fixtures/loader/cloudflare.json`; the `cell-conf-loader` Worker is
deleted after) and on the fleet: nodejs_compat modules and
`AsyncLocalStorage`; no `node:fs` without nodejs_compat; no global fetch
with `globalOutbound: null` (Cloudflare's message); the network with it left
out, a binding as `globalOutbound`, a wasm module; an `RpcTarget` argument
and a `ctx.exports` binding with props called back; a binding's WebSocket
live in loaded code (welcome, echo, close 4001 with its reason); a stream
loaded code returns; a `TypeError` with its message; values with their
types: all as Cloudflare answered. `cloudflare/bun-loader.test.ts` runs
the same kinds against real sandboxed processes, and tries what a load must
not reach. GitSpace's own consumers pass unmodified (`drills/gitspace.ts`,
41 of 41 checks on December 26, 2026 with GitSpace `779fcbbe`; no workerd
process ran): its browser-runner (`@cloudflare/playwright`
connected through `ctx.exports.BrowserSessionCdp`, persistent, its state
kept across runs: check 3b) and its code mode (`runtime-codemode.ts`: a
tool call, a model call and `images.read` through its `RpcTarget` and
`ImageReader`: check 20), and its inference runner (`inference-runner.ts`:
`xxhash.wasm`, nodejs_compat, the model provider reached by the default
outbound, the attempt's stream back) in an agent turn (check 18).

### The app process's sandbox

A Worker's app process (its `fetch`, `queue` and `scheduled` handlers)
starts as an executor does (`executor/src/sandbox.rs`): its own user, PID,
IPC, mount and network namespaces, no capabilities, Landlock, and an
environment of its own. Of the node it sees Bun, the runtime, its
release's bundle, and one directory that holds its sockets (the host
channel, the database proxy, the node's outbound proxy, and the socket it
serves on). It cannot read the fleet's key, the node's run directory,
another environment's bundle or data, or the node's environment variables;
it sees no process but its own; and it has no network but a loopback of
its own. What it sends goes through the node ("Outbound", next).

`drills/workers.ts` asks a Worker on each node what it can see: its
environment holds its sockets, its entry, the Landlock version, `HOME`,
`PATH` and `PWD`; listing `/` is refused; the fleet's key file and the
node's directory are not there; and `/proc` shows two processes.

### Outbound

Where a deployment's code may send is the release's to say, and the node
holds it to that, for every kind of process:

```ts
worker(module, { outbound: { hosts: ['api.stripe.com', '*.example.com'] } }); // its handlers
namespace('agents', { outbound: { hosts: ['api.openai.com'] } }); // its cells
```

| `outbound`         | What it reaches                                                       |
| ------------------ | --------------------------------------------------------------------- |
| `{ hosts: [...] }` | Those hosts: a name, `name:port`, or `*.suffix`                       |
| `'any'`            | Any public address                                                    |
| `'none'`           | Nothing                                                               |
| absent             | Handlers: nothing. A namespace's cells: any public address, as before |

Three rules apply whatever the release says (`executor/src/egress.rs`):

- **The node's own network is not "anywhere".** A name is resolved on
  the node, and the address decides. A loopback, private or carrier-grade
  address is reached only when the release names that host itself
  (`db.internal:5432`, `10.0.0.5:9000`), never under `any` or a wildcard.
- **A cloud's metadata server is never reached**: link-local addresses
  (`169.254.169.254` and the rest of `169.254/16`, `fe80::/10`,
  `fd00:ec2::254`) and the names `metadata.google.internal`,
  `metadata.azure.internal`, `metadata` and `instance-data`, named or not.
- **The connection goes to the address that was checked**, so a name
  cannot answer differently the second time.

An environment narrows what the release allows: with its effects off
(`cell env set --effects off`), nothing is sent except to the hosts it
allows (`--effects-allow`). That now holds for handlers as it did for
cells, which is how a preview can make calls and nothing else.

**How a handler's request leaves.** The app process has no network. The
node runs a proxy for it on a socket in its sandbox, and the process's
`fetch` is Bun's own, sent through that proxy (`executor/egress.ts`):

- an `https://` request is a tunnel (`CONNECT`): the node checks the host,
  connects, and passes bytes; the TLS is between the Worker and the peer;
- an `http://` request is forwarded, with its body and its answer
  streamed;
- a refusal reaches the handler as an error that says why (`outbound:
api.example.com:443 is not among this Worker's outbound hosts`);
- `WebSocket`, and `fetch` with `Upgrade`, are the cell's client over a
  socket the node gives ("Sockets").

Sockets the runtime opens itself (`node:net`, `node:tls`, `node:http`,
`node:https`, `Bun.connect`, Bun's `ws`) are held to the same hosts; see
"Sockets".

Not built: `outbound` for a namespace that says nothing is still "any
public address" (handlers were changed to "nothing"; cells were left, so
that existing deployments keep working); a record of what was refused in
the node's events. A cell's `fetch`, which the node sends, now trusts
`INKIBRA_CELL_CA_FILE` too; no drill covers that.

`drills/outbound.ts`, three nodes, 8 of 8 checks, every peer a server on
the drill's machine and so a private address:

- A handler on each node reaches a host its Worker names. An answer the
  peer streams over a second arrives in five pieces as it is sent, and a
  3 MiB upload goes whole.
- `https://` to a named host, the peer's certificate signed by the drill's
  own authority and checked by the Worker.
- A host the Worker does not name is refused by `http` and by `https`,
  with the reason; the peer hears nothing.
- The metadata server is refused by address and by name, though the
  Worker names both.
- A Worker with `any` does not reach the machine's own network; one that
  declares nothing sends nowhere.
- The process's only interface is `lo`, and without the node's proxy a
  request to the host it may reach through the node fails.
- A Durable Object, by its namespace: a named host is reached, under `any`
  the machine's network is not, the metadata server never.
- With the environment's effects off a handler sends nothing; with one
  host allowed it reaches that one and no other.

### Methods fewer callers may use

A namespace says who may call its cells. A cell type can narrow that for
some of its methods (`CellOptions.restricted`):

```ts
cell(build, {
  id: 'ledger',
  namespace,
  restricted: { close: ['ingress'], settle: ['app'] },
});
```

`ingress` is the node's internal route, which is how an operator's command
arrives; `app` is the deployment's own app process. The node checks it
where it checks the namespace's callers, before the call reaches the cell
(`executor/src/manifest.rs`, `check_method`). The platform's own cells use
it: a queue's operator requests and settlements, and a D1 database's
migration record.

### Vector search (sqlite-vec)

A cell type can ask for [sqlite-vec](https://github.com/asg017/sqlite-vec)
on its connection: `vec0` virtual tables, KNN queries, `vec_each` and the
`vec_*` functions. A Durable Object asks through its class's options:

```ts
worker(module, {
  durableObjects: {
    library: { class: Library, options: { namespace, sqliteVec: true } },
  },
});
// or fromWrangler(wrangler, { classes: { Library: { class: Library, options: { sqliteVec: true } } } })
```

```ts
ctx.storage.sql.exec(
  'CREATE VIRTUAL TABLE docs_vec USING vec0(embedding float[384], kind text, +title text)',
);
ctx.storage.sql.exec(
  'INSERT INTO docs_vec (rowid, embedding, kind, title) VALUES (?, ?, ?, ?)',
  id,
  JSON.stringify(vector),
  kind,
  title,
);
ctx.storage.sql
  .exec(
    "SELECT rowid, title, distance FROM docs_vec WHERE embedding MATCH ? AND k = 10 AND kind = 'x'",
    JSON.stringify(query),
  )
  .toArray();
```

A native cell asks the same way (`cell(build, { id, sqliteVec: true })`).

- **Per cell type, not per Worker.** The option goes into the release's
  manifest (`cells[id].sqliteVec`). The node sends the library's path when
  it assigns a cell of that type, and the executor loads it on that cell's
  connection before cellguard. cellguard allows the `vec0` module only on a
  connection that loaded sqlite-vec first. Any other cell's
  `CREATE VIRTUAL TABLE … USING vec0` is refused (`not authorized`), even
  in the same process. It is not a wrangler compatibility flag: Cloudflare
  refuses flags it does not know, so the same `wrangler.jsonc` would no
  longer deploy there (celld's own V8 cells read a `sqlite_vec` flag).
- **Version:** sqlite-vec 0.1.9, pinned (`sqlite-vec = "=0.1.9"` in
  `Cargo.toml`). It is pre-1.0, and its storage format may change between
  versions. Moving the pin means rehearsing a fork of real cells first.
  The executor's library (`libcellvec`, beside `libcellguard`) is built
  from that crate's C source (`sqlite/build.rs`) without the
  functions that read files (`SQLITE_VEC_OMIT_FS`).
- **What the node does to the cell carries its vectors.** A fork, a
  restore from a checkpoint or a recovery point, a storage migration, a
  checkpoint and an export keep the vec0 tables. The KNN answers are the
  same (`drills/vectors.ts`). A copy that goes through the tables (a fork's
  or a restore's seed) fills each vec0 table through itself and leaves its
  shadow tables (`_info`, `_chunks`, `_rowids`, `_auxiliary`,
  `_vector_chunksNN`, `_metadatachunksNN`, `_metadatatextNN`) to it. A
  vec0 table with a declared primary key is copied by that key, since it
  has no `rowid`.
- **Migrations** may create vec0 tables: a release with a type that asks
  for sqlite-vec checks its migrations with it loaded (`CELL_VEC`, or the
  checkout's build).
- **Turning it off** while a type's cells hold vec0 tables leaves those
  tables unreadable (`no such module: vec0`) until it is on again.
- **The vectors can come from the node.** `env.AI.run('@inkibra/encoders/…',
  { text })` embeds on the node in Workers AI's shape, with no network
  ([embeddings.md](embeddings.md) has a Worker that indexes and searches
  this way, and `drills/embeddings.ts` runs it through a checkpoint, an
  export and a fork).
- **Cloudflare cannot run it.** A Durable Object on Cloudflare cannot load
  an extension, so code that uses vec0 is Cell-only, or needs a fallback
  there ([`web-compatibility.md`](web-compatibility.md)).

### Cron Triggers

A Worker's `scheduled()` handler runs once for each occurrence of each
expression in `triggers.crons`, once for the whole fleet:

```ts
worker(module, { triggers: { crons: ['*/5 * * * *', '0 9 * * MON-FRI'] } });
```

**How.** The schedule is one cell of the deployment (`cron`, key
`schedule`), and its alarm is the next occurrence. The fleet's ownership
of that one cell is what makes a trigger fire once and not once per node.
The cell's class is celld's own (`crates/celld/js/services/cron.js`,
moved out of celld's harness unchanged), and its decisions are celld's
Rust (`celld_logic::cron`: the syntax, which expressions an occurrence
belongs to, the retry backoff), loaded into the cell's process from
`libcellpolicy.so`, as the Queue cell's are. `cloudflare/cron.ts` is the
host: it arms the cell when a release lands (`onDeploy`) and hands each
occurrence to the Worker's app process, where the handler runs.

- **Each expression is its own invocation**, with `controller.cron` and
  `controller.scheduledTime` (the minute, also on a late run or a retry).
- **A handler that throws is tried again** for the same occurrence with
  the alarm's backoff (about 4 s the first time), unless it called
  `controller.noRetry()`. A retry never outlasts the next occurrence.
- **The occurrence waits for `ctx.waitUntil` work.**
- **Every environment has its own schedule**, a cell of its own, and a
  preview's fires like any other. A release says what each environment
  runs by giving `crons` as a function of the environment:

  ```ts
  triggers: {
    crons: ({ name }) => (name === 'main' ? ['*/5 * * * *'] : []);
  }
  ```

  An environment given none has no schedule (`drills/operate.ts` deploys
  one release to `main` and to `pr-7`, and `pr-7` has none).

- **A release changes the schedule.** The cell reads the expressions of
  the release it runs, so a new release's expressions take effect when it
  lands, and a release with none retires the cell. An expression that does
  not parse fails the release's `onDeploy`, which the node reports
  (`deploy` event, `CRON_ERROR`); the Worker itself still deploys.
- **A node that dies loses no occurrence, but the next one is late.**
  Nothing calls the schedule's cell, so its alarm is found by the fleet's
  waker, which looks once a minute (`CELLD_WAKER_TICK_MS`) for due alarms
  of cells whose node is gone. The occurrence that was due then runs on
  another node. In two runs of the drill that took 93 s and 134 s from the
  minute it was due.

An operator has `cell cron list` and `cell cron trigger` ("Operator
commands", below). Not built: a time limit for the handler other than the
alarm's own.

A defect this found, fixed: `onDeploy` could run a release's hook on the
previous release's code, because the node asked a cell that had not yet
moved to the new release, and the cell then recorded the release as
handled. A cell now refuses a deploy call for a release other than the one
it runs (`RELEASE_NOT_HERE`), and the node asks again after it has moved.

`drills/cron.ts`, three nodes, 7 of 7 checks, about seven minutes (a
cron's smallest step is a minute):

- A release with `* * * * *` and `*/2 * * * *` lands; all three nodes ask
  the schedule to arm and it arms once.
- Each of two minutes runs once, 7 ms after the minute; the even minute
  runs both expressions; `waitUntil` work ran for each.
- A handler made to fail once ran again for the same minute, 4 s later.
- The node with the schedule's cell is killed: the minute that was due
  runs on another node, 93 s late (134 s in another run).
- A release with no expressions: the next minute runs nothing.
- A release with `every minute` as an expression reports `CRON_ERROR`.

`cloudflare/cron.test.ts` covers the schedule's rules without a fleet (7
tests, celld's class and Rust under a set clock).

### Workflows

Cloudflare Workflows: a Worker's `WorkflowEntrypoint` class, and a binding
that creates and manages its instances.

```ts
worker(module, {
  bindings: { FULFILMENT: { $binding: 'workflow', workflow: 'fulfilment' } },
  workflows: { classes: { fulfilment: Fulfilment } },
});
```

**How.** The engine is celld's own (`crates/celld/js/services/workflow.js`,
about 1,500 lines moved out of celld's harness unchanged), hosted by
`cloudflare/workflows.ts`. An instance is one cell of the deployment (type
`cf-workflow`, key `<workflow>.<instance id>`), so it has one owner on the
fleet and its storage is replicated like any cell's.

- **`run()` starts from the top on every resume.** Each `step.do` keeps
  its result in the cell's storage; a finished step answers from there and
  its code does not run again. What it returned keeps its types (a `Date`,
  a `Map`, bytes).
- **A sleep, a retry's wait and a wait for an event are the cell's
  alarm.** Nothing runs while an instance waits, and its process can go.
- **A step is at least once.** A step whose node dies while it runs is run
  again on another node; the steps before it are not.
- **A step runs in the cell's process**, which has no network of its own.
  Its `fetch` goes through the node, held until the instance's writes are
  durable, to the hosts its namespace allows. That is stricter than a
  `fetch` handler, which runs in the app process.
- **A release changes the code an instance runs.** An instance that wakes
  after a release replays in the new release's code against the results
  its finished steps left. As on Cloudflare, a step that is renamed or
  reordered no longer matches what was kept.
- **The binding** is celld's client: `create`, `createBatch`, `get`, and an
  instance's `status`, `sendEvent`, `pause`, `resume`, `restart` and
  `terminate`. With `service: 'other'` it is another deployment's workflow.

Limits, as celld's: 1 MiB for a step's result, an event's payload and the
params; 10,000 retries a step; 365 days for a sleep or a wait; an ended
instance is kept 30 days. Ours: a workflow's name is at most 59 characters
(with a 100-character instance id it must fit a cell's key). One stretch of
work between two waits is one alarm, which the node gives 15 minutes.

An operator has `cell workflow list|status|trigger|send-event|pause|
resume|restart|terminate` ("Operator commands", below).

`drills/workflows.ts`, three nodes, 8 of 8 checks:

- An instance made through each node runs its three steps once each and
  completes, and every node answers its status. A taken id is refused; an
  id nobody made is not an instance.
- A charge that fails twice goes through on the third try; a
  `NonRetryableError` is not retried and the instance ends errored.
- An instance sleeps 3 s, then waits for an event, which arrives through
  another node.
- A paused instance does not go on when its sleep ends, and does after
  resume. A terminated one never runs its last step.
- The node with a waiting instance is killed. An event sent through
  another node is refused until the fleet has noticed the node is gone
  (11 s), then accepted, and the instance finishes there without repeating
  a step.
- The node is killed while a step runs: that step runs again on another
  node, the two before it do not, and the instance completes 15 s after
  the kill (17 s in another run).
- A release lands while an instance sleeps: it wakes in the new release's
  code and runs its last step there, with what the old release's steps
  returned.

`cloudflare/workflows.test.ts` covers the engine on a cell's state without
a fleet (5 tests: types, retries, sleep and events across a lost process,
a wait that times out, pause, terminate, a nested step, a result that does
not clone, an undeclared workflow).

### Outbound WebSockets

A cell can hold a WebSocket to a peer outside the fleet, in both forms
Cloudflare has:

```ts
const socket = new WebSocket('wss://speech.example.com/v1/stream', ['v2']);

const response = await fetch('https://speech.example.com/v1/stream', {
  headers: { Upgrade: 'websocket', Authorization: `Bearer ${env.KEY}` },
});
response.webSocket.accept();
```

**How.** A cell has no network. The node opens the connection for it, as
it does for `connect()`, and the cell speaks the WebSocket protocol over
that stream itself (`cloudflare/outbound-websocket.ts`). So a WebSocket
has what any of a cell's sockets has:

- **Where it may go** is the namespace's `outbound` hosts, and the
  environment's effects switch.
- **Opening it and every frame sent are outputs**: held until the cell's
  storage writes before them are durable, and released in the order sent.
- **What the peer sends** resumes the cell through its input gate, also
  when the object is doing nothing else.
- **`wss://`** is TLS made by the cell's process over the node's
  connection, as for any of its sockets ("Sockets").

A Worker's app process uses the same client over a socket the node
gives it ("Sockets"), for `WebSocket` and for `fetch` with `Upgrade`.

**Its life.**

- **An open socket keeps its environment awake** on that node, past the
  idle time.
- **A release ends it by default.** The cell moves to the new release's
  code, which never had the socket; the peer sees the connection end
  without a close frame. A namespace can hold instead:

  ```ts
  namespace('calls', { sockets: { onRelease: 'hold', holdMs: 600_000 } });
  ```

  A cell of it with a socket open stays on its release until the socket
  closes, or `holdMs` passes (15 minutes when absent), then moves. The
  node records `release-held` and, on the move, how long it waited.

- **A node that dies takes it.** The cell starts on another node with no
  socket, and the application connects again, as after a Durable Object's
  eviction on Cloudflare.

**What a frame costs.** `drills/websockets.ts` sends 250 frames of 160
bytes at 50 a second to an echo server and times each to its echo:

| The object, while it streams    | Median  | 95th    | Longest |
| ------------------------------- | ------- | ------- | ------- |
| writes nothing                  | 0.74 ms | 1.0 ms  | 3.4 ms  |
| writes to storage once a second | 0.68 ms | 0.95 ms | 11 ms   |
| writes ten times a second       | 405 ms  | 535 ms  | 612 ms  |
| writes before every frame       | 416 ms  | 541 ms  | 606 ms  |

(These are on the socket the node makes for the connection, "Sockets".
On the cell's message channel, as it was before, the first two rows were
0.65 and 0.60 ms: the difference is the node asking the executor for the
cell's write position as each batch arrives.)

A frame sent after a storage write waits for that write to be durable,
and a cell's writes are made durable at most every 250 ms
(`CELLD_LTX_CELL_MIN_PUT_MS`, a floor on how often one cell uploads, there
to bound what a busy cell costs in bucket requests). A cell that writes
now and then pays one upload (11 ms here). One that writes faster than the
floor has every frame wait one or two rounds of it. With the floor at 0
the last row is 6.7 ms at the median and 8 ms at the 95th, for an upload
per write. So an object that streams audio should keep storage writes off
the path of its frames, or batch them; a fleet whose objects cannot
should lower the floor and pay for the uploads.

Two defects this found, both fixed. Frames queued behind a held one were
ticketed when they reached the front of the queue, with every write made
since, so a writing object's frames never caught up until it stopped
writing (the first measurement of the last two rows was 3 s at the median
and 5 s at the longest, for a 5 s stream). Frames now carry the position
they were sent at (`CellSocket.send`), and the node proves the newest
waiting frame first, which covers the ones before it. The same ordering
was applied to the frames a cell sends on a client's WebSocket.

Not built: `permessage-deflate`; a public
`wss://` way in for browsers and carriers (ingress); a close frame to the
peer when a release or an eviction ends the socket.

`drills/websockets.ts`, three nodes, 11 of 11 checks:

- An object on each node opens a WebSocket: a subprotocol is agreed, the
  peer's greeting arrives, and text goes and comes back.
- `wss://` to a peer whose certificate the drill's own authority signed
  for `localhost`: accepted by that name, refused by `127.0.0.1`.
- `fetch` with `Upgrade`: the `Authorization` header reaches the peer, and
  the greeting that arrived before `accept()` is heard; a peer that
  answers 401 is an ordinary response.
- A host the namespace does not list is refused, and every host for a
  namespace with no outbound.
- The peer speaks while the object is idle: the object hears it.
- The four streams above.
- The Worker's own `fetch` handler opens one from the app process.
- With a socket open, the environment stays up on its node for 14 s with
  an idle time of 8 s, the object as it was; after the socket closes, the
  environment rests.
- A release: a session's socket ends and it runs the new code; a session
  whose namespace holds stays on the old code with its socket working,
  and moves when it closes the socket; one that holds for six seconds is
  moved after them.
- The node is killed: the peer sees the connection end, and the session
  on another node has no socket.

`cloudflare/outbound-websocket.test.ts` covers the protocol against a real
server without a fleet (3 tests: every frame length, a ping, close codes
both ways, a peer that is not there, a peer that refuses, the upgraded
`fetch`).

### Sockets

A process on a node, a Worker's app or a cell's executor, has no network.
What it has is a place of its own that leads to one destination, and the
node carries what is written there to the host that was asked for, if the
release may reach it.

So nothing speaks for a socket. The clients are Bun's own, pointed at
that place instead of at the host: the TLS, the buffering and the errors
are the runtime's, and the node sees the bytes (ciphertext, under TLS).

| The code uses                                   | In a handler                                          | In a cell                                                                         |
| ----------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| `fetch`                                         | Bun's, through the node's proxy                       | Bun's, through the process's proxy, after the node admits and records the request |
| `Bun.fetch`                                     | Bun's, through the node's proxy                       | Not carried                                                                       |
| `WebSocket`, `fetch` with `Upgrade`             | The adapter's client, over a socket below             | The adapter's client, over a socket below                                         |
| `ws` by name (Bun's own)                        | Bun's, through the node's proxy                       | Bun's, through the process's proxy                                                |
| `connect()` from `cloudflare:sockets`           | Over a socket below                                   | Over a socket below                                                               |
| `node:net`, `node:tls`                          | Bun's, to a socket the node gives for the destination | Bun's, to a socket the node gives for the connection                              |
| `node:http`, `node:https` clients, SDKs on them | The same                                              | The same                                                                          |
| `Bun.connect` (with `tls`, `upgradeTLS`)        | The same                                              | The same                                                                          |
| Bun's S3 client                                 | Through the node's proxy; see below                   | Refused: bind the bucket as `r2`                                                  |
| `SQL` by URL, `Bun.redis`, UDP, servers         | Not carried                                           | Not carried                                                                       |

**In a handler** (`executor/egress.ts`, `executor/src/egress.rs`):

- The first time code opens a socket to `host:port`, the process asks the
  node for it. The node checks the release's `outbound` hosts and answers
  with a Unix socket in the sandbox that leads to that destination and
  nowhere else. Bun's socket connects to that. Each connection to it is
  checked again and goes to the address that was checked.
- A process has at most 256 such destinations.
- Clients that take a proxy (`fetch`, `Bun.fetch`, the S3 client, Bun's
  `ws`) are given the node's, by option or through `HTTP_PROXY` and
  `HTTPS_PROXY`, which the process sets before the deployment's code loads.

**In a cell** (`executor/sockets.ts`, `direct_socket` in `executor/src/host.rs`):

- Code opening a socket asks the node for it, as that cell. The node
  checks the namespace's `outbound` hosts, connects, and makes a Unix
  socket beside the executor's channel that takes this one connection.
  Bun's socket connects to that: the bytes do not cross the channel or
  pass through JavaScript.
- What the cell writes there is its output. As each batch arrives the
  node asks the executor for the cell's write position (as it does for a
  database session's bytes), and holds the batch until that is durable.
  The position is taken after the write was made, so a batch can wait
  for more than it must, never less.
- What the peer sends goes straight to the process, and the socket's
  events are delivered through the cell's input gate: for `node:net` by
  wrapping the socket's `emit`, for `Bun.connect` by wrapping its
  handlers.
- `connect()` and the adapter's `WebSocket` are these sockets too, so a
  cell has one way out. A WebSocket's connection is marked as one: it
  keeps its environment awake, and a release closes or holds for it.
- Bun's clients that take a proxy get the executor's own
  (`cell/ws-carry.ts`): a listener on its loopback that reads the
  request for a tunnel (or a plain `http://` request), asks the node for
  a socket as the cell the request's credentials name, and copies bytes
  between the two. They pass through JavaScript once and are not
  encoded. Bun's `ws` uses it.
- A node with direct sockets switched off
  (`INKIBRA_CELL_DIRECT_SOCKETS=0`) carries every socket on the cell's
  message channel instead, as before.

**A cell's `fetch`.** It is Bun's own, through the executor's proxy
(`streamedFetch` in `executor/shim.ts`): the request and the answer
stream, TLS is the process's, and Bun keeps a cell's connections to a
host between its requests. It goes in two steps:

1. **The node is asked first**, on the cell's channel, as for a request
   it would send itself. It checks where the request goes, holds it until
   the cell's storage writes before it are durable, checks the cell still
   owns itself, and records the request (with its id, where it has one).
   It answers with the headers the request is to carry: `x-cell-release`
   (which output of the cell this is), `x-cell-executor` and
   `x-cell-node`. Where the node's operator routes the URL elsewhere
   (`INKIBRA_CELL_OUTBOUND_REWRITE`), it says where, and lets the cell
   connect there. (A cell's WebSocket is its own connection: the cell is
   told the node's routes and routes the URL itself, `wss:` as `https:`.)
2. **The cell sends it**, on a socket the node gives it and gates as any
   of the cell's sockets. The answer, and each piece of its body, reaches
   the cell through its input gate.

So what the node proved and recorded for a request before is proved and
recorded still; what changed is who writes the bytes. Two things differ:

- A request is no longer one output that leaves whole or not at all: a
  cell fenced while it uploads leaves a request cut short, which a server
  refuses.
- The node does not see an `https://` request's path or body, only that
  the cell asked leave for that URL.

`INKIBRA_CELL_FETCH=whole` on a node has it send each request itself,
whole, as before. It is there to compare against, and to be removed.

`drills/outbound.ts` passes both ways (`FETCH=whole`), and measures a
Durable Object's `fetch` to a peer on the same machine, 40 requests each:

|                                          | Bun's own (now)             | Sent whole by the node (before) |
| ---------------------------------------- | --------------------------- | ------------------------------- |
| An answer sent in five pieces over 0.8 s | arrives as five, over 0.8 s | arrives as one piece            |
| `http://` request, median                | 2.7 ms                      | 1.7 ms                          |
| `https://` request, median               | 2.2 ms                      | 2.3 ms                          |

The `http://` millisecond is the question to the node and the proxy's
reading of the request. Plain requests share a connection to their host,
as `https://` ones do.

Not run on it: the Rust scenario harnesses and the soak, whose stand-ins
read those headers.

`drills/socket-paths.ts` measures the paths against a plain echo peer on
the same machine: 200 round trips of 64 bytes, then 32 MiB there and
back. One run each.

| From           | API           | Path                     | Round trip, median | Bulk             |
| -------------- | ------------- | ------------------------ | ------------------ | ---------------- |
| Handler        | `node:net`    | Node's socket            | 0.14 ms            | 217 MiB/s        |
| Handler        | `Bun.connect` | Node's socket            | 0.10 ms            | 379 MiB/s        |
| Handler        | `connect()`   | Node's socket            | 0.13 ms            | 514 MiB/s        |
| Durable Object | `node:net`    | Direct                   | 0.36 ms            | 170 MiB/s        |
| Durable Object | `Bun.connect` | Direct                   | 0.32 ms            | 391 MiB/s        |
| Durable Object | `connect()`   | Direct                   | 0.32 ms            | 407 MiB/s        |
| Durable Object | `node:net`    | Relay                    | 0.43 ms            | 92 MiB/s         |
| Durable Object | `Bun.connect` | Relay                    | 0.38 ms            | 159 MiB/s        |
| Durable Object | `connect()`   | Relay                    | 0.39 ms            | 103 MiB/s        |
| Durable Object | `connect()`   | Message channel (before) | 0.26 to 0.29 ms    | 144 to 155 MiB/s |

An object that writes its storage before each round trip takes about
270 ms a round trip on every path: the upload floor ("Outbound
WebSockets"). `node:net`'s bulk figure is low in a handler too; the
measurement writes without waiting, and that was not looked into.

**The name.** The bytes go to a local place, so the runtime would check
the peer's certificate against that place. The routing gives it the name
that was asked for instead (`cell/native-sockets.ts`): the server name,
and an identity check against the host or address asked for, wrapping the
caller's own check if it gave one. A peer reached by its address whose
certificate names it otherwise is refused, by `node:https` and by
`Bun.connect`, in a handler and in a cell.

**Certificates.** The process trusts the public roots, and the
authorities in the node's `INKIBRA_CELL_CA_FILE` (PEM) if that is set:
the node shows the file inside each sandbox and names it in
`NODE_EXTRA_CA_CERTS`. That is a setting of the node, for every
deployment on it. Code that passes `rejectUnauthorized: false` or its own
`ca` gets what it asked for.

**`ws` by name.** In Bun the name is built in, and neither a bundler
setting nor a plugin resolves it to anything else. So a release's files
are read as they are loaded (`executor/ws-imports.ts`), and each
`import … from 'ws'`, `require('ws')` and `import('ws')` asks for
`executor/ws.cjs` instead: Bun's `ws`, with each WebSocket given a proxy.
The `ws` package itself, bundled by its file (`ws/wrapper.mjs`), works
too, over `node:https`.

**A bucket is the node's.** An app reaches a bucket through a declared
store (`objectStore()`, bound as `{ $binding: 'r2', objectStore: 'name' }`):
the node holds its keys and does each operation. A binding that gives a
bucket's settings and keys inline, and Bun's own `S3Client` (`$binding:
's3'`, which signs with the keys in the process), are refused, with the
reason: no process holds a store's credentials.

What does not work:

- **`Bun.fetch` in a cell.** It cannot be replaced, and a cell's `fetch`
  is the node's to send. The global `fetch` is the one to use.
- **`SQL` by URL and `Bun.redis`.** A database goes through its binding,
  which is Bun's `SQL` over the node's socket. There is no Redis binding.
- **Names resolved by the process.** Names are resolved on the node. A
  library that looks a name up itself and connects by address is held to
  that address, which the release would have to name.
- **Worker threads and child processes.** The routing is installed in the
  main thread. Elsewhere there is no network, so they reach nothing.
- **UDP, and listening for connections.**
- **Per-deployment authorities.**
- **Packages installed at run time.** Every process now starts with
  Bun's `--no-install`. Bun otherwise looks for a package to install when
  an import fails, with its own HTTP client, while the importing thread
  waits. With the proxy in the environment that client reached the
  process's own listener, which the waiting thread could not serve: a
  request whose code tried an optional import never answered (found by
  the front-door drill).
- **Refusals after the first.** When a destination a handler already has
  a socket for is refused later (its environment's effects were switched
  off), the connection is closed without the reason.

`drills/sockets.ts`, three nodes, 14 of 14 checks, each from a handler and
from a Durable Object unless it says otherwise, the peers on the drill's
machine under a private authority:

| #   | Check                                                                                                        | Result |
| --- | ------------------------------------------------------------------------------------------------------------ | ------ |
| 1   | `node:https` POST, the peer trusted through the node's authority file                                        | pass   |
| 2   | Stripe SDK with its Node HTTP client                                                                         | pass   |
| 3   | `ws` package (by file) over `wss://`                                                                         | pass   |
| 3   | `ws` by name: emitted, listener and property events, a ping, a clean close                                   | pass   |
| 3   | `ws` by name to a host not named: refused with the node's reason                                             | pass   |
| 4   | postgres.js over `node:net` to a real Postgres                                                               | pass   |
| 5   | STARTTLS by `tls.connect({ socket })`                                                                        | pass   |
| 5   | STARTTLS by `connect()` and `startTls()`                                                                     | pass   |
| 6   | `connect()` with TLS from the first byte                                                                     | pass   |
| 6   | `Bun.connect` with TLS                                                                                       | pass   |
| 6   | `Bun.fetch`: carried in a handler, reaches nothing in a cell                                                 | pass   |
| 6   | A peer by address with a certificate for another name: refused four ways                                     | pass   |
| 7   | A host the release does not name is refused, with the reason                                                 | pass   |
| 8   | Bun's S3 client in a handler (12 MiB in parts); the same bucket by R2 in a Durable Object; refused in a cell | pass   |

`cell/node-sockets.test.ts` covers the libraries in one process, and
`executor/ws-imports.test.ts` what is and is not rewritten.

### Browser

A Worker gets Cloudflare's Browser Run binding (Browser Rendering) as
`{ $binding: 'browser' }`, or from a wrangler file's
`browser = { binding = "BROWSER" }`. Cloudflare's own libraries,
`@cloudflare/puppeteer` 2.0.1 and `@cloudflare/playwright` 1.4.0, use it
unchanged, and so does code that speaks the wire itself (GitSpace's
`browser-cdp.ts`):

```ts
worker(module, {
  bindings: { BROWSER: { $binding: 'browser' } },
  // The image each session runs: this package's browser/Dockerfile.
  browser: { image: 'packages/inkibra-cell/browser/Dockerfile' },
});

const browser = await puppeteer.launch(env.BROWSER);
const acquired = await env.BROWSER.fetch(
  'https://browser.internal/v1/devtools/browser?keep_alive=600000',
  { method: 'POST' },
);
const { sessionId } = await acquired.json();
const upgraded = await env.BROWSER.fetch(
  `https://browser.internal/v1/devtools/browser/${sessionId}`,
  { headers: { Upgrade: 'websocket' } },
);
upgraded.webSocket.accept(); // raw CDP, JSON text frames
```

**The spec is Cloudflare's binding, as measured.** A probe Worker
(`drills/fixtures/browser/probe.ts`) runs unchanged on real Cloudflare
(`bun drills/browser-cloudflare.ts deploy`, a `cell-conf-browser` Worker
with a `browser` binding) and on a Cell fleet, and
`drills/browser-conformance.ts` holds both to the same expectations. What
Cloudflare does, measured on 2026-11-25:

| Wire                                                   | Cloudflare                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/devtools/browser?keep_alive=N`               | 200 `{ sessionId, webSocketDebuggerUrl }`, about 0.5-1 s                                                                                                                                                                                                                                    |
| `keep_alive` outside 10 000-1 200 000, or not a number | 400 `{"success":false,"errors":[{"code":7001,"message":"Too small: expected number to be >=10000","path":["query","keep_alive"]}],"result":{}}` (`Too big: ... <=1200000`, `Invalid input: expected number, received NaN`)                                                                  |
| upgrade `/v1/devtools/browser/<id>`                    | 101; raw CDP; any number of clients at once (500 measured)                                                                                                                                                                                                                                  |
| ... an unknown id / not a UUID / a closed session      | 404 `Browser session not found for session id <id>` / 400 `Invalid UUID` (path `params.session_id`) / 410 `Browser session is already closed`                                                                                                                                               |
| upgrade `/v1/devtools/browser` (no id)                 | acquires and connects; the session outlives the client                                                                                                                                                                                                                                      |
| `?browser=`                                            | `kitesurf` only (400 `Invalid input: expected "kitesurf"` otherwise)                                                                                                                                                                                                                        |
| `GET /v1/sessions`                                     | `{ sessions: [{ sessionId, startTime, connectionId?, connectionStartTime? }] }`                                                                                                                                                                                                             |
| `GET /v1/history`                                      | newest first, the open sessions too; `closeReason` 1 `NormalClosure`, 2 `BrowserIdle`, 4 `ChromiumCrashed`                                                                                                                                                                                  |
| `GET /v1/limits`                                       | `{ activeSessions: [{ id }], maxConcurrentSessions: 200, allowedBrowserAcquisitions: 10, timeUntilNextAllowedBrowserAcquisition: 0 }`                                                                                                                                                       |
| new sessions                                           | 10 at once, then 3 a second; over that 429 `Rate limit exceeded`, `Retry-After: 1`                                                                                                                                                                                                          |
| `Browser.close` from any client                        | answered `{ id, result: {} }`; that client's socket closes 1000, every other client's 1005; NormalClosure                                                                                                                                                                                   |
| no command for `keep_alive`                            | the session ends (BrowserIdle) within a few seconds of it; connected clients see 1005; any command resets it                                                                                                                                                                                |
| `Browser.crash`                                        | clients see 1005; ChromiumCrashed                                                                                                                                                                                                                                                           |
| `/v1/devtools/browser/<id>/json/*` through the binding | 404 `{"error":"Failed to get browser version: 404"}` (the REST API's paths, not the binding's)                                                                                                                                                                                              |
| RPC                                                    | `acquire`, `launch` and `connectSession` (`webSocket`: a Fetcher pinned to the session), `listSessions`, `history`, `limits`, `getSession` and `closeSession` (`{ status: 'closed' }`), `devtools.getVersion/listTargets/...`; errors `BrowserBindingError: Session not found (status=404)` |
| the browser                                            | Chrome 152.0.7977.64 (`HeadlessChrome/152.0.0.0` user agent), one `about:blank` page at start                                                                                                                                                                                               |

**How.** Two cell types, which `worker()` registers when a binding is a
`browser` (`cloudflare/browser.ts`):

- **`browser-run:registry`**, one per environment, counts what Cloudflare
  counts per account: sessions open (200) and new sessions (a token
  bucket, 10 deep, 3 a second), and keeps the history (1 000 ended
  sessions). An acquisition is counted and recorded in one go; the caller
  then starts the session's cell. A reservation whose session never
  confirms it started ends after the start timeout (the registry's alarm).
  (The registry never calls a session: the session reports to it, and a
  call back along the same chain is refused as a cycle.)
- **`browser-session:<id>`**, one per browser, runs Chrome as its
  container (`browser/Dockerfile`: Chrome for Testing 152.0.7977.64, the
  build Cloudflare reports, in new headless mode, DevTools on port 9222)
  and holds each client's CDP WebSocket to it
  (`state.container.getTcpPort(9222).fetch` with `Upgrade`). Any client's
  frame is activity; the cell's alarm ends the session after `keep_alive`
  without any. It answers `Browser.close` itself and ends the session for
  every client. Chrome exiting (`monitor()`), or being gone when the cell
  next runs because its node was lost, ends it as ChromiumCrashed. A
  start fails fast: the start timeout (120 s) is for fetching the image,
  and once the node says the container runs but refuses port 9222, Chrome
  (about 0.5 s) has 30 s more; the image itself ends a Chrome that has not
  opened DevTools in 30 s (`CHROME_READY_S`), which the session sees at
  once. Either answers 500 `Unable to start the browser: ...`.

**A warm pool** (`browser.limits.warmPool`, default 0) keeps that many
browsers started and unclaimed on the environment's nodes, so an
acquisition need not wait the 3-5 s a browser takes to start: it takes one (its `keep_alive`
starts then) and its caller starts the replacement. Pool browsers are not
listed, counted or in the history until taken.

**A session's cell stays on its node** while its Chrome runs: the
fleet's balancing never hands a cell with a running container to a peer
(`Event::Rebalance { keep }`), since the container cannot follow it, and
Cloudflare does not move such an object either. Only losing the node
moves it (and ends the session).

A client's socket belongs to the caller, a Worker's app process or a
Durable Object's cell: what it sends is a call to the session cell, and
what Chrome sends comes back by long poll. Each caller process has one
relay a session for all of its sockets there, so a hundred clients are
two calls in flight, not two hundred.

**Differences from Cloudflare, and why.**

- **Limits are per environment**, not per account: each environment has
  its own registry. `limits.allowedBrowserAcquisitions` and
  `timeUntilNextAllowedBrowserAcquisition` are the bucket's live values
  (Cloudflare reported 10 and 0 even right after it refused for rate). A
  refusal for concurrency says `Too many concurrent browser sessions`;
  Cloudflare's text for it was not measured (it needs 200 browsers).
- **Starting a browser takes 3-5 s** on a node with the image (Cloudflare:
  0.5-1 s from a warm pool), longer where the node first loads the image.
- **`kitesurf`** (Cloudflare's own lightweight browser) is not available: 501. **`recording`, `guardrails` and `outboundByHost`** are refused
  with 400 rather than ignored; `location` and `lab` are accepted (one
  pool, one region). `quickAction()`, `script()` and `getLiveView()`
  reject (501).
- **`webSocketDebuggerUrl`** names `wss://browser.internal/...`; there is
  no public DevTools endpoint (Cloudflare's REST form,
  `api.cloudflare.com/.../browser-run/devtools/...`, and its live-view
  URLs).
- **Close reasons 3 and 5** (Connection error, Session evicted) are not
  produced: Cloudflare's numbers for them were not measured. A lost node
  is ChromiumCrashed (its browser is gone).
- The idle check is exact (`keep_alive` after the last command);
  Cloudflare's runs a few seconds late.

**Tests.** `bun drills/browser-conformance.ts` against Cloudflare: 27 of
27 (Cloudflare's reuse-sessions example is skipped there while the
account has other sessions open, since it would connect to them). `bun
drills/browser.ts` on a three-node fleet: the same 27 scenarios, including
that example and GitSpace's raw path from inside a Durable Object; a
resting session kept on its node while the fleet balances; Chrome killed
mid-session (1005, ChromiumCrashed, 410 after); the node holding a session
lost (a returning client is refused 410 within about 11 s and the history
says ChromiumCrashed); a warm pool of 2 (an acquisition in 31 ms against
4.7 s cold); and nothing left running after.

### Logs

What an environment's code prints (`console.log` in a handler, a Durable
Object, a workflow step; a logging library's lines) goes to its process's
output. Each node follows its processes' output twice a second and does
two things with each line (`BunEngine::collect_logs`):

- **Keeps the latest to hand** (5,000 lines an environment), which `cell
tail` asks the nodes for and follows.
- **Writes them to the deployment's store** every five seconds
  (`INKIBRA_CELL_LOG_FLUSH_MS`), as
  `envs/<environment>/logs/<day>/<hour>/<node>-<time>.jsonl`. `cell logs`
  reads those. A node that is lost takes at most its last five seconds of
  output with it; an environment that stops writes what is left first.

```
cell tail --deployment shop --env main --nodes 10.0.0.4:7001,10.0.0.5:7001 --since 1m
cell logs --deployment shop --env pr-12 --since 2h --grep ERROR
```

A line carries the node that read it, whether a handler's process printed
it (`app`) or one running cells (`cell`), the process and its release, and
a time: the line's own `time` when it is a JSON log line with one, else
when the node read it (within half a second). An environment's lines are
its own: they are kept under the environment, in its deployment's store.

Not built: which cell printed a line (a process can hold several);
levels; removing old log objects (a bucket lifecycle rule does it); a
limit on how much an environment may print.

`drills/logs.ts`, three nodes, 5 of 5 checks: a handler's line from each
node and an object's from the node that has it, each marked with where it
was printed; a tail that has read them given only what is printed after;
the same lines in the store a second later (the drill writes every
second), by `--grep` too, a structured line at its own time; a preview
environment's lines apart from main's; and after the node that printed
them is killed, none of its lines from the nodes that remain and all of
them from the store.

### Operator commands

What an operator can ask of the platform's cells, beyond releases and
environments. Each operation is a call to the cell through a node's
internal listener (`--nodes`), so the cell's namespace must admit
`ingress`; each listing reads the fleet's bucket and needs no node.

| Service           | Commands                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workflows         | `cell workflow list NAME`, `status`, `trigger [--id] [--params JSON]`, `send-event --type T [--payload JSON]`, `pause`, `resume`, `restart`, `terminate` |
| KV                | `cell kv namespaces`, `list NS [--prefix]`, `get NS KEY`, `put NS KEY (VALUE \| --file F)`, `delete NS KEY`                                              |
| Cron              | `cell cron list` (the expressions, and when the schedule next wakes), `cell cron trigger [EXPRESSION]`                                                   |
| Queues            | `cell queue list`, and `info`, `pause`, `resume`, `purge`, `peek`, `redrive`                                                                             |
| D1                | `cell d1 list`, `execute`, `migrations apply`, `migrations list`                                                                                         |
| Any               | `cell cells list --type TYPE`: the keys of the environment's cells of a type                                                                             |
| Logs              | `cell tail` (from the nodes, as printed), `cell logs` (from the store)                                                                                   |
| One cell          | `cell inspect SCOPE --nodes A,B,C`: where it runs, what holds it up, what the store has (below)                                                          |
| Placement         | `cell evict SCOPE ... --nodes A,B,C` (puts a cell to sleep on its node), `cell rebalance pause --reason WHY \| resume \| status --fleet F`               |
| One cell, stopped | `cell stop SCOPE --reason WHY [--for 2h]`, `cell start SCOPE` (below)                                                                                    |

The Workflows and KV commands are the Worker's own bindings (celld's
clients) pointed at the operator's route, so they do what `env.MY_WORKFLOW`
and `env.KV` do (`cli/operate.ts`). `cron trigger` runs `scheduled()` now
for one expression or each, outside the schedule: it is not retried and
moves no alarm. `cron list`, `cron trigger`, a queue's operations and a D1
database's migration record are the operator's alone (restricted methods,
above).

`workflow list` asks each cell of the workflow for its status. A cell
exists from the first time anything asks it something, so an id somebody
asked about and nobody made has a cell too; the listing leaves those out,
and says how many cells it looked at.

`cell tail` and `cell logs` are under "Logs", above. Not built: listing a
release's assets and removing bodies no release names, and commands for
containers.

**`cell inspect SCOPE --nodes A,B,C`** (`cli/inspect.ts`, #1482) looks at
one cell without waking or changing it. Every node is asked
(`/cell-inspect/SCOPE` on its internal listener), and one of them also
reads the bucket. The answer leads with a line and a list:

- `state`: `running` on a node, `resting` (the bucket holds it and no
  node runs it) or `unknown`;
- `summary`: for example "running on node-2, epoch 14, release 3f2a…, 2
  calls in flight, being paged in";
- `problems`: what keeps the cell from answering, as the nodes report it:
  its storage could not be brought to the head (and whether it is tried
  again or waits for a release); a release switch left it without an
  executor; a release is waiting on its outbound WebSocket; more than one
  node runs it; a node that did not answer.

Under those, per node: the epoch, release, process and calls in flight;
its alarm; its storage position; what the node's replication holds (the
chain its epoch continues, the pages still to fetch for a cell being
paged in, an image kept from a closed epoch, a copy built for a handoff);
and the last 25 events the node recorded for it. From the bucket: the
owner record, the newest twelve epochs with what each holds and which is a
base, and whether a recovery pin keeps the older ones.

Not in it yet: each call's URL and recent outputs (the node is told them
and does not keep them), the cell's sockets by destination, and its
storage size as the application sees it. The route presents nothing, like
the node's other operator routes: it is reachable only inside the fleet's
network.

**`cell evict SCOPE ...`** finds the node that runs each cell (as
`inspect` does) and asks it to put the cell to sleep. Its state is in the
bucket before it is closed, and its next call wakes it. Each answer is one
of `asleep`, `not running`, `refused` (the node chose not to, and why: the
cell is in a call, its alarm is about to fire) or `failed`. What was
asked of a node is one entry in the cell's environment's ledger
(`operator`, `evict`: the cell, the node, the outcome, who), which
changes nothing of its state; the scope names the environment, so the
command needs only `--store` besides `--nodes`. A cell nobody ran leaves
no entry.

**`cell rebalance pause --reason WHY | resume | status --fleet F`** is the
fleet's balancing switch: while it is paused no node hands cells off to
even out load. Drains and takeovers are not affected.

- It is in the fleet's routing table (`rebalance`: the reason, who,
  when), which every node follows. So it reaches every node without
  their addresses, a node that joins later, and a node that restarts.
- Each node says in its report what it last applied; the command waits
  for all of them, and `status` shows the table and each node.
- Each change is also one record under `routing/<fleet>/operations/`
  (the table itself holds only what stands now).
- A node's own route (`POST /rebalance/pause`) still switches that node
  alone, until the table next changes the switch. The command line no
  longer uses it.

**`--dry-run`** on `stop`, `start`, `retire`, `unretire`, `purge`,
`reuse`, `copy`, `move`, `evict` and `rebalance` checks the command
against the ledger and the nodes as they are, says what it would do (the
node a cell would be put to sleep on, with its calls in flight and
WebSockets; the objects a purge would delete; where a copy would land)
and writes nothing. What the command would refuse, the dry run refuses
with the same words. It needs no `--yes`. It does not ask a node whether
it would agree to an eviction, and does not export a cell to see that
its copy can be read. Other commands (deploys, environments, queues) do
not take it.

**`cell stop SCOPE --reason WHY [--for 2h]`** and **`cell start SCOPE`**
keep one cell from running, on any node, without touching the rest of its
environment: for an incident, an investigation, a restore.

- The stop is an entry in the environment's ledger (`stopped.<scope>` in
  its config: the reason, who, when, and until when if `--for` was given),
  so it is recorded like every change without a release and survives
  restarts and moves. A reason is required.
- Every node follows the environment's config. The node that runs the
  cell puts it to sleep once what it is doing has ended (as an
  environment's stop does); every node then refuses it before anything is
  claimed or restored for it. A caller is answered `CELL_STOPPED` with
  who stopped it and why.
- Its alarm stays armed and does not fire. Once the cell is started (or
  its time is up) an overdue alarm fires within a few seconds.
- Its outbound sockets close with it, as in any sleep.
- With `--nodes`, `stop` returns once no node runs the cell and every
  node has the stop, and `start` once every node has dropped it.
- `cell inspect` leads with it: "stopped by … at …: why".

It is the same word as `cell env stop`, at the size of one cell. An
environment's `paused` is another thing (its alarms are held and it still
answers), and a quarantine another again: the node's own, for a cell that
held its process's thread or its whole share of a core, which goes on
running, alone in a process, for ten minutes. `cell inspect` shows that
too.

When a stop ends (a `start`, or its time), each node tells its core to
look at the cell's alarm at once (`bun_engine.rs`, `stops_seen`; a hint
only the cell's owner acts on), since the cell was put to sleep by force
and nothing need still hold a timer for it. Whether the alarm would have
been found late without this was not measured.

`drills/operate.ts`, check 8, on a deployment whose schedule comes round
every minute: the cell is seen to fire, then stopped; it is put to sleep,
its caller is told why, its alarm does not fire over a minute's turn and
fires 1.5 s after `start`; a stop given three seconds ends by itself;
`start` of a cell that is not stopped, and `stop` without a reason, are
refused. Not drilled: a node taking over a stopped cell (the refusal is
ahead of every claim, so it should not), and a stop landing while a call
is in flight.

**`cell retire`, `unretire`, `purge` and `reuse`** are for one cell that
is not expected back (`cli/retire.ts`):

```
cell retire SCOPE --reason WHY --yes --nodes A,B,C
cell unretire SCOPE [--nodes A,B,C]
cell purge SCOPE --yes --nodes A,B,C [--cells-store URL]
cell reuse SCOPE --yes [--nodes A,B,C]
```

|            | What it does                                                                                                                                                                                                                                                                               | Refused when                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `retire`   | The cell drops its alarms (the runtime's `__retire`, on its owner or the node that wakes it for this). Then an entry in the environment's ledger (`retired.<scope>`) has the node that runs it put it to sleep and every node refuse it: `CELL_RETIRED`, with who and why. Its data stays. | no `--yes`, no reason, nothing of the cell anywhere, already retired                      |
| `unretire` | Removes the entry. The cell runs again at its next call, with its data. The alarms it dropped do not come back.                                                                                                                                                                            | not retired, or purged                                                                    |
| `purge`    | Removes a retired cell's objects and wake entries in the cell store, and its recovery points. The entry stays, marked purged, and the id stays refused ("its data was removed").                                                                                                           | not retired; a node does not hold the retirement, does not answer, or still runs the cell |
| `reuse`    | Removes a purged cell's entry. The next call to the id starts a new, empty cell.                                                                                                                                                                                                           | not retired, or not purged yet                                                            |

Each is an entry in the ledger. Nothing purges by itself.

- **Alarms.** A cell that cannot be woken to drop them (its storage is
  refused, it is stopped) is retired all the same and the entry says
  `alarms: kept`, with why: they cannot fire while it is retired, they go
  with a purge, and they fire late if it is brought back. Between the
  drop and the entry reaching the nodes, a call to the cell could set a
  new alarm; that window is not closed.
- **Purge deletes from outside celld,** as `env purge` does, and for the
  same reason may: every node holds the retirement (the command asks each
  one) and none runs the cell. The node that ran it can still be closing
  it for a moment after, so what is listed is deleted until a listing two
  seconds after the last deletion finds nothing.
- **Reuse.** An environment's id is never used again; a cell's id is its
  key, which an application may have no choice about (an account's, a
  user's). So the id of a purged cell stays refused, where a caller
  holding it would otherwise be given an empty cell without a word, and
  an operator says when it may be a new cell's.
- `cell inspect` leads with "retired by … at …: why", and says whether
  the data is kept or was removed.

Not done, not drilled:

- In the fleet durability posture a cell's last writes can be in a
  node's shared bundles and not in its own files. Nothing here removes
  them, and whether a new cell under a reused id could be given them was
  not tested. Until it is, `reuse` is for the bucket posture.
- A node's local files of a purged cell are not removed by the purge. In
  the drill the new cell was empty; that it started on the node that
  held the old files was not asserted.
- Single cells only: no sweep by type or account.
- A retired cell is not listed apart by `cell cells list`.

`drills/operate.ts`, check 9: a cell with an every-minute alarm is
retired (one alarm dropped, every node holds it, its caller is told
why), brought back, and a minute turns without a firing; a log cell with
four entries is retired and purged (7 objects), stays refused, is
reused, and answers with none; each command is refused out of its
order.

**`cell copy SCOPE --to-env E`** and **`cell move SCOPE --to-env E`** take
one cell to another environment of the same deployment, under the same
class and key (`cli/copy.ts`). Both need `--nodes` and `--fleet`.

- **Copy.** The cell's database is exported (from the node that runs it,
  else its newest replica), put under the destination environment's
  records (`envs/<env>/copies/<scope>.sqlite`) and named in its config
  (`copies.<scope>`: where it came from, its hash). A node there seeds the
  cell from it the first time it starts it, as a fork's cell is seeded
  from its checkpoint, and brings it to that environment's head like any
  cell behind it. A copy that cannot be read or does not match its hash
  fails the start; the cell is not started empty in its place.
- **It lands stopped,** in the same ledger entry, with where it came from
  as the reason: it carries the source's alarms, which would fire. `cell
start` there lets it run. `--start` skips the stop: the cell is woken at
  once and the command checks that it was seeded.
- **It does not replace a cell.** The destination must hold nothing under
  that key on any node or in the bucket. The command waits until every
  node holds the record before anything may start the cell, then looks
  again: if a call created the cell in between (a second or two), it says
  so and fails, since that cell is not the copy.
- **Move** stops the source first, so nothing is written after the
  export, copies it, then retires the source with where it went as the
  reason (`CELL_RETIRED: moved to pr-8 as …`). The source's data stays
  until `cell purge`. A copy that fails leaves the source started again.

Not offered, not done:

- Another deployment or another key: the tables are the class's, and a
  key inside the rows is the application's to rewrite (no hook for it).
- "Effects off" for the one cell: effects are an environment's switch.
  The stop is what holds the copy.
- Sanitising a copy (for another account's environment).
- In the fleet durability posture, a cell that is asleep is exported from
  its replica, which can lack its last writes (they can be in a node's
  shared bundles). `move` exports a stopped cell, so it has this limit;
  it was drilled in the bucket posture only.
- A move interrupted between the copy and the retirement leaves the
  source stopped with the reason "being moved to …" and the copy
  recorded: finish it by hand (`cell retire`), or `cell start` the source
  and retire the copy.

`drills/operate.ts`, check 10: a log cell with 6 rows is copied from
`main` to a preview, lands stopped (its caller is told where it came
from), is started and answers with the 6 rows, the source still has
them; a second copy over it and a copy to its own environment are
refused; then it is moved to a new preview with `--start`: the copy
answers with the 6 rows and the source's callers are told where it went.

`drills/operate.ts`, check 7, runs `inspect`, `evict` and `rebalance` as
the command line does: a cell put to sleep and found resting, a cell whose
alarm is about to fire left awake with the reason, a cell nobody runs,
the ledger entries of what was asked, and the balancing switch paused
(with a reason), read back and resumed with every node applying it.

Check 11: dry runs of `stop`, `retire`, `copy`, `move`, `evict` and
`rebalance pause` against a running cell say what they would do; a dry
`purge` of a cell that is not retired, a dry `start` of one that is not
stopped and a dry copy over an existing cell are refused as the commands
would be; afterwards the cell runs on, no ledger has moved and the fleet
is not paused. Then a real pause, a fourth node started after it: its
report says paused; and the four changes of the switch are on record.

Drilled in `drills/paging.ts` (a cell being paged in, with a dead node
among those asked; a resting cell; a cell that was never made) and
`drills/migrations.ts` (a cell refused under a failing migration).

`drills/operate.ts`, three nodes (a fourth at the end), 11 of 11 checks, each command run as the
command line runs it: a workflow instance triggered, followed, listed,
paused through an event, resumed and terminated; KV values put (from a
value and a file), read, listed and deleted beside the Worker's own; the
cron schedule listed and one occurrence run by hand; the cells of a type
listed; and what a missing instance or an unreachable node answers.

### Static assets

A release can carry a directory of files, which the nodes serve as
Cloudflare serves a Worker's static assets:

```
cell deploy --worker dist/worker.js --assets dist/client \
  --assets-not-found-handling single-page-application \
  --assets-run-worker-first '/api/*'
```

```ts
worker(module, { bindings: { ASSETS: { $binding: 'assets' } } });
```

**How.** The serving is celld's own (`crates/celld/assets.rs`,
`AssetResolver`), which the Bun engine loads for each release that has
assets. The deploy writes what `celld deploy` writes (`cli/assets.ts`):
each file's body by its SHA-256 under the deployment
(`deploy-blobs/assets/sha256/…`, so a file that does not change between
releases is stored once), and an index of path, hash, size and content
type. A node keeps the bodies it has served in a disk cache (512 MiB by
default).

- **A request for a file never reaches the Worker.** The node answers a
  `GET` or `HEAD` whose path is a file, before the app process is asked,
  with `ETag`, `304` for a file the browser has, and byte ranges.
- **HTML handling** (`--assets-html-handling`, `auto-trailing-slash` by
  default): `/about` serves `about.html`, `/blog/` serves
  `blog/index.html`, and `/about.html`, `/blog` and `/blog/index.html`
  redirect (307) to those.
- **`_headers` and `_redirects`** in the directory are rules, with
  Cloudflare's syntax (splats, placeholders, status codes).
- **The Worker answers the rest**: any other method, a path with no file,
  and the routes given to it first (`--assets-run-worker-first`, `true`
  for every request).
- **Not-found handling** (`--assets-not-found-handling`): a browser's
  navigation (`Sec-Fetch-Mode: navigate`) to a path with no file gets the
  nearest `404.html` with status 404, or the application's `index.html`,
  instead of the Worker. This is Cloudflare's behaviour from compatibility
  date 2025-04-01, which is what a release gets.
- **`env.ASSETS.fetch(request)`** reads an asset from the Worker's app
  process or from a cell, with the same rules.
- **A release's assets are that release's.** A new release serves its own
  files as soon as it is the head on a node, and a rollback serves the
  earlier release's.

Limits, as celld's: 20,000 files, 25 MiB a file, 1 GiB a release; no
`.assetsignore`; symbolic links are refused. A file streams to the client
and to `env.ASSETS` as it is read.

Not built: a Worker with assets and no script (assets only), a
compatibility-date flag on the command (the date is fixed at 2025-04-01),
and removing bodies no release names any more.

A defect this found in celld v0.6.3, fixed here (`UPSTREAM.md`): a request
path ending in a slash matched no asset, so `/blog` redirected to `/blog/`
and `/blog/` went to the Worker.

`drills/assets.ts`, three nodes, 11 of 11 checks: the pages and redirects
above on every node; `_headers` (an immutable hashed file) and
`_redirects` (a fixed path and a splat); 304, a 12-byte range of a
270 KB file, and `HEAD`; the Worker for `/api/*`, a `POST` and a path
with no file; the 404 page for a navigation; `env.ASSETS` from the Worker
on every node; a second release with changed files and a single-page
application's index, and a rollback to the first; a deployment with no
assets left alone. A file is served in 0.6 ms (median) once cached.
`cli/assets.test.ts` covers the index the deploy builds (4 tests).

## Open questions

1. **A forked cell's alarms.** They come with the copy and would fire in
   the preview. Recommendation: they are held until the preview turns
   alarms on.
2. **Sensitive data.** A preview runs a PR's code on a copy of real data.
   Effects off stops outbound calls, not responses. Should a fork be able
   to run a sanitising step on each cell as it is seeded?
3. **The cap on running environments per node,** and a preview's default
   quota.
4. **Entry forwarding.** Requests are spread across nodes, so each preview
   starts an app process on every node. Should the entry point forward to a
   node already running the environment?
