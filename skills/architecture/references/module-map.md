# Architecture module map

Use this map to locate the existing owner before inventing a package.

- `packages/inkibra/*-api/` and `*-runtime/`: cohesive domain packages in API/runtime pairs (`mail`, `streams`, `workflow`, `analytics`, `sites-lite`, `message-channel`, `script-toolchain`). An API package owns current types, helpers, pure rules and every wire contract, and may own portable clients or domain-facing UI; its runtime implements them against injected dependencies.
- Root `type-{sub-domain}.ts` modules group related concepts inside their larger domain. Existing `type.ts`/`types.ts` owners remain canonical until deliberately reorganized; never introduce a duplicate.
- `packages/inkibra/router/` and `router-runtime/`: route factories, route schemas, result types, and context/event-stream transport primitives used by API packages; the runtime side serves them (`createBackend`).
- `packages/inkibra/dal-connection/`, `query-cache/`, `filters/`: storage on servers, the client cache, and predicates for both.
- `packages/inkibra/denzel-*`: hosts. Bun, Workers and Cloudflare adapters, and the CLI.
- `packages/inkibra/site-driver-*`: the site build and its React, Workers and CLI surfaces.
- `packages/inkibra/build-pack/`, `schema-runtime/`: the build and the generated validators.
- `packages/inkibra-cell/`: the Cell runtime (`celld`), its CLI and its fleet tooling.
- `packages/inkibra/tauri-plugin-*`: native capabilities for Tauri apps.

Products that build on these live in their own packages and compose them in a host; this repository's product packages are listed in `../local/references/module-map.md` when present.
