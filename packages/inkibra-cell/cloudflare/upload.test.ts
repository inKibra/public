import { expect, test } from 'bun:test';
import { DurableObject } from './workers';
import { resources } from '../cell/index';
import { workerFromUpload } from './upload';

class Room extends DurableObject {}

test('an upload grants its stores to the app process, and its mapped services to its objects', () => {
  workerFromUpload(
    { default: { fetch: () => new Response('ok') }, Room },
    {
      main_module: 'worker.js',
      bindings: [
        { type: 'r2_bucket', name: 'BLOBS', bucket_name: 'blobs' },
        { type: 'service', name: 'PLATFORM', service: 'platform' },
        {
          type: 'durable_object_namespace',
          name: 'ACCOUNTS',
          class_name: 'Account',
          script_name: 'accounts',
        },
        { type: 'durable_object_namespace', name: 'ROOM', class_name: 'Room' },
      ],
    } as never,
    {
      r2: {
        endpoint: 'http://127.0.0.1:9000',
        accessKeyId: 'R2_KEY',
        secretAccessKey: 'R2_SECRET',
        region: 'auto',
      },
      services: {
        platform: 'gitspace-platform',
        accounts: 'gitspace-accounts',
      },
    } as never,
  );
  const declared = resources();
  // The Worker's own handlers use env.BLOBS: the app process is granted its store.
  expect(declared.app?.objectStores).toContain('r2-blobs');
  // An object it hosts calls env.PLATFORM and env.ACCOUNTS: its namespace grants both services.
  const objects = declared.namespaces.get('objects')!;
  const policy = objects.resolve({ name: 'test', vars: {} } as never);
  expect(policy.services).toEqual(
    expect.arrayContaining(['gitspace-platform', 'gitspace-accounts']),
  );
  expect(policy.objectStores).toContain('r2-blobs');
});
