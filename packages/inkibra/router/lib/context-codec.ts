/**
 * Context Codec - unified context definition
 *
 * A ContextCodec defines:
 * - Identity: name and storage scope
 * - Schema: validator for data type + typed warning/error channels
 * - Security: whether to sign the context (JWT)
 * - Optional enforcement rules that can emit warnings/errors
 */

import type { IValidation } from 'typia/lib/module';
import type { ContextSchema } from './context-schema';
import type { Result } from './result';
import type { StorageScope } from './transport';

// ============================================================================
// Security and transport
// ============================================================================

export type ContextSecurityMode = 'signed';

export type ContextTransportKeys = Readonly<{
  query: string;
  header: string;
  mirrorHeader: string;
  cookie: string;
}>;

/**
 * The sole context-channel derivation. `auth` retains its established wire;
 * every other persistent codec receives an isolated, scope-qualified channel.
 */
export function contextTransportKeys(
  codec: Pick<AnyContextCodec, 'name' | 'scope' | 'secure'>,
): ContextTransportKeys {
  if (codec.name === 'auth') {
    return {
      query: 'authorization',
      header: 'Authorization',
      mirrorHeader: 'X-Use-Authorization',
      cookie: 'Authorization',
    };
  }

  const scope = codec.scope === 'device' ? 'device' : 'session';
  const name = codec.name.toLowerCase();
  return {
    query: `ctx-${scope}-${name}`,
    header: `X-${scope === 'session' ? 'Session' : 'Device'}-${name}`,
    mirrorHeader: `X-Use-${scope === 'session' ? 'Session' : 'Device'}-${name}`,
    cookie: `ctx-${scope}-${name}`,
  };
}

// ============================================================================
// Decode / Enforce Result Types
// ============================================================================

/**
 * Non-terminal framework-generated decode notice for context reads.
 */
export type ContextDecodeNotice =
  | { type: 'ContextNotFound' }
  /**
   * A verified principal credential is older than its codec's trust window.
   * The context resolves to its default; the holder must exchange the
   * credential at a route whose codec trusts it for its whole lifetime.
   */
  | { type: 'ContextStale' };

/**
 * Terminal framework-generated decode failure for context reads.
 */
export type ContextDecodeFailure =
  | { type: 'ContextParseError'; message: string }
  | { type: 'ContextValidationError'; errors: IValidation.IError[] };

/**
 * Framework-generated decode history entry for context reads.
 */
export type ContextDecodeWarning = ContextDecodeNotice | ContextDecodeFailure;

/**
 * Decision returned from a context enforcer.
 */
export type ContextEnforceDecision<TData, TWarning, TError> =
  | { action: 'success'; value?: TData }
  | { action: 'warning'; warning: TWarning; value?: TData }
  | { action: 'warning_default'; warning: TWarning; defaultValue?: TData }
  | { action: 'error'; error: TError; value?: TData };

/**
 * Context enforcer.
 *
 * Enforcers run after decode/default resolution and can attach warnings or emit
 * a terminal context error.
 */
type BivariantHandler<TInput, TOutput> = {
  bivarianceHack(input: TInput): TOutput;
}['bivarianceHack'];

export type ContextEnforcer<TData, TWarning, TError> = BivariantHandler<
  {
    value: TData;
    defaultValue: TData;
    decodeWarnings: readonly ContextDecodeNotice[];
    warningsSoFar: readonly TWarning[];
  },
  | ContextEnforceDecision<TData, TWarning, TError>
  | Result<TData, TError>
  | Promise<
      ContextEnforceDecision<TData, TWarning, TError> | Result<TData, TError>
    >
>;

type ContextOkResult<TData, TWarning> = {
  type: 'Ok';
  value: TData;
  decodeWarnings: readonly ContextDecodeNotice[];
  warnings: readonly TWarning[];
};

type ContextDomainErrorResult<TData, TWarning, TError> = {
  type: 'Err';
  value: TData;
  decodeWarnings: readonly ContextDecodeNotice[];
  warnings: readonly TWarning[];
  error: TError;
};
type ContextParseDecodeFailure = Extract<
  ContextDecodeFailure,
  { type: 'ContextParseError' }
>;

type ContextValidationDecodeFailure = Extract<
  ContextDecodeFailure,
  { type: 'ContextValidationError' }
>;

