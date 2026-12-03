import { afterEach, describe, expect, test } from 'bun:test';
import type { BuildArtifact } from 'bun';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClientBuildRunner } from './client-build-runner';
import type { ClientBuildCliArgs } from './plugins/client-build-cli-args';

const originalBuild = Bun.build;
const originalWarn = console.warn;
const originalExit = process.exit;

function createArgs(outputDir: string): ClientBuildCliArgs {
  return {
    entryPoint: 'app.client.tsx',
    outputPath: '',
    outputDir,
    publicPath: '/dist/app',
    minify: false,
    sourcemap: 'none',
    assetsPath: '',
    assetsOutdir: '',
    assetsPublicPath: '/dist/assets',
    splitting: true,
    format: 'esm',
    inlineCss: false,
    otaManifest: false,
    version: '1.0.0',
  };
}

function createOutput(
  path: string,
  kind: BuildArtifact['kind'],
  content: string,
): BuildArtifact {
  return Object.assign(new Blob([content]), {
    path,
    kind,
    loader: 'js' as const,
    hash: 'fixture',
    sourcemap: null,
  });
}

afterEach(() => {
  Bun.build = originalBuild;
  console.warn = originalWarn;
  process.exit = originalExit;
});

describe('split ESM fallback', () => {
  test('warns and rebuilds without splitting when Bun emits invalid split ESM', async () => {
    const outputDir = mkdtempSync(join(tmpdir(), 'build-pack-split-fallback-'));
    const buildSplittingValues: Array<boolean | undefined> = [];
    const warnings: string[] = [];

    Bun.build = async (options) => {
      buildSplittingValues.push(options.splitting);
      if (buildSplittingValues.length === 1) {
        return {
          success: true,
          logs: [],
          outputs: [
            createOutput(
              join(outputDir, 'chunks/broken.js'),
              'chunk',
              'export { default1631 as default13 };',
            ),
          ],
        };
      }
      return {
        success: true,
        logs: [],
        outputs: [
          createOutput(
            join(outputDir, 'app.client.js'),
            'entry-point',
            'const ok = 1; export { ok };',
          ),
          createOutput(
            join(outputDir, 'tiktoken_bg.wasm'),
            'asset',
            'wasm-bytes',
          ),
        ],
      };
    };
    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(' '));
    };

    try {
      const args = createArgs(outputDir);
      await createClientBuildRunner({ packageDir: process.cwd() }).runWithArgs(
        args,
        { writeManifest: true },
      );

      expect(buildSplittingValues).toEqual([true, false]);
      expect(warnings.join('\n')).toContain(
        'Bun emitted invalid split ESM output; rebuilding without splitting',
      );
      expect(warnings.join('\n')).toContain('missingBinding=default1631');
      expect(warnings.join('\n')).toContain(
        'action=rebuild-with-splitting-false',
      );

      const manifest = JSON.parse(
        readFileSync(join(outputDir, 'manifest.json'), 'utf-8'),
      );
      expect(manifest.entryUrl).toBe('/dist/app/app.client.js');
      expect(manifest.outputs).toEqual([
        expect.objectContaining({ path: 'app.client.js', kind: 'entry-point' }),
        expect.objectContaining({ path: 'tiktoken_bg.wasm', kind: 'asset' }),
      ]);
      expect(existsSync(join(outputDir, 'chunks/broken.js'))).toBe(false);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  test('honors strict fail policy without rebuilding', async () => {
    const outputDir = mkdtempSync(join(tmpdir(), 'build-pack-split-fail-'));
    let buildCalls = 0;

    Bun.build = async () => {
      buildCalls++;
      return {
        success: true,
        logs: [],
        outputs: [
          createOutput(
            join(outputDir, 'chunks/broken.js'),
            'chunk',
            'export { $_A as kc };',
          ),
        ],
      };
    };
    process.exit = (code) => {
      throw new Error(`process.exit(${String(code)})`);
    };

    try {
      await expect(
        createClientBuildRunner({ packageDir: process.cwd() }).runWithArgs({
          ...createArgs(outputDir),
          invalidSplitEsmPolicy: 'fail',
        }),
      ).rejects.toThrow('process.exit(1)');
      expect(buildCalls).toBe(1);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });
  test('rejects invalid fallback output without publishing a manifest or rebuilding again', async () => {
    const outputDir = mkdtempSync(
      join(tmpdir(), 'build-pack-invalid-fallback-'),
    );
    const splitting: Array<boolean | undefined> = [];
    Bun.build = async (options) => {
      splitting.push(options.splitting);
      return {
        success: true,
        logs: [],
        outputs: [
          createOutput(
            join(outputDir, 'app.client.js'),
            'entry-point',
            'export { absent as entry };',
          ),
        ],
      };
    };
    process.exit = (code) => {
      throw new Error(`process.exit(${String(code)})`);
    };
    try {
      await expect(
        createClientBuildRunner({ packageDir: process.cwd() }).runWithArgs(
          createArgs(outputDir),
          { writeManifest: true },
        ),
      ).rejects.toThrow('process.exit(1)');
      expect(splitting).toEqual([true, false]);
      expect(existsSync(join(outputDir, 'manifest.json'))).toBe(false);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });

  test('honors runner strict policy when no CLI policy overrides it', async () => {
    const outputDir = mkdtempSync(join(tmpdir(), 'build-pack-config-strict-'));
    let calls = 0;
    Bun.build = async () => {
      calls += 1;
      return {
        success: true,
        logs: [],
        outputs: [
          createOutput(
            join(outputDir, 'app.client.js'),
            'entry-point',
            'export { absent as entry };',
          ),
        ],
      };
    };
    process.exit = (code) => {
      throw new Error(`process.exit(${String(code)})`);
    };
    try {
      await expect(
        createClientBuildRunner({
          packageDir: process.cwd(),
          invalidSplitEsmPolicy: 'fail',
        }).runWithArgs(createArgs(outputDir), { writeManifest: true }),
      ).rejects.toThrow('process.exit(1)');
      expect(calls).toBe(1);
      expect(existsSync(join(outputDir, 'manifest.json'))).toBe(false);
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
    }
  });
});
