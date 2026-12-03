/**
 * @inkibra/storybook - JIT Builder
 *
 * Compiles storybook bundles on-demand and reuses them until an input changes.
 */

import type { BunPlugin, Subprocess } from 'bun';
import { readFileSync, rmSync, statSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, isAbsolute, join, resolve } from 'path';
import { isNoSubstitutionTemplateLiteral, isStringLiteral } from 'tsrs/ast';
import { withSourceFile } from '@inkibra/build-pack/tsrs-syntax';
import { createStorybookBuildPlugin } from '../plugin';
import type { StorybookPluginOptions } from '../plugin';

// ============================================================================
// Types
// ============================================================================

export type JitBuildOptions = {
  /** Package root directory */
  packageRoot: string;
  /** Bun plugins for the bundler */
  plugins?: BunPlugin[];
  /** Enable verbose logging */
  verbose?: boolean;
  workspaceManifest?: StorybookPluginOptions['workspaceManifest'];
  storyId?: StorybookPluginOptions['storyId'];
};

export type JitBuildResult = {
  /** JavaScript bundle (inline source map included) */
  code: Uint8Array<ArrayBuffer>;
  /** Absolute paths of every file the bundle was derived from */
  inputs: readonly string[];
  /** When the build started; also identifies the build */
  timestamp: number;
};

// ============================================================================
// JIT Bundle Compilation
// ============================================================================

/** Bun metafile keys for plugin namespaces (`storybook-virtual:virtual:storybook`) are not files. */
const NAMESPACED_INPUT = /^[a-z][\w-]*:/i;
const SCRIPT_SOURCE = /\.[cm]?tsx?$/;
const NODE_MODULES = /[/\\]node_modules[/\\]/;
/**
 * Repository files reachable only through imports the bundler dropped.
 *
 * Bun elides type-only imports before resolving them, so their files are not
 * metafile inputs, yet plugins can still compile them into the output (Typia
 * validators and type macros are generated from imported types). Follow every
 * import of the bundled sources with Bun's resolver and report the files the
 * bundle did not include.
 */
function collectElidedImports(inputs: readonly string[]): string[] {
  const known = new Set(inputs);
  const queue = inputs.filter(
    (file) => SCRIPT_SOURCE.test(file) && !NODE_MODULES.test(file),
  );
  const elided: string[] = [];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    let source: string;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    // Every module the file names, type-only imports and import types included.
    const specifiers = withSourceFile(file, source, (sourceFile) =>
      sourceFile.imports.flatMap((specifier) =>
        isStringLiteral(specifier) || isNoSubstitutionTemplateLiteral(specifier)
          ? [specifier.text]
          : [],
      ),
    );
    for (const specifier of specifiers) {
      let resolved: string;
      try {
        resolved = Bun.resolveSync(specifier, dirname(file));
      } catch {
        continue;
      }
      // Built-ins (`node:fs`, `bun`) resolve to names, not files.
      if (
        !isAbsolute(resolved) ||
        known.has(resolved) ||
        NODE_MODULES.test(resolved)
      )
        continue;
      known.add(resolved);
      elided.push(resolved);
      queue.push(resolved);
    }
  }
  return elided;
}

/**
 * JIT compile a bundle (chrome or iframe) on-demand
 */
export async function jitCompileBundle(
  entrypoint: 'chrome' | 'iframe',
  options: JitBuildOptions,
): Promise<JitBuildResult> {
  const { packageRoot, plugins = [], verbose = false } = options;

  const log = verbose ? console.log.bind(console) : () => {};
  const timestamp = Date.now();

  log(`[JIT] Compiling ${entrypoint} bundle...`);

  let storyFiles: readonly string[] = [];
  // Create storybook plugin for virtual:storybook resolution
  const storybookBuildPlugin = createStorybookBuildPlugin({
    packageRoot,
    logWarnings: verbose,
    workspaceManifest: options.workspaceManifest,
    storyId: options.storyId,
    includeStories: entrypoint === 'iframe',
    onDiscover: (files) => {
      storyFiles = files;
    },
  });

  const runtimeDir = join(import.meta.dir, '..', 'runtime');
  const entrypointPath = join(runtimeDir, `${entrypoint}.tsx`);
  // Metafile input paths are relative to the working directory at build time.
  const cwd = process.cwd();

  // Build to memory (no outdir)
  const result = await Bun.build({
    entrypoints: [entrypointPath],
    target: 'browser',
    format: 'esm',
    minify: false,
    splitting: false, // Disable splitting for simpler single-file output
    sourcemap: 'inline',
    metafile: true,
    plugins: [storybookBuildPlugin, ...plugins],
    external: [],
  });

  if (!result.success) {
    console.error(`[JIT] ${entrypoint} build failed:`);
    for (const log of result.logs) {
      console.error(log);
    }
    throw new Error(`JIT build failed for ${entrypoint}`);
  }

  // Get the output
  const output = result.outputs[0];
  if (!output) {
    throw new Error(`No output from JIT build for ${entrypoint}`);
  }
  if (!result.metafile) {
    throw new Error(`No metafile from JIT build for ${entrypoint}`);
  }

  const bundledFiles = Object.keys(result.metafile.inputs)
    .filter((input) => !NAMESPACED_INPUT.test(input))
    .map((input) => (isAbsolute(input) ? input : resolve(cwd, input)));
  const code = new Uint8Array(await output.arrayBuffer());
  const sources = [...new Set([...bundledFiles, ...storyFiles])];

  log(`[JIT] ${entrypoint} compiled in ${Date.now() - timestamp}ms`);

  return {
    code,
    inputs: [...sources, ...collectElidedImports(sources)],
    timestamp,
  };
}

