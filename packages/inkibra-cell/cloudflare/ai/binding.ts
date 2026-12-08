// `env.AI` on Cell: Cloudflare's `Ai` binding over the fleet's AI
// (docs/environments.md, "AI"). An app binds it as on Cloudflare, by name
// alone (`{ "$binding": "ai" }`, Wrangler's `"ai": { "binding": "AI" }`);
// the fleet's catalog (catalog.ts) and its credentials are the node's, and
// the binding reaches them through the node (node.ts).
//
// - `run(model, inputs, options)`: the model's raw response, as
//   `returnRawResponse` hands it over, a `websocket` run its 101, and
//   otherwise what Workers AI's binding answers: a JSON body parsed, audio
//   and event streams as a `ReadableStream`.
// - `models(params)`: what the fleet's catalog offers, in Workers AI's
//   shapes and task names.
// - `toMarkdown(files)` / `toMarkdown().transform|supported`, `websearch()`.
// - `gateway(id)`, `aiSearch()`, `autorag()`: not provided (they say so).

import type { AiBackend } from './catalog';
import type {
  AiModelsSearchObject,
  AiModelsSearchParams,
  ConversionResponse,
  MarkdownDocument,
  RunOptions,
  WebSearchRequest,
} from './types';

export type { AiSpec } from './types';

/** What a raw response is when `run` is not asked for it raw: Workers AI's post-processing. */
async function processed(response: Response): Promise<unknown> {
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('application/json')) return await response.json();
  if (response.body === null) return null;
  return response.body;
}

export class CellAi {
  readonly #backend: AiBackend;
  /** Workers AI's id of the gateway log of the last run through a gateway; none here. */
  aiGatewayLogId: string | null = null;

  constructor(backend: AiBackend) {
    this.#backend = backend;
  }

  async run(
    model: string,
    inputs: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<unknown> {
    options.signal?.throwIfAborted();
    const response = await this.#backend.run(model, inputs ?? {}, options);
    if (options.websocket === true || options.returnRawResponse === true)
      return response;
    return await processed(response);
  }

  async models(
    params: AiModelsSearchParams = {},
  ): Promise<AiModelsSearchObject[]> {
    return await this.#backend.models(params);
  }

  toMarkdown(): {
    transform: CellAi['toMarkdown'];
    supported(): Promise<{ extension: string; mimeType: string }[]>;
  };
  toMarkdown(
    files: MarkdownDocument[],
    options?: Record<string, unknown>,
  ): Promise<ConversionResponse[]>;
  toMarkdown(
    files: MarkdownDocument,
    options?: Record<string, unknown>,
  ): Promise<ConversionResponse>;
  toMarkdown(
    files?: MarkdownDocument | MarkdownDocument[],
    options: Record<string, unknown> = {},
  ): unknown {
    if (files === undefined)
      return {
        transform: (
          more: MarkdownDocument | MarkdownDocument[],
          moreOptions?: Record<string, unknown>,
        ) => this.toMarkdown(more as MarkdownDocument[], moreOptions),
        supported: () => this.#backend.supported(),
      };
    const many = Array.isArray(files);
    return this.#backend
      .toMarkdown(many ? files : [files], options)
      .then((converted) => (many ? converted : converted[0]));
  }

  async websearch(request: WebSearchRequest): Promise<Response> {
    return await this.#backend.websearch(request);
  }

  gateway(_gatewayId: string): never {
    throw new Error(
      'AI: gateway() is not provided on Cell (docs/environments.md, "AI")',
    );
  }
  aiSearch(): never {
    throw new Error(
      'AI: aiSearch() is not provided on Cell (docs/environments.md, "AI")',
    );
  }
  autorag(_id: string): never {
    throw new Error(
      'AI: autorag() is not provided on Cell (docs/environments.md, "AI")',
    );
  }
}

/** `env.AI` over the fleet's AI: the node's (node.ts), or a catalog itself (catalog.ts). */
export function aiBinding(backend: AiBackend): CellAi {
  return new CellAi(backend);
}
