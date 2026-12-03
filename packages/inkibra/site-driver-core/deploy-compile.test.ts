import { describe, expect, test } from 'bun:test';
import { parseSiteDriverConfig, type SiteDriverConfig } from './config';
import {
  compileSiteDriverDeploySpec,
  decodeSiteDriverConfigBinding,
  MAX_CLOUDFLARE_TEXT_BINDING_BYTES,
  SITE_DRIVER_CONFIG_BINDING_NAME,
} from './deploy-compile';

const CONFIG_BINDING_VERSION_PREFIX = 'v1:';

function createBaseConfig(
  overrides: Partial<SiteDriverConfig> = {},
): SiteDriverConfig {
  return {
    configVersion: 'config-123',
    scriptName: 'site-driver',
    routes: [
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/*',
        handler: 'router',
      },
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/dist/*',
        handler: 'siteAssets',
      },
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/media/*',
        handler: 'cdn',
      },
    ],
    excludeHostnames: ['origin.example.com'],
    origin: 'https://origin.example.com',
    bindings: {
      discoveryKv: 'SITE_DRIVER_DISCOVERY',
      renderedArtifactBucket: 'SITE_ASSET_BUCKET',
      siteAssetBucket: 'SITE_ASSET_BUCKET',
      blobBucketMap: { media: 'BLOB_BUCKET' },
    },
    ...overrides,
  };
}

function getConfigBinding(config: SiteDriverConfig): string {
  const compiled = compileSiteDriverDeploySpec(config);
  const configBinding =
    compiled.worker.bindings.plainText[SITE_DRIVER_CONFIG_BINDING_NAME];
  if (!configBinding) {
    throw new Error(
      `Expected ${SITE_DRIVER_CONFIG_BINDING_NAME} plain text binding`,
    );
  }
  return configBinding;
}

function deterministicToken(index: number): string {
  let state = (index + 1) * 2_654_435_761;
  let token = '';
  for (let offset = 0; offset < 24; offset += 1) {
    state = (state ^ (state >>> 15)) * 2_246_822_519;
    const codePoint = 97 + Math.abs(state % 26);
    token += String.fromCharCode(codePoint);
  }
  return token;
}

describe('compileSiteDriverDeploySpec', () => {
  test('emits deterministic routes and compressed config binding from flat config', () => {
    const config = createBaseConfig();

    const compiled = compileSiteDriverDeploySpec(config);

    expect(compiled.configVersion).toBe('config-123');
    expect(compiled.worker.scriptName).toBe('site-driver');

    expect(compiled.worker.routes).toEqual([
      { zoneName: 'example.com', pattern: '*/*' },
      { zoneName: 'example.com', pattern: '*/dist/*' },
      { zoneName: 'example.com', pattern: '*/media/*' },
    ]);

    expect(compiled.worker.bindings.r2Buckets).toEqual([
      'BLOB_BUCKET',
      'SITE_ASSET_BUCKET',
    ]);
    expect(compiled.worker.bindings.kvNamespaces).toEqual([
      'SITE_DRIVER_DISCOVERY',
    ]);
    expect(compiled.worker.bindings.services).toEqual({});

    expect(Object.keys(compiled.worker.bindings.plainText)).toEqual([
      SITE_DRIVER_CONFIG_BINDING_NAME,
    ]);
    const configBinding =
      compiled.worker.bindings.plainText[SITE_DRIVER_CONFIG_BINDING_NAME];
    if (!configBinding) {
      throw new Error(
        `Expected ${SITE_DRIVER_CONFIG_BINDING_NAME} plain text binding`,
      );
    }
    expect(configBinding.startsWith(CONFIG_BINDING_VERSION_PREFIX)).toBe(true);
    expect(new TextEncoder().encode(configBinding).byteLength).toBeLessThan(
      MAX_CLOUDFLARE_TEXT_BINDING_BYTES,
    );
    expect(
      parseSiteDriverConfig(decodeSiteDriverConfigBinding(configBinding)),
    ).toEqual(compiled.normalizedConfig);
  });

  test('deduplicates hostname origin services by Worker binding', () => {
    const compiled = compileSiteDriverDeploySpec(
      createBaseConfig({
        originServices: {
          'example.com': {
            binding: 'EXAMPLE_ORIGIN',
            service: 'example-site',
          },
          'www.example.com': {
            binding: 'EXAMPLE_ORIGIN',
            service: 'example-site',
          },
        },
      }),
    );

    expect(compiled.worker.bindings.services).toEqual({
      EXAMPLE_ORIGIN: 'example-site',
    });
  });

  test('rejects one Worker binding mapped to different origin services', () => {
    expect(() =>
      compileSiteDriverDeploySpec(
        createBaseConfig({
          originServices: {
            'a.example.com': {
              binding: 'SHARED_ORIGIN',
              service: 'site-a',
            },
            'b.example.com': {
              binding: 'SHARED_ORIGIN',
              service: 'site-b',
            },
          },
        }),
      ),
    ).toThrow(
      'Site Driver origin service binding SHARED_ORIGIN maps to both site-a and site-b',
    );
  });

  test('rejects malformed host origin service config', () => {
    const config = createBaseConfig({
      originServices: {
        'example.com': {
          binding: '',
          service: 'example-site',
        },
      },
    });

    expect(() => parseSiteDriverConfig(JSON.stringify(config))).toThrow(
      'SiteDriverConfig.originServices.example.com requires binding and service',
    );
  });

  test('gzip+base64 binding is deterministic for equivalent config object key order', () => {
    const config = createBaseConfig({
      bindings: {
        discoveryKv: 'SITE_DRIVER_DISCOVERY',
        renderedArtifactBucket: 'SITE_ASSET_BUCKET',
        siteAssetBucket: 'SITE_ASSET_BUCKET',
        blobBucketMap: {
          media: 'BLOB_BUCKET',
          avatars: 'AVATAR_BUCKET',
        },
      },
    });
    const sameConfigWithDifferentKeyOrder: SiteDriverConfig = {
      bindings: {
        blobBucketMap: {
          avatars: 'AVATAR_BUCKET',
          media: 'BLOB_BUCKET',
        },
        siteAssetBucket: 'SITE_ASSET_BUCKET',
        renderedArtifactBucket: 'SITE_ASSET_BUCKET',
        discoveryKv: 'SITE_DRIVER_DISCOVERY',
      },
      origin: 'https://origin.example.com',
      excludeHostnames: ['origin.example.com'],
      routes: [
        {
          handler: 'router',
          pathPattern: '/*',
          hostPattern: '*',
          zoneName: 'example.com',
        },
        {
          handler: 'siteAssets',
          pathPattern: '/dist/*',
          hostPattern: '*',
          zoneName: 'example.com',
        },
        {
          handler: 'cdn',
          pathPattern: '/media/*',
          hostPattern: '*',
          zoneName: 'example.com',
        },
      ],
      scriptName: 'site-driver',
      configVersion: 'config-123',
    };

    expect(getConfigBinding(config)).toBe(
      getConfigBinding(sameConfigWithDifferentKeyOrder),
    );
  });

  test('rejects a stale deploy generation that still carries routeRules', () => {
    const config = createBaseConfig();
    const stale = JSON.stringify({
      ...config,
      routeRules: [{ pattern: '/api/*', routeClass: 'api-private' }],
    });
    expect(() => parseSiteDriverConfig(stale)).toThrow(
      /routeRules was removed/,
    );
  });

  test('rejects malformed compressed config binding base64 before gunzip', () => {
    expect(() => decodeSiteDriverConfigBinding('v1:%%%')).toThrow(
      /^Invalid Site Driver config binding base64$/,
    );
  });

  test('rejects compressed config bindings that exceed the Cloudflare text binding limit', () => {
    const oversizedConfig = createBaseConfig({
      configVersion: 'config-oversized-binding',
      excludeHostnames: Array.from(
        { length: 900 },
        (_, index) => `${index}-${deterministicToken(index)}.example.com`,
      ),
    });

    expect(() => compileSiteDriverDeploySpec(oversizedConfig)).toThrow(
      new RegExp(
        `${SITE_DRIVER_CONFIG_BINDING_NAME}.*${MAX_CLOUDFLARE_TEXT_BINDING_BYTES}`,
        'i',
      ),
    );
  });
});
