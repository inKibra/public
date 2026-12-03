# Running the web application on Cell: what fits and what does not

A survey, after merging `origin/develop` (`7e0e807b6`) into this branch.
It answers one question: how much of `recordless.web`,
`recordless.web-cells` and `recordless.web-workers` could run on Cell as
they are, through the Cloudflare adapter (`cloudflare/`). Nothing here was
ported; the evidence is a probe (kept outside the repository since; results in
`web-compatibility-results.json`) and the
earlier spikes that run `ConstructCell`.

## The application on develop

`recordless.web` is no longer deployed as a server: #1408 moved it to
Cloudflare Workers. `recordless.web/server` is the local dev host only.

| Piece                                                                                        | What it is                                                                   | Platform pieces it uses                                                                                                                    |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `api` Worker (front door)                                                                    | webhooks, mail, `/cells`, `/workflows`; forwards the rest to a domain Worker | Durable Objects, R2, Images, SendEmail, service bindings, Postgres                                                                         |
| `construct` Worker                                                                           | hosts `ConstructCell`; consumes the mail delivery queue                      | Durable Objects, R2, Images, SendEmail, Worker Loader, a Queue consumer                                                                    |
| `media` Worker                                                                               | carrier media sockets for voice                                              | Durable Objects, WebSockets                                                                                                                |
| `document-conversion` Worker                                                                 | document to text, in WebAssembly                                             | a `.wasm` module                                                                                                                           |
| 8 domain Workers (`auth`, `billing`, `djmc`, `library`, `site`, `social`, `tempo`, `zerbly`) | each product's API and hosts                                                 | Postgres per request, a service binding back to the front door; `tempo` and `zerbly` Images; `social` Worker Loader; `library` a Container |
| 4 Durable Object classes                                                                     | `ConstructCell`, `WorkflowCell`, `StreamsCell`, `MailboxCell`                | SQL storage, key-value storage, one alarm, `waitUntil`                                                                                     |
| `LibraryIngestionContainer`                                                                  | Python and FFmpeg behind the `library` Worker                                | Cloudflare Containers                                                                                                                      |

## What was tried

Each of the 12 Worker entrypoints was bundled as its own Worker build
bundles it (the same plugins, defines and externals), but for Bun and as
one file (`buildWorkerTargetOnBun` in build-pack), with `cloudflare:*`
from the adapter and postgres.js's Workers build. Each bundle was then
evaluated in a Bun process.

**All 12 bundle and evaluate**, and export what their Worker exports:

| Entrypoint                   | Size         | Exports                                               |
| ---------------------------- | ------------ | ----------------------------------------------------- |
| `api` (front door)           | 50 MiB       | `fetch`; `MailboxCell`, `StreamsCell`, `WorkflowCell` |
| `construct`                  | 46 MiB       | `fetch`, `queue`; `ConstructCell`                     |
| `media`                      | 2 MiB        | `fetch`                                               |
| `document-conversion`        | 9 MiB        | `fetch` (its WebAssembly carried in the bundle)       |
| `auth`, `billing`, `library` | 7 to 9 MiB   | `fetch` (`library` also `LibraryIngestionContainer`)  |
| `djmc`, `site`, `social`     | 18 to 22 MiB | `fetch`                                               |
| `tempo`                      | 35 MiB       | `fetch`                                               |
| `zerbly`                     | 64 MiB       | `fetch`                                               |

A first version of this probe used the plain Bun build and reported five
that did not bundle; that was the probe, not the Workers.

In that first version, seven were also given one request with an empty
`env`: `construct` and `media` answered `404` as written, and the front
door, `auth`, `billing`, `library` and `social` ran until they asked for
their configuration. No Worker has been run with real configuration or a
database, and the three other Durable Object classes were loaded but not
exercised.

`ConstructCell` itself has run on Cell since spike 8, and for the whole of
the GCP soak, against develop as it was then.

## What fits today

- **The four Durable Object classes.** They use SQL and key-value storage,
  one alarm and `waitUntil`, on objects addressed by name. The adapter
  provides all of that. (No `newUniqueId` and no WebSocket hibernation
  anywhere. One transport helper, `denzel-cloudflare/durable-object-routes.ts`,
  also accepts an id in place of a name; every caller in the web packages
  passes a name.)
- **R2, SendEmail, the Worker Loader, Durable Object namespaces** as
  bindings.
