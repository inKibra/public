import { join } from 'node:path';

async function bundleRuntimeEntry(
  entrypoint: 'client.ts' | 'react-client.ts' | 'react-server.ts',
  target: 'browser' | 'bun',
): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, '..', entrypoint)],
    target,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
  });

  if (!result.success) {
    throw new AggregateError(result.logs, `Failed to bundle ${entrypoint}`);
  }

  return (
    await Promise.all(result.outputs.map((output) => output.text()))
  ).join('\n');
}

function rejectMarkers(
  bundle: string,
  runtime: string,
  markers: readonly string[],
): void {
  for (const marker of markers) {
    if (bundle.includes(marker)) {
      throw new Error(
        `${runtime} bundle crossed its runtime boundary via ${JSON.stringify(marker)}`,
      );
    }
  }
}

// The root entry is renderer-neutral: it must load in hosts with no React and
// no DOM (Native Shell's QuickJS has no MessageChannel, which React DOM's
// scheduler creates at module load). Checked by module inputs, not text.
const rootBuild = await Bun.build({
  entrypoints: [join(import.meta.dir, '..', 'index.ts')],
  target: 'browser',
  metafile: true,
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
});
if (!rootBuild.success) {
  throw new AggregateError(rootBuild.logs, 'Failed to bundle index.ts');
}
const rendererInputs = Object.keys(rootBuild.metafile?.inputs ?? {}).filter(
  (input) =>
    /node_modules\/(?:.*\/)?(?:react|react-dom|scheduler|react-refresh)\//.test(
      input,
    ) || /\.tsx$/.test(input),
);
if (rendererInputs.length > 0) {
  throw new Error(
    `root entry crossed its runtime boundary via ${rendererInputs.join(', ')}`,
  );
}
const rootBundle = (
  await Promise.all(rootBuild.outputs.map((output) => output.text()))
).join('\n');
rejectMarkers(rootBundle, 'root', ['MessageChannel', 'runServerSideRender']);

const transportBundle = await bundleRuntimeEntry('client.ts', 'browser');
rejectMarkers(transportBundle, 'transport', [
  'react-dom',
  'react.development',
  'react.production',
  'runServerSideRender',
]);

const clientBundle = await bundleRuntimeEntry('react-client.ts', 'browser');
rejectMarkers(clientBundle, 'client', [
  'react-dom/server',
  'react-dom-server',
  'runServerSideRender',
  'Shell components must be used within runServerSideRender',
]);

const serverBundle = await bundleRuntimeEntry('react-server.ts', 'bun');
rejectMarkers(serverBundle, 'server', [
  'react-dom/client.js',
  '[HMR] Auto-initialized',
  'already hydrated, skipping re-hydration',
]);

console.log('Router client/server bundle boundaries passed.');
