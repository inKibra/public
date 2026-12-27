// AWS's own services as Workers AI providers, each answering in the shapes
// Workers AI's models answer (drills/fixtures/ai/cloudflare.json):
//
// - Text Generation: Bedrock's Converse API (`/model/{id}/converse`, and
//   `converse-stream` for `stream: true`), as a chat completion
//   (`choices[0].message.content`, `usage`), or as its event stream
//   (`data: {...}` lines with `response`, then `data: [DONE]`).
// - Text Classification (decisions, Clef's System One input: `state` and
//   typed `questions`): a Bedrock model asked for each question's option
//   probabilities, answered as Clef answers (`noul`, `choice` with
//   `probabilities` and `confidence`, `score` with its `legend`).
// - Text-to-Image: Bedrock's Nova Canvas (`TEXT_IMAGE`, or
//   `IMAGE_VARIATION` with input images), answered `{ image }` in base64.
// - Text Embeddings: Bedrock's InvokeModel, Workers AI's embedding input
//   (`text`, or `requests`) answered `{ shape, data, pooling }`. Titan
//   Text Embeddings (`amazon.titan-embed-text-*`) embeds a text per call
//   (`dimensions` passed on, vectors normalized); Cohere Embed
//   (`cohere.embed-*`) a batch per call (`input_type` passed on,
//   `search_document` unless given).
// - Text-to-Speech: Polly (`/v1/speech`), Aura-2's input (`text`,
//   `speaker` as the voice, `encoding`), the audio as its answer.
// - Automatic Speech Recognition over a WebSocket: Transcribe's streaming
//   API, behind a socket that speaks Nova-3's protocol (binary linear16
//   frames, `Finalize`, `CloseStream`; `Results` and `Metadata` back).
// - toMarkdown: Textract's DetectDocumentText for PDFs and images, laid
//   out as Workers AI lays them out (`# name`, `## Metadata`,
//   `## Contents`, `### Page N`); HTML, Markdown, CSV, XML and plain text
//   are converted here.

import { embeddingTexts } from '../embedding-input';
import { AI_ERROR, InferenceUpstreamError } from '../errors';
import {
  type AwsCredentials,
  decodeEvent,
  encodeEvent,
  eventMessages,
  presign,
  signHeaders,
} from '../aws';
import { AdaptedWebSocket, socketResponse } from '../socket-adapter';
import { htmlToMarkdown, markdownTokens, ulid } from '../markdown';
import type {
  AiProvider,
  ConversionResponse,
  ProviderConfig,
  ProviderContext,
} from '../types';

type Config = Extract<ProviderConfig, { kind: 'aws' }>;

/** How a Transcribe stream names its model in Nova-3's messages. */
const MODEL_UUID = 'aws-transcribe-streaming';
const MODEL_INFO = {
  name: 'aws-transcribe-streaming',
  version: '',
  arch: 'transcribe',
};

type Question =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] };

const json = (value: unknown) => Response.json(value);
/** How many Titan embedding calls are in flight at once for one run. */
const TITAN_AT_ONCE = 8;
/** Cohere Embed's limit on one call's texts. */
const COHERE_AT_ONCE = 96;

