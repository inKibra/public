import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSchemasPlugin } from './plugins/load-schemas-plugin';

// Preserve source-owned asset and manifest locations through bundling and
// standalone compilation, which otherwise rebase module-relative paths.
// Schema, tool, client-stub and asset loaders run first; their generated modules
// already carry their source locations and must not be transformed twice.
function sourceLocationsPlugin(entrypoint: string): Bun.BunPlugin {
  const entrypointPath = realpathSync(entrypoint);
  return {
    name: 'bun-source-locations',
    setup(build) {
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        if (
          !source.includes('import.meta') &&
          !source.includes('__dirname') &&
          !source.includes('__filename')
        )
          return;
        const transpiler = new Bun.Transpiler({
          loader: path.endsWith('x') ? 'tsx' : 'ts',
          target: 'node',
          autoImportJSX: true,
          tsconfig: { compilerOptions: { jsx: 'react-jsx' } },
          define: {
            'process.env.NODE_ENV': 'process.env.NODE_ENV',
            'import.meta.main': JSON.stringify(path === entrypointPath),
            'import.meta.dir': JSON.stringify(dirname(path)),
            'import.meta.path': JSON.stringify(path),
            'import.meta.url': JSON.stringify(pathToFileURL(path).href),
            __dirname: JSON.stringify(dirname(path)),
            __filename: JSON.stringify(path),
          },
        });
        return { contents: transpiler.transformSync(source), loader: 'js' };
      });
    },
  };
}

export async function buildBunTarget(args: {
  readonly entrypoint: string;
  readonly outdir: string;
  readonly plugins?: readonly Bun.BunPlugin[];
  readonly external?: Bun.BuildConfig['external'];
  /**
   * Package export conditions to resolve with, beside Bun's own. A bundle
   * written for Workers that a Workers-compatible runtime on Bun hosts
   * (inKibra Cell) resolves `workerd`, so it is the same module graph.
   */
  readonly conditions?: Bun.BuildConfig['conditions'];
}) {
  return Bun.build({
    entrypoints: [args.entrypoint],
    outdir: args.outdir,
    format: 'esm',
    target: 'bun',
    env: 'disable',
    jsx: { development: false },
    define: { 'process.env.NODE_ENV': 'process.env.NODE_ENV' },
    packages: 'bundle',
    external: args.external,
    conditions: args.conditions,
    plugins: [
      loadSchemasPlugin,
      ...(args.plugins ?? []),
      sourceLocationsPlugin(args.entrypoint),
    ],
  });
}
