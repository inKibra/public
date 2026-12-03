/**
 * Fetch Provider - Client Transport Implementation
 *
 * Implements ClientTransportProvider for making HTTP requests with:
 * - Context encoding/decoding
 * - Transport-level callbacks
 * - Storage scope management
 */

import { TypedFormData } from '@inkibra/api-base/classes/typed-form-data';
import type { Logger } from '@inkibra/logger';
import { Brand } from '@inkibra/observable-cache';
import type { IValidation } from 'typia/lib/module';
import { MimeType } from '../constants/mime-type';
import type {
  AnyApiRoute,
  FileInputDescription,
  RouteClientContextType,
  RouteContextResultType,
  RouteHandlerArgs,
  RouteResponse,
} from './api-route';
import {
  type ClientApiRouteHandler,
  createClientTransportFailure,
} from './api-route-handler';
import type { ApiRouteImplementations, ApiRouteMap } from './app-route';
import {
  type AnyContextCodec,
  type ContextCodec,
  type ContextCodecDataType,
  type ContextCodecMap,
  type ContextCodecResult,
  type ContextDecodeFailure,
  contextTransportKeys,
  type ReadContextFn,
  STALE_CONTEXT_HEADER,
} from './context-codec';
import {
  createEventStreamBus,
  createEventStreamBusManager,
  type EventStreamBus,
  type EventStreamBusManager,
} from './event-stream-bus';
import {
  type AnyEventStreamRoute,
  type EventStreamRouteArgs,
  type EventStreamRouteCompletionData,
  type EventStreamRouteCompletionError,
  type EventStreamRouteEventTypes,
  parseEventStreamWireFrame,
} from './event-stream-route';
import { Err, Ok, type Result } from './result';
import type {
  StorageScope,
  TransportCallbacks,
  TransportLevelError,
} from './transport';
import { TransportError } from './transport';
import type { EventStreamHandler } from './use-event-stream-hooks';
import type {
  ClientWebhookHandler,
  WebhookClientCodec,
} from './webhook-client';
import { readEventStream } from './read-event-stream';

function shouldDebugEventStreamTransport(): boolean {
  try {
    return globalThis.localStorage?.getItem('inkibraEventStreamDebug') === '1';
  } catch {
    return false;
  }
}

// Type aliases for sent/received context codecs
type SentContextCodec<T> = ContextCodec<
  string,
  StorageScope,
  T,
  unknown,
  unknown,
  any
>;
type ReceivedContextCodec<T> = ContextCodec<
  string,
  StorageScope,
  T,
  unknown,
  unknown,
  any
>;
function decodeBase64UrlJson(encoded: string): unknown {
  const base64 = encoded
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(encoded.length + ((4 - (encoded.length % 4)) % 4), '=');
  const json = new TextDecoder().decode(
    Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)),
  );
  return JSON.parse(json);
}

function decodeSignedContextJwt<C extends AnyContextCodec>(
  token: string,
  codec: C,
): ContextCodecDataType<C> {
  const [, encodedPayload] = token.split('.');
  if (!encodedPayload) {
    throw new Error('Signed context JWT is missing a payload segment');
  }
  const decoded = decodeBase64UrlJson(encodedPayload);
  if (
    typeof decoded !== 'object' ||
    decoded === null ||
    !('payload' in decoded)
  ) {
    throw new Error('Signed context JWT payload is missing');
  }
  const payload = decoded.payload;
  if (typeof payload !== 'object' || payload === null || !('data' in payload)) {
    throw new Error('Signed context JWT payload data is missing');
  }
  const rawData = payload.data;
  if (typeof rawData !== 'string') {
    throw new Error('Signed context JWT payload data must be a string');
  }
  const decodedData = JSON.parse(rawData);
  const validation = codec.schema.dataValidator(decodedData);
  if (!validation.success) {
    throw new ContextValidationError(validation.errors);
  }
  return validation.data;
}

class ContextValidationError extends Error {
  readonly errors: IValidation.IError[];

  constructor(errors: IValidation.IError[]) {
    super('Stored context failed codec validation');
    this.errors = errors;
  }
}

function createContextReadError<C extends AnyContextCodec>(
  codec: C,
  decodeFailure: ContextDecodeFailure,
): ContextCodecResult<C> {
  if (decodeFailure.type === 'ContextParseError') {
    return {
      type: 'Err',
      value: codec.defaultValue,
      decodeWarnings: [decodeFailure],
      warnings: [],
      error: decodeFailure,
    };
  }

  return {
    type: 'Err',
    value: codec.defaultValue,
    decodeWarnings: [decodeFailure],
    warnings: [],
    error: decodeFailure,
  };
}

// ============================================================================
// Storage Adapters
// ============================================================================

/**
 * Storage adapter interface for persisting context by scope
 *
 * @example
 * ```typescript
 * // Custom adapter using Tauri store
 * const tauriAdapter: StorageAdapter = {
 *   get: (key) => store.get(key) ?? null,
 *   set: (key, value) => store.set(key, value),
 *   remove: (key) => store.delete(key),
 *   entries: () => [...store.entries()],
 * };
 * ```
 */
export type StorageAdapter = {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
  remove: (key: string) => void;
  /** Get all key-value pairs (required for sending context headers) */
  entries: () => Array<[string, string]>;
};

/**
 * Initial storage data - storageKey -> transport/storage-form string.
 *
 * Plain codecs are stored as JSON strings. Signed codecs are stored as signed
 * token strings. Storage adapters MUST store these values verbatim.
 */
export type InitialStorageData = Record<string, string>;

const CLEARED_CONTEXT_STORAGE_VALUE = '__inkibra_router_context_cleared_v1__';

export function createContextStorageKey(
  appName: string | undefined,
  storageScope: StorageScope,
  codecName: string,
): string {
  const normalizedCodecName = codecName.toLowerCase();
  return appName
    ? `${appName}:${storageScope}:${normalizedCodecName}`
    : normalizedCodecName;
}
/**
 * Create an in-memory storage adapter (useful for SSR or testing)
 *
 * @param initialData - Optional initial data to populate the storage
 */
