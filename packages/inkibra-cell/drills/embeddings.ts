// Embedding and searching on Cell as a Worker does on Cloudflare
// (docs/embeddings.md): `env.AI.run(model, { text })` for the vectors and a
// Durable Object's sqlite-vec (`vec0`, cosine) to keep and search them, on
// a celld node whose fleet embeds with its own models
// (`@inkibra/encoders/…`, the node's `cell-embedd`) and, for a Workers AI
// id, a stand-in for Cloudflare's REST API.
//
//   1. `models()` lists the node's models as Text Embeddings; a run from
//      the Worker's handler answers Workers AI's shape; a refused input is
//      Workers AI's error.
//   2. The library object embeds Cell's documentation (571 passages) with
//      each model into that model's vec0 table, and answers questions
//      asked in other words: for at least half, the passage that answers
//      is among the first five (how good each model is at that is the
//      evaluation's to say, drills/embeddings-eval). The same Worker code indexes and searches with a Workers AI
//      id (the stand-in's vectors).
//   3. A checkpoint and an export: the copies, opened with sqlite-vec and
//      asked with the same query vectors, give the same passages.
//   4. A fork from the checkpoint: the forked object, which embeds its
//      questions again on the node, gives the same answers.
//   5. How long a caller waits for one embedding and for a batch of 64,
//      through the binding.
//
// usage: bun drills/embeddings.ts [--dir DIR] [--out FILE] [--base PORT]

import { Database } from 'bun:sqlite';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Server } from 'bun';
import { setCapabilities } from '../cli/capabilities';
import { createCheckpoint, exportCell } from '../cli/checkpoint';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { sqliteVecLibrary } from '../cli/storage';
import { keys } from '../cli/store';
import { cloudflareOnCell } from '../cloudflare/plugin';
import { corpus, embedded } from './embeddings-eval/corpus';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/embeddings' },
    out: { type: 'string', default: '/tmp/inkibra-cell/embeddings.json' },
    base: { type: 'string', default: '22500' },
  },
});
const BASE = Number(values.base);
const FLEET = 'dev';
const D = 'search';
const BEKKO = '@inkibra/encoders/bekko-static-v1-slim-32k-256';
const POTION = '@inkibra/encoders/potion-retrieval-32m';
const BGE = '@cf/baai/bge-base-en-v1.5';
const LOCAL = [
  [BEKKO, 256],
  [POTION, 512],
] as const;

const vec = sqliteVecLibrary();
if (vec === undefined)
  throw new Error(
    'libcellvec is not built (cargo build --profile lab -p inkibra-cell-sqlite)',
  );
if (!existsSync(join(ROOT, 'target/lab/cell-embedd')))
  throw new Error(
    'cell-embedd is not built (bun run build in packages/inkibra-cell/embed)',
  );

const results: Record<string, unknown> = { started: new Date().toISOString() };
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 900)}`}`,
  );
  if (!ok) failures.push(what);
}

/**
 * Questions asked in words the documentation does not use, each with a
 * phrase only the passage that answers it has.
 */
const QUESTIONS = [
  {
    q: 'which release of the vector extension is locked in',
    anchor: 'sqlite-vec 0.1.9, pinned',
  },
  {
    q: 'can I use vector tables in a Durable Object hosted by Cloudflare',
    anchor: 'Cloudflare cannot run it',
  },
  {
    q: 'what if my cron handler raises an exception',
    anchor: 'A handler that throws is tried again',
  },
  {
    q: 'where do I put the API token for Workers AI and what scopes does it need',
    anchor: 'Custom token, scoped to the one account',
  },
  {
    q: 'which process resizes pictures and how long does it stay alive',
    anchor: "The work is done by the node's image helper",
  },
  {
    q: 'does a container keep running while its cell is asleep',
    anchor: 'It stays while the cell sleeps',
  },
] as const;

// ---- a stand-in for Workers AI's REST API: bge's shape, vectors from the words ----

