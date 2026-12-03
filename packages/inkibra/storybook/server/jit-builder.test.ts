import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createJitBundleCache,
  type JitBuildResult,
  jitCompileBundle,
  jitCompileBundleInChild,
} from './jit-builder';

const tempRoots: string[] = [];
const configModule = join(import.meta.dir, '..', 'config.ts');

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function createStoryPackage(): Promise<{
  root: string;
  storyFile: string;
  writeStory: (label: string, output: string) => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'inkibra-storybook-jit-'));
  tempRoots.push(root);
  const configFile = join(root, 'storybook.config.ts');
  await writeFile(
    configFile,
    `import { defineStorybookConfig } from ${JSON.stringify(configModule)};
export default defineStorybookConfig({
  rules: [{ pattern: '*.story.ts', kind: 'component' }],
});
`,
  );
  const storyFile = join(root, 'card.story.ts');
  const writeStory = async (label: string, output: string) => {
    await writeFile(
      storyFile,
      `export const Default = {
  meta: { id: 'card', label: ${JSON.stringify(label)} },
  Story: () => ${JSON.stringify(output)},
};
`,
    );
    // Build stamps reject files written after a build started; keep edits strictly ordered.
    const past = new Date(Date.now() - 1000);
    await utimes(storyFile, past, past);
  };
  await writeStory('Card', 'first-output');
  const past = new Date(Date.now() - 1000);
  await utimes(configFile, past, past);
  return { root, storyFile, writeStory };
}

function countingBuilder(
  entrypoint: 'chrome' | 'iframe',
  packageRoot: string,
  storyId?: string,
) {
  let builds = 0;
  return {
    builds: () => builds,
    build: async () => {
      builds++;
      return await jitCompileBundle(entrypoint, { packageRoot, storyId });
    },
  };
}

const text = (result: JitBuildResult) => new TextDecoder().decode(result.code);

