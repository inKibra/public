# Uploaded Workers on a fleet: the drill's deploy harness

**Status: a test harness. Decided (2026-11-26): Cell does not implement
Workers for Platforms.** GitSpace on Cell is an enterprise installation for
one customer: its account Workers are deployed into Cell environments at
install time (now as a direct install, below), with no
dispatch namespace in the request path. A dispatch-namespace binding and
upload API inside Cell were considered and set aside; they would be the
fleet's largest attack surface (an upload token runs code on the nodes;
uploads declare their own bindings and containers) for a multi-tenant case
we don't have. `packages/inkibra-cell/platform` (`@inkibra-cell/platform`)
stays the drills' harness so `drills/gitspace.ts` can deploy GitSpace's
account Worker the way GitSpace's platform deploys it; it gets no new
features. Open for an install: GitSpace's runtime calls to the Workers for
Platforms API (custom machine images, `compute-images.ts`) are either
turned off or answered by this harness.

The harness speaks the REST shapes GitSpace's platform uses and drives
Cell's own functions (`cli/`: environments, releases, secrets, rollback).
One dispatch namespace is one deployment of the fleet; one script in it is
one environment of that deployment (a team account).

## Direct install: Wrangler projects, no platform

GitSpace can now run as a direct install: one account on its operator's own
Workers, with no platform. Its install kit (GitSpace's
`packages/deployment/src/install-cli.ts build`) writes the account, sandbox
and release-channel Workers as Wrangler projects, and runs "Cell's own"
`wrangler deploy` in each: `cell wrangler deploy`
(`../cli/wrangler-project.ts`) reads the project's `wrangler.jsonc` into
Cloudflare's upload shape and deploys it with the same code as the harness
below (`../cli/upload.ts`), so both meet the same adapter
(`../cloudflare/upload.ts`). Each script is a deployment; the install's
scripts share one environment name, so a service binding reaches the other
script's environment. As on Cloudflare (`workers_dev: false`), a project
answers at its routes alone: its environment has no name of its own on the
fleet (`EnvironmentRoute.ownName`), so GitSpace's sandbox and release
channel, which have no routes, answer nothing outside the fleet, and only the
account reaches them. Static assets, containers (a Dockerfile built into the
fleet's bucket), custom domains and `host/*` zone routes are carried; a key it
does not deploy is refused by name.

`work.recordless.studio` runs so (`deployments/01-inkibra-cell/gitspace.ts`),
and `drills/gitspace-direct.ts` builds the kit's projects from a GitSpace
checkout, deploys them on a local fleet and checks the account, its static
assets, bootstrap, the release channel and a sandbox container.

The sections below are the platform-shaped install, which `drills/gitspace.ts`
and `drills/gitspace-machine.ts` still use (the AWS trial that also ran it
was torn down on 2026-12-04).

## How GitSpace deploys today

GitSpace's platform Worker (`packages/platform/src/deployer.ts` in
gitspace.sh, read at develop `47ee322`) deploys one account Worker per
tenant into a Workers for Platforms dispatch namespace:

