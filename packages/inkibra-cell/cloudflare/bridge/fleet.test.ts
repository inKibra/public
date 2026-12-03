import { describe, expect, test } from 'bun:test';
import { type BridgedBatch, bridgeRoutes, type InboundEmail } from './fleet';
import {
  EMAIL_PATH,
  QUEUE_PATH,
  SIGNATURE_HEADER,
  sign,
  verify,
} from './signature';

const SECRET = 'a-secret-both-sides-hold';
const bytes = (text: string) => new TextEncoder().encode(text);

describe('the bridge signature', () => {
  test('verifies what it signed, and nothing else', async () => {
    const body = bytes('{"a":1}');
    const header = await sign(SECRET, 'POST', '/send', body);
    expect(await verify(SECRET, header, 'POST', '/send', body)).toBe(true);
    expect(
      await verify(SECRET, header, 'POST', '/send', bytes('{"a":2}')),
    ).toBe(false);
    expect(await verify(SECRET, header, 'POST', '/send?x=1', body)).toBe(false);
    expect(await verify(SECRET, header, 'PUT', '/send', body)).toBe(false);
    expect(await verify('another-secret', header, 'POST', '/send', body)).toBe(
      false,
    );
    expect(await verify(SECRET, null, 'POST', '/send', body)).toBe(false);
    // No secret configured: nothing verifies, whatever is sent.
    expect(await verify('', header, 'POST', '/send', body)).toBe(false);
  });

  test('refuses a request older than five minutes, or from the future', async () => {
    const body = bytes('x');
    const now = Date.now();
    expect(
      await verify(
        SECRET,
        await sign(SECRET, 'POST', '/send', body, now - 301_000),
        'POST',
        '/send',
        body,
        now,
      ),
    ).toBe(false);
    expect(
      await verify(
        SECRET,
        await sign(SECRET, 'POST', '/send', body, now + 301_000),
        'POST',
        '/send',
        body,
        now,
      ),
    ).toBe(false);
    expect(
      await verify(
        SECRET,
        await sign(SECRET, 'POST', '/send', body, now - 200_000),
        'POST',
        '/send',
        body,
        now,
      ),
    ).toBe(true);
  });
});

describe('the fleet side of the bridge', () => {
  const env = { BRIDGE_SECRET: SECRET };
  const post = async (
    target: string,
    body: Uint8Array<ArrayBuffer>,
    secret = SECRET,
  ) =>
    new Request(`https://mail.example.com${target}`, {
      method: 'POST',
      headers: { [SIGNATURE_HEADER]: await sign(secret, 'POST', target, body) },
      body,
    });

  test("other requests are the Worker's own", async () => {
    const routes = bridgeRoutes({}, { secret: 'BRIDGE_SECRET' });
    expect(
      await routes(
        new Request('https://mail.example.com/anything'),
        env,
        undefined,
      ),
    ).toBeUndefined();
  });

  test('an unsigned or wrongly signed delivery is refused before any handler runs', async () => {
    let ran = false;
    const routes = bridgeRoutes(
      { email: () => void (ran = true), queue: () => void (ran = true) },
      { secret: 'BRIDGE_SECRET' },
    );
    const unsigned = await routes(
      new Request(`https://mail.example.com${EMAIL_PATH}?from=a&to=b`, {
        method: 'POST',
        body: 'x',
      }),
      env,
      undefined,
    );
    const forged = await routes(
      await post(
        QUEUE_PATH,
        bytes('{"queue":"q","messages":[]}'),
        'not-the-secret',
      ),
      env,
      undefined,
    );
    const noSecret = await routes(
      await post(QUEUE_PATH, bytes('{}')),
      {},
      undefined,
    );
    expect([unsigned?.status, forged?.status, noSecret?.status, ran]).toEqual([
      401,
      401,
      503,
      false,
    ]);
  });

  test('an inbound message reaches email() with its envelope, headers and bytes', async () => {
    const raw =
      'From: Ann <ann@example.org>\r\nTo: box@mail.example.com\r\nSubject: a folded\r\n subject\r\nMessage-ID: <1@example.org>\r\n\r\nHello.\r\n';
    let seen: Record<string, unknown> = {};
    const routes = bridgeRoutes(
      {
        async email(message: InboundEmail) {
          seen = {
            from: message.from,
            to: message.to,
            subject: message.headers.get('subject'),
            size: message.rawSize,
            raw: await new Response(message.raw).text(),
          };
          message.setReject('no such mailbox');
          await message.forward('archive@example.org');
        },
      },
      { secret: 'BRIDGE_SECRET' },
    );
    const target = `${EMAIL_PATH}?${new URLSearchParams({ from: 'ann@example.org', to: 'box@mail.example.com' })}`;
    const response = await routes(
      await post(target, bytes(raw)),
      env,
      undefined,
    );
    expect(seen).toEqual({
      from: 'ann@example.org',
      to: 'box@mail.example.com',
      subject: 'a folded subject',
      size: raw.length,
      raw,
    });
    expect(await response?.json()).toEqual({
      reject: 'no such mailbox',
      forward: ['archive@example.org'],
    });
  });

  test('a batch reaches queue(), and each message is acknowledged or retried as it decided', async () => {
    const wire = {
      queue: 'mail-delivery',
      messages: ['a', 'b', 'c', 'd'].map((id, n) => ({
        id,
        timestamp: 1_700_000_000_000 + n,
        body: { n },
        attempts: 1,
      })),
    };
    const routes = bridgeRoutes(
      {
        queue(batch: BridgedBatch) {
          const [a, b, c] = batch.messages;
          a?.ack();
          b?.retry({ delaySeconds: 30 });
          c?.retry();
          // `d` is not decided: it follows the batch (acknowledged, as the handler returned).
        },
      },
      { secret: 'BRIDGE_SECRET' },
    );
    const response = await routes(
      await post(QUEUE_PATH, bytes(JSON.stringify(wire))),
      env,
      undefined,
    );
    expect(await response?.json()).toEqual({
      acks: ['a', 'd'],
      retries: [{ id: 'b', delaySeconds: 30 }, { id: 'c' }],
    });
  });

  test('a handler that throws has its undecided messages delivered again', async () => {
    const wire = {
      queue: 'q',
      messages: ['a', 'b'].map((id) => ({
        id,
        timestamp: 0,
        body: null,
        attempts: 1,
      })),
    };
    const routes = bridgeRoutes(
      {
        queue(batch: BridgedBatch) {
          batch.messages[0]?.ack();
          throw new Error('the second could not be recorded');
        },
      },
      { secret: 'BRIDGE_SECRET' },
    );
    const response = await routes(
      await post(QUEUE_PATH, bytes(JSON.stringify(wire))),
      env,
      undefined,
    );
    expect(await response?.json()).toEqual({
      acks: ['a'],
      retries: [{ id: 'b' }],
    });
  });
});
