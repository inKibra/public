// `ctx.container`: the container a cell owns (docs/environments.md,
// "Containers"). The surface and its messages follow Cloudflare's
// `ctx.container` (as celld's own engine has them, from workerd's
// api/container.c++); the host performs each operation against the node's
// container engine. Starting, stopping, signalling and reaching the
// container are outputs of the cell: the host holds them at the gate.
//
// A raw socket to a port (`getTcpPort(port).connect()`) is one of the
// cell's sockets (`cell/sockets.ts`): the node dials the container, opening
// it and every write are outputs, and what the container sends resumes the
// cell through its input gate. A WebSocket to a port is the Workers
// adapter's client over that socket (`cloudflare/containers.ts`).
//
// Outbound interception (`interceptOutboundHttp`, `interceptAllOutboundHttp`,
// `interceptOutboundHttps`): the node keeps the intercept table and routes
// the container's egress through its proxy (crates/celld/container_egress.rs);
// a request an intercept takes comes back to the cell as the runtime's
// `__container_outbound`, with the description of the `Fetcher` it was
// registered with, and `outbound()` hands it to that `Fetcher`. A loopback
// export (`ctx.exports.Name({ props })`) or a service binding is described
// by name, so it answers after the cell's eviction too; any other object
// answers while this activation lasts.
//
// `exec()` is container-exec.ts. Not carried out: snapshots. They reject,
// saying so.

import type {
  CellContainer,
  ContainerStartOptions,
  OutboundFetcher,
} from './cell';
import { exec } from './container-exec';
import {
  type CellSocket,
  connect as cellConnect,
  type SocketAddress,
  type SocketOptions,
} from '../cell/sockets';
import {
  fromBase64,
  toBase64,
  type WireRequest,
  type WireResponse,
} from './protocol';

