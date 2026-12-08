// A local Artifacts for tests: the same repository and index cells, their
// SQLite in bun:sqlite, each repository's agent as a local process (real
// git, no container), packs in a directory served by signed URLs, and the
// conformance Worker's routes (`/call`, `/git/...`) on one port. The fleet
// drill (drills/artifacts.ts) runs the same cells on real nodes.

import { Database } from 'bun:sqlite';
import {
  linkSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { artifactsBinding } from './binding';
import { gitRoute, remoteOf, serveGit } from './git-http';
import { IndexCell } from './index-cell';
import type { PackStore } from './packs';
import { type Agent, type RepoHost, RepoCell, type Row } from './repo';

export function sqliteStorage(path: string) {
  const db = new Database(path, { create: true });
  db.run('PRAGMA journal_mode = WAL');
  let depth = 0;
  return {
    db,
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const statement = db.query(query);
        const rows = statement.all(...(bindings as never[])) as Row[];
        return { toArray: () => rows };
      },
    },
    transactionSync<T>(closure: () => T): T {
      if (depth > 0) return closure();
      depth++;
      try {
        return db.transaction(closure)();
      } finally {
        depth--;
      }
    },
  };
}

/** Packs in a directory, reached by HMAC-signed URLs on a local server. */
export function localPackStore(dir: string) {
  mkdirSync(dir, { recursive: true });
  const secret = crypto.randomUUID();
  const sign = (method: string, key: string, expires: number) =>
    new Bun.CryptoHasher('sha256', secret)
      .update(`${method}\n${key}\n${expires}`)
      .digest('hex');
  let failing = false;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      if (failing) return new Response('unavailable', { status: 503 });
      const url = new URL(request.url);
      const key = decodeURIComponent(url.pathname.slice(1));
      const expires = Number(url.searchParams.get('expires'));
      if (
        url.searchParams.get('sig') !== sign(request.method, key, expires) ||
        expires < Date.now()
      )
        return new Response('forbidden', { status: 403 });
      const path = join(dir, key);
      if (request.method === 'PUT') {
        mkdirSync(dirname(path), { recursive: true });
        await Bun.write(path, await request.arrayBuffer());
        return new Response(null, { status: 200 });
      }
      const file = Bun.file(path);
      if (!(await file.exists()))
        return new Response('not found', { status: 404 });
      return new Response(file);
    },
  });
  const walk = (at: string, prefix: string): string[] => {
    try {
      return readdirSync(join(dir, at), { withFileTypes: true }).flatMap(
        (entry) =>
          entry.isDirectory()
            ? walk(join(at, entry.name), prefix)
            : [join(at, entry.name)],
      );
    } catch {
      return [];
    }
  };
  let markFault: 'fail' | 'hang' | null = null;
  const store: PackStore & {
    stop(): void;
    setFailing(on: boolean): void;
    /** Markers that fail, or never answer. */
    setMarkFault(fault: 'fail' | 'hang' | null): void;
    dir: string;
  } = {
    dir,
    async presign(method, key, ttlS) {
      const expires = Date.now() + ttlS * 1000;
      return `http://127.0.0.1:${server.port}/${encodeURIComponent(key).replaceAll('%2F', '/')}?expires=${expires}&sig=${sign(method, key, expires)}`;
    },
    async mark(key) {
      if (markFault === 'fail') throw new Error('marker refused');
      if (markFault === 'hang') await new Promise(() => undefined);
      const path = join(dir, `${key}.committed`);
      mkdirSync(dirname(path), { recursive: true });
      await Bun.write(path, '');
    },
    async head(key) {
      try {
        const stat = statSync(join(dir, key));
        return { size: stat.size, uploaded: stat.mtime };
      } catch {
        return null;
      }
    },
    async delete(key) {
      rmSync(join(dir, key), { force: true });
    },
    async *list(prefix) {
      for (const key of walk('', prefix).sort())
        if (key.startsWith(prefix)) {
          const stat = statSync(join(dir, key));
          yield { key, size: stat.size, uploaded: stat.mtime };
        }
    },
    stop: () => server.stop(true),
    setFailing: (on) => {
      failing = on;
    },
    setMarkFault: (fault) => {
      markFault = fault;
    },
  };
  return store;
}

const AGENT = join(import.meta.dir, 'agent', 'agent.ts');

