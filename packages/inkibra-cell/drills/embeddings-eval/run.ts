// The embeddings evaluation (docs/embeddings.md): how well each model
// ranks on Cell's own cases, and how long it takes.
//
// - The node's models are embedded by the real helper (`cell-embedd`).
// - Cloudflare's bge models are read from vectors reference/embed.mjs made
//   from their ONNX weights (`bun run.ts --texts`, then
//   `cd reference && bun install && bun embed.mjs`); a model with no
//   vectors is left out.
// - `bm25` ranks by the words alone, and `rrf(…)` fuses a model's ranking
//   with it (reciprocal rank fusion, k = 60).
//
// usage: bun drills/embeddings-eval/run.ts [--texts] [--work DIR] [--out FILE]

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT } from '../fleet';
import { type Task, tasks, textsOf } from './tasks';

const { values } = parseArgs({
  options: {
    texts: { type: 'boolean', default: false },
    work: { type: 'string', default: '/tmp/inkibra-cell/embeddings-eval' },
    out: {
      type: 'string',
      default: join(import.meta.dir, 'results/evaluation.json'),
    },
  },
});
const work = values.work as string;
mkdirSync(work, { recursive: true });
const all = await tasks();
/** Every task's texts, in order: what a reference model embeds, and its digest says which texts its vectors are for. */
const textsJson = JSON.stringify(
  all.map((task) => ({ name: task.name, ...textsOf(task) })),
);
const textsDigest = new Bun.CryptoHasher('sha256')
  .update(textsJson)
  .digest('hex');
if (values.texts) {
  await Bun.write(join(work, 'texts.json'), textsJson);
  console.log(`wrote ${join(work, 'texts.json')}`);
  process.exit(0);
}

// ---- vectors ---------------------------------------------------------------------

/** A task's vectors: its documents', then its queries'. */
type Vectors = { documents: Float32Array[]; queries: Float32Array[] };
type Timing = {
  queryMs?: { p50: number; p95: number };
  documentMsEach?: number;
};
type Model = {
  label: string;
  dimensions: number;
  where: string;
  timing: Timing;
  vectors: Vectors[];
  note?: string;
};

const BINARY = join(ROOT, 'target/lab/cell-embedd');
if (!existsSync(BINARY))
  throw new Error(`${BINARY} is missing: bun run build in ../embed`);

/** The helper, asked directly (its own protocol: embed/src/main.rs). */
async function helper(model: string): Promise<Model> {
  const child = Bun.spawn([BINARY], { stdin: 'pipe', stdout: 'pipe' });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  const line = async (): Promise<string> => {
    for (;;) {
      const end = rest.indexOf('\n');
      if (end !== -1) {
        const text = rest.slice(0, end);
        rest = rest.slice(end + 1);
        return text;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('cell-embedd left');
      rest += decoder.decode(value, { stream: true });
    }
  };
  const embed = async (text: string[]): Promise<Float32Array[]> => {
    child.stdin.write(`0 embed ${JSON.stringify({ model, text })}\n`);
    child.stdin.flush();
    const answer = await line();
    if (!answer.startsWith('0 ok ')) throw new Error(answer);
    const { data } = JSON.parse(answer.slice(5)) as { data: number[][] };
    return data.map((row) => Float32Array.from(row));
  };
  const vectors: Vectors[] = [];
  const queryMs: number[] = [];
  let documentMs = 0;
  let documents = 0;
  for (const task of all) {
    const texts = textsOf(task);
    const docs: Float32Array[] = [];
    for (let start = 0; start < texts.documents.length; start += 64) {
      const batch = texts.documents.slice(start, start + 64);
      const started = performance.now();
      docs.push(...(await embed(batch)));
      documentMs += performance.now() - started;
      documents += batch.length;
    }
    const queries: Float32Array[] = [];
    for (const query of texts.queries) {
      const started = performance.now();
      queries.push(...(await embed([query])));
      queryMs.push(performance.now() - started);
    }
    vectors.push({ documents: docs, queries });
  }
  child.stdin.end();
  queryMs.sort((a, b) => a - b);
  return {
    // The id's last part: results are JSON in this scope, where the boundary
    // lint reads an `@inkibra/` string as a dependency on inKibra code.
    label: `${model} (the node's, encoders provider)`,
    dimensions: vectors[0]?.documents[0]?.length ?? 0,
    where:
      'this machine, cell-embedd asked over its pipe (one process, one thread)',
    timing: {
      queryMs: {
        p50: queryMs[Math.floor(queryMs.length * 0.5)] ?? 0,
        p95: queryMs[Math.floor(queryMs.length * 0.95)] ?? 0,
      },
      documentMsEach: documentMs / documents,
    },
    vectors,
  };
}

/** A model's vectors as reference/embed.mjs wrote them. */
function reference(label: string): Model {
  const meta = JSON.parse(
    readFileSync(join(work, 'vectors', `${label}.json`), 'utf8'),
  ) as {
    dimensions: number;
    where: string;
    cloudflare: string;
    textsDigest?: string;
    pooling: string;
    queryPrefix: boolean;
  } & Timing;
  // Vectors of other texts would be scored against these cases' answers.
  if (meta.textsDigest !== textsDigest)
    throw new Error(
      `${label}: its vectors are for other texts (run --texts and reference/embed.mjs again)`,
    );
  const bytes = readFileSync(join(work, 'vectors', `${label}.f32`));
  const flat = new Float32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength / 4,
  );
  let at = 0;
  const take = (count: number) =>
    Array.from({ length: count }, () => {
      const row = flat.subarray(at, at + meta.dimensions);
      at += meta.dimensions;
      return row;
    });
  const vectors = all.map((task) => {
    const texts = textsOf(task);
    return {
      documents: take(texts.documents.length),
      queries: take(texts.queries.length),
    };
  });
  if (at !== flat.length)
    throw new Error(
      `${label}: its vectors are for other texts (run --texts and reference/embed.mjs again)`,
    );
  return {
    label: `${meta.cloudflare} (${meta.pooling}${meta.queryPrefix ? ', query prefix' : ''})`,
    dimensions: meta.dimensions,
    where: meta.where,
    timing: {
      ...(meta.queryMs === undefined ? {} : { queryMs: meta.queryMs }),
      ...(meta.documentMsEach === undefined
        ? {}
        : { documentMsEach: meta.documentMsEach }),
    },
    vectors,
  };
}

