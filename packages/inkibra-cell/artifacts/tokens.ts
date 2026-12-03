// Repository tokens as Cloudflare issues them: `art_v2_x_<40 hex>?expires=<unix s>`.
// The secret is the part before `?expires=`; only its SHA-256 is kept, in the
// repository's cell. Git presents a token as `Authorization: Bearer <token>`
// (the whole token or its secret) or as Basic auth's password (any user name).

import { ArtifactsError } from './errors';

const TOKEN =
  /^art_v(?:1_[0-9a-f]{40}|2_[xeuf]_[0-9a-f]{40})(?:\?expires=\d+)?$/;
const TOKEN_ID = /^[0-9a-z]{16}$/;

const randomHex = (bytes: number) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('hex');

/** An id as Cloudflare's: 16 characters of base 36. */
export function randomId(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  // 252 is the largest multiple of 36 below 256: no bias.
  let id = '';
  while (id.length < 16)
    for (const byte of crypto.getRandomValues(new Uint8Array(32)))
      if (byte < 252 && id.length < 16) id += alphabet[byte % 36];
  return id;
}

export function mintToken(expiresAtMs: number): string {
  return `art_v2_x_${randomHex(20)}?expires=${Math.floor(expiresAtMs / 1000)}`;
}

/** The SHA-256 (hex) of a token's secret: what the cell keeps and compares. */
export function tokenHash(token: string): string {
  const secret = token.split('?', 1)[0] ?? '';
  return new Bun.CryptoHasher('sha256').update(secret).digest('hex');
}

export const isToken = (value: string) => TOKEN.test(value);
export const isTokenId = (value: string) => TOKEN_ID.test(value);

/** `revokeToken`'s argument: a token id, or a token (its hash). */
export function revocationTarget(
  tokenOrId: unknown,
): { id: string } | { hash: string } {
  if (typeof tokenOrId === 'string' && isTokenId(tokenOrId))
    return { id: tokenOrId };
  if (typeof tokenOrId === 'string' && isToken(tokenOrId))
    return { hash: tokenHash(tokenOrId) };
  throw new ArtifactsError(
    'INVALID_INPUT',
    'Invalid tokenOrId: must be a token id or artifact token.',
  );
}

/** The token a git request presents, from Bearer or Basic auth; null for none. */
export function presentedToken(authorization: string | null): string | null {
  if (authorization === null) return null;
  const [scheme = '', ...rest] = authorization.trim().split(/\s+/);
  const value = rest.join(' ');
  if (scheme.toLowerCase() === 'bearer') return value === '' ? null : value;
  if (scheme.toLowerCase() === 'basic') {
    try {
      const decoded = atob(value);
      const colon = decoded.indexOf(':');
      const password = colon < 0 ? '' : decoded.slice(colon + 1);
      return password === '' ? null : password;
    } catch {
      return null;
    }
  }
  return null;
}
