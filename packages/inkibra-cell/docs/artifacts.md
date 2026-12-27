# Artifacts on Cell

Cloudflare Artifacts (versioned storage that speaks git) on a Cell fleet:
the `artifacts` binding (`env.ARTIFACTS`), Cloudflare's API and errors, and
a git remote that standard git clients clone, fetch and push. The spec is
Cloudflare's: the `Artifacts`/`ArtifactsRepo` types in
`@cloudflare/workers-types`, Cloudflare's Artifacts documentation, and what
the real service does, observed by a conformance suite that runs the same
calls and the same git clients against both. Where Cell differs, it is
listed, for review, under
[Differences from the live service](#differences-from-the-live-service-decided).

| Path                                                         | What                                                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `artifacts/repo.ts`                                          | the repository cell: refs, pack log, tokens, events, the commit point, git over HTTP, reads, fork, compaction |
| `artifacts/index-cell.ts`                                    | a namespace's index: `list()`, and the sweep                                                                  |
| `artifacts/binding.ts`                                       | `env.ARTIFACTS` and the repository handle (`ArtifactsRepo`)                                                   |
| `artifacts/agent/`                                           | the container: real git and a small agent (`agent.ts`, the pre-receive `hook.ts`, `Dockerfile`)               |
| `artifacts/packs.ts`                                         | where packs live (object storage, SigV4-presigned for the container)                                          |
| `artifacts/errors.ts`, `validate.ts`, `tokens.ts`, `mime.ts` | `ArtifactsError`, argument checks, tokens, `readFile`'s content type                                          |
| `cloudflare/artifacts.ts`                                    | the cells as cell types of a deployment, the binding over cell calls, the git route in the app process        |
| `artifacts/conformance/`                                     | the conformance Worker, its deployer for Cloudflare, and the suite                                            |
| `artifacts/repo.test.ts`                                     | the fault suite on the local harness (`artifacts/testing.ts`)                                                 |
| `drills/artifacts.ts`                                        | the conformance suite and faults on three real nodes                                                          |

## Using it

```ts
worker(module, {
  bindings: {
    ARTIFACTS: {
      $binding: 'artifacts',
      namespace: 'default',
      origin: 'https://repos.example.dev', // the git remote's origin: this deployment's hostname
      objectStore: 'artifacts', // a declared objectStore(): the packs
      // maxRepositoryBytes: 10 * 1024 ** 3, // optional: the operator's bound on a repository's size; none unless set
    },
  },
  artifacts: {
    image: 'artifacts/agent/Dockerfile',
    namespace: repos,
    index: { namespace: repos },
  },
});
```

`{ $binding: 'artifacts', namespace, service: 'artifacts' }` binds another
deployment's namespace (its repositories are that deployment's cells, and
its app process serves their remote). The namespace policy of the
repository cells grants the object store, outbound to its host (the
sweep), and `namespace:<own>` as a caller (a fork calls the target cell).

A remote is `<origin>/git/<namespace>/<repo>.git`, as Cloudflare's
`https://<account>.artifacts.cloudflare.net/git/<namespace>/<repo>.git`.

## Design

**A repository is a cell** (`artifacts-repo`, keyed `<namespace>:<lowercased
name>`). Its SQLite is the authority:

- metadata (`repo`): id, name, description, default branch, read-only,
  times, source, status, and a generation that every change of refs or packs
  bumps;
- `refs`, changed only by compare-and-swap against the values a push was
  made against;
- the pack log (`packs`): one row per committed pack (object key, size,
  SHA-256, the repository that pushed it), rows a fork took from its parent,
  and `superseded_by` for packs a compaction replaced;
- `retired_packs`: a deleted repository's packs, still named;
- `tokens`: SHA-256 of each token's secret, scope, expiry, revocation. Git
  requests are authorised here; the container never sees a token;
- `leases` (compaction) and `events` (created, pushed, imported, forked,
  compacted, deleted).

The binding's metadata and token calls are answered by the cell alone.
`create`, `get`, `delete` go straight to the repository's cell (it decides
uniqueness itself); the namespace's **index cell** (`artifacts-index`)
only lists. A repository is registered in the index before it exists:
`create`, `import` and `fork` register first, before a row or an upload, and
answer `INTERNAL_ERROR` (leaving nothing behind) when the index does not
confirm it. A repository confirms its registration again once a day on use,
and when the sweep finds it missing; a confirmation that fails is retried on
the cell's alarm, backing off to an hour. `list()` asks each repository on the
page for its row, so a row is never stale.

