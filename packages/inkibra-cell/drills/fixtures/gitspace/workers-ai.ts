// A stand-in for Workers AI's REST API, answering with what Cloudflare's
// binding answered (drills/fixtures/ai/cloudflare.json, recorded by
// drills/ai-record.ts): the fleet's Cloudflare AI provider points at it
// where the drill has no Workers AI token.
//
// Nova-3's stream is answered with Cloudflare's transcription of
// fixtures/ai/speech.pcm only when the audio it heard is that recording,
// byte for byte; any other audio (none included) is answered with an empty
// transcript. So a dictation check passes only if the speech reached the
// provider whole: the recorded words are what was said in it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';

const FIXTURES = join(import.meta.dir, '../ai');

export type Seen = { path: string; body: string };

/** What a Nova-3 stream heard: its audio's bytes, and whether they were the recording's. */
export type Heard = { bytes: number; recording: boolean };

type Nova = { nova: true; audio: Uint8Array[] };

/** A fixture the stand-in answers from: refused when it is missing or empty, so no check passes on nothing. */
function fixture(name: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(readFileSync(join(FIXTURES, name)));
  if (bytes.length === 0)
    throw new Error(
      `drills/fixtures/ai/${name} is empty: run drills/ai-record.ts (it needs ffmpeg)`,
    );
  return bytes;
}

const sha256 = (bytes: Uint8Array) =>
  new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

const LISTED = [
  {
    name: '@cf/deepgram/nova-3',
    task: 'Automatic Speech Recognition',
    properties: [{ property_id: 'realtime', value: 'true' }],
  },
  {
    name: '@cf/openai/whisper-large-v3-turbo',
    task: 'Automatic Speech Recognition',
    properties: [],
  },
  {
    name: '@cf/black-forest-labs/flux-2-klein-9b',
    task: 'Text-to-Image',
    properties: [],
  },
  // (Cloudflare lists its decision models as text generation.)
  {
    name: '@cf/cloudflare/clef-flash',
    task: 'Text Generation',
    properties: [],
  },
  { name: '@cf/cloudflare/clef', task: 'Text Generation', properties: [] },
];

