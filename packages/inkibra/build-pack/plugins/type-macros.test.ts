import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearTypeMacroCaches, expandTypeMacrosInSource } from './type-macros';

const WORKSPACE_ROOT = path.resolve(import.meta.dir, '../../../..');

afterEach(() => {
  clearTypeMacroCaches();
});

describe('type macros', () => {
  test('expands router defineRouteSchema<T>() marker', () => {
    const filePath = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/test.route.schemas.ts',
    );

    const source = `
import { defineRouteSchema } from '@inkibra/router';

type LoginContract = {
  pathParams: Record<string, never>;
  pathQuery: { redirect?: string };
  body: { email: string };
  response: { ok: true };
};

export const loginSchema = defineRouteSchema<LoginContract>();
`;

    const result = expandTypeMacrosInSource(filePath, source, { cache: false });

    expect(result.expanded).toBe(true);
    expect(result.code).not.toContain('defineRouteSchema<LoginContract>()');
    expect(result.code).toMatch(/typia\.createValidate<T\["pathQuery"\]>\(\)/);
    expect(result.code).toMatch(/typia\.createValidate<T\["response"\]>\(\)/);
  });

  test('expands additional router define* schema markers', () => {
    const filePath = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/test.router-markers.schemas.ts',
    );

    const source = `
import {
  defineAppSchema,
  defineCapabilitySchema,
  defineContextSchema,
  defineEventStreamSchema,
  defineLoaderSchema,
  definePathParamsSchema,
} from '@inkibra/router';

type LoaderContract = { response: { ok: true }; error: { type: 'Nope' } };
type ContextContract = {
  data: { userId: string };
  warning: { type: 'SessionWarning' };
  error: { type: 'Unauthorized' };
};
type EventStreamContract = {
  pathParams: { threadId: string };
  pathQuery: { before?: string };
  eventTypes: { message: { id: string } };
  completionData: { done: true };
  completionError: { type: 'Oops' };
};
type CapabilityContract = {
  request: { message: string };
  response: { accepted: boolean };
};
type AppContract = { config: { apiBase: string } };

export const loader = defineLoaderSchema<LoaderContract>();
export const context = defineContextSchema<ContextContract>();
export const pathParam = definePathParamsSchema<string>();
export const eventStream = defineEventStreamSchema<EventStreamContract>();
export const capability = defineCapabilitySchema<CapabilityContract>();
export const app = defineAppSchema<AppContract>();
`;

    const result = expandTypeMacrosInSource(filePath, source, { cache: false });

    expect(result.expanded).toBe(true);
    expect(result.code).not.toContain('defineLoaderSchema<LoaderContract>()');
    expect(result.code).not.toContain('defineContextSchema<ContextContract>()');
    expect(result.code).not.toContain('definePathParamsSchema<string>()');
    expect(result.code).not.toContain(
      'defineEventStreamSchema<EventStreamContract>()',
    );
    expect(result.code).not.toContain(
      'defineCapabilitySchema<CapabilityContract>()',
    );
    expect(result.code).not.toContain('defineAppSchema<AppContract>()');
    expect(result.code).toMatch(/typia\.createValidate<T\["response"\]>\(\)/);
    expect(result.code).toMatch(/typia\.createValidate<T\["error"\]>\(\)/);
    expect(result.code).toMatch(/typia\.createValidate<T\["data"\]>\(\)/);
    expect(result.code).toMatch(/typia\.createValidate<TParam>\(\)/);
    expect(result.code).toMatch(
      /typia\.createValidate<Partial<T\["eventTypes"\]>>\(\)/,
    );
    expect(result.code).toMatch(/typia\.createValidate<T\["request"\]>\(\)/);
    expect(result.code).toMatch(/typia\.createValidate<T\["config"\]>\(\)/);
  });

  test('strips a single-specifier marker import once its only call site expands', () => {
    const filePath = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/test.dead-import-single.schemas.ts',
    );

    const source = `
import { defineRouteSchema } from '@inkibra/router';

type HealthContract = {
  pathParams: Record<string, never>;
  pathQuery: Record<string, never>;
  body: Record<string, never>;
  response: { ok: true };
};

export const healthSchema = defineRouteSchema<HealthContract>();
`;

    const result = expandTypeMacrosInSource(filePath, source, { cache: false });

    expect(result.expanded).toBe(true);
    expect(result.code).not.toContain('defineRouteSchema');
    expect(result.code).not.toContain("from '@inkibra/router'");
  });

  test('strips only the dead specifier from a multi-specifier marker import', () => {
    const filePath = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/test.dead-import-multi.schemas.ts',
    );

    const source = `
import { defineRouteSchema, defineLoaderSchema } from '@inkibra/router';

type HealthContract = {
  pathParams: Record<string, never>;
  pathQuery: Record<string, never>;
  body: Record<string, never>;
  response: { ok: true };
};

export const healthSchema = defineRouteSchema<HealthContract>();
export const loaderSchemaFactory = defineLoaderSchema;
`;

    const result = expandTypeMacrosInSource(filePath, source, { cache: false });

    expect(result.expanded).toBe(true);
    expect(result.code).not.toContain('defineRouteSchema<HealthContract>()');
    expect(result.code).toMatch(
      /import\s*\{\s*defineLoaderSchema\s*\}\s*from\s*['"]@inkibra\/router['"]/,
    );
    expect(result.code).toContain(
      'export const loaderSchemaFactory = defineLoaderSchema;',
    );
  });

  test('keeps a marker import whose local name is still referenced after its own call site expands', () => {
    const filePath = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/test.dead-import-kept.schemas.ts',
    );

    const source = `
import { defineRouteSchema } from '@inkibra/router';

type HealthContract = {
  pathParams: Record<string, never>;
  pathQuery: Record<string, never>;
  body: Record<string, never>;
  response: { ok: true };
};

export const healthSchema = defineRouteSchema<HealthContract>();
export const markerRef = defineRouteSchema;
`;

    const result = expandTypeMacrosInSource(filePath, source, { cache: false });

    expect(result.expanded).toBe(true);
    expect(result.code).not.toContain('defineRouteSchema<HealthContract>()');
    expect(result.code).toMatch(
      /import\s*\{\s*defineRouteSchema\s*\}\s*from\s*['"]@inkibra\/router['"]/,
    );
    expect(result.code).toContain(
      'export const markerRef = defineRouteSchema;',
    );
  });

  test('never touches a side-effect-only import while stripping dead marker imports', () => {
    const filePath = path.join(
      WORKSPACE_ROOT,
      'packages/inkibra/example-web-app/test.dead-import-side-effect.schemas.ts',
    );

    const source = `
import './side-effects';
import { defineRouteSchema } from '@inkibra/router';

type HealthContract = {
  pathParams: Record<string, never>;
  pathQuery: Record<string, never>;
  body: Record<string, never>;
  response: { ok: true };
};

export const healthSchema = defineRouteSchema<HealthContract>();
`;

    const result = expandTypeMacrosInSource(filePath, source, { cache: false });

    expect(result.expanded).toBe(true);
    expect(result.code).not.toContain('defineRouteSchema');
    expect(result.code).toContain("import './side-effects';");
  });

  test('rejects macros with free globals', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'inkibra-type-macro-test-'),
    );
    const packageDir = path.join(tempDir, 'node_modules', 'fake-macro-pkg');

    fs.mkdirSync(path.join(packageDir, 'type-macros'), { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify(
        {
          name: 'fake-macro-pkg',
          version: '0.0.0',
          inkibra: {
            'build-pack': {
              'type-macros': ['./type-macros/index.type-macros.ts'],
            },
          },
        },
        null,
        2,
      ),
    );

    fs.writeFileSync(
      path.join(packageDir, 'type-macros', 'index.type-macros.ts'),
      `
import typia from 'typia';

export function badMacro<T>() {
  return {
    value: typia.createValidate<T>(),
    leak: console.log('nope'),
  };
}
`,
    );

    const filePath = path.join(tempDir, 'consumer.schemas.ts');
    const source = `
import { badMacro } from 'fake-macro-pkg';

type Data = { id: string };
const x = badMacro<Data>();
`;

    try {
      expect(() =>
        expandTypeMacrosInSource(filePath, source, { cache: false }),
      ).toThrow(/free identifiers: console/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
