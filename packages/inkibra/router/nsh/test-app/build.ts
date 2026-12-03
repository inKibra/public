/**
 * Builds `logic.bundle.js` for the binding's test app: the router's runtime,
 * with its prepared schemas, as NSH's bundler cannot load them.
 *
 *   bun nsh/test-app/build.ts   (from packages/inkibra/router)
 */
import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';

const result = await Bun.build({
  entrypoints: [`${import.meta.dir}/logic.ts`],
  outdir: import.meta.dir,
  naming: 'logic.bundle.js',
  target: 'browser',
  format: 'esm',
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [loadSchemasPlugin],
  metafile: true,
});
if (!result.success)
  throw new AggregateError(result.logs, 'logic bundle failed');
const renderer = Object.keys(result.metafile?.inputs ?? {}).filter((input) =>
  /node_modules\/(?:.*\/)?(?:react|react-dom|scheduler)\//.test(input),
);
if (renderer.length > 0)
  throw new Error(`the logic bundle reaches React: ${renderer.join(', ')}`);
console.log(`logic.bundle.js: ${result.outputs[0]?.size ?? 0} B`);
