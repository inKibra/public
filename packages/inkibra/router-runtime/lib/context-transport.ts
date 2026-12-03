/**
 * Context Transport - Read/write context values based on codec scope
 *
 * Handles serialization of context values to/from HTTP:
 *
 * READ (persistent scopes only):
 * - session: query → header → cookie
 * - device: query → header → cookie
 * - response: never decoded from incoming requests
 *
 * For secure: 'signed' codecs, reads that codec's derived signed channel in
 * query → header → cookie order. `auth` is the compatibility exception: its
 * derived channel remains `authorization` / `Authorization` / `Authorization`.
 *
 * WRITE (persistent scopes only):
 * - header: X-{Scope}-{name} (for fetch provider to read)
 * - cookie: ctx-{scope}-{name} (for persistence)
 *
 * Response-scoped render data is emitted by the frontend response-metadata
 * path; it is not passed through these persistent context transport keys.
 *
 * For secure: 'signed' codecs, writes a refreshed JWT to that codec's derived
 * header and cookie channel; only `auth` continues to use Authorization.
 *
 * Persistent header/query/cookie keys use session or device scope.
 *
 * All names are normalized to lowercase for HTTP header compatibility.
 */

import { issueJWT, validateJWT } from '@inkibra/crypto-jwt-claim';
import {
  type AnyContextCodec,
  type AnySignedContextCodec,
  type ContextCodecDataType,
  type ContextCodecMap,
  type ContextDecodeWarning,
  type ContextSigningRuntimeInput,
  forEachContextCodec,
  contextTransportKeys,
  createContextStorageKey,
  type InitialStorageData,
  mapContextCodecValuesAsync,
  type StorageScope,
} from '@inkibra/router';
import type { IValidation } from 'typia/lib/module';

type PersistentContextScope = Exclude<StorageScope, 'response'>;

import type { RequestContext } from './request-context';
import type { ResponseContext } from './response-context';

/**
 * Options for context writes.
 *
 * `hostname` is REQUIRED so every writer resolves the signed cookie's Domain
 * attribute through the same `JwtConfig.cookieDomains` map. Divergent cookie
 * identities (host-only vs Domain variants for one codec channel) produce
 * duplicate cookies in browser jars and nondeterministic context selection.
 */
export type WriteContextTransportOptions = {
  /** Hostname serving the request (e.g. `new URL(request.url).hostname`). */
  hostname: string;
};
// ============================================================================
// JWT Config
// ============================================================================

/**
 * Configuration for JWT signing/verification used by secure: 'signed' codecs.
 */
export type JwtConfig = {
  secret: string;
  issuer: string;
  clockTolerance?: number;
  /** Seconds until a visitor (null-value) JWT expires */
  visitorValiditySeconds: number;
  /** Seconds until an authenticated JWT expires */
  authenticatedValiditySeconds: number;
  /**
   * Seconds after issuance an authenticated JWT is trusted by codecs that
   * declare `principalTrustSeconds`. Older tokens decode as stale until the
   * holder exchanges them. Omitted: trusted for `authenticatedValiditySeconds`.
   */
  authenticatedTrustSeconds?: number;
  /**
   * Whether signed context cookies require HTTPS.
   * Defaults to true; local HTTP deployments must opt out explicitly.
   */
  cookieSecure?: boolean;
  /**
   * Hostname -> Domain attribute for signed context cookies. A miss means a
   * host-only cookie. This is the ONLY source of cookie domain policy; every
   * signed write resolves through it. Values must be dotted (`.example.com`) -
   * the "spans subdomains" semantic is the only reason to scope a cookie by
   * Domain at all.
   */
  cookieDomains?: Record<string, `.${string}`>;
};

export type JwtConfigRequirementForContextCodecs<
  TCodecs extends ContextCodecMap,
> =
  Extract<TCodecs[keyof TCodecs], { readonly secure: 'signed' }> extends never
    ? { jwtConfig?: never }
    : { jwtConfig: JwtConfig };

// ============================================================================
// Constants
// ============================================================================
function resolveCookieSecure(jwtConfig: JwtConfig | undefined): boolean {
  return jwtConfig?.cookieSecure !== false;
}

function signingRuntimeInput(jwtConfig: JwtConfig): ContextSigningRuntimeInput {
  return {
    provisionalValiditySeconds: jwtConfig.visitorValiditySeconds,
    principalValiditySeconds: jwtConfig.authenticatedValiditySeconds,
    principalTrustSeconds:
      jwtConfig.authenticatedTrustSeconds ??
      jwtConfig.authenticatedValiditySeconds,
  };
}