export function createMemoryStorageAdapter(
  initialData?: InitialStorageData,
): StorageAdapter {
  const memoryStorage: Record<string, string> = {};
  if (initialData) {
    for (const [key, value] of Object.entries(initialData)) {
      memoryStorage[key] = value;
    }
  }
  return {
    get: (key) => memoryStorage[key] ?? null,
    set: (key, value) => {
      memoryStorage[key] = value;
    },
    remove: (key) => {
      delete memoryStorage[key];
    },
    entries: () => Object.entries(memoryStorage),
  };
}

/**
 * Create browser localStorage adapter
 *
 * Note: entries() returns ALL localStorage keys, which may include non-context items.
 * Consider using a prefixed adapter if you need isolation.
 *
 * @param initialData - Optional initial data to populate the storage on creation
 */
export function createLocalStorageAdapter(
  initialData?: InitialStorageData,
): StorageAdapter {
  // Track keys we've set (since localStorage doesn't scope by default)
  const trackedKeys = new Set<string>(
    initialData ? Object.keys(initialData) : [],
  );

  // Populate initial data if provided. Values are already storage-form strings.
  if (initialData) {
    for (const [key, value] of Object.entries(initialData)) {
      window.localStorage.setItem(key, value);
    }
  }

  return {
    get: (key) => window.localStorage.getItem(key),
    set: (key, value) => {
      trackedKeys.add(key);
      window.localStorage.setItem(key, value);
    },
    remove: (key) => {
      trackedKeys.delete(key);
      window.localStorage.removeItem(key);
    },
    entries: () => {
      const result: Array<[string, string]> = [];
      for (const key of trackedKeys) {
        const value = window.localStorage.getItem(key);
        if (value !== null) {
          result.push([key, value]);
        }
      }
      return result;
    },
  };
}

/**
 * Create browser sessionStorage adapter
 *
 * Note: entries() returns ALL sessionStorage keys, which may include non-context items.
 * Consider using a prefixed adapter if you need isolation.
 *
 * @param initialData - Optional initial data to populate the storage on creation
 */
export function createSessionStorageAdapter(
  initialData?: InitialStorageData,
): StorageAdapter {
  // Track keys we've set (since sessionStorage doesn't scope by default)
  const trackedKeys = new Set<string>(
    initialData ? Object.keys(initialData) : [],
  );

  // Populate initial data if provided. Values are already storage-form strings.
  if (initialData) {
    for (const [key, value] of Object.entries(initialData)) {
      window.sessionStorage.setItem(key, value);
    }
  }

  return {
    get: (key) => window.sessionStorage.getItem(key),
    set: (key, value) => {
      trackedKeys.add(key);
      window.sessionStorage.setItem(key, value);
    },
    remove: (key) => {
      trackedKeys.delete(key);
      window.sessionStorage.removeItem(key);
    },
    entries: () => {
      const result: Array<[string, string]> = [];
      for (const key of trackedKeys) {
        const value = window.sessionStorage.getItem(key);
        if (value !== null) {
          result.push([key, value]);
        }
      }
      return result;
    },
  };
}

/**
 * Create default storage adapters based on environment
 */
function createDefaultStorageAdapters(): Record<StorageScope, StorageAdapter> {
  // Check if we're in a browser environment
  const isBrowser =
    typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';

  if (isBrowser) {
    return {
      session: createSessionStorageAdapter(),
      device: createLocalStorageAdapter(),
      response: createMemoryStorageAdapter(),
    };
  }

  // In-memory fallback for non-browser environments
  return {
    session: createMemoryStorageAdapter(),
    device: createMemoryStorageAdapter(),
    response: createMemoryStorageAdapter(),
  };
}

// ============================================================================
// Fetch Provider Configuration
// ============================================================================

/**
 * Configuration for FetchProvider
 */
export type FetchProviderConfig = {
  /** Base URL (e.g., 'https://api.example.com') */
  baseUrl: string;
  /** Request-based transport, including service bindings and injected streams. */
  fetch?: (request: Request) => Promise<Response>;
  /** Logger instance */
  logger: Logger;
  /** Include credentials in requests */
  includeCredentials?: boolean;
  /** Request timeout in milliseconds */
  timeoutMs?: number;
  /** App identifier used to scope persisted context storage keys. */
  appName: string;
  /** Context codecs known before the first readContext call. */
  contextCodecs?: ContextCodecMap | ReadonlyArray<AnyContextCodec>;
  /** Transport-level callbacks */
  callbacks?: TransportCallbacks<unknown, unknown>;
  /**
   * Custom storage adapters - partial overrides merged with in-memory defaults.
   * Useful for providing environment-specific persistence (for example, a
   * Tauri store) for session or device scope. Response scope is ephemeral.
   *
   * @example
   * ```typescript
   * storageAdapters: {
   *   device: tauriStoreAdapter,
   *   // session keeps the in-memory default
   * }
   * ```
   */
  storageAdapters?: Partial<Record<StorageScope, StorageAdapter>>;
  /**
   * Exchanges signed credentials the server reported stale
   * (`X-Context-Stale`). The provider runs it once for concurrent stale
   * responses, then retries each stale request once.
   */
  staleContextExchange?: StaleContextExchange;
};

/**
 * How a client renews a stale signed credential: usually one API call whose
 * route reads the credential with a lifetime-long trust window and writes a
 * fresh one back.
 */
export type StaleContextExchange = Readonly<{
  exchange: (provider: FetchProvider) => Promise<unknown>;
}>;

// ============================================================================
// Fetch Provider Implementation
// ============================================================================

/**
 * FetchProvider - implements ClientTransportProvider
 *
 * @example
 * ```typescript
 * const fetchProvider = new FetchProvider({
 *   baseUrl: 'https://api.example.com',
 *   logger,
 *   callbacks: {
 *     onSend: (args) => console.log('Sending:', args),
 *     onSuccess: (result) => console.log('Success:', result),
 *     onError: (error) => console.error('Error:', error),
 *   },
 * });
 *
 * const getProfile = fetchProvider.createApiHandler(GetProfile.Route);
 * const result = await getProfile.execute({ pathParams: { id: '123' }, pathQuery: {}, body: undefined }, {});
 * ```
 */
