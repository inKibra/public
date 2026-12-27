// Text embeddings on `env.AI`, against Workers AI's contract for them:
// Cloudflare's published input and output schemas for its bge models
// (drills/fixtures/ai/schemas, from developers.cloudflare.com/workers-ai/
// models/bge-*/) and its recorded `models()` row for one
// (drills/fixtures/ai/cloudflare.json).
//
// The node's own models (`@inkibra/encoders/…`) are embedded by the real
// helper (`cell-embedd`, built by `bun run build` in ../embed), through a
// node's capabilities helper as an app reaches it. Cloudflare's models go
// to its REST API (a stand-in here) and Bedrock's to AWS (a stand-in).

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Validator } from '@cfworker/json-schema';
import type { Server } from 'bun';
import { netConnect } from '../outbound-websocket';
import { capabilitiesServer } from '../capabilities/handler';
import { capabilitiesProblems } from '../capabilities/spec';
import { installWorkersGlobals } from '../websockets';
import { aiBinding, type AiSpec, type CellAi } from './binding';
import { nodeAiBackend } from './node';
import {
  embeddingTexts,
  MAX_TEXT_CHARACTERS,
  MAX_TEXTS,
} from './embedding-input';
import { ENCODERS_PREFIX, helperEmbedder } from './providers/encoders';
import { AI_TASKS } from './tasks';

installWorkersGlobals();

const BINARY = join(import.meta.dir, '../../target/lab/cell-embedd');
if (!existsSync(BINARY))
  throw new Error(
    `${BINARY} is missing: bun run build in packages/inkibra-cell/embed`,
  );
// (As the node gives it to its capabilities helper.)
process.env.CELL_EMBED_BIN = BINARY;

const FIXTURES = join(import.meta.dir, '../../drills/fixtures/ai');
const published = (model: string, kind: string) =>
  JSON.parse(
    readFileSync(join(FIXTURES, 'schemas', `${model}.${kind}.json`), 'utf8'),
  ) as Record<string, unknown>;
const recorded = JSON.parse(
  readFileSync(join(FIXTURES, 'cloudflare.json'), 'utf8'),
) as { modelsPage: { value: Record<string, unknown>[] } };
const BGE = ['bge-small-en-v1.5', 'bge-base-en-v1.5', 'bge-large-en-v1.5'];
/** Whether Cloudflare's published schema of a kind accepts a value, for each bge model. */
const accepted = (kind: string, value: unknown): boolean[] =>
  BGE.map(
    (model) =>
      new Validator(
        { type: 'object', ...published(model, kind) },
        '2020-12',
        false,
      ).validate(value).valid,
  );

const BEKKO = `${ENCODERS_PREFIX}bekko-static-v1-slim-32k-256`;
const POTION = `${ENCODERS_PREFIX}potion-retrieval-32m`;

