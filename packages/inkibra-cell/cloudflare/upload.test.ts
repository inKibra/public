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

test('AI, mail and stores reach the node by name: no binding carries a setting or a credential, and no process is given one', () => {
  workerFromUpload(
    { default: { fetch: () => new Response('ok') } },
    {
      main_module: 'worker.js',
      bindings: [
        { type: 'ai', name: 'AI' },
        {
          type: 'send_email',
          name: 'EMAIL',
          allowed_sender_addresses: ['noreply@example.com'],
        },
        { type: 'send_email', name: 'ALERTS' },
        { type: 'r2_bucket', name: 'BLOBS', bucket_name: 'blobs' },
        { type: 'secret_text', name: 'OWN_SECRET', text: 'the Worker’s own' },
      ],
    } as never,
    {
      // A gs:// store: the node's identity, no keys at all.
      r2: { endpoint: 'gs://' },
      sendEmail: { ALERTS: 'ops' },
    },
  );
  const bindings = (
    globalThis as Record<symbol, Record<string, unknown> | undefined>
  )[Symbol.for('inkibra-cell.cloudflare.bindings')];
  expect(bindings?.AI).toEqual({ $binding: 'ai' });
  expect(bindings?.EMAIL).toEqual({
    $binding: 'send-email',
    allowed_sender_addresses: ['noreply@example.com'],
  });
  expect(bindings?.ALERTS).toEqual({ $binding: 'send-email', provider: 'ops' });
  expect(bindings?.BLOBS).toEqual({ $binding: 'r2', objectStore: 'r2-blobs' });
  // Only the Worker's own secret is the processes': nothing of the fleet's.
  const objects = resources().namespaces.get('objects')!;
  expect(objects.resolve({ name: 'test', vars: {} } as never).secrets).toEqual([
    'OWN_SECRET',
  ]);
  const store = resources().objectStores.get('r2-blobs')!;
  expect(store.settings).toEqual({ endpoint: 'gs://', bucket: 'blobs' });
});

test('a profile that carries AI or credentials for the processes is refused', () => {
  for (const extra of [{ ai: { providers: {} } }, { secrets: ['KEY'] }])
    expect(() =>
      workerFromUpload(
        { default: { fetch: () => new Response('ok') } },
        { main_module: 'worker.js', bindings: [] } as never,
        extra as never,
      ),
    ).toThrow(/profile\.(ai|secrets)/);
});
