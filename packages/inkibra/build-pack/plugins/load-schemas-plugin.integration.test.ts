import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadSchemasPlugin } from './load-schemas-plugin';
import { prepareAndConsume } from '../__tests__/prepare-and-consume';

const WORKSPACE_ROOT = path.resolve(import.meta.dir, '../../../..');

describe('loadSchemasPlugin integration', () => {
  test('transforms .schemas.ts directly without requiring sibling .js', async () => {
    const schemaPath = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/tmp-load-schemas.integration.schemas.ts',
    );
    const outdir = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/tmp-load-schemas.integration.out',
    );

    fs.writeFileSync(
      schemaPath,
      `
// eslint-disable-next-line no-restricted-imports -- typia is allowed in schema files
import typia from 'typia';

export const validatePayload = typia.createValidate<{ value: string }>();
`,
    );

    try {
      const buildResult = await prepareAndConsume([schemaPath], () =>
        Bun.build({
          entrypoints: [schemaPath],
          target: 'browser',
          format: 'esm',
          outdir,
          plugins: [loadSchemasPlugin],
        }),
      );

      expect(buildResult.success).toBe(true);
      const output = buildResult.outputs[0];
      if (!output) throw new Error('Schema build produced no output');
      const module = await import(pathToFileURL(output.path).href);
      expect(module.validatePayload({ value: 'ok' }).success).toBe(true);
      expect(module.validatePayload({ value: 42 }).success).toBe(false);
    } finally {
      fs.rmSync(schemaPath, { force: true });
      fs.rmSync(outdir, { recursive: true, force: true });
    }
  }, 30000);

  test('expands router defineRouteSchema marker and executes validators', async () => {
    const schemaPath = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/tmp-load-schemas.route-markers.integration.schemas.ts',
    );
    const outdir = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/tmp-load-schemas.route-markers.integration.out',
    );

    fs.writeFileSync(
      schemaPath,
      `
import { defineRouteSchema, type SerializableResult, type StatusCode } from '@inkibra/router';

type DemoRouteContract = {
  pathParams: Record<string, never>;
  pathQuery: Record<string, never>;
  body: { id: string };
  response: SerializableResult.OkWithStatusCode<{ ok: true }, StatusCode.OK>;
};

export const routeSchema = defineRouteSchema<DemoRouteContract>();
`,
    );

    try {
      const buildResult = await prepareAndConsume([schemaPath], () =>
        Bun.build({
          entrypoints: [schemaPath],
          target: 'bun',
          format: 'esm',
          outdir,
          plugins: [loadSchemasPlugin],
        }),
      );

      expect(buildResult.success).toBe(true);

      const outputPath = path.join(
        outdir,
        path.basename(schemaPath).replace(/\.ts$/, '.js'),
      );

      const module = await import(
        `${pathToFileURL(outputPath).href}?t=${Date.now()}`
      );

      const routeOk = module.routeSchema.body({ id: 'abc' });
      const routeBad = module.routeSchema.body({ id: 123 });
      expect(routeOk.success).toBe(true);
      expect(routeBad.success).toBe(false);
    } finally {
      fs.rmSync(schemaPath, { force: true });
      fs.rmSync(outdir, { recursive: true, force: true });
    }
  }, 30000);
});