export class FetchProvider {
  readonly #baseUrl: string;
  readonly #logger: Logger;
  readonly #appName: string;
  readonly #includeCredentials: boolean;
  readonly #timeoutMs: number;
  readonly #fetch: (request: Request) => Promise<Response>;
  readonly #customFetch: boolean;
  readonly #callbacks: TransportCallbacks<unknown, unknown>;
  readonly #storageAdapters: Record<StorageScope, StorageAdapter>;
  // In-memory overlay so reads immediately see the latest writes.
  readonly #contextCache: Record<StorageScope, Record<string, string>>;
  readonly #registeredContextCodecs: Record<
    StorageScope,
    Record<string, AnyContextCodec>
  > = {
    session: {},
    device: {},
    response: {},
  };
  readonly #subscribers: Set<() => void> = new Set();
  readonly #staleContextExchange: StaleContextExchange | undefined;
  #pendingStaleExchange: Promise<void> | undefined;
  readonly #clientId: string;
  readonly #eventStreamBusManager: EventStreamBusManager;

  constructor(config: FetchProviderConfig) {
    this.#baseUrl = config.baseUrl;
    this.#logger = config.logger.child({ component: 'FetchProvider' });
    this.#includeCredentials = config.includeCredentials ?? false;
    this.#timeoutMs = config.timeoutMs ?? 30000;
    this.#fetch = config.fetch ?? ((request) => fetch(request));
    this.#customFetch = config.fetch !== undefined;
    this.#callbacks = config.callbacks ?? {};
    this.#appName = config.appName;
    this.#staleContextExchange = config.staleContextExchange;
    // Merge custom adapters with defaults - custom overrides win
    const defaults = createDefaultStorageAdapters();
    this.#storageAdapters = {
      ...defaults,
      ...config.storageAdapters,
    };
    this.#contextCache = {
      session: Object.fromEntries(this.#storageAdapters.session.entries()),
      device: Object.fromEntries(this.#storageAdapters.device.entries()),
      response: Object.fromEntries(this.#storageAdapters.response.entries()),
    };
    this.#clientId = Brand.createId2('client');
    this.#eventStreamBusManager = createEventStreamBusManager();
    if (config.contextCodecs) {
      this.registerContextCodecs(
        Array.isArray(config.contextCodecs)
          ? config.contextCodecs
          : Object.values(config.contextCodecs),
      );
    }
  }

  /** Client ID for request tracking */
  get clientId(): string {
    return this.#clientId;
  }

  // ==========================================================================
  // Context Management
  // ==========================================================================

  /**
   * Get the current value of a sent context
   * Uses JSON parsing + schema validation
   */
  getSentContext<T>(codec: SentContextCodec<T>): T | undefined {
    const key = codec.name.toLowerCase();
    const stored = this.#getContextStoredValue(codec.scope, this.#appName, key);
    if (stored === null) return undefined;

    if (codec.secure === 'signed') {
      return undefined;
    }
    try {
      const parsed = JSON.parse(stored);
      const validation = codec.schema.dataValidator(parsed);
      if (validation.success) {
        return validation.data as T;
      }
      this.#logger.warn('Invalid stored context', { name: codec.name });
      return undefined;
    } catch {
      this.#logger.warn('Failed to parse stored context', { name: codec.name });
      return undefined;
    }
  }

  /**
   * Set the value of a sent context
   * Uses JSON serialization
   */
  setSentContext<T>(codec: SentContextCodec<T>, value: T | undefined): void {
    const key = codec.name.toLowerCase();
    if (value === undefined) {
      this.#setContextStoredValue(codec.scope, this.#appName, key, undefined);
    } else {
      if (codec.secure === 'signed') {
        this.#logger.warn('Cannot encode signed context client-side', {
          name: codec.name,
        });
        return;
      }
      try {
        this.#setContextStoredValue(
          codec.scope,
          this.#appName,
          key,
          JSON.stringify(value),
        );
      } catch {
        this.#logger.warn('Failed to encode context', { name: codec.name });
      }
    }
    this.#notifySubscribers();
  }

  /**
   * Get the current value of a received context
   * Uses JSON parsing + schema validation
   */
  getReceivedContext<T>(codec: ReceivedContextCodec<T>): T | undefined {
    const key = codec.name.toLowerCase();
    const stored = this.#getContextStoredValue(codec.scope, this.#appName, key);
    if (stored === null) return undefined;

    if (codec.secure === 'signed') {
      return undefined;
    }
    try {
      const parsed = JSON.parse(stored);
      const validation = codec.schema.dataValidator(parsed);
      if (validation.success) {
        return validation.data as T;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Subscribe to context changes
   */
  subscribe(callback: () => void): () => void {
    this.#subscribers.add(callback);
    return () => {
      this.#subscribers.delete(callback);
    };
  }

  #notifySubscribers(): void {
    for (const callback of this.#subscribers) {
      callback();
    }
  }

  #getContextStorageKey(
    scope: StorageScope,
    appName: string | undefined,
    codecName: string,
  ): string {
    return createContextStorageKey(appName ?? this.#appName, scope, codecName);
  }

  #getStoredValue(scope: StorageScope, key: string): string | null {
    return this.#contextCache[scope][key] ?? null;
  }

  #getContextStoredValue(
    scope: StorageScope,
    appName: string | undefined,
    codecName: string,
  ): string | null {
    const scopedKey = this.#getContextStorageKey(scope, appName, codecName);
    const storedValue = this.#getStoredValue(scope, scopedKey);
    return storedValue === CLEARED_CONTEXT_STORAGE_VALUE ? null : storedValue;
  }

  #setContextStoredValue(
    scope: StorageScope,
    appName: string | undefined,
    codecName: string,
    encoded: string | undefined,
  ): void {
    this.#setStoredValue(
      scope,
      this.#getContextStorageKey(scope, appName, codecName),
      encoded ?? CLEARED_CONTEXT_STORAGE_VALUE,
    );
  }

  getStoredSignedSessionAuthContextToken(): string | null {
    const token = this.#getContextStoredValue('session', this.#appName, 'auth');
    return !token || token.trim().startsWith('{') ? null : token;
  }

  #getStoredContextHeaderEntries(
    scope: StorageScope,
    codecs: ReadonlyArray<Pick<AnyContextCodec, 'name' | 'scope' | 'secure'>>,
  ): Array<[string, string]> {
    const entries: Array<[string, string]> = [];
    for (const codec of codecs) {
      if (codec.scope !== scope) continue;
      const value = this.#getContextStoredValue(
        scope,
        this.#appName,
        codec.name,
      );
      if (value !== null)
        entries.push([contextTransportKeys(codec).header, value]);
    }
    return entries;
  }

  #setStoredValue(
    scope: StorageScope,
    key: string,
    encoded: string | undefined,
  ): void {
    if (encoded === undefined) {
      delete this.#contextCache[scope][key];
      this.#storageAdapters[scope].remove(key);
      return;
    }
    this.#contextCache[scope][key] = encoded;
    this.#storageAdapters[scope].set(key, encoded);
  }

  registerContextCodecs(
    codecs: ReadonlyArray<
      Pick<AnyContextCodec, 'name' | 'scope' | 'secure' | 'schema'>
    >,
  ): void {
    for (const codec of codecs) {
      this.#registeredContextCodecs[codec.scope][codec.name.toLowerCase()] =
        codec as AnyContextCodec;
    }
  }

  captureResponseHeaders(
    headers: Headers,
    contextCodecs?: ReadonlyArray<
      Pick<AnyContextCodec, 'name' | 'scope' | 'secure' | 'schema'>
    >,
  ): void {
    this.registerContextCodecs(contextCodecs ?? []);
    let hasContextUpdate = false;
    headers.forEach((headerValue, headerName) => {
      const lowerHeader = headerName.toLowerCase();
      if (lowerHeader.startsWith('x-session-')) {
        this.#setContextStoredValue(
          'session',
          this.#appName,
          lowerHeader.slice('x-session-'.length),
          headerValue,
        );
        hasContextUpdate = true;
      } else if (lowerHeader.startsWith('x-device-')) {
        this.#setContextStoredValue(
          'device',
          this.#appName,
          lowerHeader.slice('x-device-'.length),
          headerValue,
        );
        hasContextUpdate = true;
      }
    });
    for (const codec of contextCodecs ?? []) {
      if (codec.scope === 'response' || codec.secure !== 'signed') continue;
      const keys = contextTransportKeys(codec);
      const token = headers.get(keys.mirrorHeader) ?? headers.get(keys.header);
      if (!token) continue;
      this.#setContextStoredValue(
        codec.scope,
        this.#appName,
        codec.name,
        token,
      );
      hasContextUpdate = true;
    }
    if (hasContextUpdate) this.#notifySubscribers();
  }

  readContext<C extends AnyContextCodec>(
    appName: string | undefined,
    codec: C,
  ): ContextCodecResult<C> | undefined {
    const stored = this.#getContextStoredValue(
      codec.scope,
      appName,
      codec.name,
    );
    if (stored === null) return undefined;
    if (codec.secure === 'signed') {
      try {
        return {
          type: 'Ok',
          value: decodeSignedContextJwt(stored, codec),
          decodeWarnings: [],
          warnings: [],
        };
      } catch (error) {
        return createContextReadError(
          codec,
          error instanceof ContextValidationError
            ? { type: 'ContextValidationError', errors: error.errors }
            : {
                type: 'ContextParseError',
                message:
                  error instanceof Error
                    ? error.message
                    : 'Invalid signed context token',
              },
        );
      }
    }
    try {
      const validation = codec.schema.dataValidator(JSON.parse(stored));
      return validation.success
        ? {
            type: 'Ok',
            value: validation.data,
            decodeWarnings: [],
            warnings: [],
          }
        : createContextReadError(codec, {
            type: 'ContextValidationError',
            errors: validation.errors,
          });
    } catch (error) {
      return createContextReadError(codec, {
        type: 'ContextParseError',
        message: error instanceof Error ? error.message : 'Invalid JSON',
      });
    }
  }

  /**
   * Write a context value by scope and codec name.
   */
  writeContext(
    storageScope: StorageScope,
    appName: string,
    codecName: string,
    value: unknown,
  ): void {
    const key = codecName.toLowerCase();
    const codec = this.#registeredContextCodecs[storageScope][key];
    let encoded: string | undefined;
    if (codec?.secure === 'signed') {
      if (value !== undefined && typeof value !== 'string') {
        throw new Error(
          `Cannot write decoded signed context "${key}" from the browser transport; write a storage-form token or use a router API response context.`,
        );
      }
      encoded = value;
    } else {
      encoded = value === undefined ? undefined : JSON.stringify(value);
    }
    this.#setContextStoredValue(storageScope, appName, key, encoded);
    this.#notifySubscribers();
  }

  /**
   * Clear a specific context.
   */
  clearContext(scope: StorageScope, contextName: string): void {
    this.#setContextStoredValue(scope, this.#appName, contextName, undefined);
    this.#notifySubscribers();
  }

  // ==========================================================================
  // HTTP Request
  // ==========================================================================

  /**
   * Make a request with context encoding/decoding
   */
  async request<TArgs, TResponse>(config: {
    method: string;
    path: string;
    args: TArgs;
    signal?: AbortSignal;
    fileInput?: FileInputDescription;
    sentContext?: ReadonlyArray<SentContextCodec<unknown>>;
    sentContextValues?: Record<string, unknown>;
    receivedContext?: ReadonlyArray<ReceivedContextCodec<unknown>>;
    validateResponse: (input: unknown) => IValidation<TResponse>;
    /** Set on the one retry after a stale-credential exchange. */
    staleRetry?: true;
  }): Promise<Result<TResponse, TransportLevelError>> {
    const requestId = Brand.createId2('request');
    const fullUrl = `${this.#baseUrl}${config.path}`;

    const requestContextCodecs = [
      ...(config.sentContext ?? []),
      ...(config.receivedContext ?? []),
    ];
    this.registerContextCodecs(requestContextCodecs);

    // Call onSend callback
    this.#callbacks.onSend?.(config.args);

    this.#logger.debug('Sending request', {
      requestId,
      method: config.method,
      path: config.path,
    });

    // Build headers
    const headers = new Headers();
    headers.set('X-Inkibra-Client-ID', this.#clientId);
    headers.set('X-Request-ID', requestId);

    // Send execution context values first, then fall back to stored values.
    const sentContextNames = new Set<string>();
    for (const codec of config.sentContext ?? []) {
      if (codec.secure === 'signed') continue;
      const header = contextTransportKeys(codec).header;
      sentContextNames.add(header);
      const value = config.sentContextValues?.[codec.name];
      if (value !== undefined) {
        headers.set(header, JSON.stringify(value));
      }
    }
    for (const [header, value] of this.#getStoredContextHeaderEntries(
      'session',
      requestContextCodecs,
    )) {
      if (!sentContextNames.has(header)) headers.set(header, value);
    }
    for (const [header, value] of this.#getStoredContextHeaderEntries(
      'device',
      requestContextCodecs,
    )) {
      if (!sentContextNames.has(header)) headers.set(header, value);
    }

    // Build request
    const fetchOptions: RequestInit = {
      method: config.method.toUpperCase(),
      headers,
      credentials: this.#includeCredentials ? 'include' : 'same-origin',
    };

    const argsWithBodyAndFiles = config.args as {
      body?: unknown;
      files?: TypedFormData<FileInputDescription> | undefined;
    };
    const requestFiles =
      config.fileInput === undefined
        ? undefined
        : argsWithBodyAndFiles.files instanceof TypedFormData
          ? argsWithBodyAndFiles.files
          : new TypedFormData(config.fileInput);

    if (requestFiles) {
      headers.delete('Content-Type');
      fetchOptions.body =
        argsWithBodyAndFiles.body === undefined
          ? requestFiles.serialize()
          : requestFiles.serializeWithBody(
              JSON.stringify(argsWithBodyAndFiles.body),
            );
    } else if (
      config.method.toLowerCase() !== 'get' &&
      argsWithBodyAndFiles.body !== undefined
    ) {
      headers.set('Content-Type', MimeType.APPLICATION_JSON);
      fetchOptions.body = JSON.stringify(argsWithBodyAndFiles.body);
    }

    const dispatched = await this.#dispatch<Response, never>(
      fullUrl,
      fetchOptions,
      config.signal,
      Ok,
    );
    if (dispatched.isErr) {
      if (!config.signal?.aborted) {
        this.#callbacks.onError?.(dispatched.error, config.args);
      }
      return dispatched;
    }
    const response = dispatched.value;

    // Handle server errors
    if (response.status >= 500) {
      const serverError = TransportError.server(
        `Server error: ${response.status}`,
        response.status,
      );
      this.#callbacks.onError?.(serverError, config.args);
      return Err(serverError);
    }

    this.captureResponseHeaders(response.headers, [
      ...(config.sentContext ?? []),
      ...(config.receivedContext ?? []),
    ]);

    if (
      this.#staleContextExchange !== undefined &&
      config.staleRetry === undefined &&
      response.headers.has(STALE_CONTEXT_HEADER)
    ) {
      await response.body?.cancel();
      await this.#exchangeStaleContext(this.#staleContextExchange);
      return this.request({ ...config, staleRetry: true });
    }

    // Parse response
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      const parseError = TransportError.parse(
        'Failed to parse response',
        error,
      );
      this.#callbacks.onError?.(parseError, config.args);
      return Err(parseError);
    }

    // Validate response
    const validation = config.validateResponse(body);
    if (!validation.success) {
      const validationError = TransportError.validation(
        'Response validation failed',
        validation.errors,
      );
      this.#callbacks.onError?.(validationError, config.args);
      return Err(validationError);
    }

    this.#logger.debug('Request successful', {
      requestId,
      method: config.method,
      path: config.path,
    });

    this.#callbacks.onSuccess?.(validation.data, config.args);
    return Ok(validation.data);
  }

  #exchangeStaleContext(exchange: StaleContextExchange): Promise<void> {
    this.#pendingStaleExchange ??= exchange
      .exchange(this)
      .then(
        () => undefined,
        (error: unknown) => {
          this.#logger.warn('Stale context exchange failed', { error });
        },
      )
      .finally(() => {
        this.#pendingStaleExchange = undefined;
      });
    return this.#pendingStaleExchange;
  }

  async #dispatch<T, E>(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    consume: (response: Response) => Result<T, E> | Promise<Result<T, E>>,
  ): Promise<Result<T, E | TransportLevelError>> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const request = new Request(
        new URL(
          url,
          typeof location === 'undefined' ? undefined : location.href,
        ),
        {
          ...init,
          signal: signal
            ? AbortSignal.any([controller.signal, signal])
            : controller.signal,
        },
      );
      return await consume(await this.#fetch(request));
    } catch (error) {
      if (signal?.aborted) {
        return Err(TransportError.network('Request cancelled', error));
      }
      if (controller.signal.aborted) {
        return Err(
          TransportError.timeout('Request timed out', this.#timeoutMs),
        );
      }
      return Err(TransportError.network('Network request failed', error));
    } finally {
      clearTimeout(timeoutId);
    }
  }

  createWebhookHandler<
    TRoute extends { method: string; path: string },
    TInput,
    TOutput,
    TError,
  >(
    route: TRoute,
    codec: WebhookClientCodec<TInput, TOutput, TError>,
  ): ClientWebhookHandler<TRoute, TInput, TOutput, TError> {
    return {
      route,
      execute: async (input, options) => {
        const encoded = await codec.encode(input);
        if (encoded.isErr) return encoded;
        return this.#dispatch(
          `${this.#baseUrl}${route.path}`,
          {
            ...encoded.value,
            method: route.method,
            credentials: this.#includeCredentials ? 'include' : 'same-origin',
          },
          options?.signal,
          codec.decode,
        );
      },
    };
  }

  // ==========================================================================
  // Client API Handler Factory
  // ==========================================================================

  createApiHandler<TRoute extends AnyApiRoute>(
    route: TRoute,
  ): ClientApiRouteHandler<
    TRoute,
    RouteClientContextType<TRoute>,
    RouteContextResultType<TRoute>
  > {
    const routeContextCodecs = [
      ...Object.values(route.contextCodec ?? {}),
      ...Object.values(route.createsContextCodec ?? {}),
    ] as AnyContextCodec[];
    this.registerContextCodecs(routeContextCodecs);

    return {
      route,
      execute: async (args, ctx, options) => {
        const path = route.constructPath({
          pathParams: args.pathParams,
          pathQuery: args.pathQuery,
        });
        const result = await this.request<
          RouteHandlerArgs<TRoute>,
          RouteResponse<TRoute>
        >({
          method: route.method,
          path,
          args,
          signal: options?.signal,
          fileInput: route.fileInput,
          sentContext: Object.values(
            route.contextCodec ?? {},
          ) as SentContextCodec<unknown>[],
          sentContextValues: ctx,
          receivedContext:
            routeContextCodecs as ReceivedContextCodec<unknown>[],
          validateResponse: (input) =>
            route.validateResponse(input) as IValidation<RouteResponse<TRoute>>,
        });

        if (result.type === 'Ok') {
          return result.value;
        }
        if (result.error.type === 'ParseError') {
          return createClientTransportFailure({
            type: 'ParseError',
            message: result.error.message,
          });
        }
        if (result.error.type === 'ValidationError') {
          return createClientTransportFailure({
            type: 'ValidationError',
            errors: result.error.errors as IValidation.IError[],
          });
        }
        return createClientTransportFailure({
          type: 'TransportError',
          message: result.error.message,
          cause:
            result.error.type === 'ServerError'
              ? 'server'
              : result.error.type === 'TimeoutError'
                ? 'timeout'
                : 'network',
        });
      },
    };
  }

  // ==========================================================================
  // EventStream Bus Management
  // ==========================================================================

  /**
   * Generate a unique key for a route + args combination
   */
  #getEventStreamKey<R extends AnyEventStreamRoute>(
    route: R,
    args: EventStreamRouteArgs<R>,
  ): string {
    const path = route.constructPath({
      pathParams: args.pathParams,
      pathQuery: args.pathQuery,
    });
    return `${route.name}:${path}`;
  }

  /**
   * Get or create an EventStream bus for a specific route + args
   *
   * Multiple subscribers to the same route+args share a single connection.
   * First subscriber opens the connection, last unsubscriber closes it.
   *
   * @example
   * ```typescript
   * const bus = fetchProvider.getEventStreamBus(renderStatusStream, {
   *   pathParams: { renderJobId: '123' },
   *   pathQuery: {},
   * });
   *
   * const unsub = bus.subscribe('progress', (data) => {
   *   console.log('Progress:', data.percent);
   * });
   *
   * // Later
   * unsub();
   * ```
   */
  getEventStreamBus<R extends AnyEventStreamRoute>(
    route: R,
    args: EventStreamRouteArgs<R>,
    options?: {
      authorization?: string;
    },
  ): EventStreamBus<
    EventStreamRouteEventTypes<R>,
    EventStreamRouteCompletionData<R>,
    EventStreamRouteCompletionError<R>
  > {
    const key = this.#getEventStreamKey(route, args);
    const useCookieAuthForStream =
      this.#includeCredentials && !/^https?:\/\//i.test(this.#baseUrl);
    const routeContextCodecs = Object.values(
      route.contextCodec ?? {},
    ) as AnyContextCodec[];
    this.registerContextCodecs(routeContextCodecs);
    // Read per connection attempt: a renewed credential replaces a stale one.
    const currentAuthorization = () =>
      options?.authorization ??
      (!useCookieAuthForStream
        ? (this.getStoredSignedSessionAuthContextToken() ?? undefined)
        : undefined);
    const staleContextExchange = this.#staleContextExchange;
    return this.#eventStreamBusManager.getBus(route, key, () => {
      let eventSource: EventSource | null = null;
      let streamController: AbortController | undefined;
      const subscribedRouteEvents = new Set<
        keyof EventStreamRouteEventTypes<R>
      >();
      let attachedRouteEvents = new Set<keyof EventStreamRouteEventTypes<R>>();
      const attachRouteEventListener = (
        source: EventSource,
        eventName: keyof EventStreamRouteEventTypes<R>,
      ) => {
        if (attachedRouteEvents.has(eventName)) return;
        attachedRouteEvents.add(eventName);
        source.addEventListener(String(eventName), (event) => {
          handleWireFrame(String(eventName), (event as MessageEvent).data);
        });
      };

      const publishValidatedEvent = <
        K extends keyof EventStreamRouteEventTypes<R>,
      >(
        event: K,
        data: EventStreamRouteEventTypes<R>[K],
      ) => bus._publish(event, data);

      const handleWireFrame = (event: string, data: string) => {
        const parsed = parseEventStreamWireFrame(route, { event, data });
        if (parsed.type === 'event') {
          publishValidatedEvent(parsed.event, parsed.data);
          return;
        }
        if (parsed.type === 'completion') {
          bus._complete(parsed.result);
          eventSource?.close();
          eventSource = null;
          streamController?.abort();
          this.#eventStreamBusManager.removeBus(key);
          return;
        }
        if (parsed.type === 'control') {
          if (parsed.event === 'connection') bus._setStatus('connected');
          return;
        }

        this.#logger.warn('Invalid EventStream wire frame', {
          route: route.name,
          event: parsed.event,
          reason: parsed.reason,
        });
        bus._setStatus('error');
        eventSource?.close();
        eventSource = null;
        streamController?.abort();
        this.#eventStreamBusManager.removeBus(key);
      };

      const bus = createEventStreamBus<
        EventStreamRouteEventTypes<R>,
        EventStreamRouteCompletionData<R>,
        EventStreamRouteCompletionError<R>
      >({
        onConnect: () => {
          if (shouldDebugEventStreamTransport()) {
            console.debug('[FetchProvider] EventStream bus onConnect', {
              route: route.name,
              key,
            });
          }
          open(false);
        },

        onEventSubscribed: (eventName) => {
          subscribedRouteEvents.add(eventName);
          if (eventSource !== null) {
            attachRouteEventListener(eventSource, eventName);
          }
        },

        onDisconnect: () => {
          if (shouldDebugEventStreamTransport()) {
            console.debug('[FetchProvider] EventStream bus onDisconnect', {
              route: route.name,
              key,
            });
          }
          this.#logger.debug('Closing EventStream connection', {
            route: route.name,
          });
          disconnected = true;
          eventSource?.close();
          eventSource = null;
          streamController?.abort();
          // Remove bus from manager when disconnected
          this.#eventStreamBusManager.removeBus(key);
        },
      });

      let disconnected = false;
      /**
       * Opens the stream. A credential past its trust window is refused before
       * the stream starts; the first refusal renews it through the stale
       * context exchange and opens once more.
       */
      const open = (renewed: boolean): void => {
        const exchange = renewed ? undefined : staleContextExchange;
        const renewAndReopen = async (renew: StaleContextExchange) => {
          await this.#exchangeStaleContext(renew);
          if (!disconnected) open(true);
        };
        const authorization = currentAuthorization();
        const path = route.constructPath({
          ...args,
          authorization: useCookieAuthForStream ? undefined : authorization,
        });
        const signedQuery = new URLSearchParams();
        if (!useCookieAuthForStream) {
          for (const codec of routeContextCodecs) {
            if (codec.scope === 'response' || codec.secure !== 'signed') {
              continue;
            }
            const keys = contextTransportKeys(codec);
            if (keys.query === 'authorization') continue;
            const token = this.#getContextStoredValue(
              codec.scope,
              this.#appName,
              codec.name,
            );
            if (token) signedQuery.set(keys.query, token);
          }
        }
        const query = signedQuery.toString();
        const url = `${this.#baseUrl}${path}${
          query.length === 0 ? '' : `${path.includes('?') ? '&' : '?'}${query}`
        }`;

        this.#logger.debug('Opening EventStream connection', {
          route: route.name,
          url,
        });

        if (this.#customFetch) {
          const controller = new AbortController();
          streamController = controller;
          void (async () => {
            try {
              const response = await this.#dispatch<Response, never>(
                url,
                {
                  method: 'GET',
                  headers: { Accept: 'text/event-stream' },
                  credentials: this.#includeCredentials
                    ? 'include'
                    : 'same-origin',
                },
                controller.signal,
                Ok,
              );
              if (response.isErr) throw response.error;
              if (
                exchange !== undefined &&
                response.value.headers.has(STALE_CONTEXT_HEADER)
              ) {
                await response.value.body?.cancel();
                if (controller.signal.aborted) return;
                await renewAndReopen(exchange);
                return;
              }
              if (
                !response.value.ok ||
                !response.value.headers
                  .get('content-type')
                  ?.toLowerCase()
                  .startsWith('text/event-stream') ||
                !response.value.body
              ) {
                await response.value.body?.cancel();
                throw new Error('Invalid EventStream response');
              }
              await readEventStream(
                response.value.body,
                handleWireFrame,
                controller.signal,
              );
              if (!controller.signal.aborted) {
                throw new Error('EventStream ended without completion');
              }
            } catch (error) {
              if (controller.signal.aborted) return;
              this.#logger.warn('EventStream connection error', {
                route: route.name,
                error,
              });
              bus._setStatus('error');
              controller.abort();
              this.#eventStreamBusManager.removeBus(key);
            }
          })();
          return;
        }
        const source = new EventSource(url);
        eventSource = source;
        attachedRouteEvents = new Set();
        let opened = false;

        source.onopen = () => {
          opened = true;
          this.#logger.debug('EventStream transport connected', {
            route: route.name,
          });
          // Don't set connected yet - wait for connection event from server
        };

        source.onerror = () => {
          source.close();
          if (eventSource === source) eventSource = null;
          const fail = () => {
            this.#logger.warn('EventStream connection error', {
              route: route.name,
            });
            bus._setStatus('error');
            this.#eventStreamBusManager.removeBus(key);
          };
          // EventSource hides the status, so a refusal before the stream
          // opened may be a stale credential: renew it once and reopen.
          if (opened || exchange === undefined) return fail();
          void renewAndReopen(exchange);
        };

        for (const controlEvent of [
          'connection',
          'heartbeat',
          '__complete',
          '__error',
        ] as const) {
          source.addEventListener(controlEvent, (event) => {
            handleWireFrame(controlEvent, (event as MessageEvent).data);
          });
        }

        for (const eventName of subscribedRouteEvents) {
          attachRouteEventListener(source, eventName);
        }
      };

      return bus;
    });
  }

  /**
   * Get the number of active EventStream connections
   */
  get activeEventStreamCount(): number {
    return this.#eventStreamBusManager.busCount;
  }

  /**
   * Create an EventStream handler for use with eventStreams props
   *
   * Returns an EventStreamHandler with name and getBus so hooks
   * can get a bus for a specific route + args.
   */
  createEventStreamHandler<R extends AnyEventStreamRoute>(
    route: R,
  ): EventStreamHandler<R> {
    return {
      name: route.name,
      getBus: (args) => this.getEventStreamBus(route, args),
    };
  }
}

