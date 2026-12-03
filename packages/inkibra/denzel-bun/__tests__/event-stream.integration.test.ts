import { describe, expect, test } from 'bun:test';
import {
  createEventStreamHandler,
  createInMemoryChannelFactory,
  encodeQuery,
  Ok,
} from '@inkibra/router';
import {
  EDGE_POLICY_HEADER,
  parseEdgePolicyHeader,
  privateOriginRoutePolicy,
} from '@inkibra/site-driver-core';
import { createBackend } from '@inkibra/router-runtime';
import { notificationsStreamRoute } from './fixtures/router-integration.schemas';

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 1_000,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

const privateEventStreamPolicy = privateOriginRoutePolicy({
  kind: 'event-stream',
  routeClass: 'api-private',
  taints: [],
});

function expectPrivateEventStreamPolicyHeaders(response: Response) {
  const edgePolicy = parseEdgePolicyHeader(
    response.headers.get(EDGE_POLICY_HEADER),
  );
  expect(edgePolicy).toEqual(
    expect.objectContaining({
      routeClass: privateEventStreamPolicy.routeClass,
    }),
  );
  expect(response.headers.get('Cache-Control')).toBe(
    privateEventStreamPolicy.cacheControl,
  );
}

describe('event stream integration', () => {
  test('streams connection, business events, and completion events', async () => {
    const backend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {},
      streamHandlers: {
        notifications: createEventStreamHandler({
          route: notificationsStreamRoute,
          handler: async function* (args) {
            yield {
              event: 'message' as const,
              data: { text: `hello-${args.pathParams.roomId}` },
            };

            return Ok({ done: true as const });
          },
        }),
      },
      channelFactory: createInMemoryChannelFactory(),
    });

    const response = await backend.fetch(
      new Request(
        `http://localhost/api/stream/room-1?${encodeQuery({ since: '0' })}`,
        {
          method: 'GET',
          headers: { Accept: 'text/event-stream' },
        },
      ),
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expectPrivateEventStreamPolicyHeaders(response);
    expect(body).toContain('event: connection');
    expect(body).toContain('event: message');
    expect(body).toContain('data: {"text":"hello-room-1"}');
    expect(body).toContain('event: __complete');
    expect(body).toContain('"type":"Ok"');
  });

  test('falls back to default context for invalid stream context payloads', async () => {
    const backend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {},
      streamHandlers: {
        notifications: createEventStreamHandler({
          route: notificationsStreamRoute,
          handler: async function* () {
            yield { event: 'message' as const, data: { text: 'ready' } };
            return Ok({ done: true as const });
          },
        }),
      },
      channelFactory: createInMemoryChannelFactory(),
    });

    const response = await backend.fetch(
      new Request('http://localhost/api/stream/room-1', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'X-Session-session': 'not-json',
        },
      }),
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expectPrivateEventStreamPolicyHeaders(response);
    expect(body).toContain('event: connection');
    expect(body).toContain('event: __complete');
  });

  test('does not match stream routes without text/event-stream accept header', async () => {
    const backend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {},
      streamHandlers: {
        notifications: createEventStreamHandler({
          route: notificationsStreamRoute,
          handler: async function* () {
            yield { event: 'message' as const, data: { text: 'ready' } };
            return Ok({ done: true as const });
          },
        }),
      },
      channelFactory: createInMemoryChannelFactory(),
    });

    const response = await backend.fetch(
      new Request('http://localhost/api/stream/room-1', {
        method: 'GET',
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(404);
    expect(payload.error).toBe('Not found');
  });

  test('emits __error event when stream handler throws', async () => {
    const backend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {},
      streamHandlers: {
        notifications: createEventStreamHandler({
          route: notificationsStreamRoute,
          handler: async function* () {
            yield { event: 'message' as const, data: { text: 'ready' } };
            throw new Error('stream boom');
          },
        }),
      },
      channelFactory: createInMemoryChannelFactory(),
    });

    const response = await backend.fetch(
      new Request('http://localhost/api/stream/room-1', {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      }),
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expectPrivateEventStreamPolicyHeaders(response);
    expect(body).toContain('event: __error');
    expect(body).toContain('HANDLER_ERROR');
    expect(body).toContain('stream boom');
  });

  test('closes stream generator when request aborts', async () => {
    let generatorClosed = false;
    const backend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {},
      streamHandlers: {
        notifications: createEventStreamHandler({
          route: notificationsStreamRoute,
          handler: async function* () {
            try {
              yield { event: 'message' as const, data: { text: 'ready' } };
              await new Promise(() => {});
              return Ok({ done: true as const });
            } finally {
              generatorClosed = true;
            }
          },
        }),
      },
      channelFactory: createInMemoryChannelFactory(),
    });
    const controller = new AbortController();
    const response = await backend.fetch(
      new Request('http://localhost/api/stream/room-1', {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      }),
    );
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    expectPrivateEventStreamPolicyHeaders(response);
    await reader?.read();

    controller.abort();

    await waitUntil(() => generatorClosed);
  });
});
