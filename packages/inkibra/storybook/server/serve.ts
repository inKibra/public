/**
 * @inkibra/storybook - Server
 *
 * Bun server that serves:
 * - GET / → Chrome HTML (story list + iframe container)
 * - GET /__sb/iframe.html → Iframe HTML (story renderer)
 * - GET /__sb/manifest.json → Manifest JSON
 * - GET /dist/* → Static bundles (or JIT compiled)
 * - GET /__sb/css/* → CSS files from configured paths
 *
 * JIT Mode (default):
 * Bundles are compiled on-demand, each in a short-lived child process, and
 * reused until one of the files they were built from changes.
 * Up to 32 bundles (and 256 MiB) are kept; the least recently used is evicted.
 * Use --no-jit for pre-built bundles.
 *
 * Configuration:
 * Build options (plugins, css, head, preload) are loaded from storybook.config.ts
 */

import type { BunPlugin } from 'bun';
import { isAbsolute, join, resolve, sep } from 'path';
import { loadConfig } from '../discovery';
import { getManifest } from '../plugin';
import {
  renderChromeHtml,
  renderIframeHtml,
  STORYBOOK_MOUNT_META,
} from '../runtime/html';
import {
  type BuildResult,
  buildStorybookRuntime,
  type PreloadResult,
} from './build';
import {
  createJitBundleCache,
  type JitBuildResult,
  jitCompileBundleInChild,
} from './jit-builder';
import { renderStorySource } from './source';

export type ServeOptions = {
  /** Package root directory (defaults to cwd) */
  packageRoot?: string;
  /** Port to listen on (defaults to 6006) */
  port?: number;
  /** Host to bind to (defaults to localhost) */
  host?: string;
  /** Whether to auto-rebuild on start (ignored if jit=true) */
  build?: boolean;
  /**
   * Enable JIT (Just-In-Time) compilation mode.
   * When true (default), bundles are compiled on-demand when requested.
   * Set to false to use pre-built bundles instead.
   */
  jit?: boolean;
  /** Enable verbose logging */
  verbose?: boolean;
  /** Workspace workers bind an ephemeral port and share one compilation lease. */
  worker?: {
    workspaceOrigin: string;
    /**
     * The path the workspace catalog serves this worker under. The catalog
     * strips it before forwarding, so only the URLs this worker emits carry it.
     */
    mount: string;
    ready: (port: number) => void;
    acquireBuild: () => Promise<void>;
    releaseBuild: () => void;
  };
};

function installCtrlCKeypressShutdownFallback(input: {
  shutdown: () => Promise<void>;
}): () => void {
  const stdin = process.stdin as NodeJS.ReadStream & {
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
  };

  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    return () => {};
  }

  const wasRawMode = Boolean(stdin.isRaw);
  let isAwaitingConfirmation = false;
  let isShuttingDown = false;

  const cleanup = () => {
    stdin.off('data', onData);
    if (!wasRawMode) {
      stdin.setRawMode(false);
    }
  };

  const requestShutdownAndExit = async () => {
    if (isShuttingDown) {
      return;
    }

    isShuttingDown = true;
    process.stdout.write('\nShutting down storybook server...\n');

    try {
      await input.shutdown();
      process.stdout.write('Shutdown complete; exiting process\n');
      process.exit(0);
    } catch (error) {
      console.error('Shutdown failed; exiting process', error);
      process.exit(1);
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (isShuttingDown) {
      return;
    }

    const value = typeof chunk === 'string' ? chunk : chunk.toString('utf8');

    if (isAwaitingConfirmation) {
      if (value.includes('\u0003') || value.toLowerCase().includes('y')) {
        void requestShutdownAndExit();
        return;
      }

      if (
        value.toLowerCase().includes('n') ||
        value.includes('\r') ||
        value.includes('\n') ||
        value.includes('\u001b')
      ) {
        isAwaitingConfirmation = false;
        process.stdout.write('Shutdown cancelled.\n');
      }

      return;
    }

    if (!value.includes('\u0003')) {
      return;
    }

    isAwaitingConfirmation = true;
    process.stdout.write(
      '\nCtrl+C detected. Close server? [y/N] (or press Ctrl+C again)\n',
    );
  };

  if (!wasRawMode) {
    stdin.setRawMode(true);
  }
  stdin.resume();
  stdin.on('data', onData);

  return cleanup;
}

