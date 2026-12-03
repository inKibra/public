# Toolchain commands and troubleshooting

Use Bun and the scripts in the current package.json. Workspaces use `workspace:*` for internal dependencies and `catalog:` for shared dependency versions; Nx coordinates package tasks, not code generation.

## Select the relevant command

- Type changes: run `bun run check:tsc` in the affected package if it defines that script (`tsrs -p tsconfig.json --noEmit --fast`, the repository's TypeScript 7.1 checker). Root `bun run check:tsc` checks all packages. Do not invent a package-local command.
- Root `bun run lint` / `lint:errors` compose the existing mechanical checks: `check:tsc`, then `lint:rules`. oxlint (`.oxlintrc.json`, `lint:oxlint`) owns the syntax rules; `lint:contracts` (`scripts/lint-contracts.ts`, on tsrs) owns the repository's type-aware contract rules; the ast-grep rules in `.ast-grep/` own the rest. `bun run lint:fix` applies oxlint fixes. Suppress a finding with `// eslint-disable-next-line <rule> -- <reason>`. Do not introduce another lint authority.
- `bun run lint:format` checks changed-file formatting; `bun run format` applies it, with `bun fmt` and the `[fmt]` section of `bunfig.toml`. Check and fix commands are different operations.
- Run focused tests from the owning package so its bunfig/preload applies. Follow `skill://testing` for contracts, fixtures and placement.
- `bun run knip` reports dead exports. Do not run its fix mode just to inspect results.
- For a reference/dependency claim, use the package-scoped commands in `skill://architecture/references/graph-grounding.md`. Compilation and unused-export checks do not establish canonical type ownership; the report-only `skills/type-system/scripts/audit.ts` is a supporting signal, not a verdict.

Use only checks relevant to the changed inputs; do not repeatedly run unchanged evidence or whole-workspace checks for documentation edits.

## Schema preparation and loading

See the [build-pack README](../README.md#prepare-schemas) for the preparation/cache contract. Root `bun run prepare:schemas` prepares every schema source and codemode `.tool.ts`; ordinary preload/build consumers read only the prepared output. Do not generate or commit sibling `.schemas.js` files, hand-build a replacement transform, or make build-pack depend on its higher-level consumers. Missing prepared assets during local setup belong to the approved workspace preparation flow, not an ad hoc bypass.

## Diagnose schema failures

Typical errors and what they mean:

- `Schema source <path> is not prepared` / `… are stale (<file> changed)`: run `bun run prepare:schemas`. Staleness follows the source and the files its schemas' types come from.
- `Schema source <path> cannot be prepared:` followed by refusals: the generator cannot express that type as JSON Schema (a function member, `typia.random`, a non-library `Error`/`Date` class instance). Change the contract, not the generator; a refusal is not a reason to weaken a schema.
- `Prepared schemas … come from another toolchain`: the generator, runtime or tsrs changed; run preparation again.

Run focused tests from the owning package so its bunfig/preload applies (for example `packages/inkibra/recordless.ai-construct/{bunfig.toml,preload.ts}`). Tests that write their own schema fixtures prepare them with `withPreparedSchemas`.

Import Typia (types and markers only) from `typia/lib/module`. Schema files contain generated declarations, not handwritten parsers or type definitions.

Compiler-contract tests type-check fixtures with tsrs (`checkConfiguredProject` / `checkVirtualProgram` in `@inkibra/build-pack/tsrs-syntax`). The checker excludes leading-dot files: do not dot-prefix checked fixtures.

Editors: VS Code's TypeScript 7 extension uses tsrs through `js/ts.tsdk.path` (see `.vscode/settings.json`). The asset declarations in `build-pack/denzel-asset-modules.d.ts` use TypeScript 7.1 syntax that only a 7.1 checker reads.

## Operational boundaries

Configuration rendering, database changes and services are not typechecking prerequisites to improvise. Use the [web local-development runbook](../../recordless.web/docs/local-development.md), `skill://deploy-environments`, and the approved lifecycle/service controls. Never suppress a real compile, cache, or configuration failure merely to get a command green.
