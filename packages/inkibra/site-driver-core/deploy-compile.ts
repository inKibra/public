import { gunzipSync, gzipSync } from 'node:zlib';
import type { SiteDriverConfig } from './config';

/**
 * Single compiled worker shape. Tenant-unaware Site Driver has exactly one
 * worker deployed on the zone, so the compile output collapses from a map of
 * worker kinds to a single `worker` block.
 */
export type SiteDriverCompiledWorkerRoute = {
  zoneName: string;
  pattern: string;
};

export type SiteDriverCompiledWorkerBindings = {
  r2Buckets: string[];
  kvNamespaces: string[];
  services: Record<string, string>;
  plainText: Record<string, string>;
};

export type SiteDriverCompiledWorkerSpec = {
  scriptName: string;
  routes: SiteDriverCompiledWorkerRoute[];
  bindings: SiteDriverCompiledWorkerBindings;
};

export type SiteDriverCompiledDeploySpec = {
  configVersion: string;
  normalizedConfig: SiteDriverConfig;
  worker: SiteDriverCompiledWorkerSpec;
};

export const SITE_DRIVER_CONFIG_BINDING_NAME = 'SITE_DRIVER_CONFIG_GZIP_BASE64';
export const MAX_CLOUDFLARE_TEXT_BINDING_BYTES = 5_120;
const SITE_DRIVER_CONFIG_BINDING_VERSION = 'v1:';

export function encodeSiteDriverConfigBinding(configJson: string): string {
  return `${SITE_DRIVER_CONFIG_BINDING_VERSION}${gzipSync(configJson, {
    level: 9,
  }).toBase64()}`;
}

export function decodeSiteDriverConfigBinding(encoded: string): string {
  if (!encoded.startsWith(SITE_DRIVER_CONFIG_BINDING_VERSION)) {
    throw new Error('Unsupported Site Driver config binding version');
  }
  const base64 = encoded.slice(SITE_DRIVER_CONFIG_BINDING_VERSION.length);
  if (
    base64.length === 0 ||
    base64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)
  ) {
    throw new Error('Invalid Site Driver config binding base64');
  }
  return new TextDecoder().decode(gunzipSync(Uint8Array.fromBase64(base64)));
}

export function compileSiteDriverDeploySpec(
  config: SiteDriverConfig,
): SiteDriverCompiledDeploySpec {
  const configJson = stableStringify(config);
  const normalizedConfig = JSON.parse(configJson) as SiteDriverConfig;

  const r2Buckets = new Set<string>();
  if (normalizedConfig.bindings.siteAssetBucket) {
    r2Buckets.add(normalizedConfig.bindings.siteAssetBucket);
  }
  if (normalizedConfig.bindings.renderedArtifactBucket) {
    r2Buckets.add(normalizedConfig.bindings.renderedArtifactBucket);
  }
  for (const bucketBinding of Object.values(
    normalizedConfig.bindings.blobBucketMap ?? {},
  )) {
    r2Buckets.add(bucketBinding);
  }

  const kvNamespaces = new Set<string>();
  if (normalizedConfig.bindings.discoveryKv) {
    kvNamespaces.add(normalizedConfig.bindings.discoveryKv);
  }

  const services: Record<string, string> = {};
  for (const { binding, service } of Object.values(
    normalizedConfig.originServices ?? {},
  )) {
    const existingService = services[binding];
    if (existingService && existingService !== service) {
      throw new Error(
        `Site Driver origin service binding ${binding} maps to both ${existingService} and ${service}`,
      );
    }
    services[binding] = service;
  }

  const routes = normalizedConfig.routes
    .map((route) => ({
      zoneName: route.zoneName,
      pattern: `${route.hostPattern}${route.pathPattern}`,
    }))
    .sort((left, right) => left.pattern.localeCompare(right.pattern));

  return {
    configVersion: normalizedConfig.configVersion,
    normalizedConfig,
    worker: {
      scriptName: normalizedConfig.scriptName,
      routes,
      bindings: {
        r2Buckets: Array.from(r2Buckets).sort(),
        kvNamespaces: Array.from(kvNamespaces).sort(),
        services: sortRecord(services),
        plainText: assertCloudflareTextBindingSizes(
          sortRecord({
            [SITE_DRIVER_CONFIG_BINDING_NAME]:
              encodeSiteDriverConfigBinding(configJson),
          }),
        ),
      },
    },
  };
}

export function assertCloudflareTextBindingSizes(
  bindings: Record<string, string>,
): Record<string, string> {
  for (const [name, value] of Object.entries(bindings)) {
    const size = Buffer.byteLength(value, 'utf8');
    if (size > MAX_CLOUDFLARE_TEXT_BINDING_BYTES) {
      throw new Error(
        `${name} is ${size} bytes; Cloudflare text binding limit is ${MAX_CLOUDFLARE_TEXT_BINDING_BYTES} bytes`,
      );
    }
  }
  return bindings;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortUnknown(value));
}

function sortUnknown(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortUnknown);
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return sortRecord(
      Object.fromEntries(
        Object.entries(record).map(([key, entryValue]) => [
          key,
          sortUnknown(entryValue),
        ]),
      ),
    );
  }

  return value;
}

function sortRecord<TValue>(
  record: Record<string, TValue>,
): Record<string, TValue> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => left.localeCompare(right)),
  );
}
