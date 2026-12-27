// A probe Worker built from GitSpace's own code, uploaded to the fleet
// through the org service as GitSpace's platform uploads a tenant: it runs
// GitSpace's Artifacts code store (packages/runtime-workspace-do,
// unchanged) against the fleet's Artifacts, and lists the fleet's AI
// catalog through `env.AI.models()` (GitSpace's account Worker itself never
// calls `models()`).
//
// Built by drills/gitspace.ts with GitSpace's checkout on the path
// (`GITSPACE_ARTIFACTS`, its artifacts.ts).

// @ts-expect-error: GitSpace's module, resolved at build from its checkout.
import { ArtifactsCodeStore, projectCode } from 'gitspace-artifacts';
// GitSpace's AI services as its account Worker calls them, on the binding (resolved at build from its checkout).
// @ts-expect-error: GitSpace's module.
import { createDocumentMarkdown } from 'gitspace-account/document-markdown';
// @ts-expect-error: GitSpace's module.
import { workersAiImage } from 'gitspace-account/workers-ai-images';
// @ts-expect-error: GitSpace's module.
import * as decisions from 'gitspace-account/workers-ai-decisions';
// @ts-expect-error: GitSpace's module.
import { DEFAULT_IMAGES_SELECTOR } from 'gitspace-account/@gitspace/protocol/inference';
// @ts-expect-error: GitSpace's module.
import { runProfileDecision } from 'gitspace-account/@gitspace/runtime-core/inference';
// @ts-expect-error: GitSpace's dependency.
import { fetchWeb } from 'gitspace-account/agents/webfetch';
// @ts-expect-error: GitSpace's dependency.
import { createAIWebSearch } from 'gitspace-account/agents/websearch';
import { SPEECH_TEXT } from '../ai/speech';