// ============================================================================
// Read Context
// ============================================================================

/**
 * Result of reading a context value
 */
export type ReadContextResult<T> =
  | { success: true; value: T; source: 'query' | 'header' | 'cookie' }
  | { success: false; error: 'not_found' }
  /** A verified principal older than the codec's trust window. */
  | { success: false; error: 'stale' }
  | { success: false; error: 'parse_error'; message: string }
  | {
      success: false;
      error: 'validation_error';
      errors: IValidation.IError[];
    };

/** The decode history entry for a failed read. */
export function contextDecodeWarningForRead(
  readResult: Extract<ReadContextResult<unknown>, { success: false }>,
): ContextDecodeWarning {
  switch (readResult.error) {
    case 'not_found':
      return { type: 'ContextNotFound' };
    case 'stale':
      return { type: 'ContextStale' };
    case 'parse_error':
      return { type: 'ContextParseError', message: readResult.message };
    case 'validation_error':
      return { type: 'ContextValidationError', errors: readResult.errors };
  }
}

/**
 * The token each decoded signed value arrived in. Re-encoding a value a
 * request presented, unchanged, re-emits that token instead of signing a new
 * one: echoing a credential back (a server render, a handler that returns the
 * context it read) must not restart its trust window without the issuer
 * re-checking it.
 */
const presentedTokens = new WeakMap<object, string>();

/** A verified signed token: the read result and when the token was issued. */
type DecodedSignedToken<T> =
  | Readonly<{
      success: true;
      value: T;
      source: 'query' | 'header' | 'cookie';
      issuedAt: number;
    }>
  | Exclude<ReadContextResult<T>, { success: true }>;

/**
 * Verify a signed token string and validate its payload against the codec.
 */
async function decodeSignedToken<C extends AnyContextCodec>(
  rawToken: string,
  source: 'query' | 'header' | 'cookie',
  codec: C,
  jwtConfig: JwtConfig,
): Promise<DecodedSignedToken<ContextCodecDataType<C>>> {
  // Verify JWT.
  let payload: Record<string, unknown>;
  let issuedAt: number;
  try {
    const parsed = await validateJWT<Record<string, unknown>>(
      jwtConfig.secret,
      jwtConfig.issuer,
      rawToken,
      jwtConfig.clockTolerance ?? 0,
    );
    payload = parsed.payload;
    issuedAt = parsed.iat.getTime();
  } catch {
    return {
      success: false,
      error: 'parse_error',
      message: 'Invalid or expired JWT',
    };
  }

  if (!Object.hasOwn(payload, 'data')) {
    return {
      success: false,
      error: 'parse_error',
      message: 'Signed context payload data is missing',
    };
  }
  const rawData = payload.data;
  if (typeof rawData !== 'string') {
    return {
      success: false,
      error: 'parse_error',
      message: 'Invalid signed context payload',
    };
  }
  let codecValue: unknown;
  try {
    codecValue = JSON.parse(rawData);
  } catch {
    return {
      success: false,
      error: 'parse_error',
      message: 'Invalid signed context payload',
    };
  }

  // Validate reconstructed value against codec schema.
  const validation = codec.schema.dataValidator(codecValue);
  if (!validation.success) {
    return {
      success: false,
      error: 'validation_error',
      errors: validation.errors,
    };
  }

  if (typeof validation.data === 'object' && validation.data !== null)
    presentedTokens.set(validation.data, rawToken);
  return { success: true, value: validation.data, source, issuedAt };
}
/**
 * Read a context value from the request based on codec scope.
 *
 * For secure: 'signed' codecs, reads a JWT from:
 *   1. ?authorization query param (for SSE)
 *   2. Authorization header (strips 'Bearer ' prefix)
 *   3. Authorization cookie
 *
 * If jwtConfig is not provided for a signed codec, decode fails closed.
 *
 * Priority for plain codecs (both scopes):
 * - query → header → cookie
 *
 * Header keys are normalized to lowercase for comparison.
 */
