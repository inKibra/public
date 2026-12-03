// `bun platform/server.ts --config FILE`: the org service on a port.
//
// The config file (JSON; secrets are files, never inline):
//   { "listen": 7300, "fleet": "dev",
//     "store": { "endpoint": "…", "bucket": "…", "region": "us-east-1", "accessKeyIdFile": "…", "secretAccessKeyFile": "…" },
//     "tokenFile": "…", "profile": { … }, "profileSecretsFile": "…json",
//     "hostnameDomain": "accounts.example.dev", "probeUrl": "http://127.0.0.1:7100", "healthPath": "/healthz",
//     "cellsPrefix": "fleets/dev/" }   (where the nodes read container images; that is the default)

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fleetCellsPrefix } from '../cli/containers';
import { bucketStore } from '../cli/store';
import type { UploadProfile } from '../cloudflare/upload';
import { OrgService } from './service';

type Config = {
  listen: number;
  fleet: string;
  store: {
    endpoint: string;
    bucket: string;
    region?: string;
    accessKeyIdFile: string;
    secretAccessKeyFile: string;
  };
  tokenFile: string;
  profile: UploadProfile;
  profileSecretsFile?: string;
  hostnameDomain?: string;
  probeUrl?: string;
  healthPath?: string;
  /** Where the fleet's nodes keep their cells in the bucket, and read container images (default `fleets/<fleet>/`, as gcp/ and aws/startup.sh run them). */
  cellsPrefix?: string;
};

const read = (path: string) => readFileSync(path, 'utf8').trim();

export function startOrgService(config: Config) {
  const store = bucketStore({
    endpoint: config.store.endpoint,
    bucket: config.store.bucket,
    region: config.store.region ?? 'us-east-1',
    accessKeyId: read(config.store.accessKeyIdFile),
    secretAccessKey: read(config.store.secretAccessKeyFile),
  });
  const service = new OrgService({
    store,
    fleet: config.fleet,
    token: read(config.tokenFile),
    profile: config.profile,
    ...(config.profileSecretsFile === undefined
      ? {}
      : {
          profileSecrets: JSON.parse(read(config.profileSecretsFile)) as Record<
            string,
            string
          >,
        }),
    ...(config.hostnameDomain === undefined
      ? {}
      : {
          hostname: (_namespace: string, script: string) =>
            `${script}.${config.hostnameDomain}`,
        }),
    ...(config.probeUrl === undefined ? {} : { probeUrl: config.probeUrl }),
    ...(config.healthPath === undefined
      ? {}
      : { healthPath: config.healthPath }),
    images: {
      store,
      prefix: config.cellsPrefix ?? fleetCellsPrefix(config.fleet),
    },
  });
  return Bun.serve({
    port: config.listen,
    maxRequestBodySize: 256 * 1024 * 1024,
    idleTimeout: 255,
    fetch: (request) => service.handle(request),
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  if (values.config === undefined)
    throw new Error('usage: bun platform/server.ts --config FILE');
  const server = startOrgService(JSON.parse(read(values.config)) as Config);
  console.log(`org service on ${server.url}`);
}