/** A repository's agent as a local process: started on first use, as a container is. */
export function localAgent(
  dir: string,
): Agent & { kill(): void; started: () => number } {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let port = 0;
  let starts = 0;
  const start = async () => {
    if (child !== undefined && child.exitCode === null) return;
    starts++;
    // A random port, another when it was taken (a busy machine runs drills
    // in the same range): the agent exits when it cannot listen.
    for (let attempt = 0; attempt < 5; attempt++) {
      port = 20000 + Math.floor(Math.random() * 20000);
      const spawned = Bun.spawn([process.execPath, AGENT], {
        env: {
          ...process.env,
          PORT: String(port),
          AGENT_DIR: dir,
          AGENT_HOST: '127.0.0.1',
          AGENT_HOOKS: join(import.meta.dir, 'agent', 'hooks'),
        },
        stdout: 'ignore',
        stderr: 'inherit',
      });
      child = spawned;
      for (let i = 0; i < 100 && spawned.exitCode === null; i++) {
        try {
          const health = await fetch(`http://127.0.0.1:${port}/health`);
          if (health.ok && spawned.exitCode === null) return;
        } catch {
          await Bun.sleep(50);
        }
      }
      spawned.kill(9);
      await spawned.exited;
    }
    throw new Error('the agent did not start');
  };
  return {
    async fetch(path, init) {
      await start();
      return fetch(`http://127.0.0.1:${port}${path}`, init);
    },
    async destroy() {
      child?.kill(9);
      await child?.exited;
      child = undefined;
      rmSync(dir, { recursive: true, force: true });
    },
    kill() {
      child?.kill(9);
      child = undefined;
    },
    started: () => starts,
  };
}

const roundTrip = <T>(value: T): T =>
  value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);

