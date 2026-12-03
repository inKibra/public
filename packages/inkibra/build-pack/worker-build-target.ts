import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadSchemasPlugin } from './plugins/load-schemas-plugin';

export const externalizeWorkerdNodeCompatPlugin: Bun.BunPlugin = {
  name: 'externalize-workerd-node-compat',
  setup(build) {
    build.onResolve(
      {
        filter:
          /^(?:node:)?(?:async_hooks|crypto|zlib|fs(?:\/promises)?|stream|util|events|buffer|process)$/,
      },
      ({ path, kind }) => {
        const specifier = path.startsWith('node:') ? path : `node:${path}`;
        return kind === 'require-call'
          ? {
              path: specifier.slice('node:'.length),
              namespace: 'workerd-node-commonjs',
            }
          : { path: specifier, external: true };
      },
    );
    build.onLoad(
      { filter: /.*/, namespace: 'workerd-node-commonjs' },
      ({ path }) => ({
        contents: `import builtin from ${JSON.stringify(`node:${path}`)}; module.exports = builtin;`,
        loader: 'js',
      }),
    );
    // Prebundled ESM packages reach Node built-ins through
    // `createRequire(import.meta.url)`, which workerd cannot evaluate (no
    // `import.meta.url`); the browser target would stub `node:module` empty.
    // Their require resolves built-ins, as `process.getBuiltinModule` does.
    build.onResolve({ filter: /^(?:node:)?module$/ }, ({ path }) => ({
      path,
      namespace: 'workerd-node-module',
    }));
    build.onLoad({ filter: /.*/, namespace: 'workerd-node-module' }, () => ({
      contents: `export function createRequire() {
  return (id) => {
    const builtin = process.getBuiltinModule(id);
    if (builtin === undefined)
      throw new Error(\`A Worker can require only Node built-ins, not \${id}\`);
    return builtin;
  };
}
export default { createRequire };`,
      loader: 'js',
    }));
  },
};

export type WorkerdWasmPlugin = {
  readonly plugin: Bun.BunPlugin;
  readonly modules: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
};

export function createWorkerdWasmPlugin(): WorkerdWasmPlugin {
  const modules = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    modules,
    plugin: {
      name: 'workerd-wasm-esm',
      setup(build) {
        build.onResolve(
          { filter: /^\.\/wasm-[a-f0-9]{64}\.wasm$/ },
          ({ path }) => ({
            path,
            external: true,
          }),
        );
        // `import module from './x.wasm?module'` (wrangler's convention): the
        // compiled WebAssembly.Module itself, for glue that instantiates it
        // with its own imports (wasm-bindgen `initSync({ module })`).
        build.onResolve(
          { filter: /\.wasm\?module$/ },
          ({ path, importer, resolveDir }) => ({
            path: Bun.resolveSync(
              path.slice(0, -'?module'.length),
              resolveDir ?? dirname(importer),
            ),
            namespace: 'workerd-wasm-module',
          }),
        );
        build.onLoad(
          { filter: /.*/, namespace: 'workerd-wasm-module' },
          async ({ path }) => {
            const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
            const filename = `wasm-${createHash('sha256').update(bytes).digest('hex')}.wasm`;
            modules.set(filename, bytes);
            return {
              loader: 'js',
              contents: `import compiled from ${JSON.stringify(`./${filename}`)};\nexport default compiled;`,
            };
          },
        );
        build.onLoad({ filter: /\.wasm$/ }, async ({ path }) => {
          const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
          const module = new WebAssembly.Module(bytes);
          const filename = `wasm-${createHash('sha256').update(bytes).digest('hex')}.wasm`;
          modules.set(filename, bytes);
          const imports = [
            ...new Set(
              WebAssembly.Module.imports(module).map((item) => item.module),
            ),
          ];
          const importLines = imports.map(
            (specifier, index) =>
              `import * as imports${index} from ${JSON.stringify(specifier.startsWith('.') ? resolve(dirname(path), specifier) : specifier)};`,
          );
          const importObject = imports
            .map(
              (specifier, index) =>
                `${JSON.stringify(specifier)}: imports${index}`,
            )
            .join(',');
          const exportLines = WebAssembly.Module.exports(module).map(
            (item, index) =>
              `const export${index} = instance.exports[${JSON.stringify(item.name)}]; export { export${index} as ${JSON.stringify(item.name)} };`,
          );
          return {
            loader: 'js',
            contents: [
              `import compiled from ${JSON.stringify(`./${filename}`)};`,
              ...importLines,
              `const instance = new WebAssembly.Instance(compiled, {${importObject}});`,
              ...exportLines,
            ].join('\n'),
          };
        });
      },
    },
  };
}

/**
 * Build-time `define` that embeds every published manifest under
 * `<packageDir>/dist` into a Worker bundle for `getClientManifest`.
 */
export async function publishedClientManifestsDefine(
  packageDir: string,
): Promise<Record<string, string>> {
  const manifests: Record<string, unknown> = {};
  const dist = join(packageDir, 'dist');
  if (fs.existsSync(dist))
    for (const relative of fs.readdirSync(dist, { recursive: true })) {
      const file = String(relative);
      if (!/(^|\/)manifest-[^/]+\.json$/.test(file)) continue;
      manifests[`dist/${file}`] = JSON.parse(
        fs.readFileSync(join(dist, file), 'utf8'),
      );
    }
  return {
    __INKIBRA_PUBLISHED_CLIENT_MANIFESTS__: JSON.stringify(manifests),
  };
}

/** The path a Worker bundle's modules see as their directory. */
export const workerBundleRoot = '/worker';

