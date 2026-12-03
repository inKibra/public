/**
 * Local only: Miniflare runs workerd's Durable Object SQLite in-process with
 * in-memory storage. No Cloudflare account, credentials or network.
 */
import { Miniflare } from 'miniflare';
import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';

for (const name of Object.keys(process.env))
  if (/^(CLOUDFLARE|CF_)/.test(name)) delete process.env[name];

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
export const miniflare = new Miniflare({
  modules: true,
  script: await build.outputs[0].text(),
  durableObjects: { BENCH: { className: 'BenchObject', useSQLite: true } },
  compatibilityDate: '2026-07-28',
  compatibilityFlags: ['nodejs_compat'],
  // In-memory Durable Object storage tops out near 128 MB; larger shapes persist to local disk.
  durableObjectsPersist: `${process.env.BENCH_PERSIST_DIR ?? '/tmp/layout-bench'}/${Date.now()}`,
});

export async function call(
  path: string,
  run: string,
  body?: unknown,
  params: Record<string, string> = {},
) {
  const query = new URLSearchParams({ run, ...params });
  // Timed here, across the request: inside workerd the clock stands still
  // during synchronous SQLite work.
  const started = performance.now();
  const response = await miniflare.dispatchFetch(
    `https://bench.local${path}?${query}`,
    body === undefined
      ? undefined
      : { method: 'POST', body: JSON.stringify(body) },
  );
  const text = await response.text();
  if (response.status !== 200) throw new Error(`${path}: ${text}`);
  const requestMs = Math.round(performance.now() - started);
  return { requestMs, result: JSON.parse(text) };
}

if (import.meta.main) {
  const [command = 'ddl', size = '10000', variant] = process.argv.slice(2);
  try {
    const result = await call(
      `/${command}`,
      `${command}-${size}-${Date.now()}`,
      undefined,
      { size, ...(variant === undefined ? {} : { variant }) },
    );
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await miniflare.dispose();
  }
}
