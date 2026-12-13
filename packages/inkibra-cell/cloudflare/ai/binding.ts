// `env.AI` on Cell: Cloudflare's `Ai` binding over a fleet's catalog of
// providers (docs/environments.md, "AI").
//
//   { "$binding": "ai",
//     "providers": { "cloudflare": { "kind": "cloudflare", "accountId": "…", "token": "CF_AI_TOKEN" },
//                    "aws": { "kind": "aws", "region": "us-east-1", "accessKeyId": "AWS_AI_KEY", "secretAccessKey": "AWS_AI_SECRET" } },
//     "models": { "amazon.nova-lite-v1:0": { "provider": "aws", "task": "Text Generation" } },
//     "toMarkdown": "aws", "websearch": "exa" }
//
// - `run(model, inputs, options)`: a model the catalog names runs on its
//   provider; any other id goes to the Cloudflare provider when the fleet
//   has one (`@cf/…`, `typesafe/jev`), which Cloudflare checks; with none,
//   it is Workers AI's `5007: No such model … or task`. Every provider
//   answers the model's raw response; `returnRawResponse` hands it over, a
//   `websocket` run its 101, and otherwise it becomes what Workers AI's
//   binding answers: a JSON body parsed, audio and event streams as a
//   `ReadableStream`.
// - `models(params)`: what the catalog offers (its own rows and the
//   Cloudflare provider's catalog), in Workers AI's shapes and task names.
// - `toMarkdown(files)` / `toMarkdown().transform|supported`, `websearch()`:
//   on the provider the configuration names (Cloudflare's by default).
// - `gateway(id)`, `aiSearch()`, `autorag()`: not provided (a
//   `CapabilityError` that says so).
//
// Credentials are env entries the configuration names (the environment's
// secrets), read when a provider is called.

import { AI_ERROR } from './errors';
import { cloudflareProvider } from './providers/cloudflare';
import { awsProvider } from './providers/aws';
import { deepgramProvider } from './providers/deepgram';
import { exaProvider } from './providers/exa';
import { firecrawlProvider } from './providers/firecrawl';
import { typesafeProvider } from './providers/typesafe';
import { AI_TASKS } from './tasks';
import type {
  AiModelsSearchObject,
  AiModelsSearchParams,
  AiProvider,
  AiSpec,
  ConversionResponse,
  MarkdownDocument,
  ProviderConfig,
  ProviderContext,
  RunOptions,
  Send,
  WebSearchRequest,
} from './types';

export type { AiSpec } from './types';

function provider(
  config: ProviderConfig,
  context: ProviderContext,
): AiProvider {
  switch (config.kind) {
    case 'cloudflare':
      return cloudflareProvider(config, context);
    case 'aws':
      return awsProvider(config, context);
    case 'deepgram':
      return deepgramProvider(config, context);
    case 'exa':
      return exaProvider(config, context);
    case 'firecrawl':
      return firecrawlProvider(config, context);
    case 'typesafe':
      return typesafeProvider(config, context);
  }
}

