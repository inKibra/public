import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWranglerProject, WranglerProjectError } from './wrangler-project';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A project as GitSpace's install kit writes one: built modules, assets, a container. */
function project(
  config: Record<string, unknown>,
  extra: Record<string, string> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'wrangler-project-'));
  made.push(dir);
  const write = (path: string, text: string) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write('worker/worker.mjs', 'export default {};');
  write('worker/chunks/a.mjs', 'export const a = 1;');
  write('worker/rregex.wasm', '\0asm');
  write('worker/README.txt', 'not a module');
  for (const [path, text] of Object.entries(extra)) write(path, text);
  // Comments, as the kit writes them.
  write(
    'wrangler.jsonc',
    `// generated\n${JSON.stringify(
      {
        name: 'gitspace-tenant-acme',
        main: 'worker/worker.mjs',
        no_bundle: true,
        find_additional_modules: true,
        rules: [
          { type: 'ESModule', globs: ['**/*.mjs'], fallthrough: false },
          { type: 'CompiledWasm', globs: ['**/*.wasm'], fallthrough: false },
        ],
        ...config,
      },
      null,
      2,
    )}`,
  );
  return dir;
}

describe('readWranglerProject', () => {
  test('a kit-shaped project becomes an upload: modules, bindings, assets, containers, hostnames', () => {
    const dir = project(
      {
        compatibility_date: '2026-08-27',
        compatibility_flags: ['nodejs_compat'],
        workers_dev: false,
        preview_urls: false,
        observability: { enabled: true },
        vars: { TENANT_ID: 'acme', LIMITS: { max: 3 } },
        durable_objects: {
          bindings: [
            { name: 'RELAY', class_name: 'UserRelayDO' },
            {
              name: 'REMOTE',
              class_name: 'Remote',
              script_name: 'other-script',
            },
          ],
        },
        migrations: [{ tag: 'v1', new_sqlite_classes: ['UserRelayDO'] }],
        services: [{ binding: 'SANDBOX', service: 'gitspace-sandbox-acme' }],
        r2_buckets: [{ binding: 'BLOBS', bucket_name: 'acme-blobs' }],
        artifacts: [{ binding: 'ARTIFACTS', namespace: 'gsp-u-1' }],
        ai: { binding: 'AI' },
        browser: { binding: 'BROWSER' },
        images: { binding: 'IMAGES' },
        worker_loaders: [{ binding: 'CODEMODE_LOADER' }],
        assets: {
          directory: 'assets',
          binding: 'ASSETS',
          run_worker_first: true,
        },
        containers: [
          {
            class_name: 'GitSpaceSandbox',
            image: './image/Dockerfile',
            instance_type: 'standard-1',
            max_instances: 20,
          },
        ],
        routes: [
          { pattern: 'acme.example.com', custom_domain: true },
          { pattern: '*--acme-srv.example.com/*', zone_name: 'example.com' },
        ],
      },
      {
        'assets/index.html': '<html></html>',
        'image/Dockerfile': 'FROM scratch',
      },
    );
    const read = readWranglerProject(dir);
    expect(read.name).toBe('gitspace-tenant-acme');
    // Every module its rules type, under main's directory; nothing else.
    expect(read.modules.map((m) => [m.name, m.type]).sort()).toEqual([
      ['chunks/a.mjs', 'application/javascript+module'],
      ['rregex.wasm', 'application/wasm'],
      ['worker.mjs', 'application/javascript+module'],
    ]);
    expect(read.metadata.main_module).toBe('worker.mjs');
    expect(read.metadata.compatibility_date).toBe('2026-08-27');
    expect(read.metadata.bindings).toEqual([
      { type: 'plain_text', name: 'TENANT_ID', text: 'acme' },
      { type: 'json', name: 'LIMITS', json: { max: 3 } },
      {
        type: 'durable_object_namespace',
        name: 'RELAY',
        class_name: 'UserRelayDO',
      },
      {
        type: 'durable_object_namespace',
        name: 'REMOTE',
        class_name: 'Remote',
        script_name: 'other-script',
      },
      { type: 'service', name: 'SANDBOX', service: 'gitspace-sandbox-acme' },
      { type: 'r2_bucket', name: 'BLOBS', bucket_name: 'acme-blobs' },
      { type: 'artifacts', name: 'ARTIFACTS', namespace: 'gsp-u-1' },
      { type: 'ai', name: 'AI' },
      { type: 'browser', name: 'BROWSER' },
      { type: 'images', name: 'IMAGES' },
      { type: 'worker_loader', name: 'CODEMODE_LOADER' },
      { type: 'assets', name: 'ASSETS' },
    ]);
    expect(read.metadata.containers).toEqual([
      { class_name: 'GitSpaceSandbox' },
    ]);
    expect(read.metadata.migrations).toEqual([
      { tag: 'v1', new_sqlite_classes: ['UserRelayDO'] },
    ]);
    expect(read.containers).toEqual({
      GitSpaceSandbox: {
        image: join(dir, 'image/Dockerfile'),
        instanceType: 'standard-1',
        maxInstances: 20,
      },
    });
    expect(read.assets).toEqual({
      directory: join(dir, 'assets'),
      runWorkerFirst: true,
      compatibilityDate: '2026-08-27',
    });
    // A custom domain is its hostname; a zone route's host/* answers its host.
    expect(read.hostnames).toEqual([
      'acme.example.com',
      '*--acme-srv.example.com',
    ]);
    // The scripts its bindings reach, which the profile maps to deployments.
    expect(read.scripts.sort()).toEqual([
      'gitspace-sandbox-acme',
      'other-script',
    ]);
  });

  test('a registry image is kept as it is', () => {
    const dir = project({
      containers: [
        {
          class_name: 'Box',
          image: 'registry.example.com/box@sha256:' + 'a'.repeat(64),
        },
      ],
    });
    expect(readWranglerProject(dir).containers.Box?.image).toBe(
      'registry.example.com/box@sha256:' + 'a'.repeat(64),
    );
  });

  const refusals: [string, Record<string, unknown>, RegExp][] = [
    [
      'an unknown key',
      { kv_namespaces: [{ binding: 'KV', id: 'x' }] },
      /does not deploy kv_namespaces/,
    ],
    ['a project to bundle', { no_bundle: false }, /no_bundle: true/],
    ['workers_dev', { workers_dev: true }, /workers_dev must be false/],
    [
      'a route with a path',
      {
        routes: [
          { pattern: 'acme.example.com/api/*', zone_name: 'example.com' },
        ],
      },
      /not host\/\*/,
    ],
    [
      'a custom domain with a path',
      { routes: [{ pattern: 'acme.example.com/x', custom_domain: true }] },
      /a custom domain is a hostname/,
    ],
    [
      'a module type Cell does not load',
      {
        rules: [
          { type: 'PythonModule', globs: ['**/*.mjs'], fallthrough: false },
        ],
      },
      /does not load PythonModule/,
    ],
  ];
  for (const [what, config, message] of refusals)
    test(`refuses ${what}, by name`, () => {
      const dir = project(config);
      expect(() => readWranglerProject(dir)).toThrow(WranglerProjectError);
      expect(() => readWranglerProject(dir)).toThrow(message);
    });

  test('refuses a directory with no wrangler file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrangler-project-'));
    made.push(dir);
    expect(() => readWranglerProject(dir)).toThrow(/no wrangler.jsonc/);
  });
});
