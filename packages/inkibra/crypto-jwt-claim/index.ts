import { StatusCode } from '@inkibra/api-base';
import { defineError, toThrowable } from '@inkibra/error-base';
import * as jwt from 'jsonwebtoken';
import * as uuid from 'uuid';

export const TokenExpired =
  defineError(
    'TOKEN_EXPIRED',
  ).message<'The jwt token that was in use expired'>();

export { jwt };

type ITokenObject<TData> = {
  iss: string;
  sub: string;
  aud: string[];
  jti: string;
  iat: number;
  exp: number;
  payload: TData;
};
export type IRegisteredTokenObject = Omit<ITokenObject<never>, 'payload'> & {
  payload?: unknown;
};
export interface IParsedTokenObject<TData> {
  iss: string;
  sub: string;
  aud: string[];
  jti: string;
  iat: Date;
  exp: Date;
  payload: TData;
}
export type IParsedResourceTokenObject = Omit<
  IParsedTokenObject<never>,
  'payload'
> & { payload?: unknown };
export type RegisteredTokenValidityPolicy = {
  readonly maxLifetimeSeconds?: number;
  /** Tolerates issuer clock skew only; expiration remains strict. */
  readonly maxFutureIssuedAtSeconds?: number;
};
export function issueJWT<TData>(
  secret: string,
  issuer: string,
  subject: string,
  payload: TData,
  expirationMinutes?: number,
): Promise<{
  tokenString: string;
  tokenObject: IParsedTokenObject<TData>;
}>;

export function issueJWT(
  secret: string,
  issuer: string,
  subject: string,
  payload: undefined,
  expirationMinutes: number,
  audience: string,
): Promise<{
  tokenString: string;
  tokenObject: IParsedResourceTokenObject;
}>;

export function issueJWT<TData>(
  secret: string,
  issuer: string,
  subject: string,
  payload: TData,
  expirationMinutes: number,
  audience: string,
): Promise<{
  tokenString: string;
  tokenObject: Omit<IParsedTokenObject<TData>, 'payload'> & { payload?: TData };
}>;

export async function issueJWT<TData>(
  secret: string,
  issuer: string,
  subject: string,
  payload: TData,
  expirationMinutes = 30,
  audience?: string,
) {
  const iss = issuer;
  const sub = subject;
  const aud = audience === undefined ? [iss, sub] : [audience];
  const jti = uuid.v4();
  const iat = new Date();
  const exp = new Date(iat.getTime() + expirationMinutes * 60000);
  const tokenObject =
    audience === undefined || payload !== undefined
      ? {
          iss,
          sub,
          aud,
          jti,
          iat,
          exp,
          payload,
        }
      : {
          iss,
          sub,
          aud,
          jti,
          iat,
          exp,
        };
  // Callback signing uses jws streams, which can stall in Worker bundles.
  const tokenString = jwt.sign(
    {
      ...tokenObject,
      iat: Math.floor(iat.getTime() / 1000),
      exp: Math.floor(exp.getTime() / 1000),
    },
    secret,
    { algorithm: 'HS512' },
  );
  return { tokenString, tokenObject };
}

function isValidToken(
  decodedToken: string | object,
): decodedToken is ITokenObject<unknown> {
  if (
    typeof decodedToken === 'object' &&
    typeof (decodedToken as ITokenObject<unknown>).sub === 'string' &&
    typeof (decodedToken as ITokenObject<unknown>).aud === 'object' &&
    Array.isArray((decodedToken as ITokenObject<unknown>).aud) &&
    typeof (decodedToken as ITokenObject<unknown>).jti === 'string' &&
    typeof (decodedToken as ITokenObject<unknown>).iat === 'number' &&
    typeof (decodedToken as ITokenObject<unknown>).exp === 'number'
  ) {
    return true;
  }
  return false;
}
export function validateJWT<T>(
  secret: string,
  issuer: string,
  token: string,
  clockTolerance?: number,
  ignoreExpiration?: boolean,
): Promise<IParsedTokenObject<T>>;
export function validateJWT(
  secret: string,
  issuer: string,
  token: string,
  clockTolerance: number,
  ignoreExpiration: false,
  audience: string,
  policy?: RegisteredTokenValidityPolicy,
): Promise<IParsedResourceTokenObject>;

export async function validateJWT<T>(
  secret: string,
  issuer: string,
  token: string,
  clockTolerance = 0,
  ignoreExpiration = false,
  audience?: string,
  policy?: RegisteredTokenValidityPolicy,
) {
  // Legacy callers can run without the prepared-schema loader; only resource validation loads its schema.
  const resourceSchema =
    audience === undefined ? undefined : await import('./index.schemas');
  return new Promise<IParsedTokenObject<T> | IParsedResourceTokenObject>(
    (resolve, reject) => {
      jwt.verify(
        token,
        secret,
        audience === undefined
          ? { algorithms: ['HS512'], clockTolerance, ignoreExpiration, issuer }
          : {
              algorithms: ['HS512'],
              audience,
              clockTolerance,
              ignoreExpiration: false,
              issuer,
            },
        (err, verifiedToken) => {
          if (err) {
            if (err instanceof jwt.TokenExpiredError) {
              return reject(
                toThrowable(
                  TokenExpired.create(
                    'The jwt token that was in use expired',
                    {},
                  ),
                  StatusCode.NOT_AUTHENTICATED,
                ),
              );
            }
            return reject(err);
          }
          if (resourceSchema !== undefined) {
            const validation =
              resourceSchema.validateRegisteredTokenObject(verifiedToken);
            if (
              !validation.success ||
              validation.data.aud.length === 0 ||
              !Number.isFinite(validation.data.iat) ||
              !Number.isFinite(validation.data.exp) ||
              validation.data.iat < 0 ||
              validation.data.exp <= validation.data.iat ||
              (policy?.maxLifetimeSeconds !== undefined &&
                validation.data.exp - validation.data.iat >
                  policy.maxLifetimeSeconds) ||
              (policy?.maxFutureIssuedAtSeconds !== undefined &&
                validation.data.iat * 1000 >
                  Date.now() + policy.maxFutureIssuedAtSeconds * 1000)
            ) {
              return reject(new Error('invalid token'));
            }
            const iat = new Date(validation.data.iat * 1000);
            const exp = new Date(validation.data.exp * 1000);
            if (
              !Number.isFinite(iat.getTime()) ||
              !Number.isFinite(exp.getTime())
            ) {
              return reject(new Error('invalid token'));
            }
            return resolve({
              iss: validation.data.iss,
              sub: validation.data.sub,
              aud: validation.data.aud,
              jti: validation.data.jti,
              iat,
              exp,
              ...(validation.data.payload === undefined
                ? {}
                : { payload: validation.data.payload }),
            });
          }
          if (verifiedToken && isValidToken(verifiedToken)) {
            return resolve({
              ...verifiedToken,
              iat: new Date(verifiedToken.iat * 1000),
              exp: new Date(verifiedToken.exp * 1000),
            } as IParsedTokenObject<T>);
          }
          return reject(new Error('invalid token'));
        },
      );
    },
  );
}