const servers: Server<unknown>[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

/** `env.AI` as an app has it: through a node's capabilities helper, which runs the catalog. */
function onNode(spec: AiSpec, values: Record<string, string> = {}): CellAi {
  const served = capabilitiesServer(
    { ai: spec, values },
    { send: (input, init) => fetch(input, init), connect: netConnect },
  );
  const node = Bun.serve({
    port: 0,
    fetch: served.fetch,
    websocket: served.websocket,
  });
  servers.push(node as Server<unknown>);
  return aiBinding(
    nodeAiBackend({
      fetch: (request) => {
        const url = new URL(request.url);
        return fetch(
          new Request(
            new URL(`${url.pathname}${url.search}`, node.url),
            request,
          ),
        );
      },
      connect: (_address, options) =>
        netConnect(`127.0.0.1:${node.port}`, options),
    }),
  );
}

type Embedding = { shape: number[]; data: number[][]; pooling: string };
const dot = (a: number[], b: number[]) =>
  a.reduce((sum, x, n) => sum + x * (b[n] ?? 0), 0);
/** The shape of a value: its keys and the kinds of its leaves. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length === 0 ? [] : [shape(value[0])];
  if (value === null) return 'null';
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, shape(item)]),
    );
  return typeof value;
}
async function refused(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (error) {
    return {
      class: (error as Error).constructor.name,
      name: (error as Error).name,
      message: (error as Error).message,
    };
  }
  throw new Error('it did not throw');
}

const local = () => onNode({ providers: { local: { kind: 'encoders' } } });

describe('the node’s embedding models answer as Workers AI’s text embeddings do', () => {
  test('one text: { shape: [1, 256], data, pooling } and nothing else, valid by Cloudflare’s output schema', async () => {
    const answer = (await local().run(BEKKO, {
      text: 'a cell restored from a checkpoint',
    })) as Embedding;
    expect(Object.keys(answer).sort()).toEqual(['data', 'pooling', 'shape']);
    expect(answer.shape).toEqual([1, 256]);
    expect(answer.pooling).toBe('mean');
    expect(answer.data.length).toBe(1);
    expect(answer.data[0]?.length).toBe(256);
    expect(accepted('sync-output', answer)).toEqual([true, true, true]);
    expect(accepted('batch-output', answer)).toEqual([true, true, true]);
  });

  test('an array: a vector per text, in order, unit length, the same text the same vector', async () => {
    const texts = [
      'How do I restore a database from a backup?',
      'Recovering a database from its last snapshot',
      'A recipe for lemon cake with almonds',
      'How do I restore a database from a backup?',
    ];
    for (const [model, dimensions] of [
      [BEKKO, 256],
      [POTION, 512],
    ] as const) {
      const answer = (await local().run(model, { text: texts })) as Embedding;
      expect(answer.shape).toEqual([4, dimensions]);
      expect(accepted('sync-output', answer)).toEqual([true, true, true]);
      const [question, related, unrelated, again] = answer.data as [
        number[],
        number[],
        number[],
        number[],
      ];
      for (const vector of answer.data) {
        expect(vector.length).toBe(dimensions);
        expect(dot(vector, vector)).toBeCloseTo(1, 4);
      }
      expect(again).toEqual(question);
      expect(dot(question, related)).toBeGreaterThan(
        dot(question, unrelated) + 0.1,
      );
      // (The same text alone is the same vector: a query matches what was indexed in a batch.)
      const alone = (await local().run(model, { text: texts[0] })) as Embedding;
      expect(alone.data[0]).toEqual(question);
    }
  });

  test('{ requests }: each request’s texts in order, one answer, as the published batch schema has it', async () => {
    const inputs = {
      requests: [
        { text: 'first' },
        { text: ['second', 'third'], pooling: 'mean' },
      ],
    };
    expect(accepted('batch-input', inputs)).toEqual([true, true, true]);
    const batch = (await local().run(BEKKO, inputs)) as Embedding;
    expect(batch.shape).toEqual([3, 256]);
    expect(accepted('batch-output', batch)).toEqual([true, true, true]);
    const each = (await local().run(BEKKO, {
      text: ['first', 'second', 'third'],
    })) as Embedding;
    expect(batch.data).toEqual(each.data);
  });

  test('returnRawResponse is the JSON response', async () => {
    const response = (await local().run(
      BEKKO,
      { text: 'raw' },
      { returnRawResponse: true },
    )) as Response;
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(((await response.json()) as Embedding).shape).toEqual([1, 256]);
  });

  test('an input is accepted exactly when Cloudflare’s input schema accepts it', () => {
    const cases: unknown[] = [
      { text: 'one' },
      { text: ['one', 'two'] },
      { text: 'one', pooling: 'mean' },
      { text: Array.from({ length: MAX_TEXTS }, () => 'x') },
      {},
      { text: '' },
      { text: ['one', ''] },
      { text: 7 },
      { text: ['one', 7] },
      { text: Array.from({ length: MAX_TEXTS + 1 }, () => 'x') },
      { text: 'one', pooling: 'max' },
    ];
    // Two things Cloudflare's schema lets through and a node refuses: no
    // texts at all, and a text or a batch of any size.
    const refusedHere = (inputs: Record<string, unknown>) => {
      try {
        embeddingTexts(inputs);
      } catch (error) {
        return (error as Error).message;
      }
      return 'accepted';
    };
    expect(accepted('sync-input', { text: [] })[1]).toBe(true);
    expect(refusedHere({ text: [] })).toBe("5006: Error: '/text' has no items");
    expect(
      refusedHere({ text: 'x'.repeat(MAX_TEXT_CHARACTERS + 1) }),
    ).toStartWith("5006: Error: '/text' is 32769 characters");
    expect(refusedHere({ requests: [] })).toStartWith('5006: Error: ');
    expect(
      refusedHere({
        requests: Array.from({ length: MAX_TEXTS + 1 }, () => ({ text: 'x' })),
      }),
    ).toBe("5006: Error: '/requests' has 101 items, more than the 100 allowed");
    expect(
      refusedHere({
        requests: [
          { text: Array.from({ length: 60 }, () => 'x') },
          { text: Array.from({ length: 60 }, () => 'x') },
        ],
      }),
    ).toBe("5006: Error: '/requests' asks for more than 100 texts in all");
    for (const inputs of cases) {
      let ours = true;
      try {
        embeddingTexts(inputs as Record<string, unknown>);
      } catch {
        ours = false;
      }
      expect({ inputs, accepted: ours }).toEqual({
        inputs,
        accepted: accepted('sync-input', inputs)[1] ?? false,
      });
    }
    // The one difference: Cloudflare's bge takes `cls` pooling, a static model cannot.
    expect(accepted('sync-input', { text: 'one', pooling: 'cls' })[1]).toBe(
      true,
    );
  });

  test('a refused input is Workers AI’s schema error, and `cls` pooling says why', async () => {
    expect(await refused(() => local().run(BEKKO, {}))).toEqual({
      class: 'InferenceUpstreamError',
      name: 'AiError',
      message: "5006: Error: required properties at '/' are 'text'",
    });
    const cls = await refused(() =>
      local().run(BEKKO, { text: 'one', pooling: 'cls' }),
    );
    expect(cls.name).toBe('AiError');
    expect(cls.message).toStartWith('5006: Error: ');
    expect(cls.message).toContain('pools by mean only');
  });

  test('an id the helper has not compiled in, or a fleet without the provider, is Workers AI’s 5007', async () => {
    const missing = `${ENCODERS_PREFIX}no-such-model`;
    expect(await refused(() => local().run(missing, { text: 'a' }))).toEqual({
      class: 'InferenceUpstreamError',
      name: 'AiError',
      message: `5007: No such model ${missing} or task`,
    });
    // A fleet with Cloudflare alone never sends a local id there: its vectors could not come from Cloudflare.
    const calls: string[] = [];
    const cloudflare = Bun.serve({
      port: 0,
      fetch(request) {
        calls.push(new URL(request.url).pathname);
        return Response.json({ success: true, result: {} });
      },
    });
    servers.push(cloudflare as Server<unknown>);
    const ai = onNode(
      {
        providers: {
          cloudflare: {
            kind: 'cloudflare',
            accountId: 'acct',
            token: 'CF_AI_TOKEN',
            baseUrl: `${cloudflare.url}client/v4`,
          },
        },
      },
      { CF_AI_TOKEN: 'cf-token' },
    );
    expect((await refused(() => ai.run(BEKKO, { text: 'a' }))).message).toBe(
      `5007: No such model ${BEKKO} or task`,
    );
    expect(calls).toEqual([]);
  });

  test('models() lists them as Text Embeddings, in the shape of Cloudflare’s row for bge', async () => {
    const rows = await local().models({ task: 'Text Embeddings' });
    expect(rows.map((row) => row.name)).toEqual([BEKKO, POTION]);
    const theirs = recorded.modelsPage.value.find(
      (row) => row.name === '@cf/baai/bge-base-en-v1.5',
    );
    for (const row of rows) {
      expect(row.task).toEqual(theirs?.task as typeof row.task);
      expect(row.task.id).toBe(AI_TASKS['Text Embeddings'].id);
      // (A Cell row has no `created_at`, as every row the catalog adds.)
      const { created_at: _created, ...cloudflareRow } = theirs ?? {};
      expect(shape({ ...row, properties: [] })).toEqual(
        shape({ ...cloudflareRow, properties: [] }),
      );
      for (const property of row.properties)
        expect(Object.keys(property).sort()).toEqual(['property_id', 'value']);
    }
    const properties = Object.fromEntries(
      (rows[0]?.properties ?? []).map((p) => [p.property_id, p.value]),
    );
    expect(properties).toEqual({
      provider: 'encoders',
      dimensions: '256',
      source: 'flowercomputers/bekko-static-v1-slim-32k',
      revision: 'c4ce4db02b1e50d858745b40cb80da627e26ee4c',
      quantization: 'u8',
      license: 'MIT',
    });
    expect((await local().models({ search: 'potion' })).length).toBe(1);
    expect((await local().models({ author: 'encoders' })).length).toBe(2);
    expect((await local().models({ task: 'Text Generation' })).length).toBe(0);
  });

  test('a fleet may not serve another model’s id from the node’s models', () => {
    const problems = capabilitiesProblems({
      ai: {
        providers: { local: { kind: 'encoders' } },
        models: {
          '@cf/baai/bge-base-en-v1.5': {
            provider: 'local',
            task: 'Text Embeddings',
            model: BEKKO,
          },
        },
      },
    });
    // (Both wrong: the id is another model's, and it names a model that is not itself.)
    expect(problems.length).toBe(2);
    expect(problems[0]).toContain('not interchangeable');
    expect(
      capabilitiesProblems({
        ai: { providers: { local: { kind: 'encoders' } } },
      }),
    ).toEqual([]);
    // An id of the node's cannot be pointed at another of its models, or served elsewhere.
    const swapped = capabilitiesProblems({
      ai: {
        providers: {
          local: { kind: 'encoders' },
          aws: {
            kind: 'aws',
            region: 'us-east-1',
            accessKeyId: 'AWS_KEY',
            secretAccessKey: 'AWS_SECRET',
          },
        },
        models: {
          [BEKKO]: {
            provider: 'local',
            task: 'Text Embeddings',
            model: POTION,
          },
          [POTION]: { provider: 'aws', task: 'Text Embeddings' },
        },
      },
    });
    expect(swapped).toHaveLength(2);
    expect(swapped[0]).toContain('is its own model');
    expect(swapped[1]).toContain('another provider cannot serve one');
  });
});

describe('Cloudflare’s embedding models beside the node’s', () => {
  // (Workers AI's answer for bge, by its published output schema; a recorded one needs a token: drills/ai-record.ts.)
  const bge: Embedding = {
    shape: [2, 768],
    data: [
      Array.from({ length: 768 }, (_, n) => (n === 0 ? 1 : 0)),
      Array.from({ length: 768 }, (_, n) => (n === 1 ? 1 : 0)),
    ],
    pooling: 'cls',
  };
  const seen: { path: string; body: unknown }[] = [];
  const cloudflare = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      seen.push({ path, body: await request.json() });
      return path.endsWith('/ai/run/@cf/baai/bge-base-en-v1.5')
        ? Response.json({ success: true, result: bge, errors: [] })
        : Response.json(
            {
              success: false,
              errors: [{ code: 5007, message: 'No such model' }],
            },
            { status: 400 },
          );
    },
  });
  servers.push(cloudflare as Server<unknown>);
  const both = () =>
    onNode(
      {
        providers: {
          cloudflare: {
            kind: 'cloudflare',
            accountId: 'acct',
            token: 'CF_AI_TOKEN',
            baseUrl: `${cloudflare.url}client/v4`,
          },
          local: { kind: 'encoders' },
        },
      },
      { CF_AI_TOKEN: 'cf-token' },
    );

  test('a Workers AI id goes to Cloudflare’s REST API with the inputs as given, and its answer comes back as it is', async () => {
    const inputs = { text: ['one', 'two'], pooling: 'cls' };
    expect(accepted('sync-output', bge)).toEqual([true, true, true]);
    const answer = await both().run('@cf/baai/bge-base-en-v1.5', inputs);
    expect(answer).toEqual(bge);
    expect(seen.at(-1)).toEqual({
      path: '/client/v4/accounts/acct/ai/run/@cf/baai/bge-base-en-v1.5',
      body: inputs,
    });
  });

  test('the node’s ids stay on the node; the two answer the same shape with their own dimensions', async () => {
    const before = seen.length;
    const ours = (await both().run(BEKKO, {
      text: ['one', 'two'],
    })) as Embedding;
    expect(seen.length).toBe(before);
    expect(shape(ours)).toEqual(shape(bge));
    expect(ours.shape).toEqual([2, 256]);
  });
});

describe('Bedrock’s embedding models answer in the same shape', () => {
  const calls: {
    path: string;
    body: Record<string, unknown>;
    signed: boolean;
  }[] = [];
  /** A vector that says which text it is for: its length in the first place. */
  const vector = (text: string, dimensions: number) =>
    Array.from({ length: dimensions }, (_, n) => (n === 0 ? text.length : 0));
  const aws = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      const body = (await request.json()) as Record<string, unknown>;
      calls.push({
        path,
        body,
        signed: (request.headers.get('authorization') ?? '').startsWith(
          'AWS4-HMAC-SHA256 Credential=AKIA/',
        ),
      });
      if (path === '/model/amazon.titan-embed-text-v2:0/invoke')
        return Response.json({
          embedding: vector(
            String(body.inputText),
            typeof body.dimensions === 'number' ? body.dimensions : 1024,
          ),
          inputTextTokenCount: 3,
        });
      if (path === '/model/amazon.titan-embed-text-v1/invoke')
        // (V1 refuses the settings V2 takes, as Bedrock does.)
        return 'normalize' in body || 'dimensions' in body
          ? Response.json(
              { message: 'Malformed input request: extraneous key' },
              { status: 400 },
            )
          : Response.json({ embedding: vector(String(body.inputText), 1536) });
      if (path === '/model/cohere.embed-v4:0/invoke')
        return Response.json(
          body.texts instanceof Array && body.texts[0] === 'no floats'
            ? { embeddings: { int8: [[1]] } }
            : {
                embeddings: {
                  float: (body.texts as string[]).map((text) =>
                    vector(text, 1536),
                  ),
                },
              },
        );
      if (
        path === '/model/cohere.embed-english-v3/invoke' &&
        (body.texts as string[]).length > 96
      )
        return Response.json({ message: 'texts: at most 96' }, { status: 400 });
      if (path === '/model/cohere.embed-english-v3/invoke')
        return Response.json({
          id: 'x',
          response_type: 'embeddings_floats',
          texts: body.texts,
          embeddings: (body.texts as string[]).map((text) =>
            vector(text, 1024),
          ),
        });
      return Response.json({ message: 'no such model' }, { status: 404 });
    },
  });
  servers.push(aws as Server<unknown>);
  const bedrock = () =>
    onNode(
      {
        providers: {
          aws: {
            kind: 'aws',
            region: 'us-east-1',
            accessKeyId: 'AWS_KEY',
            secretAccessKey: 'AWS_SECRET',
            endpoints: { 'bedrock-runtime': aws.url.href },
          },
        },
        models: {
          'amazon.titan-embed-text-v2:0': {
            provider: 'aws',
            task: 'Text Embeddings',
          },
          'amazon.titan-embed-text-v1': {
            provider: 'aws',
            task: 'Text Embeddings',
          },
          'cohere.embed-v4:0': { provider: 'aws', task: 'Text Embeddings' },
          'example/embed-english': {
            provider: 'aws',
            task: 'Text Embeddings',
            model: 'cohere.embed-english-v3',
          },
        },
      },
      { AWS_KEY: 'AKIA', AWS_SECRET: 'secret' },
    );

  test('Titan: a signed call per text, in order, with `dimensions` passed on', async () => {
    const texts = Array.from({ length: 11 }, (_, n) => 'x'.repeat(n + 1));
    const answer = (await bedrock().run('amazon.titan-embed-text-v2:0', {
      text: texts,
      dimensions: 256,
    })) as Embedding;
    expect(Object.keys(answer).sort()).toEqual(['data', 'pooling', 'shape']);
    expect(answer.shape).toEqual([11, 256]);
    expect(answer.pooling).toBe('mean');
    expect(answer.data.map((row) => row[0])).toEqual(
      texts.map((text) => text.length),
    );
    expect(accepted('sync-output', answer)).toEqual([true, true, true]);
    const made = calls.slice(-11);
    expect(made.every((call) => call.signed)).toBe(true);
    expect(made[0]?.body).toEqual({
      inputText: 'x',
      normalize: true,
      dimensions: 256,
    });
  });

  test('Cohere: one call for the batch, `search_document` unless the run says otherwise', async () => {
    const before = calls.length;
    const answer = (await bedrock().run('example/embed-english', {
      requests: [{ text: 'ab' }, { text: ['abc', 'abcd'] }],
    })) as Embedding;
    expect(answer.shape).toEqual([3, 1024]);
    expect(answer.data.map((row) => row[0])).toEqual([2, 3, 4]);
    expect(accepted('batch-output', answer)).toEqual([true, true, true]);
    expect(calls.slice(before).map((call) => call.body)).toEqual([
      { texts: ['ab', 'abc', 'abcd'], input_type: 'search_document' },
    ]);
    await bedrock().run('example/embed-english', {
      text: 'a question',
      input_type: 'search_query',
    });
    expect(calls.at(-1)?.body.input_type).toBe('search_query');
  });

  test('Titan V1 is sent the text alone; Cohere is asked 96 texts at a time; v4’s { float } answer is read, and an answer without floats is an upstream error', async () => {
    const v1 = (await bedrock().run('amazon.titan-embed-text-v1', {
      text: 'abc',
      dimensions: 256,
    })) as Embedding;
    expect(v1.shape).toEqual([1, 1536]);
    expect(calls.at(-1)?.body).toEqual({ inputText: 'abc' });

    const before = calls.length;
    const hundred = Array.from({ length: 100 }, (_, n) => 'x'.repeat(n + 1));
    const batched = (await bedrock().run('example/embed-english', {
      text: hundred,
    })) as Embedding;
    expect(batched.shape).toEqual([100, 1024]);
    expect(batched.data.map((row) => row[0])).toEqual(
      hundred.map((text) => text.length),
    );
    expect(
      calls.slice(before).map((call) => (call.body.texts as string[]).length),
    ).toEqual([96, 4]);

    for (const [count, batches] of [
      [96, [96]],
      [97, [96, 1]],
    ] as const) {
      const from = calls.length;
      const answer = (await bedrock().run('example/embed-english', {
        text: hundred.slice(0, count),
      })) as Embedding;
      expect(answer.shape).toEqual([count, 1024]);
      expect(
        calls.slice(from).map((call) => (call.body.texts as string[]).length),
      ).toEqual([...batches]);
    }

    const v4 = (await bedrock().run('cohere.embed-v4:0', {
      text: ['ab', 'abc'],
    })) as Embedding;
    expect(v4.shape).toEqual([2, 1536]);
    expect(v4.data.map((row) => row[0])).toEqual([2, 3]);
    expect(
      await refused(() =>
        bedrock().run('cohere.embed-v4:0', { text: 'no floats' }),
      ),
    ).toMatchObject({
      class: 'InferenceUpstreamError',
      message:
        '3043: AWS bedrock-runtime answered 200: cohere.embed-v4:0 answered no float embeddings',
    });
  });

  test('a node without the embeddings helper still lists the other providers’ models', async () => {
    const kept = process.env.CELL_EMBED_BIN;
    process.env.CELL_EMBED_BIN = '';
    try {
      expect((await bedrock().models()).map((row) => row.name)).toContain(
        'example/embed-english',
      );
      const ai = onNode({
        providers: { local: { kind: 'encoders' } },
        models: {
          'example/embed-english': {
            provider: 'local',
            task: 'Text Embeddings',
          },
        },
      });
      // (Its own rows are still listed; the helper's models are not.)
      expect((await ai.models()).map((row) => row.name)).toEqual([
        'example/embed-english',
      ]);
    } finally {
      process.env.CELL_EMBED_BIN = kept;
    }
  });

  test('with Cloudflare’s catalog, the fleet’s own models are listed once, before its first page', async () => {
    const pages: string[] = [];
    const cloudflare = Bun.serve({
      port: 0,
      fetch(request) {
        const page = new URL(request.url).searchParams.get('page') ?? '1';
        pages.push(page);
        return Response.json({
          success: true,
          result: [{ name: `@cf/their/model-${page}` }],
        });
      },
    });
    servers.push(cloudflare as Server<unknown>);
    const ai = onNode(
      {
        providers: {
          local: { kind: 'encoders' },
          cloudflare: {
            kind: 'cloudflare',
            accountId: 'acct',
            token: 'CF_AI_TOKEN',
            baseUrl: `${cloudflare.url}client/v4`,
          },
        },
      },
      { CF_AI_TOKEN: 'cf-token' },
    );
    const names = async (page?: number) =>
      (await ai.models(page === undefined ? {} : { page, per_page: 1 })).map(
        (row) => row.name,
      );
    expect(await names()).toEqual([BEKKO, POTION, '@cf/their/model-1']);
    expect(await names(1)).toEqual([BEKKO, POTION, '@cf/their/model-1']);
    expect(await names(2)).toEqual(['@cf/their/model-2']);
  });

  test('a refused input never reaches AWS; they are listed as Text Embeddings', async () => {
    const before = calls.length;
    expect(
      (await refused(() => bedrock().run('example/embed-english', {}))).message,
    ).toBe("5006: Error: required properties at '/' are 'text'");
    expect(calls.length).toBe(before);
    expect(
      (await bedrock().models({ task: 'Text Embeddings' })).map(
        (row) => row.name,
      ),
    ).toEqual([
      'amazon.titan-embed-text-v2:0',
      'amazon.titan-embed-text-v1',
      'cohere.embed-v4:0',
      'example/embed-english',
    ]);
  });
});