type ContextDecodeFailureResult<TData, TWarning> =
  | {
      type: 'Err';
      value: TData;
      decodeWarnings: readonly [
        ContextParseDecodeFailure,
        ...ContextParseDecodeFailure[],
      ];
      warnings: readonly TWarning[];
      error: ContextParseDecodeFailure;
    }
  | {
      type: 'Err';
      value: TData;
      decodeWarnings: readonly [
        ContextValidationDecodeFailure,
        ...ContextValidationDecodeFailure[],
      ];
      warnings: readonly TWarning[];
      error: ContextValidationDecodeFailure;
    };

/**
 * Handler/page-facing context result for one codec.
 */
export type ContextResult<TData, TWarning, TError> =
  | ContextOkResult<TData, TWarning>
  | ContextDomainErrorResult<TData, TWarning, TError>
  | ContextDecodeFailureResult<TData, TWarning>;

/**
 * Symbol used internally to attach decode warnings to raw execute context.
 */
/**
 * Response header naming the signed contexts a request presented stale
 * (`ContextStale`). A client exchanges those credentials and retries.
 */
export const STALE_CONTEXT_HEADER = 'X-Context-Stale';

export const CONTEXT_DECODE_WARNINGS_SYMBOL = Symbol.for(
  '@inkibra/router/contextDecodeWarnings',
);

// ============================================================================
// Context Codec Types
// ============================================================================

export type ContextCredentialClass<TData> =
  | Readonly<{ kind: 'absent' }>
  | Readonly<{ kind: 'provisional'; value: TData }>
  | Readonly<{ kind: 'principal'; value: NonNullable<TData> }>;

export type ContextCredential<TData> = Exclude<
  ContextCredentialClass<TData>,
  { kind: 'absent' }
>;

export type ContextSigningRuntimeInput = Readonly<{
  provisionalValiditySeconds: number;
  principalValiditySeconds: number;
  /**
   * How long after issuance the host trusts a principal credential on routes
   * that do not exchange it. Equal to `principalValiditySeconds` when the
   * host sets no shorter window.
   */
  principalTrustSeconds: number;
}>;

export type ContextSigningPolicy<
  TData,
  TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
> = Readonly<{
  classify: (data: TData) => TClassification;
  subject: (credential: Exclude<TClassification, { kind: 'absent' }>) => string;
  lifetimeSeconds: (
    credential: Exclude<TClassification, { kind: 'absent' }>,
    runtime: ContextSigningRuntimeInput,
  ) => number;
  envelope: (
    credential: Exclude<TClassification, { kind: 'absent' }>,
  ) => Readonly<{ contextType: string; session: string }>;
  /**
   * Seconds after issuance a verified principal is trusted. Older principals
   * decode as `ContextStale`. Omitted: trusted for the token's lifetime.
   */
  principalTrustSeconds?: (
    credential: Extract<TClassification, { kind: 'principal' }>,
    runtime: ContextSigningRuntimeInput,
  ) => number;
}>;

export type ContextSecurityConfig<
  TData,
  TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
> =
  | Readonly<{
      secure: 'signed';
      signing: ContextSigningPolicy<TData, TClassification>;
    }>
  | Readonly<{ secure?: undefined; signing?: never }>;

/**
 * Context codec - defines context identity, schema, security, and enforcers.
 */
export type ContextCodec<
  TName extends string,
  TScope extends StorageScope,
  TData,
  TWarning,
  TError,
  TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
> = Readonly<
  {
    name: TName;
    scope: TScope;
    schema: ContextSchema<TData, TWarning, TError>;
    defaultValue: TData;
    enforcers: readonly ContextEnforcer<TData, TWarning, TError>[];
    _dataType: TData;
    _warningType: TWarning;
    _errorType: TError;
  } & ContextSecurityConfig<TData, TClassification>
>;

export type SignedContextCodec<
  TName extends string,
  TScope extends StorageScope,
  TData,
  TWarning,
  TError,
  TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
> = ContextCodec<TName, TScope, TData, TWarning, TError, TClassification> &
  Extract<ContextSecurityConfig<TData, TClassification>, { secure: 'signed' }>;

export type PlainContextCodec<
  TName extends string,
  TScope extends StorageScope,
  TData,
  TWarning,
  TError,
  TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
> = ContextCodec<TName, TScope, TData, TWarning, TError, TClassification> &
  Extract<
    ContextSecurityConfig<TData, TClassification>,
    { secure?: undefined }
  >;

