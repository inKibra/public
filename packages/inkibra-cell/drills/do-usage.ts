// Spike 12: our Durable Object usage and what it costs at Cloudflare's list
// prices, for the cost comparison. Read-only: the account's Durable Object
// namespaces (REST) and their usage (GraphQL analytics) over a window. The
// billing API is not readable with the deploy token, so the bill here is
// computed from usage, not read from invoices.
//
//   bun drills/do-usage.ts [--from 2026-10-07] [--to 2026-11-06] --out FILE
//
// env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (scripts/env-run.sh deploy/containers)

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    from: { type: 'string' },
    to: { type: 'string' },
    out: { type: 'string', default: '/tmp/inkibra-cell/do-usage.json' },
  },
});
const token = process.env.CLOUDFLARE_API_TOKEN ?? '';
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const from = values.from ?? day(-31);
const to = values.to ?? day(-1);
const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

type Namespace = {
  id: string;
  name: string;
  script: string;
  class: string;
  use_sqlite: boolean;
};
const namespaces: Namespace[] = (
  (await (
    await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/durable_objects/namespaces?per_page=1000`,
      { headers: { authorization: `Bearer ${token}` } },
    )
  ).json()) as { result: Namespace[] }
).result;

async function graphql<T>(
  query: string,
  variables: Record<string, unknown>,
): Promise<{ data: T | null; errors: { message: string }[] | null }> {
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  return response.json() as Promise<{
    data: T | null;
    errors: { message: string }[] | null;
  }>;
}

type Row = {
  dimensions: { namespaceId: string; date?: string };
  sum?: Record<string, number>;
  max?: Record<string, number>;
};
/** One dataset's sums per namespace and day; fields that the schema refuses are reported, not guessed. */
async function dataset(
  name: string,
  aggregate: 'sum' | 'max',
  fields: string[],
) {
  const out: Row[] = [];
  const kept: string[] = [];
  const refused: string[] = [];
  for (const field of fields) {
    const probe = await graphql(
      `query($a:String!,$s:Date!,$e:Date!){viewer{accounts(filter:{accountTag:$a}){${name}(limit:1,filter:{date_geq:$s,date_leq:$e}){${aggregate}{${field}}}}}}`,
      { a: account, s: from, e: to },
    );
    (probe.errors === null || probe.errors === undefined ? kept : refused).push(
      field,
    );
  }
  if (kept.length === 0) return { rows: out, kept, refused };
  // One request per day keeps each page under the API's row limit.
  for (let d = 0; d < days; d++) {
    const date = new Date(Date.parse(from) + d * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const result = await graphql<{
      viewer: { accounts: Record<string, Row[]>[] };
    }>(
      `query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){${name}(limit:10000,filter:{date:$d}){${aggregate}{${kept.join(' ')}} dimensions{namespaceId date}}}}}`,
      { a: account, d: date },
    );
    if (result.errors !== null && result.errors !== undefined)
      throw new Error(
        `${name} ${date}: ${JSON.stringify(result.errors).slice(0, 300)}`,
      );
    out.push(...(result.data?.viewer.accounts[0]?.[name] ?? []));
  }
  return { rows: out, kept, refused };
}

const invocations = await dataset(
  'durableObjectsInvocationsAdaptiveGroups',
  'sum',
  ['requests', 'wallTime', 'responseBodySize'],
);
const periodic = await dataset('durableObjectsPeriodicGroups', 'sum', [
  'activeTime',
  'cpuTime',
  'inboundWebsocketMsgCount',
  'storageReadUnits',
  'storageWriteUnits',
  'storageDeletes',
  'rowsRead',
  'rowsWritten',
  'subrequests',
]);
const sqlStorage = await dataset('durableObjectsSqlStorageGroups', 'max', [
  'storedBytes',
]);
// Every namespace of ours is SQLite-backed; the key-value storage dataset has no namespace dimension.

/** Which environment a namespace's script serves. */
const environmentOf = (script: string) =>
  /^corp-inkibra-recordless-cells/.test(script)
    ? 'production'
    : /^corp-inkibra-staging-cells/.test(script)
      ? 'staging'
      : /^(ws-|feat-|refactor-|note-|ux-|djmc-|toolchain-|infra-|tonetempo-)/.test(
            script,
          )
        ? 'previews'
        : /^(gitspace|gsc-|tenant-)/.test(script)
          ? 'gitspace (not inKibra constructs)'
          : 'other';

type Usage = {
  requests: number;
  activeSeconds: number;
  cpuSeconds: number;
  rowsRead: number;
  rowsWritten: number;
  storageReadUnits: number;
  storageWriteUnits: number;
  storageDeletes: number;
  storedBytesMax: number;
  namespaces: number;
};
const empty = (): Usage => ({
  requests: 0,
  activeSeconds: 0,
  cpuSeconds: 0,
  rowsRead: 0,
  rowsWritten: 0,
  storageReadUnits: 0,
  storageWriteUnits: 0,
  storageDeletes: 0,
  storedBytesMax: 0,
  namespaces: 0,
});
const byNamespace = new Map<string, Usage>();
const usageOf = (id: string) => {
  let u = byNamespace.get(id);
  if (u === undefined) byNamespace.set(id, (u = empty()));
  return u;
};
for (const row of invocations.rows)
  usageOf(row.dimensions.namespaceId).requests += row.sum?.requests ?? 0;
for (const row of periodic.rows) {
  const u = usageOf(row.dimensions.namespaceId);
  // activeTime and cpuTime are microseconds.
  u.activeSeconds += (row.sum?.activeTime ?? 0) / 1e6;
  u.cpuSeconds += (row.sum?.cpuTime ?? 0) / 1e6;
  u.rowsRead += row.sum?.rowsRead ?? 0;
  u.rowsWritten += row.sum?.rowsWritten ?? 0;
  u.storageReadUnits += row.sum?.storageReadUnits ?? 0;
  u.storageWriteUnits += row.sum?.storageWriteUnits ?? 0;
  u.storageDeletes += row.sum?.storageDeletes ?? 0;
}
for (const row of sqlStorage.rows) {
  const u = usageOf(row.dimensions.namespaceId);
  u.storedBytesMax = Math.max(u.storedBytesMax, row.max?.storedBytes ?? 0);
}

const groups = new Map<string, Usage & { classes: Record<string, Usage> }>();
for (const [id, u] of byNamespace) {
  const ns = namespaces.find((n) => n.id === id);
  const env =
    ns === undefined ? 'deleted-or-unknown' : environmentOf(ns.script);
  const group = groups.get(env) ?? { ...empty(), classes: {} };
  const cls = (group.classes[ns?.class ?? 'unknown'] ??= empty());
  for (const target of [group, cls]) {
    target.requests += u.requests;
    target.activeSeconds += u.activeSeconds;
    target.cpuSeconds += u.cpuSeconds;
    target.rowsRead += u.rowsRead;
    target.rowsWritten += u.rowsWritten;
    target.storageReadUnits += u.storageReadUnits;
    target.storageWriteUnits += u.storageWriteUnits;
    target.storageDeletes += u.storageDeletes;
    target.storedBytesMax += u.storedBytesMax;
    target.namespaces += 1;
  }
  groups.set(env, group);
}

/** Workers Paid list prices (developers.cloudflare.com/durable-objects/platform/pricing, Oct 2026), per 30 days. */
function price(u: Usage, scale: number) {
  const gbS = u.activeSeconds * 0.128 * scale;
  const requests = u.requests * scale;
  const rowsWritten = u.rowsWritten * scale;
  const rowsRead = u.rowsRead * scale;
  const storedGB = u.storedBytesMax / 1e9;
  return {
    gb_s: Math.round(gbS),
    gross: {
      requests: (requests / 1e6) * 0.15,
      duration: (gbS / 1e6) * 12.5,
      rows_read: (rowsRead / 1e6) * 0.001,
      rows_written: (rowsWritten / 1e6) * 1.0,
      stored: storedGB * 0.2,
    },
  };
}
const scale = 30 / days;
const report = {
  window: { from, to, days, scaled_to_30_days: scale },
  prices: {
    requests_per_million: 0.15,
    gb_s_per_million: 12.5,
    billed_memory_gb: 0.128,
    rows_read_per_million: 0.001,
    rows_written_per_million: 1.0,
    stored_gb_month: 0.2,
    included_monthly: {
      requests: 1e6,
      gb_s: 400_000,
      rows_read: 25e9,
      rows_written: 50e6,
      stored_gb: 5,
    },
  },
  fields: {
    invocations: invocations.kept,
    periodic: periodic.kept,
    refused: [
      ...invocations.refused,
      ...periodic.refused,
      ...sqlStorage.refused,
    ],
  },
  environments: Object.fromEntries(
    [...groups].map(([env, g]) => [
      env,
      {
        ...g,
        monthly: price(g, scale),
        classes: Object.fromEntries(
          Object.entries(g.classes).map(([c, u]) => [
            c,
            { ...u, monthly: price(u, scale) },
          ]),
        ),
      },
    ]),
  ),
};
writeFileSync(values.out as string, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      window: report.window,
      fields: report.fields,
      environments: Object.fromEntries(
        Object.entries(report.environments).map(([e, g]) => [
          e,
          {
            requests: Math.round(g.requests),
            activeHours: Math.round(g.activeSeconds / 3600),
            cpuHours: Math.round(g.cpuSeconds / 360) / 10,
            namespaces: g.namespaces,
            monthly: g.monthly,
          },
        ]),
      ),
    },
    null,
    1,
  ),
);