export function serveWorkersAi(options: {
  port: number;
  account: string;
  token: string;
}): { server: Server<Nova>; seen: Seen[]; heard: Heard[] } {
  const recorded = JSON.parse(
    readFileSync(join(FIXTURES, 'cloudflare.json'), 'utf8'),
  ) as Record<string, any>;
  const speech = fixture('speech.mp3');
  const recording = sha256(fixture('speech.pcm'));
  const seen: Seen[] = [];
  const heard: Heard[] = [];
  const envelope = (result: unknown) =>
    Response.json({ success: true, result, errors: [], messages: [] });
  const server = Bun.serve<Nova>({
    port: options.port,
    hostname: '127.0.0.1',
    async fetch(request, server) {
      const url = new URL(request.url);
      const prefix = `/client/v4/accounts/${options.account}/ai/`;
      const path = url.pathname.startsWith(prefix)
        ? url.pathname.slice(prefix.length)
        : url.pathname;
      if (request.headers.get('authorization') !== `Bearer ${options.token}`)
        return Response.json(
          {
            success: false,
            errors: [{ code: 10000, message: 'Authentication error' }],
          },
          { status: 401 },
        );
      if (
        path === 'run/@cf/deepgram/nova-3' &&
        server.upgrade(request, { data: { nova: true, audio: [] } })
      ) {
        seen.push({ path, body: url.search });
        return undefined;
      }
      const body =
        request.method === 'POST' &&
        !(request.headers.get('content-type') ?? '').startsWith('multipart/')
          ? await request.text()
          : '';
      seen.push({ path, body: body.slice(0, 2000) });
      if (path.startsWith('run/@cf/deepgram/aura-2'))
        return new Response(speech, {
          headers: { 'content-type': 'audio/mpeg' },
        });
      if (path === 'run/@cf/openai/whisper-large-v3-turbo')
        return envelope(recorded.whisper.value);
      if (path.startsWith('run/@cf/black-forest-labs/flux-1'))
        return envelope({ image: recordedImage() });
      if (path.startsWith('run/@cf/black-forest-labs/flux-2'))
        return envelope({ image: recordedImage() });
      if (
        path === 'run/@cf/cloudflare/clef-flash' ||
        path === 'run/@cf/cloudflare/clef'
      )
        return envelope(
          decide(JSON.parse(body || '{}'), recorded.clefFlash.value),
        );
      if (path === 'run/typesafe/jev')
        return envelope({
          state: 'Completed',
          result: decide(
            JSON.parse(body || '{}'),
            recorded.jevBare.value.result,
          ),
        });
      if (path.startsWith('run/'))
        return Response.json(
          {
            success: false,
            errors: [
              { code: 5007, message: `No such model ${path.slice(4)} or task` },
            ],
          },
          { status: 400 },
        );
      if (path === 'models/search')
        return envelope([
          ...recorded.modelsTts.value,
          // The others it runs, as Cloudflare's catalog names them and their
          // tasks: GitSpace offers a service only the models it finds here.
          ...LISTED.map(({ name, task, properties }) => ({
            ...recorded.modelsTts.value[0],
            id: crypto.randomUUID(),
            name,
            description: name,
            task: { ...recorded.modelsTts.value[0].task, name: task },
            properties,
          })),
        ]);
      if (path === 'tomarkdown') return envelope(recorded.toMarkdownPdf.value);
      if (path === 'tomarkdown/supported')
        return envelope(recorded.toMarkdownSupported.value);
      if (path === 'websearch/')
        return Response.json(recorded.websearch.value.response.json);
      return new Response('not found', { status: 404 });
    },
    websocket: {
      message(socket: ServerWebSocket<Nova>, message) {
        if (typeof message !== 'string') {
          socket.data.audio.push(new Uint8Array(message));
          return;
        }
        if (JSON.parse(message).type !== 'CloseStream') return;
        const audio = Buffer.concat(socket.data.audio);
        const isRecording = audio.length > 0 && sha256(audio) === recording;
        heard.push({ bytes: audio.length, recording: isRecording });
        // Cloudflare's transcript of the recording, or nothing heard.
        const answers = isRecording
          ? recorded.novaStream.value.messages
          : [
              {
                type: 'Results',
                is_final: true,
                speech_final: true,
                channel: {
                  alternatives: [{ transcript: '', confidence: 0, words: [] }],
                },
              },
            ];
        for (const answer of answers) socket.send(JSON.stringify(answer));
        socket.close(1000, '');
      },
    },
  });
  return { server, seen, heard };
}

/** A small JPEG (the recorded images were described, not kept). */
function recordedImage(): string {
  return '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
}

/** A decision in Clef's shape for the questions asked: each answered by the recorded answer's kind, the first option chosen. */
function decide(
  input: {
    model?: string;
    questions?: Record<string, { type: string; criteria?: unknown }>;
  },
  recorded: { model: string; usage: unknown },
) {
  const answers = Object.fromEntries(
    Object.entries(input.questions ?? {}).map(([id, question]) => {
      if (question.type === 'noul') return [id, { type: 'noul', noul: 0.9 }];
      if (question.type === 'choice') {
        const options = Object.keys((question.criteria ?? {}) as object);
        const probabilities = Object.fromEntries(
          options.map((option, index) => [option, index === 0 ? 1 : 0]),
        );
        return [
          id,
          { type: 'choice', choice: options[0], probabilities, confidence: 1 },
        ];
      }
      const levels = Array.isArray(question.criteria) ? question.criteria : [];
      return [
        id,
        {
          type: 'score',
          score: 0,
          legend: Object.fromEntries(
            levels.map((label, index) => [String(index), label]),
          ),
          probabilities: Object.fromEntries(
            levels.map((_, index) => [String(index), index === 0 ? 1 : 0]),
          ),
          confidence: 1,
        },
      ];
    }),
  );
  return {
    model: input.model ?? recorded.model,
    answers,
    usage: recorded.usage,
  };
}
