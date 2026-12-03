// `ws`, by name, in a deployment's code.
//
// In Bun the name is built in: no bundler setting and no plugin resolves it
// to anything else, and the built-in cannot be replaced. What can be
// changed is the code that asks for it. So a deployment's files are read
// as they are loaded, and each `import … from 'ws'`, `require('ws')` and
// `import('ws')` asks for executor/ws.cjs instead: Bun's `ws`, with its
// connections carried by the node (cell/ws-carry.ts).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const WRAPPER = join(import.meta.dir, 'ws.cjs');
const ASKS = /(\bfrom\s*|\b(?:__)?require\(\s*|\bimport\(\s*)(["'])ws\2/g;
const LOADERS = {
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
} as const;

/** `source` with every request for `ws` pointed at Cell's (exported for its test). */
export const pointWsAt = (source: string, wrapper = WRAPPER): string =>
  source.replace(
    ASKS,
    (_all, asks: string) => `${asks}${JSON.stringify(wrapper)}`,
  );

/** Points `ws` at Cell's in every file loaded from beside `bundle` (a release's code). */
export function routeWsImports(bundle: string): void {
  const beside = dirname(bundle).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  Bun.plugin({
    name: 'cell-ws',
    setup(build) {
      build.onLoad(
        {
          filter: new RegExp(
            `^${beside}/.*\\.(${Object.keys(LOADERS).join('|')})$`,
          ),
        },
        // (Not async: a template loads its bundle with `require`.)
        (args) => {
          const source = readFileSync(args.path, 'utf8');
          const extension = args.path.slice(args.path.lastIndexOf('.') + 1);
          return {
            contents: source.includes('ws') ? pointWsAt(source) : source,
            loader: LOADERS[extension as keyof typeof LOADERS],
          };
        },
      );
    },
  });
}