| Call                | Shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upload              | `PUT https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/workers/dispatch/namespaces/{DISPATCH_NAMESPACE}/scripts/{DISPATCH_NAMESPACE}-tenant-{tenant}`, `Authorization: Bearer {CF_API_TOKEN}`, `multipart/form-data`: a `metadata` part (`filename="metadata.json"`, JSON) and one part per module (`name` and `filename` the module's name, `application/javascript+module` or `application/wasm`), streamed with a fixed length. It reads the envelope `{ success, errors: [{ code, message }], result: { startup_time_ms } }`. |
| Artifacts namespace | `GET /accounts/{id}/artifacts/namespaces/gsp-{accountId}`; on 404 `POST /accounts/{id}/artifacts/namespaces` `{ namespace }` (409: read it again).                                                                                                                                                                                                                                                                                                                                                                                            |
| Health probe        | not REST: `env.DISPATCHER.get(script).fetch('https://tenant/healthz')` until the `x-gitspace-worker-version` header is the release's sha (16 tries).                                                                                                                                                                                                                                                                                                                                                                                          |
| Revert              | the previous release uploaded again (its records in `TenantDeploymentsDO`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Suspend             | the platform's dispatcher refuses the tenant (423); no REST call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Routing             | the platform Worker dispatches `{tenant}.gitspace.sh` to `DISPATCHER.get(script, {}, { limits: { cpuMs, subRequests } })`.                                                                                                                                                                                                                                                                                                                                                                                                                    |

The upload metadata (`scriptUploadMetadata`): `main_module`,
`compatibility_date`, `compatibility_flags` (`nodejs_compat`,
`enable_request_signal`, `request_signal_passthrough`), `observability`,
`migrations` (`new_tag`, `steps: [{ new_sqlite_classes, deleted_classes }]`),
`keep_bindings`, `tags` (`tenant:{id}`), and `bindings` of types
`durable_object_namespace` (21 classes), `r2_bucket` (`BLOBS`, `DATA`),
`artifacts`, `worker_loader`, `browser`, `ai`, `images`, `plain_text` (10),
`secret_text` (`PLATFORM_TOKEN`, `GITSPACE_OMP_BROKER_TOKEN`) and `service`
(`PLATFORM_SERVICE` → gitspace-platform, `ASSETS` → gitspace-auth,
`RELEASE_CHANNEL` → gitspace-release-channel). Its sandbox Worker
(`packages/sandbox-worker`, a `@cloudflare/sandbox` container class) is
deployed with wrangler, not by the platform.

## The harness

```
PUT    /client/v4/accounts/:account/workers/dispatch/namespaces/:ns/scripts/:script     upload
GET    …/scripts/:script                                                               its environment and release
DELETE …/scripts/:script                                                               delete its environment
POST   …/scripts/:script/suspend | …/resume                                            stop or start it (Cell's own)
GET    /client/v4/accounts/:account/artifacts/namespaces/:name                          an Artifacts namespace
POST   /client/v4/accounts/:account/artifacts/namespaces                                (they need no creation on Cell)
```

An upload, in one call (one at a time per script):

1. the script's environment is made if new (`createEnvironment`, effects
   on), and its hostname added (`addDomain`);
2. the metadata's `secret_text` values and the fleet profile's secrets are
   set (`setSecrets`): a secret is never in the bundle;
3. the modules are written beside a generated entry that hands the main
   module, the metadata and the fleet's profile to `workerFromUpload`
   (`cloudflare/upload.ts`), and Bun builds it (Cloudflare's built-in
   modules mapped to the adapter's; a `.wasm` module is a
   `WebAssembly.Module`, as Workers imports it). No `.cell.ts`;
4. the release is deployed (`deploy`; container images built or pulled)
   and the nodes waited for;
5. the environment is probed (`healthPath`, by hostname, through a node):
   a release that does not answer 2xx in time is rolled back to the one
   before (`rollback`), and the upload fails.

It answers Cloudflare's envelope; `result.startup_time_ms` is the upload's
time to live. Authentication is a bearer token, compared in constant time.

`workerFromUpload` reads the bindings as `fromWrangler` reads a wrangler
file; the fleet's **profile** says what Cloudflare would have provided:

| Metadata                       | On Cell                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `durable_object_namespace`     | the class hosted as a cell type (`cellTypeOf`), in one `objects` namespace; a call may take 5 minutes (`objectDeadlineMs`)        |
| `r2_bucket`                    | a declared object store per bucket, on `profile.r2` (`gs://`: the node's identity; else keys named, read only by the node)        |
| `artifacts`                    | the deployment's Artifacts namespace; origin, packs store and agent image from `profile.artifacts` (`{hostname}` is the script's) |
| `worker_loader`                | the node's loader helper                                                                                                          |
| `browser`                      | Browser Run, its image `profile.browser`                                                                                          |
| `ai`                           | the fleet's AI, which the node runs with credentials it holds (docs/environments.md, "AI")                                        |
| `images`                       | the node's Images                                                                                                                 |
| `plain_text`, `json`           | the value                                                                                                                         |
| `secret_text`                  | a secret of the environment, set by the service                                                                                   |
| `service`                      | the fleet deployment `profile.services` maps the script to; a script the fleet does not run is left out of the env                |
| `send_email`                   | the fleet's mail provider `profile.sendEmail[name]` names (its default otherwise), with the binding's restrictions                 |
| (mail in)                      | the Worker's `email()`: `profile.bridge` or `profile.inbound` name its secrets (docs/environments.md, "Mail in without Cloudflare") |
| `containers: [{ class_name }]` | the class's container, its image `profile.containers[class_name]`                                                                 |
| anything else                  | refused                                                                                                                           |

`profile.r2` (and `profile.artifacts.packs`) is one store. On AWS its
`endpoint` is the region's S3 endpoint, and `buckets` maps each
`bucket_name` to an S3 bucket, because S3's bucket names are global and
R2's are the account's; the key should reach only those buckets, and only
the node reads it. On GCP the `endpoint` is `gs://`: the node reaches
Cloud Storage as its own service account, which needs access to the
buckets, and the store names no key. Make the buckets beforehand: the
deploy doesn't create them.

An R2 binding's multipart uploads are S3's own. On a `gs://` store they are
refused: an object goes up whole. An upload that is neither completed nor
aborted stays in the bucket (R2 drops it after a week): give the bucket a
lifecycle rule for incomplete uploads. A `ssecKey` is taken and not applied:
the objects have the store's own encryption, and are read without the key.

The profile carries no credential for a process: AI and mail are the
fleet's capabilities (docs/environments.md, "The node's capabilities";
the AI catalog is configured as [ai-providers.md](ai-providers.md)
describes), and a profile with `ai` or `secrets` is refused.

