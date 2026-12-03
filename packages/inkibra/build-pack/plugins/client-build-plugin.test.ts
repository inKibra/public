import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ClientBundleInfo } from '../client-stub';
import { clientBuildPlugin } from './client-build-plugin';

const packageDir = path.resolve(import.meta.dir, '..');
const runnerPath = path.join(packageDir, 'client-build-runner.ts');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// A package whose server imports a `.client.tsx` entry, built by the same
// runner-backed `build-clients.ts` script the preload wiring spawns.
function createFixturePackage(): string {
  const root = path.join(
    packageDir,
    '.tmp-tests',
    `client-build-plugin-${randomUUID()}`,
  );
  roots.push(root);
  fs.mkdirSync(path.join(root, 'web'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'client-build-plugin-fixture', private: true }),
  );
  fs.writeFileSync(
    path.join(root, 'web', 'app.client.tsx'),
    "document.title = 'client ready';\n",
  );
  fs.writeFileSync(
    path.join(root, 'build-clients.ts'),
    [
      `import { createClientBuildRunner } from ${JSON.stringify(runnerPath)};`,
      'await createClientBuildRunner({',
      '  packageDir: import.meta.dir,',
      '  plugins: { loadSchemas: false, assetsPath: false, reactRefresh: false },',
      '  splitting: false,',
      '  paths: {',
      '    assets: `${import.meta.dir}/assets`,',
      "    outdir: './dist',",
      "    publicPath: '/static',",
      "    assetsPublicPath: '/static/assets',",
      '  },',
      '}).run();',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(root, 'server.ts'),
    "export { getClientAssetTags, getClientAppManifestInfo } from './web/app.client.tsx';\n",
  );
  return root;
}

describe('clientBuildPlugin', () => {
  test('serves asset tags and integrity hashes from the bundle its build script writes', async () => {
    const root = createFixturePackage();
    const built = await Bun.build({
      entrypoints: [path.join(root, 'server.ts')],
      target: 'bun',
      outdir: path.join(root, 'server'),
      plugins: [
        clientBuildPlugin({
          outdir: path.join(root, 'dist'),
          publicPath: '/static',
          buildScriptPath: path.join(root, 'build-clients.ts'),
          assetsPath: path.join(root, 'assets'),
          assetsPublicPath: '/static/assets',
          splitting: false,
          formatOverrides: { web: 'iife' },
        }),
      ],
    });
    expect(built.success).toBe(true);

    const server = await import(path.join(root, 'server', 'server.js'));
    const tags = await server.getClientAssetTags();
    const manifestPath = path.join(root, 'dist', 'web', 'manifest.json');
    const manifest: ClientBundleInfo & { format?: string } = JSON.parse(
      fs.readFileSync(manifestPath, 'utf8'),
    );

    // The per-client format override reached the real CLI parser.
    expect(manifest.format).toBe('iife');
    expect(manifest.entryUrl.startsWith('/static/web/')).toBe(true);
    expect(tags).toHaveLength(1);
    expect(tags[0].type).toBe('script');
    expect(tags[0].props.src).toBe(manifest.entryUrl);

    const entryFile = path.join(
      root,
      'dist',
      'web',
      path.basename(manifest.entryUrl),
    );
    const entryHash = createHash('sha256')
      .update(fs.readFileSync(entryFile, 'utf8'))
      .digest('hex');
    expect(await server.getClientAppManifestInfo()).toEqual({
      url: manifest.entryUrl,
      hash: entryHash.slice(0, 8),
      fullHash: entryHash,
    });
  }, 60_000);
});
