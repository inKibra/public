# Agent instructions

This repository is a Bun and TypeScript monorepo (Rust where a package needs
it). Packages live under `packages/<scope>/<name>`; each is a workspace with
its own `package.json`, `tsconfig.json` and tests.

## Before you change code

Read the skill for the work, in `skills/`:

| Work | Skill |
| --- | --- |
| Where a module, route or package goes; dependency direction | `skills/architecture` |
| Types, errors, IDs, absence, generated validation | `skills/type-system` |
| Storage, queries, transactions | `skills/data-access` |
| Tests: placement, fixtures, regression contracts | `skills/testing` |
| TypeScript style in this workspace | `skills/typescript-style-workspace` |

## Rules

- Domains split into `{domain}-api` (isomorphic: types, every wire contract in
  `api.routes.ts`, pure rules) and `{domain}-runtime` (implementations against
  injected dependencies). Hosts compose them. API never imports runtime or the
  data layer.
- Validation is generated: Typia calls appear only in `schemas.ts` or
  `*.schemas.ts`. Run `bun run prepare:schemas` after changing one.
- Expected failures return `neverthrow` results with errors from
  `@inkibra/error-base`; no casts to hide a type mismatch.
- Storage goes through `@inkibra/dal-connection`'s typed handles, queries and
  transactions.

## Checks

```bash
bun run check:tsc              # typecheck
bun test                       # in a package: its tests
bun fmt <files>                # format what you changed
```

## inKibra Cell

`packages/inkibra-cell` runs this repository's Workers-style applications on
machines you own. Its README and `docs/` describe the fleet, the CLI and
`cell dev`.