/** One operation, answered by the host. */
export type ContainerRequest = (
  op: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

const envList = (
  env: Record<string, unknown> | undefined,
): [string, string][] => {
  const list: [string, string][] = [];
  for (const [name, value] of Object.entries(env ?? {})) {
    const text = String(value);
    if (name.includes('='))
      throw new Error(`Environment variable names cannot contain '=': ${name}`);
    if (name.includes('\0'))
      throw new Error(
        `Environment variable names cannot contain '\\0': ${name}`,
      );
    if (text.includes('\0'))
      throw new Error(
        `Environment variable values cannot contain '\\0': ${name}`,
      );
    list.push([name, text]);
  }
  return list;
};

const encoder = new TextEncoder();

/** workerd's `requireValidLabels`. */
const labelList = (
  labels: Record<string, unknown> | undefined,
): [string, string][] => {
  const entries = Object.entries(labels ?? {});
  if (entries.length > 10)
    throw new Error('Cannot specify more than 10 container labels');
  return entries.map(([name, raw], index) => {
    const value = String(raw);
    if (name.length === 0) throw new Error('Label names cannot be empty');
    if (encoder.encode(name).length > 16)
      throw new Error(`Label names cannot exceed 16 bytes (index ${index})`);
    if (encoder.encode(value).length > 64)
      throw new Error(`Label values cannot exceed 64 bytes (index ${index})`);
    for (const [kind, text] of [
      ['names', name],
      ['values', value],
    ] as const)
      for (let i = 0; i < text.length; i++)
        if (text.charCodeAt(i) < 0x20)
          throw new Error(
            `Label ${kind} cannot contain control characters (index ${index})`,
          );
    return [name, value];
  });
};

const INSTANCE_TYPES = [
  'lite',
  'basic',
  'standard-1',
  'standard-2',
  'standard-3',
  'standard-4',
];

/** workerd's `requireResourceAmount`. */
const resourceAmount = (value: unknown, name: string): number => {
  const number = Number(value);
  if (!(Number.isFinite(number) && number > 0))
    throw new RangeError(
      `Container resource ${name} must be a finite number greater than 0.`,
    );
  if (number !== Math.floor(number))
    throw new RangeError(`Container resource ${name} must be an integer.`);
  if (number > Number.MAX_SAFE_INTEGER)
    throw new RangeError(
      `Container resource ${name} exceeds Number.MAX_SAFE_INTEGER.`,
    );
  return number;
};

/** `start()`'s `image`, `containerSnapshot` and `instance`, checked as workerd checks them. */
const startSource = (options: ContainerStartOptions) => {
  const source: Record<string, unknown> = {};
  if (options.image !== undefined && options.containerSnapshot !== undefined)
    throw new TypeError(
      '`image` and `containerSnapshot` are mutually exclusive.',
    );
  if (options.image !== undefined) {
    const image = String(options.image);
    if (image.length === 0)
      throw new TypeError('Container image reference cannot be empty.');
    if (image.length > 4096)
      throw new TypeError(
        'Container image reference cannot exceed 4096 bytes.',
      );
    for (let i = 0; i < image.length; i++) {
      const code = image.charCodeAt(i);
      if (!(code > 0x20 && code < 0x7f))
        throw new TypeError(
          'Container image reference must contain only non-space printable ASCII characters.',
        );
    }
    source.image = image;
  }
  if (options.containerSnapshot !== undefined) {
    const id = String(options.containerSnapshot.id ?? '');
    if (id.length === 0)
      throw new TypeError('Container snapshot ID cannot be empty.');
    source.containerSnapshot = id;
  }
  const instance = options.instance;
  if (typeof instance === 'string') {
    if (!INSTANCE_TYPES.includes(instance))
      throw new TypeError('Invalid container instance type.');
    source.instance = instance;
  } else if (instance !== undefined) {
    const vcpu = Number(instance.vcpu);
    if (!(Number.isFinite(vcpu) && vcpu > 0))
      throw new RangeError(
        'Container resource vcpu must be a finite number greater than 0.',
      );
    source.instance = {
      vcpu,
      memoryMib: resourceAmount(instance.memoryMib, 'memoryMib'),
      diskMb: resourceAmount(instance.diskMb, 'diskMb'),
    };
  }
  return source;
};

/** A request to one of its ports: the head, and the body as it arrives (null: in `response`). */
export type ContainerFetch = (args: {
  port: number;
  request: WireRequest;
}) => Promise<{
  response: WireResponse;
  body: ReadableStream<Uint8Array> | null;
}>;

/** Cloudflare's ceiling on `setInactivityTimeout()`: 6 hours. */
const MAX_INACTIVITY_MS = 21_600_000;

const unavailable = (what: string) => () =>
  Promise.reject(new Error(`${what} is not available on a fleet`));

/** The most of an intercepted response the cell carries back (the node's request limit too). */
const OUTBOUND_BODY_LIMIT = 64 * 1024 * 1024;

/** How the node names a `Fetcher` an intercept hands requests to. */
export type OutboundTarget =
  { export: string; props?: unknown } | { binding: string } | { local: number };

/**
 * The Workers adapter's hooks (cloudflare/workers.ts): how a `Fetcher` it
 * made is described, and found again from its description.
 */
export const DESCRIBE_FETCHER = Symbol.for('inkibra-cell.describe-fetcher');
export const RESOLVE_FETCHER = Symbol.for('inkibra-cell.resolve-fetcher');
type FetcherHooks = {
  [DESCRIBE_FETCHER]?: (fetcher: object) => OutboundTarget | undefined;
  [RESOLVE_FETCHER]?: (target: OutboundTarget) => OutboundFetcher | undefined;
};
const hooks = globalThis as FetcherHooks;

/** The `Fetcher`s this activation described by number, per container. */
const localFetchers = new WeakMap<
  CellContainer,
  Map<number, OutboundFetcher>
>();

/**
 * The runtime's `__container_outbound`: a request the container made that
 * an intercept took, for the `Fetcher` `target` describes. Answers whole.
 */
/** A Workers WebSocket, as a `Fetcher`'s 101 response carries it. */
type BridgedSocket = {
  accept(): void;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
};

/** The WebSockets bridged to a container's connection, by the node's token. */
const bridged = new Map<string, BridgedSocket>();
/** Each container's operations, for the frames its bridges send. */
const containerRequests = new WeakMap<CellContainer, ContainerRequest>();

/**
 * The runtime's `__container_outbound_ws`: a frame the container sent on a
 * bridged WebSocket, for the `Fetcher`'s socket.
 */
export function outboundFrame(
  token: string,
  frame: { kind: string; data?: string; code?: number; reason?: string },
): void {
  const socket = bridged.get(token);
  if (socket === undefined) return;
  if (frame.kind === 'text') socket.send(frame.data ?? '');
  else if (frame.kind === 'binary') socket.send(fromBase64(frame.data ?? ''));
  else {
    bridged.delete(token);
    // 1005 and 1006 are never sent: close without a code then.
    const code = frame.code ?? 1000;
    if (code === 1005 || code === 1006) socket.close();
    else socket.close(code, frame.reason ?? '');
  }
}

export async function outbound(
  container: CellContainer | undefined,
  target: OutboundTarget,
  wire: WireRequest,
  websocket?: string | null,
): Promise<WireResponse> {
  const fetcher =
    'local' in target
      ? container === undefined
        ? undefined
        : localFetchers.get(container)?.get(target.local)
      : hooks[RESOLVE_FETCHER]?.(target);
  if (fetcher === undefined)
    throw new Error(
      `the intercept's Fetcher (${JSON.stringify(target)}) is not available: an object that is not a loopback export or a binding answers only in the activation that registered it`,
    );
  const request = new Request(wire.url, {
    method: wire.method,
    headers: wire.headers,
    body:
      wire.body === null || wire.method === 'GET' || wire.method === 'HEAD'
        ? null
        : fromBase64(wire.body),
  });
  const response = await fetcher.fetch(request);
  // A WebSocket: the node holds the container's connection under `websocket`;
  // the `Fetcher`'s socket is bridged to it, frame by frame.
  const socket = (response as unknown as { webSocket?: BridgedSocket | null })
    .webSocket;
  if (
    websocket !== undefined &&
    websocket !== null &&
    response.status === 101 &&
    socket !== undefined &&
    socket !== null
  ) {
    const send =
      container === undefined ? undefined : containerRequests.get(container);
    if (send === undefined)
      throw new Error('this cell has no container to bridge to');
    bridged.set(websocket, socket);
    const forward = (frame: Record<string, unknown>) =>
      send('intercept.ws', { token: websocket, frame }).catch(() => {});
    socket.addEventListener('message', (event: { data: unknown }) => {
      const data = event.data;
      void forward(
        typeof data === 'string'
          ? { kind: 'text', data }
          : {
              kind: 'binary',
              data: toBase64(
                data instanceof ArrayBuffer
                  ? new Uint8Array(data)
                  : new Uint8Array(data as Uint8Array),
              ),
            },
      );
    });
    socket.addEventListener(
      'close',
      (event: { code: number; reason: string }) => {
        if (!bridged.delete(websocket)) return;
        void forward({ kind: 'close', code: event.code, reason: event.reason });
      },
    );
    socket.accept();
    return { status: 101, headers: [...response.headers], body: '' };
  }
  // Held whole on its way back to the container: bounded as its request is.
  const parts: Uint8Array[] = [];
  let size = 0;
  if (response.body !== null)
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.byteLength;
      if (size > OUTBOUND_BODY_LIMIT) {
        await response.body.cancel().catch(() => {});
        throw new Error(
          `the intercept's response is larger than ${OUTBOUND_BODY_LIMIT} bytes`,
        );
      }
      parts.push(part);
    }
  const body = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    body.set(part, at);
    at += part.byteLength;
  }
  return {
    status: response.status,
    headers: [...response.headers],
    body: toBase64(body),
  };
}

