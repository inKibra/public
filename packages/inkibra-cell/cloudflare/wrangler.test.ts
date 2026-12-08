import { expect, test } from 'bun:test';
import { cellTypeOf, fromWrangler, WranglerError } from './wrangler';

class LiveVoiceSession {
  async fetch() {
    return new Response('session');
  }
}
class ConstructCell {
  async fetch() {
    return new Response('construct');
  }
}

// As a Worker's wrangler file has it (Cloudflare's names for other Workers).
const media = {
  name: 'web-dev-media',
  main: '../build/media.worker.js',
  compatibility_date: '2026-07-28',
  compatibility_flags: ['nodejs_compat'],
  observability: { enabled: true },
  durable_objects: {
    bindings: [
      {
        name: 'CONSTRUCT_CELL',
        class_name: 'ConstructCell',
        script_name: 'web-dev',
      },
      { name: 'LIVE_VOICE_SESSION', class_name: 'LiveVoiceSession' },
    ],
  },
  migrations: [{ tag: 'v1', new_sqlite_classes: ['LiveVoiceSession'] }],
};

test('a class is a cell type named for it', () => {
  expect(cellTypeOf('LiveVoiceSession')).toBe('live-voice-session');
  expect(cellTypeOf('ConstructCell')).toBe('construct');
  expect(cellTypeOf('WorkflowCell')).toBe('workflow');
});

test("the file's Durable Objects: the Worker's own classes are hosted here, another Worker's are reached on its deployment", () => {
  const options = {};
  const read = fromWrangler(media, {
    deployments: { CONSTRUCT_CELL: 'construct' },
    classes: { LiveVoiceSession: { class: LiveVoiceSession, options } },
  });
  expect(read.bindings).toEqual({
    CONSTRUCT_CELL: {
      $binding: 'durable-object-namespace',
      cell: 'construct',
      prefix: '',
      service: 'construct',
    },
    LIVE_VOICE_SESSION: {
      $binding: 'durable-object-namespace',
      cell: 'live-voice-session',
      prefix: '',
    },
  });
  expect(read.durableObjects).toEqual({
    'live-voice-session': { class: LiveVoiceSession, options },
  });
});

test('a request to an object may take as long as the deployment says, hosted here or on another deployment', () => {
  const read = fromWrangler(media, {
    deployments: { CONSTRUCT_CELL: 'construct' },
    classes: { LiveVoiceSession: { class: LiveVoiceSession, options: {} } },
    objectDeadlineMs: 90_000,
  });
  expect(read.bindings?.CONSTRUCT_CELL).toMatchObject({ deadlineMs: 90_000 });
  expect(read.bindings?.LIVE_VOICE_SESSION).toMatchObject({
    deadlineMs: 90_000,
  });
});

test('another Worker this fleet does not run is not in the env', () => {
  const read = fromWrangler(
    {
      name: 'web-dev-apps',
      services: [{ binding: 'DOCUMENT_CONVERSION', service: 'web-dev-dc' }],
      durable_objects: media.durable_objects,
    },
    {
      deployments: { DOCUMENT_CONVERSION: '' },
      classes: { LiveVoiceSession: { class: LiveVoiceSession } },
    },
  );
  expect(Object.keys(read.bindings)).toEqual(['LIVE_VOICE_SESSION']);
});

test("a service binding's entrypoint is the one its RPC reaches", () => {
  const read = fromWrangler(
    {
      name: 'w',
      services: [{ binding: 'S', service: 'x', entrypoint: 'Admin' }],
    },
    { deployments: { S: 'x' } },
  );
  expect(read.bindings.S).toEqual({
    $binding: 'service',
    service: 'x',
    entrypoint: 'Admin',
  });
});

test('Images and the Worker Loader come from the node', () => {
  const read = fromWrangler({
    name: 'web-dev-social',
    images: { binding: 'IMAGES' },
    worker_loaders: [{ binding: 'LOADER' }],
  });
  expect(read.bindings).toEqual({
    IMAGES: { $binding: 'images' },
    LOADER: { $binding: 'worker-loader', isolation: 'node', hostCalls: true },
  });
});

test('a binding Cell does not take from the file is the deployment’s to give or to leave unbound', () => {
  const construct = {
    name: 'web-dev',
    r2_buckets: [{ binding: 'BUCKET', bucket_name: 'b' }],
    send_email: [{ name: 'EMAIL' }],
    durable_objects: {
      bindings: [{ name: 'CONSTRUCT_CELL', class_name: 'ConstructCell' }],
    },
  };
  const classes = { ConstructCell: { class: ConstructCell } };
  expect(() => fromWrangler(construct, { classes })).toThrow(WranglerError);
  const read = fromWrangler(construct, {
    classes,
    unbound: ['EMAIL'],
    bindings: { BUCKET: { $binding: 'r2', objectStore: 'attachments' } },
  });
  expect('EMAIL' in read.bindings).toBe(false);
  expect(read.bindings.BUCKET).toEqual({
    $binding: 'r2',
    objectStore: 'attachments',
  });
});

test('what Cell does not read is refused, not ignored', () => {
  expect(() => fromWrangler({ name: 'w', queues: { producers: [] } })).toThrow(
    'queues is not read',
  );
  // A class the Worker hosts must be given.
  expect(() => fromWrangler(media, {})).toThrow('LiveVoiceSession');
});

test('Workers AI and mail are the fleet’s: bound from the file by name, with no settings or credentials', () => {
  const account = {
    name: 'account',
    ai: { binding: 'AI' },
    send_email: [{ name: 'EMAIL' }],
  };
  expect(fromWrangler(account).bindings).toEqual({
    AI: { $binding: 'ai' },
    EMAIL: { $binding: 'send-email' },
  });
  expect(fromWrangler(account, { unbound: ['AI', 'EMAIL'] }).bindings).toEqual(
    {},
  );
});

test('a send_email binding keeps the file’s restrictions, with the fleet provider the deployment names', () => {
  const file = {
    name: 'mailer',
    send_email: [
      {
        name: 'EMAIL',
        allowed_sender_addresses: ['noreply@example.com'],
        destination_address: 'ops@example.com',
      },
    ],
  };
  expect(fromWrangler(file).bindings.EMAIL).toEqual({
    $binding: 'send-email',
    allowed_sender_addresses: ['noreply@example.com'],
    destination_address: 'ops@example.com',
  });
  const named = fromWrangler(file, {
    bindings: { EMAIL: { $binding: 'send-email', provider: 'staging' } },
  });
  expect(named.bindings.EMAIL).toEqual({
    $binding: 'send-email',
    provider: 'staging',
    allowed_sender_addresses: ['noreply@example.com'],
    destination_address: 'ops@example.com',
  });
});
