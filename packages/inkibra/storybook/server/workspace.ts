import { basename, join, relative, resolve } from 'node:path';
import type { Subprocess } from 'bun';
import { getManifest } from '../plugin';
import { loadConfig } from '../discovery';
import type { StoryManifest, StoryRecord } from '../types';
import { renderChromeHtml } from '../runtime/html';
import { jitCompileBundle } from './jit-builder';
import { resolvePort, validatePort } from './serve';

export type WorkspaceStorybookOptions = {
  root: string;
  packages: readonly string[];
  port?: number;
  host?: string;
};
type PackageEnvironment = { id: string; root: string; manifest: StoryManifest };

/**
 * Package previews are served under this path on the catalog's own host. A
 * worker's private port is reachable only from this machine, so a frame that
 * pointed at it would fail for anyone who opened the catalog by hostname.
 */
const ENVIRONMENT_MOUNT = '/__sb/env/';
/** A package id as one path segment. */
function environmentSlug(id: string): string {
  return id.replaceAll('/', '~');
}
function environmentMount(id: string): string {
  return `${ENVIRONMENT_MOUNT}${environmentSlug(id)}`;
}
/** The package a path under the mount belongs to, and the path inside it. */
function mountedPath(
  pathname: string,
): { slug: string; path: string } | undefined {
  if (!pathname.startsWith(ENVIRONMENT_MOUNT)) return undefined;
  const rest = pathname.slice(ENVIRONMENT_MOUNT.length);
  const end = rest.indexOf('/');
  return end === -1
    ? { slug: rest, path: '/' }
    : { slug: rest.slice(0, end), path: rest.slice(end) };
}
/** The address the browser loads a package's preview frame from: a path on
 *  the catalog's own host, never the worker's private origin. */
export function environmentFrameAddress(id: string): string {
  return `${environmentMount(id)}/`;
}
/**
 * Which package worker a catalog request is for, and the path to ask it for.
 * A preview frame and what it loads carry the mount. Assets a story names by
 * a root path (fonts, images) arrive without it; their referrer says which
 * package asked.
 */
export function environmentRequestTarget(
  pathname: string,
  referrer: string | null,
): { slug: string; path: string } | undefined {
  const mounted = mountedPath(pathname);
  if (mounted) return mounted;
  if (referrer === null || !URL.canParse(referrer)) return undefined;
  const referred = mountedPath(new URL(referrer).pathname);
  return referred ? { slug: referred.slug, path: pathname } : undefined;
}

type WorkerResult =
  { state: 'ready'; origin: string } | { state: 'failed'; message: string };
type WorkerInstance = {
  process: Subprocess;
  ready: Promise<WorkerResult>;
  state: 'starting' | WorkerResult['state'];
  failure?: string;
};