export async function buildWorkerTarget(args: {
  readonly entrypoint: string;
  readonly outdir: string;
  readonly plugins?: readonly Bun.BunPlugin[];
  /** Emit lazy imports as separately deployable chunk-*.js modules. */
  readonly splitting?: boolean;
  /** Build-time constants, added to `process.env.NODE_ENV`. */
  readonly define?: Readonly<Record<string, string>>;
  /** Imports the deployed Worker resolves itself, added to `cloudflare:workers`. */
  readonly external?: readonly string[];
  /** Minify a single-module build (split builds always minify). */
  readonly minify?: boolean;
}) {
  const wasm = createWorkerdWasmPlugin();
  const result = await Bun.build({
    entrypoints: [args.entrypoint],
    outdir: args.outdir,
    format: 'esm',
    splitting: args.splitting,
    ...(args.splitting
      ? {
          // Keep chunks beside WASM assets so external relative imports resolve.
          naming: { chunk: 'chunk-[name]-[hash].[ext]' },
          minify: {
            whitespace: true,
            syntax: true,
            identifiers: true,
          },
        }
      : { minify: args.minify ?? false }),
    target: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    define: {
      'process.env.NODE_ENV': '"production"',
      // A Worker has no module file system: Bun's import.meta paths would be
      // undefined there, so modules that compute paths at load (client build
      // configs, cache locations) name a fixed bundle root instead.
      'import.meta.dir': JSON.stringify(workerBundleRoot),
      'import.meta.dirname': JSON.stringify(workerBundleRoot),
      ...args.define,
    },
    external: ['cloudflare:workers', ...(args.external ?? [])],
    plugins: [
      externalizeWorkerdNodeCompatPlugin,
      wasm.plugin,
      loadSchemasPlugin,
      ...(args.plugins ?? []),
    ],
  });
  if (result.success) {
    await Promise.all(
      [...wasm.modules].map(([filename, bytes]) =>
        Bun.write(join(args.outdir, filename), bytes),
      ),
    );
  }
  return result;
}

/**
 * WebAssembly for a Workers module graph hosted on Bun: the compiled module
 * is built from bytes carried in the bundle, so the bundle stays one file
 * (workerd resolves a sibling `.wasm` module instead; Bun has no such
 * import).
 */
const bunWasmPlugin: Bun.BunPlugin = {
  name: 'bun-wasm-inline',
  setup(build) {
    const compiled = (bytes: Uint8Array) =>
      `new WebAssembly.Module(Buffer.from(${JSON.stringify(Buffer.from(bytes).toString('base64'))}, 'base64'))`;
    build.onResolve(
      { filter: /\.wasm\?module$/ },
      ({ path, importer, resolveDir }) => ({
        path: Bun.resolveSync(
          path.slice(0, -'?module'.length),
          resolveDir ?? dirname(importer),
        ),
        namespace: 'bun-wasm-module',
      }),
    );
    build.onLoad(
      { filter: /.*/, namespace: 'bun-wasm-module' },
      async ({ path }) => ({
        loader: 'js',
        contents: `export default ${compiled(new Uint8Array(await Bun.file(path).arrayBuffer()))};`,
      }),
    );
    build.onLoad({ filter: /\.wasm$/ }, async ({ path }) => {
      const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
      const module = new WebAssembly.Module(bytes);
      const imports = [
        ...new Set(
          WebAssembly.Module.imports(module).map((item) => item.module),
        ),
      ];
      return {
        loader: 'js',
        contents: [
          ...imports.map(
            (specifier, index) =>
              `import * as imports${index} from ${JSON.stringify(specifier.startsWith('.') ? resolve(dirname(path), specifier) : specifier)};`,
          ),
          `const instance = new WebAssembly.Instance(${compiled(bytes)}, {${imports.map((specifier, index) => `${JSON.stringify(specifier)}: imports${index}`).join(',')}});`,
          ...WebAssembly.Module.exports(module).map(
            (item, index) =>
              `const export${index} = instance.exports[${JSON.stringify(item.name)}]; export { export${index} as ${JSON.stringify(item.name)} };`,
          ),
        ].join('\n'),
      };
    });
  },
};

/**
 * A Worker's module graph as one file for a Workers-compatible runtime on
 * Bun (inKibra Cell): the `workerd` export conditions and the Worker
 * build's constants, with Bun as the target. The caller's plugins supply
 * what the Worker imports from its platform (`cloudflare:*`).
 */
export async function buildWorkerTargetOnBun(args: {
  readonly entrypoint: string;
  readonly outdir: string;
  readonly plugins?: readonly Bun.BunPlugin[];
  readonly define?: Readonly<Record<string, string>>;
  readonly external?: readonly string[];
  /** Report the files the bundle was built from (`result.metafile.inputs`). */
  readonly metafile?: boolean;
}) {
  return Bun.build({
    entrypoints: [args.entrypoint],
    outdir: args.outdir,
    format: 'esm',
    target: 'bun',
    ...(args.metafile === true ? { metafile: true } : {}),
    env: 'disable',
    jsx: { development: false },
    packages: 'bundle',
    conditions: ['workerd', 'worker'],
    define: {
      'process.env.NODE_ENV': '"production"',
      'import.meta.dir': JSON.stringify(workerBundleRoot),
      'import.meta.dirname': JSON.stringify(workerBundleRoot),
      ...args.define,
    },
    external: [...(args.external ?? [])],
    plugins: [bunWasmPlugin, loadSchemasPlugin, ...(args.plugins ?? [])],
  });
}
