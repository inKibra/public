// The GitSpace Artifacts probe (artifacts-probe.ts) as a Cell deployment:
// `env.ARTIFACTS` is a namespace of this deployment, as in the conformance
// fixture (cloudflare/__tests__/fixtures/artifacts/conformance.cell.ts).

import { namespace, objectStore, secret } from '../../../cell/index';
import { worker } from '../../../cloudflare/worker';
import module from './artifacts-probe';

declare const __ARTIFACTS_ORIGIN__: string;
declare const __PACKS_ENDPOINT__: string;
declare const __PACKS_BUCKET__: string;
declare const __PACKS_HOST__: string;
declare const __PACKS_REGION__: string;
declare const __AGENT_DOCKERFILE__: string;

objectStore('artifacts', {
  endpoint: __PACKS_ENDPOINT__,
  bucket: __PACKS_BUCKET__,
  region: __PACKS_REGION__,
  accessKeyId: secret('PACKS_KEY'),
  secretAccessKey: secret('PACKS_SECRET'),
});

const repos = namespace('repos', {
  outbound: { hosts: [__PACKS_HOST__] },
  callers: ['ingress', 'app', 'namespace:repos'],
  objectStores: ['artifacts'],
  limits: { inFlight: 32 },
});

worker(module as never, {
  bindings: {
    ARTIFACTS: {
      $binding: 'artifacts',
      namespace: 'gitspace',
      origin: __ARTIFACTS_ORIGIN__,
      objectStore: 'artifacts',
      containerEndpoint: __PACKS_ENDPOINT__,
    },
  },
  artifacts: {
    image: __AGENT_DOCKERFILE__,
    instanceType: 'basic',
    namespace: repos,
    index: { namespace: repos },
  },
});