export function awsProvider(
  config: Config,
  context: ProviderContext,
): AiProvider {
  const credentials = (): AwsCredentials => ({
    accessKeyId: context.secret(config.accessKeyId),
    secretAccessKey: context.secret(config.secretAccessKey),
    ...(config.sessionToken === undefined
      ? {}
      : { sessionToken: context.secret(config.sessionToken) }),
  });
  const endpoint = (service: string, host: string) =>
    (
      config.endpoints?.[service] ??
      `https://${host}.${config.region}.amazonaws.com`
    ).replace(/\/+$/, '');

  /** A signed request to `service`; its JSON answer, or the provider's failure as Workers AI reports one. */
  const call = async (
    service: string,
    signingName: string,
    url: string,
    body: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<Response> => {
    const target = new URL(url);
    const text = JSON.stringify(body);
    const signed = signHeaders(
      credentials(),
      config.region,
      signingName,
      'POST',
      target,
      { 'content-type': 'application/json', ...headers },
      text,
    );
    delete signed.host;
    const response = await context.fetch(target, {
      method: 'POST',
      headers: signed,
      body: text,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok)
      throw AI_ERROR.upstream(
        `AWS ${service}`,
        response.status,
        await response.text(),
      );
    return response;
  };

  /** Bedrock's Converse with a chat's messages. */
  const converse = async (
    model: string,
    inputs: Record<string, unknown>,
    stream: boolean,
    signal?: AbortSignal,
  ) => {
    const chat = Array.isArray(inputs.messages)
      ? (inputs.messages as { role: string; content: string }[])
      : typeof inputs.prompt === 'string'
        ? [{ role: 'user', content: inputs.prompt }]
        : undefined;
    if (chat === undefined)
      throw AI_ERROR.schema(
        "required properties at '/' are 'messages' or 'prompt'",
      );
    const system = chat
      .filter((message) => message.role === 'system')
      .map((message) => ({ text: message.content }));
    const messages = chat
      .filter((message) => message.role !== 'system')
      .map((message) => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: [{ text: message.content }],
      }));
    return await call(
      'bedrock-runtime',
      'bedrock',
      `${endpoint('bedrock-runtime', 'bedrock-runtime')}/model/${encodeURIComponent(model)}/${stream ? 'converse-stream' : 'converse'}`,
      {
        messages,
        ...(system.length > 0 ? { system } : {}),
        inferenceConfig: {
          ...(typeof inputs.max_tokens === 'number'
            ? { maxTokens: inputs.max_tokens }
            : {}),
          ...(typeof inputs.temperature === 'number'
            ? { temperature: inputs.temperature }
            : {}),
          ...(typeof inputs.top_p === 'number' ? { topP: inputs.top_p } : {}),
        },
      },
      {},
      signal,
    );
  };

  type Converse = {
    output: { message: { content: { text?: string }[] } };
    usage: { inputTokens: number; outputTokens: number; totalTokens: number };
    stopReason: string;
  };
  const text = (answer: Converse) =>
    answer.output.message.content.map((part) => part.text ?? '').join('');

  async function textGeneration(
    model: string,
    inputs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const id = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    if (inputs.stream === true) {
      const response = await converse(model, inputs, true, signal);
      const encoder = new TextEncoder();
      const chunk = (
        delta: Record<string, unknown>,
        content: string,
        usage: Record<string, number>,
        finish: string | null,
      ) =>
        encoder.encode(
          `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], usage, response: content })}\n\n`,
        );
      const body = response.body!;
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              for await (const message of eventMessages(body)) {
                const payload = JSON.parse(
                  new TextDecoder().decode(message.payload),
                ) as Record<string, unknown>;
                const kind = message.headers[':event-type'];
                if (message.headers[':message-type'] === 'exception')
                  throw new Error(String(payload.message ?? kind));
                if (kind === 'contentBlockDelta') {
                  const content = String(
                    (payload.delta as { text?: string }).text ?? '',
                  );
                  controller.enqueue(
                    chunk(
                      { content },
                      content,
                      {
                        prompt_tokens: 0,
                        completion_tokens: 1,
                        total_tokens: 1,
                      },
                      null,
                    ),
                  );
                } else if (kind === 'metadata') {
                  const usage = payload.usage as {
                    inputTokens: number;
                    outputTokens: number;
                    totalTokens: number;
                  };
                  controller.enqueue(
                    chunk(
                      {},
                      '',
                      {
                        prompt_tokens: usage.inputTokens,
                        completion_tokens: usage.outputTokens,
                        total_tokens: usage.totalTokens,
                      },
                      'stop',
                    ),
                  );
                }
              }
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            } catch (error) {
              controller.error(error);
            }
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    const answer = (await (
      await converse(model, inputs, false, signal)
    ).json()) as Converse;
    return json({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text(answer) },
          logprobs: null,
          finish_reason: answer.stopReason === 'max_tokens' ? 'length' : 'stop',
        },
      ],
      usage: {
        prompt_tokens: answer.usage.inputTokens,
        completion_tokens: answer.usage.outputTokens,
        total_tokens: answer.usage.totalTokens,
      },
    });
  }

  /** Clef's System One decisions on a Bedrock model: each option's probability, as the model gives it. */
  async function decisions(
    model: string,
    inputs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const questions = inputs.questions as Record<string, Question> | undefined;
    if (
      inputs.state === undefined ||
      questions === undefined ||
      Object.keys(questions).length === 0
    )
      throw AI_ERROR.schema(
        "required properties at '/' are 'model,state,questions'",
      );
    const options = (question: Question): string[] =>
      question.type === 'noul'
        ? ['yes', 'no']
        : question.type === 'choice'
          ? Object.keys(question.criteria)
          : question.criteria.map((_, index) => String(index));
    const described = Object.entries(questions).map(([id, question]) => ({
      id,
      instructions: question.instructions,
      options:
        question.type === 'noul'
          ? { yes: 'yes', no: 'no' }
          : question.type === 'choice'
            ? question.criteria
            : Object.fromEntries(
                question.criteria.map((label, index) => [String(index), label]),
              ),
    }));
    const prompt = [
      'Answer each question about the state below. For every question, give a probability (0 to 1) for each of its options; the probabilities of one question sum to 1.',
      'Reply with JSON only: {"<question id>": {"<option>": <probability>, ...}, ...}.',
      `Questions: ${JSON.stringify(described)}`,
      `State: ${typeof inputs.state === 'string' ? inputs.state : JSON.stringify(inputs.state)}`,
    ].join('\n\n');
    const answer = (await (
      await converse(
        model,
        {
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 1024,
          temperature: 0,
        },
        false,
        signal,
      )
    ).json()) as Converse;
    const reply = text(answer);
    let parsed: Record<string, Record<string, number>>;
    try {
      parsed = JSON.parse(
        reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1),
      ) as Record<string, Record<string, number>>;
    } catch {
      throw AI_ERROR.upstream(
        `AWS bedrock (${model})`,
        200,
        `the model's decision was not JSON: ${reply}`,
      );
    }
    const round = (value: number) => Math.round(value * 10_000) / 10_000;
    const answers = Object.fromEntries(
      Object.entries(questions).map(([id, question]) => {
        const given = parsed[id] ?? {};
        const raw = options(question).map((option) =>
          Math.max(0, Number(given[option] ?? 0)),
        );
        const sum = raw.reduce((total, value) => total + value, 0) || 1;
        const probabilities = Object.fromEntries(
          options(question).map((option, index) => [
            option,
            round(raw[index]! / sum),
          ]),
        );
        const best = Object.entries(probabilities).sort(
          ([, a], [, b]) => b - a,
        )[0]!;
        if (question.type === 'noul')
          return [id, { type: 'noul', noul: probabilities.yes }];
        if (question.type === 'choice')
          return [
            id,
            {
              type: 'choice',
              choice: best[0],
              probabilities,
              confidence: best[1],
            },
          ];
        const score = round(
          Object.entries(probabilities).reduce(
            (total, [level, p]) => total + Number(level) * p,
            0,
          ),
        );
        return [
          id,
          {
            type: 'score',
            score,
            legend: Object.fromEntries(
              question.criteria.map((label, index) => [String(index), label]),
            ),
            probabilities,
            confidence: best[1],
          },
        ];
      }),
    );
    return json({
      model,
      answers,
      usage: {
        input_tokens: answer.usage.inputTokens,
        output_tokens: answer.usage.outputTokens,
      },
    });
  }

  async function image(
    model: string,
    inputs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    let prompt = typeof inputs.prompt === 'string' ? inputs.prompt : undefined;
    const images: string[] = [];
    let width = typeof inputs.width === 'number' ? inputs.width : undefined;
    let height = typeof inputs.height === 'number' ? inputs.height : undefined;
    const multipart = inputs.multipart as
      { body?: BodyInit; contentType?: string } | undefined;
    if (multipart !== undefined) {
      const form = await new Response(multipart.body ?? null, {
        headers: { 'content-type': multipart.contentType ?? '' },
      }).formData();
      prompt = String(form.get('prompt') ?? '');
      width = form.has('width') ? Number(form.get('width')) : width;
      height = form.has('height') ? Number(form.get('height')) : height;
      for (let index = 0; index < 4; index++) {
        const file = form.get(`input_image_${index}`);
        if (file instanceof Blob)
          images.push(Buffer.from(await file.arrayBuffer()).toString('base64'));
      }
    }
    if (prompt === undefined || prompt === '')
      throw AI_ERROR.schema("required properties at '/' are 'prompt'");
    const size = { ...(width ? { width } : {}), ...(height ? { height } : {}) };
    const body =
      images.length === 0
        ? {
            taskType: 'TEXT_IMAGE',
            textToImageParams: { text: prompt },
            imageGenerationConfig: { numberOfImages: 1, ...size },
          }
        : {
            taskType: 'IMAGE_VARIATION',
            imageVariationParams: { text: prompt, images },
            imageGenerationConfig: { numberOfImages: 1, ...size },
          };
    const answer = (await (
      await call(
        'bedrock-runtime',
        'bedrock',
        `${endpoint('bedrock-runtime', 'bedrock-runtime')}/model/${encodeURIComponent(model)}/invoke`,
        body,
        {},
        signal,
      )
    ).json()) as { images?: string[]; error?: string };
    const produced = answer.images?.[0];
    if (produced === undefined)
      throw AI_ERROR.upstream(
        `AWS bedrock (${model})`,
        200,
        answer.error ?? 'no image',
      );
    return json({ image: produced });
  }

  async function speech(
    model: string,
    inputs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (typeof inputs.text !== 'string')
      throw AI_ERROR.invalidInput('missing field `text`');
    const encoding =
      typeof inputs.encoding === 'string' ? inputs.encoding : 'mp3';
    const format =
      encoding === 'mp3'
        ? 'mp3'
        : encoding === 'opus' || encoding === 'ogg'
          ? 'ogg_vorbis'
          : 'pcm';
    const response = await call(
      'polly',
      'polly',
      `${endpoint('polly', 'polly')}/v1/speech`,
      {
        Text: inputs.text,
        VoiceId: typeof inputs.speaker === 'string' ? inputs.speaker : 'Joanna',
        OutputFormat: format,
        Engine: model.replace(/^polly\//, '') || 'neural',
      },
      {},
      signal,
    );
    return new Response(response.body, {
      headers: {
        'content-type':
          format === 'mp3'
            ? 'audio/mpeg'
            : format === 'ogg_vorbis'
              ? 'audio/ogg'
              : 'audio/pcm',
      },
    });
  }

  /** Transcribe's streaming API behind Nova-3's WebSocket protocol. */
  async function transcription(
    inputs: Record<string, unknown>,
  ): Promise<Response> {
    if ((inputs.encoding ?? 'linear16') !== 'linear16')
      throw AI_ERROR.invalidInput('Transcribe streams linear16 audio only');
    const rate = Number(inputs.sample_rate ?? 16000);
    const base =
      config.endpoints?.transcribestreaming ??
      `https://transcribestreaming.${config.region}.amazonaws.com:8443`;
    const url = new URL(
      `${base.replace(/\/+$/, '')}/stream-transcription-websocket`,
    );
    url.searchParams.set(
      'language-code',
      typeof inputs.language === 'string' ? inputs.language : 'en-US',
    );
    url.searchParams.set('media-encoding', 'pcm');
    url.searchParams.set('sample-rate', String(rate));
    const signed = presign(credentials(), config.region, 'transcribe', url);
    // (`fetch` with `Upgrade: websocket` opens it: outbound-websocket.ts.)
    const upstreamResponse = (await context.fetch(signed, {
      headers: { upgrade: 'websocket' },
    })) as Response & {
      webSocket?: {
        accept(): void;
        send(data: Uint8Array): void;
        close(code?: number, reason?: string): void;
        addEventListener(type: string, listener: (event: Event) => void): void;
      } | null;
    };
    const upstream = upstreamResponse.webSocket;
    if (upstream === undefined || upstream === null)
      throw AI_ERROR.upstream(
        'AWS transcribe',
        upstreamResponse.status,
        await upstreamResponse.text(),
      );
    upstream.accept();
    const requestId = crypto.randomUUID();
    let audioSeconds = 0;
    let closing = false;
    const audioEvent = (pcm: Uint8Array) =>
      encodeEvent(
        {
          ':content-type': 'application/octet-stream',
          ':event-type': 'AudioEvent',
          ':message-type': 'event',
        },
        pcm,
      );
    const socket: AdaptedWebSocket = new AdaptedWebSocket({
      send(data) {
        if (typeof data === 'string') {
          const control = JSON.parse(data) as { type?: string };
          // (Transcribe finalizes as it goes; `Finalize` has nothing more to flush.)
          if (control.type === 'CloseStream' && !closing) {
            closing = true;
            upstream.send(audioEvent(new Uint8Array(0)));
          }
          return;
        }
        const bytes =
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        audioSeconds += bytes.byteLength / 2 / rate;
        upstream.send(audioEvent(bytes));
      },
      close(code, reason) {
        upstream.close(code, reason);
      },
    });
    upstream.addEventListener('message', (event) => {
      const data = (event as MessageEvent).data;
      const message = decodeEvent(
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data as Uint8Array),
      );
      const payload = JSON.parse(
        new TextDecoder().decode(message.payload),
      ) as Record<string, unknown>;
      if (message.headers[':message-type'] === 'exception') {
        socket.deliver(
          JSON.stringify({
            type: 'Error',
            variant: message.headers[':exception-type'] ?? 'Error',
            description: String(payload.Message ?? payload.message ?? ''),
            message: '',
          }),
        );
        return;
      }
      const results = ((
        payload.Transcript as { Results?: unknown[] } | undefined
      )?.Results ?? []) as {
        StartTime: number;
        EndTime: number;
        IsPartial: boolean;
        Alternatives: {
          Transcript: string;
          Items?: {
            StartTime: number;
            EndTime: number;
            Content: string;
            Type: string;
            Confidence?: number;
          }[];
        }[];
      }[];
      for (const result of results) {
        const alternative = result.Alternatives[0];
        const words = (alternative?.Items ?? [])
          .filter((item) => item.Type === 'pronunciation')
          .map((item) => ({
            word: item.Content.toLowerCase(),
            start: item.StartTime,
            end: item.EndTime,
            confidence: item.Confidence ?? 1,
            punctuated_word: item.Content,
          }));
        socket.deliver(
          JSON.stringify({
            type: 'Results',
            channel_index: [0, 1],
            duration:
              Math.round((result.EndTime - result.StartTime) * 100) / 100,
            start: result.StartTime,
            is_final: !result.IsPartial,
            speech_final: !result.IsPartial,
            channel: {
              alternatives: [
                {
                  transcript: alternative?.Transcript ?? '',
                  confidence: words.length
                    ? words.reduce((s, w) => s + w.confidence, 0) / words.length
                    : 0,
                  words,
                },
              ],
            },
            metadata: {
              request_id: requestId,
              model_info: MODEL_INFO,
              model_uuid: MODEL_UUID,
            },
            from_finalize: false,
          }),
        );
      }
    });
    upstream.addEventListener('close', (event) => {
      const { code, reason } = event as CloseEvent;
      socket.deliver(
        JSON.stringify({
          type: 'Metadata',
          transaction_key: 'deprecated',
          request_id: requestId,
          sha256: '',
          created: new Date().toISOString(),
          duration: Math.round(audioSeconds * 1000) / 1000,
          channels: 1,
          models: [MODEL_UUID],
          model_info: { [MODEL_UUID]: MODEL_INFO },
        }),
      );
      socket.ended(
        code === 1005 || closing ? 1000 : code,
        closing ? '' : reason,
      );
    });
    return socketResponse(socket);
  }

  const SUPPORTED: { extension: string; mimeType: string }[] = [
    { extension: '.pdf', mimeType: 'application/pdf' },
    { extension: '.jpeg', mimeType: 'image/jpeg' },
    { extension: '.jpg', mimeType: 'image/jpeg' },
    { extension: '.png', mimeType: 'image/png' },
    { extension: '.tiff', mimeType: 'image/tiff' },
    { extension: '.html', mimeType: 'text/html' },
    { extension: '.htm', mimeType: 'text/html' },
    { extension: '.xml', mimeType: 'application/xml' },
    { extension: '.csv', mimeType: 'text/csv' },
    { extension: '.md', mimeType: 'text/markdown' },
    { extension: '.txt', mimeType: 'text/plain' },
  ];

  async function convert(file: {
    name: string;
    blob: Blob;
  }): Promise<ConversionResponse> {
    const mimeType = file.blob.type || 'application/octet-stream';
    const id = ulid();
    const done = (data: string): ConversionResponse => ({
      id,
      name: file.name,
      mimeType,
      format: 'markdown',
      tokens: markdownTokens(data),
      data,
    });
    if (mimeType.startsWith('text/html'))
      return done(htmlToMarkdown(await file.blob.text()));
    if (mimeType === 'application/pdf' || mimeType.startsWith('image/')) {
      try {
        const bytes = Buffer.from(await file.blob.arrayBuffer());
        const answer = (await (
          await call(
            'textract',
            'textract',
            `${endpoint('textract', 'textract')}/`,
            { Document: { Bytes: bytes.toString('base64') } },
            {
              'x-amz-target': 'Textract.DetectDocumentText',
              'content-type': 'application/x-amz-json-1.1',
            },
          )
        ).json()) as {
          Blocks?: { BlockType: string; Text?: string; Page?: number }[];
          DocumentMetadata?: { Pages?: number };
        };
        const pages = new Map<number, string[]>();
        for (const block of answer.Blocks ?? [])
          if (block.BlockType === 'LINE')
            pages.set(block.Page ?? 1, [
              ...(pages.get(block.Page ?? 1) ?? []),
              block.Text ?? '',
            ]);
        if (mimeType.startsWith('image/'))
          return done([...pages.values()].flat().join('\n'));
        const contents = [...pages.entries()]
          .sort(([a], [b]) => a - b)
          .map(([page, lines]) => `### Page ${page}\n${lines.join('\n')}\n`);
        return done(
          `# ${file.name}\n## Metadata\n- Pages=${answer.DocumentMetadata?.Pages ?? pages.size}\n\n\n\n## Contents\n${contents.join('\n')}\n`,
        );
      } catch (error) {
        return {
          id,
          name: file.name,
          mimeType,
          format: 'error',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    // Text of any other kind is its own Markdown, as Workers AI passes it.
    return done(await file.blob.text());
  }

  /** Bedrock's InvokeModel for an embedding model, answered as Workers AI's text embeddings. */
  const embeddings = async (
    model: string,
    inputs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> => {
    const texts = embeddingTexts(inputs);
    const invoke = async (body: unknown) =>
      (await (
        await call(
          'bedrock-runtime',
          'bedrock',
          `${endpoint('bedrock-runtime', 'bedrock-runtime')}/model/${encodeURIComponent(model)}/invoke`,
          body,
          { accept: 'application/json' },
          signal,
        )
      ).json()) as { embedding?: unknown; embeddings?: unknown };
    const vectorsOf = (value: unknown): number[][] | undefined =>
      Array.isArray(value) &&
      value.every(
        (row) => Array.isArray(row) && row.every((x) => typeof x === 'number'),
      )
        ? (value as number[][])
        : undefined;
    const data: number[][] = [];
    if (model.startsWith('cohere.embed')) {
      // Cohere takes at most 96 texts a call.
      for (let start = 0; start < texts.length; start += COHERE_AT_ONCE) {
        const answer = await invoke({
          texts: texts.slice(start, start + COHERE_AT_ONCE),
          input_type:
            typeof inputs.input_type === 'string'
              ? inputs.input_type
              : 'search_document',
        });
        // Embed v3 answers `embeddings: number[][]`; v4 (and v3 asked for
        // types) `embeddings: { float: number[][] }`.
        const embeddings: unknown = answer.embeddings;
        const vectors =
          vectorsOf(embeddings) ??
          vectorsOf(
            typeof embeddings === 'object' && embeddings !== null
              ? (embeddings as { float?: unknown }).float
              : undefined,
          );
        if (vectors === undefined)
          throw AI_ERROR.upstream(
            'AWS bedrock-runtime',
            200,
            `${model} answered no float embeddings`,
          );
        data.push(...vectors);
      }
    } else if (model.startsWith('amazon.titan-embed-text')) {
      // `normalize` and `dimensions` are Titan Text Embeddings V2's; V1 refuses them.
      const v2 = model.startsWith('amazon.titan-embed-text-v2');
      // (Titan takes one text a call: a few at once, in the order asked.)
      for (let start = 0; start < texts.length; start += TITAN_AT_ONCE) {
        const answers = await Promise.all(
          texts.slice(start, start + TITAN_AT_ONCE).map((inputText) =>
            invoke(
              v2
                ? {
                    inputText,
                    normalize: true,
                    ...(typeof inputs.dimensions === 'number'
                      ? { dimensions: inputs.dimensions }
                      : {}),
                  }
                : { inputText },
            ),
          ),
        );
        for (const answer of answers) {
          const [vector] = vectorsOf([answer.embedding]) ?? [];
          if (vector === undefined)
            throw AI_ERROR.upstream(
              'AWS bedrock-runtime',
              200,
              `${model} answered no embedding`,
            );
          data.push(vector);
        }
      }
    } else throw AI_ERROR.noSuchModel(model);
    const dimensions = data[0]?.length ?? 0;
    if (
      data.length !== texts.length ||
      dimensions === 0 ||
      data.some((vector) => vector.length !== dimensions)
    )
      throw AI_ERROR.upstream(
        'AWS bedrock-runtime',
        200,
        `${model} answered ${data.length} embeddings for ${texts.length} texts`,
      );
    return json({ shape: [data.length, dimensions], data, pooling: 'mean' });
  };

  return {
    async run(model, task, inputs, options) {
      switch (task) {
        case 'Text Embeddings':
          return await embeddings(model, inputs, options.signal);
        case 'Text Generation':
          return await textGeneration(model, inputs, options.signal);
        case 'Text Classification':
          return await decisions(model, inputs, options.signal);
        case 'Text-to-Image':
          return await image(model, inputs, options.signal);
        case 'Text-to-Speech':
          return await speech(model, inputs, options.signal);
        case 'Automatic Speech Recognition':
          if (options.websocket === true) return await transcription(inputs);
          throw new InferenceUpstreamError(
            `5007: ${model} transcribes a stream only: run it with { websocket: true }`,
          );
        default:
          throw AI_ERROR.noSuchModel(model);
      }
    },
    async toMarkdown(files) {
      return await Promise.all(files.map((file) => convert(file)));
    },
    async supported() {
      return SUPPORTED;
    },
  };
}
