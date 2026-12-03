// How the bridge Worker and a fleet prove a request is the other's
// (docs/environments.md, "The Cloudflare bridge"): an HMAC-SHA-256 of the
// time, method, path and query, and the body's hash, under a secret both
// hold. A request older than five minutes is refused, so a recorded one
// cannot be sent again later. WebCrypto only: the same file runs in a
// Cloudflare Worker and in Bun.

export const SIGNATURE_HEADER = 'x-cell-bridge-signature';
/** Where the bridge delivers to a fleet's Worker. */
export const EMAIL_PATH = '/__cell/email';
export const QUEUE_PATH = '/__cell/queue';
/** Where a fleet asks the bridge to send mail. */
export const SEND_PATH = '/send';

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

async function mac(
  secret: string,
  method: string,
  target: string,
  body: Uint8Array<ArrayBuffer>,
  at: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signed = `v1:${at}:${method.toUpperCase()}:${target}:${hex(await crypto.subtle.digest('SHA-256', body))}`;
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(signed)));
}

/** The header's value for a request: `target` is its path and query. */
export async function sign(
  secret: string,
  method: string,
  target: string,
  body: Uint8Array<ArrayBuffer>,
  now = Date.now(),
): Promise<string> {
  const at = Math.floor(now / 1000);
  return `t=${at},v1=${await mac(secret, method, target, body, at)}`;
}

/** Whether `header` signs this request under `secret`, within `toleranceS` of now. */
export async function verify(
  secret: string,
  header: string | null,
  method: string,
  target: string,
  body: Uint8Array<ArrayBuffer>,
  now = Date.now(),
  toleranceS = 300,
): Promise<boolean> {
  const fields = new Map(
    (header ?? '')
      .split(',')
      .map((part) => part.split('=', 2) as [string, string | undefined]),
  );
  const at = Number(fields.get('t'));
  const given = fields.get('v1');
  if (
    secret === '' ||
    given === undefined ||
    !Number.isInteger(at) ||
    Math.abs(now / 1000 - at) > toleranceS
  )
    return false;
  const expected = await mac(secret, method, target, body, at);
  // Compared in full, whatever differs: the time taken says nothing of where.
  let different = expected.length ^ given.length;
  for (let i = 0; i < expected.length; i++)
    different |= expected.charCodeAt(i) ^ (given.charCodeAt(i) || 0);
  return different === 0;
}
