import type {
  AnyContextCodec,
  ContextCodecDataType,
  ContextCodecMap,
  ContextCodecMapDataTypes,
  ContextCodecResult,
  ContextDecodeFailure,
  ReadContextFn,
} from './context-codec';
import {
  createContextStorageKey,
  type InitialStorageData,
} from './fetch-provider';

type ContextValue<C extends AnyContextCodec> = {
  value: ContextCodecDataType<C>;
  result: ContextCodecResult<C>;
};

export type ContextRuntimeDeps<M extends ContextCodecMap = ContextCodecMap> = {
  appName: string;
  contextCodecs: M;
  readContext?: ReadContextFn;
  initialSessionStorage?: InitialStorageData;
  initialDeviceStorage?: InitialStorageData;
};

export type FullContextRuntimeDeps<
  M extends ContextCodecMap = ContextCodecMap,
> = ContextRuntimeDeps<M>;

export type ContextPair<
  M extends ContextCodecMap = ContextCodecMap,
  K extends Extract<keyof M, string> = Extract<keyof M, string>,
> = {
  ctx: { [P in K]: ContextCodecDataType<M[P]> };
  ctxResult: { [P in K]: ContextCodecResult<M[P]> };
};

export type DecodedContextValues<M extends ContextCodecMap> = Partial<
  ContextCodecMapDataTypes<M>
>;

function getCodec<
  M extends ContextCodecMap,
  K extends Extract<keyof M, string>,
>(map: M, key: K): M[K] {
  return map[key];
}

export function buildContextDefault<C extends AnyContextCodec>(
  codec: C,
): ContextValue<C> {
  const value = codec.defaultValue;
  return {
    value,
    result: {
      type: 'Ok',
      value,
      decodeWarnings: [{ type: 'ContextNotFound' }],
      warnings: [],
    },
  };
}

function buildDecodedContextValue<C extends AnyContextCodec>(
  value: ContextCodecDataType<C>,
): ContextValue<C> {
  return {
    value,
    result: {
      type: 'Ok',
      value,
      decodeWarnings: [],
      warnings: [],
    },
  };
}
function setContextPairValue<
  M extends ContextCodecMap,
  K extends Extract<keyof M, string>,
>(
  ctx: Partial<ContextPair<M, Extract<keyof M, string>>['ctx']>,
  ctxResult: Partial<ContextPair<M, Extract<keyof M, string>>['ctxResult']>,
  key: K,
  contextValue: ContextValue<M[K]>,
): void {
  ctx[key] = contextValue.value;
  ctxResult[key] = contextValue.result;
}

export function buildContextDecodeFailure<C extends AnyContextCodec>(
  codec: C,
  failure: ContextDecodeFailure,
): ContextValue<C> {
  const value = codec.defaultValue;
  if (failure.type === 'ContextParseError') {
    return {
      value,
      result: {
        type: 'Err',
        value,
        decodeWarnings: [failure],
        warnings: [],
        error: failure,
      },
    };
  }

  return {
    value,
    result: {
      type: 'Err',
      value,
      decodeWarnings: [failure],
      warnings: [],
      error: failure,
    },
  };
}

export function buildValidatedContextValue<C extends AnyContextCodec>(
  codec: C,
  value: unknown,
): ContextValue<C> {
  const validation = codec.schema.dataValidator(value);
  if (!validation.success) {
    return buildContextDecodeFailure(codec, {
      type: 'ContextValidationError',
      errors: validation.errors,
    });
  }
  return {
    value: validation.data,
    result: {
      type: 'Ok',
      value: validation.data,
      decodeWarnings: [],
      warnings: [],
    },
  };
}

