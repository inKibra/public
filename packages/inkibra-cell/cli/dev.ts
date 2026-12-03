// `cell dev push`: one deployment's code, live in its own environment on a
// fleet in about a second, again on every save with `--watch`.
//
// A dev push is a real release (the same release record and ledger entry
// as `cell deploy`, so history and rollback are unchanged), made the fast
// way: the environment is resolved once, each push builds on the state the
// last one left (`deploy`'s `basis`), uploads and the release record go up
// together, and the fleet is nudged as soon as the entry is written. It
// refuses a protected environment: shared and production environments
// release through `cell deploy`.

import { type FSWatcher, mkdtempSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AssetOptions } from './assets';
import type { ContainerImages } from './containers';
import { readRoutes } from './environments';
import type { Current } from './ledger';
import { createHash } from 'node:crypto';
import { who } from './ledger';
import { endDebugSession, openDebugSession } from './live';
import {
  deploy,
  type DeployResult,
  nudgeRelease,
  ReleaseError,
} from './release';
import type { Store } from './store';

export type DevPushOptions = {
  store: Store;
  fleet: string;
  deployment: string;
  /** The environment's name on the fleet. */
  environment: string;
  /** What to release: an entry to build here, or files a build of your own wrote. */
  source:
    | { kind: 'entry'; entry: string; worker: boolean }
    | { kind: 'built'; bundle: string; app?: string };
  vars: Readonly<Record<string, string | undefined>>;
  assets?: AssetOptions;
  images?: ContainerImages;
  /** Where to nudge the fleet; by default the environment's own hostname. */
  nudgeUrl?: string;
};

export type DevPush = {
  release: string;
  unchanged: boolean;
  seq: number | null;
  nudged: boolean | null;
  uploaded: boolean;
  ms: { build: number; deploy: number; total: number };
};

/** The environment a dev push may release to, and where its fleet hears of it. */
export async function devTarget(
  store: Store,
  fleet: string,
  deployment: string,
  name: string,
): Promise<{ id: string; nudgeUrl: string }> {
  const found = await readRoutes(store, fleet);
  const route = found?.routes.environments.find(
    (e) =>
      e.deployment === deployment && e.name === name && e.state !== 'deleted',
  );
  if (found === null || route === undefined)
    throw new ReleaseError(
      `fleet ${fleet} has no environment ${deployment}/${name}: bunx cell env create ${name}`,
    );
  if (route.protected === true)
    throw new ReleaseError(
      `${deployment}/${name} is protected: release to it with cell deploy, not cell dev push`,
    );
  return {
    id: route.id,
    nudgeUrl: `https://${route.hostnames[0] ?? `${name}--${deployment}.${found.routes.routingDomain}`}`,
  };
}

/** Builds `entry` for Bun; answers the bundle and the files it was made from. */
async function buildEntry(
  entry: string,
  out: string,
): Promise<{ bundle: string; inputs: string[] }> {
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    outdir: out,
    naming: 'bundle.js',
    metafile: true,
  });
  if (!built.success)
    throw new ReleaseError(
      `bun build ${entry}:\n${built.logs.map(String).join('\n')}`,
    );
  return {
    bundle: join(out, 'bundle.js'),
    inputs: Object.keys(built.metafile?.inputs ?? {})
      .filter((input) => !input.includes('node_modules/'))
      .map((input) => resolve(input)),
  };
}

/**
 * Pushes once, or with `watch`, again after every change once the files
 * have been quiet for `quietMs`: one push at a time, and a change during a
 * push pushes again after it. `report` hears each push (or its error);
 * `signal` ends the watch.
 */
