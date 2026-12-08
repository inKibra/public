# @inkibra-cell/platform

GitSpace on Cell. Cell does not implement Workers for Platforms (decided
2026-11-26: installs are single-customer and deploy account Workers
directly; see [docs/platform.md](../docs/platform.md)).

GitSpace now runs with no platform at all (a **direct install**: its
install kit's Wrangler projects deployed with `cell wrangler deploy`,
`../cli/wrangler-project.ts`; `work.recordless.studio` runs so,
`deployments/01-inkibra-cell/gitspace.ts`, and `drills/gitspace-direct.ts`
proves it). This package holds what the platform-shaped drills still use
(`drills/gitspace.ts`, `drills/gitspace-machine.ts`: GitSpace's account
Worker deployed as its platform deploys it, with Cell's browser,
Artifacts, AI and code mode checks):

- **The install's platform** (`install-platform.ts`): what a tenant's
  account Worker asks GitSpace's platform (its state, and the compute
  provider in front of GitSpace's sandbox Worker), answered on the fleet.
  A deploy or revert from the account is refused.
- **The deploy harness** below, which uploads GitSpace's Workers onto a
  fleet for those drills. It gets no features beyond what they need.

The deploy harness: a fleet's control plane for Workers uploaded as
Cloudflare's Workers for Platforms takes them (a script upload's modules and
metadata), each team account one environment of the fleet. It owns the REST
surface (`service.ts`; the upload's build and deploy are `../cli/upload.ts`,
shared with `cell wrangler deploy`) and a small server
(`server.ts --config FILE`). The mapping of upload metadata to Cell bindings
is the Cloudflare adapter's (`../cloudflare/upload.ts`); environments,
releases, secrets and rollback are `../cli`'s.

See [docs/platform.md](../docs/platform.md): GitSpace's deploy calls, the
service's routes and decisions, and `drills/gitspace.ts`, which runs
GitSpace's account Worker on it unmodified.
