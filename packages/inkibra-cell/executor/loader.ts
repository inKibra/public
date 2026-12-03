// `ctx.loader` (spike 11): code loaded at runtime, with only the
// capabilities the cell passes it.
//
// - **vm** (default): the modules are `node:vm` source-text modules in a
//   context of their own, in the cell's thread. Their globals are the web
//   platform's plain data APIs (console, URL, TextEncoder, structuredClone,
//   ...), the cell's own gated timers, the `env` passed in, and `fetch` only
//   when `outbound` grants hosts (the cell's mediated fetch, limited to
//   those hosts; the host still applies the cell's namespace policy). Every
//   call into the loaded code runs under `vm`'s timeout, so synchronous
//   running is bounded per call; the cell's input gate meters its time as
//   the cell's. A `node:vm` context is not a security boundary: code that
//   escapes it has the cell's permissions, and the executor's sandbox and
//   the host's policy are the backstop (design v0.5, trust model).
// - **thread**: a Bun Worker thread with its own heap and module graph,
//   started on first call and stopped when idle. For code that needs real
//   separation (a separate heap; `terminate()`); its CPU is not metered as
//   the cell's deliveries.
//
// Either way the loaded code belongs to its cell: replies resume the
// caller through the cell's input gate, its fetches are the cell's outputs,
// and fencing the cell (dropping it, or killing its process) ends it.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import vm from 'node:vm';
import {
  CapabilityError,
  type CellLoader,
  type LoadedCode,
  type LoadOptions,
} from '../cell/cell';
import { io, registerDiagnostics } from './io';

/** The cell's fetch and timers, which loaded code may be given. */
export type LoaderHost = {
  fetch: typeof fetch;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
};

const stats = { vmLoaded: 0, threadLoaded: 0, live: 0 };
registerDiagnostics('loader', () => ({ ...stats }));

const sourceOf = (
  specifier: string,
  module: LoadOptions['modules'][string],
): string => {
  if (typeof module === 'string') return module;
  if ('js' in module) return module.js;
  if ('text' in module) return `export default ${JSON.stringify(module.text)};`;
  if ('json' in module) return `export default ${JSON.stringify(module.json)};`;
  throw new CapabilityError(
    `loader: module ${specifier} has a kind Cell does not load`,
  );
};

const hostOf = (url: string): string => {
  const parsed = new URL(url);
  return parsed.host;
};

/** `fetch` for loaded code: the cell's mediated fetch, limited to `hosts`. */
function limitedFetch(
  host: LoaderHost,
  outbound: LoadOptions['outbound'],
): typeof fetch | undefined {
  if (outbound === null || outbound === undefined) return undefined;
  const allowed = new Set(outbound.hosts);
  const limited = (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (
      !allowed.has(hostOf(request.url)) &&
      !allowed.has(new URL(request.url).hostname)
    )
      return Promise.reject(
        new CapabilityError(`loaded code may not reach ${hostOf(request.url)}`),
      );
    return host.fetch(request);
  };
  return limited as typeof fetch;
}

// ---- vm -------------------------------------------------------------------------

type SourceTextModule = {
  link(
    linker: (
      specifier: string,
      referrer: SourceTextModule,
    ) => SourceTextModule | Promise<SourceTextModule>,
  ): Promise<void>;
  readonly identifier: string;
  evaluate(options?: { timeout?: number }): Promise<void>;
  readonly namespace: Record<string, unknown>;
};
type SourceTextModuleConstructor = new (
  source: string,
  options: {
    context: vm.Context;
    identifier?: string;
    /** `import()` inside the module: resolved to the loaded code's own modules only. */
    importModuleDynamically?: (
      specifier: string,
      referrer: SourceTextModule,
    ) => Promise<SourceTextModule>;
  },
) => SourceTextModule;
const SourceTextModule = (
  vm as unknown as { SourceTextModule: SourceTextModuleConstructor }
).SourceTextModule;
const CALL = new vm.Script('__cellCall()');

/** Counted once: by `dispose()`, or when the code is collected undisposed. */
type Released = { done: boolean };
const vmCollected = new FinalizationRegistry<Released>((released) => {
  if (released.done) return;
  released.done = true;
  stats.live -= 1;
});

class VmCode implements LoadedCode {
  readonly #context: vm.Context;
  readonly #ready: Promise<SourceTextModule>;
  readonly #timeoutMs: number;
  readonly #released: Released = { done: false };
  #disposed = false;

