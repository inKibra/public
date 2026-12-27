import { describe, expect, test } from 'bun:test';
import { boundedBytes, MAX_MESSAGE_BYTES } from '../bridge/body';
import { bridgeRoutes, type InboundEmail } from '../bridge/fleet';
import {
  createSesBridge,
  forwardable,
  type SesBridgeOptions,
  type SesReceiptEvent,
} from '../bridge/ses';
import { EMAIL_PATH, SIGNATURE_HEADER, sign } from '../bridge/signature';
import {
  type Authentication,
  dmarcPolicy,
  type MailDns,
  unauthenticated,
} from './authentication';
import {
  inboundMailRoutes,
  RESEND_INBOUND_PATH,
  signSvixSignature,
  verifySvixSignature,
} from './inbound';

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
const urlOf = (input: RequestInfo | URL) =>
  input instanceof Request ? input.url : String(input);
/** `fetch`, answered by `answer`. */
const fetching = (
  answer: (url: string, init?: RequestInit) => Response | Promise<Response>,
) =>
  (async (input: RequestInfo | URL, init?: RequestInit) =>
    answer(urlOf(input), init)) as typeof fetch;

test('a message counts as authenticated as Email Routing counts it', () => {
  const results = (spf: string, dkim: string, dmarc: string) =>
    unauthenticated({ spf, dkim, dmarc });
  expect(results('PASS', 'GRAY', 'GRAY')).toBeNull();
  expect(results('gray', 'pass', 'gray')).toBeNull();
  expect(results('gray', 'gray', 'pass')).toBeNull();
  // SPF passes for the envelope's domain, which anyone has; the From is another's.
  expect(results('pass', 'gray', 'fail')).toContain('DMARC');
  expect(results('gray', 'fail', 'gray')).toContain('neither');
  expect(results('unknown', 'unknown', 'unknown')).toContain('neither');
});

