// The AWS SES inbound bridge: a small stateless Lambda (no @aws-sdk
// dependencies — SigV4 via cloudflare/ai/aws.ts and HMAC via
// cloudflare/bridge/signature.ts) that sits behind an SES Receipt Rule
// (S3Action -> LambdaAction).
//
// For each SES record, it reads the untouched RFC-5322 MIME object written by
// SES to S3, signs a POST to the fleet Worker's `/__cell/email?from=&to=`
// endpoint with `x-cell-bridge-signature`, and optionally forwards the
// message through SES v2 when the Worker's `email()` handler called
// `message.forward(rcptTo)`.
//
// SES has accepted a message before this runs, so nothing here reaches its
// sender: a message that is refused (a virus, spam, no authentication, as
// Email Routing refuses it) or that the Worker rejects is logged, and its
// MIME stays in the bucket until it expires. A message the fleet did not
// answer for fails the invocation: Lambda tries it twice more, then hands it
// to the function's failure destination (aws/ses-inbound.ts makes a queue).
//
// Environment variables (for the default Lambda `handler` export):
//   BUCKET          S3 bucket where SES wrote `raw/<messageId>`
//   RAW_PREFIX      Key prefix (default `raw/`)
//   FLEET_URL       Base URL of the Cell Worker (e.g. `https://work.example.com`)
//   BRIDGE_SECRET   Shared HMAC secret held by the Worker (`bridge.secret`)
//   FORWARD_FROM    Optional verified SES sender address used when forwarding
//   AWS_REGION / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN

import { type AwsCredentials, signHeaders } from '../ai/aws';
import { unauthenticated } from '../mail/authentication';
import { type SesConfig, sendThroughSes } from '../mail/providers';
import { boundedBytes, MAX_MESSAGE_BYTES } from './body';
import { EMAIL_PATH, SIGNATURE_HEADER, sign } from './signature';
import type { EmailAnswer } from './worker';

/** `PASS`, `FAIL`, `GRAY` or `PROCESSING_FAILED`; something else, or no verdict, when the rule does not scan. */
type Verdict = { status: string };

export type SesReceiptEvent = {
  Records: readonly {
    ses: {
      mail: {
        messageId: string;
        /** The envelope's sender. (`destination` is not used: SES reads it from the message's own headers.) */
        source: string;
      };
      receipt: {
        /** The envelope's recipients the rule matched. */
        recipients: readonly string[];
        spfVerdict?: Verdict;
        dkimVerdict?: Verdict;
        dmarcVerdict?: Verdict;
        /** What the From domain asks for, when DMARC failed. */
        dmarcPolicy?: string;
        spamVerdict?: Verdict;
        virusVerdict?: Verdict;
        action?: {
          bucketName?: string;
          objectKey?: string;
          objectKeyPrefix?: string;
        };
      };
    };
  }[];
};

export type SesBridgeOptions = {
  /** S3 bucket where SES writes raw MIME objects (fallback when `receipt.action.bucketName` is absent). */
  bucket: string;
  /** S3 key prefix (default `raw/`). */
  rawPrefix?: string;
  /** Public or internal base URL of the Cell Worker hosting `/__cell/email`. */
  fleetUrl: string;
  /** Shared secret matching the Worker's `bridge.secret`. */
  bridgeSecret: string;
  /** AWS region (e.g. `us-west-2`). */
  region: string;
  /** AWS credentials (from Lambda's execution role env). */
  credentials: () => AwsCredentials;
  /** Override S3 endpoint (for tests or local S3). */
  s3Endpoint?: string;
  /** Override SES v2 endpoint (for tests). */
  sesEndpoint?: string;
  /** Verified SES sender address; if set, `message.forward(rcpt)` sends the message on through SES v2, from this address. */
  forwardFrom?: string;
  /** Injectable fetch (for tests). */
  fetch?: typeof fetch;
};

export type SesDeliveryResult = {
  messageId: string;
  /** Why the message was not given to the Worker at all. */
  refused?: string;
  deliveries: {
    to: string;
    reject: string | null;
    forwarded: string[];
  }[];
};

type Receipt = SesReceiptEvent['Records'][number]['ses']['receipt'];

