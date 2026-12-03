// The Artifacts conformance Worker (artifacts/conformance/worker.ts, the
// same module deployed to Cloudflare) as a Cell deployment: its
// `env.ARTIFACTS` is a namespace of this deployment, its repositories cells
// with git containers, its packs in the `artifacts` object store.
//
// Defined at build (drills/artifacts.ts): the git remote's origin, the
// object store's endpoint, bucket and host, the endpoint as the containers
// reach it, and the agent's Dockerfile.

import { namespace, objectStore, secret } from '../../../../cell/index';
import { worker } from '../../../worker';
import module from '../../../../artifacts/conformance/worker';

declare const __ARTIFACTS_ORIGIN__: string;
declare const __PACKS_ENDPOINT__: string;
declare const __PACKS_BUCKET__: string;
declare const __PACKS_HOST__: string;
declare const __PACKS_CONTAINER_ENDPOINT__: string;
declare const __AGENT_DOCKERFILE__: string;
declare const __PACKS_REGION__: string;
declare const __PACKS_MODE__: 'presigned' | 'attached';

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
  secrets: ['CONFORMANCE_SECRET'],
  bindings: {
    ARTIFACTS: {
      $binding: 'artifacts',
      namespace: 'cell-conf',
      origin: __ARTIFACTS_ORIGIN__,
      objectStore: 'artifacts',
      containerEndpoint: __PACKS_CONTAINER_ENDPOINT__,
      packs: __PACKS_MODE__,
    },
  },
  artifacts: {
    image: __AGENT_DOCKERFILE__,
    instanceType: 'basic',
    namespace: repos,
    index: { namespace: repos },
  },
});