describe('the helper’s pipe', () => {
  const stuck = (script: string) => {
    const path = join(tmpdir(), `cell-embedd-stand-in-${crypto.randomUUID()}`);
    writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return path;
  };

  test('a line that is not an answer fails the request and the helper is replaced, not waited on', async () => {
    let binary = stuck('read line; echo "not an answer"; sleep 30');
    const embedder = helperEmbedder(() => binary);
    expect(
      (await refused(() => embedder.embed('any', ['a']))).message,
    ).toContain('answered a line that is not an answer');
    // The next request starts the real helper.
    binary = BINARY;
    const answer = JSON.parse(
      await embedder.embed('bekko-static-v1-slim-32k-256', ['a']),
    ) as Embedding;
    expect(answer.shape).toEqual([1, 256]);
  });

  test('an aborted request rejects at once, and a helper that has gone is one error, not a hang', async () => {
    const embedder = helperEmbedder(() => stuck('sleep 30'));
    const controller = new AbortController();
    const waited = refused(() =>
      embedder.embed('any', ['a'], controller.signal),
    );
    controller.abort(new Error('the script ended'));
    expect((await waited).message).toBe('the script ended');
    const left = helperEmbedder(() => stuck('exit 0'));
    expect((await refused(() => left.embed('any', ['a']))).message).toContain(
      "the node's embeddings helper",
    );
  });
});