export async function readContextFromRequest<C extends AnyContextCodec>(
  request: RequestContext,
  codec: C,
  jwtConfig?: JwtConfig,
): Promise<ReadContextResult<ContextCodecDataType<C>>> {
  if (codec.scope === 'response') {
    return { success: false, error: 'not_found' };
  }
  if (codec.secure === 'signed') {
    if (!jwtConfig) {
      return {
        success: false,
        error: 'parse_error',
        message: `Missing JWT config for signed context codec: ${codec.name}`,
      };
    }

    const keys = contextTransportKeys(codec);
    type Decoded = DecodedSignedToken<ContextCodecDataType<C>>;
    type Selected = Extract<Decoded, { success: true }>;
    const toResult = (
      selected: Selected,
    ): ReadContextResult<ContextCodecDataType<C>> => ({
      success: true,
      value: selected.value,
      source: selected.source,
    });
    let firstProvisional: Selected | undefined;
    let firstStale: Selected | undefined;
    let firstFailure: ReadContextResult<ContextCodecDataType<C>> | undefined;
    const runtime = signingRuntimeInput(jwtConfig);

    const readSignedToken = async (
      token: string,
      source: 'query' | 'header' | 'cookie',
    ): Promise<Selected | undefined> => {
      const decoded = await decodeSignedToken(
        token.replace(/^Bearer\s+/i, ''),
        source,
        codec,
        jwtConfig,
      );
      if (!decoded.success) {
        firstFailure ??= decoded;
        return undefined;
      }

      const classification = codec.signing.classify(decoded.value);
      if (classification.kind === 'principal') {
        const trustSeconds = codec.signing.principalTrustSeconds?.(
          classification,
          runtime,
        );
        if (
          trustSeconds !== undefined &&
          Date.now() - decoded.issuedAt > trustSeconds * 1000
        ) {
          firstStale ??= decoded;
          return undefined;
        }
        return decoded;
      }
      if (classification.kind === 'provisional') {
        firstProvisional ??= decoded;
      }
      return undefined;
    };

    const queryValue = request.query.get(keys.query);
    if (queryValue !== null) {
      const selected = await readSignedToken(queryValue, 'query');
      if (selected) return toResult(selected);
    }

    const headerValue = request.headers.get(keys.header);
    if (headerValue !== null) {
      const selected = await readSignedToken(headerValue, 'header');
      if (selected) return toResult(selected);
    }

    // A browser can send several cookies of this name: a host-only one and a
    // parent-domain one (cookieDomains), each from a different sign-in, in an
    // order that reflects age and path, not which is current. The most
    // recently issued principal is the current session; on a tie the header
    // order decides.
    let newestPrincipal: Selected | undefined;
    for (const cookieToken of request.cookiesAll.get(keys.cookie) ?? []) {
      const selected = await readSignedToken(cookieToken, 'cookie');
      if (
        selected &&
        (newestPrincipal === undefined ||
          selected.issuedAt > newestPrincipal.issuedAt)
      ) {
        newestPrincipal = selected;
      }
    }
    if (newestPrincipal) return toResult(newestPrincipal);
    // A stale principal outranks a visitor credential: the holder is signed
    // in and must exchange, not start over.
    if (firstStale) return { success: false, error: 'stale' };

    return (
      (firstProvisional && toResult(firstProvisional)) ??
      firstFailure ?? {
        success: false,
        error: 'not_found',
      }
    );
  }

  const keys = contextTransportKeys(codec);
  const queryKey = keys.query;
  const headerKey = keys.header.toLowerCase();
  const cookieKey = keys.cookie;

  let encoded: string | undefined;
  let source: 'query' | 'header' | 'cookie' | undefined;

  // 1. Try query param first
  if (request.query.has(queryKey)) {
    encoded = request.query.get(queryKey) ?? '';
    source = 'query';
  }

  // 2. Try header
  if (encoded === undefined) {
    const headerValue = request.headers.get(headerKey);
    if (headerValue !== null) {
      encoded = headerValue;
      source = 'header';
    }
  }

  // 3. Try cookie (both scopes now use cookies for persistence)
  if (encoded === undefined && request.cookies.has(cookieKey)) {
    encoded = request.cookies.get(cookieKey) ?? '';
    source = 'cookie';
  }

  // Not found
  if (encoded === undefined || !source) {
    return { success: false, error: 'not_found' };
  }

  // Parse JSON
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch (e) {
    return {
      success: false,
      error: 'parse_error',
      message: e instanceof Error ? e.message : 'Invalid JSON',
    };
  }

  // Validate against schema
  const validation = codec.schema.dataValidator(parsed);
  if (!validation.success) {
    return {
      success: false,
      error: 'validation_error',
      errors: validation.errors,
    };
  }

  return { success: true, value: validation.data, source };
}

/**
 * Result of reading all contexts - includes whether any had errors
 */