/** `running`: what the host answered when the cell started (a container an earlier activation left running is adopted). */
export function createContainer(
  request: ContainerRequest,
  fetchPort: ContainerFetch,
  running: boolean,
  images: Readonly<Record<string, string>> = {},
): CellContainer {
  let isRunning = running;
  const locals = new Map<number, OutboundFetcher>();
  // Numbered from a random start per activation: the node keeps a running
  // container's intercepts across activations, and a later activation's
  // `{ local: n }` must not name an earlier one's Fetcher.
  let nextLocal = Math.floor(Math.random() * 2 ** 40) * 1024 + 1;
  /** The description the node keeps for `fetcher`. */
  const describe = (fetcher: unknown, method: string): OutboundTarget => {
    // (A Workers RPC stub is a callable Proxy: a function.)
    if (
      (typeof fetcher !== 'object' && typeof fetcher !== 'function') ||
      fetcher === null ||
      typeof (fetcher as { fetch?: unknown }).fetch !== 'function'
    )
      throw new TypeError(
        `Failed to execute '${method}' on 'Container': parameter is not of type 'Fetcher'.`,
      );
    const named = hooks[DESCRIBE_FETCHER]?.(fetcher);
    if (named !== undefined) return named;
    for (const [id, known] of locals)
      if (known === fetcher) return { local: id };
    const id = nextLocal++;
    locals.set(id, fetcher as OutboundFetcher);
    return { local: id };
  };
  const intercept = async (
    method: string,
    protocol: 'http' | 'https',
    address: string | undefined,
    fetcher: unknown,
  ) => {
    const target = describe(fetcher, method);
    await request('intercept', {
      protocol,
      ...(address === undefined ? {} : { address: String(address) }),
      target,
    });
  };
  let destroyReason: unknown;
  // The current run's end: its exit code, or why it could not be known.
  let ended: Promise<number> | undefined;
  const watch = (after: Promise<unknown>) => {
    const run = after
      .then(() => request('monitor'))
      .then((answer) => Number((answer as { exitCode?: number }).exitCode));
    ended = run;
    const settle = () => {
      // A later run has its own end.
      if (ended === run) isRunning = false;
    };
    run.then(settle, settle);
  };
  if (running) watch(Promise.resolve());

  const container: CellContainer = {
    get running() {
      return isRunning;
    },
    start(options: ContainerStartOptions = {}) {
      if (isRunning)
        throw new Error(
          'start() cannot be called on a container that is already running.',
        );
      const params = {
        ...startSource(options),
        enableInternet: options.enableInternet === true,
        ...(options.entrypoint === undefined
          ? {}
          : { entrypoint: Array.from(options.entrypoint, String) }),
        env: envList(options.env),
        labels: labelList(options.labels),
      };
      // Fire and forget, as on Cloudflare: a start that fails reports through monitor().
      destroyReason = undefined;
      isRunning = true;
      watch(request('start', params));
    },
    async monitor() {
      if (!isRunning || ended === undefined)
        throw new Error(
          'monitor() cannot be called on a container that is not running.',
        );
      let exitCode: number;
      try {
        exitCode = await ended;
      } catch (error) {
        destroyReason = undefined;
        throw error;
      }
      if (destroyReason !== undefined) {
        const reason = destroyReason;
        destroyReason = undefined;
        throw reason;
      }
      if (exitCode !== 0)
        throw Object.assign(
          new Error(`Container exited with unexpected exit code: ${exitCode}`),
          { exitCode },
        );
    },
    async destroy(error?: unknown) {
      if (!isRunning) return;
      if (destroyReason === undefined) destroyReason = error;
      await request('destroy');
    },
    signal(signo: number) {
      if (!(Number.isInteger(signo) && signo > 0 && signo <= 64))
        throw new RangeError('Invalid signal number.');
      if (!isRunning)
        throw new Error(
          'signal() cannot be called on a container that is not running.',
        );
      request('signal', { signal: signo }).catch(() => {});
    },
    /** The class's images by name (Cloudflare's, for the `durable_object` scheduling policy): its one image, as `default`. */
    get images() {
      return { ...images };
    },
    getTcpPort(port: number) {
      if (!(Number.isInteger(port) && port > 0 && port < 65536))
        throw new TypeError(`Invalid port number: ${port}`);
      return {
        async fetch(
          input: RequestInfo | URL,
          init?: RequestInit,
        ): Promise<Response> {
          const sent =
            input instanceof Request && init === undefined
              ? input
              : new Request(input, init);
          const url = new URL(sent.url);
          if (url.protocol === 'https:')
            throw new Error(
              'Connecting to a container using HTTPS is not currently supported; use HTTP instead. TLS is unnecessary anyway, as the connection is already secure by default.',
            );
          if (url.protocol !== 'http:')
            throw new TypeError(`Fetch API cannot load: ${url}`);
          if (sent.headers.get('upgrade')?.toLowerCase() === 'websocket')
            throw new TypeError(
              "A WebSocket to a container's port is the Workers adapter's (state.container); a native cell uses connect().",
            );
          // (Listed before the body is read: see the shim's fetch.)
          const headers = [...sent.headers];
          const body =
            sent.body === null
              ? null
              : toBase64(new Uint8Array(await sent.arrayBuffer()));
          const wire: WireRequest = {
            url: sent.url,
            method: sent.method,
            headers,
            body,
          };
          const { response: answer, body: streaming } = await fetchPort({
            port,
            request: wire,
          });
          const empty =
            answer.status === 101 ||
            answer.status === 204 ||
            answer.status === 205 ||
            answer.status === 304 ||
            sent.method === 'HEAD';
          if (empty) void streaming?.cancel();
          return new Response(
            empty ? null : (streaming ?? fromBase64(answer.body)),
            {
              status: answer.status,
              headers: answer.headers,
            },
          );
        },
        connect(address?: SocketAddress, options?: SocketOptions): CellSocket {
          return cellConnect(address ?? `container:${port}`, {
            ...options,
            container: port,
          });
        },
      };
    },
    // Cloudflare's (as it answered cell-conf-containers): a rejected
    // TypeError for 0 or less, a rejection past 6 hours.
    async setInactivityTimeout(durationMs: number | bigint) {
      const ms = Number(durationMs);
      if (!(ms > 0))
        throw new TypeError(
          'setInactivityTimeout() cannot be called with a durationMs <= 0',
        );
      if (ms > MAX_INACTIVITY_MS)
        throw new Error(
          'The maximum amount of time that a container can stay disconnected from a Durable Object is 6 hours',
        );
      await request('inactivity', { ms: Math.ceil(ms) });
    },
    exec: (cmd, options) => exec(request, isRunning, cmd, options),
    async inspect() {
      const { info } = (await request('inspect')) as {
        info: { image: string; labels: Record<string, string> } | null;
      };
      return info;
    },
    snapshotDirectory: unavailable('snapshotDirectory()'),
    snapshotContainer: unavailable('snapshotContainer()'),
    interceptOutboundHttp: (addr: string, binding: OutboundFetcher) =>
      intercept('interceptOutboundHttp', 'http', addr, binding),
    interceptOutboundHttps: (addr: string, binding: OutboundFetcher) =>
      intercept('interceptOutboundHttps', 'https', addr, binding),
    interceptAllOutboundHttp: (binding: OutboundFetcher) =>
      intercept('interceptAllOutboundHttp', 'http', undefined, binding),
    interceptOutboundTcp: unavailable('interceptOutboundTcp()'),
    packs: {
      async attach(files, options = {}) {
        return (await request('packs.attach', {
          ...(options.store === undefined
            ? {}
            : // Only its name: the host resolves the grant (the cell's
              // process has no say in which store, or whose).
              { store: String(options.store) }),
          files: Array.from(files, (file) => ({
            sha256: String(file.sha256),
            name: String(file.name),
            ...(file.key === undefined ? {} : { key: String(file.key) }),
          })),
        })) as Awaited<ReturnType<CellContainer['packs']['attach']>>;
      },
      async detach(names) {
        await request('packs.detach', { names: Array.from(names, String) });
      },
      async adopt(name, options = {}) {
        return (await request('packs.adopt', {
          name: String(name),
          ...(options.sha256 === undefined ? {} : { sha256: options.sha256 }),
          ...(options.key === undefined ? {} : { key: String(options.key) }),
          ...(options.store === undefined
            ? {}
            : // Only its name: the host resolves the grant (the cell's
              // process has no say in which store, or whose).
              { store: String(options.store) }),
          upload: options.upload !== false,
        })) as { sha256: string; size: number };
      },
    },
  };
  localFetchers.set(container, locals);
  containerRequests.set(container, request);
  return container;
}
