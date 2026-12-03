/**
 * Local only: Miniflare runs workerd's Durable Object SQLite in-process.
 * No Cloudflare account, credentials or network.
 *
 *   bun __bench__/array-refine/run.ts [scale] [shapes] > sqlite.json
 *
 * `shapes` is `before`, `after` or `before,after` (default).
 */
import { Miniflare } from 'miniflare';
import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';

for (const name of Object.keys(process.env))
  if (/^(CLOUDFLARE|CF_)/.test(name)) delete process.env[name];

const [scale = '1', shapes = 'before,after'] = process.argv.slice(2);
const build = await Bun.build({
  entrypoints: [`${import.meta.dir}/worker.ts`],
  target: 'browser',
  format: 'esm',
  splitting: false,
  packages: 'bundle',
  plugins: [externalizeWorkerdNodeCompatPlugin, loadSchemasPlugin],
  external: ['cloudflare:workers', 'node:async_hooks'],
});
if (!build.success || !build.outputs[0]) {
  console.error(build.logs);
  throw new Error('bench worker bundle failed');
}
const miniflare = new Miniflare({
  modules: true,
  script: await build.outputs[0].text(),
  durableObjects: { BENCH: { className: 'BenchObject', useSQLite: true } },
  compatibilityDate: '2026-07-28',
  compatibilityFlags: ['nodejs_compat'],
  durableObjectsPersist: `${process.env.BENCH_PERSIST_DIR ?? '/tmp/refine-bench'}/${Date.now()}`,
});
try {
  const response = await miniflare.dispatchFetch(
    `https://bench.local/?${new URLSearchParams({ scale, shapes })}`,
  );
  const text = await response.text();
  if (response.status !== 200) throw new Error(text);
  console.log(text);
} finally {
  await miniflare.dispose();
}
