// The app process entry (design v0.5, "The Bun.serve() adapter"). The host
// owns the public port; the application's own `Bun.serve()` call is bound to
// a private Unix socket the host proxies to. Cell handles in this process are
// stubs: their calls go to the host. SIGTERM is a graceful shutdown: stop
// accepting, let in-flight requests finish, exit.
//
// env: CELL_HOST_SOCKET, CELL_APP_SOCKET (where Bun.serve listens), CELL_HTTP_ENTRY,
// CELL_EGRESS_SOCKET (the node's proxy for what this process sends out)

import type { Server } from 'bun';
import {
  appShutdownWork,
  CapabilityError,
  fromWire,
  installLiveValues,
  installRuntime,
  type SocketFrame,
} from './cell';
import { Channel } from './channel';
import { forgetStreamed, receiveStreamed, streamedBody } from './streamed';
import { installEgress } from './egress';
import { routeWsImports } from './ws-imports';
import {
  fromBase64,
  type HostMessage,
  PROTOCOL_VERSION,
  toBase64,
} from './protocol';

const started = performance.now();
const hostSocket = process.env.CELL_HOST_SOCKET;
const appSocket = process.env.CELL_APP_SOCKET;
const entry = process.env.CELL_HTTP_ENTRY;
if (hostSocket === undefined || appSocket === undefined || entry === undefined)
  throw new Error(
    'CELL_HOST_SOCKET, CELL_APP_SOCKET and CELL_HTTP_ENTRY are required',
  );

