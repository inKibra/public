import { describe, expect, test } from 'bun:test';
import { bridgeRoutes, type InboundEmail } from '../bridge/fleet';
import { createSesBridge, type SesReceiptEvent } from '../bridge/ses';
import {
  inboundMailRoutes,
  RESEND_INBOUND_PATH,
  signSvixSignature,
  verifySvixSignature,
} from './inbound';
import { fromMime } from './message';

const SAMPLE_MIME = [
  'From: Alice <alice@example.com>',
  'To: ws-abc@inbox.example.com',
  'Subject: Your OTP code',
  'Message-ID: <msg-1@example.com>',
  'X-Folded: first line',
  ' continued value',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Code: 482910',
].join('\r\n');

const SVIX_SECRET = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;
const BRIDGE_SECRET = 'ses-bridge-shared-secret';

describe('Resend Svix signature verification', () => {
  test('verifies valid signature including rotated multi-signature header, rejects tampered/stale', async () => {
    const body = '{"type":"email.received","data":{"email_id":"em_1"}}';
    const now = 1_700_000_000_000;
    const ts = Math.floor(now / 1000);
    const sig = await signSvixSignature(SVIX_SECRET, 'msg_123', ts, body);

    const headers = new Headers({
      'svix-id': 'msg_123',
      'svix-timestamp': String(ts),
      'svix-signature': `v1,deadbeef== ${sig}`,
    });
    expect(await verifySvixSignature(SVIX_SECRET, headers, body, now)).toBe(
      true,
    );
    expect(
      await verifySvixSignature(SVIX_SECRET, headers, `${body} `, now),
    ).toBe(false);
    expect(
      await verifySvixSignature(SVIX_SECRET, headers, body, now + 301_000),
    ).toBe(false);
    expect(
      await verifySvixSignature(SVIX_SECRET, headers, body, now - 301_000),
    ).toBe(false);
    expect(
      await verifySvixSignature(
        `whsec_${btoa('wrong-secret-bytes-0123456789ab')}`,
        headers,
        body,
        now,
      ),
    ).toBe(false);
  });
});

