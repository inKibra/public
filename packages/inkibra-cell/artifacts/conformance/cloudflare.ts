// Deploys (or removes) the conformance Worker on real Cloudflare: the
// reference the suite compares Cell's Artifacts with. Resources are named
// cell-conf-* and removed with `--delete`.
//
// usage: bun artifacts/conformance/cloudflare.ts [--delete] [--namespace cell-conf]
//   env: CLOUDFLARE_API_TOKEN (or --token-file), CLOUDFLARE_ACCOUNT_ID
//   prints the Worker's URL; the secret is written to --secret-file

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    delete: { type: 'boolean', default: false },
    namespace: { type: 'string', default: 'cell-conf' },
    script: { type: 'string', default: 'cell-conf-artifacts' },
    'token-file': {
      type: 'string',
      default: `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
    },
    'secret-file': {
      type: 'string',
      default: `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cell-conf-artifacts.secret`,
    },
  },
});
const account =
  process.env.CLOUDFLARE_ACCOUNT_ID ?? '2ed07d2f77ecb2aa43ca99a9c970597c';
const token =
  process.env.CLOUDFLARE_API_TOKEN ??
  readFileSync(values['token-file'] as string, 'utf8').trim();
const api = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const script = values.script as string;
const auth = { authorization: `Bearer ${token}` };

async function cf(path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(`${api}${path}`, {
    ...init,
    headers: { ...auth, ...(init.headers ?? {}) },
  });
  const body = (await response.json()) as {
    success: boolean;
    errors: unknown;
    result: unknown;
  };
  if (!body.success) throw new Error(`${path}: ${JSON.stringify(body.errors)}`);
  return body.result;
}

if (values.delete) {
  await cf(`/workers/scripts/${script}?force=true`, { method: 'DELETE' });
  console.log(`deleted ${script}`);
  process.exit(0);
}

const built = await Bun.build({
  entrypoints: [join(import.meta.dir, 'worker.ts')],
  target: 'browser',
  format: 'esm',
});
if (!built.success) throw new AggregateError(built.logs, 'bundling failed');
const code = await built.outputs[0]?.text();
if (code === undefined) throw new Error('no bundle');
const secret = crypto.randomUUID();
const form = new FormData();
form.set(
  'metadata',
  new Blob(
    [
      JSON.stringify({
        main_module: 'worker.js',
        compatibility_date: '2026-11-20',
        bindings: [
          {
            type: 'artifacts',
            name: 'ARTIFACTS',
            namespace: values.namespace,
          },
          { type: 'secret_text', name: 'CONFORMANCE_SECRET', text: secret },
        ],
      }),
    ],
    { type: 'application/json' },
  ),
);
form.set(
  'worker.js',
  new Blob([code], { type: 'application/javascript+module' }),
  'worker.js',
);
await cf(`/workers/scripts/${script}`, { method: 'PUT', body: form });
await cf(`/workers/scripts/${script}/subdomain`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ enabled: true, previews_enabled: false }),
});
const { subdomain } = (await cf('/workers/subdomain')) as { subdomain: string };
writeFileSync(values['secret-file'] as string, secret, { mode: 0o600 });
console.log(`https://${script}.${subdomain}.workers.dev`);
