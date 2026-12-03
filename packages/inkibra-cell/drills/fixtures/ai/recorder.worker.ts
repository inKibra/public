import { SPEECH_TEXT } from './speech';
// Records what Cloudflare's `AI` binding answers for each task GitSpace
// uses, so Cell's providers can be held to the same shapes
// (drills/ai-record.ts deploys it as `cell-conf-ai` and deletes it after).
//
// Each `POST /run/<case>` answers `{ value }` (a binary or a Response is
// described: its status, headers and size, and the first bytes as hex), or
// `{ threw }` with the exception's class and message. `/nova` is a client's
// WebSocket relayed to `@cf/deepgram/nova-3`'s stream.

type Ai = {
  run(
    model: string,
    inputs: unknown,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  models(params?: Record<string, unknown>): Promise<unknown>;
  toMarkdown(files?: unknown, options?: unknown): unknown;
  websearch(request: Record<string, unknown>): Promise<Response>;
};
type Env = { AI: Ai };

const hex = (bytes: Uint8Array) =>
  [...bytes.subarray(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');

async function describe(value: unknown): Promise<unknown> {
  if (value instanceof Response)
    return {
      response: {
        status: value.status,
        headers: Object.fromEntries(
          [...value.headers].filter(
            ([name]) =>
              ![
                'date',
                'cf-ray',
                'server',
                'cf-ai-req-id',
                'set-cookie',
              ].includes(name),
          ),
        ),
        webSocket: (value as { webSocket?: unknown }).webSocket
          ? 'present'
          : null,
        ...(await (async () => {
          if ((value as { webSocket?: unknown }).webSocket) return {};
          const bytes = new Uint8Array(await value.arrayBuffer());
          if ((value.headers.get('content-type') ?? '').includes('json'))
            return {
              size: bytes.byteLength,
              json: JSON.parse(new TextDecoder().decode(bytes)),
            };
          return { size: bytes.byteLength, head: hex(bytes) };
        })()),
      },
    };
  if (value instanceof ReadableStream) {
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    return {
      stream: {
        size: bytes.byteLength,
        text: new TextDecoder().decode(bytes).slice(0, 2000),
      },
    };
  }
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
    return { bytes: { size: bytes.byteLength, head: hex(bytes) } };
  }
  // An image is described: its length and its first characters.
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { image?: unknown }).image === 'string'
  ) {
    const image = (value as { image: string }).image;
    return {
      ...value,
      image: { length: image.length, head: image.slice(0, 32) },
    };
  }
  return value;
}

async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try {
    return { value: await describe(await work()) };
  } catch (error) {
    return error instanceof Error
      ? {
          threw: error.constructor.name,
          name: error.name,
          message: error.message,
          keys: Object.keys(error),
        }
      : { threw: typeof error, value: String(error) };
  }
}

const SAMPLE_HTML =
  '<html><head><title>Cell</title></head><body><h1>Heading</h1><p>Some <b>bold</b> text.</p><ul><li>one</li><li>two</li></ul></body></html>';
const CLEF_QUESTIONS = {
  urgent: { type: 'noul', instructions: 'Is this support request urgent?' },
  team: {
    type: 'choice',
    instructions: 'Which team should handle this request?',
    criteria: {
      billing: 'Payments, invoices, and refunds',
      technical: 'Outages, errors, and configuration',
      sales: 'Plans and upgrades',
    },
  },
  severity: {
    type: 'score',
    instructions: 'How severe is the customer impact?',
    criteria: ['No impact', 'Minor', 'Major', 'Critical'],
  },
};

const cases: Record<
  string,
  (env: Env, body: Record<string, unknown>) => Promise<unknown>