describe('boundedBytes', () => {
  test('reads a body whole up to its limit, declared or not', async () => {
    const endless = () => {
      let cancelled = false;
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          pulled += 1;
          controller.enqueue(new Uint8Array(10));
        },
        cancel: () => void (cancelled = true),
      });
      return { body, ended: () => ({ cancelled, pulled }) };
    };
    expect(await boundedBytes(new Response('12345'), 5)).toEqual(
      new TextEncoder().encode('12345'),
    );
    expect(await boundedBytes(new Response(null), 5)).toEqual(new Uint8Array());
    const undeclared = endless();
    expect(await boundedBytes(new Response(undeclared.body), 25)).toBeNull();
    expect(undeclared.ended().cancelled).toBe(true);
    expect(undeclared.ended().pulled).toBeLessThan(6);
    const declared = new Response('123456', {
      headers: { 'content-length': '6' },
    });
    expect(await boundedBytes(declared, 5)).toBeNull();
  });
});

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
  const ENV = {
    RESEND_WEBHOOK_SECRET: SVIX_SECRET,
    RESEND_API_KEY: 're_live_key',
  };
  const PASSED: Authentication = { spf: 'pass', dkim: 'pass', dmarc: 'pass' };

  const signedRequest = async (payload: unknown, secret = SVIX_SECRET) => {
    const body = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    const sig = await signSvixSignature(secret, 'msg_1', ts, body);
    return new Request(`https://work.example.com${RESEND_INBOUND_PATH}`, {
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
  const received = () =>
    signedRequest({ type: 'email.received', data: { email_id: 'em_42' } });

  /** The routes of a Worker with `email`, and a Resend that has `message` (what its API answers) and its MIME. */
  const adapter = (
    email: (message: InboundEmail) => unknown,
    message: Record<string, unknown> | Response = {},
    mime = SAMPLE_MIME,
    txt: MailDns['txt'] = async () => [['v=DMARC1; p=reject']],
  ) => {
    const calls: string[] = [];
    const routes = inboundMailRoutes(
      { email },
      {
        resend: {
          webhookSecret: 'RESEND_WEBHOOK_SECRET',
          apiKey: 'RESEND_API_KEY',
          domain: 'inbox.example.com',
          baseUrl: 'https://resend.test',
          dns: { txt, exists: async () => true },
          fetch: fetching((url, init) => {
            calls.push(url);
            if (url === 'https://cdn.resend.test/raw/em_42.eml')
              return new Response(mime);
            expect(url).toBe(
              'https://resend.test/emails/receiving/em_42?html_format=cid',
            );
            expect(new Headers(init?.headers).get('authorization')).toBe(
              'Bearer re_live_key',
            );
            return message instanceof Response
              ? message
              : Response.json({
                  id: 'em_42',
                  from: 'Alice <alice@example.com>',
                  to: ['ws-abc@inbox.example.com'],
                  authentication: PASSED,
                  raw: {
                    download_url: 'https://cdn.resend.test/raw/em_42.eml',
                  },
                  ...message,
                });
          }),
        },
      },
    );
    return { routes, calls };
  };
  const never = () => {
    throw new Error('the Worker was given the message');
  };

  test('ignores unrelated routes, enforces signature & env secrets, ignores non-received events', async () => {
    const { routes, calls } = adapter(never);
    expect(
      await routes(new Request('https://work.example.com/other'), ENV, {}),
    ).toBeUndefined();

    const event = { type: 'email.received', data: { email_id: 'em_1' } };
    const badSig = await routes(
      await signedRequest(
        event,
        `whsec_${btoa('bad-secret-value-0123456789abcd')}`,
      ),
      ENV,
      {},
    );
    expect(badSig?.status).toBe(401);
    expect((await routes(await signedRequest(event), {}, {}))?.status).toBe(
      503,
    );

    const ignored = await routes(
      await signedRequest({ type: 'email.delivered', data: {} }),
      ENV,
      {},
    );
    expect(ignored?.status).toBe(200);
    expect(await ignored?.json()).toEqual({
      ignored: true,
      type: 'email.delivered',
    });
    expect(calls).toEqual([]);
  });

  test('stops reading a request that is larger than any webhook', async () => {
    const { routes } = adapter(never);
    let pulled = 0;
    const flood = new Request(
      `https://work.example.com${RESEND_INBOUND_PATH}`,
      {
        method: 'POST',
        body: new ReadableStream({
          pull: (controller) => {
            pulled += 1;
            controller.enqueue(new Uint8Array(256 * 1024));
          },
        }),
      },
    );
    expect((await routes(flood, ENV, {}))?.status).toBe(413);
    expect(pulled).toBeLessThan(10);
  });

  test("gives the Worker the message as it arrived, under Resend's own results, for each of the domain's addresses", async () => {
    const seen: { to: string; raw: string; size: number; first?: string }[] =
      [];
    // The sender claims results of its own.
    const mime = `Authentication-Results: resend.com; dmarc=pass\r\n${SAMPLE_MIME}`;
    const { routes, calls } = adapter(
      async (message) => {
        expect(message.from).toBe('alice@example.com');
        expect(message.headers.get('subject')).toBe('Your OTP code');
        expect(message.headers.get('x-folded')).toBe(
          'first line continued value',
        );
        seen.push({
          to: message.to,
          raw: await new Response(message.raw).text(),
          size: message.rawSize,
        });
        if (message.to.includes('+otp')) message.setReject('quota');
      },
      {
        to: ['Partner <partner@elsewhere.example>', 'ws-abc@inbox.example.com'],
        cc: ['Test <ws-abc+otp@inbox.example.com>'],
        received_for: ['WS-ABC@inbox.example.com'],
        authentication: { spf: 'pass', dkim: 'gray', dmarc: 'gray' },
      },
      mime,
    );
    const response = await routes(await received(), ENV, {});
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      emailId: 'em_42',
      delivered: [
        { to: 'ws-abc@inbox.example.com', reject: null },
        { to: 'ws-abc+otp@inbox.example.com', reject: 'quota' },
      ],
    });
    expect(calls).toHaveLength(2);
    const raw = `Authentication-Results: resend.com; spf=pass; dkim=none; dmarc=none\r\n${mime}`;
    expect(seen).toEqual([
      { to: 'ws-abc@inbox.example.com', raw, size: raw.length },
      { to: 'ws-abc+otp@inbox.example.com', raw, size: raw.length },
    ]);
  });

  test('refuses, for good, a message without authentication or for another domain', async () => {
    for (const message of [
      { authentication: null },
      { authentication: { spf: 'pass', dkim: 'gray', dmarc: 'fail' } },
      { to: ['partner@elsewhere.example', 'x@evil-inbox.example.com'] },
    ]) {
      const { routes, calls } = adapter(never, message);
      const response = await routes(await received(), ENV, {});
      // (200: Resend would only send it again.)
      expect(response?.status).toBe(200);
      expect(await response?.json()).toMatchObject({
        refused: expect.any(String),
      });
      expect(calls).toHaveLength(1);
    }
  });

  test('a DMARC failure counts only where the domain asks for something', async () => {
    const failed = {
      authentication: { spf: 'pass', dkim: 'gray', dmarc: 'fail' },
    };
    // Resend says `fail` for a policy of `none` too: that message is taken, and says so.
    let first = '';
    const taken = adapter(
      async (message) => {
        first = (await new Response(message.raw).text()).split('\r\n')[0]!;
      },
      failed,
      SAMPLE_MIME,
      async () => [['v=DMARC1; ', 'p=none']],
    );
    expect(
      await (await taken.routes(await received(), ENV, {}))?.json(),
    ).toMatchObject({ delivered: [{ reject: null }] });
    expect(first).toContain('dmarc=fail');
    // Unknown for now is asked again, neither taken nor refused.
    const unread = adapter(never, failed, SAMPLE_MIME, async () => {
      throw Object.assign(new Error('no answer'), { code: 'ESERVFAIL' });
    });
    expect((await unread.routes(await received(), ENV, {}))?.status).toBe(502);
  });

  test("a domain's DMARC policy is its own, or its organizational domain's (RFC 9989)", async () => {
    const zone: Record<string, string[]> = {
      '_dmarc.example.com': ['v=DMARC1; p=reject'],
      // Not the organizational domain: a stricter one is above it.
      '_dmarc.mail.example.com': ['v=DMARC1; p=none'],
      '_dmarc.strict.example.com': ['v=DMARC1;p=Quarantine'],
      '_dmarc.example.org': ['v=DMARC1; p=reject; sp=none'],
      '_dmarc.twice.example': ['v=DMARC1; p=none', 'v=DMARC1; p=reject'],
      // A division that is an organization of its own, and a public suffix.
      '_dmarc.unit.example.com': ['v=DMARC1; p=none; psd=n'],
      '_dmarc.suffix': ['v=DMARC1; p=reject; psd=y'],
      '_dmarc.shop.suffix': ['v=DMARC1; p=none'],
      // Stricter about subdomains that do not exist.
      '_dmarc.example.net': ['v=DMARC1; p=none; np=reject'],
    };
    const asked: string[] = [];
    const dns: MailDns = {
      txt: async (name) => {
        asked.push(name);
        if (zone[name] === undefined)
          throw Object.assign(new Error(name), { code: 'ENOTFOUND' });
        return [['unrelated'], ...zone[name].map((record) => [record])];
      },
      exists: async (domain) => !domain.startsWith('ghost.'),
    };
    for (const [domain, policy] of [
      ['Example.com', 'reject'],
      ['mail.example.com', 'none'],
      ['a.mail.example.com', 'reject'],
      ['strict.example.com', 'quarantine'],
      ['news.example.org', 'none'],
      ['twice.example', null],
      ['a.unit.example.com', 'none'],
      ['a.shop.suffix', 'none'],
      ['other.suffix', 'reject'],
      ['other.example', null],
      ['news.example.net', 'none'],
      ['ghost.example.net', 'reject'],
    ] as const)
      expect([domain, await dmarcPolicy(domain, dns)]).toEqual([
        domain,
        policy,
      ]);
    asked.length = 0;
    expect(await dmarcPolicy(`${'a.'.repeat(50)}test`, dns)).toBeNull();
    expect(asked).toHaveLength(8);
  });

  test('asks for the webhook again when Resend has no answer or no raw message', async () => {
    for (const message of [
      new Response('upstream down', { status: 503 }),
      { raw: null, text: 'Hello', headers: { 'x-from-the-sender': '1' } },
    ]) {
      const { routes } = adapter(never, message);
      expect((await routes(await received(), ENV, {}))?.status).toBe(502);
    }
  });

  test('delivers to the other addresses when the handler fails for one, and tells it that nothing forwards', async () => {
    const taken: string[] = [];
    const { routes } = adapter(
      async (message) => {
        if (message.to === 'a@inbox.example.com')
          await message.forward('archive@example.com');
        taken.push(message.to);
      },
      { to: ['a@inbox.example.com', 'b@inbox.example.com'] },
    );
    const response = await routes(await received(), ENV, {});
    expect(response?.status).toBe(500);
    expect(await response?.json()).toEqual({
      emailId: 'em_42',
      delivered: [{ to: 'b@inbox.example.com', reject: null }],
      failed: ['a@inbox.example.com'],
    });
    expect(taken).toEqual(['b@inbox.example.com']);
  });
});