/** A stable UUID-shaped id for a catalog row (Workers AI's model ids are UUIDs). */
const rowId = (name: string): string => {
  const hex = new Bun.CryptoHasher('sha256')
    .update(`cell-ai-model\u0000${name}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** What a raw response is when `run` is not asked for it raw: Workers AI's post-processing. */
async function processed(response: Response): Promise<unknown> {
  const type = response.headers.get('content-type') ?? '';
  if (type.includes('application/json')) return await response.json();
  if (response.body === null) return null;
  return response.body;
}

export class CellAi {
  readonly #spec: AiSpec;
  readonly #providers = new Map<string, AiProvider>();
  readonly #context: ProviderContext;
  /** Workers AI's id of the gateway log of the last run through a gateway; none here. */
  aiGatewayLogId: string | null = null;

  constructor(spec: AiSpec, context: ProviderContext) {
    this.#spec = spec;
    this.#context = context;
  }

  #provider(name: string): AiProvider {
    let made = this.#providers.get(name);
    if (made === undefined) {
      const config = this.#spec.providers[name];
      if (config === undefined)
        throw new Error(
          `AI: no provider ${JSON.stringify(name)} is configured`,
        );
      made = provider(config, this.#context);
      this.#providers.set(name, made);
    }
    return made;
  }

  /** The Cloudflare provider's name, if the fleet has one. */
  #cloudflare(): string | undefined {
    return Object.entries(this.#spec.providers).find(
      ([, config]) => config.kind === 'cloudflare',
    )?.[0];
  }

  async run(
    model: string,
    inputs: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<unknown> {
    options.signal?.throwIfAborted();
    const row = this.#spec.models?.[model];
    const name = row?.provider ?? this.#cloudflare();
    if (name === undefined) throw AI_ERROR.noSuchModel(model);
    const voices = row?.voices;
    const given = inputs ?? {};
    const spoken =
      voices === undefined
        ? given
        : {
            ...given,
            speaker:
              voices[String(given.speaker ?? '')] ??
              voices['*'] ??
              given.speaker,
          };
    const response = await this.#provider(name).run(
      row?.model ?? model,
      row?.task,
      spoken,
      options,
    );
    if (options.websocket === true || options.returnRawResponse === true)
      return response;
    return await processed(response);
  }

  async models(
    params: AiModelsSearchParams = {},
  ): Promise<AiModelsSearchObject[]> {
    const own: AiModelsSearchObject[] = Object.entries(
      this.#spec.models ?? {},
    ).map(([name, row]) => {
      const task = AI_TASKS[row.task];
      return {
        id: rowId(name),
        source: 1,
        name,
        description: row.description ?? '',
        task: {
          id: task.id,
          name: row.task,
          description: task.description ?? '',
        },
        tags: [],
        properties: [
          {
            property_id: 'provider',
            value: this.#spec.providers[row.provider]?.kind ?? row.provider,
          },
        ],
      };
    });
    const search = params.search?.toLowerCase();
    const matching = own.filter(
      (row) =>
        (params.task === undefined ||
          row.task.name === params.task ||
          row.task.id === params.task) &&
        (params.author === undefined ||
          row.name.split('/').at(-2)?.replace('@', '') === params.author) &&
        (search === undefined ||
          row.name.toLowerCase().includes(search) ||
          row.description.toLowerCase().includes(search)),
    );
    const cloudflare = this.#cloudflare();
    const theirs =
      cloudflare === undefined
        ? []
        : ((await this.#provider(cloudflare).models?.(params)) ?? []);
    const all = [...matching, ...theirs];
    if (cloudflare !== undefined) return all;
    // (Cloudflare pages its own catalog; Cell pages the rows it adds the same way.)
    const perPage = params.per_page ?? all.length;
    const page = Math.max(1, params.page ?? 1);
    return all.slice((page - 1) * perPage, page * perPage);
  }

  #converter(): AiProvider {
    const name = this.#spec.toMarkdown ?? this.#cloudflare();
    if (name === undefined)
      throw new Error('AI: toMarkdown has no provider in this fleet');
    return this.#provider(name);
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
        supported: async () => {
          const converter = this.#converter();
          if (converter.supported === undefined)
            throw new Error('AI: this fleet’s converter lists no formats');
          return await converter.supported();
        },
      };
    const converter = this.#converter();
    if (converter.toMarkdown === undefined)
      throw new Error('AI: this fleet’s toMarkdown provider converts nothing');
    const many = Array.isArray(files);
    return converter
      .toMarkdown(many ? files : [files], options)
      .then((converted) => (many ? converted : converted[0]));
  }

  async websearch(request: WebSearchRequest): Promise<Response> {
    const name = this.#spec.websearch ?? this.#cloudflare();
    const searcher = name === undefined ? undefined : this.#provider(name);
    if (searcher?.websearch === undefined)
      throw new Error('AI: websearch has no provider in this fleet');
    return await searcher.websearch(request);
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

/** `env.AI` from its configuration; `env` holds the secrets the providers name. */
export function aiBinding(
  spec: AiSpec,
  env: () => Readonly<Record<string, unknown>>,
  send: Send = (input, init) => fetch(input, init),
): CellAi {
  return new CellAi(spec, {
    secret: (name) => {
      const value = env()[name];
      if (typeof value !== 'string' || value === '')
        throw new Error(`AI: the secret ${name} is not in this env`);
      return value;
    },
    fetch: send,
  });
}
