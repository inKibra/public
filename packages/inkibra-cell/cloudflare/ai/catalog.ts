// The fleet's AI catalog: the providers behind `env.AI`, run by the node
// (capabilities/helper.ts) with the credentials the node holds
// (docs/environments.md, "AI"). An app's binding reaches it through the
// node (node.ts); no app process holds a provider or its credentials.
//
//   { "providers": { "cloudflare": { "kind": "cloudflare", "accountId": "…", "token": "CF_AI_TOKEN" },
//                    "aws": { "kind": "aws", "region": "us-east-1", "accessKeyId": "AWS_AI_KEY", "secretAccessKey": "AWS_AI_SECRET" } },
//     "models": { "amazon.nova-lite-v1:0": { "provider": "aws", "task": "Text Generation" } },
//     "toMarkdown": "aws", "websearch": "exa" }
//
// - `run(model, inputs, options)`: a model the catalog names runs on its
//   provider; any other id goes to the Cloudflare provider when the fleet
//   has one (`@cf/…`, `typesafe/jev`), which Cloudflare checks; with none,
//   it is Workers AI's `5007: No such model … or task`. An
//   `@inkibra/encoders/…` id is the node's own embedding model
//   (providers/encoders.ts) and never goes to Cloudflare. It answers the
//   provider's raw response (binding.ts makes it what Workers AI answers).
// - `models(params)`: what the catalog offers (its own rows and the
//   Cloudflare provider's catalog), in Workers AI's shapes and task names.
// - `toMarkdown(files)`, `supported()`, `websearch()`: on the provider the
//   catalog names (Cloudflare's by default).
//
// A credential is a name (`token: "CF_AI_TOKEN"`): the node's value of it,
// read when a provider is called.

import { AI_ERROR } from './errors';
import { cloudflareProvider } from './providers/cloudflare';
import { awsProvider } from './providers/aws';
import { deepgramProvider } from './providers/deepgram';
import { ENCODERS_PREFIX, encodersProvider } from './providers/encoders';
import { exaProvider } from './providers/exa';
import { firecrawlProvider } from './providers/firecrawl';
import { typesafeProvider } from './providers/typesafe';
import { AI_TASKS, type AiTask } from './tasks';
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

/** What `env.AI` asks of the fleet's AI: the catalog itself (on the node), or the node, from an app (node.ts). */
export type AiBackend = {
  /** The model's raw response, as `returnRawResponse` gives it (a 101 with `webSocket` for a `websocket` run). */
  run(
    model: string,
    inputs: Record<string, unknown>,
    options: RunOptions,
  ): Promise<Response>;
  models(params: AiModelsSearchParams): Promise<AiModelsSearchObject[]>;
  toMarkdown(
    files: MarkdownDocument[],
    options: Record<string, unknown>,
  ): Promise<ConversionResponse[]>;
  supported(): Promise<{ extension: string; mimeType: string }[]>;
  websearch(request: WebSearchRequest): Promise<Response>;
};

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
    case 'encoders':
      return encodersProvider(config, context);
  }
}

/** A stable UUID-shaped id for a catalog row (Workers AI's model ids are UUIDs). */
const rowId = (name: string): string => {
  const hex = new Bun.CryptoHasher('sha256')
    .update(`cell-ai-model\u0000${name}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export class AiCatalog implements AiBackend {
  readonly #spec: AiSpec;
  readonly #providers = new Map<string, AiProvider>();
  readonly #context: ProviderContext;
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

  /** The name of the fleet's provider of a kind, if it has one. */
  #ofKind(kind: ProviderConfig['kind']): string | undefined {
    return Object.entries(this.#spec.providers).find(
      ([, config]) => config.kind === kind,
    )?.[0];
  }

  /** The Cloudflare provider's name, if the fleet has one. */
  #cloudflare(): string | undefined {
    return this.#ofKind('cloudflare');
  }

  /** The provider of an id with no row: the node's own for its ids, Cloudflare's for any other. */
  #unlisted(model: string): string | undefined {
    return model.startsWith(ENCODERS_PREFIX)
      ? this.#ofKind('encoders')
      : this.#cloudflare();
  }

  async run(
    model: string,
    inputs: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<Response> {
    options.signal?.throwIfAborted();
    const row = this.#spec.models?.[model];
    const name = row?.provider ?? this.#unlisted(model);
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
    return await this.#provider(name).run(
      row?.model ?? model,
      row?.task,
      spoken,
      options,
    );
  }

  async models(
    params: AiModelsSearchParams = {},
  ): Promise<AiModelsSearchObject[]> {
    const kindOf = (name: string) => this.#spec.providers[name]?.kind ?? name;
    const listed = (
      name: string,
      row: {
        task: AiTask;
        description?: string;
        properties?: AiModelsSearchObject['properties'];
      },
      provider: string,
    ): AiModelsSearchObject => {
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
          { property_id: 'provider', value: kindOf(provider) },
          ...(row.properties ?? []),
        ],
      };
    };
    const rows = this.#spec.models ?? {};
    const own = Object.entries(rows).map(([name, row]) =>
      listed(name, row, row.provider),
    );
    // What a provider serves under ids of its own (the node's embedding models), unless a row has the id.
    for (const name of Object.keys(this.#spec.providers)) {
      // A provider that cannot list (a node without the embeddings helper)
      // lists nothing; the others' models are still there to find.
      const served = await Promise.resolve(this.#provider(name).catalog?.())
        .then((rows) => rows ?? [])
        .catch(() => []);
      for (const row of served)
        if (rows[row.name] === undefined) own.push(listed(row.name, row, name));
    }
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
    // With Cloudflare's catalog after them, the fleet's own rows come once,
    // before its first page: Cloudflare pages only what is its own.
    if (cloudflare !== undefined)
      return (params.page ?? 1) <= 1 ? [...matching, ...theirs] : theirs;
    const all = matching;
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

  async toMarkdown(
    files: MarkdownDocument[],
    options: Record<string, unknown> = {},
  ): Promise<ConversionResponse[]> {
    const converter = this.#converter();
    if (converter.toMarkdown === undefined)
      throw new Error('AI: this fleet’s toMarkdown provider converts nothing');
    return await converter.toMarkdown(files, options);
  }

  async supported(): Promise<{ extension: string; mimeType: string }[]> {
    const converter = this.#converter();
    if (converter.supported === undefined)
      throw new Error('AI: this fleet’s converter lists no formats');
    return await converter.supported();
  }

  async websearch(request: WebSearchRequest): Promise<Response> {
    const name = this.#spec.websearch ?? this.#cloudflare();
    const searcher = name === undefined ? undefined : this.#provider(name);
    if (searcher?.websearch === undefined)
      throw new Error('AI: websearch has no provider in this fleet');
    return await searcher.websearch(request);
  }
}

/** The catalog with its credentials: `secret` answers the value of a name the providers give. */
export function aiCatalog(
  spec: AiSpec,
  secret: (name: string) => string | undefined,
  send: Send = (input, init) => fetch(input, init),
): AiCatalog {
  return new AiCatalog(spec, {
    secret: (name) => {
      const value = secret(name);
      if (value === undefined || value === '')
        throw new Error(`AI: this fleet has no value for ${name}`);
      return value;
    },
    fetch: send,
  });
}