// ---- rankings ----------------------------------------------------------------------

const dot = (a: Float32Array, b: Float32Array) => {
  let sum = 0;
  for (let n = 0; n < a.length; n++) sum += (a[n] as number) * (b[n] as number);
  return sum;
};
/** Indexes by score, best first (ties keep their order). */
const ranked = (scores: number[]) =>
  scores
    .map((score, n) => [score, n] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1])
    .map(([, n]) => n);
const byCosine = (query: Float32Array, documents: Float32Array[]) =>
  ranked(documents.map((document) => dot(query, document)));

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
/** Okapi BM25 over a task's documents (k1 1.2, b 0.75). */
function bm25(documents: string[]): (query: string) => number[] {
  const tokens = documents.map(words);
  const mean = tokens.reduce((sum, t) => sum + t.length, 0) / tokens.length;
  const seen = new Map<string, number>();
  const counts = tokens.map((document) => {
    const count = new Map<string, number>();
    for (const word of document) count.set(word, (count.get(word) ?? 0) + 1);
    for (const word of count.keys()) seen.set(word, (seen.get(word) ?? 0) + 1);
    return count;
  });
  return (query) =>
    ranked(
      counts.map((count, n) => {
        let score = 0;
        for (const word of new Set(words(query))) {
          const tf = count.get(word);
          if (tf === undefined) continue;
          const df = seen.get(word) ?? 0;
          const idf = Math.log(1 + (tokens.length - df + 0.5) / (df + 0.5));
          score +=
            (idf * tf * 2.2) /
            (tf + 1.2 * (0.25 + (0.75 * (tokens[n]?.length ?? 0)) / mean));
        }
        return score;
      }),
    );
}
/** Reciprocal rank fusion of rankings (k = 60). */
function fused(rankings: number[][]): number[] {
  const scores = new Array<number>(rankings[0]?.length ?? 0).fill(0);
  for (const ranking of rankings)
    ranking.forEach((document, rank) => {
      scores[document] = (scores[document] ?? 0) + 1 / (60 + rank + 1);
    });
  return ranked(scores);
}

// ---- measures ----------------------------------------------------------------------

const round = (value: number) => Number(value.toFixed(3));
const mean = (list: number[]) =>
  list.length === 0 ? 0 : list.reduce((sum, x) => sum + x, 0) / list.length;

/** How a method ranked a retrieval task: `rank(q)` is query `q`'s documents, best first. */
function retrieval(
  task: Extract<Task, { kind: 'retrieval' }>,
  rank: (q: number) => number[],
) {
  const top = task.queries.map((_, q) => rank(q));
  /** Of the fully right documents (the highest gain), the share in the first `k`. */
  const recallAt = (k: number) =>
    mean(
      task.queries.map((query, q) => {
        const best = Math.max(...Object.values(query.gains));
        const right = Object.entries(query.gains)
          .filter(([, gain]) => gain === best)
          .map(([n]) => Number(n));
        const found = (top[q] as number[]).slice(0, k);
        return right.filter((n) => found.includes(n)).length / right.length;
      }),
    );
  const ndcg10 = mean(
    task.queries.map((query, q) => {
      const dcg = (gains: number[]) =>
        gains.reduce(
          (sum, gain, n) => sum + (2 ** gain - 1) / Math.log2(n + 2),
          0,
        );
      const got = (top[q] as number[])
        .slice(0, 10)
        .map((n) => query.gains[n] ?? 0);
      const ideal = Object.values(query.gains)
        .sort((a, b) => b - a)
        .slice(0, 10);
      return dcg(got) / dcg(ideal);
    }),
  );
  const mrr = mean(
    task.queries.map((query, q) => {
      const best = Math.max(...Object.values(query.gains));
      const first = (top[q] as number[]).findIndex(
        (n) => query.gains[n] === best,
      );
      return first === -1 ? 0 : 1 / (first + 1);
    }),
  );
  return {
    'recall@1': round(recallAt(1)),
    'recall@5': round(recallAt(5)),
    'recall@10': round(recallAt(10)),
    'recall@20': round(recallAt(20)),
    mrr: round(mrr),
    'ndcg@10': round(ndcg10),
  };
}

