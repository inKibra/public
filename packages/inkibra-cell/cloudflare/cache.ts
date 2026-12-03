// Workers' Cache API (`caches.default`, `caches.open(name)`;
// developers.cloudflare.com/workers/runtime-apis/cache/) on Cell: each
// process (an app process, a cell's executor) keeps its own cache in memory,
// bounded by bytes and evicting the least recently used. On Workers the
// cache is a data center's, shared by its isolates, and may drop anything at
// any time; a per-process cache keeps that contract (a miss is always
// allowed) without sharing across processes.
//
// As Workers does: only GET requests are kept, keyed by URL; `put` refuses
// a 206, a `Vary: *` and a non-GET; a response that says `no-store` or
// `private` (or sets a cookie without `private=Set-Cookie`) is not kept; its
// lifetime is `s-maxage`, else `max-age`, else `Expires`; `match` answers a
// copy with `cf-cache-status: HIT`; `delete` answers whether it held it.

const MAX_BYTES = 64 * 1024 * 1024;

type Kept = {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array;
  expires: number;
};

const keyOf = (request: RequestInfo | URL): { url: string; method: string } => {
  if (request instanceof Request)
    return { url: request.url, method: request.method };
  return { url: new URL(String(request)).toString(), method: 'GET' };
};

/** How long a response may be kept, in ms from now; 0: not at all. */
function lifetime(response: Response): number {
  const control = (response.headers.get('cache-control') ?? '').toLowerCase();
  const directives = new Map(
    control
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, value] = part.split('=');
        return [name!.trim(), value?.trim()] as const;
      }),
  );
  if (directives.has('no-store')) return 0;
  const priv = directives.get('private');
  if (directives.has('private') && priv === undefined) return 0;
  if (response.headers.has('set-cookie') && !/set-cookie/i.test(priv ?? ''))
    return 0;
  const seconds = Number(
    directives.get('s-maxage') ?? directives.get('max-age'),
  );
  if (Number.isFinite(seconds)) return Math.max(0, seconds) * 1000;
  const expires = response.headers.get('expires');
  if (expires !== null) {
    const at = Date.parse(expires);
    return Number.isNaN(at) ? 0 : Math.max(0, at - Date.now());
  }
  // (Workers keeps a response without directives for a default while; so does this.)
  return 2 * 60 * 60 * 1000;
}

class CellCache {
  readonly #kept = new Map<string, Kept>();
  #bytes = 0;

  #take(url: string): Kept | undefined {
    const kept = this.#kept.get(url);
    if (kept === undefined) return undefined;
    this.#kept.delete(url);
    if (kept.expires <= Date.now()) {
      this.#bytes -= kept.body.byteLength;
      return undefined;
    }
    // Most recently used last.
    this.#kept.set(url, kept);
    return kept;
  }

  async put(
    request: RequestInfo | URL,
    response: Response,
  ): Promise<undefined> {
    const { url, method } = keyOf(request);
    if (method !== 'GET')
      throw new TypeError('Cannot cache response to non-GET request.');
    if (response.status === 206)
      throw new TypeError(
        'Cannot cache response to a range request (206 Partial Content).',
      );
    if ((response.headers.get('vary') ?? '').includes('*'))
      throw new TypeError("Cannot cache response with 'Vary: *' header.");
    if (response.bodyUsed) throw new TypeError('Body has already been used.');
    const body = new Uint8Array(await response.arrayBuffer());
    const ttl = lifetime(response);
    this.delete(url);
    if (ttl === 0 || body.byteLength > MAX_BYTES) return undefined;
    this.#kept.set(url, {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
      body,
      expires: Date.now() + ttl,
    });
    this.#bytes += body.byteLength;
    for (const [key, kept] of this.#kept) {
      if (this.#bytes <= MAX_BYTES) break;
      this.#kept.delete(key);
      this.#bytes -= kept.body.byteLength;
    }
    return undefined;
  }

  async match(
    request: RequestInfo | URL,
    options?: { ignoreMethod?: boolean },
  ): Promise<Response | undefined> {
    const { url, method } = keyOf(request);
    if (method !== 'GET' && options?.ignoreMethod !== true) return undefined;
    const kept = this.#take(url);
    if (kept === undefined) return undefined;
    const headers = new Headers(kept.headers);
    headers.set('cf-cache-status', 'HIT');
    return new Response(kept.body.slice(), {
      status: kept.status,
      statusText: kept.statusText,
      headers,
    });
  }

  async delete(
    request: RequestInfo | URL,
    options?: { ignoreMethod?: boolean },
  ): Promise<boolean> {
    const { url, method } = keyOf(request);
    if (method !== 'GET' && options?.ignoreMethod !== true) return false;
    const kept = this.#kept.get(url);
    if (kept === undefined) return false;
    this.#kept.delete(url);
    this.#bytes -= kept.body.byteLength;
    return kept.expires > Date.now();
  }
}

/** `caches`: the default cache and named ones, in this process. */
export class CellCacheStorage {
  readonly default = new CellCache();
  readonly #named = new Map<string, CellCache>();
  async open(name: string): Promise<CellCache> {
    let cache = this.#named.get(name);
    if (cache === undefined) {
      cache = new CellCache();
      this.#named.set(name, cache);
    }
    return cache;
  }
}