const restSeen: string[] = [];
function standInVector(text: string): number[] {
  const vector = new Array<number>(768).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const slot = Number(BigInt(Bun.hash(word)) % 768n);
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((x) => x / norm);
}
const rest: Server<undefined> = Bun.serve({
  port: BASE + 50,
  hostname: '127.0.0.1',
  async fetch(request) {
    const path = new URL(request.url).pathname.replace(
      '/client/v4/accounts/acct/ai/',
      '',
    );
    restSeen.push(`${path} ${request.headers.get('authorization')}`);
    const envelope = (result: unknown) =>
      Response.json({ success: true, result, errors: [], messages: [] });
    if (path === `run/${BGE}`) {
      const { text } = (await request.json()) as { text: string | string[] };
      const texts = Array.isArray(text) ? text : [text];
      return envelope({
        shape: [texts.length, 768],
        data: texts.map(standInVector),
        pooling: 'mean',
      });
    }
    if (path === 'models/search') return envelope([]);
    return Response.json(
      { success: false, errors: [{ code: 5007, message: 'No such model' }] },
      { status: 400 },
    );
  },
});

// ---- the node and the Worker --------------------------------------------------------

const fleet = new Fleet(values.dir as string);
const port = BASE + 2;
const internal = [`127.0.0.1:${port + 1}`];
const bucket = await fleet.bucket('cell-embeddings', BASE);
await initFleet(bucket.store, FLEET, 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, FLEET, key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
await fleet.start({
  name: 'n0',
  port,
  bucket,
  fleet: FLEET,
  appPort: port + 100,
  keyFile,
});
await setCapabilities(
  bucket.store,
  FLEET,
  {
    ai: {
      providers: {
        local: { kind: 'encoders' },
        cloudflare: {
          kind: 'cloudflare',
          accountId: 'acct',
          token: 'CF_AI_TOKEN',
          baseUrl: `http://127.0.0.1:${rest.port}/client/v4`,
        },
      },
    },
  },
  { CF_AI_TOKEN: 'cf-token' },
);

const built = await Bun.build({
  entrypoints: [join(ROOT, 'drills/fixtures/embeddings/cell.ts')],
  target: 'bun',
  format: 'esm',
  plugins: [cloudflareOnCell],
});
if (!built.success) throw new Error(built.logs.join('\n'));
const bundle = join(fleet.dir, 'embeddings.js');
writeFileSync(bundle, await built.outputs[0]!.text());

async function settled(change: { generation: number }) {
  const waited = await waitForGeneration(
    bucket.store,
    FLEET,
    change.generation,
    { timeoutMs: 30_000, intervalMs: 100 },
  );
  if (!waited.applied)
    throw new Error(`generation ${change.generation} did not reach the node`);
}

/** A request to the Worker of an environment, by its hostname: its JSON. */
async function ask<T>(host: string, path: string, body?: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await response.text();
    if (response.status < 500 || attempt > 40) {
      try {
        return JSON.parse(text) as T;
      } catch {
        return { status: response.status, text } as T;
      }
    }
    await Bun.sleep(300);
  }
}

