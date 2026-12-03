// The conformance suite's Worker: Cloudflare's Artifacts binding (`env.ARTIFACTS`)
// behind one route, so the same calls reach real Artifacts (this Worker
// deployed to Cloudflare) and Cell's (this Worker on a Cell fleet). Plain
// Workers code: nothing here is Cell's.
//
//   POST /call { op, args } -> { value } | { error: { name, code, numericCode, message } }
//
// `op` is a namespace method (`create`, `get`, `import`, `list`, `delete`)
// or `repo.<method>` with the repository's name first in `args`. Blobs come
// back as `{ $blob: base64, type, size }`. Every request carries the shared
// secret (`x-conformance-secret`), so the deployed Worker is no open door to
// the namespace.

type Env = { ARTIFACTS: Artifacts; CONFORMANCE_SECRET: string };

type Artifacts = Record<
  string,
  ((...args: unknown[]) => Promise<unknown>) | undefined
> & {
  get(name: unknown): Promise<unknown>;
};
type Repo = Record<string | symbol, (...args: unknown[]) => Promise<unknown>>;

const toBase64 = (bytes: Uint8Array): string => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

async function wire(value: unknown): Promise<unknown> {
  if (value instanceof Blob)
    return {
      $blob: toBase64(new Uint8Array(await value.arrayBuffer())),
      type: value.type,
      size: value.size,
    };
  return value;
}

const REPO_METHODS = new Set([
  'info',
  'createToken',
  'listTokens',
  'revokeToken',
  'readBlob',
  'readTree',
  'readCommit',
  'readFile',
  'log',
  'fork',
]);
const NAMESPACE_METHODS = new Set([
  'create',
  'get',
  'import',
  'list',
  'delete',
]);

async function call(env: Env, op: string, args: unknown[]): Promise<unknown> {
  if (op.startsWith('repo.')) {
    const method = op.slice('repo.'.length);
    if (!REPO_METHODS.has(method)) throw new TypeError(`no such op ${op}`);
    const [name, ...rest] = args;
    const repo = (await env.ARTIFACTS.get(name)) as Repo;
    try {
      // An RPC stub's methods are called on it, never taken off it.
      return await wire(await repo[method]?.(...rest));
    } finally {
      repo[Symbol.dispose]?.();
    }
  }
  if (!NAMESPACE_METHODS.has(op)) throw new TypeError(`no such op ${op}`);
  const value = await env.ARTIFACTS[op]?.(...args);
  if (op === 'get') {
    // A handle is a capability: what crosses is what it has.
    const repo = value as Repo;
    const members = Object.keys(repo).sort();
    repo[Symbol.dispose]?.();
    return { handle: true, members };
  }
  return wire(value);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.headers.get('x-conformance-secret') !== env.CONFORMANCE_SECRET)
      return new Response('forbidden', { status: 403 });
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/call')
      return new Response('not found', { status: 404 });
    const { op, args } = (await request.json()) as {
      op: string;
      args?: unknown[];
    };
    try {
      return Response.json({
        value: (await call(env, op, args ?? [])) ?? null,
      });
    } catch (error) {
      const failure = error as {
        name?: unknown;
        code?: unknown;
        numericCode?: unknown;
        message?: unknown;
      };
      return Response.json({
        error: {
          name: failure.name,
          code: failure.code,
          numericCode: failure.numericCode,
          message: failure.message,
          isError: error instanceof Error,
        },
      });
    }
  },
};