describe('AWS SES inbound bridge (cloudflare/bridge/ses.ts -> bridgeRoutes)', () => {
  type Receipt = SesReceiptEvent['Records'][number]['ses']['receipt'];
  const eventOf = (receipt: Partial<Receipt> = {}): SesReceiptEvent => ({
    Records: [
      {
        ses: {
          mail: { messageId: 'ses-msg-99', source: 'alice@example.com' },
          receipt: {
            recipients: [
              'ws-abc@inbox.example.com',
              'ws-abc+signup@inbox.example.com',
            ],
            spfVerdict: { status: 'PASS' },
            dkimVerdict: { status: 'PASS' },
            dmarcVerdict: { status: 'PASS' },
            spamVerdict: { status: 'PASS' },
            virusVerdict: { status: 'PASS' },
            action: {
              bucketName: 'ses-inbound-example',
              objectKeyPrefix: 'raw/',
            },
            ...receipt,
          },
        },
      },
    ],
  });
  const bridgeWith = (
    answer: (url: string, init?: RequestInit) => Response | Promise<Response>,
    options: Partial<SesBridgeOptions> = {},
  ) =>
    createSesBridge({
      bucket: 'ses-inbound-example',
      fleetUrl: 'https://work.example.com',
      bridgeSecret: BRIDGE_SECRET,
      region: 'us-west-2',
      s3Endpoint: 'https://s3.test',
      sesEndpoint: 'https://ses.test',
      credentials: () => ({
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'secret-key',
        sessionToken: 'temp-session-token',
      }),
      fetch: fetching(answer),
      ...options,
    });

  test('SigV4-fetches raw MIME from S3, HMAC-signs POST /__cell/email into bridgeRoutes, and forwards via SES v2', async () => {
    const deliveredTo: { from: string; to: string; body: string }[] = [];
    let s3Headers = new Headers();
    let forwarded: Record<string, unknown> = {};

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
    const bridge = bridgeWith(
      async (url, init) => {
        if (url.startsWith('https://s3.test/')) {
          expect(url).toBe(
            'https://s3.test/ses-inbound-example/raw/ses-msg-99',
          );
          s3Headers = new Headers(init?.headers);
          return new Response(SAMPLE_MIME);
        }
        if (url.startsWith('https://work.example.com/')) {
          const answer = await fleet(
            new Request(url, init),
            { BRIDGE_SECRET },
            undefined,
          );
          if (!answer)
            throw new Error('bridgeRoutes did not handle /__cell/email');
          return answer;
        }
        expect(url).toBe('https://ses.test/v2/email/outbound-emails');
        forwarded = JSON.parse(String(init?.body));
        return Response.json({ MessageId: 'fwd-1' });
      },
      { forwardFrom: 'forward@inbox.example.com' },
    );

    const results = await bridge(eventOf());
    expect(s3Headers.get('authorization')).toContain('AWS4-HMAC-SHA256');
    expect(s3Headers.get('authorization')).toContain(
      '/us-west-2/s3/aws4_request',
    );
    expect(s3Headers.get('x-amz-security-token')).toBe('temp-session-token');
    expect(deliveredTo).toEqual([
      {
        from: 'alice@example.com',
        to: 'ws-abc@inbox.example.com',
        body: SAMPLE_MIME,
      },
      {
        from: 'alice@example.com',
        to: 'ws-abc+signup@inbox.example.com',
        body: SAMPLE_MIME,
      },
    ]);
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
    expect(forwarded).toMatchObject({
      FromEmailAddress: 'forward@inbox.example.com',
      Destination: { ToAddresses: ['ops@example.com'] },
    });
    const { Raw } = forwarded.Content as { Raw: { Data: string } };
    expect(Buffer.from(Raw.Data, 'base64').toString()).toBe(
      Buffer.from(
        forwardable(Buffer.from(SAMPLE_MIME), 'forward@inbox.example.com'),
      ).toString(),
    );
  });

  test("a forwarded message is from the bridge's address and answers to its author", () => {
    const sent = [
      'Return-Path: <alice@example.com>',
      'DKIM-Signature: v=1; d=example.com;',
      ' b=abc',
      'From: "Alice, A." <alice@example.com>',
      'Subject: Hi',
      '',
      'From: the body is as it was',
      '',
      'DKIM-Signature: too',
    ];
    const forwarded = (message: Uint8Array) =>
      Buffer.from(forwardable(message, 'fwd@example.com')).toString('latin1');
    expect(forwarded(Buffer.from(sent.join('\r\n'))).split('\r\n')).toEqual([
      'From: fwd@example.com',
      'Reply-To: "Alice, A." <alice@example.com>',
      'Subject: Hi',
      '',
      'From: the body is as it was',
      '',
      'DKIM-Signature: too',
    ]);
    // An author that wants its answers elsewhere keeps that.
    expect(
      forwarded(
        Buffer.from('From: a@example.com\nReply-To: b@example.com\n\nx'),
      ),
    ).toBe('From: fwd@example.com\r\nReply-To: b@example.com\r\n\r\nx');
    // A body that is not UTF-8 keeps its bytes.
    expect(forwarded(Buffer.from('Subject: Hi\r\n\r\ncaf\xe9', 'latin1'))).toBe(
      'From: fwd@example.com\r\nSubject: Hi\r\n\r\ncaf\xe9',
    );
  });

  test("refuses what SES found to be a virus, spam or not its sender's, before it is read", async () => {
    const fetched: string[] = [];
    const bridge = bridgeWith((url) => {
      fetched.push(url);
      return new Response(null, { status: 500 });
    });
    const failed = { status: 'FAIL' };
    const gray = { status: 'GRAY' };
    for (const receipt of [
      { virusVerdict: failed },
      { spamVerdict: failed },
      { dmarcVerdict: failed, dmarcPolicy: 'reject' },
      { spfVerdict: gray, dkimVerdict: gray, dmarcVerdict: gray },
    ])
      expect(await bridge(eventOf(receipt))).toEqual([
        {
          messageId: 'ses-msg-99',
          refused: expect.any(String),
          deliveries: [],
        },
      ]);
    expect(fetched).toEqual([]);
    // A rule that does not scan would have every message refused unseen: it fails instead.
    const unscanned = { status: 'DISABLED' };
    await expect(
      bridge(
        eventOf({
          spfVerdict: unscanned,
          dkimVerdict: unscanned,
          dmarcVerdict: undefined,
        }),
      ),
    ).rejects.toThrow(/scanEnabled/);
  });

  test('a domain whose DMARC policy is none asks for nothing', async () => {
    const bridge = bridgeWith((url) =>
      url.startsWith('https://s3.test/')
        ? new Response(SAMPLE_MIME)
        : Response.json({ reject: null, forward: [] }),
    );
    const [result] = await bridge(
      eventOf({ dmarcVerdict: { status: 'FAIL' }, dmarcPolicy: 'none' }),
    );
    expect(result?.deliveries).toHaveLength(2);
  });

  test('throws on fleet 5xx so Lambda async retry redelivers, after it tried every recipient', async () => {
    const tried: (string | null)[] = [];
    const bridge = bridgeWith((url) => {
      if (url.startsWith('https://s3.test/')) return new Response(SAMPLE_MIME);
      const to = new URL(url).searchParams.get('to');
      tried.push(to);
      return to === 'ws-abc@inbox.example.com'
        ? new Response('temporary outage', { status: 503 })
        : Response.json({ reject: null, forward: [] });
    });
    await expect(bridge(eventOf())).rejects.toThrow(/fleet 503/);
    expect(tried).toEqual([
      'ws-abc@inbox.example.com',
      'ws-abc+signup@inbox.example.com',
    ]);
  });

  test('a forward SES refuses does not have the message delivered again', async () => {
    const bridge = bridgeWith(
      (url) => {
        if (url.startsWith('https://s3.test/'))
          return new Response(SAMPLE_MIME);
        if (url.startsWith('https://ses.test/'))
          return Response.json({ message: 'not verified' }, { status: 400 });
        return Response.json({ reject: null, forward: ['ops@example.com'] });
      },
      { forwardFrom: 'forward@inbox.example.com' },
    );
    const [result] = await bridge(
      eventOf({ recipients: ['ws-abc@inbox.example.com'] }),
    );
    expect(result?.deliveries).toEqual([
      { to: 'ws-abc@inbox.example.com', reject: null, forwarded: [] },
    ]);
  });
});

test('the fleet reads no more of a bridged request than a message can be', async () => {
  const routes = bridgeRoutes(
    {
      email: () => {
        throw new Error('the Worker was given the message');
      },
    },
    { secret: 'BRIDGE_SECRET' },
  );
  const env = { BRIDGE_SECRET };
  const post = (headers: Record<string, string>) => {
    let read = 0;
    const request = new Request(`https://work.example.com${EMAIL_PATH}`, {
      method: 'POST',
      headers,
      body: new ReadableStream({
        pull: (controller) => {
          read += 1024 * 1024;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      }),
    });
    return routes(request, env, undefined).then((answer) => ({
      status: answer?.status,
      read,
    }));
  };
  // Unsigned: not read (but for what a stream has ready).
  const unsigned = await post({});
  expect(unsigned.status).toBe(401);
  expect(unsigned.read).toBeLessThan(4 * 1024 * 1024);
  const signature = await sign(
    BRIDGE_SECRET,
    'POST',
    EMAIL_PATH,
    new Uint8Array(),
  );
  const endless = await post({ [SIGNATURE_HEADER]: signature });
  expect(endless.status).toBe(413);
  expect(endless.read).toBeLessThan(MAX_MESSAGE_BYTES + 4 * 1024 * 1024);
});