export type ReadContextsResult<T extends ContextCodecMap> = {
  /** Context values (defaultValue used for missing/invalid) */
  values: { [K in keyof T]: T[K]['_dataType'] };
  /** Decode warnings keyed by context codec key */
  decodeWarnings: Partial<{ [K in keyof T]: readonly ContextDecodeWarning[] }>;
  /** Any malformed contexts that should be logged/reset */
  errors: Array<{
    codec: string;
    error: 'not_found' | 'parse_error' | 'validation_error';
    details?: unknown;
  }>;
};

/**
 * Read all contexts from a codec map
 *
 * Returns an object with codec keys mapped to their deserialized values.
 * Missing or invalid contexts use the codec's defaultValue.
 * Also returns malformed context errors for logging/reset behavior.
 */
export async function readContextsFromRequest<T extends ContextCodecMap>(
  request: RequestContext,
  codecs: T,
  jwtConfig?: JwtConfig,
): Promise<ReadContextsResult<T>> {
  const decodeWarnings: ReadContextsResult<T>['decodeWarnings'] = {};
  const errors: ReadContextsResult<T>['errors'] = [];
  const values = await mapContextCodecValuesAsync(
    codecs,
    async (key, codec) => {
      const readResult = await readContextFromRequest(
        request,
        codec,
        jwtConfig,
      );
      if (readResult.success) {
        return readResult.value;
      }

      decodeWarnings[key] = [contextDecodeWarningForRead(readResult)];

      if (readResult.error !== 'not_found' && readResult.error !== 'stale') {
        errors.push({
          codec: codec.name,
          error: readResult.error,
          details:
            readResult.error === 'parse_error'
              ? readResult.message
              : readResult.error === 'validation_error'
                ? readResult.errors
                : undefined,
        });
      }

      return codec.defaultValue;
    },
  );

  return { values, decodeWarnings, errors };
}

// ============================================================================
type SignedContextIssuance =
  | Readonly<{ kind: 'absent' }>
  | Readonly<{
      kind: 'issued';
      tokenString: string;
      lifetimeSeconds: number;
    }>;

async function issueSignedContextToken<C extends AnySignedContextCodec>(
  codec: C,
  value: ContextCodecDataType<C>,
  jwtConfig: JwtConfig,
): Promise<SignedContextIssuance> {
  const credential = codec.signing.classify(value);
  if (credential.kind === 'absent') return { kind: 'absent' };

  const lifetimeSeconds = codec.signing.lifetimeSeconds(
    credential,
    signingRuntimeInput(jwtConfig),
  );
  const presented =
    typeof value === 'object' && value !== null
      ? presentedTokens.get(value)
      : undefined;
  if (presented !== undefined)
    return { kind: 'issued', tokenString: presented, lifetimeSeconds };
  const envelope = codec.signing.envelope(credential);
  const result = await issueJWT(
    jwtConfig.secret,
    jwtConfig.issuer,
    codec.signing.subject(credential),
    {
      ...envelope,
      data: JSON.stringify(value),
    },
    lifetimeSeconds / 60,
  );
  return { kind: 'issued', tokenString: result.tokenString, lifetimeSeconds };
}

export async function encodeContextValueForTransport<C extends AnyContextCodec>(
  codec: C,
  value: ContextCodecDataType<C>,
  jwtConfig?: JwtConfig,
): Promise<string | undefined> {
  if (codec.secure === 'signed') {
    if (!jwtConfig) {
      throw new Error(
        `Cannot encode signed context codec without jwtConfig: ${codec.name}`,
      );
    }
    const issuance = await issueSignedContextToken(codec, value, jwtConfig);
    return issuance.kind === 'issued' ? issuance.tokenString : undefined;
  }

  if (value === undefined) return undefined;
  return JSON.stringify(value);
}

export async function createContextStorageSnapshot<
  T extends ContextCodecMap,
>(args: {
  appName: string;
  codecs: T;
  scope: PersistentContextScope;
  values: Partial<{ [K in keyof T]: T[K]['_dataType'] }>;
  jwtConfig?: JwtConfig;
}): Promise<InitialStorageData> {
  const snapshot: InitialStorageData = {};
  await forEachContextCodec(args.codecs, async (key, codec) => {
    if (codec.scope !== args.scope || !Object.hasOwn(args.values, key)) {
      return;
    }
    const suppliedValue = args.values[key];
    const value =
      suppliedValue === undefined && codec.secure === 'signed'
        ? codec.defaultValue
        : suppliedValue;
    if (value === undefined) return;
    const encoded = await encodeContextValueForTransport(
      codec,
      value,
      args.jwtConfig,
    );
    if (encoded !== undefined) {
      snapshot[createContextStorageKey(args.appName, args.scope, codec.name)] =
        encoded;
    }
  });
  return snapshot;
}

