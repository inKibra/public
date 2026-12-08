// A binding that reaches a credentialed service carries no credential: AI,
// mail and object stores are the node's, which holds what they need. A
// binding that still carries a provider's settings or keys is refused,
// with where they belong, rather than run with them in the process.

import { expect, test } from 'bun:test';
import { CapabilityError } from '../cell/cell';
import { createBindings } from './bindings';

test('an ai binding is its name alone', () => {
  expect(() =>
    createBindings({
      AI: {
        $binding: 'ai',
        providers: {
          cloudflare: { kind: 'cloudflare', accountId: 'a', token: 'T' },
        },
      },
    }),
  ).toThrow(/AI: an ai binding is its name alone.*cell capabilities set/);
  const env = createBindings({ AI: { $binding: 'ai' } });
  expect(typeof (env.AI as { run?: unknown }).run).toBe('function');
});

test('a send_email binding names the fleet’s provider, never its settings', () => {
  for (const settings of [
    { provider: 'smtp', host: 'smtp.example.com', password: 'SMTP_PASSWORD' },
    { bridge: 'https://bridge.example.com', secret: 'BRIDGE_SECRET' },
    { provider: 'ses', region: 'us-east-1', accessKeyId: 'KEY' },
    { url: 'http://127.0.0.1:1/send' },
  ])
    expect(() =>
      createBindings({ EMAIL: { $binding: 'send-email', ...settings } }),
    ).toThrow(CapabilityError);
  const env = createBindings({
    EMAIL: {
      $binding: 'send-email',
      provider: 'staging',
      allowed_sender_addresses: ['noreply@example.com'],
    },
  });
  expect(typeof (env.EMAIL as { send?: unknown }).send).toBe('function');
});

test('a bucket is a declared store the node reaches: inline keys and Bun’s S3 client are refused', () => {
  const inline = {
    endpoint: 'https://s3.example.com',
    bucket: 'b',
    accessKeyId: 'AKID',
    secretAccessKey: 'secret',
  };
  expect(() =>
    createBindings({ FILES: { $binding: 'r2', ...inline } }),
  ).toThrow(/names a declared store/);
  expect(() =>
    createBindings({ FILES: { $binding: 's3', objectStore: 'files' } }),
  ).toThrow(/only the node holds them/);
});
