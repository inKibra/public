// `env.AI` on Cell against what Cloudflare's binding answers
// (drills/fixtures/ai/cloudflare.json, recorded by drills/ai-record.ts):
// each provider, behind a stand-in for its API, must answer each task
// GitSpace uses in the shape Workers AI does.

import { canonicalPath } from './aws';
import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import {
  asksForWebSocket,
  netConnect,
  upgradeFetch,
} from '../outbound-websocket';
import { decodeEvent, encodeEvent, signHeaders } from './aws';
import { aiBinding, type AiSpec, type CellAi } from './binding';
import { aiCatalog } from './catalog';
import { nodeAiBackend } from './node';
import { capabilitiesServer } from '../capabilities/handler';
import { InferenceUpstreamError } from './errors';
import { installWorkersGlobals } from '../websockets';

// A Worker's globals, as on Cell (a `Response` that keeps a form's content type).
installWorkersGlobals();

const FIXTURES = join(import.meta.dir, '../../drills/fixtures/ai');
const recorded = JSON.parse(
  readFileSync(join(FIXTURES, 'cloudflare.json'), 'utf8'),
) as Record<string, any>;
const speech = readFileSync(join(FIXTURES, 'speech.mp3'));
const ACCOUNT = 'acct';

/** A fetch that opens a WebSocket for `Upgrade: websocket`, as a cell's does. */
const send = (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const request = new Request(input, init);
  return asksForWebSocket(request)
    ? upgradeFetch(netConnect, request)
    : fetch(request);
};