type Embedding = { shape: number[]; data: number[][]; pooling: string };
type Found = {
  value?: { vector: string; hits: { id: string; distance: number }[] };
  message?: string;
};
const model = (id: string) => `model=${encodeURIComponent(id)}`;
const quantile = (sorted: number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
const summary = (took: number[]) => {
  const sorted = [...took].sort((a, b) => a - b);
  return {
    p50: Number(quantile(sorted, 0.5).toFixed(3)),
    p95: Number(quantile(sorted, 0.95).toFixed(3)),
  };
};

try {
  const main = await createEnvironment(bucket.store, FLEET, D, 'main', {
    switches: { effects: 'on' },
  });
  await settled(main);
  const deployed = await deploy({
    store: bucket.store,
    bundle,
    app: bundle,
    deployment: D,
    environment: main.route.id,
    name: 'main',
    vars: {},
  });
  if (deployed.seq !== null)
    await waitForNodes(bucket.store, D, main.route.id, deployed.seq, {
      timeoutMs: 60_000,
    });
  const host = main.route.hostnames[0] as string;
  const passages = corpus();
  const docs = passages.map((passage) => ({
    id: passage.id,
    text: embedded(passage),
  }));
  const holds = (id: string, anchor: string) =>
    passages.find((passage) => passage.id === id)?.text.includes(anchor) ===
    true;
  for (const { anchor } of QUESTIONS)
    if (
      passages.filter((passage) => passage.text.includes(anchor)).length !== 1
    )
      throw new Error(`"${anchor}" is not in exactly one passage`);

  // ---- 1 ----------------------------------------------------------------------
  const listed = await ask<string[]>(host, '/models');
  check(
    '1 models() lists the node’s embedding models as Text Embeddings',
    JSON.stringify(listed) === JSON.stringify([BEKKO, POTION]),
    listed,
  );
  for (const [id, dimensions] of LOCAL) {
    const one = await ask<{ value?: Embedding }>(host, `/embed?${model(id)}`, {
      text: 'a cell restored from a checkpoint',
    });
    const vector = one.value?.data[0] ?? [];
    check(
      `1 ${id}: { shape: [1, ${dimensions}], data, pooling: 'mean' }, a unit vector`,
      JSON.stringify(Object.keys(one.value ?? {}).sort()) ===
        '["data","pooling","shape"]' &&
        JSON.stringify(one.value?.shape) === `[1,${dimensions}]` &&
        one.value?.pooling === 'mean' &&
        vector.length === dimensions &&
        Math.abs(Math.hypot(...vector) - 1) < 1e-3,
      { ...one.value, data: undefined },
    );
  }
  const refused = await ask<{ name?: string; message?: string }>(
    host,
    `/embed?${model(BEKKO)}`,
    { text: '' },
  );
  check(
    '1 a refused input is Workers AI’s error',
    refused.name === 'AiError' &&
      refused.message?.startsWith('5006: ') === true,
    refused,
  );

  // ---- 2 ----------------------------------------------------------------------
  const answers: Record<string, Record<string, string[]>> = {};
  const found5: Record<string, number> = {};
  const vectors: Record<string, Record<string, string>> = {};
  for (const [id, dimensions] of [...LOCAL, [BGE, 768] as const]) {
    const started = performance.now();
    const ingested = await ask<{
      value?: { ingested: number; dimensions: number };
    }>(host, `/ingest?${model(id)}`, docs);
    const ms = Math.round(performance.now() - started);
    check(
      `2 ${id}: the object embedded and stored ${docs.length} passages (${ms} ms)`,
      ingested.value?.ingested === docs.length &&
        ingested.value.dimensions === dimensions,
      ingested,
    );
    answers[id] = {};
    vectors[id] = {};
    const missed: unknown[] = [];
    for (const { q, anchor } of QUESTIONS) {
      const found = await ask<Found>(
        host,
        `/search?${model(id)}&k=5&q=${encodeURIComponent(q)}`,
      );
      const hits = found.value?.hits ?? [];
      (answers[id] as Record<string, string[]>)[q] = hits.map((hit) => hit.id);
      (vectors[id] as Record<string, string>)[q] = found.value?.vector ?? '';
      if (!hits.some((hit) => holds(hit.id, anchor)))
        missed.push({ q, hits, error: found.message });
    }
    if (id === BGE)
      check(
        `2 ${id}: the same Worker indexes and searches with a Workers AI id (the stand-in’s vectors)`,
        Object.values(answers[id] as object).every(
          (hits) => (hits as string[]).length === 5,
        ) && restSeen.every((seen) => seen.endsWith('Bearer cf-token')),
        { answers: answers[id], restSeen: restSeen.slice(0, 2) },
      );
    else {
      // (Static models miss some rewordings; how often is docs/embeddings.md's evaluation. Here: that search works.)
      const hit = QUESTIONS.length - missed.length;
      check(
        `2 ${id}: ${hit} of ${QUESTIONS.length} questions asked in other words find their passage in the first five (at least half must)`,
        hit * 2 >= QUESTIONS.length,
        missed,
      );
      found5[id] = hit;
    }
  }
  check(
    '2 the node’s models never went to Cloudflare',
    restSeen.every((seen) => !seen.includes('encoders')),
    restSeen,
  );
  results.answers = answers;
  results.foundInFirstFive = { of: QUESTIONS.length, ...found5 };

  // ---- 3: a checkpoint and an export ---------------------------------------------
  const checkpoint = await createCheckpoint({
    store: bucket.store,
    cells: bucket.store,
    deployment: D,
    environment: main.route.id,
    nodes: internal,
    keyPrefix: `${D}$${main.route.id}$`,
  });
  const scope = Object.keys(checkpoint.cells).find((cell) =>
    cell.startsWith('library:'),
  );
  /** The same questions, of a copy of the object's database, with the vectors the node embedded. */
  const answersOf = (bytes: Uint8Array) => {
    const copy = Database.deserialize(bytes);
    copy.loadExtension(vec as string, 'sqlite3_vec_init');
    try {
      return Object.fromEntries(
        Object.entries(vectors).map(([id, asked]) => [
          id,
          Object.fromEntries(
            Object.entries(asked).map(([q, vector]) => {
              const table = `vec_${id.replace(/[^a-z0-9]+/gi, '_')}`;
              const rows = copy
                .query(
                  `SELECT docs.id AS id FROM ${table} JOIN docs ON docs.n = ${table}.rowid WHERE embedding MATCH ? AND k = 5 ORDER BY distance`,
                )
                .all(vector) as { id: string }[];
              return [q, rows.map((row) => row.id)];
            }),
          ),
        ]),
      );
    } finally {
      copy.close();
    }
  };
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  const copied =
    scope === undefined
      ? null
      : await bucket.store.get(
          `${keys.checkpoint(D, checkpoint.id)}/cells/${scope}.sqlite`,
        );
  check(
    '3 the checkpoint’s copy of the object, searched with the same query vectors, gives the same passages',
    copied !== null && same(answersOf(copied), answers),
    { scope, missing: checkpoint.missing },
  );
  const exported =
    scope === undefined ? null : await exportCell(internal, scope);
  check(
    '3 the export gives the same passages',
    exported !== null && same(answersOf(exported.bytes), answers),
    { source: exported?.source },
  );
  results.checkpoint = {
    scope,
    bytes: copied?.length,
    passages: docs.length,
  };

  // ---- 4: a fork -------------------------------------------------------------------
  const pr = await createEnvironment(bucket.store, FLEET, D, 'pr-1', {
    fork: { environment: main.route.id, checkpoint: checkpoint.id },
  });
  await settled(pr);
  const forkHost = pr.route.hostnames[0] as string;
  const forked: typeof answers = {};
  for (const id of Object.keys(answers)) {
    forked[id] = {};
    for (const { q } of QUESTIONS) {
      const found = await ask<Found>(
        forkHost,
        `/search?${model(id)}&k=5&q=${encodeURIComponent(q)}`,
      );
      (forked[id] as Record<string, string[]>)[q] = (
        found.value?.hits ?? []
      ).map((hit) => hit.id);
    }
  }
  check(
    '4 the forked object, seeded through its vec0 tables and embedding its questions again, gives the same answers',
    fleet.events('seeded').length >= 1 && same(forked, answers),
    { forked: forked[BEKKO], errors: fleet.events('storage-error') },
  );

  // ---- 5: what a caller waits ---------------------------------------------------------
  const timings: Record<string, unknown> = {};
  for (const [id] of LOCAL) {
    const bench = await ask<{ query: number[]; batch: number[] }>(
      host,
      `/bench?${model(id)}`,
      {
        query: QUESTIONS[0].q,
        passages: docs.slice(0, 64).map((doc) => doc.text),
      },
    );
    timings[id] = {
      queryMs: summary(bench.query),
      batchOf64Ms: summary(bench.batch),
    };
    check(
      `5 ${id}: one embedding through the binding in under 5 ms at the median`,
      summary(bench.query).p50 < 5,
      timings[id],
    );
  }
  results.throughTheBinding = timings;
  log(`through the binding: ${JSON.stringify(timings)}`);
} finally {
  results.failures = failures;
  results.finished = new Date().toISOString();
  writeFileSync(values.out as string, `${JSON.stringify(results, null, 2)}\n`);
  fleet.stop();
  rest.stop(true);
}
log(
  failures.length === 0
    ? 'embeddings: all checks passed'
    : `embeddings: ${failures.length} failed: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
