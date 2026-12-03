/**
 * @inkibra/storybook - JIT build worker
 *
 * Runs one JIT build in its own process so everything the bundler retains is
 * returned to the system when the build ends.
 *
 * usage: bun jit-build-worker.ts <chrome|iframe> <packageRoot> <outFile> [--story <id>] [--verbose]
 * Writes the bundle to <outFile>, and its build timestamp followed by one input
 * path per line to <outFile>.inputs.
 */

import { loadConfig } from '../discovery';
import { jitCompileBundle } from './jit-builder';

const [entrypoint, packageRoot, outFile, ...flags] = process.argv.slice(2);
if (
  (entrypoint !== 'chrome' && entrypoint !== 'iframe') ||
  !packageRoot ||
  !outFile
)
  throw new Error(
    'usage: jit-build-worker.ts <chrome|iframe> <packageRoot> <outFile> [--story <id>] [--verbose]',
  );
const storyFlag = flags.indexOf('--story');
const storyId = storyFlag === -1 ? undefined : flags[storyFlag + 1];

const config = await loadConfig(packageRoot);
const preload = await config?.build?.preload?.();
const result = await jitCompileBundle(entrypoint, {
  packageRoot,
  plugins: [...(config?.build?.plugins ?? []), ...(preload?.plugins ?? [])],
  storyId,
  verbose: flags.includes('--verbose'),
});
await Bun.write(outFile, result.code);
await Bun.write(
  `${outFile}.inputs`,
  [String(result.timestamp), ...result.inputs].join('\n'),
);
// Plugins may hold handles open; the build is complete.
process.exit(0);
