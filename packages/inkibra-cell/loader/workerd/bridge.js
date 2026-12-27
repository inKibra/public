// The Worker Loader's workerd side (docs/environments.md, "Worker Loader"):
// the module workerd runs in a node's loader sandbox. Loaded code runs in
// workerd's own Worker Loader (`env.LOADER`), so it is Cloudflare's runtime:
// its compatibility dates and flags, nodejs_compat, WebSockets, limits.
//
// Cell's processes reach it through the node (`nodeFetch('workerd', …)`),
// one request at a time, and it reaches them only by their asking: every
// request goes to one Durable Object, the hub, which holds what each Cell
// process (a client) has loaded and what is waiting on it:
//
//   POST /load      {client, name, code}                -> {}
//   POST /call      {client, name, entrypoint, method, args} -> {call}
//   POST /send      {client, messages}                  -> {}
//   POST /receive   {client, waitMs}                    -> {events}
//   POST /drop      {client}                            -> {}
//
// A value crosses as JSON with tagged objects (codec below, as
// cloudflare/workerd-loader.ts encodes it). A function or an object with
// methods in a load's env or a call's arguments is a *capability*: the
// loaded code gets a Fetcher, `ctx.exports.Cap({ props })`, whose `fetch`
// and methods come back to the client as `cap` events, and wait for its
// `answer`. A Response with a WebSocket, and a stream, cross as frames.

import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';

const TAG = '\u0000';
const toB64 = (bytes) => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};
const fromB64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** One client's state in the hub. */
class Client {
  constructor(id) {
    this.id = id;
    this.events = [];
    this.waiter = undefined;
    this.answers = new Map(); // cap call id -> {resolve, reject}
    this.streams = new Map(); // inbound stream id -> controller
    this.readers = new Set(); // of the outbound streams
    this.early = new Map(); // inbound stream id -> messages that came before it was read
    this.earlyWs = new Map(); // ws id -> frames that came before its socket was made
    this.sockets = new Map(); // ws id -> WebSocket (the hub's end)
    this.calls = 0;
    this.next = 1;
    this.seen = Date.now();
  }
  push(event) {
    this.events.push(event);
    const wake = this.waiter;
    this.waiter = undefined;
    wake?.();
  }
}

/** How long a client may be silent before its state goes (cloudflare/workerd-loader.ts asks first after one minute), and how often that is looked for. */
const IDLE_CLIENT_MS = 5 * 60 * 1000;
const IDLE_SWEEP_INTERVAL_MS = 60 * 1000;

export class Hub extends DurableObject {
  clients = new Map();
  lastSweep = 0;

  client(id) {
    let client = this.clients.get(id);
    if (client === undefined) {
      client = new Client(id);
      this.clients.set(id, client);
    }
    client.seen = Date.now();
    return client;
  }