/** Why SES's verdicts refuse the message, or null. */
function refusal(receipt: Receipt): string | null {
  const status = (verdict: Verdict | undefined) => verdict?.status ?? '';
  const known = ['PASS', 'FAIL', 'GRAY', 'PROCESSING_FAILED'];
  const results = {
    spf: status(receipt.spfVerdict),
    dkim: status(receipt.dkimVerdict),
    dmarc: status(receipt.dmarcVerdict),
  };
  // Not a verdict on the message: every message would be refused, unseen.
  if (!Object.values(results).some((result) => known.includes(result)))
    throw new Error(
      'SES bridge: the event has no SPF, DKIM or DMARC verdict: turn on scanning in the receipt rule (scanEnabled)',
    );
  if (status(receipt.virusVerdict) === 'FAIL') return 'it has a virus';
  if (status(receipt.spamVerdict) === 'FAIL') return 'it is spam';
  // A domain with the policy `none` asks for nothing when DMARC fails.
  if (results.dmarc === 'FAIL' && receipt.dmarcPolicy?.toLowerCase() === 'none')
    results.dmarc = 'GRAY';
  return unauthenticated(results);
}

const encodeS3Key = (key: string) =>
  key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');

async function fetchRawFromS3(
  options: SesBridgeOptions,
  bucket: string,
  key: string,
  send: typeof fetch,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const url = options.s3Endpoint
    ? new URL(
        `${options.s3Endpoint.replace(/\/+$/, '')}/${encodeURIComponent(bucket)}/${encodeS3Key(key)}`,
      )
    : new URL(
        `https://${bucket}.s3.${options.region}.amazonaws.com/${encodeS3Key(key)}`,
      );
  const headers = signHeaders(
    options.credentials(),
    options.region,
    's3',
    'GET',
    url,
    {},
    '',
  );
  delete headers.host;
  const response = await send(url, { method: 'GET', headers });
  if (!response.ok)
    throw new Error(
      `SES bridge: S3 GetObject s3://${bucket}/${key} failed (${response.status}): ${(await response.text()).slice(0, 300)}`,
    );
  return boundedBytes(response, MAX_MESSAGE_BYTES);
}

/**
 * A received message as SES sends it on: from `from`, with its author in
 * Reply-To. SES refuses a raw message whose From (or Sender, or Return-Path)
 * is not an identity of the account's, and an author's DKIM signature does
 * not survive the change. The rest keeps its bytes: a body need not be UTF-8.
 */
export function forwardable(
  message: Uint8Array,
  from: string,
): Uint8Array<ArrayBuffer> {
  // (Latin-1 gives every byte a character of its own, and back.)
  const raw = Buffer.from(message).toString('latin1');
  const end = /\r?\n\r?\n/.exec(raw);
  const head = end === null ? raw : raw.slice(0, end.index);
  const body = end === null ? '' : raw.slice(end.index + end[0].length);
  // Each header with its folded lines.
  const fields = head.split(/\r?\n(?![ \t])/).map((field) => ({
    name: field.slice(0, field.indexOf(':')).trim().toLowerCase(),
    field,
  }));
  const author = fields.find(({ name }) => name === 'from')?.field;
  const answered = fields.some(({ name }) => name === 'reply-to');
  const dropped = ['from', 'sender', 'return-path', 'dkim-signature'];
  const lines = [
    `From: ${Buffer.from(from).toString('latin1')}`,
    ...(author === undefined || answered
      ? []
      : [`Reply-To:${author.slice(author.indexOf(':') + 1)}`]),
    ...fields
      .filter(({ name }) => !dropped.includes(name))
      .map(({ field }) => field),
    '',
    body,
  ];
  return new Uint8Array(Buffer.from(lines.join('\r\n'), 'latin1'));
}

/**
 * Process an AWS SES receipt event: fetch each raw MIME from S3 and deliver it
 * to the Cell Worker's `/__cell/email` endpoint once per recipient. Throws
 * when the fleet did not answer for one of them, after it tried the others.
 */