export async function createContextStorageSnapshots<
  T extends ContextCodecMap,
>(args: {
  appName: string;
  codecs: T;
  session: Partial<{ [K in keyof T]: T[K]['_dataType'] }>;
  device: Partial<{ [K in keyof T]: T[K]['_dataType'] }>;
  jwtConfig?: JwtConfig;
}): Promise<{ session: InitialStorageData; device: InitialStorageData }> {
  const [session, device] = await Promise.all([
    createContextStorageSnapshot({
      appName: args.appName,
      codecs: args.codecs,
      scope: 'session',
      values: args.session,
      jwtConfig: args.jwtConfig,
    }),
    createContextStorageSnapshot({
      appName: args.appName,
      codecs: args.codecs,
      scope: 'device',
      values: args.device,
      jwtConfig: args.jwtConfig,
    }),
  ]);
  return { session, device };
}

// ============================================================================
// Write Context
// ============================================================================

export async function writeContextToResponse<C extends AnyContextCodec>(
  response: ResponseContext,
  codec: C,
  value: ContextCodecDataType<C>,
  jwtConfig: JwtConfig | undefined,
  options: WriteContextTransportOptions,
): Promise<void> {
  if (codec.scope === 'response') return;
  const keys = contextTransportKeys(codec);
  if (codec.secure === 'signed') {
    if (!jwtConfig) {
      throw new Error(
        `Cannot write signed context codec without jwtConfig: ${codec.name}`,
      );
    }
    const issuance = await issueSignedContextToken(codec, value, jwtConfig);
    if (issuance.kind === 'absent') {
      deleteContext(response, codec, jwtConfig, options);
      return;
    }
    const cookieDomain = jwtConfig.cookieDomains?.[options.hostname];
    const cookieSecure = resolveCookieSecure(jwtConfig);
    response.setHeader(keys.header, issuance.tokenString);
    response.setHeader(keys.mirrorHeader, issuance.tokenString);
    if (cookieDomain !== undefined) {
      response.appendHeader(
        'Set-Cookie',
        `${keys.cookie}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; ${
          cookieSecure
            ? 'Secure; HttpOnly; SameSite=None'
            : 'HttpOnly; SameSite=Lax'
        }`,
      );
    }
    response.setCookie(keys.cookie, issuance.tokenString, {
      httpOnly: true,
      secure: cookieSecure,
      sameSite: cookieSecure ? 'none' : 'lax',
      path: '/',
      maxAge: issuance.lifetimeSeconds,
      domain: cookieDomain,
    });
    return;
  }
  const encoded = JSON.stringify(value);
  response.setHeader(keys.header, encoded);
  response.setCookie(keys.cookie, encoded, {
    httpOnly: codec.scope === 'session',
    secure: resolveCookieSecure(jwtConfig),
    sameSite: 'lax',
    path: '/',
    ...(codec.scope === 'device' ? { maxAge: 60 * 60 * 24 * 365 } : {}),
  });
}

export async function writeContextsToResponse<T extends ContextCodecMap>(
  response: ResponseContext,
  codecs: T,
  values: Partial<{ [K in keyof T]: T[K]['_dataType'] }>,
  jwtConfig: JwtConfig | undefined,
  options: WriteContextTransportOptions,
): Promise<void> {
  await forEachContextCodec(codecs, async (key, codec) => {
    if (!Object.hasOwn(values, key)) return;
    const suppliedValue = values[key];
    const value =
      suppliedValue === undefined && codec.secure === 'signed'
        ? codec.defaultValue
        : suppliedValue;
    if (value === undefined) return;
    await writeContextToResponse(response, codec, value, jwtConfig, options);
  });
}

export function deleteContext(
  response: ResponseContext,
  codec: AnyContextCodec,
  jwtConfig: JwtConfig | undefined,
  options: WriteContextTransportOptions,
): void {
  if (codec.scope === 'response') return;
  const keys = contextTransportKeys(codec);
  const cookieDomain = jwtConfig?.cookieDomains?.[options.hostname];
  response.deleteCookie(keys.cookie, { path: '/', domain: cookieDomain });
  if (codec.secure === 'signed' && cookieDomain !== undefined) {
    response.appendHeader(
      'Set-Cookie',
      `${keys.cookie}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; ${
        resolveCookieSecure(jwtConfig)
          ? 'Secure; HttpOnly; SameSite=None'
          : 'HttpOnly; SameSite=Lax'
      }`,
    );
  }
}