// ============================================================================
// Helper to Implement Multiple Routes
// ============================================================================

/**
 * Implement multiple API routes with a FetchProvider
 *
 * @example
 * ```typescript
 * const apiRoutes = implementApiRoutes(fetchProvider, {
 *   getProfile: GetProfile.Route,
 *   updateProfile: UpdateProfile.Route,
 * });
 *
 * // Pass to component as props
 * <ProfilePage apiRoutes={apiRoutes} />
 * ```
 */
export function implementApiRoutes<T extends ApiRouteMap>(
  provider: FetchProvider,
  routes: T,
): ApiRouteImplementations<T> {
  const result = {} as ApiRouteImplementations<T>;
  for (const key of Object.keys(routes) as Array<keyof T>) {
    result[key] = provider.createApiHandler(routes[key]);
  }
  return result;
}

/**
 * Implement multiple EventStream routes with a FetchProvider
 *
 * @example
 * ```typescript
 * const eventStreams = implementEventStreamRoutes(fetchProvider, {
 *   renderStatusStream: RenderStatus.Route,
 * });
 *
 * // Pass to component as props
 * <ProfilePage eventStreams={eventStreams} />
 * ```
 */
type EventStreamRouteImplementations<
  T extends Record<string, AnyEventStreamRoute>,