  constructor(options: LoadOptions, host: LoaderHost) {
    this.#timeoutMs = options.timeoutMs ?? 1000;
    // The web platform's data and stream APIs a Worker has (spike 11:
    // ConstructCell's script sandbox builds on `performance`, `crypto` and
    // `Math`), the cell's own gated timers, and the capabilities passed.
    const globals: Record<string, unknown> = {
      console,
      URL,
      URLSearchParams,
      URLPattern: (globalThis as { URLPattern?: unknown }).URLPattern,
      TextEncoder,
      TextDecoder,
      TextEncoderStream,
      TextDecoderStream,
      atob,
      btoa,
      structuredClone,
      queueMicrotask,
      Headers,
      Request,
      Response,
      FormData,
      Blob,
      File,
      ReadableStream,
      WritableStream,
      TransformStream,
      CompressionStream,
      DecompressionStream,
      AbortController,
      AbortSignal,
      Event,
      EventTarget,
      DOMException,
      performance,
      navigator: { userAgent: 'inkibra-cell' },
      crypto,
      setTimeout: host.setTimeout,
      clearTimeout: host.clearTimeout,
      setInterval: host.setInterval,
      clearInterval: host.clearInterval,
      env: options.env ?? {},
    };
    const fetchFor = limitedFetch(host, options.outbound);
    if (fetchFor !== undefined) globals.fetch = fetchFor;
    this.#context = vm.createContext(globals);
    const modules = new Map<string, SourceTextModule>();
    const ready = new Map<string, Promise<SourceTextModule>>();
    const evaluateTimeoutMs = this.#timeoutMs;
    // A specifier names one of the loaded modules: as given (a bare name),
    // or relative to the importing module (`./x`, `../x`), with or without
    // its `.js`, as a module resolver would find it among these files.
    const resolve = (specifier: string, referrer?: string): string => {
      let name = specifier;
      if (
        referrer !== undefined &&
        (specifier.startsWith('./') || specifier.startsWith('../'))
      )
        name = posix.normalize(posix.join(posix.dirname(referrer), specifier));
      for (const candidate of [name, `${name}.js`, name.replace(/\.js$/, '')])
        if (options.modules[candidate] !== undefined) return candidate;
      throw new CapabilityError(
        `loader: no module ${specifier} (loaded code imports only its own modules)`,
      );
    };
    // `import()` at run time: the module, linked and evaluated once.
    const dynamic = (name: string): Promise<SourceTextModule> => {
      let pending = ready.get(name);
      if (pending === undefined) {
        pending = (async () => {
          const module = load(name);
          await module.link((inner, referrer) =>
            load(resolve(inner, referrer.identifier)),
          );
          await module.evaluate({ timeout: evaluateTimeoutMs });
          return module;
        })();
        ready.set(name, pending);
      }
      return pending;
    };
    const load = (name: string): SourceTextModule => {
      const existing = modules.get(name);
      if (existing !== undefined) return existing;
      const module = options.modules[name];
      if (module === undefined)
        throw new CapabilityError(
          `loader: no module ${name} (loaded code imports only its own modules)`,
        );
      const compiled = new SourceTextModule(sourceOf(name, module), {
        context: this.#context,
        identifier: name,
        importModuleDynamically: (specifier, referrer) =>
          dynamic(resolve(specifier, referrer.identifier)),
      });
      modules.set(name, compiled);
      return compiled;
    };
    this.#ready = dynamic(resolve(options.main));
    stats.vmLoaded += 1;
    stats.live += 1;
    vmCollected.register(this, this.#released, this.#released);
  }

  async call(
    method: string,
    args: unknown[],
    entrypoint?: string,
  ): Promise<unknown> {
    if (this.#disposed)
      throw new CapabilityError('loader: this code was disposed');
    const main = await this.#ready;
    const target = main.namespace[entrypoint ?? 'default'];
    if (target === undefined || target === null)
      throw new CapabilityError(
        `loader: the main module has no export ${entrypoint ?? 'default'}`,
      );
    const fn = (target as Record<string, unknown>)[method];
    if (typeof fn !== 'function')
      throw new TypeError(
        `loader: ${entrypoint ?? 'default'}.${method} is not a function`,
      );
    // The synchronous part of the call runs under vm's timeout; what it
    // awaits resumes through the cell's gate like any of the cell's work.
    // (Only one synchronous section runs at a time, so the slot is safe.)
    this.#context.__cellCall = () => fn.apply(target, args);
    let result: unknown;
    try {
      result = CALL.runInContext(this.#context, { timeout: this.#timeoutMs });
    } finally {
      this.#context.__cellCall = undefined;
    }
    return await result;
  }

  entrypoint<T>(name?: string): T {
    return new Proxy(
      {},
      {
        get: (_target, method) => {
          if (typeof method !== 'string' || method === 'then') return undefined;
          return (...args: unknown[]) => this.call(method, args, name);
        },
      },
    ) as T;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    vmCollected.unregister(this.#released);
    if (!this.#released.done) {
      this.#released.done = true;
      stats.live -= 1;
    }
  }
}

// ---- thread ---------------------------------------------------------------------

const LOADER_ROOT = process.env.CELL_LOADER_DIR ?? '/tmp/cell-loader';
/** A loaded thread with nothing in flight is stopped after this long. */
const THREAD_IDLE_MS = 1_000;

const THREAD_BOOTSTRAP = `
let mod;
let env = {};
const allowed = new Set();
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (!allowed.has(url.host) && !allowed.has(url.hostname))
    return Promise.reject(new Error('loaded code may not reach ' + url.host));
  return new Promise((resolve, reject) => {
    const id = 'f' + Math.random().toString(36).slice(2);
    pendingFetches.set(id, { resolve, reject });
    request.arrayBuffer().then((body) => postMessage({ fetch: { id, url: request.url, method: request.method, headers: [...request.headers], body: body.byteLength ? body : null } }));
  });
};
const pendingFetches = new Map();
self.onmessage = async (event) => {
  const data = event.data;
  if (data.fetchResult !== undefined) {
    const pending = pendingFetches.get(data.fetchResult.id);
    pendingFetches.delete(data.fetchResult.id);
    if (pending === undefined) return;
    if (data.fetchResult.ok) pending.resolve(new Response(data.fetchResult.body, { status: data.fetchResult.status, headers: data.fetchResult.headers }));
    else pending.reject(new Error(data.fetchResult.error));
    return;
  }
  const { id, main, entrypoint, method, args } = data;
  if (main !== undefined) {
    env = data.env ?? {};
    globalThis.env = env;
    for (const host of data.hosts ?? []) allowed.add(host);
    try {
      mod = await import(main);
      postMessage({ id, ok: true });
    } catch (error) {
      postMessage({ id, ok: false, error: { name: error?.name ?? 'Error', message: String(error?.message ?? error) } });
    }
    return;
  }
  try {
    const target = mod[entrypoint ?? 'default'];
    if (target === undefined) throw new Error('the main module has no export ' + (entrypoint ?? 'default'));
    const value = await target[method](...args);
    postMessage({ id, ok: true, value });
  } catch (error) {
    postMessage({ id, ok: false, error: { name: error?.name ?? 'Error', message: String(error?.message ?? error), code: typeof error?.code === 'string' ? error.code : undefined } });
  }
};
`;

/** Where a module named `specifier` lives so that the loaded code's own specifiers resolve to it. */
const modulePath = (dir: string, specifier: string) =>
  join(
    dir,
    'node_modules',
    /\.(m?js|cjs)$/.test(specifier) ? specifier : `${specifier}.js`,
  );

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

class ThreadCode implements LoadedCode {
  #worker: Worker | undefined;
  #ready: Promise<void> | undefined;
  #dir: string | undefined;
  #next = 1;
  readonly #pending = new Map<number, Pending>();
  #idle: unknown;
  readonly #fetch: typeof fetch | undefined;

  constructor(
    private readonly options: LoadOptions,
    host: LoaderHost,
  ) {
    this.#fetch = limitedFetch(host, options.outbound);
    stats.threadLoaded += 1;
  }

  #materialize(): { dir: string; main: string } {
    const dir = join(
      LOADER_ROOT,
      `${process.pid}-${stats.threadLoaded}-${crypto.randomUUID()}`,
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'bootstrap.js'), THREAD_BOOTSTRAP);
    // Loaded code imports its own modules by bare specifier: each lives
    // where Bun's resolution finds that specifier.
    for (const [specifier, module] of Object.entries(this.options.modules)) {
      const path = modulePath(dir, specifier);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, sourceOf(specifier, module));
    }
    return { dir, main: modulePath(dir, this.options.main) };
  }

  #start(): Promise<void> {
    if (this.#ready !== undefined) return this.#ready;
    stats.live += 1;
    const { dir, main } = this.#materialize();
    this.#dir = dir;
    const worker = new Worker(join(dir, 'bootstrap.js'));
    this.#worker = worker;
    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as {
        id?: number;
        ok?: boolean;
        value?: unknown;
        error?: { name: string; message: string; code?: string };
        fetch?: {
          id: string;
          url: string;
          method: string;
          headers: [string, string][];
          body: ArrayBuffer | null;
        };
      };
      if (data.fetch !== undefined) {
        void this.#relayFetch(data.fetch);
        return;
      }
      const pending =
        data.id === undefined ? undefined : this.#pending.get(data.id);
      if (pending === undefined || data.id === undefined) return;
      this.#pending.delete(data.id);
      if (data.ok === true) pending.resolve(data.value);
      else
        pending.reject(
          Object.assign(
            new Error(data.error?.message ?? 'loaded code failed'),
            {
              name: data.error?.name ?? 'Error',
              ...(data.error?.code === undefined
                ? {}
                : { code: data.error.code }),
            },
          ),
        );
      this.#scheduleStop();
    };
    worker.onerror = (event: ErrorEvent) => {
      for (const pending of this.#pending.values())
        pending.reject(new Error(`loaded thread crashed: ${event.message}`));
      this.#pending.clear();
      this.dispose();
    };
    this.#ready = this.#post({
      main,
      env: this.options.env ?? {},
      hosts:
        this.options.outbound === null || this.options.outbound === undefined
          ? []
          : this.options.outbound.hosts,
    }).then(() => undefined);
    return this.#ready;
  }

  /** A fetch from the thread is the cell's own mediated fetch (gated as the cell's). */
  async #relayFetch(request: {
    id: string;
    url: string;
    method: string;
    headers: [string, string][];
    body: ArrayBuffer | null;
  }) {
    const reply = (result: Record<string, unknown>) =>
      this.#worker?.postMessage({ fetchResult: { id: request.id, ...result } });
    if (this.#fetch === undefined) {
      reply({
        ok: false,
        error: 'this loaded code has no network (outbound: null)',
      });
      return;
    }
    try {
      const response = await this.#fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
      });
      reply({
        ok: true,
        status: response.status,
        headers: [...response.headers],
        body: await response.arrayBuffer(),
      });
    } catch (error) {
      reply({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #post(message: Record<string, unknown>): Promise<unknown> {
    const id = this.#next++;
    // The reply resumes the invocation that made the call, through the gate.
    return new Promise((resolve, reject) => {
      this.#pending.set(id, {
        resolve: io().resume(resolve),
        reject: io().resume(reject),
      });
      this.#worker?.postMessage({ ...message, id });
    });
  }

  #scheduleStop(): void {
    if (this.#pending.size > 0) return;
    io().clearTimeout(this.#idle);
    const handle = io().setTimeout(() => {
      if (this.#pending.size === 0) this.#stop();
    }, THREAD_IDLE_MS);
    if (typeof handle === 'object') handle.unref?.();
    this.#idle = handle;
  }

  async call(
    method: string,
    args: unknown[],
    entrypoint?: string,
  ): Promise<unknown> {
    io().clearTimeout(this.#idle);
    await this.#start();
    return this.#post({ entrypoint, method, args });
  }

  entrypoint<T>(name?: string): T {
    return new Proxy(
      {},
      {
        get: (_target, method) => {
          if (typeof method !== 'string' || method === 'then') return undefined;
          return (...args: unknown[]) => this.call(method, args, name);
        },
      },
    ) as T;
  }

  #stop(): void {
    if (this.#worker === undefined) return;
    stats.live -= 1;
    this.#worker.terminate();
    this.#worker = undefined;
    this.#ready = undefined;
    if (this.#dir !== undefined)
      rmSync(this.#dir, { recursive: true, force: true });
    this.#dir = undefined;
  }

  dispose(): void {
    this.#stop();
  }
}

/**
 * The cell's loader. What it loaded and the cell still references is
 * disposed when the cell is dropped; what nothing references any more is
 * collected, as a Worker Loader's unreferenced Worker is. (Spike 13: holding
 * every load until the cell was dropped kept each context alive, 180 MB per
 * 1000 loads; ConstructCell's script sandbox loads once per replay step, and
 * an Alfred-like construct lives for days. The GCP soak's executor grew
 * 13 MB a minute and its CPU with it, until the node fell behind.)
 */
export function createLoader(
  host: LoaderHost,
): CellLoader & { disposeAll(): void } {
  const loaded = new Set<WeakRef<LoadedCode>>();
  const forget = new FinalizationRegistry<WeakRef<LoadedCode>>((ref) =>
    loaded.delete(ref),
  );
  return {
    load(options) {
      const code =
        options.isolation === 'thread'
          ? new ThreadCode(options, host)
          : new VmCode(options, host);
      const ref = new WeakRef<LoadedCode>(code);
      loaded.add(ref);
      forget.register(code, ref, ref);
      return code;
    },
    disposeAll() {
      for (const ref of loaded) {
        ref.deref()?.dispose();
        forget.unregister(ref);
      }
      loaded.clear();
    },
  };
}