type Env = {
  WATCHDOG_EMAIL: { send(message: unknown): Promise<{ messageId: string }> };
  WATCHDOG_EMAIL_FROM: string;
  WATCHDOG_EMAIL_TO: string;
  ARTIFACTS: unknown;
  AI: {
    models(
      params?: Record<string, unknown>,
    ): Promise<{ name: string; task: { name: string } }[]>;
    run(
      model: string,
      inputs: Record<string, unknown>,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
  };
};

/**
 * A one-page PDF whose page says `text` (Helvetica), as a real document
 * reader reads one: what a deployed fleet's toMarkdown (Textract) converts.
 */
function onePagePdf(text: string): Uint8Array {
  const escaped = text.replace(/[\\()]/g, (char) => `\\${char}`);
  const content = `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

/** Speech for `text` (the Aura-2 model id), and what Nova-3 hears of it again. */
async function roundtrip(env: Env, text: string) {
  const spoken = (await env.AI.run(
    '@cf/deepgram/aura-2-en',
    { text, speaker: 'luna', encoding: 'linear16' },
    { returnRawResponse: true },
  )) as Response;
  const audio = new Uint8Array(await spoken.arrayBuffer());
  return {
    spoken: {
      status: spoken.status,
      contentType: spoken.headers.get('content-type'),
      bytes: audio.length,
    },
    heard: await dictate(env, audio),
  };
}

/** What Nova-3 (its model id, over its WebSocket protocol) hears of 16 kHz mono linear16 `audio`. */
async function dictate(env: Env, audio: Uint8Array): Promise<string> {
  const opened = (await env.AI.run(
    '@cf/deepgram/nova-3',
    { encoding: 'linear16', sample_rate: 16000 },
    { websocket: true },
  )) as Response & {
    webSocket: {
      accept(): void;
      send(data: string | Uint8Array): void;
      addEventListener(type: string, listener: (event: any) => void): void;
    };
  };
  const socket = opened.webSocket;
  socket.accept();
  const heard: string[] = [];
  const closed = new Promise<void>((resolve) => {
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        type?: string;
        is_final?: boolean;
        channel?: { alternatives?: { transcript?: string }[] };
      };
      const said = message.channel?.alternatives?.[0]?.transcript ?? '';
      if (
        message.type === 'Results' &&
        message.is_final === true &&
        said !== ''
      )
        heard.push(said);
    });
    socket.addEventListener('close', () => resolve());
  });
  // A tenth of a second at a time, as a microphone sends it.
  for (let at = 0; at < audio.length; at += 3200)
    socket.send(audio.subarray(at, Math.min(at + 3200, audio.length)));
  socket.send(JSON.stringify({ type: 'Finalize' }));
  socket.send(JSON.stringify({ type: 'CloseStream' }));
  await Promise.race([closed, new Promise((done) => setTimeout(done, 30_000))]);
  return heard.join(' ');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/artifacts') {
        const code = new ArtifactsCodeStore(env.ARTIFACTS);
        // GitSpace names a project's code by its ProjectCode (`projectCode`).
        const project = await code.ensureEmptyProject(
          projectCode('probe'),
          'main',
        );
        const workspace = await code.forkWorkspace('probe', 'w1');
        const credentials = await code.credentials('workspace-w1', 'read');
        const head = await code.resolveRef('workspace-w1', 'refs/heads/main');
        return Response.json({ project, workspace, credentials, head });
      }
      // GitSpace's platform watchdog's mail, in its own call's shape (packages/platform/src/spend-digest.ts).
      // Each AI service GitSpace's agent tools and attachments use, through GitSpace's own functions on env.AI.
      if (url.pathname === '/services') {
        const attempt = async (work: () => Promise<unknown>) => {
          try {
            return { ok: await work() };
          } catch (error) {
            return { error: String(error) };
          }
        };
        // (`?real`: a PDF a real reader reads, for a deployed fleet's Textract.)
        const pdf = url.searchParams.has('real')
          ? onePagePdf('Cell converts this PDF.')
          : new TextEncoder().encode('%PDF-1.4 drill');
        return Response.json({
          markdown: await attempt(() =>
            createDocumentMarkdown(null, env.AI)(
              'doc.pdf',
              pdf,
              'application/pdf',
            ),
          ),
          image: await attempt(async () => {
            // (The model as this GitSpace names it.)
            const model = DEFAULT_IMAGES_SELECTOR.replace(/^cloudflare\//u, '');
            const image = await workersAiImage(env.AI, model, {
              prompt: 'A single cell, drawn in ink',
            });
            return { mimeType: image.mimeType, bytes: image.data.length };
          }),
          decision: await attempt(async () =>
            runProfileDecision(
              null,
              {
                state: 'The drill asks whether Cell runs GitSpace unmodified.',
                questions: {
                  unmodified: {
                    type: 'bool',
                    instructions: 'Does Cell run it unmodified?',
                  },
                },
              },
              // (GitSpace since December 3 chooses among the models the binding lists.)
              'workersAiDecisionService' in decisions
                ? await decisions.workersAiDecisionService(env.AI, {})
                : {
                    settings: {},
                    cloudflare: decisions.workersAiDecisions(env.AI),
                  },
            ),
          ),
          search: await attempt(() =>
            createAIWebSearch({ binding: env.AI, provider: 'ceramic' }).search({
              query: 'Cloudflare Durable Objects',
              limit: 3,
            }),
          ),
          fetch: await attempt(async () => {
            const page = await fetchWeb(
              { url: 'https://example.com/' },
              { binding: env.AI, fetch },
            );
            return {
              status: page.status,
              contentType: page.contentType,
              via: page.via,
              content: String(page.content).slice(0, 300),
            };
          }),
        });
      }
      if (url.pathname === '/speech') {
        const spoken = (await env.AI.run(
          '@cf/deepgram/aura-2-en',
          { text: 'GitSpace runs on Cell.', speaker: 'luna', encoding: 'mp3' },
          { returnRawResponse: true },
        )) as Response;
        return Response.json({
          status: spoken.status,
          contentType: spoken.headers.get('content-type'),
          bytes: (await spoken.arrayBuffer()).byteLength,
        });
      }
      if (url.pathname === '/roundtrip')
        return Response.json(await roundtrip(env, SPEECH_TEXT));
      // A recording's audio (the request's body: drills/fixtures/ai/speech.pcm), as dictation sends it.
      if (url.pathname === '/dictate' && request.method === 'POST') {
        const audio = new Uint8Array(await request.arrayBuffer());
        return Response.json({
          bytes: audio.length,
          heard: await dictate(env, audio),
        });
      }
      if (url.pathname === '/mail') {
        const sent = await env.WATCHDOG_EMAIL.send({
          from: { email: env.WATCHDOG_EMAIL_FROM, name: 'GitSpace watchdog' },
          to: env.WATCHDOG_EMAIL_TO,
          subject: 'Spend digest',
          text: 'Durable Objects: $0.00 since midnight.',
        });
        return Response.json(sent);
      }
      if (url.pathname === '/models')
        return Response.json(
          (await env.AI.models()).map((model) => ({
            name: model.name,
            task: model.task.name,
          })),
        );
      return new Response('probe', { status: 200 });
    } catch (error) {
      return Response.json(
        {
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
        },
        { status: 500 },
      );
    }
  },
};
