import { describe, expect, test } from 'bun:test';
import { type Manifest, validateManifest } from './manifest';

/** A release whose only declaration is its object stores, granted to `repos` cells and, if asked, the app. */
function release(
  objectStores: Manifest['objectStores'],
  app: string[] = [],
): Omit<Manifest, 'release'> {
  return {
    deployment: 'repos',
    environment: 'main',
    cells: { repo: { namespace: 'repos', onDeploy: [] } },
    namespaces: { repos: { objectStores: Object.keys(objectStores) } },
    services: {},
    databases: {},
    objectStores,
    config: {},
    app: { secrets: [], databases: [], objectStores: app },
    flags: {},
    settings: {},
  };
}

const s3 = {
  endpoint: { value: 'https://s3.us-east-1.amazonaws.com' },
  bucket: { value: 'packs' },
  region: 'us-east-1',
  accessKeyId: { secret: 'PACKS_KEY' },
  secretAccessKey: { secret: 'PACKS_SECRET' },
};
const gcs = {
  endpoint: { value: 'gs://' },
  bucket: { value: 'packs' },
  region: 'auto',
};

describe('object stores', () => {
  test('an S3 store with its keys, and a gs:// store without any, validate', () => {
    expect(validateManifest(release({ s3, gcs }))).toEqual([]);
  });

  test('an S3 store without its keys is refused', () => {
    expect(
      validateManifest(release({ s3: { ...s3, secretAccessKey: undefined } })),
    ).toEqual([
      'object store s3: an S3 endpoint needs accessKeyId and secretAccessKey (only a gs:// store goes without)',
    ]);
  });

  test('a gs:// store may be the app process’s too: the node holds its access', () => {
    expect(validateManifest(release({ gcs }, ['gcs']))).toEqual([]);
  });
});
