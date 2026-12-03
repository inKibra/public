// The Browser Run conformance probe on real Cloudflare: bundles
// fixtures/browser/probe.ts as a module Worker with a `browser` binding and
// uploads it as `cell-conf-browser` (workers.dev), or deletes it.
//
// usage: bun drills/browser-cloudflare.ts deploy|delete [--token FILE] [--account ID]
//
// The token needs Workers Scripts: Edit on the account (Browser Run itself
// is reached through the binding, so it needs nothing more).

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

/** The probe as Cloudflare runs it: one ES module, `node:*` and `cloudflare:*` left to workerd. */
export async function bundleProbe(outdir: string): Promise<string> {
  mkdirSync(outdir, { recursive: true });
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'fixtures/browser/probe.ts')],
    outdir,
    target: 'browser',
    format: 'esm',
    minify: true,
    external: ['cloudflare:*', 'node:*'],
    conditions: ['workerd', 'worker', 'browser'],
  });
  if (!built.success) throw new AggregateError(built.logs, 'bundling failed');
  return built.outputs[0]?.path as string;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      token: {
        type: 'string',
        default: `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
      },
      account: { type: 'string', default: '2ed07d2f77ecb2aa43ca99a9c970597c' },
      name: { type: 'string', default: 'cell-conf-browser' },
    },
  });
  const api = `https://api.cloudflare.com/client/v4/accounts/${values.account}`;
  const name = values.name as string;
  const token = readFileSync(values.token as string, 'utf8').trim();
  const auth = { authorization: `Bearer ${token}` };
  if (positionals[0] === 'deploy') {
    const path = await bundleProbe('/tmp/inkibra-cell/browser-cf');
    const form = new FormData();
    form.append(
      'metadata',
      JSON.stringify({
        main_module: 'probe.js',
        compatibility_date: '2025-11-01',
        compatibility_flags: ['nodejs_compat'],
        bindings: [{ type: 'browser', name: 'BROWSER' }],
      }),
    );
    form.append(
      'probe.js',
      new Blob([readFileSync(path)], {
        type: 'application/javascript+module',
      }),
      'probe.js',
    );
    const put = await fetch(`${api}/workers/scripts/${name}`, {
      method: 'PUT',
      headers: auth,
      body: form,
    });
    const answer = (await put.json()) as { success: boolean; errors: unknown };
    if (!answer.success) throw new Error(JSON.stringify(answer.errors));
    const subdomain = await fetch(`${api}/workers/scripts/${name}/subdomain`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    if (!subdomain.ok) throw new Error(await subdomain.text());
    console.log(`deployed ${name}`);
  } else if (positionals[0] === 'delete') {
    const deleted = await fetch(`${api}/workers/scripts/${name}?force=true`, {
      method: 'DELETE',
      headers: auth,
    });
    console.log(`delete ${name}: ${deleted.status}`);
  } else {
    console.error('usage: bun drills/browser-cloudflare.ts deploy|delete');
    process.exit(2);
  }
}