`migrations` is Cloudflare's record of classes; on Cell a class is hosted
while a binding names it. `compatibility_date` and `compatibility_flags`
are not read: the adapter is one behaviour (docs/environments.md).

## Decisions

- **No Workers for Platforms in Cell** (decided 2026-11-26, see the top):
  installs deploy account Workers directly; this harness is not a product.
- **GitSpace's platform Worker stays on Cloudflare for the trial.** Its
  deployer names `https://api.cloudflare.com/client/v4` in a constant and
  dispatches with `env.DISPATCHER`. The smallest seam, for GitSpace to
  take: the API base as configuration (`CLOUDFLARE_API`) and the
  dispatcher as a binding the platform can point at the fleet (a service
  binding, or a `fetch` to `{tenant}.{fleet domain}`). With them the
  platform's upload, revert and probe code runs unchanged against this
  service. Until then the drill makes the deployer's exact request itself.
- **Services the fleet does not run** (`gitspace-auth`, the release channel,
  the platform) are left out of the env: GitSpace checks `env.ASSETS` and
  `env.PLATFORM_SERVICE` before use. Cloudflare would refuse the upload.
- **Quotas, credits and CPU limits** are not built (cut this week).
- **A Worker's own Artifacts remote** is reached in-process, by the app and
  by its objects (`worker.ts` `ownGitRemote`): GitSpace's code store pushes
  a new repository's first commit to it, as Cloudflare's Artifacts is
  reached without the Internet.

## The drill

`bun drills/gitspace.ts` (one node, MinIO for the fleet and R2's stand-in,
an R2 bucket for Artifacts packs, or that MinIO with `--packs local`, which
needs no Cloudflare token; Docker for the browser, the git agent and the
sandbox):

1. GitSpace's release (built by GitSpace's own `buildWorkerRelease`, its
   metadata by its own `scriptUploadMetadata`) uploaded with the deployer's
   multipart request: accepted, health-probed, live; `/healthz` answers
   with its version.
2. `POST /v1/accounts/bootstrap`, signed with the tenant's root key:
   through the vault, settings, project secrets, storage, project index,
   project authority, automations and releases objects.
3. A workspace's `BrowserSessionDO.execute` opens a tab in the cloud
   browser (Browser Run on Cell: Chrome in a container) and lists it.
4. A probe Worker of GitSpace's own code store
   (`packages/runtime-workspace-do/src/artifacts.ts`) creates a project
   repository, forks a workspace from it, and `git clone` with a token has
   the project's initial commit.