export async function devPush(
  options: DevPushOptions & {
    watch?: boolean;
    quietMs?: number;
    report?: (push: DevPush | { error: string }) => void;
    signal?: AbortSignal;
  },
): Promise<DevPush> {
  const target = await devTarget(
    options.store,
    options.fleet,
    options.deployment,
    options.environment,
  );
  const nudge = options.nudgeUrl ?? target.nudgeUrl;
  const out = mkdtempSync(join(tmpdir(), 'cell-dev-'));
  let basis: Current | undefined;
  let watched: string[] = [];
  const once = async (): Promise<DevPush> => {
    const started = performance.now();
    let bundle: string;
    let app: string | undefined;
    if (options.source.kind === 'entry') {
      const built = await buildEntry(options.source.entry, out);
      bundle = built.bundle;
      app = options.source.worker ? built.bundle : undefined;
      watched = built.inputs;
    } else {
      bundle = options.source.bundle;
      app = options.source.app;
      watched = [bundle, ...(app === undefined ? [] : [app])];
    }
    const builtAt = performance.now();
    const deployed: DeployResult = await deploy({
      store: options.store,
      bundle,
      ...(app === undefined ? {} : { app }),
      deployment: options.deployment,
      environment: target.id,
      name: options.environment,
      fleet: options.fleet,
      vars: options.vars,
      nudge,
      ...(basis === undefined ? {} : { basis }),
      ...(options.assets === undefined ? {} : { assets: options.assets }),
      ...(options.images === undefined ? {} : { images: options.images }),
    });
    basis = deployed.after;
    const done = performance.now();
    return {
      release: deployed.release,
      unchanged: deployed.unchanged,
      seq: deployed.seq,
      nudged: deployed.nudged ?? null,
      uploaded: deployed.bundle.uploaded,
      ms: {
        build: Math.round(builtAt - started),
        deploy: Math.round(done - builtAt),
        total: Math.round(done - started),
      },
    };
  };
  const first = await once();
  options.report?.(first);
  if (options.watch !== true) return first;
  await watchAndPush({
    files: () => watched,
    ...(options.assets === undefined
      ? {}
      : { directories: [resolve(options.assets.directory)] }),
    push: once,
    ...(options.report === undefined ? {} : { report: options.report }),
    ...(options.quietMs === undefined ? {} : { quietMs: options.quietMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return first;
}

/**
 * Pushes again after every change to `files()` (or anything under
 * `directories`) once they have been quiet for `quietMs` (300 ms by
 * default): one push at a time, and a change during a push pushes again
 * after it. `files` is asked again after each push, as a build's inputs
 * change with the code. Ends when `signal` aborts, after the push in
 * flight.
 */
export async function watchAndPush<T>(options: {
  files: () => Iterable<string>;
  directories?: readonly string[];
  push: () => Promise<T>;
  report?: (push: T | { error: string }) => void;
  quietMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  // Each watched file's directory: bundlers and editors replace files by
  // renaming, which a watch on the file itself would lose.
  const quietMs = options.quietMs ?? 300;
  const everything = new Set(options.directories ?? []);
  const watchers = new Map<string, FSWatcher>();
  let wanted = new Set(options.files());
  let timer: Timer | undefined;
  let running: Promise<void> | null = null;
  let again = false;
  const push = async () => {
    if (running !== null) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        try {
          options.report?.(await options.push());
        } catch (error) {
          options.report?.({
            error: error instanceof Error ? error.message : String(error),
          });
        }
        wanted = new Set(options.files());
        follow();
      } while (again);
    })();
    await running;
    running = null;
  };
  const follow = () => {
    const directories = new Set([
      ...[...wanted].map((file) => dirname(file)),
      ...everything,
    ]);
    for (const [directory, watcher] of watchers)
      if (!directories.has(directory)) {
        watcher.close();
        watchers.delete(directory);
      }
    for (const directory of directories) {
      if (watchers.has(directory)) continue;
      const all = everything.has(directory);
      watchers.set(
        directory,
        watch(directory, { recursive: all }, (_event, name) => {
          if (
            !all &&
            (name === null || !wanted.has(join(directory, String(name))))
          )
            return;
          clearTimeout(timer);
          timer = setTimeout(() => void push(), quietMs);
        }),
      );
    }
  };
  follow();
  await new Promise<void>((done) => {
    if (options.signal?.aborted === true) return done();
    options.signal?.addEventListener('abort', () => done(), { once: true });
  });
  clearTimeout(timer);
  for (const watcher of watchers.values()) watcher.close();
  await running;
}

/**
 * Bun's WebSocket client, which takes headers (bun-types' constructor,
 * `Bun.WebSocketOptions`): the DOM library's type of it, which wins in this
 * project, does not say so.
 */
declare const WebSocket: {
  new (url: string | URL, options?: Bun.WebSocketOptions): WebSocket;
  readonly OPEN: number;
};

/** A process a debugger can attach to (`cell dev debug`), as the fleet lists it. */
export type DebugTarget = {
  id: string;
  node: string;
  kind: 'worker' | 'objects';
  /** Where to attach locally: `ws://127.0.0.1:<port>/`. */
  url: string;
};

/** How long a session lasts by default, and at most. */
const DEBUG_DEFAULT_MS = 2 * 3_600_000;
const DEBUG_MAX_MS = 8 * 3_600_000;

/**
 * `cell dev debug`: a debugging session on an unprotected environment
 * (docs/environments.md, "Debugging"). While it lasts, the environment's
 * processes on every node run with Bun's inspector and timers that a pause
 * does not trip; each gets a local port here that a debugger (VS Code's
 * Bun extension, debug.bun.sh) attaches to, piped to the node through its
 * public hostname with the session's token. `report` hears the targets as
 * they change. Ends when `signal` aborts (the session is ended) or when it
 * runs out.
 */
export async function devDebug(options: {
  store: Store;
  fleet: string;
  deployment: string;
  environment: string;
  forMs?: number;
  /** The node's public origin; by default the environment's own hostname. */
  baseUrl?: string;
  /** The first local port; the targets take the ones after it. */
  port?: number;
  report?: (targets: DebugTarget[]) => void;
  signal?: AbortSignal;
}): Promise<{ ended: boolean }> {
  const target = await devTarget(
    options.store,
    options.fleet,
    options.deployment,
    options.environment,
  );
  const base = options.baseUrl ?? target.nudgeUrl;
  const forMs = Math.min(options.forMs ?? DEBUG_DEFAULT_MS, DEBUG_MAX_MS);
  const token = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString('hex');
  const tokenSha256 = createHash('sha256').update(token).digest('hex');
  await openDebugSession(options.store, options.deployment, target.id, {
    until: new Date(Date.now() + forMs).toISOString(),
    tokenSha256,
    by: who(),
  });
  await nudgeRelease(base, options.deployment, target.id);
  const authorization = `Bearer ${token}`;
  const path = `/_cell/debug/${options.deployment}/${target.id}`;
  const remote = new URL(base);
  remote.protocol = remote.protocol === 'https:' ? 'wss:' : 'ws:';
  // One local port per target, kept while the target is listed.
  type Frame = string | Uint8Array<ArrayBuffer>;
  const listening = new Map<
    string,
    { server: { stop: (force?: boolean) => unknown }; url: string }
  >();
  let next = options.port ?? 6499;
  let last = '';
  const refresh = async () => {
    const answer = await fetch(`${base}${path}/targets`, {
      headers: { authorization },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (answer === null || !answer.ok) return;
    const listed = (
      (await answer.json()) as { targets: Omit<DebugTarget, 'url'>[] }
    ).targets;
    for (const each of listed) {
      if (listening.has(each.id)) continue;
      const upstream = `${remote.origin}${path}/${each.id}`;
      const server = Bun.serve<{ remote: WebSocket; queue: Frame[] }>({
        port: next++,
        hostname: '127.0.0.1',
        fetch(request, server) {
          const socketOptions: Bun.WebSocketOptions = {
            headers: { authorization },
          };
          const remoteSocket = new WebSocket(upstream, socketOptions);
          const data = {
            remote: remoteSocket,
            queue: [] as Frame[],
          };
          return server.upgrade(request, { data })
            ? undefined
            : new Response('a debugger attaches with a WebSocket', {
                status: 426,
              });
        },
        websocket: {
          open(local) {
            const { remote: socket, queue } = local.data;
            socket.binaryType = 'arraybuffer';
            socket.addEventListener('open', () => {
              for (const message of queue.splice(0)) socket.send(message);
            });
            socket.addEventListener('message', (event) =>
              local.send(
                typeof event.data === 'string'
                  ? event.data
                  : new Uint8Array(event.data as ArrayBuffer),
              ),
            );
            socket.addEventListener('close', () => local.close());
            socket.addEventListener('error', () => local.close());
          },
          message(local, message) {
            const { remote: socket, queue } = local.data;
            const frame: Frame =
              typeof message === 'string' ? message : new Uint8Array(message);
            if (socket.readyState === WebSocket.OPEN) socket.send(frame);
            else queue.push(frame);
          },
          close(local) {
            local.data.remote.close();
          },
        },
      });
      listening.set(each.id, { server, url: `ws://127.0.0.1:${server.port}/` });
    }
    for (const [id, { server }] of listening)
      if (!listed.some((each) => each.id === id)) {
        server.stop(true);
        listening.delete(id);
      }
    const targets = listed
      .filter((each) => listening.has(each.id))
      .map((each) => ({ ...each, url: listening.get(each.id)!.url }));
    const now = JSON.stringify(targets);
    if (now !== last) {
      last = now;
      options.report?.(targets);
    }
  };
  const ends = Date.now() + forMs;
  while (options.signal?.aborted !== true && Date.now() < ends) {
    await refresh();
    await new Promise<void>((done) => {
      const timer = setTimeout(done, 2_000);
      options.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          done();
        },
        { once: true },
      );
    });
  }
  for (const { server } of listening.values()) server.stop(true);
  const ended = await endDebugSession(
    options.store,
    options.deployment,
    target.id,
    tokenSha256,
  );
  await nudgeRelease(base, options.deployment, target.id);
  return { ended };
}
