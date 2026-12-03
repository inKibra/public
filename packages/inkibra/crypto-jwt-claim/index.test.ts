import { describe, expect, test } from 'bun:test';
import { issueJWT, jwt, validateJWT } from './index';

const secret = 'jwt-test-secret';
const issuer = 'zerbly-test-issuer';
const subject = 'account-123';
const resource = 'construct:construct-123';
const nowSeconds = Math.floor(Date.now() / 1000);

describe('@inkibra/crypto-jwt-claim', () => {
  test('legacy tokens preserve their payload through signing and validation', async () => {
    const payload = { role: 'reader', scopes: ['read:construct'] };
    const issued = await issueJWT(secret, issuer, subject, payload, 5);
    const validated = await validateJWT<typeof payload>(
      secret,
      issuer,
      issued.tokenString,
    );

    expect(validated.payload).toEqual(payload);
    expect(validated.iss).toBe(issuer);
    expect(validated.sub).toBe(subject);
    expect(validated.aud).toEqual([issuer, subject]);
  });

  test('resource tokens are scoped to their audience and omit private payload data', async () => {
    const issued = await issueJWT(
      secret,
      issuer,
      subject,
      undefined,
      5,
      resource,
    );
    const decoded = jwt.decode(issued.tokenString);

    expect(issued.tokenObject).not.toHaveProperty('payload');
    expect(decoded).toMatchObject({
      iss: issuer,
      sub: subject,
      aud: [resource],
    });
    expect(decoded).not.toHaveProperty('payload');

    const validated = await validateJWT(
      secret,
      issuer,
      issued.tokenString,
      0,
      false,
      resource,
    );
    expect(validated).toMatchObject({
      iss: issuer,
      sub: subject,
      aud: [resource],
    });
    expect(validated).not.toHaveProperty('payload');
  });
  test('preserves payload when signing and validating an explicit-audience token', async () => {
    const payload = { kind: 'zerbly-resource', contentHash: 'a'.repeat(64) };
    const issued = await issueJWT<typeof payload>(
      secret,
      issuer,
      subject,
      payload,
      5,
      resource,
    );
    const validated = await validateJWT(
      secret,
      issuer,
      issued.tokenString,
      0,
      false,
      resource,
    );

    expect(validated.payload).toEqual(payload);
    expect(validated.aud).toEqual([resource]);
  });

  test.each([
    ['a different resource', 'construct:other-construct', issuer],
    ['a different issuer', resource, 'other-issuer'],
  ])(
    'rejects resource tokens signed for %s',
    async (_name, expectedAudience, expectedIssuer) => {
      const issued = await issueJWT(
        secret,
        issuer,
        subject,
        undefined,
        5,
        resource,
      );

      await expect(
        validateJWT(
          secret,
          expectedIssuer,
          issued.tokenString,
          0,
          false,
          expectedAudience,
        ),
      ).rejects.toThrow();
    },
  );

  test('rejects an expired resource token with the token-expired error mapping', async () => {
    const token = jwt.sign(
      {
        iss: issuer,
        sub: subject,
        aud: [resource],
        jti: 'expired-token',
        iat: 1_700_000_000,
        exp: 1_700_000_001,
      },
      secret,
      { algorithm: 'HS512' },
    );

    await expect(
      validateJWT(secret, issuer, token, 0, false, resource),
    ).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });
  });

  test.each([
    [
      'missing jti',
      {
        iss: issuer,
        sub: subject,
        aud: [resource],
        iat: nowSeconds + 300,
        exp: nowSeconds + 600,
      },
    ],
    [
      'missing expiry',
      {
        iss: issuer,
        sub: subject,
        aud: [resource],
        jti: 'missing-exp',
        iat: nowSeconds + 300,
      },
    ],
    [
      'non-finite projected expiry',
      {
        iss: issuer,
        sub: subject,
        aud: [resource],
        jti: 'invalid-date',
        iat: nowSeconds + 300,
        exp: 1e20,
      },
    ],
  ])('rejects a resource token with %s', async (_name, claims) => {
    const token = jwt.sign(claims, secret, { algorithm: 'HS512' });

    await expect(
      validateJWT(secret, issuer, token, 0, false, resource),
    ).rejects.toThrow('invalid token');
  });
});
