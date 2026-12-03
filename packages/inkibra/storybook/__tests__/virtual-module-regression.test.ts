/**
 * Regression tests for the generated virtual storybook module.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Page } from '@playwright/test';
import { generateManifestModule } from '../plugin';
import { waitForStoryReady } from '../testing';

const tempRoots: string[] = [];
const sideEffectKey = '__storybookVirtualRegressionImports';

type GeneratedVirtualModule = {
  manifest: Array<{ filePath: string }>;
  importModuleByFilePath: Record<string, () => Promise<StoryModule>>;
};

type StoryModule = {
  Default: {
    Story: () => string;
  };
};

type SideEffectGlobal = typeof globalThis & {
  [sideEffectKey]?: string[];
};

afterEach(async () => {
  delete (globalThis as SideEffectGlobal)[sideEffectKey];

  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function createTempStoryPackage(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'inkibra-storybook-'));
  tempRoots.push(root);
  return root;
}

async function writeStoryFile(
  packageRoot: string,
  relativePath: string,
  marker: string,
): Promise<void> {
  const filePath = join(packageRoot, relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    `const imports = ((globalThis as { ${sideEffectKey}?: string[] }).${sideEffectKey} ??= []);
imports.push(${JSON.stringify(marker)});

export const Default = {
  meta: {
    id: ${JSON.stringify(`${marker}-card`)},
    label: ${JSON.stringify(`${marker} Card`)},
  },
  Story: () => ${JSON.stringify(`${marker}-story`)},
};
`,
  );
}

async function importGeneratedModule(
  packageRoot: string,
): Promise<GeneratedVirtualModule> {
  const source = await generateManifestModule(packageRoot, {
    rules: [{ pattern: '**/*.story.ts', kind: 'component' }],
  });
  const modulePath = join(packageRoot, 'virtual-storybook.generated.ts');
  await writeFile(modulePath, source);

  // Runtime-selected generated module path: this test intentionally exercises the
  // virtual module's lazy dynamic import boundary after writing it to a temp file.
  return (await import(
    `${pathToFileURL(modulePath).href}?cache=${randomUUID()}`
  )) as GeneratedVirtualModule;
}

describe('virtual storybook module generation', () => {
  test('keys lazy story imports by package-relative file path, not duplicate basenames', async () => {
    const packageRoot = await createTempStoryPackage();
    await writeStoryFile(packageRoot, 'alpha/card.story.ts', 'alpha');
    await writeStoryFile(packageRoot, 'beta/card.story.ts', 'beta');

    const virtualModule = await importGeneratedModule(packageRoot);

    expect((globalThis as SideEffectGlobal)[sideEffectKey]).toBeUndefined();
    expect(
      virtualModule.manifest.map((record) => record.filePath).sort(),
    ).toEqual(['alpha/card.story.ts', 'beta/card.story.ts']);
    expect(Object.keys(virtualModule.importModuleByFilePath).sort()).toEqual([
      'alpha/card.story.ts',
      'beta/card.story.ts',
    ]);

    const alphaModule =
      await virtualModule.importModuleByFilePath['alpha/card.story.ts']!();

    expect(alphaModule.Default.Story()).toBe('alpha-story');
    expect((globalThis as SideEffectGlobal)[sideEffectKey]).toEqual(['alpha']);

    const betaModule =
      await virtualModule.importModuleByFilePath['beta/card.story.ts']!();

    expect(betaModule.Default.Story()).toBe('beta-story');
    expect((globalThis as SideEffectGlobal)[sideEffectKey]).toEqual([
      'alpha',
      'beta',
    ]);
  });
});

describe('waitForStoryReady', () => {
  test('waits for an attached ready marker so hidden full-screen roots can pass', async () => {
    let observedSelector: string | undefined;

    const page = {
      async waitForSelector(
        selector: string,
        options: { state?: 'attached' | 'visible'; timeout?: number },
      ): Promise<void> {
        observedSelector = selector;

        if (options.state !== 'attached') {
          throw new Error(
            'hidden attached ready marker would not satisfy visible wait',
          );
        }
      },
    } as unknown as Page;

    await waitForStoryReady(page, 1234);

    expect(observedSelector).toBe(
      '[data-storybook-root][data-storybook-ready="true"]',
    );
  });
});
