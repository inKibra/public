import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientBuildCliArgs } from './plugins/client-build-cli-args';

async function runBuild(directory: string, args: ClientBuildCliArgs) {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `
      import { createClientBuildRunner } from ${JSON.stringify(join(import.meta.dir, 'client-build-runner.ts'))};
      await createClientBuildRunner({packageDir:${JSON.stringify(directory)},plugins:{loadSchemas:false,assetsPath:false,reactRefresh:false}}).runWithArgs(${JSON.stringify(args)}, { writeManifest: true });
    `,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exit, failure: exit === 0 ? '' : stdout + stderr };
}

test('cssAssetRoots bundles referenced published files with the stylesheet', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'client-css-assets-'));
  const outdir = join(directory, 'dist', 'app');
  try {
    await Bun.write(join(directory, 'entry.ts'), 'import "./fonts.css";');
    await Bun.write(
      join(directory, 'fonts.css'),
      `@font-face { font-family: Public; src: url("/dist/fonts/public.woff2") format("woff2"); }
       @font-face { font-family: Again; src: url('/dist/fonts/public.woff2?v=1'); }`,
    );
    const fontBytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3]);
    await Bun.write(join(directory, 'published/fonts/public.woff2'), fontBytes);
    const args: ClientBuildCliArgs = {
      entryPoint: join(directory, 'entry.ts'),
      outputPath: '',
      outputDir: outdir,
      publicPath: '/dist/app',
      minify: false,
      sourcemap: 'none',
      assetsPath: '',
      assetsOutdir: '',
      assetsPublicPath: '/dist/assets',
      splitting: false,
      format: 'esm',
      inlineCss: false,
      otaManifest: false,
      invalidSplitEsmPolicy: 'fail',
      cssAssetRoots: [join(directory, 'published')],
      version: '1.0.0',
    };
    expect(await runBuild(directory, args)).toEqual({ exit: 0, failure: '' });

    const manifest = (await Bun.file(join(outdir, 'manifest.json')).json()) as {
      cssUrl: string;
      cssFullHash: string;
      bundleFullHash: string;
      outputs: Array<{ url: string; fullHash: string; kind: string }>;
    };
    const css = await Bun.file(
      join(outdir, manifest.cssUrl.slice('/dist/app/'.length)),
    ).text();
    expect(css).not.toContain('/dist/fonts');
    expect(css).toContain('url("../fonts/public.woff2")');
    expect(css).toContain('url("../fonts/public.woff2?v=1")');
    expect(
      manifest.outputs.filter((output) => output.kind === 'asset'),
    ).toEqual([
      expect.objectContaining({
        url: '/dist/fonts/public.woff2',
        fullHash: new Bun.CryptoHasher('sha256')
          .update(fontBytes)
          .digest('hex'),
      }),
    ]);
    expect(manifest.cssFullHash).toBe(
      new Bun.CryptoHasher('sha256').update(css).digest('hex'),
    );
    expect(manifest.bundleFullHash).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('cssAssetRoots fails the build for a published file it cannot provide', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'client-css-assets-missing-'));
  try {
    await Bun.write(join(directory, 'entry.ts'), 'import "./fonts.css";');
    await Bun.write(
      join(directory, 'fonts.css'),
      `@font-face { font-family: Missing; src: url('/dist/fonts/missing.woff2'); }`,
    );
    const result = await runBuild(directory, {
      entryPoint: join(directory, 'entry.ts'),
      outputPath: '',
      outputDir: join(directory, 'dist', 'app'),
      publicPath: '/dist/app',
      minify: false,
      sourcemap: 'none',
      assetsPath: '',
      assetsOutdir: '',
      assetsPublicPath: '/dist/assets',
      splitting: false,
      format: 'esm',
      inlineCss: false,
      otaManifest: false,
      invalidSplitEsmPolicy: 'fail',
      cssAssetRoots: [join(directory, 'published')],
      version: '1.0.0',
    });
    expect(result.exit).not.toBe(0);
    expect(result.failure).toContain(
      'Stylesheet references /dist/fonts/missing.woff2',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('client builds preserve published font URLs without filesystem resolution', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'client-public-assets-'));
  const outdir = join(directory, 'dist');
  try {
    await Bun.write(join(directory, 'entry.ts'), 'import "./fonts.css";');
    await Bun.write(
      join(directory, 'fonts.css'),
      `
      @font-face { font-family: Public; src: url('/dist/fonts/public.woff2'); }
    `,
    );
    const args: ClientBuildCliArgs = {
      entryPoint: join(directory, 'entry.ts'),
      outputPath: '',
      outputDir: outdir,
      publicPath: '/dist/app',
      minify: false,
      sourcemap: 'none',
      assetsPath: '',
      assetsOutdir: '',
      assetsPublicPath: '/dist/assets',
      splitting: false,
      format: 'esm',
      inlineCss: false,
      otaManifest: false,
      invalidSplitEsmPolicy: 'fail',
      version: '1.0.0',
    };
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
      import { createClientBuildRunner } from ${JSON.stringify(join(import.meta.dir, 'client-build-runner.ts'))};
      await createClientBuildRunner({packageDir:${JSON.stringify(directory)},plugins:{loadSchemas:false,assetsPath:false,reactRefresh:false}}).runWithArgs(${JSON.stringify(args)});
    `,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ exit, failure: exit === 0 ? '' : stdout + stderr }).toEqual({
      exit: 0,
      failure: '',
    });
    const outputs = await readdir(outdir);
    const css = outputs.find((name) => name.endsWith('.css'));
    if (!css) throw new Error('Client build omitted the font stylesheet');
    expect(await Bun.file(join(outdir, css)).text()).toContain(
      '/dist/fonts/public.woff2',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
