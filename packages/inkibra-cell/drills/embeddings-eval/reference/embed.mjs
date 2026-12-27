// Embeds the evaluation's texts (written by `bun run.ts --texts`) with the
// transformer models Cloudflare serves as Workers AI text embeddings, from
// their public ONNX weights, on this machine's CPU. It stands in for
// calling Workers AI when there is no token: the vectors are the same
// models', the latency is this machine's and says nothing of Cloudflare's.
//
// For each model and variant it writes <work>/vectors/<label>.f32 (rows of
// float32, the documents then the queries of each task, in order) and
// <label>.json (dimensions, and the time each text took).
//
//   pooling  cls   what the bge models were trained with
//            mean  Workers AI's default for them
//   prefix   bge's instruction before a query ("Represent this sentence
//            for searching relevant passages: "), which a caller adds
//
// usage: bun install && bun embed.mjs [--work DIR] [--only LABEL,LABEL]

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pipeline } from '@huggingface/transformers';

const { values } = parseArgs({
  options: {
    work: { type: 'string', default: '/tmp/inkibra-cell/embeddings-eval' },
    only: { type: 'string' },
  },
});
const PREFIX = 'Represent this sentence for searching relevant passages: ';
const MODELS = [
  { name: 'bge-small-en-v1.5', repo: 'Xenova/bge-small-en-v1.5', cloudflare: '@cf/baai/bge-small-en-v1.5' },
  { name: 'bge-base-en-v1.5', repo: 'Xenova/bge-base-en-v1.5', cloudflare: '@cf/baai/bge-base-en-v1.5' },
  { name: 'bge-large-en-v1.5', repo: 'Xenova/bge-large-en-v1.5', cloudflare: '@cf/baai/bge-large-en-v1.5' },
];
const VARIANTS = [
  { suffix: 'cls', pooling: 'cls', prefix: false },
  { suffix: 'mean', pooling: 'mean', prefix: false },
  { suffix: 'cls-prefix', pooling: 'cls', prefix: true },
];
const BATCH = 8;

const textsJson = readFileSync(join(values.work, 'texts.json'), 'utf8');
const tasks = JSON.parse(textsJson);
// Which texts the vectors are for: run.ts refuses vectors of any others.
const textsDigest = createHash('sha256').update(textsJson).digest('hex');
mkdirSync(join(values.work, 'vectors'), { recursive: true });
const only = values.only?.split(',');

for (const model of MODELS) {
  const wanted = VARIANTS.filter(
    (variant) => only === undefined || only.includes(`${model.name}.${variant.suffix}`),
  );
  if (wanted.length === 0) continue;
  const extract = await pipeline('feature-extraction', model.repo, { dtype: 'fp32' });
  for (const variant of wanted) {
    const label = `${model.name}.${variant.suffix}`;
    const rows = [];
    const queryMs = [];
    let documentMs = 0;
    let documents = 0;
    let dimensions = 0;
    for (const task of tasks) {
      for (const [role, texts] of [['documents', task.documents], ['queries', task.queries]]) {
        const size = role === 'queries' ? 1 : BATCH;
        for (let start = 0; start < texts.length; start += size) {
          const batch = texts
            .slice(start, start + size)
            .map((text) => (role === 'queries' && variant.prefix ? PREFIX + text : text));
          const started = performance.now();
          const out = await extract(batch, { pooling: variant.pooling, normalize: true });
          const took = performance.now() - started;
          if (role === 'queries') queryMs.push(took);
          else {
            documentMs += took;
            documents += batch.length;
          }
          dimensions = out.dims[1];
          rows.push(Float32Array.from(out.data));
        }
      }
    }
    const all = new Float32Array(rows.reduce((sum, row) => sum + row.length, 0));
    let at = 0;
    for (const row of rows) {
      all.set(row, at);
      at += row.length;
    }
    writeFileSync(join(values.work, 'vectors', `${label}.f32`), Buffer.from(all.buffer));
    queryMs.sort((a, b) => a - b);
    writeFileSync(
      join(values.work, 'vectors', `${label}.json`),
      `${JSON.stringify(
        {
          label,
          textsDigest,
          model: model.repo,
          cloudflare: model.cloudflare,
          pooling: variant.pooling,
          queryPrefix: variant.prefix,
          dimensions,
          where: 'this machine, ONNX fp32 on CPU (not Workers AI)',
          queryMs: {
            p50: queryMs[Math.floor(queryMs.length * 0.5)],
            p95: queryMs[Math.floor(queryMs.length * 0.95)],
          },
          documentMsEach: documentMs / documents,
        },
        null,
        2,
      )}\n`,
    );
    console.log(`${label}: ${all.length / dimensions} texts, ${dimensions} dimensions`);
  }
  await extract.dispose();
}