- **Postgres**, directly (the code falls back to `DATABASE_URL` without
  Hyperdrive). The node's proxy speaks TLS to it; a pooler with a
  server-side limit (PlanetScale's PgBouncer) keeps the connection count down.
- **Several Workers as several deployments on one fleet**, calling each
  other: what `service()` between deployments and its bindings are for.

## Where the application's Cell deployments live

In the application's own packages; nothing in `packages/inkibra-cell` is
inKibra's. Each Worker's Cell deployment is a file beside the Worker:
`entrypoints/X.cell.ts` next to `X.worker.ts`, in `recordless.web-cells`
(api, construct, media, document conversion, typecheck) and
`recordless.web-workers` (the eight domain Workers). It imports the
Worker and its wrangler file, both unchanged, and hands the file to
`fromWrangler` (`@inkibra-cell/cloudflare/wrangler`), which reads what it
binds:

- a Durable Object class the Worker hosts is a cell type of its
  deployment, named for the class (`LiveVoiceSession` is
  `live-voice-session`, `WorkflowCell` is `workflow`); one with a
  `script_name` is another deployment's;
- a service binding is a call to another deployment;
- Images and the Worker Loader are the node's;
- anything else (R2, mail, KV, D1, Hyperdrive, queues) the deployment
  binds itself or names as unbound, and a setting Cell does not read is
  refused.

The deployment says the rest, as `deployments/02-inkibra-web` does on
Cloudflare:

- **Which Worker reaches which.** `recordless.web-cells/domains/worker-roles.ts`
  lists, per Worker, its bindings to the others by role: the front door
  and its cells, construct's cells, the tools Worker, document conversion,
  each domain Worker, and ToneTempo's media Worker. The Pulumi program
  names each role by its Worker's script name
  (`deployments/02-inkibra-web/worker-roles-deploy.ts`, its test pinning
  what each Worker binds); the Cell deployment names it by its deployment.
- **The Cell deployment** is `recordless.web-workers/cell-deploy.ts`:
  given the roles a fleet runs and each one's configuration, it builds each
  Worker's bundle with what the deployment tells it (`__CELL_DEPLOYMENT__`:
  each role's deployment, the Worker's secrets;
  `recordless.web-cells/cell-deployment.ts`), makes an environment per
  deployment, names the ones with a hostname, seals their configuration,
  releases and waits for every node. The drills deploy through it.
- **What only a Cell says** stays beside the Worker: its classes'
  namespaces and the database (`.cell.ts`), and for the domain Workers the
  env their configuration contract expects
  (`recordless.web-workers/cell-domain.ts`).

Two differences this made: a domain Worker now has Images only when its
wrangler file binds it (`tempo`, `zerbly`), as on Cloudflare (before,
every domain Worker had it); and ToneTempo now reaches the media Worker
(`VOICE_MEDIA`), which the Cell composition had left out.

