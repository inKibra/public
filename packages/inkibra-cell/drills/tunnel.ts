// Spike 12: the pilot's ingress, a Cloudflare Tunnel (nothing listens on
// the machine for the internet; `cloudflared` dials out) and its hostname.
//
//   bun drills/tunnel.ts create --hostname cell-pilot.inkibra.dev --service http://172.30.12.50:8080 --token-file FILE
//   bun drills/tunnel.ts delete --hostname cell-pilot.inkibra.dev
//   bun drills/tunnel.ts status --hostname cell-pilot.inkibra.dev
//
// The tunnel is remotely managed (its ingress rules live in Cloudflare):
// `create` makes the tunnel, points the hostname's ingress at `--service`,
// adds the proxied CNAME, and writes the connector token to `--token-file`
// (mode 600; never printed). `delete` removes the DNS record, the tunnel's
// connections and the tunnel. Credentials: CLOUDFLARE_API_TOKEN and
// CLOUDFLARE_ACCOUNT_ID (`scripts/env-run.sh deploy/containers`).

import { chmodSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    hostname: { type: 'string' },
    service: { type: 'string' },
    'token-file': { type: 'string' },
    name: { type: 'string', default: 'inkibra-cell-pilot' },
  },
});
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (token === undefined || account === undefined)
  throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID');
const hostname = values.hostname ?? 'cell-pilot.inkibra.dev';
const zoneName = hostname.split('.').slice(-2).join('.');

type Envelope<T> = {
  success: boolean;
  errors: { code: number; message: string }[];
  result: T;
};
async function api<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const envelope: Envelope<T> = await response.json();
  if (!envelope.success)
    throw new Error(`${method} ${path}: ${JSON.stringify(envelope.errors)}`);
  return envelope.result;
}

const zone = (
  await api<{ id: string; name: string }[]>('GET', `/zones?name=${zoneName}`)
)[0];
if (zone === undefined) throw new Error(`no zone ${zoneName}`);
const records = await api<{ id: string; type: string; content: string }[]>(
  'GET',
  `/zones/${zone.id}/dns_records?name=${hostname}`,
);
const tunnels = await api<
  { id: string; name: string; status: string; connections: unknown[] }[]
>(
  'GET',
  `/accounts/${account}/cfd_tunnel?name=${values.name}&is_deleted=false`,
);

const command = positionals[0];
if (command === 'status') {
  console.log(
    JSON.stringify(
      {
        hostname,
        records: records.map((r) => ({ type: r.type, content: r.content })),
        tunnels: tunnels.map((t) => ({
          id: t.id,
          status: t.status,
          connections: t.connections.length,
        })),
      },
      null,
      2,
    ),
  );
} else if (command === 'create') {
  if (values.service === undefined || values['token-file'] === undefined)
    throw new Error('create: --service and --token-file');
  if (records.length > 0)
    throw new Error(
      `${hostname} already has DNS records: ${records.map((r) => r.type).join(', ')}; choose another hostname`,
    );
  if (tunnels.length > 0)
    throw new Error(
      `a tunnel named ${values.name} exists (${tunnels[0]?.id}); delete it first`,
    );
  const tunnel = await api<{ id: string }>(
    'POST',
    `/accounts/${account}/cfd_tunnel`,
    { name: values.name, config_src: 'cloudflare' },
  );
  await api(
    'PUT',
    `/accounts/${account}/cfd_tunnel/${tunnel.id}/configurations`,
    {
      config: {
        ingress: [
          {
            hostname,
            service: values.service,
            originRequest: { connectTimeout: 10 },
          },
          { service: 'http_status:404' },
        ],
      },
    },
  );
  const record = await api<{ id: string }>(
    'POST',
    `/zones/${zone.id}/dns_records`,
    {
      type: 'CNAME',
      name: hostname,
      content: `${tunnel.id}.cfargotunnel.com`,
      proxied: true,
      comment: 'inKibra Cell spike 12 local pilot (temporary)',
    },
  );
  const connector = await api<string>(
    'GET',
    `/accounts/${account}/cfd_tunnel/${tunnel.id}/token`,
  );
  writeFileSync(values['token-file'], connector);
  chmodSync(values['token-file'], 0o600);
  console.log(
    JSON.stringify({
      tunnel: tunnel.id,
      hostname,
      record: record.id,
      service: values.service,
    }),
  );
} else if (command === 'delete') {
  for (const record of records.filter((r) =>
    tunnels.some((t) => r.content === `${t.id}.cfargotunnel.com`),
  ))
    await api('DELETE', `/zones/${zone.id}/dns_records/${record.id}`);
  for (const tunnel of tunnels) {
    await api(
      'DELETE',
      `/accounts/${account}/cfd_tunnel/${tunnel.id}/connections`,
    ).catch(() => null);
    await api('DELETE', `/accounts/${account}/cfd_tunnel/${tunnel.id}`);
  }
  console.log(
    JSON.stringify({
      deleted: { records: records.length, tunnels: tunnels.map((t) => t.id) },
    }),
  );
} else throw new Error('create | delete | status');