export function validatePort(port: number, source: string): number {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(
      `[storybook] Invalid ${source} port: expected an integer from 1 to 65535, received ${String(port)}`,
    );
  }

  return port;
}

export function parsePortValue(
  portValue: string | undefined,
  source: string,
): number {
  if (typeof portValue !== 'string' || !/^[0-9]+$/.test(portValue)) {
    throw new Error(
      `[storybook] Invalid ${source} port: expected an integer from 1 to 65535, received ${JSON.stringify(portValue)}`,
    );
  }

  return validatePort(Number(portValue), source);
}

export function resolvePort(optionsPort: number | undefined): number {
  if (optionsPort !== undefined) {
    return validatePort(optionsPort, 'configured');
  }

  if (process.env.PORT !== undefined) {
    return parsePortValue(process.env.PORT, 'PORT');
  }

  return 6006;
}

export function resolveStaticAssetPath(
  staticRoot: string,
  pathname: string,
): string | null {
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  const root = resolve(staticRoot);
  const candidate = resolve(root, `.${decodedPathname}`);
  return candidate.startsWith(`${root}${sep}`) ? candidate : null;
}

/**
 * Serve a JIT bundle; the browser revalidates it and gets a 304 until it is rebuilt.
 */
export function jitBundleResponse(
  req: Request,
  result: JitBuildResult,
): Response {
  const etag = `"${result.timestamp}"`;
  const headers = {
    'Cache-Control': 'no-cache',
    ETag: etag,
    'X-JIT-Timestamp': result.timestamp.toString(),
  };
  if (req.headers.get('If-None-Match') === etag)
    return new Response(null, { status: 304, headers });
  return new Response(result.code, {
    headers: { ...headers, 'Content-Type': 'application/javascript' },
  });
}

/**
 * Create and start the storybook server.
 */
