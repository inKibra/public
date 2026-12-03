# @inkibra/storybook

AST-based storybook framework with automated story discovery from TypeScript source, shot capture, and Playwright integration for component testing.

## Install

```bash
bun add @inkibra/storybook
```

## Start the workspace catalog

From the monorepo root:

```bash
bun run storybook
```

For the GitSpace-managed port, use `space service start --name storybook`.
The root command discovers packages with `storybook.config.ts` or
`storybook.config.js` under the root workspace globs. Stories remain in their
own packages; the catalog imports metadata, not application implementations.

Selecting a story starts its package runner on demand. Package configuration
owns preparation scripts, build plugins, CSS, assets, globals, and decorators.
The runner keeps its controls and preview on the same origin so interactive
React portals continue to work. Package builds are serialized; preview bundles
import only the selected story file. A failing package does not take down the
catalog or another package's runner. Stopping the root runner stops its children.

A runner builds each bundle in a short-lived child process and reuses it until
one of its source files or the package's story files changes; saving a file
rebuilds that bundle once, on its next request. Runners can be left up for days
without accumulating build memory.

Package-local `server/serve.ts` remains available to automated browser and
capture tooling; it is not a second development startup. Restart the root
catalog after adding stories or changing package configuration.

## Inspect a story

The preview toolbar keeps the full story title visible and offers four views:

- **Preview** runs the interactive story. Switching inspection views keeps this preview mounted.
- **Usage** shows the actual story module, including its JSX and state—not inferred live prop values.
- **Props / API** shows the selected source module's type and interface declarations. These are source declarations, not a compiler-expanded props table or the story's scenario controls.
- **Implementation** shows the selected source module in full.

API and implementation views start at the story's first `meta.components` import when it can be resolved locally. Participating-module links follow relative imports within the current package so readers can inspect supporting components and inherited declarations. Source inspection is served by the local development server; it does not accept arbitrary file paths.

## License

MIT
