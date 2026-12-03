// Exa's search API (`POST https://api.exa.ai/search`) behind `websearch()`:
// a fleet's own web search, answered as Workers AI's websearch answers
// (`{ items: [{ url, title, description, lastModifiedDate, imageUrl,
// faviconUrl }], metadata: { query, requestId, latencyMs } }`, the shape
// `agents/websearch` reads), its failures as AI Gateway's.

import type { AiProvider, ProviderConfig, ProviderContext } from '../types';

type Config = Extract<ProviderConfig, { kind: 'exa' }>;

/** Workers AI's limit: 10 by default, at most 20. */
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
/** How much of a page a result's description carries. */
const DESCRIPTION_CHARS = 8000;

export function exaProvider(
  config: Config,
  context: ProviderContext,
): AiProvider {
  const base = (config.baseUrl ?? 'https://api.exa.ai').replace(/\/+$/, '');
  return {
    async run(model) {
      throw new Error(
        `AI: Exa runs no models (${model}); it is a websearch provider`,
      );
    },
    async websearch(request) {
      const started = Date.now();
      const limit = Math.min(
        Math.max(1, request.limit ?? DEFAULT_LIMIT),
        MAX_LIMIT,
      );
      const response = await context.fetch(`${base}/search`, {
        method: 'POST',
        headers: {
          'x-api-key': context.secret(config.key),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          query: request.query,
          numResults: limit,
          contents: { text: { maxCharacters: DESCRIPTION_CHARS } },
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        requestId?: string;
        results?: {
          url?: string;
          title?: string | null;
          text?: string;
          publishedDate?: string;
          image?: string;
          favicon?: string;
        }[];
        error?: string;
      } | null;
      if (!response.ok || body?.results === undefined)
        // AI Gateway's own failure shape (agents/websearch reads it).
        return Response.json(
          {
            ok: false,
            error: {
              category: 'provider',
              code: 'web_search_provider_error',
              status: response.status,
              retryable: response.status >= 500 || response.status === 429,
              message: body?.error ?? `Exa answered ${response.status}`,
            },
          },
          { status: response.ok ? 502 : response.status },
        );
      return Response.json({
        items: body.results.flatMap((result) =>
          result.url === undefined
            ? []
            : [
                {
                  url: result.url,
                  title: result.title ?? result.url,
                  ...(result.text ? { description: result.text } : {}),
                  ...(result.publishedDate
                    ? { lastModifiedDate: result.publishedDate }
                    : {}),
                  ...(result.image ? { imageUrl: result.image } : {}),
                  ...(result.favicon ? { faviconUrl: result.favicon } : {}),
                },
              ],
        ),
        metadata: {
          query: request.query,
          requestId: body.requestId ?? crypto.randomUUID(),
          latencyMs: Date.now() - started,
        },
      });
    },
  };
}
