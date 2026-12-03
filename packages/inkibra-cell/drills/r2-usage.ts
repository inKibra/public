// Spike 12: the pilot bucket's R2 operations, by action, over each phase of a
// pilot run (Cloudflare's R2 analytics, read-only), and its stored bytes.
//
//   bun drills/r2-usage.ts --run /tmp/inkibra-cell/pilot-r2.json --out FILE [--bucket inkibra-cell-pilot]
//
// env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (scripts/env-run.sh deploy/containers)

import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    run: { type: 'string' },
    out: { type: 'string', default: '/tmp/inkibra-cell/r2-usage.json' },
    bucket: { type: 'string', default: 'inkibra-cell-pilot' },
  },
});
const token = process.env.CLOUDFLARE_API_TOKEN ?? '';
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
type Phase = { name: string; at: string };
const run = JSON.parse(readFileSync(values.run ?? '', 'utf8')) as {
  phases: Phase[];
  finished: string;
};

/** R2's operation classes (developers.cloudflare.com/r2/pricing): deletes are free. */
const CLASS_A = new Set([
  'ListBuckets',
  'PutBucket',
  'ListObjects',
  'PutObject',
  'CopyObject',
  'CompleteMultipartUpload',
  'CreateMultipartUpload',
  'UploadPart',
  'UploadPartCopy',
  'ListMultipartUploads',
  'ListParts',
  'PutBucketEncryption',
  'PutBucketCors',
  'PutBucketLifecycleConfiguration',
  'LifecycleStorageTierTransition',
]);
const FREE = new Set([
  'DeleteObject',
  'DeleteBucket',
  'AbortMultipartUpload',
  'DeleteObjects',
]);

async function ops(start: string, end: string) {
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      query: `query($a:String!,$b:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){r2OperationsAdaptiveGroups(limit:1000,filter:{bucketName:$b,datetime_geq:$s,datetime_leq:$e}){sum{requests} dimensions{actionType responseStatusCode}}}}}`,
      variables: { a: account, b: values.bucket, s: start, e: end },
    }),
  });
  const body = (await response.json()) as {
    data: {
      viewer: {
        accounts: {
          r2OperationsAdaptiveGroups: {
            sum: { requests: number };
            dimensions: { actionType: string; responseStatusCode: number };
          }[];
        }[];
      };
    } | null;
    errors: unknown;
  };
  if (body.data === null)
    throw new Error(JSON.stringify(body.errors).slice(0, 400));
  const byAction: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  let classA = 0;
  let classB = 0;
  for (const row of body.data.viewer.accounts[0]?.r2OperationsAdaptiveGroups ??
    []) {
    byAction[row.dimensions.actionType] =
      (byAction[row.dimensions.actionType] ?? 0) + row.sum.requests;
    byStatus[String(row.dimensions.responseStatusCode)] =
      (byStatus[String(row.dimensions.responseStatusCode)] ?? 0) +
      row.sum.requests;
    if (FREE.has(row.dimensions.actionType)) continue;
    if (CLASS_A.has(row.dimensions.actionType)) classA += row.sum.requests;
    else classB += row.sum.requests;
  }
  return {
    start,
    end,
    seconds: (Date.parse(end) - Date.parse(start)) / 1000,
    classA,
    classB,
    byAction,
    byStatus,
  };
}

const phases: Record<string, unknown> = {};
for (const [i, phase] of run.phases.entries()) {
  const end = run.phases[i + 1]?.at ?? run.finished;
  phases[phase.name] = await ops(phase.at, end);
}
const storage = await fetch('https://api.cloudflare.com/client/v4/graphql', {
  method: 'POST',
  headers: {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    query: `query($a:String!,$b:String!,$s:Date!){viewer{accounts(filter:{accountTag:$a}){r2StorageAdaptiveGroups(limit:10,filter:{bucketName:$b,date_geq:$s}){max{objectCount payloadSize metadataSize} dimensions{date}}}}}`,
    variables: {
      a: account,
      b: values.bucket,
      s: run.phases[0]?.at.slice(0, 10) ?? '',
    },
  }),
}).then((r) => r.json());
writeFileSync(
  values.out as string,
  `${JSON.stringify({ bucket: values.bucket, phases, storage }, null, 2)}\n`,
);
console.log(
  JSON.stringify(
    Object.fromEntries(
      Object.entries(phases).map(([k, v]) => [
        k,
        {
          classA: (v as { classA: number }).classA,
          classB: (v as { classB: number }).classB,
          seconds: (v as { seconds: number }).seconds,
        },
      ]),
    ),
  ),
);
