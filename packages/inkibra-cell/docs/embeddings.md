# Text embeddings

`env.AI.run(model, { text })` embeds text on Cell as it does on Cloudflare:
the same input, the same answer (`{ shape: [n, dimensions], data, pooling }`),
the same task name in `models()`. Three kinds of model answer it:

| Model ids                              | Provider (`kind`) | Where it runs                           |
| -------------------------------------- | ----------------- | --------------------------------------- |
| `@inkibra/encoders/<model>`            | `encoders`        | on the node, in `cell-embedd`           |
| `@cf/baai/bge-*` and Cloudflare's rest | `cloudflare`      | Workers AI, over its REST API           |
| a row's id (Titan, Cohere Embed)       | `aws`             | Bedrock                                 |

Configuring the providers is in [ai-providers.md](ai-providers.md). This
page is the node's own models: what they are, how they are built, how they
compare with Cloudflare's, and what to use them for.

**Vectors of different models do not compare.** An index built with one
model can only be searched with that model. That is why the node's models
have ids of their own and a fleet may not serve another model's id from
them (`cell capabilities set` refuses the row), and why an id names the
model, its width and its quantization: any of them changing is a new id.

## The node's models

Static embedding models: each token has one fixed vector and a text is the
mean of its tokens' vectors. There is no attention, so word order and
context are not seen; in exchange a text is embedded in about a
microsecond on one CPU core, with no GPU, no network and no credential.
The runtime is [encoders](https://github.com/flowercomputers/encoders)'
`ese`, which compiles a model's table into the binary.

| Id                                               | Dimensions | Languages             | Source (Hugging Face, pinned revision)                |
| ------------------------------------------------ | ---------- | --------------------- | ----------------------------------------------------- |
| `@inkibra/encoders/bekko-static-v1-slim-32k-256` | 256        | 14 (English included) | `flowercomputers/bekko-static-v1-slim-32k`, MRL 256   |
| `@inkibra/encoders/potion-retrieval-32m`         | 512        | English               | `minishlab/potion-retrieval-32M`                      |

Both are 8-bit tables (`u8`; encoders calls the choice `int8`) and MIT licensed. Every vector is unit length (bekko's
own output is not; the helper normalizes it), so a dot product is the
cosine. The one exception is a text none of whose tokens the model knows
(whitespace alone, say): its vector is all zeros, as near to everything as
to nothing. `models()` lists each with its `dimensions`, `source`, `revision`,
`quantization` and `license` as properties.

- **Input** is Workers AI's for its bge models: `{ text: string | string[],
  pooling? }`, a text at least one character, at most 100 texts; or
  `{ requests: [{ text, pooling? }, …] }`, whose texts are embedded in
  order into one answer. An input is accepted when Cloudflare's published
  input schema accepts it, with three differences: `pooling` may only be
  `mean` (`cls` is refused with Workers AI's `5006`, saying why); a run
  with no texts at all is refused (the schema names no minimum; there is
  nothing to embed); and a node bounds what one run may hold, where the
  schema does not: 100 requests, 100 texts in all, 32,768 characters a
  text.
- **Errors** are Workers AI's: `5006` for a refused input, `5007: No such
  model <id> or task` for an id the helper has not compiled in, or on a
  fleet without the `encoders` provider. A node's id never goes to
  Cloudflare.

### `cell-embedd`

The models are in their own binary (`embed/`, 43 MiB with both), not in
`celld`: the node's capabilities helper starts it with the first embedding
and keeps it, speaking a line protocol over its pipes
(`embed/src/main.rs`). An embedding answer is Workers AI's JSON as the
helper wrote it; the provider passes the bytes on unparsed.

Each model is a crate (`embed/models/*`) whose `build.rs` names a Hugging
Face repository and revision; `ese-build` downloads those files once into
`target/ese-cache` (or `ESE_CACHE_DIR`; CI keeps it with the cached target
directory) and generates the table. Adding a model is a new crate, a line
in `embed/src/main.rs`, and a new id.

What was measured when choosing them (Darktop: x86-64, 20 cores; release
build, one thread):

| Model                         | Dimensions | Binary  | One query | A 270-byte passage |
| ----------------------------- | ---------- | ------- | --------- | ------------------ |
| bekko-static-v1-slim-32k      | 256        | 9 MiB   | 0.48 µs   | 1.5 µs             |
| bekko-static-v1-slim-32k      | 512        | 17 MiB  | 0.64 µs   | 1.8 µs             |
| bekko-static-v1-slim-100k     | 512        | 51 MiB  | 0.48 µs   | 1.6 µs             |
| potion-retrieval-32m          | 512        | 32 MiB  | 0.60 µs   | 2.3 µs             |

Through the binding, on a node (`drills/embeddings.ts`: Worker → node →
capabilities helper → `cell-embedd` and back), a caller waits 0.44 ms for
one embedding at the median (0.6 ms at p95) and 3.4 ms for 64 passages
(bekko; 6.0 ms for potion's wider vectors). The time is the hops, not the
model.

## With sqlite-vec

A Durable Object that asks for sqlite-vec ([environments.md](environments.md),
"Vector search") keeps and searches the vectors itself:

```ts
const MODEL = '@inkibra/encoders/bekko-static-v1-slim-32k-256';

ctx.storage.sql.exec(
  'CREATE VIRTUAL TABLE IF NOT EXISTS docs_vec USING vec0(embedding float[256] distance_metric=cosine)',
);
// Index: up to 100 texts a run.
const { data } = await env.AI.run(MODEL, { text: passages });
passages.forEach((_, i) =>
  ctx.storage.sql.exec(
    'INSERT INTO docs_vec (rowid, embedding) VALUES (?, ?)',
    ids[i],
    JSON.stringify(data[i]),
  ),
);
// Search.
const query = await env.AI.run(MODEL, { text: question });
ctx.storage.sql
  .exec(
    'SELECT rowid, distance FROM docs_vec WHERE embedding MATCH ? AND k = 10 ORDER BY distance',
    JSON.stringify(query.data[0]),
  )
  .toArray();
```

`drills/embeddings.ts` runs such a Worker (`drills/fixtures/embeddings/`)
on a node: it embeds Cell's documentation (571 passages, 0.35 s including
the inserts) with each model into that model's `vec0` table and searches
it; a checkpoint's copy and an export, searched with the same query
vectors, give the same passages; and a fork from the checkpoint, which
embeds its questions again on the node, gives the same answers. The same
Worker code indexes and searches with a Workers AI id (through a stand-in
for Cloudflare's REST API).

## How good they are

`drills/embeddings-eval/` holds four tasks written for this (no production
data) and `results/evaluation.json` the scores:

- **docs-recall**: 60 questions over Cell's documentation (571 passages),
  each asked in words its passage does not use.
- **context-ranking**: 36 requests against the 96 transcript entries,
  files, people and mail a small business's Construct could offer,
  described as a Construct describes its candidates. `direct` candidates
  answer the request.
- **duplicates**: 30 pairs of messages that say the same thing in other
  words; a model is right when a message's nearest other message is its
  pair.
- **routing**: 40 messages, each to the nearest of 8 one-line intents.

Cloudflare's bge models were run from their public ONNX weights on the
same machine (`reference/embed.mjs`), since no Workers AI token was
available: the scores are the models', the times are this machine's CPU
and say nothing of Workers AI's latency, which is **not measured**. BM25
ranks by the words alone; "+BM25" fuses a model's ranking with it
(reciprocal rank fusion).

| Model                              | docs r@1 | docs r@10 | docs r@20 | docs r@20 +BM25 | context r@5 | context r@20 | duplicates | routing |
| ---------------------------------- | -------- | --------- | --------- | --------------- | ----------- | ------------ | ---------- | ------- |
| BM25 (words only)                  | 0.13     | 0.54      | 0.68      |                 | 0.25        | 0.46         |            |         |
| **bekko-static-v1-slim-32k-256**   | 0.22     | 0.56      | 0.64      | 0.72            | 0.62        | 0.81         | 0.48       | 0.65    |
| **potion-retrieval-32m**           | 0.23     | 0.58      | 0.66      | 0.71            | 0.60        | 0.82         | 0.52       | 0.68    |
| bge-small-en-v1.5 (mean)           | 0.37     | 0.73      | 0.83      | 0.83            | 0.76        | 0.97         | 0.95       | 0.78    |
| bge-base-en-v1.5 (mean)            | 0.47     | 0.78      | 0.85      | 0.82            | 0.86        | 0.98         | 0.93       | 0.80    |
| bge-large-en-v1.5 (mean)           | 0.40     | 0.84      | 0.86      | 0.87            | 0.85        | 0.98         | 0.95       | 0.83    |

(`mean` is Workers AI's default pooling for bge. `cls`, and bge's query
instruction, are in the results file; on these cases neither beat `mean`.)

| Model                            | One query (p50 / p95)          | A passage       | Price                          |
| -------------------------------- | ------------------------------ | --------------- | ------------------------------ |
| the node's (in `cell-embedd`)    | 0.07 ms / 0.10 ms over its pipe | 0.03 to 0.05 ms | the node's CPU                 |
| the node's (through the binding) | 0.44 ms / 0.60 ms              | 0.05 ms in a batch of 64 | the node's CPU        |
| bge-small (ONNX, this CPU)       | 4 ms / 6 ms                    | 44 ms           | Workers AI: $0.020 per M tokens |
| bge-base (ONNX, this CPU)        | 11 ms / 17 ms                  | 113 ms          | Workers AI: $0.067 per M tokens |
| bge-large (ONNX, this CPU)       | 36 ms / 133 ms                 | 345 ms          | Workers AI: $0.204 per M tokens |
| Workers AI itself                | not measured                   | not measured    | as above                       |

Workers AI's prices are the ones its own `models()` reported when the
fixtures were recorded (`drills/fixtures/ai/cloudflare.json`). The node's
cost is the binary (43 MiB on disk, mapped once per node) and CPU time: a
million tokens of passages is about a quarter of a second of one core.

## What to use them for

- **A first stage before a better judge: yes.** Asked for 20 of 96
  candidates, the node's models keep 81% of the right ones where the words
  alone keep 46%; a transformer keeps 97%. A wide cut (20 or more) in
  front of a model that reads the candidates loses little and costs
  nothing. A narrow cut does not: at 5 they keep 61%.
- **Search inside a cell, fused with the words: yes, for "find it on the
  first page".** Alone they are no better than BM25 on technical text
  (0.56 against 0.54 at 10). Fused with it they are better than either
  (0.72 at 20). They do not put the answer first: 22% at rank 1, against
  40 to 47% for bge.
- **Routing: as a hint only.** 65 to 68% right among 8 intents, against
  80% and more.
- **Duplicates in other words: no.** They find a reworded message's pair
  half the time; bge finds it 95% of the time. They average tokens, so
  two messages that share few words look unrelated. (Near-verbatim
  duplicates, which share their words, were not measured.)
- **Final ranking, or anything a wrong first hit costs: no.** Use a
  transformer (`@cf/baai/bge-small-en-v1.5` already closes most of the
  gap) or a model that reads the candidates.

Between the two: they score alike. `bekko-static-v1-slim-32k-256` is a
quarter of the size, half the vector width and multilingual, and is the
one to start with; `potion-retrieval-32m` is slightly ahead on English
retrieval.

## Status

- The node's models answer through a node as an app reaches them
  (`cloudflare/ai/catalog.embeddings.test.ts`, `drills/embeddings.ts`), checked
  against Cloudflare's published schemas for its bge models
  (`drills/fixtures/ai/schemas`) and its recorded `models()` row.
- **Not checked against Workers AI itself** (no token): what it answers
  for `{ requests }` without `queueRequest` (Cell answers as the published
  batch output schema has it), the wording of its `5006` for an embedding
  input (Cell's wording under Workers AI's code), and its latency.
  `queueRequest` (the asynchronous batch) is not provided, as for every
  model.
- Bedrock's Titan and Cohere embedding models answer the same shape
  against a stand-in for Bedrock; they have not run against AWS.
- OpenAI's `/v1/embeddings` shape is a REST endpoint of Workers AI, not
  part of the binding; Cell hosts no such endpoint.
