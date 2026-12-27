// The node's loader helper as a loader (docs/environments.md, "Worker
// Loader"): code loaded at runtime runs in the helper's process, which
// holds no secret, no database and no network, on an engine of its own
// (loader/). A cell and a Worker's app process both reach it, as they
// reach the node's image helper.
//
// What the loaded code has of the caller is what the caller passes:
//
// - values, which cross as data (loader/engine/codec.js);
// - functions, in `env` or among a call's arguments: each is a
//   **capability**. The loaded code calls it and waits; the call is carried
//   out here, in the caller, as the caller (its effects are the caller's,
//   gated as the caller's), and the answer goes back. `fn.sync(...)` in the
//   loaded code is the same call answered before it returns.
//
// While loaded code waits on a capability, nothing of it runs: the helper
// can write it out whole (`snapshot`), and a load read back from those
// bytes (`restore`) goes on from the same wait, on any node of the fleet
// with the same loader build.

import {
  CapabilityError,
  type LoadedCode,
  type LoadOptions,
  nodeFetch,
} from '../cell/cell';
// The value codec the helper's engine runs too: a script (one function declaration), imported as its text.
import codecSource from '../loader/engine/codec.js' with { type: 'text' };

type Encoded = unknown;
type Codec = {
  encode(
    value: unknown,
    capability?: (fn: unknown) => number | undefined,
  ): Encoded;
  decode(value: Encoded, capability?: (id: number) => unknown): unknown;
  toBase64(bytes: Uint8Array): string;
  fromBase64(text: string): Uint8Array;
};
const codec = new Function(
  `${codecSource as string}\nreturn loaderCodec();`,
)() as Codec;

type HostCall = {
  call: number;
  payload: { capability: number; args: Encoded };
};
type Step =
  | { status: 'done'; result: { ok: Encoded } | { error: Encoded } }
  | { status: 'wait'; calls: HostCall[] }
  | { status: 'sync'; payload: HostCall['payload'] }
  | { status: 'failed' | 'refused'; message: string };

/** What a waiting load is written out as: the helper's bytes, and the host calls it waits on. */
export type LoadSnapshot = {
  helper: Uint8Array<ArrayBuffer>;
  waiting: HostCall[];
};

/** Loaded code that can be written out while it waits, beyond `LoadedCode`. */
export type NodeLoadedCode = LoadedCode & {
  /**
   * The load as it is now. With a call in flight, call it from inside a
   * capability (the loaded code is then waiting on that very call): the
   * snapshot holds the wait, and `restore` goes on from it.
   */
  snapshot(): Promise<LoadSnapshot>;
};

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

/** How the helper is reached: through the node, unless a test reaches one it started itself. */
export type ReachHelper = (request: Request) => Promise<Response>;
type Post = (
  path: string,
  body: Uint8Array<ArrayBuffer> | Record<string, unknown>,
) => Promise<Response>;
const poster =
  (reach: ReachHelper): Post =>
  (path, body) => {
    const bytes = body instanceof Uint8Array;
    return reach(
      new Request(`http://loader${path}`, {
        method: 'POST',
        headers: {
          'content-type': bytes
            ? 'application/octet-stream'
            : 'application/json',
        },
        body: bytes ? body : JSON.stringify(body),
      }),
    );
  };

/** A load the helper no longer has (it left, or was replaced). */
class LoadGone extends Error {}

async function stepOf(response: Response): Promise<Step> {
  if (response.status === 404)
    throw new LoadGone('the loaded code is gone from the helper');
  const body = (await response.json()) as Step & { error?: string };
  if (response.status !== 200)
    throw new Error(`loader: ${body.error ?? response.status}`);
  return body;
}

