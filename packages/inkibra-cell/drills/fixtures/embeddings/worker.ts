// A Worker that embeds and searches as one would on Cloudflare
// (drills/embeddings.ts runs it on Cell nodes): `env.AI.run(model, { text })`
// for the vectors, and a Durable Object's `ctx.storage.sql` with sqlite-vec
// (`vec0`, cosine) to keep and search them. The model is the caller's: one
// of the node's own (`@inkibra/encoders/…`) or a Workers AI id; each has
// its own table, since vectors of different models do not compare.

import { DurableObject } from 'cloudflare:workers';

type Embedding = { shape: [number, number]; data: number[][]; pooling: string };
type Ai = {
  run(model: string, inputs: unknown): Promise<Embedding>;
  models(params?: Record<string, unknown>): Promise<{ name: string }[]>;
};
type Env = { AI: Ai; LIBRARY: DurableObjectNamespace };
type Doc = { id: string; text: string };

/** Workers AI's limit on one run's texts. */
const BATCH = 100;
/** A model's table: its id, as an SQL name. */
const table = (model: string) => `vec_${model.replace(/[^a-z0-9]+/gi, '_')}`;

async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try {
    return { value: await work() };
  } catch (error) {
    return { name: (error as Error).name, message: (error as Error).message };
  }
}

/** How long each of `n` runs took, in milliseconds. */
async function timed(n: number, run: () => Promise<unknown>) {
  const took: number[] = [];
  for (let i = 0; i < n; i++) {
    const started = performance.now();
    await run();
    took.push(performance.now() - started);
  }
  return took;
}

export class Library extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS docs (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, text TEXT NOT NULL)',
    );
  }

  #rows(sql: string, ...bindings: unknown[]) {
    return this.ctx.storage.sql.exec(sql, ...bindings).toArray();
  }

  /** Embeds the documents with `model` and keeps their vectors in its table. */
  async ingest(model: string, docs: Doc[]) {
    let dimensions = 0;
    for (let start = 0; start < docs.length; start += BATCH) {
      const batch = docs.slice(start, start + BATCH);
      const embedded = await this.env.AI.run(model, {
        text: batch.map((doc) => doc.text),
      });
      dimensions = embedded.shape[1];
      this.ctx.storage.sql.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${table(model)} USING vec0(embedding float[${dimensions}] distance_metric=cosine)`,
      );
      for (const [i, doc] of batch.entries()) {
        this.ctx.storage.sql.exec(
          'INSERT OR IGNORE INTO docs (id, text) VALUES (?, ?)',
          doc.id,
          doc.text,
        );
        const n = this.#rows('SELECT n FROM docs WHERE id = ?', doc.id)[0]?.n;
        // sqlite-vec 0.1.9 has no replace: a document ingested again is
        // deleted and inserted as one step, so a failed insert keeps the old vector.
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            `DELETE FROM ${table(model)} WHERE rowid = ?`,
            n,
          );
          this.ctx.storage.sql.exec(
            `INSERT INTO ${table(model)} (rowid, embedding) VALUES (?, ?)`,
            n,
            JSON.stringify(embedded.data[i]),
          );
        });
      }
    }
    return { ingested: docs.length, dimensions };
  }

  /** The `k` documents nearest a query, by cosine distance. */
  async search(model: string, query: string, k: number) {
    const embedded = await this.env.AI.run(model, { text: query });
    const vector = JSON.stringify(embedded.data[0]);
    return {
      vector,
      hits: this.#rows(
        `SELECT docs.id AS id, distance FROM ${table(model)} JOIN docs ON docs.n = ${table(model)}.rowid WHERE embedding MATCH ? AND k = ? ORDER BY distance`,
        vector,
        k,
      ),
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const model = url.searchParams.get('model') ?? '';
    if (url.pathname === '/ingest')
      return Response.json(
        await caught(async () =>
          this.ingest(model, (await request.json()) as Doc[]),
        ),
      );
    if (url.pathname === '/search')
      return Response.json(
        await caught(() =>
          this.search(
            model,
            url.searchParams.get('q') ?? '',
            Number(url.searchParams.get('k') ?? 5),
          ),
        ),
      );
    return new Response('not found', { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const model = url.searchParams.get('model') ?? '';
    switch (url.pathname) {
      case '/embed':
        return Response.json(
          await caught(async () =>
            env.AI.run(model, (await request.json()) as unknown),
          ),
        );
      case '/models':
        return Response.json(
          (await env.AI.models({ task: 'Text Embeddings' })).map(
            (row) => row.name,
          ),
        );
      case '/bench': {
        // One query, and a batch of 64 passages, through the binding: what a caller waits.
        const { query, passages } = (await request.json()) as {
          query: string;
          passages: string[];
        };
        await env.AI.run(model, { text: query });
        return Response.json({
          query: await timed(200, () => env.AI.run(model, { text: query })),
          batch: await timed(50, () => env.AI.run(model, { text: passages })),
        });
      }
      case '/ingest':
      case '/search':
        return await env.LIBRARY.get(
          env.LIBRARY.idFromName(url.searchParams.get('library') ?? 'docs'),
        ).fetch(request);
    }
    return new Response('not found', { status: 404 });
  },
};