5. `env.AI.models()` lists the fleet's catalog in Workers AI's tasks.
6. GitSpace's sandbox Worker (a container class) uploads and its image
   preflight execs in a sandbox container. Its image is GitSpace's own
   Dockerfile's (`gitspace-sandbox:cell-trial`, built beforehand): on
   a development machine its builder stage (`build-runtime.ts` under Bun 1.4.0 in Docker
   Desktop) spun for 20 minutes, so its runtime layers were built on the
   host with the same GitSpace steps (`buildInitialRuntime`,
   `partitionRuntime`, 2.4 s) under Bun 1.4.4, and the final stage copies
   them. The sandbox Worker has no health route: its upload is not probed
   (`healthPath` per script).
7. A release that does not answer its probe is rolled back and the upload
   fails; the release before still answers.
8. A suspended tenant answers 404; resumed, it answers again.

Two stand-ins remain: the deployer's request is made by the drill (the
platform Worker stays on Cloudflare), and Durable Object methods the
Worker's authenticated API would reach (a browser step) are called as
their stubs call them, through the node's internal listener, without
GitSpace's device authorization in front.

## The machine drill

`drills/gitspace-machine.ts` runs a GitSpace cloud machine's whole
lifecycle on the node's container engine, GitSpace unmodified. Outbound
intercepts need Linux Docker, so from a machine with Docker Desktop it runs
through `drills/dind/run.sh`, with
`DIND_MOUNTS="/tmp/gitspace-build /tmp/gitspace-release $CELL_SECRETS_DIR"`
and `gitspace-sandbox:cell-trial` loaded into `cell-dind`. Its checks:

1. The account and sandbox Workers upload, the account bootstraps, and an
   API client enrolls with a root-signed invite (GitSpace's device grants).
2. `machine.createSandbox`: the account registers the machine's key, and
   its compute provider starts the sandbox container.
3. host.js's signed control calls are accepted. It serves GitSpace's RPC
   on 8081, and the account lists the machine `online`.
4. host.js's relay WebSocket (`wss://<tenant>.gssh.dev`) reaches the
   account through the intercept, with frames both ways.
5. A machine-authority procedure (`project.seed`) goes through the
   account's `/rpc`, the platform relay and the sandbox Worker to host.js,
   and host.js answers it.
6. The container has standard-1's resources.
7. Sleep ends the container, and destroy removes the machine.
8. Twenty sandboxes run at once, and the 21st is refused in Cloudflare's
   words (`max_instances`).

On a fleet, a machine reaches its account's hostnames through the tunnel.
Here, the drill's entry module subclasses `GitSpaceSandbox` with
`outboundByHost` for those two hosts (HTTPS intercepted with the node's
CA). It also exports `@cloudflare/sandbox`'s `ContainerProxy`. The
platform relay's compute routes (`/__platform/tenants/<t>/provider/compute/*`,
`/state`) are a stand-in in the drill, modeled on GitSpace's
`compute-provider.ts`. The shared setup is in `drills/fixtures/gitspace/harness.ts`.

## What an AWS fleet needs to run the same

- The celld build with the output-gate change (one id per held output);
  GitSpace's bootstrap fails without it.
- No platform layer (decided: see the top); the drill's harness ran beside the fleet with the fleet bucket's
  credentials, a bearer token, and a profile: `r2` (an S3 endpoint; the
  tenants' buckets, `gitspace-<tenant>-blobs`, made beforehand: the service
  does not create buckets), `artifacts` (an S3 bucket for packs, the agent
  image), `browser` (its image), `containers.GitSpaceSandbox` (GitSpace's
  sandbox image), and the profile secrets' values (the stores' keys, read
  only by the node); the AI catalog is the fleet's capabilities.
- DNS and TLS: each tenant's hostname (`{tenant}.{domain}`) and the
  sandbox's at the fleet's load balancer over HTTPS; Artifacts remotes are
  `https://{hostname}/git/...` (a Worker's own are reached in-process).
- Images the nodes load from the fleet bucket (the deploy saves them
  there): the browser, the git agent and GitSpace's sandbox image, and real
  Linux Docker on the nodes (no
  `CELLD_CONTAINER_PUBLISH`).
- Egress to the Internet from app processes and containers (GitSpace
  reaches GitHub and model providers).