**Packs live in object storage**, immutable: `<prefix><namespace>/packs/<sha256>/<writer>~<upload>.pack`
and `.idx`. The SHA-256 names the content; the writer is the repository that
uploaded it (its lowercased name, which is its cell's key); the upload id
gives each upload its own key, so the sweep deleting an unnamed copy can
never race a new upload of the same bytes. A committed pack also gets
`<key>.committed`.

**The container runs real git.** Each repository cell has one
(`ctx.container`, on the node's own Docker engine): a bare repository on
its disk that is only a cache of the cell's state, and the agent, which only
the cell talks to (`getTcpPort(8080).fetch`). Before any operation the cell
makes sure the agent holds its generation (`/sync`: refs, shallow boundary,
packs by presigned URL, downloaded once and hash-checked); an agent holding
another answers 409 and is synced. The packs reach the container through
`PackStore`, the seam the containers track's attach-packs replaces (the node
hard-linking packs from its own content-addressed cache).

### A push

```mermaid
sequenceDiagram
  participant C as git client
  participant A as app process
  participant R as repository cell
  participant K as container (git + agent)
  participant S as object storage
  C->>A: POST git-receive-pack
  A->>R: fetch (body streamed)
  R->>R: token: write scope, not read-only
  R->>K: /receive-pack (synced first)
  K->>K: receive-pack into a quarantine; pre-receive hook
  K-->>R: proposal: ref updates, packs (sha256, size)
  R->>R: CAS check; all stale: refuse, nothing uploaded
  R->>K: upload to these presigned URLs
  K->>S: PUT pack, idx
  R->>R: ONE transaction: CAS refs again, pack rows, push event, generation
  R->>K: verdicts (leaves only once the commit is durable: the output gate)
  K->>K: hook exits; report-status, with the cell's verdicts
  K-->>C: report-status (through R and A)
  R->>S: mark <key>.committed
```

- **The commit point** is the cell's transaction. The verdict is an output
  of the cell, held at the output gate until the commit is durable
  (the celld node spike §4), so git reports success only for a durable push.
- **Racing pushes**: both are proposed against the same old value; one CAS
  wins, the other's ref reads `ng <ref> stale ref` in report-status, which
  git shows as `! [remote rejected] main -> main (stale ref)`, as on
  Cloudflare. The agent rewrites report-status with the cell's verdicts (a
  ref the cell refused is `ng` whatever git said); `--atomic` refuses all.
- A push is uploaded with `receive.unpackLimit=1`, so every push is a pack.
- **A retried push is acknowledged.** A ref already where a push takes it
  is a push whose answer was lost and that was sent again: `ok`, not `stale
ref` (the fleet drill found a resent push refused although it had
  committed).
- **Large bodies** reach the container in 8 MiB parts (`/stage/<id>`), then
  the request names them: the node carries a body to a container's port
  whole, base64 in a message, and a push near 50 MiB passed that limit.
- A crash between the upload and the commit leaves a pack nothing names:
  invisible, and swept after the grace. A container killed after the commit
  loses nothing: the next one syncs from the cell and fetches the packs.

### A fetch

Sync, then `git upload-pack --stateless-rpc` with the client's
`Git-Protocol`: protocol v2 and v0/v1, shallow and deepen, `filter`
(partial clone: `uploadpack.allowFilter`), and any object by id
(`allowAnySHA1InWant`, `allowReachableSHA1InWant`, `allowTipSHA1InWant`), so
`git fetch --depth 1 --update-shallow <remote> <commit id>` works.
`ref-in-want` is off, as on Cloudflare: git answers `want-ref` with
`wanted-refs` before `shallow-info`, which clients refuse from a shallow
repository.

### Import, fork, reads

- **Import**: the container fetches the remote's branch (its default branch
  unless named, `--depth` when given) into a scratch repository, repacks it
  into one pack, and proposes it like a push; the cell commits ref, shallow
  boundary, pack row and status `ready` in one transaction. Meanwhile `get()`
  answers `IMPORT_IN_PROGRESS`. It is streamed to disk: no in-memory pack, no
  40 MB cap. An import whose process ends leaves nothing.