export type JitChildBuildOptions = {
  /** Package root directory; its storybook config supplies plugins and preload */
  packageRoot: string;
  storyId?: string;
  verbose?: boolean;
};

/** Builds in progress, stopped and cleaned up if the server exits first. */
const activeBuilds = new Map<Subprocess, string>();
let stopsBuildsOnExit = false;

function stopBuildsOnExit(): void {
  if (stopsBuildsOnExit) return;
  stopsBuildsOnExit = true;
  process.once('exit', () => {
    for (const [child, directory] of activeBuilds) {
      child.kill();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

/**
 * JIT compile a bundle in a short-lived child process (see jit-build-worker.ts).
 *
 * An in-process Bun.build retains memory after every build; a long-lived
 * server that rebuilds on each edit would grow without bound.
 */
export async function jitCompileBundleInChild(
  entrypoint: 'chrome' | 'iframe',
  options: JitChildBuildOptions,
): Promise<JitBuildResult> {
  stopBuildsOnExit();
  const directory = await mkdtemp(join(tmpdir(), 'inkibra-storybook-jit-'));
  let child: Subprocess | undefined;
  try {
    const outFile = join(directory, `${entrypoint}.js`);
    child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'jit-build-worker.ts'),
        entrypoint,
        options.packageRoot,
        outFile,
        ...(options.storyId === undefined ? [] : ['--story', options.storyId]),
        ...(options.verbose ? ['--verbose'] : []),
      ],
      { stdout: 'inherit', stderr: 'inherit' },
    );
    activeBuilds.set(child, directory);
    const exitCode = await child.exited;
    if (exitCode !== 0)
      throw new Error(
        `JIT build failed for ${entrypoint} (worker exited with ${exitCode})`,
      );
    const [timestamp, ...inputs] = (
      await Bun.file(`${outFile}.inputs`).text()
    ).split('\n');
    return {
      code: new Uint8Array(await Bun.file(outFile).arrayBuffer()),
      inputs,
      timestamp: Number(timestamp),
    };
  } finally {
    if (child) activeBuilds.delete(child);
    await rm(directory, { recursive: true, force: true });
  }
}

// ============================================================================
// Input-keyed bundle cache
// ============================================================================

export type JitBundleCacheOptions = {
  /** Most bundles kept at once; least recently used is evicted first. */
  maxEntries?: number;
  /** Most bundle bytes kept at once; the most recent bundle is always kept. */
  maxBytes?: number;
};

export type JitBundleCache = {
  /**
   * Return the bundle for `key`, building it only when it is missing or one
   * of the files it was built from has changed since its build started.
   * Concurrent requests for the same key share one build.
   */
  get: (
    key: string,
    build: () => Promise<JitBuildResult>,
  ) => Promise<JitBuildResult>;
  /** Number of cached bundles (for tests and diagnostics). */
  size: () => number;
};

type FileStamp = { mtimeMs: number; size: number } | null;

/**
 * File times come from a coarse kernel clock that can trail Date.now() by a
 * few milliseconds, so an input modified this close to a build's start may
 * have been read before the edit.
 */
const BUILD_START_TOLERANCE_MS = 50;

function stampFile(path: string): FileStamp {
  try {
    const stats = statSync(path);
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  } catch {
    return null;
  }
}

type CacheEntry = {
  result: JitBuildResult;
  stamps: ReadonlyMap<string, FileStamp>;
};

function isCurrent(entry: CacheEntry): boolean {
  for (const [path, stamp] of entry.stamps) {
    const current = stampFile(path);
    if (
      current === null ||
      stamp === null ||
      current.mtimeMs !== stamp.mtimeMs ||
      current.size !== stamp.size
    )
      return false;
  }
  return true;
}

/**
 * Cache built bundles keyed by request, validated against their input files.
 */
export function createJitBundleCache(
  options: JitBundleCacheOptions = {},
): JitBundleCache {
  const maxEntries = options.maxEntries ?? 32;
  // Inline source maps make a page-level bundle ~100 MB; keep chrome and the open story.
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const entries = new Map<string, CacheEntry>();
  const pending = new Map<string, Promise<JitBuildResult>>();

  const evict = () => {
    let bytes = 0;
    for (const entry of entries.values()) bytes += entry.result.code.byteLength;
    for (const [key, entry] of entries) {
      if (entries.size <= 1) break;
      if (entries.size <= maxEntries && bytes <= maxBytes) break;
      entries.delete(key);
      bytes -= entry.result.code.byteLength;
    }
  };

  const rebuild = async (
    key: string,
    build: () => Promise<JitBuildResult>,
  ): Promise<JitBuildResult> => {
    entries.delete(key);
    const result = await build();
    const stamps = new Map<string, FileStamp>();
    for (const path of result.inputs) {
      const stamp = stampFile(path);
      // A file written after the build started may not be in this output.
      stamps.set(
        path,
        stamp !== null &&
          stamp.mtimeMs >= result.timestamp - BUILD_START_TOLERANCE_MS
          ? null
          : stamp,
      );
    }
    entries.set(key, { result, stamps });
    evict();
    return result;
  };

  return {
    get(key, build) {
      const inFlight = pending.get(key);
      if (inFlight) return inFlight;
      const entry = entries.get(key);
      if (entry && isCurrent(entry)) {
        entries.delete(key);
        entries.set(key, entry);
        return Promise.resolve(entry.result);
      }
      const promise = rebuild(key, build).finally(() => pending.delete(key));
      pending.set(key, promise);
      return promise;
    },
    size: () => entries.size,
  };
}