const channel = await Channel.open(hostSocket);
const call = async (
  target: { cell: string; key: string },
  method: string,
  args: unknown[],
  service?: string,
  deadlineMs?: number,
) => {
  const id = channel.id();
  const reply = await channel.request(id, {
    t: 'call',
    id,
    target,
    method,
    args,
    chain: null,
    // The app process holds no state: nothing of its own to gate.
    ticket: { fingerprint: null, start: null },
    ...(service === undefined ? {} : { service }),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  if (reply.t !== 'call-result')
    throw new Error(`unexpected host reply ${reply.t}`);
  if (!reply.ok) throw fromWire(reply.error);
  return reply.value;
};
// What the host gives this process (`app-env`): the configuration and the
// secrets its release declares for it, its databases (its identity on the
// host's database socket: the host holds the credentials and the
// connections) and its object stores. Replaced when the secrets change.
type AppEnv = Extract<HostMessage, { t: 'app-env' }>;
let appEnv: AppEnv | undefined;
let frozenEnv: Readonly<Record<string, unknown>> = Object.freeze({});
const received = Promise.withResolvers<void>();
channel.onMessage((message) => {
  // Spike 11: flags and settings the node pushes, for the app's own code.
  if (message.t === 'live') installLiveValues(message.live);
  if (message.t === 'ws-out')
    socketHandler?.(message.socket, message.frame as SocketFrame);
  if (message.t === 'fetch-chunk' || message.t === 'fetch-end')
    receiveStreamed(message);
  if (message.t === 'app-env') {
    appEnv = message;
    frozenEnv = Object.freeze({ ...message.env });
    received.resolve();
  }
});
let socketHandler: ((socket: string, frame: SocketFrame) => void) | undefined;
/** An `upload` fetch's request body, to the host as it is read. */
async function sendBody(
  id: number,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      if (read.value.length > 0)
        channel.send({ t: 'fetch-body', id, data: toBase64(read.value) });
    }
    channel.send({ t: 'fetch-body-end', id, error: null });
  } catch (error) {
    channel.send({
      t: 'fetch-body-end',
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** A request the host carries: to another deployment's app (`service`), or to something the node provides (`node`). */
async function hostFetch(
  to: { service: string } | { node: string },
  request: Request,
): Promise<Response> {
  // The headers are listed before the body is read: Bun fills in a form's
  // content type (its boundary) only when the headers are looked at first.
  const sent = [...request.headers];
  const id = channel.id();
  // Another app reads the request's body as it is sent (an upload, a
  // stream piped on): the body follows the request (`upload`, sendBody).
  const upload = 'service' in to && request.body !== null;
  const body =
    request.body === null || upload
      ? null
      : toBase64(new Uint8Array(await request.arrayBuffer()));
  // Ready before the request leaves: its parts may follow its head at once.
  // Its body streams back where the host can: another deployment's app
  // answers as it goes (an event stream, a long download), as a service
  // binding does on Workers, and so does a static asset (`ASSETS`).
  const body$ = streamedBody(id);
  // A call still unanswered after 5 s is said (and when it is answered):
  // a stalled call between deployments is otherwise silent.
  const target = 'service' in to ? to.service : `node ${to.node}`;
  const what = `${request.method} ${new URL(request.url).pathname}`;
  const asked = Date.now();
  const slow = setTimeout(
    () => console.warn(`[cell] ${target}: ${what} unanswered after 5 s`),
    5_000,
  );
  slow.unref?.();
  const replied = channel
    .request(id, {
      t: 'fetch',
      id,
      ticket: { fingerprint: null, start: null },
      request: {
        url: request.url,
        method: request.method,
        headers: sent,
        body,
      },
      t0: Date.now(),
      ...to,
      chain: null,
      stream: true,
      ...(upload ? { upload: true } : {}),
    })
    .finally(() => {
      clearTimeout(slow);
      const ms = Date.now() - asked;
      if (ms >= 5_000)
        console.warn(`[cell] ${target}: ${what} answered after ${ms} ms`);
    });
  // After the request (it is sent as `request` is called), in order: the
  // target may answer before it has read all of it.
  if (upload) void sendBody(id, request.body as ReadableStream<Uint8Array>);
  const reply = await replied;
  if (reply.t !== 'fetch-result')
    throw new Error(`unexpected host reply ${reply.t}`);
  if (!reply.ok) {
    forgetStreamed(id);
    throw fromWire(reply.error);
  }
  const { status, headers, body: payload } = reply.response;
  const empty = status === 101 || status === 204 || status === 304;
  if (reply.stream === true) {
    if (empty) void body$.cancel();
    return new Response(empty ? null : body$, { status, headers });
  }
  // Answered whole (a host that cannot stream it).
  forgetStreamed(id);
  return new Response(empty ? null : fromBase64(payload), {
    status,
    headers,
  });
}

installRuntime({
  appEnv: () => frozenEnv,
  // Client WebSockets this process holds for cells.
  socketHolder: () => appEnv?.socketHolder,
  onSocketFrame: (handler) => {
    socketHandler = handler;
  },
  socketCount: (open) => channel.send({ t: 'ws-count', open }),
  databaseOptions(name) {
    const grant = appEnv?.databases?.[name];
    if (grant === undefined || appEnv?.databaseSocket === undefined)
      throw new CapabilityError(
        `database ${name}: the app is not given it (app({ databases: ['${name}'] }))`,
      );
    return {
      adapter: 'postgres',
      path: appEnv.databaseSocket,
      prepare: false,
      ...grant,
    };
  },
  objectStoreSettings(name) {
    const settings = appEnv?.objectStores?.[name];
    if (settings === undefined)
      throw new CapabilityError(
        `object store ${name}: the app is not given it (app({ objectStores: ['${name}'] }))`,
      );
    return settings;
  },
  call: (target, method, args, options) =>
    call(target, method, args, undefined, options?.deadlineMs),
  // Spike 11: another deployment's cells and app process (`service()`).
  serviceCall: (service, target, method, args, options) =>
    call(target, method, args, service, options?.deadlineMs),
  serviceFetch: (service, request) => hostFetch({ service }, request),
  nodeFetch: (node, request) => hostFetch({ node }, request),
});

type ServeOptions = Parameters<typeof Bun.serve>[0];
const servers: Server<unknown>[] = [];
const serve = Bun.serve.bind(Bun);
Bun.serve = ((options: ServeOptions) => {
  // Whatever port the application asked for, it listens where the host proxies.
  const server = serve({
    ...options,
    port: undefined,
    hostname: undefined,
    unix: appSocket,
  } as ServeOptions);
  servers.push(server);
  return server;
}) as typeof Bun.serve;

let stopping = false;
process.on('SIGTERM', async () => {
  if (stopping) return;
  stopping = true;
  const t0 = performance.now();
  // stop(false): close the listener, keep serving open requests until done.
  await Promise.all(servers.map((server) => server.stop(false)));
  // What the application still owes (a Worker's `waitUntil`), for up to 10 s.
  await Promise.race([
    Promise.allSettled(appShutdownWork().map((finish) => finish())),
    Bun.sleep(10_000),
  ]);
  console.error(
    `app-entry: drained in ${(performance.now() - t0).toFixed(1)} ms`,
  );
  process.exit(0);
});

// Its way out, before any of the application's code runs: the process has
// no network, and `fetch` goes through the node (egress.ts).
if (process.env.CELL_EGRESS_SOCKET !== undefined)
  await installEgress(process.env.CELL_EGRESS_SOCKET);

// The env is here before the application is imported.
await received.promise;
routeWsImports(entry);
await import(entry);
channel.send({
  t: 'ready',
  protocol: PROTOCOL_VERSION,
  pid: process.pid,
  bun: `${Bun.version}+${Bun.revision.slice(0, 9)}`,
  importMs: performance.now() - started,
});