export async function deliverSesEvent(
  event: SesReceiptEvent,
  options: SesBridgeOptions,
): Promise<SesDeliveryResult[]> {
  const send = options.fetch ?? fetch;
  const fleet = options.fleetUrl.replace(/\/+$/, '');
  const prefix = options.rawPrefix ?? 'raw/';
  const ses = (): SesConfig => ({
    region: options.region,
    ...options.credentials(),
    ...(options.sesEndpoint ? { endpoint: options.sesEndpoint } : {}),
  });

  /** Sends one message on. The Worker has it by now: a failure is logged, not a reason to deliver it again. */
  const forward = async (messageId: string, raw: Uint8Array, to: string) => {
    try {
      if (options.forwardFrom === undefined)
        throw new Error('this bridge has no address to forward from');
      await sendThroughSes(
        ses(),
        {
          from: options.forwardFrom,
          destination: { ToAddresses: [to] },
          mime: forwardable(raw, options.forwardFrom),
        },
        send,
      );
      return true;
    } catch (error) {
      console.error(`SES bridge: ${messageId} was not forwarded:`, error);
      return false;
    }
  };

  const results: SesDeliveryResult[] = [];
  const failures: string[] = [];
  for (const record of event.Records) {
    const { mail, receipt } = record.ses;
    const { messageId } = mail;
    let refused = refusal(receipt);
    const raw =
      refused === null
        ? await fetchRawFromS3(
            options,
            receipt.action?.bucketName ?? options.bucket,
            receipt.action?.objectKey ??
              `${receipt.action?.objectKeyPrefix ?? prefix}${messageId}`,
            send,
          )
        : null;
    if (raw === null) {
      refused ??= `it is larger than ${MAX_MESSAGE_BYTES} bytes`;
      console.warn(`SES bridge: ${messageId} was refused: ${refused}`);
      results.push({ messageId, refused, deliveries: [] });
      continue;
    }

    const deliveries: SesDeliveryResult['deliveries'] = [];
    for (const to of receipt.recipients) {
      const target = `${EMAIL_PATH}?${new URLSearchParams({
        from: mail.source,
        to,
      })}`;
      let answer: EmailAnswer;
      try {
        const response = await send(`${fleet}${target}`, {
          method: 'POST',
          headers: {
            'content-type': 'message/rfc822',
            [SIGNATURE_HEADER]: await sign(
              options.bridgeSecret,
              'POST',
              target,
              raw,
            ),
          },
          body: raw,
        });
        if (!response.ok)
          throw new Error(
            `fleet ${response.status}: ${(await response.text()).slice(0, 300)}`,
          );
        answer = (await response.json()) as EmailAnswer;
      } catch (error) {
        // The other recipients still get theirs.
        failures.push(
          `${messageId} for ${to}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (answer.reject !== null)
        console.warn(`SES bridge: ${messageId} was rejected: ${answer.reject}`);
      const forwarded: string[] = [];
      if (answer.reject === null)
        for (const rcpt of answer.forward)
          if (await forward(messageId, raw, rcpt)) forwarded.push(rcpt);
      deliveries.push({ to, reject: answer.reject, forwarded });
    }
    results.push({ messageId, deliveries });
  }
  if (failures.length > 0)
    throw new Error(`SES bridge: not delivered: ${failures.join('; ')}`);
  return results;
}

/** Create a Lambda handler bound to explicit options. */
export function createSesBridge(options: SesBridgeOptions) {
  return (event: SesReceiptEvent) => deliverSesEvent(event, options);
}

/** Default AWS Lambda handler configured from process.env. */
export async function handler(event: SesReceiptEvent) {
  const env = process.env;
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`SES bridge: missing env ${name}`);
    return value;
  };
  return deliverSesEvent(event, {
    bucket: required('BUCKET'),
    rawPrefix: env.RAW_PREFIX ?? 'raw/',
    fleetUrl: required('FLEET_URL'),
    bridgeSecret: required('BRIDGE_SECRET'),
    region: env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? 'us-west-2',
    ...(env.FORWARD_FROM ? { forwardFrom: env.FORWARD_FROM } : {}),
    credentials: () => ({
      accessKeyId: required('AWS_ACCESS_KEY_ID'),
      secretAccessKey: required('AWS_SECRET_ACCESS_KEY'),
      ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
    }),
  });
}