/** The capabilities of a load: the caller's functions, by the number that stands for each. */
class Capabilities {
  readonly #functions: ((...args: unknown[]) => unknown)[] = [];
  readonly #numbers = new Map<unknown, number>();
  readonly number = (fn: unknown): number => {
    let id = this.#numbers.get(fn);
    if (id === undefined) {
      id = this.#functions.length;
      this.#functions.push(fn as (...args: unknown[]) => unknown);
      this.#numbers.set(fn, id);
    }
    return id;
  };
  get size(): number {
    return this.#functions.length;
  }
  /** Carries a host call out; its answer as the helper takes it. */
  async answer(
    payload: HostCall['payload'],
  ): Promise<{ ok: Encoded } | { error: Encoded }> {
    const fn = this.#functions[payload.capability];
    try {
      if (fn === undefined)
        throw new CapabilityError(
          `loader: the loaded code has no capability ${payload.capability}`,
        );
      // What the loaded code passes is data: a function of its own does not cross back.
      const args = codec.decode(payload.args) as unknown[];
      // (An answer may hold functions of the caller's too: a reader's methods.)
      return { ok: codec.encode(await fn(...args), this.number) };
    } catch (error) {
      return {
        error: codec.encode(
          error instanceof Error ? error : new Error(String(error)),
        ),
      };
    }
  }
}

class NodeLoaded implements NodeLoadedCode {
  #id: Promise<string> | undefined;
  readonly #capabilities = new Capabilities();
  /** Host calls the loaded code waits on now, for `snapshot`. */
  readonly #waiting = new Map<number, HostCall>();
  /** How many host calls the loaded code has made: each may have had an effect. */
  #asked = 0;
  /** Answers sent so far: each is numbered, and the helper gives them to the code in that order, whichever arrives first. */
  #answers = 0;
  /** Answers on their way to the helper, for `snapshot`. */
  readonly #sending = new Set<Promise<unknown>>();
  #disposed = false;