// ============================================================================
// Lowercase Name Enforcement
// ============================================================================

/**
 * Type constraint that ensures a string is lowercase (or kebab-case).
 */
export type LowercaseName<S extends string> =
  Lowercase<S> extends S ? S : never;

// ============================================================================
// Context Codec Factory
// ============================================================================

/**
 * Configuration for creating a context codec.
 */
export type ContextCodecConfig<
  TName extends string,
  TScope extends StorageScope,
  TData,
  TWarning,
  TError,
  TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
> = Readonly<
  {
    name: LowercaseName<TName>;
    scope: TScope;
    schema: ContextSchema<TData, TWarning, TError>;
    defaultValue: TData;
    enforce?:
      | ContextEnforcer<TData, TWarning, TError>
      | readonly ContextEnforcer<TData, TWarning, TError>[];
  } & ContextSecurityConfig<TData, TClassification>
>;

export function createContextCodec<
  TName extends string,
  const TScope extends StorageScope,
  TData,
  TWarning = never,
  TError = never,
  const TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
>(
  config: ContextCodecConfig<
    TName,
    TScope,
    TData,
    TWarning,
    TError,
    TClassification
  > &
    Extract<
      ContextSecurityConfig<TData, TClassification>,
      { secure: 'signed' }
    >,
): SignedContextCodec<TName, TScope, TData, TWarning, TError, TClassification>;
export function createContextCodec<
  TName extends string,
  const TScope extends StorageScope,
  TData,
  TWarning = never,
  TError = never,
  const TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
>(
  config: ContextCodecConfig<
    TName,
    TScope,
    TData,
    TWarning,
    TError,
    TClassification
  > &
    Extract<
      ContextSecurityConfig<TData, TClassification>,
      { secure?: undefined }
    >,
): PlainContextCodec<TName, TScope, TData, TWarning, TError, TClassification>;
export function createContextCodec<
  TName extends string,
  const TScope extends StorageScope,
  TData,
  TWarning = never,
  TError = never,
  const TClassification extends ContextCredentialClass<TData> =
    ContextCredentialClass<TData>,
>(
  config: ContextCodecConfig<
    TName,
    TScope,
    TData,
    TWarning,
    TError,
    TClassification
  >,
): ContextCodec<TName, TScope, TData, TWarning, TError, TClassification> {
  if (config.name !== config.name.toLowerCase()) {
    throw new Error(
      `Context codec name must be lowercase (got "${config.name}"). ` +
        `Use kebab-case for multi-word names (e.g., "user-prefs" instead of "userPrefs").`,
    );
  }

  const enforcers = config.enforce
    ? Array.isArray(config.enforce)
      ? config.enforce
      : [config.enforce]
    : [];

  return {
    ...config,
    enforcers,
    _dataType: undefined as unknown as TData,
    _warningType: undefined as unknown as TWarning,
    _errorType: undefined as unknown as TError,
  };
}

/**
 * Add a route-specific enforcer to a codec.
 */
export function enforce<C extends AnyContextCodec>(
  codec: C,
  enforcer: ContextEnforcer<
    ContextCodecDataType<C>,
    ContextCodecWarningType<C>,
    ContextCodecErrorType<C>
  >,
): C {
  return {
    ...codec,
    enforcers: [...codec.enforcers, enforcer],
  } as C;
}

// ============================================================================
// Type Extraction Utilities
// ============================================================================

/**
 * Extract the name type from a ContextCodec
 */
export type ContextCodecName<T> =
  T extends Readonly<{
    name: infer TName extends string;
  }>
    ? TName
    : never;

/**
 * Extract the scope type from a ContextCodec
 */
export type ContextCodecScope<T> =
  T extends Readonly<{
    scope: infer TScope extends StorageScope;
  }>
    ? TScope
    : never;

/**
 * Extract the data type from a ContextCodec
 */
export type ContextCodecDataType<T> =
  T extends Readonly<{
    _dataType: infer TData;
  }>
    ? TData
    : never;

/**
 * Extract the warning type from a ContextCodec
 */
export type ContextCodecWarningType<T> =
  T extends Readonly<{
    _warningType: infer TWarning;
  }>
    ? TWarning
    : never;

/**
 * Extract the error type from a ContextCodec
 */
export type ContextCodecErrorType<T> =
  T extends Readonly<{
    _errorType: infer TError;
  }>
    ? TError
    : never;

