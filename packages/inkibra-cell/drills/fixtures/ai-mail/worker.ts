// A Worker that uses `env.AI` and `env.EMAIL` as GitSpace does, from its
// handler and from a Durable Object (drills/ai-mail.ts runs it on a Cell
// node, its providers stand-ins on the machine).

import { DurableObject } from 'cloudflare:workers';

type Ai = {
  run(
    model: string,
    inputs: unknown,
    options?: Record<string, unknown>,
  ): Promise<any>;
  models(params?: Record<string, unknown>): Promise<any[]>;
  toMarkdown(files: unknown): Promise<any>;
  websearch(request: Record<string, unknown>): Promise<Response>;
};
type Email = { send(message: unknown): Promise<{ messageId: string }> };
type Env = {
  AI: Ai;
  EMAIL: Email;
  RESTRICTED: Email;
  ASSISTANT: DurableObjectNamespace;
};

async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try {
    return { value: await work() };
  } catch (error) {
    return {
      threw: (error as Error).constructor.name,
      name: (error as Error).name,
      message: (error as Error).message,
      code: (error as { code?: string }).code ?? null,
    };
  }
}

/** What the drill asks: each answers JSON. */
async function ask(path: string, env: Env): Promise<unknown> {
  switch (path) {
    case '/speech': {
      const raw = (await env.AI.run(
        '@cf/deepgram/aura-2-en',
        { text: 'Hello', speaker: 'luna', encoding: 'mp3' },
        { returnRawResponse: true },
      )) as Response;
      return {
        status: raw.status,
        type: raw.headers.get('content-type'),
        bytes: (await raw.arrayBuffer()).byteLength,
      };
    }
    case '/whisper':
      return await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
        audio: btoa('RIFF'),
      });
    case '/nova': {
      const response = (await env.AI.run(
        '@cf/deepgram/nova-3',
        { encoding: 'linear16', sample_rate: '16000', interim_results: 'true' },
        { websocket: true },
      )) as Response & { webSocket: WebSocket };
      const socket = response.webSocket;
      socket.accept();
      const messages: unknown[] = [];
      const closed = new Promise<number>((resolve) =>
        socket.addEventListener('close', (event) => resolve(event.code)),
      );
      socket.addEventListener('message', (event) =>
        messages.push(JSON.parse(String(event.data))),
      );
      socket.send(new Uint8Array(3200));
      socket.send(JSON.stringify({ type: 'CloseStream' }));
      return {
        status: response.status,
        closed: await closed,
        types: messages.map((message) => (message as { type: string }).type),
      };
    }
    case '/markdown':
      return await env.AI.toMarkdown([
        {
          name: 'page.html',
          blob: new Blob(['<h1>Heading</h1>'], { type: 'text/html' }),
        },
      ]);
    case '/search': {
      const response = await env.AI.websearch({
        gatewayId: 'default',
        query: 'Cell',
        limit: 2,
      });
      return { status: response.status, body: await response.json() };
    }
    case '/models':
      return (await env.AI.models({ task: 'Text-to-Speech' })).map(
        (model) => model.name,
      );
    case '/unknown':
      return await caught(() => env.AI.run('@cf/nobody/no-such-model', {}));
    case '/mail':
      return await env.EMAIL.send({
        from: { email: 'noreply@cell.example', name: 'Cell' },
        to: 'alice@example.com',
        bcc: 'dave@example.com',
        subject: 'From a Worker on Cell',
        text: 'Hello.',
        attachments: [
          {
            content: btoa('%PDF'),
            filename: 'a.pdf',
            type: 'application/pdf',
            disposition: 'attachment',
          },
        ],
      });
    case '/mail-refused':
      return await caught(() =>
        env.RESTRICTED.send({
          from: 'noreply@cell.example',
          to: 'alice@example.com',
          subject: 's',
          text: 't',
        }),
      );
    default:
      return null;
  }
}

/** The same, from a Durable Object (its namespace's outbound hosts and secrets). */
export class Assistant extends DurableObject<Env> {
  ask(path: string) {
    return ask(path, this.env);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/object/'))
      return Response.json(
        await env.ASSISTANT.getByName('one').ask(
          url.pathname.slice('/object'.length),
        ),
      );
    const answer = await ask(url.pathname, env);
    return answer === null
      ? new Response('no such question', { status: 404 })
      : Response.json(answer);
  },
};
