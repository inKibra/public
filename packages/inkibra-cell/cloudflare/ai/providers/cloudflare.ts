// Workers AI over its REST API (developers.cloudflare.com/api/resources/ai/):
// the provider for `@cf/…` models (and the others Cloudflare hosts, such as
// `typesafe/jev`), `models()`, `toMarkdown` and `websearch`, billed to the
// account whose token the fleet holds.
//
// - `POST /accounts/{id}/ai/run/{model}` with the inputs as JSON, or a
//   multipart body as given (`{ multipart: { body, contentType } }`); a
//   JSON answer is the envelope `{ success, result, errors }`, audio and
//   event streams come as themselves. With `gateway`, through AI Gateway
//   (`gateway.ai.cloudflare.com/v1/{id}/{gateway}/workers-ai/{model}`).
// - A `websocket` run is the same path as a WebSocket, its inputs as the
//   query (Nova-3's stream).
// - `GET …/ai/models/search`, `POST …/ai/tomarkdown`,
//   `GET …/ai/tomarkdown/supported`, `POST …/ai/websearch/`.

import { fromEnvelope } from '../errors';
import type {
  AiModelsSearchObject,
  AiProvider,
  ProviderConfig,
  ProviderContext,
} from '../types';

type Config = Extract<ProviderConfig, { kind: 'cloudflare' }>;

export function cloudflareProvider(
  config: Config,
  context: ProviderContext,
): AiProvider {
  const base = (
    config.baseUrl ?? 'https://api.cloudflare.com/client/v4'
  ).replace(/\/+$/, '');
  const account = `${base}/accounts/${encodeURIComponent(config.accountId)}`;
  const auth = () => ({
    authorization: `Bearer ${context.secret(config.token)}`,
  });

  /** The REST envelope's `result`, or its error as the binding throws it. */
  const result = async (response: Response): Promise<unknown> => {
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      result?: unknown;
    } | null;
    if (!response.ok || body?.success === false)
      throw fromEnvelope(response.status, body);
    return body?.result;
  };

  return {
    async run(model, _task, inputs, options) {
      const extra = (options.extraHeaders ?? {}) as Record<string, string>;
      const url =
        options.gateway === undefined
          ? `${account}/ai/run/${model}`
          : `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(config.accountId)}/${encodeURIComponent(options.gateway.id)}/workers-ai/${model}`;
      if (options.websocket === true) {
        const query = new URL(url);
        for (const [name, value] of Object.entries(inputs))
          query.searchParams.set(name, String(value));
        // `fetch` with `Upgrade: websocket` answers a 101 whose `webSocket` is the stream (outbound-websocket.ts).
        return await context.fetch(query, {
          headers: { ...auth(), ...extra, upgrade: 'websocket' },
          ...(options.signal ? { signal: options.signal } : {}),
        });
      }
      const multipart = inputs.multipart as
        { body?: BodyInit; contentType?: string } | undefined;
      const response = await context.fetch(url, {
        method: 'POST',
        headers: {
          ...auth(),
          ...extra,
          'content-type': multipart?.contentType ?? 'application/json',
        },
        // (A multipart body is read whole: it is small, and must arrive with the boundary its type names.)
        body:
          multipart !== undefined
            ? multipart.body === undefined
              ? null
              : await new Response(multipart.body).arrayBuffer()
            : JSON.stringify(inputs),
        ...(options.signal ? { signal: options.signal } : {}),
      } as RequestInit);
      const type = response.headers.get('content-type') ?? '';
      if (type.includes('application/json')) {
        // The model's own answer is the envelope's result.
        const value = await result(response);
        return Response.json(value, { status: response.status });
      }
      if (!response.ok) throw fromEnvelope(response.status, null);
      return response;
    },

    async models(params) {
      const url = new URL(`${account}/ai/models/search`);
      for (const [name, value] of Object.entries(params))
        if (value !== undefined) url.searchParams.set(name, String(value));
      return (await result(
        await context.fetch(url, { headers: auth() }),
      )) as AiModelsSearchObject[];
    },

    async toMarkdown(files, options) {
      const form = new FormData();
      for (const file of files) form.append('files', file.blob, file.name);
      if (options.conversionOptions !== undefined)
        form.append(
          'conversionOptions',
          JSON.stringify(options.conversionOptions),
        );
      return (await result(
        await context.fetch(`${account}/ai/tomarkdown`, {
          method: 'POST',
          headers: auth(),
          body: form,
        }),
      )) as Awaited<ReturnType<NonNullable<AiProvider['toMarkdown']>>>;
    },

    async supported() {
      return (await result(
        await context.fetch(`${account}/ai/tomarkdown/supported`, {
          headers: auth(),
        }),
      )) as {
        extension: string;
        mimeType: string;
      }[];
    },

    async websearch(request) {
      return await context.fetch(`${account}/ai/websearch/`, {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/json' },
        body: JSON.stringify({
          query: request.query,
          limit: request.limit,
          provider: request.provider,
          byokAlias: request.byokAlias,
          options: { gateway: { id: request.gatewayId } },
        }),
      });
    },
  };
}