  constructor(
    private readonly post: Post,
    private readonly options: LoadOptions,
    restored?: { id: string; waiting: HostCall[] },
  ) {
    // The env's functions take their numbers now, in the order the helper will see them.
    this.env = codec.encode(options.env ?? {}, this.#capabilities.number);
    this.#ofEnv = this.#capabilities.size;
    if (restored !== undefined) {
      this.#id = Promise.resolve(restored.id);
      for (const call of restored.waiting) this.#waiting.set(call.call, call);
    }
  }
  private readonly env: Encoded;
  /** How many capabilities `env` holds: `restore` is given those again, and no others. */
  readonly #ofEnv: number;

  #load(): Promise<string> {
    this.#id ??= (async () => {
      const modules: Record<string, string> = {};
      for (const [specifier, module] of Object.entries(this.options.modules))
        modules[specifier] = sourceOf(specifier, module);
      const response = await this.post('/load', {
        modules,
        main: this.options.main,
        env: this.env,
        stepMs: this.options.timeoutMs ?? 1000,
      });
      const body = (await response.json()) as { id?: string; error?: string };
      if (response.status !== 200 || body.id === undefined)
        throw new Error(`loader: ${body.error ?? response.status}`);
      return body.id;
    })();
    return this.#id;
  }

  /** Follows a call to its end: answers what the loaded code asks, as it asks. */
  #drive(id: string, first: Step): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const settle = (body: Record<string, unknown>) =>
        this.post('/settle', { id, ...body }).then(stepOf);
      const handle = (step: Step): void => {
        switch (step.status) {
          case 'done':
            if ('error' in step.result) reject(codec.decode(step.result.error));
            else resolve(codec.decode(step.result.ok));
            return;
          case 'wait':
            for (const call of step.calls) {
              this.#asked += 1;
              this.#waiting.set(call.call, call);
              void this.#capabilities
                .answer(call.payload)
                .then((answer) => {
                  this.#waiting.delete(call.call);
                  const sent = settle({
                    call: call.call,
                    answer,
                    order: this.#answers++,
                  });
                  this.#sending.add(sent);
                  return sent.finally(() => this.#sending.delete(sent));
                })
                .then(handle, reject);
            }
            return;
          case 'sync':
            // (Not after the answers above: the code is blocked until this one comes.)
            this.#asked += 1;
            void this.#capabilities
              .answer(step.payload)
              .then((answer) => settle({ sync: true, answer }))
              .then(handle, reject);
            return;
          default:
            reject(new Error(`loader: ${step.message}`));
        }
      };
      handle(first);
    });
  }

  async call(
    method: string,
    args: unknown[],
    entrypoint?: string,
  ): Promise<unknown> {
    if (this.#disposed)
      throw new CapabilityError('loader: the loaded code was disposed of');
    const encoded = codec.encode(args, this.#capabilities.number);
    const asked = this.#asked;
    for (let attempt = 0; ; attempt++) {
      const id = await this.#load();
      try {
        return await this.#drive(
          id,
          await this.post('/call', {
            id,
            entrypoint: entrypoint ?? null,
            method,
            args: encoded,
          }).then(stepOf),
        );
      } catch (error) {
        // A helper that left took the load with it. Before the loaded code
        // has asked for anything, loading it again loses nothing. After, it
        // would do again what the code already did.
        if (!(error instanceof LoadGone) || attempt > 0 || this.#asked > asked)
          throw error;
        this.#id = undefined;
        this.#answers = 0;
      }
    }
  }

  /** Goes on with the call a restored load was in the middle of. */
  resume(): Promise<unknown> {
    const waiting = [...this.#waiting.values()];
    if (waiting.length === 0)
      throw new CapabilityError('loader: the restored code waits on nothing');
    return this.#load().then((id) =>
      this.#drive(id, { status: 'wait', calls: waiting }),
    );
  }

  entrypoint<T>(name?: string): T {
    return new Proxy(
      {},
      {
        get: (_target, method) =>
          typeof method !== 'string' || method === 'then'
            ? undefined
            : (...args: unknown[]) => this.call(method, args, name),
      },
    ) as T;
  }

  async snapshot(): Promise<LoadSnapshot> {
    // An answer on its way is no longer among the waits: it must be in the load.
    await Promise.allSettled(this.#sending);
    if (this.#capabilities.size > this.#ofEnv)
      throw new Error(
        'loader: the loaded code was given functions in an answer, which no other process has: it cannot be written out',
      );
    const response = await this.post('/snapshot', { id: await this.#load() });
    if (response.status !== 200)
      throw new Error(
        `loader: ${((await response.json()) as { error?: string }).error ?? response.status}`,
      );
    return {
      helper: new Uint8Array(await response.arrayBuffer()),
      waiting: [...this.#waiting.values()],
    };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const id = this.#id;
    this.#id = undefined;
    void id
      ?.then((loaded) => this.post('/dispose', { id: loaded }))
      .catch(() => {});
  }
}

/** The node's loader helper, as `ctx.loader` is: `load`, and `restore` for a load written out. */
export function nodeLoader(
  reach: ReachHelper = (request) => nodeFetch('loader', request),
) {
  const post = poster(reach);
  return {
    /** The helper can wait on the caller's functions, and be written out while it does. */
    hostCalls: true as const,
    load(options: LoadOptions): NodeLoadedCode {
      if (options.outbound !== null && options.outbound !== undefined)
        throw new CapabilityError(
          'loader: code in the node helper has no network; pass it a function that makes the request',
        );
      return new NodeLoaded(post, options);
    },
    /**
     * A load from `snapshot()` bytes, with the same `env` (its functions,
     * in the same places, are the capabilities the code waits on). `resume`
     * goes on with the call it was in the middle of.
     */
    async restore(
      snapshot: LoadSnapshot,
      options: Pick<LoadOptions, 'env' | 'timeoutMs'>,
    ): Promise<{ code: NodeLoadedCode; resume(): Promise<unknown> }> {
      const response = await post('/restore', snapshot.helper);
      const body = (await response.json()) as { id?: string; error?: string };
      if (response.status !== 200 || body.id === undefined)
        throw new Error(`loader: ${body.error ?? response.status}`);
      const code = new NodeLoaded(
        post,
        { modules: {}, main: '', ...options },
        { id: body.id, waiting: snapshot.waiting },
      );
      return { code, resume: () => code.resume() };
    },
  };
}
export type NodeLoader = ReturnType<typeof nodeLoader>;