describe('Resend inbound adapter (inboundMailRoutes)', () => {
  const signedRequest = async (
    payload: unknown,
    secret = SVIX_SECRET,
    path = RESEND_INBOUND_PATH,
  ) => {
    const body = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    const sig = await signSvixSignature(secret, 'msg_1', ts, body);
    return new Request(`https://work.example.com${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'svix-id': 'msg_1',
        'svix-timestamp': String(ts),
        'svix-signature': sig,
      },
      body,
    });
  };

  test('ignores unrelated routes, enforces signature & env secrets, ignores non-received events', async () => {
    let ran = false;
    const routes = inboundMailRoutes(
      { email: () => void (ran = true) },
      {
        resend: {
          webhookSecret: 'RESEND_WEBHOOK_SECRET',
          apiKey: 'RESEND_API_KEY',
        },
      },
    );
    const env = {
      RESEND_WEBHOOK_SECRET: SVIX_SECRET,
      RESEND_API_KEY: 're_test',
    };

    expect(
      await routes(new Request('https://work.example.com/other'), env, {}),
    ).toBeUndefined();

    const badSig = await routes(
      await signedRequest(
        { type: 'email.received', data: { email_id: 'em_1' } },
        `whsec_${btoa('bad-secret-value-0123456789abcd')}`,
      ),
      env,
      {},
    );
    expect(badSig?.status).toBe(401);

    const noSecret = await routes(
      await signedRequest({
        type: 'email.received',
        data: { email_id: 'em_1' },
      }),
      {},
      {},
    );
    expect(noSecret?.status).toBe(503);

    const ignored = await routes(
      await signedRequest({ type: 'email.delivered', data: {} }),
      env,
      {},
    );
    expect(ignored?.status).toBe(200);
    expect(await ignored?.json()).toEqual({
      ignored: true,
      type: 'email.delivered',
    });
    expect(ran).toBe(false);
  });

  test('fetches raw.download_url and delivers untouched RFC-5322 MIME per recipient to email()', async () => {
    const calls: string[] = [];
    const seen: {
      from: string;
      to: string;
      subject: string | null;
      folded: string | null;
      raw: string;
      rawSize: number;
    }[] = [];

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url === 'https://resend.test/emails/receiving/em_42') {
        expect(new Headers(init?.headers).get('authorization')).toBe(
          'Bearer re_live_key',
        );
        return Response.json({
          id: 'em_42',
          from: 'Alice <alice@example.com>',
          to: [
            'ws-abc@inbox.example.com',
            'Test <ws-abc+otp@inbox.example.com>',
          ],
          subject: 'Your OTP code',
          raw: { download_url: 'https://cdn.resend.test/raw/em_42.eml' },
        });
      }
      if (url === 'https://cdn.resend.test/raw/em_42.eml')
        return new Response(SAMPLE_MIME, {
          headers: { 'content-type': 'message/rfc822' },
        });
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const routes = inboundMailRoutes(
      {
        email: async (message: InboundEmail) => {
          const raw = await new Response(message.raw).text();
          seen.push({
            from: message.from,
            to: message.to,
            subject: message.headers.get('subject'),
            folded: message.headers.get('x-folded'),
            raw,
            rawSize: message.rawSize,
          });
          if (message.to.includes('+otp')) message.setReject('quota');
          else await message.forward('archive@example.com');
        },
      },
      {
        resend: {
          webhookSecret: 'RESEND_WEBHOOK_SECRET',
          apiKey: 'RESEND_API_KEY',
          baseUrl: 'https://resend.test',
          fetch: mockFetch,
        },
      },
    );

    const response = await routes(
      await signedRequest({
        type: 'email.received',
        data: { email_id: 'em_42' },
      }),
      { RESEND_WEBHOOK_SECRET: SVIX_SECRET, RESEND_API_KEY: 're_live_key' },
      {},
    );
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      emailId: 'em_42',
      delivered: [
        {
          to: 'ws-abc@inbox.example.com',
          reject: null,
          forward: ['archive@example.com'],
        },
        {
          to: 'ws-abc+otp@inbox.example.com',
          reject: 'quota',
          forward: [],
        },
      ],
    });
    expect(calls).toEqual([
      'https://resend.test/emails/receiving/em_42',
      'https://cdn.resend.test/raw/em_42.eml',
    ]);
    expect(seen).toHaveLength(2);
    expect(seen[0]!).toMatchObject({
      from: 'alice@example.com',
      to: 'ws-abc@inbox.example.com',
      subject: 'Your OTP code',
      folded: 'first line continued value',
      raw: SAMPLE_MIME,
      rawSize: SAMPLE_MIME.length,
    });
  });

  test('synthesizes MIME fallback when raw.download_url is absent and returns 502 on Resend API error', async () => {
    let rawReceived = '';
    const fallbackRoutes = inboundMailRoutes(
      {
        email: async (message: InboundEmail) => {
          rawReceived = await new Response(message.raw).text();
        },
      },
      {
        resend: {
          webhookSecret: 'RESEND_WEBHOOK_SECRET',
          apiKey: 'RESEND_API_KEY',
          baseUrl: 'https://resend.test',
          fetch: (async () =>
            Response.json({
              id: 'em_fallback',
              from: 'bot@example.com',
              to: ['ws-1@inbox.example.com'],
              subject: 'Fallback',
              text: 'Hello fallback',
              raw: null,
            })) as unknown as typeof fetch,
        },
      },
    );
    const okResp = await fallbackRoutes(
      await signedRequest({
        type: 'email.received',
        data: { email_id: 'em_fallback' },
      }),
      { RESEND_WEBHOOK_SECRET: SVIX_SECRET, RESEND_API_KEY: 're_key' },
      {},
    );
    expect(okResp?.status).toBe(200);
    expect(rawReceived).toContain('Subject: Fallback');
    expect(
      fromMime(rawReceived, {
        from: 'bot@example.com',
        to: ['ws-1@inbox.example.com'],
      }).text,
    ).toBe('Hello fallback');

    const failRoutes = inboundMailRoutes(
      { email: () => {} },
      {
        resend: {
          webhookSecret: 'RESEND_WEBHOOK_SECRET',
          apiKey: 'RESEND_API_KEY',
          baseUrl: 'https://resend.test',
          fetch: (async () =>
            new Response('upstream down', {
              status: 503,
            })) as unknown as typeof fetch,
        },
      },
    );
    const badResp = await failRoutes(
      await signedRequest({
        type: 'email.received',
        data: { email_id: 'em_err' },
      }),
      { RESEND_WEBHOOK_SECRET: SVIX_SECRET, RESEND_API_KEY: 're_key' },
      {},
    );
    expect(badResp?.status).toBe(502);
  });
});

describe('AWS SES inbound bridge (cloudflare/bridge/ses.ts -> bridgeRoutes)', () => {
  const sampleEvent: SesReceiptEvent = {
    Records: [
      {
        ses: {
          mail: {
            messageId: 'ses-msg-99',
            source: 'alice@example.com',
            destination: ['ws-abc@inbox.example.com'],
          },
          receipt: {
            recipients: [
              'ws-abc@inbox.example.com',
              'ws-abc+signup@inbox.example.com',
            ],
            action: {
              bucketName: 'ses-inbound-test',
              objectKeyPrefix: 'raw/',
            },
          },
        },
      },
    ],
  };

  test('SigV4-fetches raw MIME from S3, HMAC-signs POST /__cell/email into bridgeRoutes, and forwards via SES v2', async () => {
    const deliveredTo: { from: string; to: string; body: string }[] = [];
    let s3AuthHeader = '';
    let s3TokenHeader = '';
    let sesForwardPayload: Record<string, unknown> | null = null;

    const fleet = bridgeRoutes(
      {
        email: async (message: InboundEmail) => {
          deliveredTo.push({
            from: message.from,
            to: message.to,
            body: await new Response(message.raw).text(),
          });
          if (message.to === 'ws-abc@inbox.example.com')
            await message.forward('ops@example.com');
          else message.setReject('not accepted');
        },
      },
      { secret: 'BRIDGE_SECRET' },
    );

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (url.startsWith('https://s3.test/')) {
        expect(url).toBe('https://s3.test/ses-inbound-test/raw/ses-msg-99');
        s3AuthHeader = headers.get('authorization') ?? '';
        s3TokenHeader = headers.get('x-amz-security-token') ?? '';
        return new Response(SAMPLE_MIME);
      }
      if (url.startsWith('https://work.example.com/')) {
        const resp = await fleet(
          new Request(url, init),
          { BRIDGE_SECRET },
          undefined,
        );
        if (!resp) throw new Error('bridgeRoutes did not handle /__cell/email');
        return resp;
      }
      if (url === 'https://ses.test/v2/email/outbound-emails') {
        sesForwardPayload = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        return Response.json({ MessageId: 'fwd-1' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const bridge = createSesBridge({
      bucket: 'ses-inbound-test',
      fleetUrl: 'https://work.example.com',
      bridgeSecret: BRIDGE_SECRET,
      region: 'us-west-2',
      s3Endpoint: 'https://s3.test',
      sesEndpoint: 'https://ses.test',
      forwardFrom: 'forward@inbox.example.com',
      credentials: () => ({
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'secret-key',
        sessionToken: 'temp-session-token',
      }),
      fetch: mockFetch,
    });

    const results = await bridge(sampleEvent);
    expect(s3AuthHeader).toContain('AWS4-HMAC-SHA256');
    expect(s3AuthHeader).toContain('/us-west-2/s3/aws4_request');
    expect(s3TokenHeader).toBe('temp-session-token');
    expect(deliveredTo).toHaveLength(2);
    expect(deliveredTo[0]).toEqual({
      from: 'alice@example.com',
      to: 'ws-abc@inbox.example.com',
      body: SAMPLE_MIME,
    });
    expect(deliveredTo[1]!.to).toBe('ws-abc+signup@inbox.example.com');
    expect(results).toEqual([
      {
        messageId: 'ses-msg-99',
        deliveries: [
          {
            to: 'ws-abc@inbox.example.com',
            reject: null,
            forwarded: ['ops@example.com'],
          },
          {
            to: 'ws-abc+signup@inbox.example.com',
            reject: 'not accepted',
            forwarded: [],
          },
        ],
      },
    ]);
    expect(sesForwardPayload).toMatchObject({
      FromEmailAddress: 'forward@inbox.example.com',
      Destination: { ToAddresses: ['ops@example.com'] },
    });
  });

  test('throws on fleet 5xx so Lambda async retry redelivers', async () => {
    const bridge = createSesBridge({
      bucket: 'ses-inbound-test',
      fleetUrl: 'https://work.example.com',
      bridgeSecret: BRIDGE_SECRET,
      region: 'us-west-2',
      s3Endpoint: 'https://s3.test',
      credentials: () => ({
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'secret-key',
      }),
      fetch: (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('https://s3.test/')) return new Response(SAMPLE_MIME);
        return new Response('temporary outage', { status: 503 });
      }) as typeof fetch,
    });

    await expect(bridge(sampleEvent)).rejects.toThrow(/fleet 503/);
  });
});