> = {
  aura: (env) =>
    env.AI.run(
      '@cf/deepgram/aura-2-en',
      { text: 'Hello from the Cell.', speaker: 'luna', encoding: 'mp3' },
      { returnRawResponse: true },
    ),
  auraPlain: (env) =>
    env.AI.run('@cf/deepgram/aura-2-en', {
      text: 'Hello.',
      speaker: 'luna',
      encoding: 'mp3',
    }),
  auraAudio: async (env) => {
    const response = (await env.AI.run(
      '@cf/deepgram/aura-2-en',
      { text: SPEECH_TEXT, speaker: 'luna', encoding: 'mp3' },
      { returnRawResponse: true },
    )) as Response;
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { mp3: btoa(binary) };
  },
  whisper: (env, body) =>
    env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: body.audio }),
  whisperRaw: (env, body) =>
    env.AI.run(
      '@cf/openai/whisper-large-v3-turbo',
      { audio: body.audio },
      { returnRawResponse: true },
    ),
  flux1: (env) =>
    env.AI.run('@cf/black-forest-labs/flux-1-schnell', {
      prompt: 'a red square on white',
      steps: 1,
    }),
  flux2: async (env) => {
    const form = new FormData();
    form.append('prompt', 'a blue circle on white');
    form.append('steps', '4');
    form.append('width', '256');
    form.append('height', '256');
    const encoded = new Response(form);
    return env.AI.run('@cf/black-forest-labs/flux-2-klein-4b', {
      multipart: {
        body: encoded.body,
        contentType: encoded.headers.get('content-type'),
      },
    });
  },
  clefFlash: (env) =>
    env.AI.run('@cf/cloudflare/clef-flash', {
      model: 'clef-flash',
      state: 'Checkout has been failing for every customer for the last hour.',
      questions: CLEF_QUESTIONS,
    }),
  clef: (env) =>
    env.AI.run('@cf/cloudflare/clef', {
      model: 'clef',
      state: 'Checkout has been failing for every customer for the last hour.',
      questions: CLEF_QUESTIONS,
    }),
  jev: (env) =>
    env.AI.run('typesafe/jev', {
      model: 'jev',
      state: 'Checkout has been failing for every customer for the last hour.',
      questions: CLEF_QUESTIONS,
    }),
  jevBare: (env) =>
    env.AI.run('typesafe/jev', {
      state: 'Checkout has been failing for every customer for the last hour.',
      questions: CLEF_QUESTIONS,
    }),
  jevLatest: (env) =>
    env.AI.run('typesafe/jev', {
      model: 'jev-latest',
      state: 'Checkout has been failing for every customer for the last hour.',
      questions: CLEF_QUESTIONS,
    }),
  clefBad: (env) =>
    env.AI.run('@cf/cloudflare/clef-flash', {
      model: 'clef-flash',
      questions: {},
    }),
  unknownModel: (env) =>
    env.AI.run('@cf/nobody/no-such-model', { prompt: 'x' }),
  badInput: (env) => env.AI.run('@cf/deepgram/aura-2-en', { nope: 1 }),
  textGeneration: (env) =>
    env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages: [
        { role: 'user', content: 'Say the word "cell" and nothing else.' },
      ],
      max_tokens: 8,
      seed: 1,
    }),
  textStream: (env) =>
    env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages: [{ role: 'user', content: 'Say "cell".' }],
      max_tokens: 4,
      stream: true,
    }),
  toMarkdownHtml: (env) =>
    (env.AI.toMarkdown as (f: unknown) => Promise<unknown>)([
      {
        name: 'page.html',
        blob: new Blob([SAMPLE_HTML], { type: 'text/html' }),
      },
    ]),
  toMarkdownSingle: (env) =>
    (env.AI.toMarkdown as (f: unknown) => Promise<unknown>)({
      name: 'page.html',
      blob: new Blob([SAMPLE_HTML], { type: 'text/html' }),
    }),
  toMarkdownPdf: (env, body) =>
    (env.AI.toMarkdown as (f: unknown) => Promise<unknown>)([
      {
        name: 'doc.pdf',
        blob: new Blob(
          [Uint8Array.from(atob(String(body.pdf)), (c) => c.charCodeAt(0))],
          { type: 'application/pdf' },
        ),
      },
    ]),
  toMarkdownBad: (env) =>
    (env.AI.toMarkdown as (f: unknown) => Promise<unknown>)([
      {
        name: 'thing.xyz',
        blob: new Blob(['???'], { type: 'application/x-unknown' }),
      },
    ]),
  toMarkdownSupported: (env) =>
    (
      env.AI.toMarkdown as () => { supported(): Promise<unknown> }
    )().supported(),
  modelsTts: (env) => env.AI.models({ task: 'Text-to-Speech' }),
  modelsSearch: (env) => env.AI.models({ search: 'nova-3' }),
  modelsPage: (env) => env.AI.models({ per_page: 2 }),
  websearch: (env) =>
    env.AI.websearch({
      gatewayId: 'default',
      query: 'Cloudflare Durable Objects',
      limit: 2,
    }),
  websearchExa: (env) =>
    env.AI.websearch({
      gatewayId: 'default',
      query: 'Cloudflare Durable Objects',
      limit: 2,
      provider: 'exa',
    }),
  websearchBadGateway: (env) =>
    env.AI.websearch({
      gatewayId: 'cell-conf-no-such-gateway',
      query: 'x',
      limit: 1,
    }),
  // Nova-3's stream driven from the Worker: PCM frames, Finalize, CloseStream; every message it sent.
  novaStream: async (env, body) => {
    const response = (await env.AI.run(
      '@cf/deepgram/nova-3',
      {
        encoding: 'linear16',
        sample_rate: '16000',
        interim_results: 'true',
        punctuate: 'true',
        smart_format: 'true',
      },
      { websocket: true },
    )) as Response & { webSocket: WebSocket | null };
    const socket = response.webSocket!;
    socket.accept();
    const messages: unknown[] = [];
    const closed = new Promise<unknown>((resolve) =>
      socket.addEventListener('close', (event) =>
        resolve({ code: event.code, reason: event.reason }),
      ),
    );
    socket.addEventListener('message', (event) =>
      messages.push(
        typeof event.data === 'string'
          ? JSON.parse(event.data)
          : { binary: true },
      ),
    );
    const pcm = Uint8Array.from(atob(String(body.pcm)), (c) => c.charCodeAt(0));
    for (let offset = 0; offset < pcm.length; offset += 3200) {
      socket.send(pcm.slice(offset, offset + 3200));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    socket.send(JSON.stringify({ type: 'Finalize' }));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    socket.send(JSON.stringify({ type: 'CloseStream' }));
    const close = await Promise.race([
      closed,
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 10_000)),
    ]);
    return { status: response.status, messages, closed: close };
  },
  surface: async (env) => ({
    keys: Object.getOwnPropertyNames(Object.getPrototypeOf(env.AI)).sort(),
    aiGatewayLogId:
      (env.AI as unknown as { aiGatewayLogId?: unknown }).aiGatewayLogId ??
      'absent',
  }),
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/nova') {
      const upstream = (await env.AI.run(
        '@cf/deepgram/nova-3',
        {
          encoding: 'linear16',
          sample_rate: '16000',
          interim_results: 'true',
          punctuate: 'true',
          smart_format: 'true',
        },
        { websocket: true },
      )) as Response & { webSocket: WebSocket | null };
      if (!upstream.webSocket)
        return new Response(
          `no socket: ${upstream.status} ${await upstream.text()}`,
          { status: 502 },
        );
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      server.accept();
      upstream.webSocket.accept();
      // (A binary frame may arrive as a Blob: Nova wants its bytes.)
      server.addEventListener('message', async (event) =>
        upstream.webSocket!.send(
          event.data instanceof Blob
            ? await event.data.arrayBuffer()
            : event.data,
        ),
      );
      server.addEventListener('close', () => upstream.webSocket!.close());
      upstream.webSocket.addEventListener('message', (event) =>
        server.send(event.data),
      );
      upstream.webSocket.addEventListener('close', (event) =>
        server.close(event.code === 1005 ? 1000 : event.code, event.reason),
      );
      return new Response(null, { status: 101, webSocket: client });
    }
    const run = cases[url.pathname.slice('/run/'.length)];
    if (run === undefined) return new Response('no such case', { status: 404 });
    const body =
      request.method === 'POST'
        ? ((await request.json().catch(() => ({}))) as Record<string, unknown>)
        : {};
    return Response.json(await caught(() => run(env, body)));
  },
};
