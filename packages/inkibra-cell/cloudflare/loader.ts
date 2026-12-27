// The Worker Loader binding as an adapter over `ctx.loader` (spike 11; spike
// 8 ran each loaded Worker in a Bun Worker thread of the runtime's own).
//
// `env.LOADER.load(code)` and `.get(id, getCode)` load the Worker's modules
// with the native loader, plus two modules of the adapter's: a
// `cloudflare:workers` module (`WorkerEntrypoint`, `DurableObject`,
// `RpcTarget`) and an entry that instantiates the requested export as a
// Worker would (`new Entrypoint(ctx, env)`) before calling its method.
// `globalOutbound: null` is the native loader's default (no network);
// anything else is refused, since a Workers outbound service has no native
// counterpart here yet.

import {
  CapabilityError,
  type CellLoader,
  type LoadedCode,
  type LoaderModules,
} from '../cell/cell';
import type { LoadSnapshot, NodeLoader } from './node-loader';

type WorkerModule =
  | string
  | {
      js?: string;
      cjs?: string;
      text?: string;
      json?: unknown;
      data?: ArrayBuffer;
    };
export type WorkerCode = {
  mainModule: string;
  modules: Record<string, WorkerModule>;
  compatibilityDate?: string;
  globalOutbound?: unknown;
  env?: Record<string, unknown>;
};

const WORKERS_MODULE = 'cloudflare:workers';
const ENTRY_MODULE = '__cloudflare_entry__';

const CLOUDFLARE_WORKERS = `
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class RpcTarget {}
export const env = globalThis.env ?? {};
`;

const entrySource = (main: string) => `
import * as main from ${JSON.stringify(main)};
const instance = (name) => {
  const exported = name === undefined || name === null ? main.default : main[name];
  if (exported === undefined) throw new Error('the loaded Worker has no export ' + (name ?? 'default'));
  return typeof exported === 'function' ? new exported({ props: {}, waitUntil() {} }, globalThis.env ?? {}) : exported;
};
export default {
  call(name, method, args) {
    const target = instance(name);
    return target[method](...args);
  },
};
`;

function nativeModules(code: WorkerCode): LoaderModules {
  const modules: LoaderModules = {};
  for (const [specifier, module] of Object.entries(code.modules)) {
    if (typeof module === 'string') modules[specifier] = module;
    else if (module.js !== undefined) modules[specifier] = { js: module.js };
    else if (module.text !== undefined)
      modules[specifier] = { text: module.text };
    else if (module.json !== undefined)
      modules[specifier] = { json: module.json };
    else
      throw new CapabilityError(
        `Worker Loader: module ${specifier} has a kind Cell does not load (cjs, data)`,
      );
  }
  modules[WORKERS_MODULE] = { js: CLOUDFLARE_WORKERS };
  modules[ENTRY_MODULE] = { js: entrySource(code.mainModule) };
  return modules;
}

/** A loaded Worker that can be written out while it waits (the node's helper). */
type Snapshotting = LoadedCode & { snapshot(): Promise<LoadSnapshot> };
const snapshotting = (loaded: LoadedCode): loaded is Snapshotting =>
  'snapshot' in loaded;

// A loaded Worker nobody holds any more is disposed of.
const forgotten = new FinalizationRegistry<Promise<LoadedCode>>(
  (loaded) => void loaded.then((code) => code.dispose()).catch(() => {}),
);
/** The stubs with a call running: held here, since the call itself does not keep one from being collected. */
const calling = new Map<object, number>();
const hold = (stub: object) => calling.set(stub, (calling.get(stub) ?? 0) + 1);
const release = (stub: object) => {
  const left = (calling.get(stub) ?? 1) - 1;
  if (left === 0) calling.delete(stub);
  else calling.set(stub, left);
};

export function workerLoaderBinding(
  loader: CellLoader | NodeLoader,
  isolation: 'vm' | 'thread',
  /** The loader waits on functions the Worker passes loaded code (the node's helper). */
  hostCalls = false,
) {
  const load = (code: WorkerCode): LoadedCode => {
    if (code.globalOutbound !== null && code.globalOutbound !== undefined)
      throw new CapabilityError(
        'Worker Loader: only globalOutbound: null is available on Cell',
      );
    return loader.load({
      modules: nativeModules(code),
      main: ENTRY_MODULE,
      env: code.env ?? {},
      outbound: null,
      isolation,
      // A loaded Worker's own CPU limit; the caller bounds the whole run.
      timeoutMs: 30_000,
    });
  };
  const stub = (code: () => Promise<LoadedCode>) => {
    const made = {
      getEntrypoint: (name?: string) =>
        new Proxy<Record<string, (...args: unknown[]) => Promise<unknown>>>(
          {},
          {
            get: (_target, method) => {
              if (typeof method !== 'string' || method === 'then')
                return undefined;
              return async (...args: unknown[]) => {
                hold(made);
                try {
                  return await (
                    await made.loaded()
                  ).call('call', [name ?? null, method, args]);
                } finally {
                  release(made);
                }
              };
            },
          },
        ),
      loaded: code,
      /**
       * The loaded Worker as it is now, to `restore` later (the node's
       * helper only). Called from a function the loaded code is waiting
       * on, the snapshot holds that wait.
       */
      async snapshot(): Promise<LoadSnapshot> {
        const loaded = await code();
        if (!snapshotting(loaded))
          throw new CapabilityError(
            'Worker Loader: only code in the node helper can be written out (isolation: "node")',
          );
        return loaded.snapshot();
      },
      dispose(): void {
        void code()
          .then((loaded) => loaded.dispose())
          .catch(() => {});
      },
      [Symbol.dispose](): void {
        made.dispose();
      },
    };
    forgotten.register(made, code());
    return made;
  };
  const cached = new Map<string, Promise<LoadedCode>>();
  return {
    ...(hostCalls ? { hostCalls: true as const } : {}),
    load: (code: WorkerCode) => {
      const loaded = load(code);
      return stub(async () => loaded);
    },
    get: (id: string, getCode: () => WorkerCode | Promise<WorkerCode>) => {
      let loaded = cached.get(id);
      if (loaded === undefined) {
        loaded = Promise.resolve(getCode()).then(load);
        cached.set(id, loaded);
      }
      const pending = loaded;
      return stub(() => pending);
    },
    /**
     * A loaded Worker from `snapshot()`, with the `env` it was loaded with
     * (its functions are what the code waits on). `resume()` goes on with
     * the call it was in the middle of, and answers what that call answers.
     */
    async restore(
      snapshot: LoadSnapshot,
      env: Record<string, unknown> = {},
    ): Promise<{ resume(): Promise<unknown> }> {
      if (!('restore' in loader))
        throw new CapabilityError(
          'Worker Loader: only code in the node helper can be read back (isolation: "node")',
        );
      const { resume } = await loader.restore(snapshot, {
        env,
        timeoutMs: 30_000,
      });
      return { resume };
    },
  };
}