const servers: Server<unknown>[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

/**
 * `env.AI` as an app has it: every call through a node's capabilities
 * helper (served here as the node serves it), which runs the catalog with
 * the values the node gave it. The app holds none of them.
 */
function onNode(spec: AiSpec, values: Record<string, string>): CellAi {
  const served = capabilitiesServer(
    { ai: spec, values },
    { send, connect: netConnect },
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

/** The shape of a value: its keys and the kinds of its leaves, so a provider's answer compares with Cloudflare's. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length === 0 ? [] : [shape(value[0])];
  if (value === null) return 'null';
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, shape(item)]),
    );
  return typeof value;
}
const keys = (value: unknown) => Object.keys(value as object).sort();

async function thrown(
  work: () => Promise<unknown>,
): Promise<{ class: string; name: string; message: string }> {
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

// ---- Cloudflare's REST API, as a stand-in replaying the recorded answers -------

const seen: { path: string; auth: string | null; type: string | null }[] = [];
const cloudflareRest = Bun.serve<{ nova: true }>({
  port: 0,
  async fetch(request, server) {
    const url = new URL(request.url);
    seen.push({
      path: url.pathname,
      auth: request.headers.get('authorization'),
      type: request.headers.get('content-type'),
    });
    if (request.headers.get('authorization') !== 'Bearer cf-token')
      return Response.json(
        {
          success: false,
          errors: [{ code: 10000, message: 'Authentication error' }],
        },
        { status: 401 },
      );
    const prefix = `/client/v4/accounts/${ACCOUNT}/ai/`;
    const path = url.pathname.slice(prefix.length);
    const envelope = (result: unknown) =>
      Response.json({ success: true, result, errors: [], messages: [] });
    if (
      path === 'run/@cf/deepgram/nova-3' &&
      server.upgrade(request, { data: { nova: true } })
    )
      return undefined;
    if (path === 'run/@cf/deepgram/aura-2-en')
      return new Response(speech, {
        headers: { 'content-type': 'audio/mpeg' },
      });
    if (path === 'run/@cf/openai/whisper-large-v3-turbo') {
      const body = (await request.json()) as { audio?: string };
      return body.audio === speech.toString('base64')
        ? envelope(recorded.whisperRaw.value.response.json)
        : Response.json(
            { success: false, errors: [{ code: 8006, message: 'bad audio' }] },
            { status: 400 },
          );
    }
    if (path === 'run/@cf/black-forest-labs/flux-2-klein-4b') {
      const form = await request.formData();
      return form.get('prompt') === 'a blue circle on white'
        ? envelope({ image: '/9j/4AAQSkZJRg==' })
        : new Response('no prompt', { status: 400 });
    }
    if (path === 'run/@cf/cloudflare/clef-flash')
      return envelope(recorded.clefFlash.value);
    if (path === 'run/typesafe/jev') return envelope(recorded.jevBare.value);
    if (path === 'run/@cf/meta/llama-3.3-70b-instruct-fp8-fast') {
      const body = (await request.json()) as { stream?: boolean };
      if (body.stream)
        return new Response(recorded.textStream.value.stream.text, {
          headers: { 'content-type': 'text/event-stream' },
        });
      return envelope(recorded.textGeneration.value);
    }
    if (path.startsWith('run/'))
      return Response.json(
        {
          success: false,
          errors: [
            { code: 5007, message: `No such model ${path.slice(4)} or task` },
          ],
          messages: [],
        },
        { status: 400 },
      );
    if (path === 'models/search')
      return envelope(
        url.searchParams.get('task') === 'Text-to-Speech'
          ? recorded.modelsTts.value
          : recorded.modelsSearch.value,
      );
    if (path === 'tomarkdown') {
      const form = await request.formData();
      const file = form.get('files') as File;
      return envelope([
        { ...recorded.toMarkdownHtml.value[0], name: file.name },
      ]);
    }
    if (path === 'tomarkdown/supported')
      return envelope(recorded.toMarkdownSupported.value);
    if (path === 'websearch/') {
      const body = (await request.json()) as {
        options: { gateway: { id: string } };
      };
      if (body.options.gateway.id !== 'default')
        return Response.json(recorded.websearchBadGateway.value.response.json, {
          status: 400,
        });
      return Response.json(recorded.websearch.value.response.json);
    }
    return new Response('not found', { status: 404 });
  },
  websocket: {
    message(socket: ServerWebSocket<{ nova: true }>, message) {
      // Nova-3 answers once the stream closes, with what it heard.
      if (
        typeof message === 'string' &&
        JSON.parse(message).type === 'CloseStream'
      ) {
        for (const answer of recorded.novaStream.value.messages)
          socket.send(JSON.stringify(answer));
        socket.close(1000, '');
      }
    },
  },
});
servers.push(cloudflareRest as Server<unknown>);

const cloudflareSpec: AiSpec = {
  providers: {
    cloudflare: {
      kind: 'cloudflare',
      accountId: ACCOUNT,
      token: 'CF_AI_TOKEN',
      baseUrl: `${cloudflareRest.url.href}client/v4`,
    },
  },
};
const cloudflareAi = () => onNode(cloudflareSpec, { CF_AI_TOKEN: 'cf-token' });

describe('the Cloudflare provider (Workers AI over REST)', () => {
  test('Aura-2 with returnRawResponse is the audio response; without it a ReadableStream', async () => {
    const raw = (await cloudflareAi().run(
      '@cf/deepgram/aura-2-en',
      { text: 'Hello', speaker: 'luna', encoding: 'mp3' },
      { returnRawResponse: true },
    )) as Response;
    expect(raw.status).toBe(recorded.aura.value.response.status);
    expect(raw.headers.get('content-type')).toBe(
      recorded.aura.value.response.headers['content-type'],
    );
    expect(
      Buffer.from(await raw.arrayBuffer())
        .subarray(0, 4)
        .toString('hex'),
    ).toBe(recorded.aura.value.response.head.slice(0, 8));
    const plain = await cloudflareAi().run('@cf/deepgram/aura-2-en', {
      text: 'Hello',
      speaker: 'luna',
      encoding: 'mp3',
    });
    expect(plain).toBeInstanceOf(ReadableStream);
    expect('stream' in recorded.auraPlain.value).toBe(true);
  });

  test('Whisper answers its result object; raw, the result as JSON', async () => {
    const result = await cloudflareAi().run(
      '@cf/openai/whisper-large-v3-turbo',
      { audio: speech.toString('base64') },
    );
    expect(shape(result)).toEqual(shape(recorded.whisper.value));
    expect((result as { text: string }).text).toBe(
      'The quick brown fox jumps over the lazy dog.',
    );
    const raw = (await cloudflareAi().run(
      '@cf/openai/whisper-large-v3-turbo',
      { audio: speech.toString('base64') },
      { returnRawResponse: true },
    )) as Response;
    expect(raw.headers.get('content-type')).toContain('application/json');
    expect(await raw.json()).toEqual(recorded.whisperRaw.value.response.json);
  });

  test('FLUX.2 takes its multipart body as given', async () => {
    const form = new FormData();
    form.append('prompt', 'a blue circle on white');
    const encoded = new Response(form);
    const result = await cloudflareAi().run(
      '@cf/black-forest-labs/flux-2-klein-4b',
      {
        multipart: {
          body: encoded.body,
          contentType: encoded.headers.get('content-type'),
        },
      },
    );
    expect(keys(result)).toEqual(keys(recorded.flux2.value));
    expect(seen.at(-1)?.type).toStartWith('multipart/form-data; boundary=');
  });

  test('decisions: Clef and Jev answer as recorded', async () => {
    expect(
      await cloudflareAi().run('@cf/cloudflare/clef-flash', {
        model: 'clef-flash',
        state: 's',
        questions: {},
      }),
    ).toEqual(recorded.clefFlash.value);
    expect(
      await cloudflareAi().run('typesafe/jev', { state: 's', questions: {} }),
    ).toEqual(recorded.jevBare.value);
  });

  test('text generation, whole and streamed', async () => {
    expect(
      shape(
        await cloudflareAi().run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
          messages: [],
        }),
      ),
    ).toEqual(shape(recorded.textGeneration.value));
    const stream = await cloudflareAi().run(
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      { messages: [], stream: true },
    );
    expect(await new Response(stream as ReadableStream).text()).toBe(
      recorded.textStream.value.stream.text,
    );
  });

  test('an unknown model fails as Workers AI fails it', async () => {
    expect(
      await thrown(() =>
        cloudflareAi().run('@cf/nobody/no-such-model', { prompt: 'x' }),
      ),
    ).toEqual({
      class: recorded.unknownModel.threw,
      name: recorded.unknownModel.name,
      message: recorded.unknownModel.message,
    });
  });

  test('Nova-3 over a WebSocket: the stream’s messages, as Workers AI relays them', async () => {
    const response = (await cloudflareAi().run(
      '@cf/deepgram/nova-3',
      { encoding: 'linear16', sample_rate: '16000', interim_results: 'true' },
      { websocket: true },
    )) as Response & { webSocket: WebSocket & { accept(): void } };
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    socket.accept();
    const messages: unknown[] = [];
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener('close', (event) =>
        resolve((event as CloseEvent).code),
      ),
    );
    socket.addEventListener('message', (event) =>
      messages.push(JSON.parse(String((event as MessageEvent).data))),
    );
    socket.send(new Uint8Array(3200));
    socket.send(JSON.stringify({ type: 'CloseStream' }));
    expect(await closed).toBe(recorded.novaStream.value.closed.code);
    expect(messages).toEqual(recorded.novaStream.value.messages);
    expect(seen.find((entry) => entry.path.endsWith('nova-3'))?.auth).toBe(
      'Bearer cf-token',
    );
  });

  test('models(), toMarkdown() and websearch() go to Cloudflare', async () => {
    expect(await cloudflareAi().models({ task: 'Text-to-Speech' })).toEqual(
      recorded.modelsTts.value,
    );
    const [converted] = await cloudflareAi().toMarkdown([
      {
        name: 'page.html',
        blob: new Blob(['<h1>x</h1>'], { type: 'text/html' }),
      },
    ]);
    expect(keys(converted)).toEqual(keys(recorded.toMarkdownHtml.value[0]));
    const single = await cloudflareAi().toMarkdown({
      name: 'page.html',
      blob: new Blob(['<h1>x</h1>'], { type: 'text/html' }),
    });
    expect(Array.isArray(single)).toBe(false);
    expect(await cloudflareAi().toMarkdown().supported()).toEqual(
      recorded.toMarkdownSupported.value,
    );
    const found = await cloudflareAi().websearch({
      gatewayId: 'default',
      query: 'Cloudflare Durable Objects',
      limit: 2,
    });
    expect(await found.json()).toEqual(recorded.websearch.value.response.json);
    const refused = await cloudflareAi().websearch({
      gatewayId: 'nope',
      query: 'x',
      limit: 1,
    });
    expect(refused.status).toBe(400);
  });

  test('the token is the node’s, read when called', async () => {
    const missing = onNode(cloudflareSpec, {});
    await expect(missing.run('@cf/cloudflare/clef-flash', {})).rejects.toThrow(
      'AI: this fleet has no value for CF_AI_TOKEN',
    );
  });
});

// ---- a fleet without Cloudflare: the catalog's own models ----------------------

/** AWS's APIs, as a stand-in: Bedrock, Polly, Textract, and Transcribe's stream. */
const awsSeen: {
  path: string;
  authorization: string | null;
  target: string | null;
}[] = [];
/** Each voice Polly was asked for. */
const pollyVoices: string[] = [];
const aws = Bun.serve<{ transcribe: true }>({
  port: 0,
  async fetch(request, server) {
    const url = new URL(request.url);
    awsSeen.push({
      path: url.pathname,
      authorization:
        request.headers.get('authorization') ??
        url.searchParams.get('X-Amz-Signature'),
      target: request.headers.get('x-amz-target'),
    });
    if (
      url.pathname === '/stream-transcription-websocket' &&
      server.upgrade(request, { data: { transcribe: true } })
    )
      return undefined;
    if (
      !request.headers
        .get('authorization')
        ?.startsWith('AWS4-HMAC-SHA256 Credential=AKID/')
    )
      return new Response('unsigned', { status: 403 });
    if (url.pathname.endsWith('/converse')) {
      const body = (await request.json()) as {
        messages: { content: { text: string }[] }[];
      };
      const asked = body.messages[0]?.content[0]?.text ?? '';
      const text = asked.includes('Questions:')
        ? '{"urgent": {"yes": 0.9, "no": 0.1}, "team": {"billing": 0.1, "technical": 0.8, "sales": 0.1}, "severity": {"0": 0, "1": 0.1, "2": 0.2, "3": 0.7}}'
        : 'cell';
      return Response.json({
        output: { message: { role: 'assistant', content: [{ text }] } },
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        stopReason: 'end_turn',
      });
    }
    if (url.pathname.endsWith('/converse-stream')) {
      const event = (type: string, payload: unknown) =>
        encodeEvent(
          {
            ':event-type': type,
            ':message-type': 'event',
            ':content-type': 'application/json',
          },
          new TextEncoder().encode(JSON.stringify(payload)),
        );
      return new Response(
        new Blob([
          event('contentBlockDelta', { delta: { text: 'ce' } }),
          event('contentBlockDelta', { delta: { text: 'll' } }),
          event('metadata', {
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          }),
        ]),
        {
          headers: { 'content-type': 'application/vnd.amazon.eventstream' },
        },
      );
    }
    if (url.pathname.endsWith('/invoke'))
      return Response.json({ images: ['/9j/4AAQSkZJRg=='] });
    if (url.pathname === '/v1/speech') {
      const body = (await request.json()) as {
        VoiceId: string;
        OutputFormat: string;
      };
      pollyVoices.push(body.VoiceId);
      return body.OutputFormat === 'mp3'
        ? new Response(speech, { headers: { 'content-type': 'audio/mpeg' } })
        : new Response('bad', { status: 400 });
    }
    if (request.headers.get('x-amz-target') === 'Textract.DetectDocumentText')
      return Response.json({
        DocumentMetadata: { Pages: 1 },
        Blocks: [
          { BlockType: 'PAGE', Page: 1 },
          { BlockType: 'LINE', Text: 'Cell converts this PDF.', Page: 1 },
        ],
      });
    return new Response('not found', { status: 404 });
  },
  websocket: {
    message(socket: ServerWebSocket<{ transcribe: true }>, message) {
      const event = decodeEvent(new Uint8Array(message as Buffer));
      const reply = (results: unknown[]) =>
        socket.send(
          encodeEvent(
            {
              ':event-type': 'TranscriptEvent',
              ':message-type': 'event',
              ':content-type': 'application/json',
            },
            new TextEncoder().encode(
              JSON.stringify({ Transcript: { Results: results } }),
            ),
          ),
        );
      if (event.payload.length > 0) {
        reply([
          {
            ResultId: 'r1',
            StartTime: 0,
            EndTime: 0.8,
            IsPartial: true,
            Alternatives: [
              {
                Transcript: 'The quick',
                Items: [
                  {
                    StartTime: 0.1,
                    EndTime: 0.4,
                    Content: 'The',
                    Type: 'pronunciation',
                    Confidence: 0.9,
                  },
                ],
              },
            ],
          },
        ]);
        return;
      }
      // The empty audio event ends the stream: what is final, then the close.
      reply([
        {
          ResultId: 'r1',
          StartTime: 0,
          EndTime: 2.6,
          IsPartial: false,
          Alternatives: [
            {
              Transcript: 'The quick brown fox.',
              Items: [
                {
                  StartTime: 0.1,
                  EndTime: 0.4,
                  Content: 'The',
                  Type: 'pronunciation',
                  Confidence: 0.9,
                },
              ],
            },
          ],
        },
      ]);
      socket.close(1000, '');
    },
  },
});
servers.push(aws as Server<unknown>);

const native = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/search') {
      if (request.headers.get('x-api-key') !== 'exa-key')
        return Response.json({ error: 'bad key' }, { status: 401 });
      const body = (await request.json()) as {
        query: string;
        numResults: number;
      };
      return Response.json({
        requestId: 'exa-1',
        results: [
          {
            url: 'https://developers.cloudflare.com/durable-objects/',
            title: 'Durable Objects',
            text: 'Overview',
            publishedDate: '2026-01-01',
          },
          { title: 'no url' },
        ].slice(0, body.numResults),
      });
    }
    if (url.pathname === '/v1/speak') {
      if (request.headers.get('authorization') !== 'Token dg-key')
        return new Response('no', { status: 401 });
      return url.searchParams.get('model') === 'aura-2-luna-en'
        ? new Response(speech, { headers: { 'content-type': 'audio/mpeg' } })
        : new Response('model', { status: 400 });
    }
    if (url.pathname === '/v1/systemone') {
      const body = (await request.json()) as { model: string };
      return Response.json({
        model: body.model === 'jev-latest' ? 'jev-1.13.0' : 'wrong',
        answers: recorded.jevBare.value.result.answers,
        usage: recorded.jevBare.value.result.usage,
      });
    }
    return new Response('not found', { status: 404 });
  },
});
servers.push(native as Server<unknown>);