> = {
  [K in keyof T]: EventStreamHandler<T[K]>;
};

export function implementEventStreamRoutes<
  T extends Record<string, AnyEventStreamRoute>,
>(provider: FetchProvider, routes: T): EventStreamRouteImplementations<T> {
  const result = {} as EventStreamRouteImplementations<T>;
  for (const key of Object.keys(routes) as Array<keyof T>) {
    const route = routes[key];
    if (route === undefined) continue;
    result[key] = provider.createEventStreamHandler(route);
  }
  return result;
}

// ============================================================================
// Create Fetch Transport (Factory Function)
// ============================================================================

/**
 * Configuration for createFetchTransport
 */
export type FetchTransportConfig = {
  /** Base URL for API requests (e.g., 'https://api.example.com'). Defaults to '' for same-origin. */
  baseUrl?: string;
  /** Request-based transport; also used for event streams when supplied. */
  fetch?: (request: Request) => Promise<Response>;
  /** Logger instance */
  logger: Logger;
  /** Include credentials (cookies) in requests */
  includeCredentials?: boolean;
  /** Request timeout in milliseconds */
  timeoutMs?: number;
  /** App identifier used to scope persisted context storage keys. */
  appName: string;
  /** Context codecs known before the first readContext call. */
  contextCodecs?: ContextCodecMap | ReadonlyArray<AnyContextCodec>;
  /** Storage adapters for session and device contexts */
  storageAdapters: {
    session: StorageAdapter;
    device: StorageAdapter;
  };
  /** See `FetchProviderConfig.staleContextExchange`. */
  staleContextExchange?: StaleContextExchange;
};