export function buildContextFromPreparedStorageValue<C extends AnyContextCodec>(
  codec: C,
  encoded: string,
): ContextValue<C> {
  if (codec.secure === 'signed') {
    return buildContextDecodeFailure(codec, {
      type: 'ContextParseError',
      message: `Signed context "${codec.name}" requires a codec-aware readContext decoder`,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch (error) {
    return buildContextDecodeFailure(codec, {
      type: 'ContextParseError',
      message: error instanceof Error ? error.message : 'Invalid JSON',
    });
  }

  return buildValidatedContextValue(codec, parsed);
}

function readPreparedContextValue<C extends AnyContextCodec>(
  codec: C,
  deps: ContextRuntimeDeps<ContextCodecMap>,
): ContextValue<C> {
  if (codec.scope === 'response') {
    return buildContextDefault(codec);
  }

  const scopeData =
    codec.scope === 'session'
      ? (deps.initialSessionStorage ?? {})
      : (deps.initialDeviceStorage ?? {});
  const scopedKey = createContextStorageKey(
    deps.appName,
    codec.scope,
    codec.name,
  );
  const encoded = scopeData[scopedKey];

  return encoded === undefined
    ? buildContextDefault(codec)
    : buildContextFromPreparedStorageValue(codec, encoded);
}

function readContextValue<C extends AnyContextCodec>(
  codec: C,
  deps: ContextRuntimeDeps<ContextCodecMap>,
): ContextValue<C> {
  if (!deps.readContext) {
    return readPreparedContextValue(codec, deps);
  }

  const result = deps.readContext(deps.appName, codec);
  if (result === undefined) {
    return buildContextDefault(codec);
  }

  return {
    value: result.value,
    result,
  };
}

function buildContextPairForKeys<
  M extends ContextCodecMap,
  const Keys extends readonly Extract<keyof M, string>[],
>(
  selectedKeys: Keys,
  deps: ContextRuntimeDeps<M>,
  readValue: <C extends AnyContextCodec>(
    codec: C,
    deps: ContextRuntimeDeps<ContextCodecMap>,
  ) => ContextValue<C>,
): ContextPair<M, Keys[number]> {
  const ctx: Partial<{ [P in Keys[number]]: ContextCodecDataType<M[P]> }> = {};
  const ctxResult: Partial<{ [P in Keys[number]]: ContextCodecResult<M[P]> }> =
    {};

  for (const key of selectedKeys) {
    const codec = getCodec(deps.contextCodecs, key);
    const contextValue = readValue(codec, deps);
    ctx[key] = contextValue.value;
    ctxResult[key] = contextValue.result;
  }

  return {
    ctx: ctx as { [P in Keys[number]]: ContextCodecDataType<M[P]> },
    ctxResult: ctxResult as { [P in Keys[number]]: ContextCodecResult<M[P]> },
  };
}

export function buildContextPairFromPreparedStorage<
  M extends ContextCodecMap,
  const Keys extends readonly Extract<keyof M, string>[],
>(
  selectedKeys: Keys,
  deps: ContextRuntimeDeps<M>,
): ContextPair<M, Keys[number]> {
  return buildContextPairForKeys(selectedKeys, deps, readPreparedContextValue);
}

export function buildContextPairFromReadContext<
  M extends ContextCodecMap,
  const Keys extends readonly Extract<keyof M, string>[],
>(
  selectedKeys: Keys,
  deps: ContextRuntimeDeps<M>,
): ContextPair<M, Keys[number]> {
  return buildContextPairForKeys(selectedKeys, deps, readContextValue);
}

export function buildFullContextPair<M extends ContextCodecMap>(
  deps: FullContextRuntimeDeps<M>,
): ContextPair<M, Extract<keyof M, string>> {
  const selectedKeys = Object.keys(deps.contextCodecs) as Array<
    Extract<keyof M, string>
  >;
  return buildContextPairFromReadContext(selectedKeys, deps);
}

export function buildContextPairFromDecodedValues<M extends ContextCodecMap>(
  contextCodecs: M,
  decodedValues: DecodedContextValues<M>,
): ContextPair<M, Extract<keyof M, string>> {
  const ctx: Partial<ContextPair<M, Extract<keyof M, string>>['ctx']> = {};
  const ctxResult: Partial<
    ContextPair<M, Extract<keyof M, string>>['ctxResult']
  > = {};

  const setDecodedValue = <K extends Extract<keyof M, string>>(
    key: K,
  ): void => {
    const codec = getCodec(contextCodecs, key);
    if (Object.hasOwn(decodedValues, key)) {
      const value = decodedValues[key];
      setContextPairValue(
        ctx,
        ctxResult,
        key,
        value === undefined
          ? buildContextDefault(codec)
          : buildDecodedContextValue<M[K]>(value),
      );
      return;
    }

    setContextPairValue(ctx, ctxResult, key, buildContextDefault(codec));
  };

  for (const key of Object.keys(contextCodecs) as Array<
    Extract<keyof M, string>
  >) {
    setDecodedValue(key);
  }

  return { ctx, ctxResult } as ContextPair<M, Extract<keyof M, string>>;
}

export function buildSelectedContextPair<
  M extends ContextCodecMap,
  const Keys extends readonly Extract<keyof M, string>[],
>(
  selectedKeys: Keys,
  deps: ContextRuntimeDeps<M>,
): ContextPair<M, Keys[number]> {
  return buildContextPairFromReadContext(selectedKeys, deps);
}