/**
 * Broad signed/plain codec aliases keep security as the top-level
 * discriminant while preserving structural compatibility for map constraints.
 */
// eslint-disable-next-line typescript/no-explicit-any -- Broad compatibility for structural map constraints
export type AnySignedContextCodec = SignedContextCodec<
  string,
  StorageScope,
  any,
  any,
  any,
  any
>;
// eslint-disable-next-line typescript/no-explicit-any -- Broad compatibility for structural map constraints
export type AnyPlainContextCodec = PlainContextCodec<
  string,
  StorageScope,
  any,
  any,
  any,
  any
>;
export type AnyContextCodec = AnySignedContextCodec | AnyPlainContextCodec;

export type ContextCodecResult<C extends AnyContextCodec> = ContextResult<
  ContextCodecDataType<C>,
  ContextCodecWarningType<C>,
  ContextCodecErrorType<C>
>;

export type ReadContextFn = <C extends AnyContextCodec>(
  appName: string,
  codec: C,
) => ContextCodecResult<C> | undefined;

/**
 * Map of context codecs (for route definitions)
 */
export type ContextCodecMap = Record<string, AnyContextCodec>;

/**
 * Validated context codec map - ensures keys match codec names.
 */
export type ValidatedContextCodecMap<T extends ContextCodecMap> = {
  [K in keyof T]: T[K] extends ContextCodec<
    infer N,
    infer S,
    infer D,
    infer W,
    infer E,
    infer C
  >
    ? K extends N
      ? ContextCodec<N, S, D, W, E, C>
      : never
    : never;
};

type InvalidContextCodecMapKeys<T extends ContextCodecMap> = {
  [K in keyof T]: K extends T[K]['name'] ? never : K;
}[keyof T];

/**
 * Assert that every codec map key matches its codec's declared name.
 */
export type AssertValidCodecMap<T extends ContextCodecMap> = [
  InvalidContextCodecMapKeys<T>,
] extends [never]
  ? unknown
  : never;

/**
 * Extract context data types from a codec map.
 */
export type ContextCodecMapDataTypes<T extends ContextCodecMap> = {
  [K in keyof T]: ContextCodecDataType<T[K]>;
};

/**
 * Visit every codec without erasing the relation between its map key and value.
 *
 * `Object.keys` cannot express this relation itself; this owner boundary
 * records the fact that it enumerates the map's own keys and values.
 */
export async function forEachContextCodec<T extends ContextCodecMap>(
  codecs: T,
  visit: <K extends Extract<keyof T, string>>(
    key: K,
    codec: T[K],
  ) => void | Promise<void>,
): Promise<void> {
  for (const key of Object.keys(codecs) as Array<Extract<keyof T, string>>) {
    await visit(key, codecs[key]);
  }
}

/**
 * Construct a complete value map from asynchronous codec reads.
 *
 * The callback remains generic over one map key, preserving the codec/value
 * correlation through reads instead of accumulating into an untyped record.
 */
export async function mapContextCodecValuesAsync<T extends ContextCodecMap>(
  codecs: T,
  map: <K extends Extract<keyof T, string>>(
    key: K,
    codec: T[K],
  ) => Promise<ContextCodecDataType<T[K]>>,
): Promise<ContextCodecMapDataTypes<T>> {
  const values = {} as ContextCodecMapDataTypes<T>;
  await forEachContextCodec(codecs, async (key, codec) => {
    values[key] = await map(key, codec);
  });
  return values;
}

export type ContextCodecMapDataTypesByScope<
  T extends ContextCodecMap,
  TScope extends StorageScope,
> = {
  [
    K in keyof T as T[K]['scope'] extends TScope ? K : never
  ]: ContextCodecDataType<T[K]>;
};

export type ContextCodecMapNonResponseDataTypes<T extends ContextCodecMap> = {
  [
    K in keyof T as T[K]['scope'] extends 'response' ? never : K
  ]: ContextCodecDataType<T[K]>;
};

export type ContextCodecMapContextType<C extends ContextCodecMap | undefined> =
  C extends ContextCodecMap
    ? ContextCodecMapNonResponseDataTypes<C>
    : Record<string, never>;

/**
 * Codecs whose values a browser execution may supply directly. Signed values
 * are transport-owned credentials and response values never enter requests.
 */
export type ContextCodecMapPlainNonResponseCodecs<T extends ContextCodecMap> = {
  [
    K in keyof T as T[K]['scope'] extends 'response'
      ? never
      : [T[K]['secure']] extends [undefined]
        ? K
        : never
  ]: T[K];
};