/**
 * FetchTransport - the interface returned by createFetchTransport
 */
export type FetchTransport = {
  /**
   * Read a context value from storage.
   */
  readContext: ReadContextFn;

  /**
   * Write a context value to storage
   */
  writeContext: (
    storageScope: StorageScope,
    appName: string,
    codecName: string,
    value: unknown,
  ) => void;

  /**
   * Create an API route handler for a specific route.
   * Returns RouterApiRouteHandler object with { route, execute }.
   * Router will build ctx from readContext and call execute(args, ctx).
   */
  createApiHandler: <TRoute extends AnyApiRoute>(
    route: TRoute,
  ) => ClientApiRouteHandler<
    TRoute,
    RouteClientContextType<TRoute>,
    RouteContextResultType<TRoute>
  >;

  createWebhookHandler: FetchProvider['createWebhookHandler'];

  /**
   * Create an EventStream route handler for a specific route
   */
  createEventStreamHandler: <R extends AnyEventStreamRoute>(
    route: R,
  ) => EventStreamHandler<R>;

  /**
   * Subscribe to context changes
   */
  subscribe: (callback: () => void) => () => void;

  /** The underlying FetchProvider instance (for advanced usage) */
  provider: FetchProvider;
};

/**
 * Create a fetch transport for making API requests
 *
 * This is the preferred way to create a client transport. It returns a
 * focused interface with just the methods needed for hydration.
 *
 * @example
 * ```typescript
 * const fetchTransport = createFetchTransport({
 *   baseUrl: appConfig.apiBase,
 *   logger: createLogger(),
 *   includeCredentials: true,
 *   storageAdapters: {
 *     session: createSessionStorageAdapter(appConfig.initialSessionStorage),
 *     device: createLocalStorageAdapter(appConfig.initialDeviceStorage),
 *   },
 * });
 *
 * hydrate(ExampleApp, {
 *   exampleApp,
 *   apiImplementations: {
 *     login: fetchTransport.createApiHandler(loginRoute),
 *     getBoard: fetchTransport.createApiHandler(getBoardRoute),
 *   },
 *   readContext: fetchTransport.readContext,
 * });
 * ```
 */
export function createFetchTransport(
  config: FetchTransportConfig,
): FetchTransport {
  const provider = new FetchProvider({
    baseUrl: config.baseUrl ?? '',
    logger: config.logger,
    fetch: config.fetch,
    includeCredentials: config.includeCredentials,
    timeoutMs: config.timeoutMs,
    appName: config.appName,
    contextCodecs: config.contextCodecs,
    storageAdapters: config.storageAdapters,
    staleContextExchange: config.staleContextExchange,
  });

  return {
    readContext: (appName, codec) => provider.readContext(appName, codec),

    writeContext: (storageScope, appName, codecName, value) =>
      provider.writeContext(storageScope, appName, codecName, value),

    createApiHandler: (route) => provider.createApiHandler(route),

    createWebhookHandler: (route, codec) =>
      provider.createWebhookHandler(route, codec),

    createEventStreamHandler: (route) =>
      provider.createEventStreamHandler(route),

    subscribe: (callback) => provider.subscribe(callback),

    provider,
  };
}