The build is `recordless.web-workers/cell-build.ts`; the drills and the
GCP runs are end-to-end suites in `recordless.web-workers/__tests__/cell/`.
That package depends on both `recordless.web` and `recordless.web-cells`
(`recordless.web` itself depends on `recordless.web-cells`, so they cannot
live there). `bun run test` there leaves out the suite that needs the
Cell's lab build (`__tests__/cell/loader-sandbox.test.ts`); `bun run
test:cell` runs it after
`cargo build --profile lab -p celld -p inkibra-cell-loader` in
`packages/inkibra-cell`.

## Domain Workers on a fleet

`recordless.web-workers/__tests__/cell/` runs two of the web application's domain
Workers, `auth` and `billing`, recordless.web-workers' own entrypoints,
each its own deployment, with the dev deployment's configuration:

| Fleet                                                      | Database                                        | Result                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------ |
| three local nodes (`__tests__/cell/drill.ts`)              | Postgres 16 on the machine                      | all checks pass                                                                |
| the soak's three spot VMs on GCP (`__tests__/cell/gcp.ts`) | PlanetScale through its PgBouncer, verified TLS | all checks passed, with the earlier database seam (below); not run again since |

The checks (`__tests__/cell/steps.ts`):

1. each Worker loads its domain with the deployment's configuration, and
   its router answers for one of the web application's names (`auth` for
   the Inkibra site, `billing` for ToneTempo's);
2. a request without a session gets a visitor session and its signed
   cookie;
3. identifying the visitor writes the session through the database
   binding, and the other nodes read it back with what was written;
4. the session is a row in the database;
5. the visitor signs in, as a person does, with the code auth stored (read
   from the database, as a person reads their mail); the session becomes
   an account's;
6. `billing`, another deployment, answers that account from its own
   collection, on each node, and refuses a request without a session.

What it took:

- **No change to the web code.** A domain Worker opens a postgres.js
  client per request from its `HYPERDRIVE` binding's connection string,
  as on Cloudflare; on a fleet that binding reaches the node's database
  proxy ([`environments.md`](environments.md), "Hyperdrive"). (The first
  version changed the web code instead: `DomainWorkerEnv` took a
  `DATABASE_DRIVER`. That change is gone.)
- **The composition** (`cell-domain.ts`, used by `auth.cell.ts` and
  `billing.cell.ts`): the configuration as secrets, the Hyperdrive binding,
  and the build (`cell-build.ts`, the Worker's own plugins and defines for a
  Bun target; 9 MiB and 7.8 MiB bundles).

What stands in for something:

- **Every credential** in the configuration (64 values: any whose path
  names a key, secret, token, password, credential, private key, signing
  or DSN) is replaced with a random value before anything is built or
  sealed, so no fleet, bucket or node holds a dev credential. The drill's
  sessions are signed with a secret only that run knows.
- **Seven values the deployment fills in when it runs** (three
  integration-broker registrations, three of the video renderer's names,
  the workflow operation's signing) are stand-ins that reach nothing.
- **`DATABASE_URL`.** The web environment's contract requires one; the
  Worker does not hold it on Cell, and is given a URL that names no server.
- **Mail.** The dev deployment's allowlist blocks the drill's addresses
  and the Resend key is a random value: no mail leaves.
- **The front door.** This drill's fleet runs none: a call to it answers
  502, and the drill asks the Workers for their routes' own paths. (With
  one: "The front door on a fleet", below.)
- **Analytics** are off.

Timings on GCP were taken from an operator's machine through IAP tunnels
(a session read, 74 ms at the median), so they measure the tunnel more
than the fleet. The first request on a node takes about 1.2 s there
(430 ms locally): the Worker loading its domain.

Not tried: a route that sends mail for real, the sign-in providers, the
other six domain Workers, and load.

## The front door on a fleet

`recordless.web-workers/__tests__/cell/front-door.ts` (three local nodes) runs the
application's front door, the `api` Worker of `recordless.web-cells`, as a
third deployment beside `auth` and `billing` (`recordless.web-cells/entrypoints/api.cell.ts`). The
Worker is the application's own entrypoint, unchanged, and no application
code changed for it.

- **Requests go to the front door only**, as on Cloudflare. The drill
  stands where Site Driver does: it names the public host a request was
  for (`x-forwarded-host`) with the deployment's token, and the front door
  forwards the request to the domain's Worker over a service binding
  (`DOMAIN_AUTH`, `DOMAIN_BILLING`). `auth` and `billing` have no public
  name of their own, and their `FRONT_DOOR` binding is the `api`
  deployment.
- **Its configuration is the deployment's.** `__tests__/cell/cell-env.ts` builds
  `INKIBRA_WEB_CELL_ENV` with the application's own functions
  (`projectWebProviderConfiguration`, `deployedWebCellEnv`), as
  `validate-deployment.ts` does: the host of each role and the token from
  the web configuration, and the workflow operation settings (the
  application's test fixture; the front door's origin is the name it
  answers at on the fleet).
- **What it hosts.** `WorkflowCell`, `StreamsCell` and `MailboxCell` are
  cell types of the deployment (`workflow`, `streams`, `mailbox`), in a
  namespace that gives them the Worker's configuration, the database (a
  Hyperdrive binding) and the domain Workers.
- **What this fleet does not run** is bound to something that fails when
  used, saying so: the construct cell, the attachment bucket, the code
  loader, document conversion. `EMAIL` is not bound.

The drill's checks pass: the front door answers its own routes (a 404
under `/cells/workflow`) and forwards a domain route; a public host named
without the token is not believed (billing answers 401 for the
application's host with the token, 404 with a wrong one or none); and the
eight checks of the domain Workers' drill, unchanged, through the front
door (visitor session, identify, read back on the other nodes, the row in
the database, sign-in with the stored code, billing for that account on
every node, and its refusal without a session).

### A workflow on a fleet

The same drill then runs a scheduled workflow end to end
(`__tests__/cell/workflow.ts`), with the application's own code on both sides:

1. **The deployment's schedule step** (what
   `scripts/ensure-workflow-schedules.ts` does at a deploy), signed as the
   deployment signs it, to the front door: each of the dev deployment's
   four schedules' workflow cells starts its scheduler (the drill uses
   the dev deployment's own workflow operation settings,
   `cell-operation-config`, with a secret of its own). A `WorkflowCell` provisions its
   SQLite, runs the workflow runtime, and wakes by its alarm.
2. **A sweep asked for now** (a nudge of the account-deletion schedule):
   the scheduler starts an occurrence of the sweep's workflow in the same
   cell; the workflow runs its operation, which the cell sends to the
   `auth` Worker over a service binding (the domain that declares the
   operation, chosen by the front door's own routing); `auth` verifies the
   invocation's token, reads the accounts due from Postgres, and replies
   to the cell; the workflow completes, and the scheduler records the
   occurrence as `idle` (no account was due). About 0.6 s.
3. **The node that has the schedule's cell is killed.** The next sweep is
   asked for through another node: the cell is there with the scheduler's
   record (the same generation, the next occurrence), and the sweep runs.

What it needed of the platform, none of it particular to this application:

- **A Durable Object's name is any string** (`workflow/auth-account-deletion-schedule`);
  a cell's key is not. A name that is not already a key is carried in
  base64url (`cloudflare/workers.ts`, `objectKey`), and `state.id.name`
  gives it back.
- **A service binding's request keeps its URL.** The callee saw the node's
  private socket as the host; it now sees the URL the caller named, as on
  Workers (`x-cell-url`, which the node sets and removes from anything
  outside).
- **A cell's namespace** grants it secrets, databases and services; a
  Durable Object that reads the Worker's configuration needs them said.

### The whole application on a fleet

The same drill (`__tests__/cell/front-door.ts`) now runs every Worker the deployment
runs on Cloudflare but one (`media`), each its own
deployment, none with a change to the application's code:

| Deployment                                                                | What it is                                                        | Bundle          |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------- |
| `api`                                                                     | the front door, with `WorkflowCell`, `StreamsCell`, `MailboxCell` | 20.1 MiB        |
| `construct`                                                               | the construct Worker, with `ConstructCell`                        | 16.6 MiB        |
| `typecheck`                                                               | the tools Worker: oxc and tsrs as WebAssembly                     | 20.7 MiB        |
| `document-conversion`                                                     | anydoc as WebAssembly: documents to Markdown                      | 9.7 MiB         |
| `auth`, `billing`, `tempo`, `zerbly`, `social`, `library`, `djmc`, `site` | the domain Workers                                                | 4.7 to 29.1 MiB |

Each binds what `deployments/02-inkibra-web` binds: the domain Workers
the front door's cells and `ConstructCell` (other deployments', as
`script_name` on Workers), `TYPECHECK`, `DOCUMENT_CONVERSION`, Images,
the database by Hyperdrive; `construct` the front door's cells, the code
loader (in the node's loader helper, as `social`'s is:
[`environments.md`](environments.md), "Worker Loader"), `TYPECHECK` and
`DOCUMENT_CONVERSION`, and the Zerbly Worker (`DOMAIN_ZERBLY`, for a
construct's provider operations and usage); the front door every domain
Worker, `ConstructCell` and `DOCUMENT_CONVERSION`.
(Bundle sizes are after develop's change to tsrs and prepared schemas;
they were about twice these before.)

Checks beyond the ones above:

- **Construct** (`__tests__/cell/construct.ts`, with the application's own clients
  and credentials, through the front door): a construct's cell is
  provisioned once (a second provision finds it), its operator reads its
  schedules, a file written to the construct through one node is read
  back through another, and a credential for another construct (401) and
  a subject that is not its operator (403) are refused.
- **The six other domain Workers**: one route of each answers through the
  front door without a session (401 for `tempo`, `zerbly` and `social`;
  `djmc` answers its rooms from Postgres; `library` and `site` refuse the
  input), so each started with the deployment's configuration and the
  front door routed to it.
- **The tools Worker** transforms TypeScript (asked directly; it has no
  public name on Cloudflare).
- **Document conversion**, asked directly the same way, with the
  application's own fixtures: a Word document becomes Markdown
  (`anydoc@0.2.4`), and a scanned PDF is refused as needing OCR, the
  refusal typed across the wire.
- **A message to the construct** is admitted and starts an impulse, whose
  first step asks the Zerbly Worker (another deployment, a service
  binding) to admit the construct's usage. Zerbly refuses, because the
  drill's construct is not one Zerbly made, and the impulse ends there.
  The check is that the call crosses and is refused (403), not that an
  impulse completes.

On three local nodes all 21 checks pass. On the soak's fleet on GCP
(`__tests__/cell/gcp.ts --front-door`, PlanetScale through its PgBouncer) all 16 of
its checks pass (it does not ask the tools Worker directly, nor kill a
node; the features drill replaces every node, "On GCP" in
[`environments.md`](environments.md)).

Not tried: a sweep with an account due (it runs every domain's purge), an
operation workflow started by a domain Worker, a construct's model calls
or code mode on the fleet (an impulse stops at Zerbly's usage admission,
above, before any model is asked; the
application's executor is tested against the loader helper off the fleet,
and that is the one change to application code on this branch: the
executor runs a script once when the loader can wait on host calls),
streams, a mailbox, webhooks, mail ingress, `media` (calls do not work on
a fleet yet: neither the carrier media path nor the voice runtime has been
run). Each domain Worker answered one route; their own behavior is not
exercised.

### The media Worker on a fleet

`recordless.web-cells/entrypoints/media.cell.ts` is the `media` Worker
(recordless.web-cells' entrypoint, unchanged) as a deployment: its
`LiveVoiceSession` class a cell type of its own (one cell per live
conversation), `ConstructCell` the construct deployment's, and the
configuration the deployment gives it and no other Worker (the
construct's authentication and voice key, ElevenLabs and Cloudflare
Realtime). Its bundle is 2.2 MiB.

A session's cell holds the call in memory: the person's control socket,
the two media sockets, the provider's. It stores its admission before the
call and an `ended` mark after it, and keeps one alarm (the admission
window, the call's longest duration, then how long the mark is kept).
Nothing is written while a call runs, so the output gate has nothing to
hold a frame for.

The front door drill, check 10 (`__tests__/cell/media.ts`, with tokens signed as
voice signs them), on three nodes:

- a session is admitted once: refused without the admission token and
  with the person's session token, admitted with voice's, and found
  admitted (409) through another node;
- the person's control socket opens through a third node and is told the
  session is `connecting`; without the token it is refused; a second
  control socket replaces the first, which is closed `replaced`;
- `session.end` ends it: the socket is told `stopped` and closed, the
  session is neither joined nor admitted again, and its alarm moves from
  11 minutes after the admission to 15 minutes after the end.

**A call, with its providers stood in for.** The application names
ElevenLabs and Cloudflare Realtime by fixed hosts.
`recordless.web-workers/__tests__/cell/voice-stand-ins.ts` is a local server that speaks
as much of each as the media Worker uses, and the nodes send a cell's
requests to it (`INKIBRA_CELL_OUTBOUND_REWRITE`). That reached a cell's
`fetch` only; a WebSocket is the cell's own connection, so the cell is now
told the node's routes and routes a WebSocket's URL by them
(`cloudflare/outbound-websocket.ts`; the node lets a cell connect to
where its operator routes). Nothing of the application is changed.

Check 11, each step through another node:

- the app admits a session, joins it, sends the caller's first words and
  `session.start`: the session resolves its voice, takes a client secret
  and opens the provider's socket, all at the stand-in, and reports
  `connecting`, `ready`, `running`;
- the microphone is offered and answered, and the call bridged: the
  stand-in, as Cloudflare does, connects two sockets back to the session
  through the media Worker's name;
- one second of caller audio sent on the input adapter (192 000 bytes at
  48 kHz stereo) reaches the provider as 48 000 bytes at 24 kHz mono,
  after the 480 held before it ran;
- the provider's half second of reply comes back on the output adapter as
  50 packets, 96 000 bytes, over 473 ms: at the pace it is spoken, by the
  session's 10 ms timer;
- the reply's transcript reaches the app, and hanging up closes the
  provider's socket and both adapters.

Check 12: the node that holds the app's socket is killed, the session on
another. When the session next has something for the app (the provider
speaks), the frame cannot be delivered, the session is told its client
left, and after its 15 s grace it ends the call: the provider's socket
and both adapters close.

Check 13: the node that holds a call is killed. The provider's socket and
both adapters' close, and the app's socket, held by another node, is
closed 19.5 s later without the app sending anything (that node asks the
session after it). The session was admitted and that is stored, so the
app joins it again through another node and starts the call again, with
a new provider socket.

Found by this, and fixed: a Durable Object's `deleteAll()` dropped the
adapter's own record of the client WebSockets the object holds
(`cloudflare_sockets`). The session ends with `deleteAll()` and then
closes its sockets, so the closes failed and the call's sockets were
left open. `deleteAll()` keeps that table now, as it leaves a socket
connected on Cloudflare.

What differs from Cloudflare, and what is not run:

- A session lives in one process: a release ends its call too, unless
  its namespace holds releases for its sockets (not set here).
- The stand-ins are not the providers: no real audio, timing under load,
  WebRTC, TURN, or the provider's interruptions and tools. A real call
  needs their credentials and a public `wss:` name for the adapters.
- Not run at all: photos (vision), live dictation (OpenAI's socket, from
  the Worker's own process, which the routes do not reach), and a
  carrier's voice and reception sockets.
- Not measured: whether the session writes nothing during a call. It is
  read from the code (an admission before, a mark after, three alarms).

## What does not fit, by size

**Built since this survey** ([`environments.md`](environments.md),
"Workers" and "WebSockets"): a Worker as the app process (`worker()`),
service bindings, database bindings (Bun's `SQL` through the node's
proxy), secrets as values in a cell's and the app's env, and WebSockets
that a Durable Object accepts and hibernates with. Drilled with two small
Workers, the DAL on a database binding against PlanetScale ("The DAL on
a database binding"), and two of the web application's Workers, locally
and on GCP (below).

**Small**

3. **The `/dist` assets.** The domain Workers refer to their frontends'
   files by `/dist` URL; Site Driver serves those from R2. They stay there,
   or the fleet's edge has to serve them.
4. **The construct workload harness** (spike 5's `port/`, reduced
   `ConstructCell`) type-checks against develop. The web application's
   own `ConstructCell` runs on a fleet ("The whole application on a
   fleet").
5. **Mail.** Outbound mail (`send_email`), inbound mail (Email Routing)
   and the mail delivery queue (Email Sending's delivery events, on a
   Cloudflare Queue) go through the Cloudflare bridge
   ([`environments.md`](environments.md), "The Cloudflare bridge"). Not
   yet run against a Cloudflare account, nor with the web application's
   mailbox and construct cells.
6. **The class list.** Not needed: a deployment's cell classes are its
   release's ([`environments.md`](environments.md)).

**Medium**

7. **The web code's database seam.** Not needed: `loadWebCellPostgres`
   and `scope.driver()` build a postgres.js client from the `HYPERDRIVE`
   binding's connection string, which a fleet provides.
8. **The Images binding** (`tempo`: HEIC to JPEG; `zerbly`; attachment
   processing in the cells). Built, as part of the node
   ([`environments.md`](environments.md), "Images"). Every use in the web
   code is HEIC or HEIF to JPEG, which it does. The `tempo` and `zerbly`
   Workers run on a fleet with the binding; neither has converted an
   image there yet.

**Large, or not Cell's**

9. **Voice's media socket.** `ConstructCell` takes the carrier's socket
   with `WebSocketPair` and `accept()`. That now runs, but an `accept()`ed
   socket lives in the cell's memory, so a cell restart drops the call.
   Not tried with the real voice path.
10. **The library ingestion container.** Containers are built
    ([`environments.md`](environments.md), "Containers"), and Cloudflare's
    `Container` class runs on them unchanged. The library Worker's
    `LibraryIngestionContainer` has not been run.

**Cell only, by design**

11. **Vector search in a Durable Object (sqlite-vec).** A Durable Object
    class on Cell can ask for sqlite-vec (`options: { sqliteVec: true }`)
    and use `vec0` tables through `ctx.storage.sql`
    ([`environments.md`](environments.md), "Vector search"). The version is
    pinned at 0.1.9, which is pre-1.0. Cloudflare's own Durable Objects
    cannot load an extension, so the same class does not run there: code
    that uses vec0 is Cell-only, or it needs a fallback on Cloudflare (a
    plain table and a distance computed in JavaScript, or an external
    index such as Vectorize). The opt-in is not in `wrangler.jsonc`: a
    flag Cloudflare does not know would stop the file from deploying
    there. None of the web application's Durable Objects uses it today.

## What this means

Every Worker of the web application runs on a fleet (`media` locally only,
its call made against stand-ins), the others locally and on GCP, without a change to the
application's code: the platform grew to fit it (Hyperdrive, Durable
Object names, a service binding's URL, cell types from releases), not the
other way round. What is left is exercise (each domain's own behavior,
construct's model and code paths, mail, streams, the mailbox), a real
call through `media` and the voice runtime,
and the container (10).
