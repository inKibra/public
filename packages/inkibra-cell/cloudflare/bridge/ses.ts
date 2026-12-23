// The AWS SES inbound bridge: a small stateless Lambda (no @aws-sdk
// dependencies — SigV4 via cloudflare/ai/aws.ts and HMAC via
// cloudflare/bridge/signature.ts) that sits behind an SES Receipt Rule
// (S3Action -> LambdaAction).
//
// For each SES record, it reads the untouched RFC-5322 MIME object written by
// SES to S3, signs a POST to the fleet Worker's `/__cell/email?from=&to=`
// endpoint with `x-cell-bridge-signature`, and optionally forwards the raw
// message through SES v2 when the Worker's `email()` handler called
// `message.forward(rcptTo)`.
//
// Environment variables (for the default Lambda `handler` export):
//   BUCKET          S3 bucket where SES wrote `raw/<messageId>`
//   RAW_PREFIX      Key prefix (default `raw/`)
//   FLEET_URL       Base URL of the Cell Worker (e.g. `https://work.example.com`)
//   BRIDGE_SECRET   Shared HMAC secret held by the Worker (`bridge.secret`)
//   FORWARD_FROM    Optional verified SES sender address used when forwarding
//   AWS_REGION / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN

import { type AwsCredentials, signHeaders } from '../ai/aws';
import { EMAIL_PATH, SIGNATURE_HEADER, sign } from './signature';
import type { EmailAnswer } from './worker';
import { sesMailProvider } from '../mail/providers';

export type SesReceiptEvent = {
  Records: readonly {
    ses: {
      mail: {
        messageId: string;
        source: string;
        destination?: readonly string[];
      };
      receipt: {
        recipients: readonly string[];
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
  /** Verified SES sender address; if set, `message.forward(rcpt)` relays the raw MIME via SES v2. */
  forwardFrom?: string;
  /** Injectable fetch (for tests). */
  fetch?: typeof fetch;
};

export type SesDeliveryResult = {
  messageId: string;
  deliveries: {
    to: string;
    reject: string | null;
    forwarded: string[];
  }[];
};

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
): Promise<Uint8Array<ArrayBuffer>> {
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
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Process an AWS SES receipt event: fetch each raw MIME from S3 and deliver it
 * to the Cell Worker's `/__cell/email` endpoint once per recipient.
 */
export async function deliverSesEvent(
  event: SesReceiptEvent,
  options: SesBridgeOptions,
): Promise<SesDeliveryResult[]> {
  const send = options.fetch ?? fetch;
  const fleet = options.fleetUrl.replace(/\/+$/, '');
  const prefix = options.rawPrefix ?? 'raw/';
  const forwarder = options.forwardFrom
    ? sesMailProvider(
        () => ({
          region: options.region,
          ...options.credentials(),
          ...(options.sesEndpoint ? { endpoint: options.sesEndpoint } : {}),
        }),
        send,
      )
    : null;

  const results: SesDeliveryResult[] = [];
  for (const record of event.Records) {
    const { mail, receipt } = record.ses;
    const bucket = receipt.action?.bucketName ?? options.bucket;
    const key =
      receipt.action?.objectKey ??
      `${receipt.action?.objectKeyPrefix ?? prefix}${mail.messageId}`;
    const raw = await fetchRawFromS3(options, bucket, key, send);
    const recipients =
      receipt.recipients.length > 0
        ? receipt.recipients
        : (mail.destination ?? []);

    const deliveries: SesDeliveryResult['deliveries'] = [];
    for (const to of recipients) {
      const target = `${EMAIL_PATH}?${new URLSearchParams({
        from: mail.source,
        to,
      })}`;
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
          `SES bridge: fleet ${response.status} for ${to}: ${(await response.text()).slice(0, 300)}`,
        );
      const answer = (await response.json()) as EmailAnswer;
      const forwarded: string[] = [];
      if (answer.reject === null && answer.forward.length > 0 && forwarder) {
        const rawText = new TextDecoder().decode(raw);
        for (const rcpt of answer.forward) {
          await forwarder.send({
            from: options.forwardFrom,
            to: rcpt,
            raw: rawText,
          });
          forwarded.push(rcpt);
        }
      }
      deliveries.push({ to, reject: answer.reject, forwarded });
    }
    results.push({ messageId: mail.messageId, deliveries });
  }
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