const nativeSpec: AiSpec = {
  providers: {
    aws: {
      kind: 'aws',
      region: 'us-east-1',
      accessKeyId: 'AWS_KEY',
      secretAccessKey: 'AWS_SECRET',
      endpoints: {
        'bedrock-runtime': aws.url.href,
        polly: aws.url.href,
        textract: aws.url.href,
        transcribestreaming: aws.url.href,
      },
    },
    deepgram: { kind: 'deepgram', key: 'DG_KEY', baseUrl: native.url.href },
    exa: { kind: 'exa', key: 'EXA_KEY', baseUrl: native.url.href },
    typesafe: { kind: 'typesafe', key: 'TS_KEY', baseUrl: native.url.href },
  },
  models: {
    'amazon.nova-lite-v1:0': {
      provider: 'aws',
      task: 'Text Generation',
      description: 'Amazon Nova Lite',
    },
    'aws/decisions': {
      provider: 'aws',
      task: 'Text Classification',
      model: 'amazon.nova-lite-v1:0',
    },
    'amazon.nova-canvas-v1:0': { provider: 'aws', task: 'Text-to-Image' },
    'polly/generative': { provider: 'aws', task: 'Text-to-Speech' },
    'transcribe/streaming': {
      provider: 'aws',
      task: 'Automatic Speech Recognition',
    },
    '@cf/deepgram/aura-2-en': {
      provider: 'deepgram',
      task: 'Text-to-Speech',
      model: 'aura-2-en',
    },
    'typesafe/jev': { provider: 'typesafe', task: 'Text Classification' },
  },
  toMarkdown: 'aws',
  websearch: 'exa',
};
const nativeAi = () =>
  onNode(nativeSpec, {
    AWS_KEY: 'AKID',
    AWS_SECRET: 'secret',
    DG_KEY: 'dg-key',
    EXA_KEY: 'exa-key',
    TS_KEY: 'ts-key',
  });