- **Fork**: the parent's cell sends its refs (the default branch's only,
  unless `defaultBranchOnly: false`), shallow boundary and live pack rows to
  the target's cell, which commits them with a token in one transaction. No
  pack is copied: the rows name the parent's objects, which stay named while
  any repository (or retained version) names them, so a fork of a fork
  outlives its parents' deletion. Forks of the same repository are read-only on
  the source cell and run concurrently.
- **Reads** run in the container: `git cat-file` (`readBlob`, `readCommit`,
  `readTree`, which reads a commit's id as its tree), `git ls-tree` +
  `cat-file` (`readFile`, its content type from the extension or the bytes),
  `git rev-list --first-parent` (`log`). Refs resolve as Cloudflare's do: none
  is the default branch, a full commit id itself, a name a branch or else a
  tag; `HEAD`, `refs/...` and abbreviated ids resolve to nothing.

### How packs reach the container

Two transports behind one seam (`RepoHost.attached`, else `PackStore`):

- **`attached`** (the default): the node's pack cache (attach-packs). On
  each sync the cell attaches every live pack and its index (`{ sha256,
name: 'pack/pack-<name>.pack', key }`, with the repository's declared
  object store), the node links them read-only into the container's
  `/srv/packs` (from its cache by SHA-256, or streamed from the store by key
  and checked), and git reads them in place through
  `objects/info/alternates`. A push's pack and index go to `/srv/outbox`,
  the cell adopts each (`{ sha256, key, store }`: into the cache and the
  store, durable before the commit), then commits. A container that wakes
  on the node it last ran on finds its packs cached; an `attached` event
  records each sync that had to download.
- **`presigned`**: the cell signs a URL for each object (SigV4, an hour) and
  the agent downloads packs and indexes, checks the SHA-256, and uploads a
  push's pack and index itself. The container must reach the object store.

**The node's transfers retry** (`crates/celld/container_packs.rs`): an
adopt's upload and an attach's download are tried up to six times, pausing
250 ms and doubling to 8 s, and an upload that lands but whose answer is
lost is found by a `head` before the next attempt. Every multipart upload
that does not complete is aborted, on every attempt, so the store holds no
open upload (object_store's `WriteMultipart::finish` returned a failed part
without aborting; `crates/celld/bucket.rs`'s `put_multipart_stream` now
writes every multipart upload of the node, the fleet bucket's included). A
pack its storage does not hold fails at once. Tests:
`a_failed_part_or_read_is_tried_again_and_no_upload_stays_open` and
`an_upload_that_keeps_failing_is_aborted_and_keeps_nothing`, against a store
that fails transiently as a development machine's link to R2 does.

**Decision: `presigned` stays as a fallback**, set per binding
(`packs: 'presigned'`), for two cases only: rows written before
attach-packs carry no index hash, so they cannot be attached and go by URL
whatever the binding says; and a fleet whose nodes predate attach-packs (a
celld without `packs.attach`) can still serve its repositories. Neither
needs new code, and the conformance suite runs both (`ARTIFACTS_PRESIGNED=1`
for the local fallback).

Made the default after `drills/artifacts.ts --packs attached` passed the
whole suite and every fault check twice in a row on four nodes with packs
in R2 (runs 3 and 4, 2026-11-25; run 3 retried one upload a transient
failure cut, and landed it). An earlier run (2) lost step 8: its
repository was empty after the restore. `drills/artifacts-restore.ts` (the
restore alone, in a loop, with faults on the pushes before the checkpoint,
every log and state kept on failure) found its cause, and four bugs
around it.

The cause was the drill's, not the product's. The drill swept the
namespace through a cell keyed `b.<base64('cell-conf')>`, while the
adapter keys the namespace's index `cell-conf` (a name made only of key
characters is its own key). That index was empty, so the sweep (grace 0)
deleted every pack whose `.committed` marker had not landed yet. The
restored repository then named packs that were gone: its sync failed, an
unchecked `ls-remote` printed nothing, and the next push still landed. The
loop reproduced exactly that before the fix. Both drills now key cells as
the adapter does, and the restore drill checks the repository is indexed
before it sweeps.

The bugs, each fixed with a regression test:

- the cell wrote a push's `.committed` markers to object storage before it
  relayed git's report, so a slow or failing marker PUT (R2 timing out on
  a development machine) held the answer of a committed push back until its reader gave
  up, and the client saw a failure; markers are now written beside the
  push, retried ("the push answer" in `artifacts/repo.test.ts`);
