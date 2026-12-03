/**
 * Prepares a test fixture's schema sources into a private cache, for the
 * duration of `action`. Build and preload plugins in this process, and child
 * processes that inherit its environment, read that cache.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareSchemas, type SourceGenerator } from './prepare';

export type FixturePreparation = {
  /** Generator-owned sources in the fixture (codemode `.tool.ts`). */
  extraRoots?: readonly string[];
  generators?: readonly SourceGenerator[];
};

export async function discoverFixtureSchemaSources(
  directory: string,
): Promise<string[]> {
  const files: string[] = [];
  for await (const file of new Bun.Glob('**/{*.schemas.ts,schemas.ts}').scan({
    cwd: directory,
    absolute: true,
  })) {
    if (!file.includes('/node_modules/')) files.push(file);
  }
  return files.sort();
}

/** `sources`: a fixture directory to search, or the schema files themselves. */
export async function withPreparedSchemas<T>(
  sources: string | readonly string[],
  action: () => Promise<T>,
  options: FixturePreparation = {},
): Promise<T> {
  const cacheDir = mkdtempSync(join(tmpdir(), 'inkibra-schemas-'));
  const previous = process.env.INKIBRA_SCHEMA_CACHE_DIR;
  process.env.INKIBRA_SCHEMA_CACHE_DIR = cacheDir;
  try {
    const schemaFiles =
      typeof sources === 'string'
        ? await discoverFixtureSchemaSources(sources)
        : sources;
    const roots = [...schemaFiles, ...(options.extraRoots ?? [])];
    const result = await prepareSchemas({
      roots,
      cacheDir,
      full: true,
      generators: options.generators,
    });
    if (result.refusals.length > 0) {
      throw new Error(
        `Fixture schemas were refused:\n${result.refusals.map((r) => `  ${r.where}: ${r.message}`).join('\n')}`,
      );
    }
    return await action();
  } finally {
    if (previous === undefined) delete process.env.INKIBRA_SCHEMA_CACHE_DIR;
    else process.env.INKIBRA_SCHEMA_CACHE_DIR = previous;
    rmSync(cacheDir, { recursive: true, force: true });
  }
}