describe('JIT bundle cache', () => {
  test('keeps code after a last build property that has no trailing comma', async () => {
    const { root } = await createStoryPackage();
    await writeFile(
      join(root, 'storybook.config.ts'),
      `import { defineStorybookConfig } from ${JSON.stringify(configModule)};
export default defineStorybookConfig({
  rules: [{ pattern: '*.story.ts', kind: 'component' }],
  build: { css: ['./server-only.css'] } /* server */
});
export const pair = [1 /* note */, 2];
`,
    );

    const chrome = await jitCompileBundle('chrome', { packageRoot: root });

    expect(text(chrome)).not.toContain('server-only.css');
  }, 60000);

  test('omits a trailing server-only build property from the browser config', async () => {
    const { root } = await createStoryPackage();
    await writeFile(
      join(root, 'storybook.config.ts'),
      `import { defineStorybookConfig } from ${JSON.stringify(configModule)};
export default defineStorybookConfig({
  rules: [{ pattern: '*.story.ts', kind: 'component' }],

  build: {
    css: ['./server-only.css'],
  } /* server only */ // bundling settings
  ,
});
`,
    );

    const chrome = await jitCompileBundle('chrome', { packageRoot: root });

    expect(text(chrome)).not.toContain('server-only.css');
  }, 60000);

  test('serves identical requests from one build', async () => {
    const { root } = await createStoryPackage();
    const cache = createJitBundleCache();
    const iframe = countingBuilder('iframe', root, 'card');

    const first = await cache.get('iframe:card', iframe.build);
    const second = await cache.get('iframe:card', iframe.build);
    const third = await cache.get('iframe:card', iframe.build);

    expect(iframe.builds()).toBe(1);
    expect(second).toBe(first);
    expect(third.timestamp).toBe(first.timestamp);
    expect(text(first)).toContain('first-output');
  }, 60000);

  test('rebuilds exactly once after an imported story changes', async () => {
    const { root, storyFile, writeStory } = await createStoryPackage();
    const cache = createJitBundleCache();
    const iframe = countingBuilder('iframe', root, 'card');

    const before = await cache.get('iframe:card', iframe.build);
    expect(before.inputs).toContain(storyFile);

    await writeStory('Card', 'edited-output');
    const after = await cache.get('iframe:card', iframe.build);
    const again = await cache.get('iframe:card', iframe.build);

    expect(iframe.builds()).toBe(2);
    expect(again).toBe(after);
    expect(text(after)).toContain('edited-output');
    expect(text(after)).not.toContain('first-output');
  }, 60000);

  test('rebuilds chrome when story metadata it does not import changes', async () => {
    const { root, storyFile, writeStory } = await createStoryPackage();
    const cache = createJitBundleCache();
    const chrome = countingBuilder('chrome', root);

    const before = await cache.get('chrome:', chrome.build);
    expect(before.inputs).toContain(storyFile);
    expect(text(before)).not.toContain('first-output');

    await writeStory('Renamed Card', 'first-output');
    const after = await cache.get('chrome:', chrome.build);

    expect(chrome.builds()).toBe(2);
    expect(text(after)).toContain('Renamed Card');
  }, 60000);

  test('rebuilds when a file reached only through a type import changes', async () => {
    const { root, storyFile } = await createStoryPackage();
    const typeFile = join(root, 'type-card.ts');
    const nestedTypeFile = join(root, 'type-tone.ts');
    await writeFile(nestedTypeFile, `export type Tone = 'quiet';\n`);
    await writeFile(
      typeFile,
      `import type { Tone } from './type-tone';\nexport type Card = { tone: Tone };\n`,
    );
    await writeFile(
      storyFile,
      `import type { Card } from './type-card';
const card: Card = { tone: 'quiet' };
export const Default = {
  meta: { id: 'card', label: 'Card' },
  Story: () => card.tone,
};
`,
    );
    const past = new Date(Date.now() - 1000);
    for (const file of [storyFile, typeFile, nestedTypeFile])
      await utimes(file, past, past);
    const cache = createJitBundleCache();
    const iframe = countingBuilder('iframe', root, 'card');

    const before = await cache.get('iframe:card', iframe.build);
    expect(text(before)).not.toContain('type-card');
    expect(before.inputs).toContain(typeFile);
    expect(before.inputs).toContain(nestedTypeFile);

    await writeFile(nestedTypeFile, `export type Tone = 'quiet' | 'loud';\n`);
    await utimes(nestedTypeFile, past, new Date(Date.now() - 500));
    await cache.get('iframe:card', iframe.build);

    expect(iframe.builds()).toBe(2);
  }, 60000);

  test('builds in a child process with the same output and inputs', async () => {
    const { root, storyFile } = await createStoryPackage();

    const inProcess = await jitCompileBundle('iframe', {
      packageRoot: root,
      storyId: 'card',
    });
    const child = await jitCompileBundleInChild('iframe', {
      packageRoot: root,
      storyId: 'card',
    });

    expect(text(child)).toContain('first-output');
    expect(child.code.byteLength).toBe(inProcess.code.byteLength);
    expect([...child.inputs].sort()).toEqual([...inProcess.inputs].sort());
    expect(child.inputs).toContain(storyFile);
    expect(child.timestamp).toBeGreaterThan(inProcess.timestamp);
  }, 60000);

  test('reports a failed child build', async () => {
    const { root } = await createStoryPackage();
    await writeFile(
      join(root, 'card.story.ts'),
      `import { missing } from './missing-module';
export const Default = {
  meta: { id: 'card', label: 'Card' },
  Story: () => missing,
};
`,
    );

    await expect(
      jitCompileBundleInChild('iframe', { packageRoot: root, storyId: 'card' }),
    ).rejects.toThrow('JIT build failed for iframe');
  }, 60000);

  test('shares one build between concurrent requests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkibra-storybook-jit-'));
    tempRoots.push(root);
    const input = join(root, 'input.ts');
    await writeFile(input, 'export {};');
    const past = new Date(Date.now() - 1000);
    await utimes(input, past, past);
    let builds = 0;
    const build = async (): Promise<JitBuildResult> => {
      builds++;
      await Bun.sleep(20);
      return {
        code: new Uint8Array(1),
        inputs: [input],
        timestamp: Date.now(),
      };
    };
    const cache = createJitBundleCache();

    const results = await Promise.all(
      Array.from({ length: 5 }, () => cache.get('chrome:', build)),
    );

    expect(builds).toBe(1);
    expect(new Set(results).size).toBe(1);
  });

  test('rebuilds when an input was written while it was building', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkibra-storybook-jit-'));
    tempRoots.push(root);
    const input = join(root, 'input.ts');
    let builds = 0;
    const build = async (): Promise<JitBuildResult> => {
      builds++;
      const timestamp = Date.now();
      await writeFile(input, `export const build = ${builds};`);
      return { code: new Uint8Array(1), inputs: [input], timestamp };
    };
    const cache = createJitBundleCache();

    await cache.get('chrome:', build);
    await cache.get('chrome:', build);

    expect(builds).toBe(2);
  });

  test('evicts the least recently used bundle beyond its entry and byte limits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'inkibra-storybook-jit-'));
    tempRoots.push(root);
    const input = join(root, 'input.ts');
    await writeFile(input, 'export {};');
    const past = new Date(Date.now() - 1000);
    await utimes(input, past, past);
    const built: string[] = [];
    const builder = (key: string, bytes: number) => async () => {
      built.push(key);
      return {
        code: new Uint8Array(bytes),
        inputs: [input],
        timestamp: Date.now(),
      };
    };
    const cache = createJitBundleCache({ maxEntries: 2, maxBytes: 100 });

    await cache.get('a', builder('a', 10));
    await cache.get('b', builder('b', 10));
    await cache.get('a', builder('a', 10)); // a is now most recent
    await cache.get('c', builder('c', 10)); // evicts b
    expect(cache.size()).toBe(2);
    await cache.get('a', builder('a', 10));
    await cache.get('b', builder('b', 10));
    expect(built).toEqual(['a', 'b', 'c', 'b']);

    await cache.get('large', builder('large', 200)); // over the byte limit alone
    expect(cache.size()).toBe(1);
  });
});