- once the reader had gone, writing to the answer threw and aborted the
  transaction; before the verdict, that left the container's pre-receive
  hook waiting forever, nothing committed and the next push hung. The
  answer now drops what no one reads and the transaction runs to its end
  (same suite);
- Docker Desktop can stop reporting a container's exec exits (an exec
  listed as running with a dead pid, every later one the same). celld
  waited on that with no deadline, and a pack adoption hung its push and
  every push of the repository behind it. celld now bounds `capture` (30 s)
  and each engine step of an adoption (60 s); a failed adoption refuses its
  push and replaces the container ("a pack the node could not adopt…" in
  `repo.test.ts`);
- a port fetch to a container that died never settled (fixed by the
  containers track in the executor: the fetch races the container's exit).

The exports in the loop show the checkpoint, the restore and the sync
after it correct in every iteration. The drill checks every push around
the checkpoint (`8 the pushes before and after the checkpoint land`).

### Push limits

Before git sees a push, the cell refuses one over 64 MiB (all its data;
a self-hosted fleet may raise the limit for a namespace, `maxPushBytes` in
its Artifacts settings, or for every one, `INKIBRA_ARTIFACTS_MAX_PUSH_BYTES`,
for a repository whose single commit is larger)
with Cloudflare's three `remote: error:` lines and `ng` per ref. The app
process reads a push as it arrives (`git-http.ts`): past the limit it keeps
only the push's commands, counts the rest, and hands the cell the commands
and the count, so the cell checks the token as for any push and refuses
without the data. The app process's server takes a request up to Workers'
largest (500 MB); a larger push is cut off there, as Bun's 128 MiB default
once cut off every push over it (a 502, and no refusal to split by). When git
has the pack (the pre-receive hook), the agent reports its largest object
and its largest folder (counting the entries of any tree large enough to
hold 1,000); the cell refuses an object over 32 MiB with Cloudflare's four
lines and an unpack failure (no `ng` lines, as Cloudflare), or a folder of
more than 100,000 entries (row 11 of the differences, decided: the
documented limit). Neither the documented 50,000 objects a push (row 9) nor
the documented 1 GB a repository (row 10) is enforced, as by the service. A
repository's size is bounded only where the operator sets one: the
binding's `maxRepositoryBytes` (an environment's `artifacts.maxRepositoryBytes`
in the upload profile); a push that would bring the live packs past it is
refused with `artifacts_repository_too_large`. Nothing of a refused push is
uploaded.

### Compaction, the sweep, restore

- **Compaction**: past 16 live packs, a push starts one (or call
  `compact()`). The holder of the cell's compaction lease has the container
  write one pack of everything the live packs hold, reachable or not
  (`pack-objects --all --keep-unreachable`), uploads it, and commits it with
  the rows it replaces (those live when it started) marked `superseded_by`. A
  push that commits meanwhile keeps its own row live. Containers syncing
  later fetch the one pack; a container with the old ones still serves.
- **The sweep** (`sweep()` on the index cell) deletes an upload only when no
  repository of the namespace names it (live, superseded or retired), it has
  no `.committed` marker still within retention, and it is older than the
  grace (24 h: a pack is uploaded before its push commits). It does not take
  the index's word for which repositories exist. Each writer that a key names
  and the index does not list is asked itself what it names, and registers
  again. An upload is deleted only when its writer answered without naming it
  (known dead). An upload whose writer is unknown (a key from before writers
  were recorded) or could not answer is kept. A registration lost for any
  reason never costs a repository a pack it names, committed or acknowledged
  with its marker not yet written. With LTX retention
  off (`CELLD_LTX_RETENTION_SECS` unset: every version is kept) a committed
  pack is never deleted. With a retention, the sweep renews the marker of
  every pack named now, so a marker's age is when a version last named it.
  It runs once a day, on the index cell's alarm; `retentionSecs` on the
  binding says the fleet's retention.
