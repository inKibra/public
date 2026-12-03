// Records what Cloudflare's Worker Loader answers to the conformance probe
// (fixtures/loader/probe.ts): deploys it as `cell-conf-loader` with a
// `worker_loader` binding, asks every route, writes
// fixtures/loader/cloudflare.json, and deletes the Worker.
//
// usage: bun drills/loader-record.ts [--token FILE] [--account ID]
//
// The token needs Workers Scripts: Edit on the account.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

/** The probe as Cloudflare runs it: one module, `cloudflare:*` and `node:*` left to workerd. */
export async function bundleLoaderProbe(outdir: string): Promise<string> {
  mkdirSync(outdir, { recursive: true });
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'fixtures/loader/probe.ts')],
    outdir,
    target: 'browser',
    format: 'esm',
    external: ['cloudflare:*', 'node:*'],
  });
  if (!built.success) throw new AggregateError(built.logs, 'bundling failed');
  return built.outputs[0]?.path as string;
}

/** The routes the drill compares, in order. */
export const LOADER_ROUTES = [
  'node',
  'noNode',
  'outbound',
  'network',
  'rpc',
  'ws',
  'stream',
  'error',
  'values',
];

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      token: {
        type: 'string',
        default: `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
      },
      account: { type: 'string', default: '2ed07d2f77ecb2aa43ca99a9c970597c' },
      name: { type: 'string', default: 'cell-conf-loader' },
      subdomain: { type: 'string', default: 'inkibra' },
    },
  });
  const token = readFileSync(values.token as string, 'utf8').trim();
  const api = `https://api.cloudflare.com/client/v4/accounts/${values.account}`;
  const auth = { authorization: `Bearer ${token}` };
  const name = values.name as string;
  const path = await bundleLoaderProbe('/tmp/inkibra-cell/loader-cf');
  const form = new FormData();
  form.append(
    'metadata',
    JSON.stringify({
      main_module: 'probe.js',
      compatibility_date: '2026-08-27',
      compatibility_flags: ['nodejs_compat'],
      bindings: [{ type: 'worker_loader', name: 'LOADER' }],
    }),
  );
  form.append(
    'probe.js',
    new Blob([readFileSync(path)], { type: 'application/javascript+module' }),
    'probe.js',
  );
  const put = await fetch(`${api}/workers/scripts/${name}`, {
    method: 'PUT',
    headers: auth,
    body: form,
  });
  const answer = (await put.json()) as { success: boolean; errors: unknown };
  if (!answer.success) throw new Error(JSON.stringify(answer.errors));
  await fetch(`${api}/workers/scripts/${name}/subdomain`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  const base = `https://${name}.${values.subdomain}.workers.dev`;
  const recorded: Record<string, unknown> = {
    recorded: new Date().toISOString(),
  };
  try {
    // A new script takes a moment to reach the edge.
    for (let attempt = 0; attempt < 30; attempt++) {
      const ready = await fetch(`${base}/missing`).catch(() => undefined);
      // (The probe's own 404 is JSON; the edge's, before the script arrives, is a page.)
      if (
        ready?.status === 404 &&
        ready.headers.get('content-type')?.includes('json')
      )
        break;
      await Bun.sleep(2000);
    }
    for (const route of LOADER_ROUTES) {
      const response = await fetch(`${base}/${route}`);
      recorded[route] = {
        status: response.status,
        body: await response.json(),
      };
      console.log(route, JSON.stringify(recorded[route]).slice(0, 300));
    }
  } finally {
    const deleted = await fetch(`${api}/workers/scripts/${name}?force=true`, {
      method: 'DELETE',
      headers: auth,
    });
    console.log(`delete ${name}: ${deleted.status}`);
  }
  writeFileSync(
    join(import.meta.dir, 'fixtures/loader/cloudflare.json'),
    `${JSON.stringify(recorded, null, 2)}\n`,
  );
}
