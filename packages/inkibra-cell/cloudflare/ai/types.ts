// The AI binding's configuration (`{ $binding: 'ai', ... }`, a fleet's,
// with its providers' credentials named, never inlined) and the provider
// adapter interface every provider implements (binding.ts).

import type { AiTask } from './tasks';

/** Where a provider's credential is: the name of an env entry (a secret of the environment). */
export type SecretName = string;

export type ProviderConfig =
  | {
      kind: 'cloudflare';
      accountId: string;
      /** A token with Workers AI (and AI Gateway, for websearch) permissions. */
      token: SecretName;
      baseUrl?: string;
    }
  | {
      kind: 'aws';
      region: string;
      accessKeyId: SecretName;
      secretAccessKey: SecretName;
      sessionToken?: SecretName;
      /** Endpoints by service (`bedrock-runtime`, `polly`, `transcribestreaming`, `textract`): a fake in tests. */
      endpoints?: Readonly<Record<string, string>>;
    }
  | { kind: 'deepgram'; key: SecretName; baseUrl?: string }
  | { kind: 'exa'; key: SecretName; baseUrl?: string }
  | { kind: 'firecrawl'; key: SecretName; baseUrl?: string }
  | { kind: 'typesafe'; key: SecretName; baseUrl?: string }
  /** The node's own embedding models (`@inkibra/encoders/…`); it has no settings and no credential. */
  | { kind: 'encoders' };

/** A model the catalog offers under its own id: which provider runs it, for which task. */
export type CatalogModel = {
  provider: string;
  task: AiTask;
  /** The provider's own name for it, when the catalog's id differs. */
  model?: string;
  description?: string;
  /**
   * The provider's voice for each `speaker` the catalog's id takes, `*` for
   * any other (a speech model served by another provider: Aura-2's
   * speakers as Polly's voices).
   */
  voices?: Readonly<Record<string, string>>;
};

export type AiSpec = {
  providers: Readonly<Record<string, ProviderConfig>>;
  models?: Readonly<Record<string, CatalogModel>>;
  /** The provider `toMarkdown` converts with (default: the Cloudflare provider). */
  toMarkdown?: string;
  /** The provider `websearch` searches with (default: the Cloudflare provider). */
  websearch?: string;
};

/** Workers AI's `AiOptions`, as far as a provider sees them. */
export type RunOptions = {
  returnRawResponse?: boolean;
  websocket?: boolean;
  gateway?: { id: string; [key: string]: unknown };
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal;
  tags?: string[];
  prefix?: string;
  queueRequest?: boolean;
};

export type MarkdownDocument = { name: string; blob: Blob };
export type ConversionResponse =
  | {
      id: string;
      name: string;
      mimeType: string;
      format: 'markdown';
      tokens: number;
      data: string;
    }
  | {
      id: string;
      name: string;
      mimeType: string;
      format: 'error';
      error: string;
    };

export type AiModelsSearchParams = {
  author?: string;
  hide_experimental?: boolean;
  page?: number;
  per_page?: number;
  search?: string;
  source?: number;
  task?: string;
};
export type AiModelsSearchObject = {
  id: string;
  source: number;
  name: string;
  description: string;
  task: { id: string; name: string; description: string };
  tags: string[];
  properties: { property_id: string; value: unknown }[];
};

export type WebSearchRequest = {
  gatewayId: string;
  query: string;
  limit?: number;
  provider?: string;
  byokAlias?: string;
};

/**
 * A provider: what Workers AI's own service does, for the models and
 * features it offers. `run` answers the model's raw response, as Workers
 * AI's `returnRawResponse` gives it (JSON for an object result, the bytes
 * of audio, an event stream, or a 101 with `webSocket`); the binding turns
 * it into what `run` answers without that option.
 */
export type AiProvider = {
  run(
    model: string,
    task: AiTask | undefined,
    inputs: Record<string, unknown>,
    options: RunOptions,
  ): Promise<Response>;
  /**
   * The models a provider serves under ids of its own with no row in the
   * fleet's catalog (the node's embedding models); the catalog lists them
   * beside its rows.
   */
  catalog?(): Promise<
    {
      name: string;
      task: AiTask;
      description: string;
      properties: { property_id: string; value: unknown }[];
    }[]
  >;
  /** The provider's own catalog (Cloudflare's), searched as `models()` searches. */
  models?(params: AiModelsSearchParams): Promise<AiModelsSearchObject[]>;
  toMarkdown?(
    files: MarkdownDocument[],
    options: Record<string, unknown>,
  ): Promise<ConversionResponse[]>;
  supported?(): Promise<{ extension: string; mimeType: string }[]>;
  websearch?(request: WebSearchRequest): Promise<Response>;
};

/** What a provider factory is given: its configuration, its secrets, and the fetch it sends with. */
export type Send = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
export type ProviderContext = {
  secret(name: SecretName): string;
  fetch: Send;
};