describe('AWS request signing', () => {
  test('a path segment is signed encoded twice, as SigV4 asks of every service but S3 (Bedrock’s model ids)', () => {
    const url = new URL(
      `https://bedrock-runtime.us-east-1.amazonaws.com/model/${encodeURIComponent('amazon.nova-lite-v1:0')}/converse`,
    );
    expect(canonicalPath(url, 'bedrock')).toBe(
      '/model/amazon.nova-lite-v1%253A0/converse',
    );
    expect(canonicalPath(url, 's3')).toBe(url.pathname);
    expect(
      canonicalPath(
        new URL('https://polly.us-east-1.amazonaws.com/v1/speech'),
        'polly',
      ),
    ).toBe('/v1/speech');
  });
});

describe('native providers answer in Workers AI’s shapes', () => {
  test('models() lists only what the catalog offers, with Workers AI’s tasks', async () => {
    const all = await nativeAi().models();
    expect(all.map((model) => model.name).sort()).toEqual(
      Object.keys(nativeSpec.models!).sort(),
    );
    expect(shape(all[0])).toEqual({
      ...(shape(recorded.modelsTts.value[0]) as object),
      created_at: undefined,
      properties: [{ property_id: 'string', value: 'string' }],
    });
    const speakers = await nativeAi().models({ task: 'Text-to-Speech' });
    expect(speakers.map((model) => model.name).sort()).toEqual([
      '@cf/deepgram/aura-2-en',
      'polly/generative',
    ]);
    expect(speakers[0]?.task).toEqual(recorded.modelsTts.value[0].task);
    expect(
      (await nativeAi().models({ search: 'nothing like it' })).length,
    ).toBe(0);
    expect(
      (await nativeAi().models({ search: 'Nova Lite' })).map(
        (model) => model.name,
      ),
    ).toEqual(['amazon.nova-lite-v1:0']);
    expect((await nativeAi().models({ per_page: 2, page: 2 })).length).toBe(2);
  });

  test('a model the catalog lacks is Workers AI’s 5007, with no Cloudflare provider', async () => {
    expect(
      await thrown(() => nativeAi().run('@cf/nobody/no-such-model', {})),
    ).toEqual({
      class: recorded.unknownModel.threw,
      name: recorded.unknownModel.name,
      message: recorded.unknownModel.message,
    });
  });

  test('Bedrock text generation is a chat completion, whole and streamed', async () => {
    const answer = (await nativeAi().run('amazon.nova-lite-v1:0', {
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say cell' },
      ],
      max_tokens: 8,
    })) as Record<string, any>;
    expect(answer.choices[0].message.content).toBe('cell');
    for (const key of ['id', 'object', 'created', 'model', 'choices', 'usage'])
      expect(key in recorded.textGeneration.value && key in answer).toBe(true);
    expect(keys(answer.usage)).toEqual([
      'completion_tokens',
      'prompt_tokens',
      'total_tokens',
    ]);
    const stream = (await nativeAi().run('amazon.nova-lite-v1:0', {
      messages: [{ role: 'user', content: 'Say cell' }],
      stream: true,
    })) as ReadableStream;
    const text = await new Response(stream).text();
    const chunks = text
      .split('\n\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice(6)));
    expect(chunks.map((chunk) => chunk.response).join('')).toBe('cell');
    expect(text.trim().endsWith('data: [DONE]')).toBe(true);
    const cloudflareChunk = JSON.parse(
      recorded.textStream.value.stream.text.split('\n\n')[1].slice(6),
    );
    for (const key of [
      'id',
      'object',
      'created',
      'model',
      'choices',
      'response',
    ])
      expect(key in cloudflareChunk && key in chunks[0]).toBe(true);
    expect(
      awsSeen.some(
        (entry) => entry.path === '/model/amazon.nova-lite-v1%3A0/converse',
      ),
    ).toBe(true);
  });

  test('Bedrock decisions answer as Clef does', async () => {
    const questions = {
      urgent: { type: 'noul', instructions: 'Is this support request urgent?' },
      team: {
        type: 'choice',
        instructions: 'Which team?',
        criteria: { billing: 'b', technical: 't', sales: 's' },
      },
      severity: {
        type: 'score',
        instructions: 'How severe?',
        criteria: ['No impact', 'Minor', 'Major', 'Critical'],
      },
    };
    const answer = (await nativeAi().run('aws/decisions', {
      state: 'Checkout is failing.',
      questions,
    })) as Record<string, any>;
    expect(shape(answer.answers)).toEqual(
      shape(recorded.clefFlash.value.answers),
    );
    expect(answer.answers.team.choice).toBe('technical');
    expect(answer.answers.severity.legend).toEqual(
      recorded.clefFlash.value.answers.severity.legend,
    );
    expect(keys(answer.usage)).toEqual(keys(recorded.clefFlash.value.usage));
    expect(
      await thrown(() => nativeAi().run('aws/decisions', { questions: {} })),
    ).toMatchObject({ name: 'AiError', message: recorded.clefBad.message });
  });

  test('Nova Canvas answers { image }, from JSON or FLUX.2’s multipart', async () => {
    expect(
      keys(
        await nativeAi().run('amazon.nova-canvas-v1:0', {
          prompt: 'a red square',
        }),
      ),
    ).toEqual(['image']);
    const form = new FormData();
    form.append('prompt', 'a blue circle');
    form.append(
      'input_image_0',
      new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
    );
    const encoded = new Response(form);
    expect(
      keys(
        await nativeAi().run('amazon.nova-canvas-v1:0', {
          multipart: {
            body: encoded.body,
            contentType: encoded.headers.get('content-type'),
          },
        }),
      ),
    ).toEqual(['image']);
  });

  test("speech: Aura-2's id served by Polly speaks its speakers in the catalog's voices", async () => {
    const aliased = onNode(
      {
        ...nativeSpec,
        models: {
          '@cf/deepgram/aura-2-en': {
            provider: 'aws',
            task: 'Text-to-Speech',
            model: 'polly/generative',
            voices: { luna: 'Ruth', '*': 'Matthew' },
          },
        },
      },
      { AWS_KEY: 'AKID', AWS_SECRET: 'secret' },
    );
    pollyVoices.length = 0;
    for (const speaker of ['luna', 'apollo'])
      await aliased.run(
        '@cf/deepgram/aura-2-en',
        { text: 'Hello', speaker, encoding: 'mp3' },
        { returnRawResponse: true },
      );
    expect(pollyVoices).toEqual(['Ruth', 'Matthew']);
  });

  test('speech: Polly and Deepgram answer audio as Aura-2 does', async () => {
    for (const model of ['polly/generative', '@cf/deepgram/aura-2-en']) {
      const raw = (await nativeAi().run(
        model,
        {
          text: 'Hello',
          speaker: model.startsWith('polly') ? 'Joanna' : 'luna',
          encoding: 'mp3',
        },
        { returnRawResponse: true },
      )) as Response;
      expect(raw.headers.get('content-type')).toBe(
        recorded.aura.value.response.headers['content-type'],
      );
      expect((await raw.arrayBuffer()).byteLength).toBe(speech.byteLength);
      expect(
        await nativeAi().run(model, {
          text: 'Hello',
          speaker: model.startsWith('polly') ? 'Joanna' : 'luna',
          encoding: 'mp3',
        }),
      ).toBeInstanceOf(ReadableStream);
    }
    expect(
      await thrown(() => nativeAi().run('polly/generative', { nope: 1 })),
    ).toMatchObject({
      class: 'InferenceUpstreamError',
      name: 'AiError',
      message: recorded.badInput.message.replace(' at line 1 column 27', ''),
    });
  });

  test('Transcribe streaming speaks Nova-3’s WebSocket protocol', async () => {
    const response = (await nativeAi().run(
      'transcribe/streaming',
      { encoding: 'linear16', sample_rate: '16000', interim_results: 'true' },
      { websocket: true },
    )) as Response & { webSocket: WebSocket & { accept(): void } };
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    const messages: Record<string, any>[] = [];
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener('close', (event) =>
        resolve((event as CloseEvent).code),
      ),
    );
    socket.addEventListener('message', (event) =>
      messages.push(JSON.parse(String((event as MessageEvent).data))),
    );
    socket.accept();
    socket.send(new Uint8Array(3200));
    await Bun.sleep(50);
    socket.send(JSON.stringify({ type: 'Finalize' }));
    socket.send(JSON.stringify({ type: 'CloseStream' }));
    expect(await closed).toBe(1000);
    const nova = recorded.novaStream.value.messages as Record<string, any>[];
    expect(
      messages.map((message) => [message.type, message.is_final ?? null]),
    ).toEqual([
      ['Results', false],
      ['Results', true],
      ['Metadata', null],
    ]);
    expect(keys(messages[0])).toEqual(keys(nova[0]));
    expect(shape(messages[1]!.channel)).toEqual(shape(nova[0]!.channel));
    expect(keys(messages[2])).toEqual(keys(nova.at(-1)));
    expect(
      awsSeen.find((entry) => entry.path === '/stream-transcription-websocket')
        ?.authorization,
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  test('Textract converts a PDF to Workers AI’s layout; HTML is converted here', async () => {
    const [pdf] = await nativeAi().toMarkdown([
      {
        name: 'doc.pdf',
        blob: new Blob([new Uint8Array([37, 80, 68, 70])], {
          type: 'application/pdf',
        }),
      },
    ]);
    expect(keys(pdf)).toEqual(keys(recorded.toMarkdownPdf.value[0]));
    const data = (pdf as { data: string }).data;
    const cloudflare = recorded.toMarkdownPdf.value[0].data as string;
    // What GitSpace reads: the text after `## Contents`, page by page.
    expect(data.split('## Contents')[1]?.trim()).toBe(
      cloudflare.split('## Contents')[1]?.trim(),
    );
    expect(data.startsWith('# doc.pdf\n## Metadata\n')).toBe(true);
    const [html] = await nativeAi().toMarkdown([
      {
        name: 'page.html',
        blob: new Blob(
          [
            '<html><head><title>Cell</title></head><body><h1>Heading</h1><p>Some <b>bold</b> text.</p><ul><li>one</li><li>two</li></ul></body></html>',
          ],
          { type: 'text/html' },
        ),
      },
    ]);
    expect((html as { data: string }).data).toBe(
      recorded.toMarkdownHtml.value[0].data,
    );
    expect(
      awsSeen.some(
        (entry) =>
          entry.target === 'Textract.DetectDocumentText' &&
          entry.authorization?.startsWith('AWS4-HMAC-SHA256'),
      ),
    ).toBe(true);
  });

  test('Exa answers websearch in the gateway’s shape', async () => {
    const response = await nativeAi().websearch({
      gatewayId: 'default',
      query: 'Cloudflare Durable Objects',
      limit: 2,
    });
    const body = (await response.json()) as Record<string, any>;
    expect(keys(body)).toEqual(keys(recorded.websearch.value.response.json));
    expect(keys(body.metadata)).toEqual(
      keys(recorded.websearch.value.response.json.metadata),
    );
    expect(body.items).toEqual([
      {
        url: 'https://developers.cloudflare.com/durable-objects/',
        title: 'Durable Objects',
        description: 'Overview',
        lastModifiedDate: '2026-01-01',
      },
    ]);
    const refused = await onNode(nativeSpec, { EXA_KEY: 'wrong' }).websearch({
      gatewayId: 'default',
      query: 'x',
    });
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { ok: boolean }).ok).toBe(false);
  });

  test('Firecrawl answers websearch in the gateway’s shape', async () => {
    let seenAuth = '';
    let seenBody: unknown = null;
    const fakeFirecrawl = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      expect(url).toBe('https://firecrawl.test/v1/search');
      seenAuth = new Headers(init?.headers).get('authorization') ?? '';
      seenBody = JSON.parse(String(init?.body ?? '{}'));
      if (seenAuth !== 'Bearer fc-good') {
        return Response.json(
          { success: false, error: 'Invalid API key' },
          { status: 401 },
        );
      }
      return Response.json({
        success: true,
        data: [
          {
            url: 'https://riverbend.example.com/prices/',
            title: 'Riverbend Bakery Prices',
            description: 'Current bread and cake prices.',
          },
        ],
      });
    };
    const fcSpec = {
      providers: {
        firecrawl: {
          kind: 'firecrawl' as const,
          key: 'FIRECRAWL_API_KEY',
          baseUrl: 'https://firecrawl.test',
        },
      },
      websearch: 'firecrawl',
    };
    const response = await aiCatalog(
      fcSpec,
      (name) => ({ FIRECRAWL_API_KEY: 'fc-good' })[name],
      fakeFirecrawl,
    ).websearch({
      gatewayId: 'default',
      query: 'Riverbend prices',
      limit: 5,
    });
    expect(response.status).toBe(200);
    expect(seenAuth).toBe('Bearer fc-good');
    expect(seenBody).toEqual({ query: 'Riverbend prices', limit: 5 });
    const body = (await response.json()) as {
      items: unknown[];
      metadata: { query: string; requestId: string; latencyMs: number };
    };
    expect(body.items).toEqual([
      {
        url: 'https://riverbend.example.com/prices/',
        title: 'Riverbend Bakery Prices',
        description: 'Current bread and cake prices.',
      },
    ]);
    expect(body.metadata.query).toBe('Riverbend prices');
    const refused = await aiCatalog(
      fcSpec,
      (name) => ({ FIRECRAWL_API_KEY: 'fc-bad' })[name],
      fakeFirecrawl,
    ).websearch({
      gatewayId: 'default',
      query: 'Riverbend prices',
    });
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { ok: boolean }).ok).toBe(false);
  });

  test('TypeSafe answers Jev as Workers AI wraps it', async () => {
    expect(
      await nativeAi().run('typesafe/jev', {
        state: 's',
        questions: { a: {} },
      }),
    ).toEqual(recorded.jevBare.value);
  });

  test('a provider’s failure is an InferenceUpstreamError', async () => {
    const broken = onNode(nativeSpec, { AWS_KEY: 'WRONG', AWS_SECRET: 'x' });
    const failure = await thrown(() =>
      broken.run('amazon.nova-lite-v1:0', { prompt: 'x' }),
    );
    expect(failure.class).toBe(InferenceUpstreamError.name);
    expect(failure.name).toBe('AiError');
    expect(failure.message).toStartWith(
      '3043: AWS bedrock-runtime answered 403',
    );
  });
});

test('SigV4 matches AWS’s test suite (get-vanilla)', () => {
  const headers = signHeaders(
    {
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    },
    'us-east-1',
    'service',
    'GET',
    new URL('https://example.amazonaws.com/'),
    {},
    '',
    new Date('2015-08-30T12:36:00Z'),
    false,
  );
  expect(headers.authorization).toBe(
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
  );
});
