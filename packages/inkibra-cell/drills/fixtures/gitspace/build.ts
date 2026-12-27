// What GitSpace's own Worker build does for its imports (its checkout's packages/deployment/src/builders.ts), for the
// probe Workers drills/gitspace.ts builds from GitSpace's modules.

import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { basename, dirname, resolve } from 'node:path';

/** A dependency's bare Node import (`tls`) is the runtime's `node:` module. */
export const NODE_BUILTINS: Bun.BunPlugin = {
  name: 'node-builtins',
  setup: (build) =>
    void build.onResolve(
      {
        filter: new RegExp(
          `^(?:${builtinModules.filter((name) => !name.startsWith('node:')).join('|')})$`,
          'u',
        ),
      },
      (args) => ({ path: `node:${args.path}`, external: true }),
    ),
};

export type WasmModule = {
  name: string;
  type: 'wasm';
  bytes: Uint8Array<ArrayBuffer>;
};

/** The `.wasm` files a build imports, each uploaded as a module of its own. Bun keeps an external's specifier as
 * written, so a package's file is reached through a module beside it that imports `./name`. */
export function wasmModules(): {
  plugin: Bun.BunPlugin;
  modules: Map<string, WasmModule>;
} {
  const modules = new Map<string, WasmModule>();
  return {
    modules,
    plugin: {
      name: 'wasm-modules',
      setup(build) {
        build.onResolve({ filter: /\.wasm$/u }, (args) => {
          const from = dirname(args.importer);
          if (!args.path.startsWith('.'))
            return {
              path: Bun.resolveSync(args.path, from),
              namespace: 'wasm-module',
            };
          const name = basename(args.path);
          modules.set(name, {
            name,
            type: 'wasm',
            bytes: new Uint8Array(readFileSync(resolve(from, args.path))),
          });
          return { path: `./${name}`, external: true };
        });
        build.onLoad({ filter: /.*/u, namespace: 'wasm-module' }, (args) => ({
          contents: `export { default } from ${JSON.stringify(`./${basename(args.path)}`)};`,
          resolveDir: dirname(args.path),
          loader: 'js',
        }));
      },
    },
  };
}
