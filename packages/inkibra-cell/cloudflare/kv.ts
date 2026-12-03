// Workers KV on a fleet (docs/environments.md, "D1, KV and Queues"). A
// namespace is a cell: its keys are rows of the cell's SQLite, so reads are
// consistent, a write is acknowledged once it is durable, and the namespace
// is checkpointed, forked and restored as any cell is.
//
// The namespace cell and the binding's client are celld's own, unchanged
// (`crates/celld/js/services/kv.js`, written to run in more than one
// engine): this file is the host they run against here. What a host
// supplies: the Durable Object base class, the limits, base64, and where a
// large value goes.
//
// What differs from celld: every value is stored in the cell, whatever its
// size (celld puts values over 1 MiB in the fleet's bucket; a cell here has
// no bucket of its own). A large value therefore costs its size in the
// cell's database and in every copy of it.

import { type CellOptions, handleOver } from '../cell/cell';
// celld's KV service: a script (one function declaration), imported as its text.
import kvSource from '../crates/celld/js/services/kv.js' with { type: 'text' };
import {
  type DurableObjectLike,
  durableObjectCell,
  type DurableObjectStateLike,
} from './workers';

/** The cell type every KV namespace is a cell of. */
export const KV_CELL = 'kv';

/** Every bound `celld_logic::kv` declares, as the service reads them. */
export const KV_LIMITS = {
  maxKeyBytes: 512,
  maxValueBytes: 25 * 1024 * 1024,
  // Every value is inline here (above).
  maxInlineValueBytes: 25 * 1024 * 1024,
  maxMetadataBytes: 1024,
  maxBulkKeys: 100,
  maxListLimit: 1000,
  sweepBatchRows: 256,
  minExpirationTtlMs: 60_000,
  blobSweepMs: 60_000,
  sweepDisabled: false,
  failAfterBlobWrite: false,
  raceSweepPut: false,
  legacySchema: false,
} as const;
export type KvLimits = {
  [K in keyof typeof KV_LIMITS]: (typeof KV_LIMITS)[K] extends boolean
    ? boolean
    : number;
};

type CellClass = new (
  ctx: unknown,
  env: unknown,
) => DurableObjectLike & Record<string, (payload: unknown) => unknown>;
type Client = new (
  namespace: () => { getByName(name: string): unknown },
  cellName: string,
) => object;
type Service = (host: {
  DurableObject: new (ctx: unknown, env: unknown) => object;
  limits: () => KvLimits;
  blob: (
    cell: unknown,
    request: { mode: string },
    value?: Uint8Array,
  ) => Promise<unknown>;
  btoa: (bytes: Uint8Array) => string;
  atob: (text: string) => Uint8Array;
}) => { KvNamespaceCell: CellClass; KvNamespace: Client };

/** celld's service, for limits `limits` (its own; a test shortens the expiry floor). */
export function kvService(limits: KvLimits = KV_LIMITS) {
  const service = new Function(
    `${kvSource as string}\nreturn kvService;`,
  )() as Service;
  return service({
    DurableObject: class {
      constructor(
        readonly ctx: unknown,
        readonly env: unknown,
      ) {}
    },
    limits: () => limits,
    // No value is large enough to leave the cell (maxInlineValueBytes), so
    // nothing is ever in a bucket: there is nothing to read, write or sweep.
    blob: async (_cell, request) => {
      if (request.mode === 'sweep') return {};
      throw new Error(
        'KV_ERROR: this fleet stores every value in its namespace cell',
      );
    },
    btoa: (bytes) => Buffer.from(bytes).toString('base64'),
    atob: (text) => new Uint8Array(Buffer.from(text, 'base64')),
  });
}

// A call to the namespace cell carries bytes (a value) both ways; a cell
// call's arguments and answer are JSON.
const BYTES = '$bytes';
export const encode = (value: unknown): unknown => {
  if (value instanceof Uint8Array)
    return { [BYTES]: Buffer.from(value).toString('base64') };
  if (value instanceof ArrayBuffer)
    return { [BYTES]: Buffer.from(new Uint8Array(value)).toString('base64') };
  if (Array.isArray(value)) return value.map(encode);
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, encode(item)]),
    );
  return value;
};
export const decode = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value === 'object' && value !== null) {
    const bytes = (value as Record<string, unknown>)[BYTES];
    if (typeof bytes === 'string' && Object.keys(value).length === 1)
      return new Uint8Array(Buffer.from(bytes, 'base64'));
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, decode(item)]),
    );
  }
  return value;
};

/** What the binding's client calls on the namespace cell. */
const METHODS = new Set([
  '__kvGet',
  '__kvPut',
  '__kvDelete',
  '__kvList',
  '__kvMetrics',
  '__kvSweep',
]);
type KvCellMethods = {
  kvCall(method: string, payload: unknown): Promise<unknown>;
};

/** The deployment's KV namespaces: registered by `worker()` for a `kv` binding of its own. */
export function kvNamespaceCell(
  options: Omit<CellOptions, 'id'> = {},
  limits: KvLimits = KV_LIMITS,
) {
  const { KvNamespaceCell } = kvService(limits);
  return durableObjectCell(
    KV_CELL,
    (state: DurableObjectStateLike, env) => new KvNamespaceCell(state, env),
    (object): KvCellMethods => ({
      async kvCall(method, payload) {
        const run = METHODS.has(method) ? object[method] : undefined;
        if (run === undefined)
          throw new Error(`KV_ERROR: no such operation ${method}`);
        return encode(await run.call(object, decode(payload)));
      },
    }),
    options,
  );
}

/** `env.KV`: celld's client, over calls to the namespace's cell. */
export function kvNamespace(
  namespace: string,
  call: (
    target: { cell: string; key: string },
    method: string,
    args: unknown[],
  ) => Promise<unknown>,
  limits: KvLimits = KV_LIMITS,
): object {
  const { KvNamespace } = kvService(limits);
  // One cell a namespace (celld names the shard too, for the day there are several).
  const cells = {
    getByName(key: string) {
      const handle = handleOver<KvCellMethods>((method, args) =>
        call({ cell: KV_CELL, key }, method, args),
      );
      return new Proxy(
        {},
        {
          get: (_target, method) =>
            typeof method === 'string'
              ? async (payload: unknown) =>
                  decode(await handle.kvCall(method, encode(payload)))
              : undefined,
        },
      );
    },
  };
  return new KvNamespace(() => cells, `${namespace}.0`);
}
