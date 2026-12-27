// Firecrawl's search API (`POST https://api.firecrawl.dev/v1/search`) behind
// `websearch()`: a fleet's own web search, answered as Workers AI's websearch
// answers (`{ items: [{ url, title, description }], metadata: { query,
// requestId, latencyMs } }`, the shape `agents/websearch` reads), its failures
// as AI Gateway's.

import type { AiProvider, ProviderConfig, ProviderContext } from '../types';

type Config = Extract<ProviderConfig, { kind: 'firecrawl' }>;

/** Workers AI's limit: 10 by default, at most 20. */
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;

export function firecrawlProvider(
  config: Config,
  context: ProviderContext,
): AiProvider {
  const base = (config.baseUrl ?? 'https://api.firecrawl.dev').replace(
    /\/+$/,
    '',
  );
  return {
    async run(model) {
      throw new Error(
        `AI: Firecrawl runs no models (${model}); it is a websearch provider`,
      );
    },
    async websearch(request) {
      const started = Date.now();
      const limit = Math.min(
        Math.max(1, request.limit ?? DEFAULT_LIMIT),
        MAX_LIMIT,
      );
      const response = await context.fetch(`${base}/v1/search`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${context.secret(config.key)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          query: request.query,
          limit,
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        success?: boolean;
        data?: {
          url?: string;
          title?: string | null;
          description?: string | null;
          markdown?: string | null;
        }[];
        error?: string;
      } | null;
      if (!response.ok || body?.success === false || !Array.isArray(body?.data))
        // AI Gateway's own failure shape (agents/websearch reads it).
        return Response.json(
          {
            ok: false,
            error: {
              category: 'provider',
              code: 'web_search_provider_error',
              status: response.status,
              retryable: response.status >= 500 || response.status === 429,
              message: body?.error ?? `Firecrawl answered ${response.status}`,
            },
          },
          { status: response.ok ? 502 : response.status },
        );
      return Response.json({
        items: body.data.flatMap((result) => {
          if (typeof result.url !== 'string' || !result.url) return [];
          const description =
            result.description ?? result.markdown ?? undefined;
          return [
            {
              url: result.url,
              title: result.title || result.url,
              ...(description ? { description } : {}),
            },
          ];
        }),
        metadata: {
          query: request.query,
          requestId: crypto.randomUUID(),
          latencyMs: Date.now() - started,
        },
      });
    },
  };
}
