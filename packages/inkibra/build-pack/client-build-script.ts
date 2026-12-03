#!/usr/bin/env bun

/**
 * Standalone client build script.
 *
 * This script is designed to be run as a subprocess so each client build
 * gets an isolated module graph.
 *
 * Usage:
 *   bun run client-build-script.ts \
 *     --entry-point ./frontends/tempo/tempo.client.tsx \
 *     --output-dir ./dist/tempo \
 *     --public-path /assets/v1.0.0/tempo \
 *     --package-dir /path/to/package \
 *     --env-defines '{"NODE_ENV":"production"}' \
 *     --plugins '{"assetsPath":true}' \
 *     [--splitting] [--minify] [--sourcemap inline|none]
 *
 * The script prints a one-line JSON summary to stdout between markers
 * (`buildResultLine`); the whole result is `manifest.json` in the output dir:
 *   >>>BUILD_RESULT_START>>>
 *   {"success":true,"entryUrl":"…","entryHash":"…","outputs":102,"chunks":97}
 *   >>>BUILD_RESULT_END>>>
 */

import * as path from 'node:path';
import { createClientBuildRunner } from './client-build-runner';
import type { ClientBuildPlugins } from './client-config';
import { resolveClientPlugins } from './client-config';
import { parseClientBuildArgs } from './plugins/client-build-cli-args';

// Parse CLI arguments
const args = parseClientBuildArgs(process.argv.slice(2));

// Parse additional args that aren't in the standard CLI parser
const argv = process.argv.slice(2);
let packageDir = process.cwd();
let envDefines: Record<string, string | undefined> = {};
let plugins: ClientBuildPlugins = {};

for (let i = 0; i < argv.length; i++) {
  const nextArg = argv[i + 1];
  if (argv[i] === '--package-dir' && nextArg) {
    packageDir = nextArg;
    i++;
  } else if (argv[i] === '--env-defines' && nextArg) {
    try {
      envDefines = JSON.parse(nextArg);
    } catch (e) {
      console.error('[Build Script] Failed to parse --env-defines:', e);
      process.exit(1);
    }
    i++;
  } else if (argv[i] === '--plugins' && nextArg) {
    try {
      plugins = JSON.parse(nextArg);
    } catch (e) {
      console.error('[Build Script] Failed to parse --plugins:', e);
      process.exit(1);
    }
    i++;
  }
}

// Merge with defaults (auto-enables React Refresh when ASSET_BUILD_MODE=hmr)
const resolvedPlugins: Required<ClientBuildPlugins> =
  resolveClientPlugins(plugins);

if (!args.entryPoint) {
  console.error('[Build Script] Missing required --entry-point');
  process.exit(1);
}

if (!args.outputDir) {
  console.error('[Build Script] Missing required --output-dir');
  process.exit(1);
}

console.log('[Build Script] Starting build...');
console.log('[Build Script] Entry:', args.entryPoint);
console.log('[Build Script] Output:', args.outputDir);
console.log('[Build Script] Package dir:', packageDir);
console.log('[Build Script] Splitting:', args.splitting);
console.log('[Build Script] Plugins:', resolvedPlugins);
console.log(
  '[Build Script] Invalid split ESM policy:',
  args.invalidSplitEsmPolicy,
);

const relativeOutdir = path.isAbsolute(args.outputDir)
  ? path.relative(packageDir, args.outputDir) || '.'
  : args.outputDir;

// Create and run the build
// Note: No need for buildOptions.external - Bun's target: 'browser' automatically
// uses browser-compatible versions of packages (e.g., pino/browser.js)
// Note: minify/sourcemap are NOT passed through buildOptions - they already
// flow via CLI args, and buildOptions is spread last in buildBunConfig so a
// plain `minify: true` here would clobber the runner's identifier-safe
// minify object ({ whitespace, syntax, identifiers: false }).
const runner = createClientBuildRunner({
  packageDir,
  splitting: args.splitting,
  envDefines,
  invalidSplitEsmPolicy: args.invalidSplitEsmPolicy,
  plugins: resolvedPlugins,
  paths: {
    assets: args.assetsPath || path.join(packageDir, 'assets'),
    outdir: relativeOutdir,
    publicPath: args.publicPath,
    assetsPublicPath: args.assetsPublicPath || '/dist/assets',
  },
});

try {
  await runner.runWithArgs(args, { writeManifest: true });
  console.log('[Build Script] Build completed successfully');
} catch (error) {
  console.error('[Build Script] Build failed:', error);
  process.exit(1);
}
// One-shot child: exit EXPLICITLY. This process is spawned per client build
// by client-manifest.ts, which awaits its exit — anything that keeps the
// event loop alive after success (a resident host, a watcher, a socket)
// otherwise hangs the parent forever. CI run 31479143752's deploy sat 14.7
// silent minutes after "[Build Script] Build completed successfully" for
// exactly this reason (and the 5.5h pulumi hang before it was the same class
// with typia hosts as the holder). The typia-transform exit hook disposes
// resident hosts on 'exit', which process.exit() fires.
process.exit(0);
