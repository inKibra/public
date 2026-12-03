// Hand-maintained ambient global augmentation for Workers Cache's
// `ctx.exports` (see `@cloudflare/workers-types`' `Cloudflare.GlobalProps`).
// Cloudflare normally generates this file via `wrangler types`; this
// package deploys through a synthesized wrangler.toml (see
// site-driver-cli/deploy-apply.ts) rather than running that command, so it
// is maintained by hand. Keep `mainModule` in sync with worker.ts's
// top-level exports — every named `WorkerEntrypoint` export gets a
// corresponding `ctx.exports.<Name>` loopback binding typed from this.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import('./worker');
  }
}