  /**
   * Drops the clients that went away without a `/drop` (their process ended)
   * or have nothing to do here. Never one with a call running, a capability
   * to answer, an open stream or socket, or a poll waiting. Events nobody has
   * fetched do not keep a client, nor a stream it was reading: one that still
   * reads them polls.
   */
  sweepIdle() {
    const now = Date.now();
    if (now - this.lastSweep < IDLE_SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    for (const client of this.clients.values())
      if (
        client.calls === 0 &&
        client.answers.size === 0 &&
        client.streams.size === 0 &&
        client.sockets.size === 0 &&
        client.waiter === undefined &&
        now - client.seen > IDLE_CLIENT_MS
      )
        this.drop(client);
  }

  // ---- values ---------------------------------------------------------------------

  decode(client, value) {
    if (Array.isArray(value)) return value.map((v) => this.decode(client, v));
    if (value === null || typeof value !== 'object') return value;
    const kind = value[TAG];
    if (kind === undefined) {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.decode(client, v);
      return out;
    }
    switch (kind) {
      case 'u':
        return undefined;
      case 'f':
        return Number(value.v);
      case 'b':
        return value.a ? fromB64(value.v).buffer : fromB64(value.v);
      case 'd':
        return new Date(value.v);
      case 'n':
        return BigInt(value.v);
      case 'm':
        return new Map(value.v.map(([k, v]) => [this.decode(client, k), this.decode(client, v)]));
      case 's':
        return new Set(value.v.map((v) => this.decode(client, v)));
      case 'r':
        return new RegExp(value.source, value.flags);
      case 'e':
        return Object.assign(new Error(value.message), { name: value.name, stack: value.stack });
      case 'c': {
        for (const name of value.methods ?? []) ensureMethod(name);
        return this.ctx.exports.Cap({ props: { client: client.id, cap: value.id } });
      }
      case 'S':
        return this.inbound(client, value.id);
      case 'q':
        return new Request(value.url, {
          method: value.method,
          headers: value.headers,
          body: value.body === null ? null : this.decode(client, value.body),
        });
      case 'p':
        return new Response(value.body === null ? null : this.decode(client, value.body), {
          status: value.status,
          statusText: value.statusText,
          headers: value.headers,
        });
      default:
        throw new TypeError(`unknown value kind ${kind}`);
    }
  }

  async encode(client, value) {
    if (value === undefined) return { [TAG]: 'u' };
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number')
      return Number.isFinite(value) ? value : { [TAG]: 'f', v: String(value) };
    if (typeof value === 'bigint') return { [TAG]: 'n', v: value.toString() };
    if (typeof value === 'function')
      throw new TypeError('a function from loaded code cannot cross to Cell');
    if (value instanceof Uint8Array) return { [TAG]: 'b', v: toB64(value) };
    if (value instanceof ArrayBuffer) return { [TAG]: 'b', a: true, v: toB64(new Uint8Array(value)) };
    if (ArrayBuffer.isView(value))
      return { [TAG]: 'b', v: toB64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
    if (value instanceof Date) return { [TAG]: 'd', v: value.getTime() };
    if (value instanceof RegExp) return { [TAG]: 'r', source: value.source, flags: value.flags };
    if (value instanceof Error)
      return { [TAG]: 'e', name: value.name, message: value.message, stack: value.stack };
    if (value instanceof Map)
      return { [TAG]: 'm', v: await Promise.all([...value].map(async ([k, v]) => [await this.encode(client, k), await this.encode(client, v)])) };
    if (value instanceof Set)
      return { [TAG]: 's', v: await Promise.all([...value].map((v) => this.encode(client, v))) };
    if (value instanceof ReadableStream) return { [TAG]: 'S', id: this.outbound(client, value) };
    if (value instanceof Request)
      return {
        [TAG]: 'q',
        url: value.url,
        method: value.method,
        headers: [...value.headers],
        body: value.body === null ? null : { [TAG]: 'S', id: this.outbound(client, value.body) },
      };
    if (value instanceof Response)
      return {
        [TAG]: 'p',
        status: value.status,
        statusText: value.statusText,
        headers: [...value.headers],
        body: value.body === null ? null : { [TAG]: 'S', id: this.outbound(client, value.body) },
      };
    if (Array.isArray(value)) return Promise.all(value.map((v) => this.encode(client, v)));
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = await this.encode(client, v);
    return out;
  }

  /** A stream the client sends: filled by its `chunk` messages (those that came first wait for it). */
  inbound(client, id) {
    return new ReadableStream({
      start: (controller) => {
        client.streams.set(id, controller);
        for (const message of client.early.get(id) ?? []) this.message(client, message);
        client.early.delete(id);
      },
      cancel: () => {
        client.streams.delete(id);
        client.push({ kind: 'cancel', stream: id });
      },
    });
  }

  /** A stream the client receives: read here, sent as `chunk` events. */
  outbound(client, stream) {
    const id = `h${client.next++}`;
    const reader = stream.getReader();
    client.readers.add(reader);
    const pump = async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
          client.push({ kind: 'chunk', stream: id, data: toB64(bytes) });
        }
        client.push({ kind: 'end', stream: id });
      } catch (error) {
        client.push({ kind: 'end', stream: id, error: String(error?.message ?? error) });
      } finally {
        client.readers.delete(reader);
      }
    };
    this.ctx.waitUntil(pump());
    return id;
  }

  // ---- what the client asks ------------------------------------------------------------

  async fetch(request) {
    const cap = request.headers.get('x-cell-cap');
    if (cap !== null) return this.capFetch(JSON.parse(cap), request);
    const url = new URL(request.url);
    const body = await request.json();
    // (The client that asks has been heard from: it is not the one swept.)
    const asking = this.clients.get(body.client);
    if (asking !== undefined) asking.seen = Date.now();
    this.sweepIdle();
    if (url.pathname === '/load') {
      // Only a client's first load makes it. One this Hub does not know
      // otherwise was lost (a restart, an eviction): made again under the
      // same id its call ids would start over, so it is refused, and the
      // caller opens a client with a new id.
      if (body.open !== true && !this.clients.has(body.client))
        return new Response('unknown client', { status: 410 });
      const client = this.client(body.client);
      // Kept by name: `get(id)` reuses it, as Cloudflare's does.
      client.code ??= new Map();
      client.code.set(body.name, body.code);
      return Response.json({});
    }
    if (url.pathname === '/drop') {
      const client = this.clients.get(body.client);
      if (client !== undefined) this.drop(client);
      return Response.json({});
    }
    const client = this.clients.get(body.client);
    if (client === undefined)
      return new Response('unknown client', { status: 410 });
    switch (url.pathname) {
      case '/call': {
        const call = client.next++;
        client.calls++;
        this.ctx.waitUntil(this.run(client, call, body));
        return Response.json({ call });
      }
      case '/send':
        for (const message of body.messages) this.message(client, message);
        return Response.json({});
      case '/receive': {
        if (client.events.length === 0)
          await new Promise((done) => {
            const timer = setTimeout(done, Math.min(body.waitMs ?? 20000, 25000));
            client.waiter = () => {
              clearTimeout(timer);
              done();
            };
          });
        client.waiter = undefined;
        client.seen = Date.now();
        return Response.json({ events: client.events.splice(0) });
      }
      default:
        return new Response('not found', { status: 404 });
    }
  }

  drop(client) {
    const wake = client.waiter;
    client.waiter = undefined;
    wake?.();
    for (const socket of client.sockets.values()) socket.close(1001, 'the caller went away');
    for (const { reject } of client.answers.values()) reject(new Error('the caller went away'));
    for (const controller of client.streams.values()) controller.error(new Error('the caller went away'));
    for (const reader of client.readers) reader.cancel().catch(() => {});
    client.sockets.clear();
    client.answers.clear();
    client.streams.clear();
    client.early.clear();
    client.earlyWs.clear();
    client.events.length = 0;
    client.code?.clear();
    this.clients.delete(client.id);
  }

  worker(client, name) {
    const code = client.code?.get(name);
    if (code === undefined) throw new Error(`nothing is loaded as ${name}`);
    return this.env.LOADER.get(`${client.id}:${name}`, () => ({
      ...code,
      // (Bytes in a module, wasm or data, crossed tagged.)
      modules: Object.fromEntries(
        Object.entries(code.modules).map(([module, value]) => [
          module,
          value !== null && typeof value === 'object'
            ? Object.fromEntries(Object.entries(value).map(([kind, v]) => [kind, this.decode(client, v)]))
            : value,
        ]),
      ),
      env: this.decode(client, code.env ?? {}),
      ...(code.globalOutbound === undefined
        ? {}
        : { globalOutbound: this.decode(client, code.globalOutbound) }),
    }));
  }

  async run(client, call, { name, entrypoint, method, args }) {
    // Nothing by that name: the call never runs, and the caller is told so
    // apart from anything the Worker itself might throw.
    if (client.code?.get(name) === undefined) {
      client.push({ kind: 'result', call, notLoaded: true, error: await this.encode(client, new Error(`nothing is loaded as ${name}`)) });
      client.calls--;
      return;
    }
    try {
      const target = this.worker(client, name).getEntrypoint(entrypoint ?? undefined);
      const decoded = this.decode(client, args ?? []);
      const value =
        method === '$fetch' ? await target.fetch(decoded[0]) : await target[method](...decoded);
      client.push({ kind: 'result', call, value: await this.encode(client, value) });
    } catch (error) {
      client.push({ kind: 'result', call, error: await this.encode(client, toError(error)) });
    } finally {
      client.calls--;
    }
  }

  message(client, message) {
    switch (message.kind) {
      case 'answer': {
        const waiting = client.answers.get(message.id);
        client.answers.delete(message.id);
        if (waiting === undefined) return;
        if ('error' in message) waiting.reject(this.decode(client, message.error));
        else waiting.resolve(message.value);
        return;
      }
      case 'chunk':
      case 'end':
        if (!client.streams.has(message.stream)) {
          // Before the value that names the stream is read: kept for it.
          const early = client.early.get(message.stream) ?? [];
          early.push(message);
          client.early.set(message.stream, early);
          return;
        }
        break;
    }
    switch (message.kind) {
      case 'chunk':
        client.streams.get(message.stream)?.enqueue(fromB64(message.data));
        return;
      case 'end': {
        const controller = client.streams.get(message.stream);
        client.streams.delete(message.stream);
        if (message.error !== undefined) controller?.error(new Error(message.error));
        else controller?.close();
        return;
      }
      case 'ws': {
        const socket = client.sockets.get(message.ws);
        if (socket === undefined) {
          // Frames that follow their answer can come before its socket is made here.
          const early = client.earlyWs.get(message.ws) ?? [];
          early.push(message);
          client.earlyWs.set(message.ws, early);
          return;
        }
        socket.send('text' in message ? message.text : fromB64(message.bytes));
        return;
      }
      case 'ws-close': {
        if (!client.sockets.has(message.ws)) {
          const early = client.earlyWs.get(message.ws) ?? [];
          early.push(message);
          client.earlyWs.set(message.ws, early);
          return;
        }
        const socket = client.sockets.get(message.ws);
        client.sockets.delete(message.ws);
        try {
          socket?.close(message.code === 1005 || message.code === 1006 ? 1000 : message.code, message.reason ?? '');
        } catch {}
        return;
      }
    }
  }

  /** A capability called by loaded code: an event to its client, then its answer (as it crossed). */
  async capRaw(props, method, args) {
    const client = this.clients.get(props.client);
    if (client === undefined) throw new Error('the caller that passed this capability went away');
    const id = client.next++;
    const answered = new Promise((resolve, reject) => client.answers.set(id, { resolve, reject }));
    client.push({ kind: 'cap', id, cap: props.cap, method, args: await this.encode(client, args) });
    return answered;
  }

  async capCall(props, method, args) {
    const client = this.clients.get(props.client);
    const answered = await this.capRaw(props, method, args);
    return client === undefined ? undefined : this.decode(client, answered);
  }

  /** A capability's `fetch`: a WebSocket it answers with is carried in frames. */
  async capFetch(props, request) {
    const headers = new Headers(request.headers);
    headers.delete('x-cell-cap');
    const plain = new Request(request, { headers });
    const answered = await this.capRaw(props, '$fetch', [plain]);
    const client = this.clients.get(props.client);
    if (client === undefined) throw new Error('the caller that passed this capability went away');
    if (answered?.ws !== undefined && answered.ws !== null) {
      const pair = new WebSocketPair();
      const mine = pair[1];
      mine.accept();
      client.sockets.set(answered.ws, mine);
      mine.addEventListener('message', (event) =>
        client.push(
          typeof event.data === 'string'
            ? { kind: 'ws', ws: answered.ws, text: event.data }
            : { kind: 'ws', ws: answered.ws, bytes: toB64(new Uint8Array(event.data)) },
        ),
      );
      mine.addEventListener('close', (event) => {
        if (!client.sockets.has(answered.ws)) return;
        client.sockets.delete(answered.ws);
        client.push({ kind: 'ws-close', ws: answered.ws, code: event.code, reason: event.reason });
      });
      for (const early of client.earlyWs.get(answered.ws) ?? []) this.message(client, early);
      client.earlyWs.delete(answered.ws);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return this.decode(client, answered);
  }
}

const toError = (error) => (error instanceof Error ? error : new Error(String(error)));

/** The capability Fetcher loaded code holds: its methods are the client's. */
export class Cap extends WorkerEntrypoint {
  hub() {
    return this.env.HUB.get(this.env.HUB.idFromName('hub'));
  }
  async fetch(request) {
    const headers = new Headers(request.headers);
    headers.set('x-cell-cap', JSON.stringify(this.ctx.props));
    return this.hub().fetch(new Request(request, { headers }));
  }
}
const RESERVED = new Set(['fetch', 'constructor', 'hub', 'env', 'ctx', 'connect', 'tail', 'trace', 'scheduled', 'queue', 'email', 'alarm', 'test']);
/** A method a capability has, added to `Cap` the first time one crosses. */
function ensureMethod(name) {
  if (RESERVED.has(name) || Object.prototype.hasOwnProperty.call(Cap.prototype, name)) return;
  Object.defineProperty(Cap.prototype, name, {
    value: async function (...args) {
      return this.hub().capCall(this.ctx.props, name, args);
    },
    writable: true,
    configurable: true,
  });
}

export default {
  async fetch(request, env) {
    return env.HUB.get(env.HUB.idFromName('hub')).fetch(request);
  },
};
