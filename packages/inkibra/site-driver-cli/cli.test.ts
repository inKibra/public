import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { SiteDriverConfig } from '@inkibra/site-driver-core';
import {
  MAX_CLOUDFLARE_TEXT_BINDING_BYTES,
  SITE_DRIVER_CONFIG_BINDING_NAME,
} from '@inkibra/site-driver-core/deploy-compile';
import { runSiteDriverCli } from './cli';

const testDirs: string[] = [];
const originalCloudflareApiToken = process.env.CLOUDFLARE_API_TOKEN;

afterEach(() => {
  for (const dir of testDirs.splice(0, testDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
  if (originalCloudflareApiToken === undefined) {
    delete process.env.CLOUDFLARE_API_TOKEN;
  } else {
    process.env.CLOUDFLARE_API_TOKEN = originalCloudflareApiToken;
  }
});

const sampleFlatConfig: SiteDriverConfig = {
  configVersion: 'config-456',
  scriptName: 'site-driver-main',
  routes: [
    {
      zoneName: 'example.com',
      hostPattern: '*',
      pathPattern: '/dist/*',
      handler: 'siteAssets',
    },
    {
      zoneName: 'example.com',
      hostPattern: '*',
      pathPattern: '/*',
      handler: 'router',
    },
  ],
  origin: 'https://origin.example.com',
  originServices: {
    'example.com': {
      binding: 'EXAMPLE_ORIGIN',
      service: 'example-site',
    },
  },
  bindings: {
    discoveryKv: 'SITE_DRIVER_DISCOVERY',
    siteAssetBucket: 'SITE_ASSET_BUCKET',
    renderedArtifactBucket: 'SITE_ASSET_BUCKET',
  },
};

const minimalApplyConfig: SiteDriverConfig = {
  configVersion: 'config-minimal-apply',
  scriptName: 'site-driver-main',
  routes: [
    {
      zoneName: 'example.com',
      hostPattern: '*',
      pathPattern: '/*',
      handler: 'router',
    },
  ],
  origin: 'https://origin.example.com',
  bindings: {},
};

describe('site-driver cli', () => {
  test('deploy compile emits machine-readable JSON from config file', async () => {
    const configFile = writeConfigFile(sampleFlatConfig);

    const stdout: string[] = [];
    await runSiteDriverCli(
      ['deploy', 'compile', '--config-file', configFile, '--json'],
      createIo(stdout),
    );

    const compiled = JSON.parse(stdout.join(''));
    expect(compiled.configVersion).toBe('config-456');
    expect(compiled.worker.scriptName).toBe('site-driver-main');
    expect(
      compiled.worker.routes.map((route: { pattern: string }) => route.pattern),
    ).toEqual(['*/*', '*/dist/*']);
  });

  test('deploy dry-run prints a human summary from stdin', async () => {
    const stdout: string[] = [];
    await runSiteDriverCli(['deploy', 'dry-run', '--stdin'], createIo(stdout), {
      readStdin: async () =>
        JSON.stringify({
          config: {
            configVersion: 'config-789',
            scriptName: 'site-driver-cdn',
            routes: [
              {
                zoneName: 'example.com',
                hostPattern: 'cdn.example.com',
                pathPattern: '/*',
                handler: 'cdn',
              },
            ],
            origin: 'https://origin.example.com',
            bindings: { blobBucketMap: { media: 'MEDIA_BUCKET' } },
          } satisfies SiteDriverConfig,
        }),
    });

    const output = stdout.join('');
    expect(output).toContain('Site Driver config version: config-789');
    expect(output).toContain('Worker: site-driver-cdn');
    expect(output).toContain('cdn.example.com/*');
    expect(output).toContain('Compiled deployment JSON:');
  });

  test('deploy apply reads stdin envelope, ensures managed kv, deploys worker, and sets secrets', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'token-abc';
    const stdout: string[] = [];
    const commandCalls: Array<{
      command: string;
      args: string[];
      stdin?: string;
    }> = [];
    let deployedWranglerToml = '';
    const fetchCalls: Array<{ url: string; method: string; body?: string }> =
      [];

    await runSiteDriverCli(
      ['deploy', 'apply', '--stdin', '--json'],
      createIo(stdout),
      {
        readStdin: async () =>
          JSON.stringify({
            config: sampleFlatConfig,
            applyContext: {
              accountId: 'account-123',
              r2Buckets: {
                SITE_ASSET_BUCKET: 'zerbly-site-assets-dev',
              },
              kvNamespaces: {
                SITE_DRIVER_DISCOVERY: {
                  title: 'zerbly-site-driver-discovery-dev',
                  managed: true,
                },
              },
              vars: {
                CDN_SIGNATURE_ISSUER: 'issuer',
              },
              secrets: {
                CDN_SIGNATURE_SECRET: 'secret-value',
              },
            },
          }),
        applyDeps: {
          fetchFn: async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? init.body : undefined;
            fetchCalls.push({ url, method, body });
            if (method === 'GET') {
              return new Response(
                JSON.stringify({
                  success: true,
                  result: [],
                  result_info: { page: 1, total_pages: 1 },
                }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({
                success: true,
                result: {
                  id: 'kv-123',
                  title: 'zerbly-site-driver-discovery-dev',
                },
              }),
              { status: 200 },
            );
          },
          runCommand: async (command, args, options) => {
            commandCalls.push({ command, args, stdin: options?.stdin });
            if (args[1] === 'deploy' && args[3]) {
              deployedWranglerToml = readFileSync(args[3], 'utf8');
            }
          },
        },
      },
    );

    expect(fetchCalls).toEqual([
      {
        url: 'https://api.cloudflare.com/client/v4/accounts/account-123/storage/kv/namespaces?page=1&per_page=100',
        method: 'GET',
        body: undefined,
      },
      {
        url: 'https://api.cloudflare.com/client/v4/accounts/account-123/storage/kv/namespaces',
        method: 'POST',
        body: JSON.stringify({ title: 'zerbly-site-driver-discovery-dev' }),
      },
      {
        url: 'https://api.cloudflare.com/client/v4/zones?name=example.com',
        method: 'GET',
        body: undefined,
      },
    ]);
    expect(commandCalls).toHaveLength(2);
    expect(commandCalls[0]).toMatchObject({
      command: 'bunx',
      args: ['wrangler@latest', 'deploy', '--config', expect.any(String)],
    });
    expect(commandCalls[1]).toMatchObject({
      command: 'bunx',
      args: [
        'wrangler@latest',
        'secret',
        'put',
        'CDN_SIGNATURE_SECRET',
        '--config',
        expect.any(String),
        '--name',
        'site-driver-main',
      ],
      stdin: 'secret-value',
    });
    expect(deployedWranglerToml).toContain(
      '[[services]]\nbinding = "EXAMPLE_ORIGIN"\nservice = "example-site"',
    );

    const result = JSON.parse(stdout.join(''));
    expect(result.configVersion).toBe('config-456');
    expect(result.worker).toMatchObject({
      scriptName: 'site-driver-main',
      routes: ['*/*', '*/dist/*'],
      r2Bindings: {
        SITE_ASSET_BUCKET: 'zerbly-site-assets-dev',
      },
      serviceBindings: {
        EXAMPLE_ORIGIN: 'example-site',
      },
      kvBindings: {
        SITE_DRIVER_DISCOVERY: {
          bindingName: 'SITE_DRIVER_DISCOVERY',
          id: 'kv-123',
          title: 'zerbly-site-driver-discovery-dev',
        },
      },
      secretNames: ['CDN_SIGNATURE_SECRET'],
    });
  });
  test('deploy apply stages the built worker and points Wrangler at that artifact, rejecting diagnostic output before Wrangler', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'token-abc';
    const stdout: string[] = [];
    let configPath: string | undefined;

    await runSiteDriverCli(
      ['deploy', 'apply', '--stdin', '--json'],
      createIo(stdout),
      {
        readStdin: async () =>
          JSON.stringify({
            config: minimalApplyConfig,
            applyContext: {
              accountId: 'account-123',
              keepStage: true,
            },
          }),
        applyDeps: {
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                success: true,
                result: [{ id: 'zone-example', name: 'example.com' }],
              }),
              { status: 200 },
            ),
          runCommand: async (_command, args) => {
            configPath = args[args.indexOf('--config') + 1];
          },
        },
      },
    );

    if (configPath === undefined) {
      throw new Error('deploy did not provide a Wrangler config path');
    }
    const stageDir = dirname(configPath);
    testDirs.push(stageDir);
    const wranglerToml = readFileSync(configPath, 'utf8');
    const mainValue = wranglerToml.match(/^main = "([^"]+)"/m)?.[1];
    if (mainValue === undefined) {
      throw new Error('staged Wrangler config has no main');
    }
    const mainPath = mainValue;
    expect(relative(stageDir, mainPath).startsWith('..')).toBe(false);
    expect(readFileSync(mainPath, 'utf8')).not.toContain(
      'typia.createValidate(',
    );

    const commandCalls: string[] = [];
    await expect(
      runSiteDriverCli(['deploy', 'apply', '--stdin', '--json'], createIo([]), {
        readStdin: async () =>
          JSON.stringify({
            config: minimalApplyConfig,
            applyContext: { accountId: 'account-123' },
          }),
        applyDeps: {
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                success: true,
                result: [{ id: 'zone-example', name: 'example.com' }],
              }),
              { status: 200 },
            ),
          buildWorkerTargetFn: async () => ({
            success: true,
            outputs: [],
            logs: [
              {
                name: 'BuildMessage',
                position: null,
                message: 'synthetic build diagnostic',
                level: 'error',
              },
            ],
          }),
          runCommand: async (command) => {
            commandCalls.push(command);
          },
        },
      }),
    ).rejects.toThrow(/synthetic build diagnostic/);
    expect(commandCalls).toEqual([]);
  }, 60000);

  test('deploy apply rejects apply-context vars that override compiled config binding before runCommand', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'token-abc';
    const stdout: string[] = [];
    const commandCalls: Array<{ command: string; args: string[] }> = [];

    await expect(
      runSiteDriverCli(
        ['deploy', 'apply', '--stdin', '--json'],
        createIo(stdout),
        {
          readStdin: async () =>
            JSON.stringify({
              config: minimalApplyConfig,
              applyContext: {
                accountId: 'account-123',
                vars: {
                  [SITE_DRIVER_CONFIG_BINDING_NAME]: 'not-the-compiled-config',
                },
              },
            }),
          applyDeps: {
            fetchFn: async () =>
              new Response(JSON.stringify({ success: true, result: [] }), {
                status: 200,
              }),
            runCommand: async (command, args) => {
              commandCalls.push({ command, args });
            },
          },
        },
      ),
    ).rejects.toThrow(
      new RegExp(
        `(${SITE_DRIVER_CONFIG_BINDING_NAME}.*(collid|override|reserved|compiled)|` +
          `(collid|override|reserved|compiled).*${SITE_DRIVER_CONFIG_BINDING_NAME})`,
        'i',
      ),
    );
    expect(commandCalls).toEqual([]);
  });

  test('deploy apply rejects final vars over the Cloudflare text binding limit before runCommand', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'token-abc';
    const stdout: string[] = [];
    const commandCalls: Array<{ command: string; args: string[] }> = [];
    const oversizedValue = 'x'.repeat(MAX_CLOUDFLARE_TEXT_BINDING_BYTES + 1);

    await expect(
      runSiteDriverCli(
        ['deploy', 'apply', '--stdin', '--json'],
        createIo(stdout),
        {
          readStdin: async () =>
            JSON.stringify({
              config: minimalApplyConfig,
              applyContext: {
                accountId: 'account-123',
                vars: {
                  OVERSIZED_DEPLOY_VAR: oversizedValue,
                },
              },
            }),
          applyDeps: {
            fetchFn: async () =>
              new Response(JSON.stringify({ success: true, result: [] }), {
                status: 200,
              }),
            runCommand: async (command, args) => {
              commandCalls.push({ command, args });
            },
          },
        },
      ),
    ).rejects.toThrow(
      new RegExp(
        `OVERSIZED_DEPLOY_VAR.*${MAX_CLOUDFLARE_TEXT_BINDING_BYTES}`,
        'i',
      ),
    );
    expect(commandCalls).toEqual([]);
  });

  test('deploy apply takes over matching foreign-owned routes before deploying worker', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'token-abc';
    const stdout: string[] = [];
    const operations: Array<
      | { type: 'fetch'; url: string; method: string }
      | { type: 'command'; command: string; args: string[]; stdin?: string }
    > = [];
    const zoneRoutesUrl =
      'https://api.cloudflare.com/client/v4/zones/zone-example/workers/routes';

    await runSiteDriverCli(
      ['deploy', 'apply', '--stdin', '--json'],
      createIo(stdout),
      {
        readStdin: async () =>
          JSON.stringify({
            config: sampleFlatConfig,
            applyContext: {
              accountId: 'account-123',
              r2Buckets: {
                SITE_ASSET_BUCKET: 'zerbly-site-assets-dev',
              },
              kvNamespaces: {
                SITE_DRIVER_DISCOVERY: {
                  id: 'kv-existing',
                  title: 'zerbly-site-driver-discovery-dev',
                },
              },
            },
          }),
        applyDeps: {
          fetchFn: async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            operations.push({ type: 'fetch', url, method });

            if (
              method === 'GET' &&
              url ===
                'https://api.cloudflare.com/client/v4/zones?name=example.com'
            ) {
              return new Response(
                JSON.stringify({
                  success: true,
                  result: [{ id: 'zone-example', name: 'example.com' }],
                }),
                { status: 200 },
              );
            }
            if (method === 'GET' && url === zoneRoutesUrl) {
              return new Response(
                JSON.stringify({
                  success: true,
                  result: [
                    {
                      id: 'route-foreign-match',
                      pattern: '*/*',
                      script: 'legacy-router',
                    },
                    {
                      id: 'route-owned-match',
                      pattern: '*/dist/*',
                      script: 'site-driver-main',
                    },
                    {
                      id: 'route-foreign-nonmatch',
                      pattern: 'api.example.com/*',
                      script: 'legacy-router',
                    },
                  ],
                }),
                { status: 200 },
              );
            }
            if (method === 'DELETE') {
              return new Response(
                JSON.stringify({ success: true, result: null }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({
                success: false,
                result: null,
                errors: [{ message: `unexpected ${method} ${url}` }],
              }),
              { status: 400 },
            );
          },
          runCommand: async (command, args, options) => {
            operations.push({
              type: 'command',
              command,
              args,
              stdin: options?.stdin,
            });
          },
        },
      },
    );

    expect(operations).toEqual([
      {
        type: 'fetch',
        url: 'https://api.cloudflare.com/client/v4/zones?name=example.com',
        method: 'GET',
      },
      {
        type: 'fetch',
        url: zoneRoutesUrl,
        method: 'GET',
      },
      {
        type: 'fetch',
        url: `${zoneRoutesUrl}/route-foreign-match`,
        method: 'DELETE',
      },
      {
        type: 'command',
        command: 'bunx',
        args: ['wrangler@latest', 'deploy', '--config', expect.any(String)],
        stdin: undefined,
      },
    ]);
  });

  test('deploy destroy deletes worker + managed kv namespace', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'token-abc';
    const stdout: string[] = [];
    const fetchCalls: Array<{ url: string; method: string }> = [];

    await runSiteDriverCli(
      ['deploy', 'destroy', '--stdin', '--json'],
      createIo(stdout),
      {
        readStdin: async () =>
          JSON.stringify({
            config: sampleFlatConfig,
            applyContext: {
              accountId: 'account-123',
              r2Buckets: {
                SITE_ASSET_BUCKET: 'zerbly-site-assets-dev',
              },
              kvNamespaces: {
                SITE_DRIVER_DISCOVERY: {
                  title: 'zerbly-site-driver-discovery-dev',
                  managed: true,
                },
              },
            },
          }),
        applyDeps: {
          fetchFn: async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            fetchCalls.push({ url, method });
            if (method === 'DELETE' && url.includes('/workers/scripts/')) {
              return new Response(
                JSON.stringify({ success: true, result: null }),
                {
                  status: 200,
                },
              );
            }
            if (method === 'GET' && url.includes('/storage/kv/namespaces')) {
              return new Response(
                JSON.stringify({
                  success: true,
                  result: [
                    {
                      id: 'kv-to-delete',
                      title: 'zerbly-site-driver-discovery-dev',
                    },
                  ],
                  result_info: { page: 1, total_pages: 1 },
                }),
                { status: 200 },
              );
            }
            if (
              method === 'DELETE' &&
              url.includes('/storage/kv/namespaces/kv-to-delete')
            ) {
              return new Response(
                JSON.stringify({ success: true, result: null }),
                {
                  status: 200,
                },
              );
            }
            return new Response(
              JSON.stringify({
                success: false,
                errors: [{ message: 'unexpected' }],
              }),
              {
                status: 400,
              },
            );
          },
        },
      },
    );

    const workerDelete = fetchCalls.find(
      (call) =>
        call.method === 'DELETE' &&
        call.url.includes('/workers/scripts/site-driver-main'),
    );
    const kvDelete = fetchCalls.find(
      (call) =>
        call.method === 'DELETE' &&
        call.url.includes('/storage/kv/namespaces/kv-to-delete'),
    );
    expect(workerDelete).toBeDefined();
    expect(kvDelete).toBeDefined();

    const result = JSON.parse(stdout.join(''));
    expect(result).toMatchObject({
      configVersion: 'config-456',
      scriptName: 'site-driver-main',
      deletedWorker: true,
      deletedKvNamespaces: [
        {
          bindingName: 'SITE_DRIVER_DISCOVERY',
          id: 'kv-to-delete',
          title: 'zerbly-site-driver-discovery-dev',
        },
      ],
    });
  });

  test('deploy destroy tolerates 404 on already-deleted worker', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'token-abc';
    const stdout: string[] = [];

    await runSiteDriverCli(
      ['deploy', 'destroy', '--stdin', '--json'],
      createIo(stdout),
      {
        readStdin: async () =>
          JSON.stringify({
            config: sampleFlatConfig,
            applyContext: {
              accountId: 'account-123',
              // No kv binding managed flag — skip kv destroy entirely.
              kvNamespaces: {
                SITE_DRIVER_DISCOVERY: {
                  title: 'zerbly-site-driver-discovery-dev',
                },
              },
            },
          }),
        applyDeps: {
          fetchFn: async () =>
            new Response(JSON.stringify({ success: false, errors: [] }), {
              status: 404,
            }),
        },
      },
    );

    const result = JSON.parse(stdout.join(''));
    expect(result).toMatchObject({
      deletedWorker: false,
      deletedKvNamespaces: [],
    });
  });
});

function createIo(stdout: string[]) {
  return {
    stdout(message: string) {
      stdout.push(message);
    },
    stderr() {},
  };
}

function writeConfigFile(config: unknown): string {
  const dir = join(
    tmpdir(),
    `site-driver-cli-test-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  testDirs.push(dir);

  const configFile = join(dir, 'site-driver.config.json');
  writeFileSync(configFile, JSON.stringify(config, null, 2), 'utf8');
  return configFile;
}