- **Restore**: `cell restore` of a repository cell (`--checkpoint` or
  `--version`, cell-migrations.md) gives refs and a pack log whose packs all
  exist; the next operation syncs the container to it. The state generation
  the cell and its container compare is random, never a count, so a restored
  cell never meets a container holding another history under its number.

### Tokens and the remote

Tokens are Cloudflare's: `art_v2_x_<40 hex>?expires=<unix s>`, ids of 16
base-36 characters. Git presents one as `Authorization: Bearer <token>`
(whole, or the secret before `?expires=`) or as Basic auth's password (any
user name). Answers: no credentials, `401 Authentication required` with
`WWW-Authenticate: Basic realm="artifacts"`; a bad, expired, revoked or
other repository's token (or no such repository), `403 Invalid or expired
token`; a read token on receive-pack, `403 Insufficient permissions`.

## Conformance

`ARTIFACTS_TARGET=cloudflare|local|<url> bun test artifacts/__tests__/conformance.test.ts`.
`artifacts/conformance/cloudflare.ts` deploys the conformance Worker
(`cell-conf-artifacts`, namespace `cell-conf`) to inKibra's account with the
zone token (which can deploy Workers with an `artifacts` binding);
`--delete` removes it. The same Worker module runs on a fleet
(`cloudflare/__tests__/fixtures/artifacts/conformance.cell.ts`,
`drills/artifacts.ts`).

What it covers, with real git clients: create/get/list (paging, every
field)/delete and their errors (names, case, length, options); tokens
(scope, TTL bounds, listing, revocation by id and by token); git auth
(none, bad, read on push, Bearer and Basic, either token form); push,
tags, ls-remote, clone over v2 and v0; depth-1 fetch by commit id; partial
clone (`blob:none`); racing pushes; a read-only repository; every read and
its edge cases; fork, fork of a fork after the parent's deletion,
`defaultBranchOnly`; import (shallow, public) and its errors; the 64 MiB
per-push limit; and Cloudflare's ArtifactFS (`github.com/cloudflare/artifact-fs`,
built with Go 1.26 into an image, FUSE in a privileged container:
`ARTIFACTS_FS_IMAGE`), which mounts a repository from a blobless clone and
hydrates files as they are read, against both.

| Target                                   | Result                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| real Cloudflare Artifacts                | 22 of 22 (each difference asserted per target)                                                                                 |
| Cell, local harness                      | 22 of 22, packs through the node-like cache (default) and by URL (`ARTIFACTS_PRESIGNED=1`)                                     |
| Cell, four nodes (`drills/artifacts.ts`) | 20 of 20 before the new limit tests; with `--packs attached` 21 of 22 (the node's adopt to R2 failed on a TLS alert, see Open) |

The drill (four celld nodes on a development machine, Docker Desktop, packs in an R2
bucket because a fenced container reaches only the Internet; results in the
workspace drive, `results/artifacts-drill-2026-11-25.json`): the suite
passes through the fleet; pushes through each node land and a clone through
a third has them; the node owning the repository is killed and every
acknowledged push is there through a survivor 9-12 s later (the owner's
lease), and a push lands after; a container killed during a 24 MiB push
leaves either an acknowledged push that is there or a failed one that is
not, and the push again lands on a new container; a fork while its parent's
node is lost is either there whole or refused with its name free (it was
refused: the parent had no owner until its lease passed); the owner's node
killed during a 24 MiB push leaves it acknowledged and there, or failed and
not visible, and what is visible clones; a repository checkpointed, pushed
to, compacted and swept, then restored from the checkpoint (`restoreCells`),
is at the checkpoint's head, clones and takes a push; nothing is left
running.

The same drill with `--packs attached` (results in
`results/artifacts-drill-attached-2026-11-25.json`) passes every fault check
with packs through the node's cache.

**GitSpace, unmodified** (`drills/gitspace-artifacts.ts`, two nodes, results
in `results/gitspace-artifacts-drill-2026-11-25.json`): GitSpace's Artifacts
code store (`packages/runtime-workspace-do/src/artifacts.ts`) in a probe
Worker, and its machine's `acquireCheckout`
(`packages/runtime-machine/src/artifactfs.ts`) run against the same remote.
Every check passes:

- `ensureEmptyProject`: create, the creation token revoked by plaintext,
  the first commit pushed from the Worker (its own remote, in-process);
- `importProject` at GitSpace's copy depth; `projectImported`;
- `forkWorkspace` (`defaultBranchOnly: false`);
- `resolveRef`, `readCommit`, `readTree`, `readBlob`, `readFile`, `log`,
  `listSnapshotPaths`;
- `setBranch` and `initialCheckpoint` (60 s write tokens, revoked by id);
- `credentials`, then the machine's checkout by git (`fetch --depth 1
--update-shallow` of the commit by its id) and through ArtifactFS
  (`--require-commit`, mounted, a file hydrated);
- `ensureMachineSeedTarget` then `discardEmptyProject` (an empty
  repository's advertisement), `deleteRepository` twice.

`acquireCheckout` insists on an https remote, so the drill puts a TLS front
(self-signed, trusted through the git environment) before the fleet.

The fault suite (`artifacts/repo.test.ts`, 11 tests): container killed
before the commit (nothing visible, nothing named swept); object storage
unreachable (push fails, nothing visible); container killed after the
commit (the push is there, a new container serves it); acknowledged pushes
survive the container's disk; compaction (one pack, superseded named, a
fresh container needs only the new pack, two compactions: one lease);
compaction during a fetch; a push during a compaction keeps its pack; the
sweep (orphan goes after the grace, named and committed never, a deleted
repository's packs kept); restore to each earlier version after a
compaction and a sweep is fetchable.

## Differences from the live service (decided)

Each row is a place where Cloudflare's live service (measured 2026-11-25 on
account `2ed07d2f…` by the conformance suite and probes) differs from its
documentation, or from what Cell can do. Every row is asserted per target in
the suite (`decision(...)` in `artifacts/__tests__/conformance.test.ts`), so
changing Cell's side is a one-line change there plus the code. **The last
column is Brad's decision (2026-11-26), by one rule: "we don't want to make
Cell worse". Where the live service is buggy, Cell follows the docs; where
Cell is better behaved, it keeps its behaviour; limits follow the
recommendations, and a repository's size is the operator's to bound
(`maxRepositoryBytes`, none by default: installs serve one customer, whose
monorepo may pass 1 GB). A live bug is never copied.**
The rows where the live service contradicts its own documentation are
drafted as bug reports for Cloudflare (`reports/cloudflare-artifacts-bugs.md`
in the Artifacts workspace's drive).

| #   | Topic                                                  | Live service                                                                                                                       | Documented                                                                    | Cell today                                                                                  | Recommendation                                                                                                                                                               | Decision |
| --- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 1 | `lastPushAt`, `updatedAt` after a push | `lastPushAt` stays `null`; `updatedAt` stays the creation time | "ISO 8601 timestamp of the last push, or null if never pushed" | both are the last push's time | docs: callers that read them want the documented meaning; nothing can rely on a field that never changes | docs: live is buggy (Cell keeps the documented meaning) |
| 2 | push to a read-only repository | accepted | "Whether the repository is read-only" | refused, `403 Artifacts repository is read-only` | docs: Cloudflare's own simulator refuses too; the live behaviour is a bug | docs: live is buggy (Cell refuses) |
| 3 | `fork()` with `defaultBranchOnly` true (the default) | copies every ref | "defaultBranchOnly (default true)" | copies only the default branch | docs, with a watch: GitSpace passes `false`, so nothing of ours depends on it; if Cloudflare fixes the service, both agree | docs: live is buggy (Cell forks the default branch only) |
| 4 | an import that fails | its name stays taken (`ALREADY_EXISTS`) though `get()` says `NOT_FOUND`, until `delete()` | not described | leaves nothing: the name is free | Cell's: GitSpace's refused-import path creates the same name next, which the live service would refuse | Cell's: better behaved (the name is free) |
| 5 | an import's `defaultBranch` | answers `main` while `HEAD` is the remote's branch (`master`) | "Branch to import (defaults to the remote's default branch)" | the imported branch | docs: metadata and `HEAD` agree | docs: live is buggy (Cell answers the imported branch) |
| 6 | `import` with `depth: 0` | `INTERNAL_ERROR` | depth is a positive number | `INVALID_INPUT` "Invalid source.depth: must be a positive integer." | docs: as Cloudflare's simulator | docs: live is buggy (Cell answers `INVALID_INPUT`) |
| 7 | `delete()` timing | the name frees a few seconds later; a second `delete()` meanwhile answers `true` | "true if deleted, false if not found" | free at once; a second `delete()` answers `false` | docs: deletion is synchronous here; matching the delay would mean inventing one | docs: live is buggy (Cell frees the name at once) |
| 8 | wrong types (`description: 5`, `readOnly: "yes"`) | coerced (`"5.0"`, `true`) | `description: string`, `readOnly: boolean` | `INVALID_INPUT` "Invalid input." | docs: as Cloudflare's simulator | docs: live is buggy (Cell refuses wrong types) |
| 9 | more than 50,000 objects in a push | accepted (51,002 measured) | "Maximum objects per push: 50,000" | accepted, as the service | live until Cloudflare enforces it (then docs): refusing what the service accepts would break a client that works on Cloudflare; the words are ours, Cloudflare's are unknown | live, as recommended: not enforced until Cloudflare enforces it (then docs); Cell now accepts such a push |
| 10 | a repository past 1 GB | accepted (1.4 GB in 24 pushes) | "Maximum storage per repository: 1 GB (repos created on or after 2026-09-29)" | accepted, as the service, unless the operator sets `maxRepositoryBytes`; past it, refused: `artifacts_repository_too_large: …` | docs: a fleet needs a bound on a tenant's storage; the words are ours | live by default; operator-configurable bound (`maxRepositoryBytes`, unset = no limit) |
| 11 | a folder with many entries | refused from about 16,400 entries (`receive-pack connectivity walk exceeds the pending-edge limit`; 16,234 passed, 16,386 refused) | "Maximum entries per folder: 100,000" | refused past 100,000: `artifacts_git_receive_pack_too_many_entries: a folder has N entries, limit is 100,000` | docs (enforce 100,000) or leave unenforced; matching the live limit means copying an implementation artifact | docs, as recommended: 100,000 entries enforced; the live limit (a bug) is not copied |
| 12 | protocol v0/v1 | shallow fetch by commit id fails (`expected shallow list`); `filter` only in v2 | v1 "Partial" (filter, include-tag unsupported) | both work in every version | Cell's: real git's upload-pack, a superset; nothing that works on Cloudflare breaks | Cell's: better behaved (a superset) |
| 13 | agent string, capabilities, progress lines | `gitty/1.0`, its own lists, "Processing objects" | not described | git's own | Cell's: real git runs the protocol | Cell's: better behaved (real git) |
| 14 | a push sent again after it committed (its answer lost) | `stale ref`, presumably (not measured) | not described | acknowledged (`ok`) | Cell's: a lost answer must not turn a landed push into a refusal | Cell's: better behaved (a landed push stays acknowledged) |
| 15 | `CREATE_IN_PROGRESS`'s numeric code | unpublished | the code is named, its number is not | 10301 | Cell's, until Cloudflare publishes it | Cell's, until Cloudflare publishes the number |
| 16 | import size | capped by Workers' memory (40 MB) | not described | no cap: an import streams to the container's disk | Cell's: the design | Cell's: better behaved (no cap) |

Where Cell matches the live service rather than the documentation or the
simulator (no decision needed): `createToken` with a scope other than
`read` is a write token and echoes the scope given (`'admin'`); `listTokens`
lists active tokens only, newest first; revoking a revoked token answers
`true`; refs resolve as the service resolves them (`HEAD`, `refs/...` and
short ids resolve to nothing); the 64 MiB per-push refusal and the 32 MiB
per-object refusal, word for word (with no line per ref for the latter, so
git says `remote failed to report status`).

## Open

- **Container → cell calls** (`interceptOutboundHttp`): not needed; the
  cell drives the container and the hook waits in the agent.
- Event subscriptions (`cf.artifacts.repo.*`), the REST API, bundle/packfile
  URIs, tuned compaction.
- The V8 engine (celld's own `harness.js`) has no Artifacts binding: inKibra's
  Workers run on the Bun engine (`gcp/startup.sh` sets `INKIBRA_CELL_BUN`).
