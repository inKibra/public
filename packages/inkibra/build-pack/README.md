# @inkibra/build-pack

Shared Bun build/preload utilities for Inkibra packages.

Source entrypoints consume prepared validators through the schema and codemode preload plugins. `buildBunTarget` consumes the same validated cache to emit runnable JavaScript. Neither path starts a compiler or creates sibling `.schemas.js` files.

For package commands, preload/checker failures and lint ownership, see
[toolchain troubleshooting](docs/toolchain-troubleshooting.md).

Client builds preserve `/dist/*` asset URLs as host-served references, including fonts declared by shared Panda CSS. These URLs are not absolute filesystem imports; each deployment must publish the referenced assets.

## Installation

```bash
bun add @inkibra/build-pack
```

## Quick Start (Preload)

Use `createPreload` in your package-level `preload.ts`.

Preload startup diagnostics go to stderr, leaving stdout available for CLI JSON
and credential pipes.

```ts
import { createPreload } from '@inkibra/build-pack';

createPreload({
  packageDir: import.meta.dir,
  matchScripts: {
    server: ['server.ts', '.test.ts', 'test', 'scripts'],
    buildClients: ['build-clients.ts'],
  },
  plugins: {
    loadSchemas: true,
    assetsPath: true,
  },
});
```

`codeMode` takes the code-mode transform plugin from the package that owns code
bindings (`codeBindingPlugin`); build-pack does not resolve one itself.

For Bun build-time macros used by source execution, put the macro import and
invocation in a `*.macro.ts` module and import its exported values normally.
`createPreload` expands these modules with Bun's transpiler, resolving macro
imports relative to their declaring module. Bun bundling still embeds the same
values, including standalone executables. This is separate from schema/type-macro
preparation; macro expansion failures propagate rather than loading a fallback.

## Marker-Based Schemas

### What changed

- `loadSchemasPlugin` loads prepared schema output (`schemas.ts`, `*.schemas.ts`).
- No sibling `.schemas.js` file is ever generated or checked in.
- Explicit preparation expands marker calls like `defineRouteSchema<T>()` into Typia validators.

### Marker usage in app code

```ts
import { defineRouteSchema } from '@inkibra/router';

type LoginContract = {
  pathParams: {};
  pathQuery: {};
  body: { email: string; password: string };
  response: { ok: true };
};

export const loginSchema = defineRouteSchema<LoginContract>();
```

### Registering type macros in a package

Package authors declare macro files in `package.json`:

```json
{
  "inkibra": {
    "build-pack": {
      "type-macros": ["./type-macros/index.type-macros.ts"]
    }
  }
}
```

Macro files must:

- use the `*.type-macros.ts` suffix
- export generic functions that return a value
- be self-contained (no free globals/free variables)
- only use runtime imports they need (for example `typia`)

## Code-mode markers (`.tool.ts`)

A package that defines code bindings in `.tool.ts` files owns their transform:
it passes its plugin to the preload (`plugins.codeMode`) and its source
generator to preparation. build-pack has no code-mode package of its own.

## Prepare Schemas

Run preparation before builds, source startup, development, or tests. From the
repository root:

```bash
bun run prepare:schemas          # what changed since the last run
bun run prepare:schemas -- --full
# build-pack's own entry, with no other package's generators:
bun packages/inkibra/build-pack/schema-prepare/cli.ts
```

Preparation runs one tsrs (TypeScript 7) checker over every schema source
(`schemas.ts`, `*.schemas.ts`) and codemode `.tool.ts` under `packages/inkibra`.
It expands markers from their `.type-macros.ts` templates, converts each Typia
call to a `@inkibra/schema-runtime` validator over generated JSON Schema
(2020-12, shared `$defs`), and writes the result to
`node_modules/.cache/inkibra-schemas`. Nothing generated is committed. Set
`INKIBRA_SCHEMA_CACHE_DIR` to use another location for preparation and
consumers.

Consumers (the preload and build plugins) are cache-only. A source that is
missing, refused or stale fails with its path and the command above. An entry
is fresh while the source's hash and the hashes of the files its schemas'
declarations come from are unchanged, so an unrelated edit keeps it. A source
the generator refuses (a function member, `typia.random`) records why.

`build-pack` owns preparation and has no dependency on its consumers: a
package with generators of its own (code mode's `.tool.ts`) runs an entry that
passes them in, and the repository's `prepare:schemas` script runs that entry.
Shared content is written once and imported
wherever it is used, so a bundle holds one copy: each JSON Schema definition
(`defs/`), and the modules a generator shares by content (`shared/`: code
mode's model-facing type declarations, which every binding of every tool
carrying them refers to). Tests prepare their fixtures into a private cache
with `withPreparedSchemas` from `@inkibra/build-pack/schema-prepare/testing`.

CI prepares once (`.github/workflows/prepare-schemas.yaml`) and downstream jobs
restore the archived cache (`.github/actions/restore-prepared-schemas`).
Prepared modules name the schema runtime and the cache directory by
placeholders that are filled in when a module is read, so a cache prepared in
one checkout (a CI container) is readable from another (the runner that
restores it).

The HMR server watches the cache's `manifest.json`: a completed preparation
queues cache-only frontend rebuilds so a running server recovers.

## Worker module splitting

`buildWorkerTarget({ entrypoint, outdir, splitting: true })` emits minified
`chunk-*.js` ESM modules beside the entrypoint and WASM assets. Relative WASM
imports remain valid when their JavaScript glue is loaded lazily. Without
`splitting`, the existing single-bundle behavior is unchanged.

Give each Worker its own clean output directory. Wrangler consumers must enable
`find_additional_modules` and an `ESModule` rule matching `**/chunk-*.js`;
otherwise Wrangler folds the lazy modules back into the startup bundle. Keep
entrypoint bundling enabled for Wrangler's compatibility processing.

## Split ESM Fallback

Browser client builds that request Bun ESM splitting are validated before their
manifest is published. If Bun emits invalid split ESM such as a direct export
that references a missing local binding, build-pack prints a loud warning and
rebuilds that client once with splitting disabled:

```txt
[Build] Bun emitted invalid split ESM output; rebuilding without splitting. entry=... output=... missingBinding=... exportName=... exportClause=... action=rebuild-with-splitting-false
```

This is a guard for Bun barrel/re-export code-splitting bugs, not a fix for Bun.
The accepted fallback output is validated again before manifest publication.

Use strict mode when no-splitting fallback is unacceptable:

```ts
export const buildConfig = defineClientBuild({
  clientDir: 'app',
  splitting: true,
  invalidSplitEsmPolicy: 'fail',
});
```

Strict mode fails the build with the same diagnostic instead of rebuilding.

## Available Exports

- `createPreload`
- `loadSchemasPlugin`
- `assetsPathPlugin`
- `clientBuildPlugin`
- `clientStubPlugin`
- `defineCodeBinding` (generic marker)

## Related Docs

- `./plugins/CLIENT_BUILD_PLUGIN.md`

## Development

```bash
# Type check
bun run check:tsc

# Tests
bun test

# Clean
bun run clean
```

## License

SEE LICENSE

## Repository

https://github.com/inkibra/core