function measure(
  model: Model,
  lexical: Map<string, (query: string) => number[]>,
) {
  const scores: Record<string, unknown> = {};
  all.forEach((task, t) => {
    const vectors = model.vectors[t] as Vectors;
    switch (task.kind) {
      case 'retrieval': {
        const cosine = (q: number) =>
          byCosine(vectors.queries[q] as Float32Array, vectors.documents);
        const words = lexical.get(task.name) as (query: string) => number[];
        scores[task.name] = retrieval(task, cosine);
        scores[`${task.name} rrf(bm25)`] = retrieval(task, (q) =>
          fused([cosine(q), words((task.queries[q] as { text: string }).text)]),
        );
        break;
      }
      case 'duplicates':
        scores[task.name] = {
          'accuracy@1': round(
            mean(
              task.texts.map((_, n) => {
                const nearest = byCosine(
                  vectors.documents[n] as Float32Array,
                  vectors.documents,
                ).find((other) => other !== n);
                return nearest === task.pair[n] ? 1 : 0;
              }),
            ),
          ),
        };
        break;
      case 'routing':
        scores[task.name] = {
          accuracy: round(
            mean(
              task.messages.map((message, q) =>
                byCosine(
                  vectors.queries[q] as Float32Array,
                  vectors.documents,
                )[0] === message.label
                  ? 1
                  : 0,
              ),
            ),
          ),
        };
        break;
    }
  });
  return scores;
}

// ---- run ---------------------------------------------------------------------------

const lexical = new Map<string, (query: string) => number[]>();
const bm25Scores: Record<string, unknown> = {};
for (const task of all)
  if (task.kind === 'retrieval') {
    const rank = bm25(task.documents);
    lexical.set(task.name, rank);
    bm25Scores[task.name] = retrieval(task, (q) =>
      rank((task.queries[q] as { text: string }).text),
    );
  }

const models: Model[] = [
  await helper('bekko-static-v1-slim-32k-256'),
  await helper('potion-retrieval-32m'),
];
const made = existsSync(join(work, 'vectors'))
  ? readdirSync(join(work, 'vectors'))
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.slice(0, -'.json'.length))
      .sort()
  : [];
for (const label of made) models.push(reference(label));

const results = {
  about:
    "drills/embeddings-eval/run.ts on the cases in drills/embeddings-eval/cases. Recall counts the fully right documents (a recall case's passage; a ranking case's `direct` candidates); ndcg@10 also credits a ranking case's same-topic candidates.",
  tasks: all.map((task) => ({
    name: task.name,
    ...(task.kind === 'retrieval'
      ? { documents: task.documents.length, queries: task.queries.length }
      : task.kind === 'duplicates'
        ? { texts: task.texts.length }
        : { labels: task.labels.length, messages: task.messages.length }),
  })),
  bm25: bm25Scores,
  models: models.map((model) => ({
    model: model.label,
    dimensions: model.dimensions,
    measuredOn: model.where,
    timing: {
      ...(model.timing.queryMs === undefined
        ? {}
        : {
            queryMs: {
              p50: round(model.timing.queryMs.p50),
              p95: round(model.timing.queryMs.p95),
            },
          }),
      ...(model.timing.documentMsEach === undefined
        ? {}
        : { documentMsEach: round(model.timing.documentMsEach) }),
    },
    scores: measure(model, lexical),
  })),
};
await Bun.write(values.out as string, `${JSON.stringify(results, null, 2)}\n`);

const column = (text: unknown, width: number) => String(text).padEnd(width);
console.log(
  column('model', 58),
  ...[
    'docs r@1',
    'r@5',
    'r@10',
    '+bm25 r@5',
    'ctx r@5',
    'r@10',
    'ndcg',
    '+bm25 r@10',
    'dup',
    'route',
    'q ms p50',
  ].map((title) => column(title, 10)),
);
type Scores = Record<string, Record<string, number> | undefined>;
const row = (label: string, scores: Scores, ms?: number) =>
  console.log(
    column(label, 58),
    ...[
      scores['docs-recall']?.['recall@1'],
      scores['docs-recall']?.['recall@5'],
      scores['docs-recall']?.['recall@10'],
      scores['docs-recall rrf(bm25)']?.['recall@5'],
      scores['context-ranking']?.['recall@5'],
      scores['context-ranking']?.['recall@10'],
      scores['context-ranking']?.['ndcg@10'],
      scores['context-ranking rrf(bm25)']?.['recall@10'],
      scores.duplicates?.['accuracy@1'],
      scores.routing?.accuracy,
      ms,
    ].map((value) => column(value ?? '-', 10)),
  );
row('bm25 (words only)', bm25Scores as Scores);
for (const model of results.models)
  row(model.model, model.scores as Scores, model.timing.queryMs?.p50);
console.log(`wrote ${values.out}`);
