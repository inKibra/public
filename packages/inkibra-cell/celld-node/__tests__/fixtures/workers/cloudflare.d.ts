// What these fixtures use of Cloudflare's built-in modules (a Worker's own
// project has them from `@cloudflare/workers-types`).

declare module 'cloudflare:workers' {
  export class WorkflowEntrypoint<Env = unknown, Params = unknown> {
    constructor(ctx: unknown, env: Env);
    readonly ctx: unknown;
    readonly env: Env;
    run(event: WorkflowEvent<Params>, step: WorkflowStep): Promise<unknown>;
  }
  export type WorkflowEvent<Params> = {
    payload: Params;
    timestamp: Date;
    instanceId: string;
  };
  export type WorkflowStepConfig = {
    retries?: {
      limit: number;
      delay: number | string;
      backoff?: 'constant' | 'linear' | 'exponential';
    };
    timeout?: number | string;
  };
  export type WorkflowStep = {
    do<T>(name: string, callback: () => T | Promise<T>): Promise<T>;
    do<T>(
      name: string,
      config: WorkflowStepConfig,
      callback: () => T | Promise<T>,
    ): Promise<T>;
    sleep(name: string, duration: number | string): Promise<void>;
    sleepUntil(name: string, timestamp: Date | number): Promise<void>;
    waitForEvent<T>(
      name: string,
      options: { type: string; timeout?: number | string },
    ): Promise<{ payload: T; type: string; timestamp: Date }>;
  };
}

declare module 'cloudflare:workflows' {
  export class NonRetryableError extends Error {
    constructor(message: string, name?: string);
  }
}

declare module 'cloudflare:sockets' {
  export type Socket = {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<Uint8Array>;
    readonly opened: Promise<unknown>;
    close(): Promise<void>;
    startTls(options?: { expectedServerHostname?: string }): Socket;
  };
  export function connect(
    address: string | { hostname: string; port: number },
    options?: { secureTransport?: 'off' | 'on' | 'starttls' },
  ): Socket;
}

// Libraries the `dialer` fixture uses as an application would (the drill's
// build takes them from the repository's store).
declare module 'stripe' {
  import type { Agent } from 'node:https';
  export default class Stripe {
    constructor(key: string, config: object);
    static createNodeHttpClient(agent?: Agent): unknown;
    customers: {
      create(input: object): Promise<{ id: string; email: string }>;
    };
  }
}
declare module 'ws/wrapper.mjs' {
  export default class WebSocket {
    constructor(url: string, options?: object);
    on(event: 'open', listener: () => void): void;
    on(event: 'message', listener: (data: Buffer) => void): void;
    on(event: 'error', listener: (error: Error) => void): void;
    send(text: string): void;
    close(): void;
  }
}
declare module 'ws' {
  export default class WebSocket {
    constructor(url: string, options?: object);
    on(event: 'open' | 'pong', listener: () => void): void;
    on(event: 'message', listener: (data: Buffer) => void): void;
    on(event: 'close', listener: (code: number) => void): void;
    on(event: 'error', listener: (error: Error) => void): void;
    addEventListener(
      type: 'message',
      listener: (event: { data: unknown }) => void,
    ): void;
    onmessage: ((event: { data: unknown }) => void) | null;
    send(text: string): void;
    ping(): void;
    close(code?: number): void;
  }
}
