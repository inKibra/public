import { AsyncResource } from 'node:async_hooks';
import type { BunPlugin } from 'bun';
import { readPreparedModule } from '../schema-prepare/manifest';

const schemaFilter = /(?:\.schemas|(?:^|[/\\])schemas)\.ts$/;

/**
 * Loads schema sources (`schemas.ts`, `*.schemas.ts`) from the prepared schema
 * cache: each Typia call and marker is already replaced by a schema-runtime
 * validator over generated JSON Schema. Cache-only; a missing, refused or stale
 * entry fails with the preparation command.
 */
export function createLoadSchemasPlugin(): BunPlugin {
  return {
    name: 'load-schemas-plugin',
    setup(build) {
      const onLoad: Parameters<typeof build.onLoad>[1] = async ({ path }) => {
        const source = await Bun.file(path).text();
        return { contents: readPreparedModule(path, source), loader: 'ts' };
      };
      build.onLoad({ filter: schemaFilter }, AsyncResource.bind(onLoad));
    },
  };
}

export const loadSchemasPlugin = createLoadSchemasPlugin();