export async function serveStorybook(
  options: ServeOptions = {},
): Promise<void> {
  const packageRoot = options.packageRoot ?? process.cwd();
  const port = options.worker ? 0 : resolvePort(options.port);
  const host = options.host ?? process.env.HOST ?? 'localhost';
  const jitMode = options.jit ?? true; // JIT is the default
  const shouldBuild = jitMode ? false : (options.build ?? true);
  const verbose = options.verbose ?? false;

  const distDir = join(packageRoot, 'dist');

  // Load storybook config
  const config = await loadConfig(packageRoot);
  const buildConfig = config?.build;
  if (buildConfig?.prepare) {
    console.log(`[storybook] Preparing ${packageRoot}: ${buildConfig.prepare}`);
    const preparation = Bun.spawn(
      [process.execPath, 'run', '--shell', 'bun', buildConfig.prepare],
      {
        cwd: packageRoot,
        stdout: 'inherit',
        stderr: 'inherit',
      },
    );
    const exitCode = await preparation.exited;
    if (exitCode !== 0)
      throw new Error(
        `Storybook preparation failed (${exitCode}): ${buildConfig.prepare}`,
      );
  }
  const staticDirectories = buildConfig?.staticDir;
  const staticRoots = (
    typeof staticDirectories === 'string'
      ? [staticDirectories]
      : (staticDirectories ?? [])
  ).map((directory) => resolve(packageRoot, directory));

  // Run preload if configured (for both JIT and prebuild modes)
  let preloadResult: PreloadResult = {};
  if (buildConfig?.preload) {
    console.log('[storybook] Running preload...');
    preloadResult = await buildConfig.preload();
    console.log('[storybook] Preload complete');
  }

  // Merge plugins from config and preload
  const plugins: BunPlugin[] = [
    ...(buildConfig?.plugins ?? []),
    ...(preloadResult.plugins ?? []),
  ];

  // Merge CSS paths from config and preload
  const cssPaths: string[] = [
    ...(buildConfig?.css ?? []),
    ...(preloadResult.css ?? []),
  ];

  // Merge head content from config and preload
  const headContent: string[] = [
    ...(buildConfig?.head ?? []),
    ...(preloadResult.head ?? []),
  ];

  // Build if requested (not in JIT mode)
  let buildResult: BuildResult | null = null;
  if (shouldBuild) {
    console.log('[storybook] Building runtime...');
    buildResult = await buildStorybookRuntime({
      packageRoot,
      plugins,
      css: cssPaths,
      head: headContent,
    });
    console.log('[storybook] Build complete');
  }

  // Get manifest for the JSON endpoint
  const { manifest } = await getManifest(packageRoot);

  // Convert CSS paths to serveable URLs
  const mount = options.worker?.mount ?? '';
  const cssUrls = cssPaths.map((_, i) => `${mount}/__sb/css/${i}.css`);
  // The browser runtime reads the mount to address this worker's own routes.
  const mountedHead = [
    ...headContent,
    `<meta name="${STORYBOOK_MOUNT_META}" content="${mount}">`,
  ];

  // Create a map from URL to file path for serving CSS
  const cssFileMap = new Map<string, string>();
  cssPaths.forEach((filePath, i) => {
    const absolutePath = isAbsolute(filePath)
      ? filePath
      : join(packageRoot, filePath);
    cssFileMap.set(`/__sb/css/${i}.css`, absolutePath);
  });

  // Pre-render HTML templates
  const chromeHtml = renderChromeHtml({
    scriptSrc: buildResult?.chromeBundle ?? `${mount}/dist/chrome.js`,
    title: 'Storybook',
    css: cssUrls,
    head: mountedHead,
  });

  const iframeHtml = renderIframeHtml({
    scriptSrc: buildResult?.iframeBundle ?? `${mount}/dist/iframe.js`,
    title: 'Story',
    css: cssUrls,
    head: mountedHead,
  });
  const bundles = createJitBundleCache();
  const compile = (entrypoint: 'chrome' | 'iframe', storyId?: string) =>
    bundles.get(`${entrypoint}:${storyId ?? ''}`, async () => {
      await options.worker?.acquireBuild();
      try {
        return await jitCompileBundleInChild(entrypoint, {
          packageRoot,
          verbose,
          storyId,
        });
      } finally {
        options.worker?.releaseBuild();
      }
    });

  const manifestJson = JSON.stringify(manifest, null, 2);

  const server = Bun.serve({
    port,
    hostname: host,
    idleTimeout: 255,

    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      // Chrome app (root)
      if (pathname === '/' || pathname === '/index.html') {
        return new Response(chromeHtml, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      // Iframe app
      if (pathname === '/__sb/iframe.html') {
        const storyId = url.searchParams.get('story');
        const previewHtml =
          storyId && jitMode
            ? renderIframeHtml({
                scriptSrc: `${mount}/dist/iframe.js?${new URLSearchParams({ story: storyId })}`,
                title: 'Story',
                css: cssUrls,
                head: mountedHead,
              })
            : iframeHtml;
        return new Response(previewHtml, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      // Manifest JSON
      if (pathname === '/__sb/manifest.json') {
        return new Response(manifestJson, {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (pathname === '/__sb/source') {
        const story = manifest.find(
          (record) => record.id === url.searchParams.get('story'),
        );
        if (!story) return new Response('Unknown story.', { status: 404 });
        try {
          return await renderStorySource(
            packageRoot,
            story,
            url,
            options.worker?.workspaceOrigin,
          );
        } catch (error) {
          console.error('[storybook] Source inspection failed:', error);
          return new Response(
            'Source inspection failed. Check the Storybook server logs.',
            { status: 500 },
          );
        }
      }

      // CSS files from configured paths
      if (pathname.startsWith('/__sb/css/')) {
        const cssFilePath = cssFileMap.get(pathname);
        if (cssFilePath) {
          const file = Bun.file(cssFilePath);
          if (await file.exists()) {
            return new Response(file, {
              headers: { 'Content-Type': 'text/css' },
            });
          }
        }
        return new Response('CSS not found', { status: 404 });
      }

      // JIT compiled bundles
      if (jitMode && pathname === '/dist/chrome.js') {
        try {
          return jitBundleResponse(req, await compile('chrome'));
        } catch (error) {
          console.error('[JIT] Chrome build failed:', error);
          return new Response(`console.error("JIT build failed: ${error}")`, {
            status: 500,
            headers: { 'Content-Type': 'application/javascript' },
          });
        }
      }

      if (jitMode && pathname === '/dist/iframe.js') {
        try {
          const storyId = url.searchParams.get('story') ?? undefined;
          if (storyId && !manifest.some((record) => record.id === storyId))
            return new Response('Unknown story.', { status: 404 });
          return jitBundleResponse(req, await compile('iframe', storyId));
        } catch (error) {
          console.error('[JIT] Iframe build failed:', error);
          return new Response(`console.error("JIT build failed: ${error}")`, {
            status: 500,
            headers: { 'Content-Type': 'application/javascript' },
          });
        }
      }

      // Static assets from dist/ (non-JIT mode)
      if (pathname.startsWith('/dist/')) {
        const filePath = join(distDir, pathname.slice(6)); // Remove '/dist/'
        const file = Bun.file(filePath);

        if (await file.exists()) {
          const ext = filePath.split('.').pop();
          const contentType = getContentType(ext);

          return new Response(file, {
            headers: { 'Content-Type': contentType },
          });
        }

        if (staticRoots.length === 0) {
          return new Response('Not found', { status: 404 });
        }
      }

      for (const staticRoot of staticRoots) {
        const filePath = resolveStaticAssetPath(staticRoot, pathname);
        if (filePath) {
          const file = Bun.file(filePath);
          if (await file.exists()) {
            return new Response(file, {
              headers: {
                'Content-Type': getContentType(filePath.split('.').pop()),
              },
            });
          }
        }
      }

      // 404 for anything else
      return new Response('Not found', { status: 404 });
    },
  });

  const cleanupCtrlC = installCtrlCKeypressShutdownFallback({
    shutdown: async () => {
      server.stop(true);
    },
  });

  process.once('exit', cleanupCtrlC);

  const readyAt = new Date().toISOString();
  const readyEventId = `process.ready.${process.pid}.${Date.now()}`;
  console.log(
    `@event ${JSON.stringify({
      event: 'process.ready',
      eventId: readyEventId,
      timestamp: readyAt,
      level: 'info',
      message: 'Storybook server listening',
      host,
      port: server.port,
      url: `http://${host}:${server.port}`,
      pid: process.pid,
      processName: process.env.GITSPACE_PROCESS_NAME ?? 'storybook',
      correlationId: readyEventId,
    })}`,
  );
  if (options.worker) {
    const boundPort = server.port;
    if (boundPort === undefined)
      throw new Error('Storybook TCP listener has no bound port.');
    options.worker.ready(boundPort);
  }
  if (jitMode) {
    console.log(
      `[storybook] JIT server running at http://${host}:${server.port}`,
    );
    console.log('[storybook] Bundles will be compiled on-demand');
  } else {
    console.log(`[storybook] Server running at http://${host}:${server.port}`);
  }
  console.log(`[storybook] Stories: ${manifest.length}`);
  if (cssPaths.length > 0) {
    console.log(`[storybook] CSS files: ${cssPaths.length}`);
  }
}

/**
 * Get content type for file extension.
 */
function getContentType(ext: string | undefined): string {
  switch (ext) {
    case 'js':
    case 'mjs':
      return 'application/javascript';
    case 'css':
      return 'text/css';
    case 'json':
      return 'application/json';
    case 'html':
      return 'text/html';
    case 'svg':
      return 'image/svg+xml';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'woff':
      return 'font/woff';
    case 'woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

// CLI entrypoint
if (import.meta.main) {
  const args = process.argv.slice(2);
  const options: ServeOptions = {};

  // Parse simple CLI args
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;

    if (arg === '--port' || arg === '-p') {
      options.port = parsePortValue(args[++i], '--port');
    } else if (arg === '--host') {
      const hostArg = args[++i];
      if (hostArg) options.host = hostArg;
    } else if (arg === '--no-build') {
      options.build = false;
    } else if (arg === '--no-jit') {
      options.jit = false;
    } else if (arg === '--verbose' || arg === '-v') {
      options.verbose = true;
    } else if (!arg.startsWith('-')) {
      options.packageRoot = arg;
    }
  }

  serveStorybook(options).catch((err) => {
    console.error('[storybook] Server error:', err);
    process.exit(1);
  });
}
