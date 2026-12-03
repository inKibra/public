// What the conformance fixtures (Workers that run on Cloudflare and on
// Cell) use of Workers' types: a Worker's own project has them from
// `@cloudflare/workers-types`, which would replace Bun's globals here.
/* eslint-disable @typescript-eslint/no-explicit-any */

declare module 'cloudflare:workers' {
  export class RpcTarget {}
  export class DurableObject<Env = unknown> extends RpcTarget {
    constructor(ctx: DurableObjectState, env: Env);
    readonly ctx: DurableObjectState;
    readonly env: Env;
    fetch?(request: Request): Response | Promise<Response>;
  }
  export class WorkerEntrypoint<
    Env = unknown,
    Props = unknown,
  > extends RpcTarget {
    constructor(ctx: ExecutionContext<Props>, env: Env);
    readonly ctx: ExecutionContext<Props>;
    readonly env: Env;
    fetch?(request: Request): Response | Promise<Response>;
  }
}

declare module 'cloudflare:email' {
  export class EmailMessage {
    constructor(from: string, to: string, raw: string | ReadableStream);
  }
}

type SqlRow = Record<string, ArrayBuffer | string | number | null>;
type SqlCursor<T = SqlRow> = Iterable<T> & {
  toArray(): T[];
  one(): T;
  raw(): { toArray(): unknown[][] };
  next(): IteratorResult<T>;
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
};
type DurableStorage = {
  sql: {
    exec<T = SqlRow>(query: string, ...bindings: unknown[]): SqlCursor<T>;
    readonly databaseSize: number;
  };
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  list<T = unknown>(options?: Record<string, unknown>): Promise<Map<string, T>>;
  deleteAll(): Promise<void>;
  transactionSync<T>(closure: () => T): T;
  transaction<T>(
    closure: (txn: DurableStorage & { rollback(): void }) => Promise<T>,
  ): Promise<T>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  kv: {
    get<T = unknown>(key: string): T | undefined;
    list(options?: Record<string, unknown>): Iterable<[string, unknown]>;
  };
};
interface DurableObjectState {
  readonly id: {
    toString(): string;
    equals(other: unknown): boolean;
    readonly name?: string;
  };
  readonly storage: DurableStorage;
  readonly exports: any;
  blockConcurrencyWhile<T>(closure: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  getTags(ws: WebSocket): string[];
  setWebSocketAutoResponse(pair?: WebSocketRequestResponsePair): void;
  getWebSocketAutoResponseTimestamp(ws: WebSocket): Date | null;
}
interface ExecutionContext<Props = unknown> {
  waitUntil(promise: Promise<unknown>): void;
  readonly props: Props;
  readonly exports: any;
}
type DurableObjectNamespace<T = any> = {
  idFromName(name: string): {
    toString(): string;
    equals(other: unknown): boolean;
    readonly name?: string;
  };
  idFromString(id: string): {
    toString(): string;
    equals(other: unknown): boolean;
    readonly name?: string;
  };
  newUniqueId(): {
    toString(): string;
    equals(other: unknown): boolean;
    readonly name?: string;
  };
  get(id: unknown): any;
  getByName(name: string): any;
} & { readonly __class?: T };
type AlarmInvocationInfo = { retryCount: number; isRetry: boolean };
declare class WebSocketPair {
  0: WebSocket;
  1: WebSocket;
}
declare class WebSocketRequestResponsePair {
  constructor(request: string, response: string);
}
interface WebSocket {
  accept(): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): any;
}
interface ResponseInit {
  webSocket?: WebSocket | null;
}