export async function serveWorkspaceStorybook(
  options: WorkspaceStorybookOptions,
) {
  const root = resolve(options.root);
  const environments = new Map<string, PackageEnvironment>();
  const manifest: StoryRecord[] = [];
  const discoveryErrors: string[] = [];
  const roots = new Set<string>();
  for (const pattern of options.packages) {
    for await (const candidate of new Bun.Glob(pattern).scan({
      cwd: root,
      onlyFiles: false,
    })) {
      const packageRoot = join(root, candidate);
      if (
        (await Bun.file(join(packageRoot, 'storybook.config.ts')).exists()) ||
        (await Bun.file(join(packageRoot, 'storybook.config.js')).exists())
      )
        roots.add(packageRoot);
    }
  }
  for (const packageRoot of [...roots].sort()) {
    const id = relative(root, packageRoot);
    try {
      const discovered = await getManifest(packageRoot);
      const config = await loadConfig(packageRoot);
      environments.set(id, {
        id,
        root: packageRoot,
        manifest: discovered.manifest,
      });
      for (const warning of discovered.warnings)
        console.warn(`[${id}] ${warning}`);
      for (const story of discovered.manifest) {
        manifest.push({
          ...story,
          id: `${id}::${story.id}`,
          environment: { packageId: id, storyId: story.id },
          meta: {
            ...story.meta,
            category:
              config?.workspaceCategories && story.meta.category
                ? story.meta.category
                : `${basename(packageRoot)} / ${story.meta.category ?? story.kind}`,
          },
        });
      }
    } catch (cause) {
      const message = `${id}: ${cause instanceof Error ? cause.message : String(cause)}`;
      discoveryErrors.push(message);
      console.error(`[storybook] Discovery failed: ${message}`);
    }
  }
  if (environments.size === 0)
    throw new Error(
      `No Storybook packages discovered in ${root}. ${discoveryErrors.join('\n')}`,
    );

  const workers = new Map<PackageEnvironment['id'], WorkerInstance>();
  const buildQueue: Subprocess[] = [];
  let building: Subprocess | undefined;
  const grantBuild = () => {
    if (building) return;
    const next = buildQueue.shift();
    if (!next) return;
    if (next.exitCode !== null || next.killed) {
      grantBuild();
      return;
    }
    building = next;
    next.send('build:granted');
  };
  const releaseBuild = (worker: Subprocess) => {
    if (building === worker) building = undefined;
    grantBuild();
  };

  const startEnvironment = (
    environment: PackageEnvironment,
    workspaceOrigin: string,
  ): Promise<WorkerResult> => {
    const existing = workers.get(environment.id);
    if (existing && existing.state !== 'failed') return existing.ready;
    const deferred = Promise.withResolvers<WorkerResult>();
    let recentErrors = '';
    let instance: WorkerInstance | undefined;
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'workspace-worker.ts'),
        workspaceOrigin,
        environmentMount(environment.id),
      ],
      {
        cwd: environment.root,
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          GITSPACE_PROCESS_NAME: `storybook:${basename(environment.root)}`,
        },
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'pipe',
        ipc(message: unknown, subprocess) {
          if (typeof message === 'number') {
            const port = validatePort(message, `${environment.id} worker`);
            if (instance) instance.state = 'ready';
            deferred.resolve({
              state: 'ready',
              origin: `http://127.0.0.1:${port}`,
            });
          } else if (message === 'build:acquire') {
            buildQueue.push(subprocess);
            grantBuild();
          } else if (message === 'build:release') releaseBuild(subprocess);
        },
        onExit(subprocess, exitCode, signalCode, error) {
          for (let index = buildQueue.length - 1; index >= 0; index--) {
            if (buildQueue[index] === subprocess) buildQueue.splice(index, 1);
          }
          releaseBuild(subprocess);
          const message = `${environment.id} exited (${exitCode ?? signalCode}). ${error?.message ?? ''}\n${recentErrors}`;
          if (instance) {
            instance.state = 'failed';
            instance.failure = message;
          }
          deferred.resolve({ state: 'failed', message });
          console.error(`[storybook] ${message}`);
        },
      },
    );
    instance = { process: child, ready: deferred.promise, state: 'starting' };
    workers.set(environment.id, instance);
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr) {
        const text = decoder.decode(chunk, { stream: true });
        recentErrors = (recentErrors + text).slice(-12000);
        process.stderr.write(`[${basename(environment.root)}] ${text}`);
      }
    })();
    const deadline = setTimeout(() => {
      if (instance?.state !== 'starting') return;
      const message = `${environment.id} did not become ready within 180 seconds.\n${recentErrors}`;
      instance.state = 'failed';
      instance.failure = message;
      deferred.resolve({ state: 'failed', message });
      child.kill();
    }, 180000);
    void deferred.promise.then(() => clearTimeout(deadline));
    return deferred.promise;
  };

  const environmentsBySlug = new Map(
    [...environments.values()].map((environment) => [
      environmentSlug(environment.id),
      environment,
    ]),
  );
  const chromeHtml = renderChromeHtml({
    title: 'Workspace Storybook',
    scriptSrc: '/dist/chrome.js',
  });
  const chromeBundle = await jitCompileBundle('chrome', {
    packageRoot: root,
    workspaceManifest: manifest,
  });
  const server = Bun.serve({
    hostname: options.host ?? process.env.HOST ?? '127.0.0.1',
    port: resolvePort(options.port),
    idleTimeout: 255,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/' || url.pathname === '/index.html')
        return new Response(chromeHtml, {
          headers: { 'Content-Type': 'text/html' },
        });
      if (url.pathname === '/__sb/manifest.json')
        return Response.json(manifest);
      if (url.pathname === '/__sb/status')
        return Response.json({
          discoveryErrors,
          packages: [...environments.values()].map((environment) => ({
            id: environment.id,
            stories: environment.manifest.length,
            state: workers.get(environment.id)?.state ?? 'idle',
            failure: workers.get(environment.id)?.failure,
          })),
        });
      if (url.pathname === '/dist/chrome.js') {
        return new Response(chromeBundle.code, {
          headers: { 'Content-Type': 'application/javascript' },
        });
      }
      if (url.pathname === '/__sb/environment') {
        const id = url.searchParams.get('package');
        const environment = id === null ? undefined : environments.get(id);
        if (!environment)
          return new Response('Unknown Storybook package.', { status: 404 });
        const result = await startEnvironment(environment, url.origin);
        return result.state === 'ready'
          ? new Response(environmentFrameAddress(environment.id), {
              headers: { 'Content-Type': 'text/plain' },
            })
          : new Response(result.message, { status: 503 });
      }
      const target = environmentRequestTarget(
        url.pathname,
        request.headers.get('referer'),
      );
      if (target) {
        const environment = environmentsBySlug.get(target.slug);
        if (!environment)
          return new Response('Unknown Storybook package.', { status: 404 });
        const result = await startEnvironment(environment, url.origin);
        if (result.state !== 'ready')
          return new Response(result.message, { status: 503 });
        const headers = new Headers(request.headers);
        headers.delete('host');
        // The worker answers uncompressed, so the body passes through as is.
        headers.delete('accept-encoding');
        return fetch(`${result.origin}${target.path}${url.search}`, {
          method: request.method,
          headers,
          body: request.body,
          redirect: 'manual',
          signal: request.signal,
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });
  const shutdown = async () => {
    server.stop(true);
    for (const worker of workers.values())
      if (worker.process.exitCode === null) worker.process.send('shutdown');
    const deadline = setTimeout(() => {
      for (const worker of workers.values())
        if (worker.process.exitCode === null) worker.process.kill();
    }, 5000);
    await Promise.all(
      [...workers.values()].map((worker) => worker.process.exited),
    );
    clearTimeout(deadline);
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  const timestamp = new Date().toISOString();
  console.log(
    `@event ${JSON.stringify({ event: 'process.ready', eventId: `process.ready.${process.pid}.${Date.now()}`, timestamp, level: 'info', message: 'Workspace Storybook listening', host: server.hostname, port: server.port, url: server.url.href, pid: process.pid, processName: 'storybook' })}`,
  );
  console.log(
    `[storybook] ${environments.size} packages, ${manifest.length} stories. Preview environments start on selection.`,
  );
}
