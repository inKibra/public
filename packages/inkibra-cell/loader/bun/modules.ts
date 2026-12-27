// A loaded Worker's modules, as Bun imports them: each is a file named so
// that the specifiers its siblings use find it, a relative one beside it
// and any other as a package's. What a Worker Loader takes that is not
// source (text, JSON, bytes, WebAssembly) is given by a plugin.

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

type Module = string | Record<string, unknown>;
export type LoadedModules = { main(): Promise<Record<string, unknown>> };

/** Values of modules that are not source, by file: the plugin answers for them. */
const values = new Map<string, unknown>();
const ROOT = 'loaded-worker';

/** Before any Worker is loaded, and in the template: every fork has it. */
export function installModules(): void {
  void Bun.plugin({
    name: 'loaded-worker',
    setup(build) {
      build.onLoad(
        // (Everything there but source: a text module may be `page.html`.)
        {
          filter: new RegExp(
            `/${ROOT}/.*(?<!\\.(js|jsx|ts|tsx|mjs|mjsx|mts|mtsx|cjs|cjsx|cts|ctsx))$`,
          ),
        },
        ({ path }) => ({
          loader: 'object',
          exports: { default: values.get(path) },
        }),
      );
    },
  });
}

/** Whether `flags` let a Worker import `node:` modules (Cloudflare's `nodejs_compat`). */
const nodeCompat = (flags: readonly string[]) =>
  flags.includes('nodejs_compat') || flags.includes('nodejs_compat_v2');

const isSource = (name: string) => /\.(m|c)?[jt]sx?$/.test(name);

export function materialize(
  scratch: string,
  code: {
    mainModule: string;
    modules: Record<string, unknown>;
    compatibilityFlags?: string[];
  },
  decode: (value: unknown) => unknown,
): LoadedModules {
  // (As Bun names what it loads: macOS's temporary directory is a link.)
  const root = join(realpathSync(scratch), ROOT, 'node_modules');
  const fileOf = (name: string) => {
    const path = join(root, name);
    if (!path.startsWith(`${root}/`))
      throw new Error(`a module may not be named ${name}`);
    return path;
  };
  const scanner = new Bun.Transpiler({ loader: 'tsx' });
  for (const [name, module] of Object.entries(code.modules) as [
    string,
    Module,
  ][]) {
    const kinds: Record<string, unknown> =
      typeof module === 'string' ? { js: module } : module;
    const path = fileOf(name);
    mkdirSync(dirname(path), { recursive: true });
    const source = kinds.js ?? kinds.ts ?? kinds.cjs;
    if (typeof source === 'string') {
      if (!nodeCompat(code.compatibilityFlags ?? []))
        for (const { path: imported } of scanner.scanImports(source))
          if (imported.startsWith('node:'))
            throw new Error(
              `No such module "${imported}".\n  imported from "${name}"`,
            );
      writeFileSync(isSource(name) ? path : `${path}.js`, source);
      continue;
    }
    const value =
      kinds.wasm !== undefined
        ? new WebAssembly.Module(decode(kinds.wasm) as ArrayBuffer)
        : kinds.data !== undefined
          ? decode(kinds.data)
          : (kinds.json ?? kinds.text);
    // (A name without an extension is source to Bun: that passes the value on.)
    const bare = extname(name) === '';
    const file = bare || isSource(name) ? `${path}.value` : path;
    values.set(file, value);
    writeFileSync(file, '');
    if (bare)
      writeFileSync(
        path,
        `export { default } from ${JSON.stringify(`./${basename(file)}`)};`,
      );
  }
  const main = fileOf(code.mainModule);
  return {
    main: () => import(isSource(code.mainModule) ? main : `${main}.js`),
  };
}