export type ContextCodecMapPlainNonResponseDataTypes<
  T extends ContextCodecMap,
> = ContextCodecMapDataTypes<ContextCodecMapPlainNonResponseCodecs<T>>;

/**
 * Extract context warning types from a codec map (union of all warnings).
 */
export type ContextCodecMapWarningTypes<T extends ContextCodecMap> = {
  [K in keyof T]: ContextCodecWarningType<T[K]>;
}[keyof T];

/**
 * Extract context error types from a codec map (union of all errors).
 */
export type ContextCodecMapErrorTypes<T extends ContextCodecMap> = {
  [K in keyof T]: ContextCodecErrorType<T[K]>;
}[keyof T];

/**
 * Extract context result types from a codec map.
 */
export type ContextCodecMapResultTypes<T extends ContextCodecMap> = {
  [K in keyof T]: ContextCodecResult<T[K]>;
};

/**
 * Decode warnings map keyed by codec key.
 */
export type ContextDecodeWarningsByCodec<T extends ContextCodecMap> = Partial<{
  [K in keyof T]: readonly ContextDecodeWarning[];
}>;

function isResult<TData, TError>(
  input: unknown,
): input is Result<TData, TError> {
  return (
    typeof input === 'object' &&
    input !== null &&
    'type' in input &&
    ((input as { type: string }).type === 'Ok' ||
      (input as { type: string }).type === 'Err')
  );
}

/**
 * Resolve one codec value + decode warnings into handler/page-facing ContextResult.
 */
export async function resolveContextResult<
  TName extends string,
  TScope extends StorageScope,
  TData,
  TWarning,
  TError,
  TClassification extends ContextCredentialClass<TData>,
>(
  codec: ContextCodec<TName, TScope, TData, TWarning, TError, TClassification>,
  input: {
    value: TData | undefined;
    decodeWarnings?: readonly ContextDecodeWarning[];
  },
): Promise<ContextResult<TData, TWarning, TError>> {
  let value = input.value === undefined ? codec.defaultValue : input.value;
  const decodeWarnings: readonly ContextDecodeWarning[] =
    input.decodeWarnings ??
    (input.value === undefined ? [{ type: 'ContextNotFound' }] : []);
  const decodeNotices: ContextDecodeNotice[] = [];
  for (const decodeWarning of decodeWarnings) {
    if (
      decodeWarning.type === 'ContextNotFound' ||
      decodeWarning.type === 'ContextStale'
    ) {
      decodeNotices.push(decodeWarning);
      continue;
    }

    if (decodeWarning.type === 'ContextParseError') {
      return {
        type: 'Err',
        value: codec.defaultValue,
        decodeWarnings: [decodeWarning],
        warnings: [],
        error: decodeWarning,
      };
    }

    return {
      type: 'Err',
      value: codec.defaultValue,
      decodeWarnings: [decodeWarning],
      warnings: [],
      error: decodeWarning,
    };
  }

  const warnings: TWarning[] = [];

  for (const enforcer of codec.enforcers) {
    const rawDecision = await enforcer({
      value,
      defaultValue: codec.defaultValue,
      decodeWarnings: decodeNotices,
      warningsSoFar: warnings,
    });

    const decision: ContextEnforceDecision<TData, TWarning, TError> = isResult(
      rawDecision,
    )
      ? rawDecision.type === 'Ok'
        ? { action: 'success', value: rawDecision.value }
        : { action: 'error', error: rawDecision.error }
      : rawDecision;

    if (decision.action === 'success') {
      if (decision.value !== undefined) {
        value = decision.value;
      }
      continue;
    }

    if (decision.action === 'warning') {
      warnings.push(decision.warning);
      if (decision.value !== undefined) {
        value = decision.value;
      }
      continue;
    }

    if (decision.action === 'warning_default') {
      warnings.push(decision.warning);
      value = decision.defaultValue ?? codec.defaultValue;
      continue;
    }

    if (decision.action === 'error') {
      if (decision.value !== undefined) {
        value = decision.value;
      }

      return {
        type: 'Err',
        value,
        decodeWarnings: decodeNotices,
        warnings,
        error: decision.error,
      };
    }
  }

  return {
    type: 'Ok',
    value,
    decodeWarnings: decodeNotices,
    warnings,
  };
}