/** A local Artifacts: cells, agents, packs, and the conformance Worker's routes. */
export function localArtifacts(
  options: {
    dir?: string;
    namespace?: string;
    /** Packs through a node-like cache (attach-packs) instead of signed URLs. */
    attached?: boolean;
    /** Cloudflare's documented limits, smaller for a test. */
    limits?: { folderEntries?: number; repositoryBytes?: number };
  } = {},
) {
  const dir = options.dir ?? join(tmpdir(), `artifacts-${crypto.randomUUID()}`);
  const namespace = options.namespace ?? 'cell-conf';
  mkdirSync(dir, { recursive: true });
  const packs = localPackStore(join(dir, 'packs'));
  const repos = new Map<
    string,
    {
      cell: RepoCell;
      agent: ReturnType<typeof localAgent>;
      storage: ReturnType<typeof sqliteStorage>;
      /** A test's fault: runs before each request to the agent (it may kill it, or throw). */
      intercept?: (path: string, init?: RequestInit) => Promise<void> | void;
      /** Runs after each answer from the agent. */
      after?: (path: string, init?: RequestInit) => Promise<void> | void;
    }
  >();
  let restores = 0;
  let cutPushAnswers = 0;
  let failAdopts = 0;
  let failRegistrations = 0;
  const indexes = new Map<string, IndexCell>();
  let origin = '';
  const peers: RepoHost['peers'] = {
    repo: (ns, name) => ({
      adoptFork: async (args) =>
        roundTrip(await repoCell(ns, name).cell.adoptFork(roundTrip(args))),
    }),
    index: (ns) => ({
      register: async (entry) => {
        if (failRegistrations > 0) {
          failRegistrations--;
          throw new Error('the index did not answer');
        }
        return indexCell(ns).register(roundTrip(entry));
      },
      unregister: async (name, id) => indexCell(ns).unregister(name, id),
    }),
  };
  function repoCell(ns: string, name: string) {
    const key = `${ns}:${name.toLowerCase()}`;
    let held = repos.get(key);
    if (held === undefined)
      held = openRepo(key, join(dir, `${encodeURIComponent(key)}.sqlite`));
    return held;
  }
  function openRepo(key: string, path: string) {
    const storage = sqliteStorage(path);
    const agent = localAgent(
      join(dir, 'agents', `${encodeURIComponent(key)}-${restores}`),
    );
    const held: NonNullable<ReturnType<typeof repos.get>> = {
      storage,
      agent,
      cell: undefined as unknown as RepoCell,
    };
    held.cell = new RepoCell({
      storage,
      agent: {
        async fetch(path, init) {
          await held.intercept?.(path, init);
          const answer = await agent.fetch(path, init);
          await held.after?.(path, init);
          return answer;
        },
        destroy: () => agent.destroy(),
      },
      packs,
      packPrefix: 'artifacts/',
      remote: (n, r) => remoteOf(origin, n, r),
      peers,
      compactAfter: 1_000,
      setAlarm: (at) => {
        const timer = setTimeout(
          () => void held.cell.alarm().catch(() => undefined),
          Math.max(0, at - Date.now()),
        );
        timer.unref?.();
      },
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      ...(options.attached === true
        ? {
            attached: localAttached(
              join(dir, 'cache'),
              join(
                dir,
                'agents',
                `${encodeURIComponent(key)}-${restores}-mount`,
              ),
              join(
                dir,
                'agents',
                `${encodeURIComponent(key)}-${restores}-outbox`,
              ),
              packs,
              () => failAdopts > 0 && failAdopts-- > 0,
            ),
          }
        : {}),
    });
    repos.set(key, held);
    return held;
  }
  /**
   * Restores a repository's cell to `image` (its SQLite as it was, as `cell
   * restore --version` brings back a version): a new cell over it, with a new
   * container.
   */
  function restoreRepo(ns: string, name: string, image: Uint8Array) {
    const key = `${ns}:${name.toLowerCase()}`;
    repos.get(key)?.agent.kill();
    restores++;
    const path = join(
      dir,
      `${encodeURIComponent(key)}-restored-${restores}.sqlite`,
    );
    writeFileSync(path, image);
    return openRepo(key, path);
  }
  const indexStorages = new Map<string, ReturnType<typeof sqliteStorage>>();
  function indexStorage(ns: string) {
    let storage = indexStorages.get(ns);
    if (storage === undefined) {
      storage = sqliteStorage(
        join(dir, `index-${encodeURIComponent(ns)}.sqlite`),
      );
      indexStorages.set(ns, storage);
    }
    return storage;
  }
  function indexCell(ns: string) {
    let cell = indexes.get(ns);
    if (cell === undefined) {
      cell = new IndexCell({
        storage: indexStorage(ns),
        packs,
        packPrefix: 'artifacts/',
        repo: (n, r) => ({
          namedPacks: () => repoCell(n, r).cell.namedPacks(),
          confirmRegistration: () => repoCell(n, r).cell.confirmRegistration(),
        }),
      });
      indexes.set(ns, cell);
    }
    return cell;
  }
  const call = (target: object) => async (method: string, args: unknown[]) => {
    const run = (target as Record<string, (...a: unknown[]) => unknown>)[
      method
    ];
    if (typeof run !== 'function') throw new Error(`no method ${method}`);
    return roundTrip(await run.apply(target, roundTrip(args)));
  };
  const binding = artifactsBinding(namespace, {
    repo: (ns, name) => call(repoCell(ns, name).cell),
    index: (ns) => call(indexCell(ns)),
  });
  const namespaces = new Set([namespace]);
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    // As a Worker's server on a node (cloudflare/worker.ts): Workers' largest request.
    maxRequestBodySize: 500 * 1000 * 1000,
    async fetch(request) {
      const url = new URL(request.url);
      const route = gitRoute(url, namespaces);
      if (route !== null) {
        const answer = await serveGit(
          request,
          route,
          (ns, name) => repoCell(ns, name).cell,
        );
        // A client that goes away as the push's answer begins.
        if (cutPushAnswers > 0 && url.pathname.endsWith('/git-receive-pack')) {
          cutPushAnswers--;
          await answer.body?.cancel();
          return new Response(null, { status: 502 });
        }
        return answer;
      }
      if (url.pathname === '/call' && request.method === 'POST')
        return callRoute(binding, request);
      return new Response('not found', { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  return {
    url: origin,
    namespace,
    binding,
    packs,
    repoCell,
    restoreRepo,
    /** The next `n` pushes' answers are cut off as they begin (the client gone). */
    cutPushAnswers(n: number) {
      cutPushAnswers = n;
    },
    /** The namespace's index fails the next `n` registrations. */
    failRegistrations(n: number) {
      failRegistrations = n;
    },
    /** Removes a repository from its namespace's index by hand (as a lost registration would). */
    dropFromIndex(ns: string, name: string) {
      indexStorage(ns).sql.exec(
        'DELETE FROM repos WHERE lname = ?',
        name.toLowerCase(),
      );
    },
    /** The node refuses the next `n` adoptions from a container's outbox (attach-packs). */
    failAdopts(n: number) {
      failAdopts = n;
    },
    indexCell,
    async close() {
      server.stop(true);
      for (const { agent } of repos.values()) agent.kill();
      packs.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The conformance Worker's `/call` (conformance/worker.ts), over a binding. */
export async function callRoute(
  binding: ReturnType<typeof artifactsBinding>,
  request: Request,
): Promise<Response> {
  const { op, args = [] } = (await request.json()) as {
    op: string;
    args?: unknown[];
  };
  const wire = async (value: unknown) =>
    value instanceof Blob
      ? {
          $blob: Buffer.from(await value.arrayBuffer()).toString('base64'),
          type: value.type,
          size: value.size,
        }
      : value;
  try {
    if (op.startsWith('repo.')) {
      const [name, ...rest] = args;
      const repo = (await binding.get(name as string)) as unknown as Record<
        string,
        (...a: unknown[]) => Promise<unknown>
      >;
      const method = op.slice(5);
      return Response.json({
        value: (await wire(await repo[method]?.(...rest))) ?? null,
      });
    }
    const run = (
      binding as unknown as Record<
        string,
        (...a: unknown[]) => Promise<unknown>
      >
    )[op];
    if (run === undefined) throw new TypeError(`no such op ${op}`);
    const value = await run(...args);
    if (op === 'get')
      return Response.json({
        value: { handle: true, members: Object.keys(value as object).sort() },
      });
    return Response.json({ value: (await wire(value)) ?? null });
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
}

/**
 * The node's pack cache, locally (as the containers track's attach-packs
 * does it on a node): files by sha256 in `cache`, linked into a mount,
 * fetched from the object store by key when missing and checked; adopted
 * from an outbox into the cache and uploaded to the store.
 */
export function localAttached(
  cache: string,
  mount: string,
  outbox: string,
  packs: ReturnType<typeof localPackStore>,
  /** A test's fault: true refuses this adoption. */
  refuse: () => boolean = () => false,
) {
  mkdirSync(cache, { recursive: true });
  mkdirSync(mount, { recursive: true });
  mkdirSync(outbox, { recursive: true });
  const sha256 = (bytes: Uint8Array) =>
    new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  const stats = { attaches: 0, cached: 0, downloaded: 0, adopted: 0 };
  return {
    mount,
    outbox,
    stats,
    async attach(
      files: readonly { sha256: string; name: string; key: string }[],
    ) {
      let cached = 0;
      let downloaded = 0;
      stats.attaches++;
      for (const file of files) {
        const entry = join(cache, file.sha256);
        if (await Bun.file(entry).exists()) cached++;
        else {
          const bytes = new Uint8Array(
            await Bun.file(join(packs.dir, file.key)).arrayBuffer(),
          );
          if (sha256(bytes) !== file.sha256)
            throw new Error(`attach ${file.key}: hash mismatch`);
          await Bun.write(entry, bytes);
          downloaded++;
        }
        const target = join(mount, file.name);
        mkdirSync(dirname(target), { recursive: true });
        if (!(await Bun.file(target).exists())) linkSync(entry, target);
      }
      stats.cached += cached;
      stats.downloaded += downloaded;
      return { cached, downloaded };
    },
    async adopt(name: string, options: { sha256: string; key: string }) {
      if (refuse())
        throw new Error(`adopt ${name}: the container did not answer`);
      const bytes = new Uint8Array(
        await Bun.file(join(outbox, name)).arrayBuffer(),
      );
      const digest = sha256(bytes);
      if (digest !== options.sha256)
        throw new Error(`adopt ${name}: hash mismatch`);
      await Bun.write(join(cache, digest), bytes);
      const target = join(packs.dir, options.key);
      mkdirSync(dirname(target), { recursive: true });
      await Bun.write(target, bytes);
      rmSync(join(outbox, name), { force: true });
      stats.adopted++;
      return { sha256: digest, size: bytes.length };
    },
  };
}
