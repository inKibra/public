// What the node's capabilities helper (helper.ts) answers: the fleet's AI
// and mail, run with the credentials the node holds and gave it. Requests
// come from the node, on behalf of an environment's binding (ai/node.ts,
// email.ts `nodeMailProvider`); the routes are ai/wire.ts's and
// `POST /mail/send` `{ provider?, message }` -> `{ messageId }`.

import type { Server, WebSocketHandler } from 'bun';
import { aiCatalog } from '../ai/catalog';
import {
  decodeInputs,
  failure,
  type RunCall,
  runFromParameter,
} from '../ai/wire';
import type { MarkdownDocument, Send } from '../ai/types';
import { NODE_SEND_PATH, type OutboundMail } from '../email';
import { mailProvider } from '../mail/providers';
import {
  asksForWebSocket,
  type Connect,
  netConnect,
  upgradeFetch,
} from '../outbound-websocket';
import type { OpenedCapabilities } from './spec';

/** A Workers WebSocket, as a provider's `websocket` run answers it. */
type WorkersSocket = EventTarget & {
  accept(): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
};
type Relay = { upstream: WorkersSocket };

/** How the helper reaches providers: `fetch`, with a WebSocket for an upgrade, and TCP (SMTP). */
export type Network = { send: Send; connect: Connect };
const network: Network = {
  send: (input, init) => {
    const request = new Request(input, init);
    return asksForWebSocket(request)
      ? upgradeFetch(netConnect, request)
      : fetch(request);
  },
  connect: netConnect,
};

/** A close code a peer may send (1005 and 1006 are only reported). */
const closable = (code: number | undefined) =>
  code === undefined || code === 1005 || code === 1006 ? 1000 : code;

export function capabilitiesServer(
  capabilities: OpenedCapabilities,
  { send, connect }: Network = network,
): {
  fetch(request: Request, server: Server<Relay>): Promise<Response | undefined>;
  websocket: WebSocketHandler<Relay>;
} {
  const secret = (name: string) => capabilities.values[name];
  const ai =
    capabilities.ai === undefined
      ? undefined
      : aiCatalog(capabilities.ai, secret, send);
  const mail = capabilities.mail;
  const needed = (name: string) => {
    const value = secret(name);
    if (value === undefined || value === '')
      throw new Error(`this fleet has no value for ${name}`);
    return value;
  };
  const providers = new Map(
    Object.entries(mail?.providers ?? {}).map(([name, config]) => [
      name,
      mailProvider(config, needed, connect),
    ]),
  );

  async function handleAi(
    request: Request,
    path: string,
    server: Server<Relay>,
  ): Promise<Response | undefined> {
    if (ai === undefined)
      return failure(
        new Error('AI: this fleet provides no AI (cell capabilities set)'),
        404,
      );
    if (path === '/ai/run' && request.method === 'GET') {
      // A WebSocket run: the provider's socket first, so that its refusal is the upgrade's answer.
      const parameter = new URL(request.url).searchParams.get('run') ?? '';
      const call = JSON.parse(runFromParameter(parameter)) as RunCall;
      const response = await ai.run(
        call.model,
        decodeInputs(call.inputs) as Record<string, unknown>,
        { ...call.options, websocket: true },
      );
      const upstream = (response as { webSocket?: WorkersSocket }).webSocket;
      if (response.status !== 101 || upstream === undefined) return response;
      if (server.upgrade(request, { data: { upstream } })) return undefined;
      upstream.close(1011, 'the node could not relay the socket');
      return failure(new Error('AI: the WebSocket upgrade failed'), 400);
    }
    if (request.method === 'GET' && path === '/ai/markdown/supported')
      return Response.json(await ai.supported());
    if (request.method !== 'POST')
      return failure(new Error(`${path}: POST`), 405);
    switch (path) {
      case '/ai/run': {
        const call = (await request.json()) as RunCall;
        return await ai.run(
          call.model,
          decodeInputs(call.inputs) as Record<string, unknown>,
          { ...call.options, signal: request.signal },
        );
      }
      case '/ai/models':
        return Response.json(await ai.models(await request.json()));
      case '/ai/markdown': {
        const form = await request.formData();
        const files: MarkdownDocument[] = [];
        for (let n = 0; ; n++) {
          const file = form.get(`file${n}`);
          if (!(file instanceof File)) break;
          files.push({ name: file.name, blob: file });
        }
        const options = form.get('options');
        return Response.json(
          await ai.toMarkdown(
            files,
            typeof options === 'string' ? JSON.parse(options) : {},
          ),
        );
      }
      case '/ai/websearch':
        return await ai.websearch(await request.json());
    }
    return failure(new Error(`${path}: no such operation`), 404);
  }

  async function handleMail(request: Request): Promise<Response> {
    const { provider, message } = (await request.json()) as {
      provider?: string;
      message: OutboundMail;
    };
    const names = [...providers.keys()];
    const name =
      provider ?? mail?.default ?? (names.length === 1 ? names[0] : undefined);
    const chosen = name === undefined ? undefined : providers.get(name);
    if (chosen === undefined)
      return Response.json(
        {
          message:
            names.length === 0
              ? 'this fleet sends no mail (cell capabilities set)'
              : provider === undefined
                ? `this fleet has several mail providers (${names.join(', ')}) and no default: the binding names one`
                : `this fleet has no mail provider ${JSON.stringify(provider)} (it has ${names.join(', ')})`,
        },
        { status: 404 },
      );
    try {
      return Response.json(await chosen.send(message));
    } catch (error) {
      const code =
        error instanceof Error && 'code' in error ? error.code : undefined;
      return Response.json(
        {
          message: error instanceof Error ? error.message : String(error),
          ...(typeof code === 'string' ? { code } : {}),
        },
        { status: typeof code === 'string' ? 422 : 502 },
      );
    }
  }

  return {
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      try {
        if (path.startsWith('/ai/'))
          return await handleAi(request, path, server);
        if (path === NODE_SEND_PATH && request.method === 'POST')
          return await handleMail(request);
        return failure(new Error(`${path}: no such capability`), 404);
      } catch (error) {
        return failure(error);
      }
    },
    websocket: {
      open(ws) {
        const { upstream } = ws.data;
        upstream.addEventListener('message', (event) => {
          ws.send((event as MessageEvent<string | ArrayBuffer>).data);
        });
        upstream.addEventListener('close', (event) => {
          const closed = event as CloseEvent;
          ws.close(closable(closed.code), closed.reason);
        });
        upstream.addEventListener('error', () => ws.close(1011));
        upstream.accept();
      },
      message(ws, data) {
        ws.data.upstream.send(data);
      },
      close(ws, code, reason) {
        try {
          ws.data.upstream.close(closable(code), reason);
        } catch {
          // (Already closed by the provider.)
        }
      },
    },
  };
}
