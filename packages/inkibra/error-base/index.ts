/**
 * A generic error descriptor.
 */
export type ErrorDescriptor<
  Code extends string,
  Message extends string,
  Data,
> = {
  /**
   * The error code.
   */
  code: Code;
  /**
   * The error message.
   */
  message: Message;
  /**
   * The error data.
   */
  data: Data;
  /**
   * Optional original error that caused this error.
   */
  causedBy?: unknown;
};

export type SerializedErrorValue =
  | null
  | boolean
  | number
  | string
  | SerializedErrorValue[]
  | { [key: string]: SerializedErrorValue };

export type SerializedError = {
  name: string;
  message: string;
  stack?: string;
  code?: string;
  status?: number;
  data?: SerializedErrorValue;
  cause?: SerializedError;
  errors?: SerializedError[];
};

const MAX_SERIALIZED_ERROR_DEPTH = 8;

const OPAQUE_OBJECT_TEXT = '[object Object]';
const MAX_STRINGIFIED_OBJECT_LENGTH = 2_000;

/**
 * A thrown value as text. A plain object, whose `String()` says nothing, is
 * printed as its own properties' JSON, within the caller's traversal: the same
 * `seen` set and depth, so a cycle through objects and errors still ends.
 * Without a traversal (a getter's own failure) it is not expanded.
 */
function stringifyUnknown(
  value: unknown,
  traversal?: { readonly seen: WeakSet<object>; readonly depth: number },
): string {
  try {
    const stringified = String(value);
    if (
      stringified === OPAQUE_OBJECT_TEXT &&
      typeof value === 'object' &&
      value !== null &&
      traversal !== undefined
    ) {
      const properties: { [key: string]: SerializedErrorValue } = {};
      for (const key of Object.keys(value))
        properties[key] = serializeValue(
          readProperty(value, key),
          traversal.seen,
          traversal.depth + 1,
        );
      const json = safeStringify(properties);
      return json.length > MAX_STRINGIFIED_OBJECT_LENGTH
        ? `${json.slice(0, MAX_STRINGIFIED_OBJECT_LENGTH)}…`
        : json;
    }
    return stringified === '' ? '[empty thrown value]' : stringified;
  } catch {
    return '[unprintable thrown value]';
  }
}

function readProperty(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key);
  } catch (error) {
    return `[property ${key} threw: ${stringifyUnknown(error)}]`;
  }
}

function getErrorName(error: object, name: unknown, code: unknown): string {
  if (typeof name === 'string' && name !== '') return name;
  if (typeof code === 'string' && code !== '') return 'ErrorDescriptor';
  const constructor = readProperty(error, 'constructor');
  if (typeof constructor !== 'object' || constructor === null) {
    return 'UnknownError';
  }
  const constructorName = readProperty(constructor, 'name');
  return typeof constructorName === 'string' && constructorName !== ''
    ? constructorName
    : 'UnknownError';
}

function serializeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): SerializedErrorValue {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    return value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'undefined') return '[undefined]';
  if (typeof value === 'function' || typeof value === 'symbol') {
    return stringifyUnknown(value);
  }
  if (depth > MAX_SERIALIZED_ERROR_DEPTH) {
    return `[maximum serialization depth ${MAX_SERIALIZED_ERROR_DEPTH} exceeded]`;
  }
  if (value instanceof Error) {
    return serializeErrorCause(value, seen, depth);
  }
  if (seen.has(value)) return '[Circular Reference]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => serializeValue(item, seen, depth + 1));
  }

  const serialized: { [key: string]: SerializedErrorValue } = {};
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch (error) {
    return `[unable to enumerate value: ${stringifyUnknown(error)}]`;
  }
  for (const key of keys) {
    serialized[key] = serializeValue(readProperty(value, key), seen, depth + 1);
  }
  return serialized;
}

function serializeErrorCause(
  error: unknown,
  seen: WeakSet<object>,
  depth: number,
): SerializedError {
  if (depth > MAX_SERIALIZED_ERROR_DEPTH) {
    return {
      name: 'ErrorCauseDepthExceeded',
      message: `Error cause depth exceeded ${MAX_SERIALIZED_ERROR_DEPTH}`,
    };
  }
  if (typeof error !== 'object' || error === null) {
    return {
      name: typeof error,
      message: stringifyUnknown(error),
    };
  }
  if (seen.has(error)) {
    return {
      name: 'CircularErrorCause',
      message: 'Error cause contains a cycle',
    };
  }
  seen.add(error);

  const message = readProperty(error, 'message');
  const name = readProperty(error, 'name');
  const stack = readProperty(error, 'stack');
  const code = readProperty(error, 'code');
  const status = readProperty(error, 'status');
  const data = readProperty(error, 'data');
  const cause = readProperty(error, 'cause');
  const causedBy = readProperty(error, 'causedBy');
  const rootCause = cause !== undefined ? cause : causedBy;
  const serializedCause =
    rootCause === undefined
      ? undefined
      : serializeErrorCause(rootCause, seen, depth + 1);
  const details: SerializedError = {
    name: getErrorName(error, name, code),
    message:
      typeof message === 'string' && message !== ''
        ? // `new Error(someObject)` leaves only `[object Object]`; its cause still says what failed.
          message === OPAQUE_OBJECT_TEXT && serializedCause !== undefined
          ? serializedCause.message
          : message
        : stringifyUnknown(error, { seen, depth }),
  };
  if (typeof stack === 'string') details.stack = stack;
  if (typeof code === 'string') details.code = code;
  if (typeof status === 'number' && Number.isFinite(status)) {
    details.status = status;
  }
  if (data !== undefined) {
    details.data = serializeValue(data, seen, depth + 1);
  }
  if (error instanceof AggregateError) {
    details.errors = error.errors.map((member: unknown) =>
      serializeErrorCause(member, seen, depth + 1),
    );
  }
  if (serializedCause !== undefined) details.cause = serializedCause;
  return details;
}

/** Convert any thrown value into bounded, plain JSON-compatible diagnostics. */
export function serializeError(error: unknown): SerializedError {
  return serializeErrorCause(error, new WeakSet(), 0);
}

/** `serializeError` without any error's `data`, at every depth. */
export type SerializedErrorSummary = Omit<
  SerializedError,
  'data' | 'cause' | 'errors'
> & {
  cause?: SerializedErrorSummary;
  errors?: SerializedErrorSummary[];
};

/**
 * Diagnostics safe for shared logs: the error chain's names, codes, messages
 * and stacks, never its `data`, which can carry the payload that failed (a
 * member's profile in a rejected workflow output, for instance).
 */
export function summarizeError(error: unknown): SerializedErrorSummary {
  return withoutData(serializeError(error));
}

function withoutData(error: SerializedError): SerializedErrorSummary {
  const { data: _data, cause, errors, ...summary } = error;
  return {
    ...summary,
    ...(cause === undefined ? {} : { cause: withoutData(cause) }),
    ...(errors === undefined ? {} : { errors: errors.map(withoutData) }),
  };
}

/**
 * Safely stringifies data, handling circular references gracefully.
 * If circular references are detected, returns a descriptive fallback message.
 */
function safeStringify(data: unknown, space?: number): string {
  const visited = new WeakSet<object>();

  try {
    return JSON.stringify(
      data,
      (_key, value) => {
        if (typeof value === 'object' && value !== null) {
          if (visited.has(value)) {
            return '[Circular Reference]';
          }
          visited.add(value);
        }
        return value;
      },
      space,
    );
  } catch {
    // Fallback if JSON.stringify still fails (e.g., BigInt, functions, etc.)
    try {
      // Try to get a meaningful string representation
      if (data && typeof data === 'object' && 'toString' in data) {
        const str = data.toString();
        if (str !== '[object Object]') {
          return str;
        }
      }
      return '[Unable to stringify data: contains circular references or unsupported types]';
    } catch {
      return '[Unable to stringify data: contains circular references or unsupported types]';
    }
  }
}

export namespace ErrorDescriptor {
  export function toError<E extends ErrorDescriptor<string, string, unknown>>(
    errorDescriptor: E,
  ): Error {
    return new Error(
      `${errorDescriptor.code}: ${errorDescriptor.message}.\n${safeStringify(
        errorDescriptor.data,
        4,
      )}`,
    );
  }
}

// -------------------------------------------------------------------------------------
// defineError - Factory for creating typed error definitions
// -------------------------------------------------------------------------------------

/**
 * The final defined error type with create and is methods.
 */
type DefinedError<
  DataType,
  Code extends string,
  MessageTemplate extends string,
> = {
  /**
   * The error code for this error type.
   */
  readonly code: Code;

  /**
   * Creates an instance of this error descriptor.
   * @param message The error message (must match MessageTemplate)
   * @param data The error data (must match DataType)
   * @param causedBy Optional original error that caused this error
   */
  create<Message extends MessageTemplate, Data extends DataType>(
    message: Message,
    data: Data,
    causedBy?: unknown,
  ): ErrorDescriptor<Code, Message, Data>;

  /**
   * Type guard to check if an unknown error descriptor matches this error type.
   * @param descriptor The descriptor to check
   */
  is(
    descriptor: ErrorDescriptor<string, string, unknown>,
  ): descriptor is ErrorDescriptor<Code, MessageTemplate, DataType>;
};

/**
 * A defined error whose message is a fixed literal recorded at definition.
 * `create` takes only the data, so call sites never repeat the message.
 */
type FixedMessageError<
  DataType,
  Code extends string,
  Message extends string,
> = {
  readonly code: Code;
  readonly message: Message;
  /**
   * Creates an instance of this error descriptor with the defined message.
   * @param data The error data (must match DataType)
   * @param causedBy Optional original error that caused this error
   */
  create<Data extends DataType>(
    data: Data,
    causedBy?: unknown,
  ): ErrorDescriptor<Code, Message, Data>;
  is(
    descriptor: ErrorDescriptor<string, string, unknown>,
  ): descriptor is ErrorDescriptor<Code, Message, DataType>;
};

/**
 * Builder for defining an error type. Call `.message('Fixed text')` for a fixed
 * message, or `.message<Template>()` when each instance supplies its own text.
 */
type ErrorBuilder<DataType, Code extends string> = DefinedError<
  DataType,
  Code,
  string
> & {
  /**
   * Fixes the message at definition; `create(data, causedBy?)` uses it.
   * @example
   * const MyError = defineError<'MY_ERROR', { id: string }>('MY_ERROR')
   *   .message('Lookup failed');
   * MyError.create({ id: 'a' });
   */
  message<const Message extends string>(
    message: Message,
  ): FixedMessageError<DataType, Code, Message>;
  /**
   * Adds a message template constraint; each `create` supplies its message.
   * @example
   * const MyError = defineError('MY_ERROR')
   *   .message<`Failed for ID: ${string}`>();
   */
  message<MessageTemplate extends string>(): DefinedError<
    DataType,
    Code,
    MessageTemplate
  >;
};

function createFixedMessageError<
  DataType,
  Code extends string,
  Message extends string,
>(code: Code, message: Message): FixedMessageError<DataType, Code, Message> {
  return {
    code,
    message,
    create<Data extends DataType>(
      data: Data,
      causedBy?: unknown,
    ): ErrorDescriptor<Code, Message, Data> {
      const descriptor: ErrorDescriptor<Code, Message, Data> = {
        code,
        message,
        data,
      };
      if (causedBy !== undefined) {
        descriptor.causedBy = causedBy;
      }
      return descriptor;
    },
    is(
      descriptor: ErrorDescriptor<string, string, unknown>,
    ): descriptor is ErrorDescriptor<Code, Message, DataType> {
      return descriptor.code === code;
    },
  };
}

function createDefinedError<
  DataType,
  Code extends string,
  MessageTemplate extends string,
>(code: Code): DefinedError<DataType, Code, MessageTemplate> {
  return {
    code,

    create<Message extends MessageTemplate, Data extends DataType>(
      message: Message,
      data: Data,
      causedBy?: unknown,
    ): ErrorDescriptor<Code, Message, Data> {
      const descriptor: ErrorDescriptor<Code, Message, Data> = {
        code,
        message,
        data,
      };
      if (causedBy !== undefined) {
        descriptor.causedBy = causedBy;
      }
      return descriptor;
    },

    is(
      descriptor: ErrorDescriptor<string, string, unknown>,
    ): descriptor is ErrorDescriptor<Code, MessageTemplate, DataType> {
      return descriptor.code === code;
    },
  };
}

/**
 * Defines a reusable error type with a factory for creating instances.
 *
 * @example
 * // Fixed message: create takes only the data
 * const LookupFailed = defineError<'LOOKUP_FAILED', { id: string }>(
 *   'LOOKUP_FAILED',
 * ).message('Lookup failed');
 * const lookup = LookupFailed.create({ id: 'a' }, cause);
 *
 * // Message template: each instance supplies its own text
 * const NetworkError = defineError<{ url: string; status: number }>('NETWORK_ERROR')
 *   .message<`Failed to fetch: ${string}`>();
 * const error = NetworkError.create(
 *   'Failed to fetch: /api/users',
 *   { url: '/api/users', status: 500 }
 * );
 *
 * // Without explicit data type (uses unknown)
 * const SimpleError = defineError('SIMPLE_ERROR');
 *
 * // Extract the type
 * type NetworkErrorDescriptor = ErrorDescriptorType<typeof NetworkError>;
 *
 * @param code The error code
 * @returns An error builder - call .message('Text') or .message<Template>()
 */
export function defineError<const Code extends string, DataType = unknown>(
  code: Code,
): ErrorBuilder<DataType, Code> {
  function message<const Message extends string>(
    fixed: Message,
  ): FixedMessageError<DataType, Code, Message>;
  function message<MessageTemplate extends string>(): DefinedError<
    DataType,
    Code,
    MessageTemplate
  >;
  function message(fixed?: string) {
    return fixed === undefined
      ? createDefinedError<DataType, Code, string>(code)
      : createFixedMessageError<DataType, Code, string>(code, fixed);
  }
  return {
    code,

    create<Message extends string, Data extends DataType>(
      message: Message,
      data: Data,
      causedBy?: unknown,
    ): ErrorDescriptor<Code, Message, Data> {
      const descriptor: ErrorDescriptor<Code, Message, Data> = {
        code,
        message,
        data,
      };
      if (causedBy !== undefined) {
        descriptor.causedBy = causedBy;
      }
      return descriptor;
    },

    is(
      descriptor: ErrorDescriptor<string, string, unknown>,
    ): descriptor is ErrorDescriptor<Code, string, DataType> {
      return descriptor.code === code;
    },

    message,
  };
}

/**
 * Extracts the ErrorDescriptor type from a defined error.
 *
 * @example
 * const ValidationError = defineError('VALIDATION_ERROR')
 *   .message<'Field validation failed'>();
 *
 * type ValidationErrorDescriptor = ErrorDescriptorType<typeof ValidationError>;
 * // = ErrorDescriptor<'VALIDATION_ERROR', 'Field validation failed', unknown>
 */
export type ErrorDescriptorType<T> = T extends {
  create: (
    ...args: never[]
  ) => ErrorDescriptor<infer Code, infer Message, infer Data>;
}
  ? ErrorDescriptor<Code, Message, Data>
  : never;

/**
 * Converts an ErrorDescriptor to a throwable Error instance.
 * Handles error chaining via the `causedBy` field if present.
 *
 * @example
 * const descriptor = UnauthenticatedError.create(
 *   'You must authenticate your request using the auth api first',
 *   { path: '/api/users' }
 * );
 * throw toThrowable(descriptor);
 *
 * @example
 * // With error chaining and status code
 * try {
 *   await someOperation();
 * } catch (originalError) {
 *   const descriptor = UnauthenticatedError.create(
 *     'You must authenticate your request using the auth api first',
 *     { path: '/api/users' },
 *     originalError
 *   );
 *   throw toThrowable(descriptor, StatusCode.NOT_AUTHENTICATED);
 * }
 *
 * @param descriptor The error descriptor to convert
 * @param status Optional HTTP status code to preserve for error handling middleware
 * @returns A throwable Error instance
 */
export function toThrowable<E extends ErrorDescriptor<string, string, unknown>>(
  descriptor: E,
  status?: number,
): Error {
  const errorMessage = `${descriptor.code}: ${descriptor.message}.\n${safeStringify(
    descriptor.data,
    4,
  )}`;
  const error =
    descriptor.causedBy === undefined
      ? new Error(errorMessage)
      : new Error(errorMessage, { cause: descriptor.causedBy });

  if (descriptor.causedBy !== undefined) {
    // Every cause prints what it says, never `[object Object]`: a descriptor
    // or plain object shows its code and message, an Error its own.
    const cause = serializeError(descriptor.causedBy);
    const causeText = `${cause.code ?? cause.name}: ${cause.message}`;
    const causeStack =
      descriptor.causedBy instanceof Error && descriptor.causedBy.stack
        ? descriptor.causedBy.stack.includes(cause.message)
          ? descriptor.causedBy.stack
          : `${causeText}\n${descriptor.causedBy.stack}`
        : causeText;
    error.message = `${error.message}\nCaused By ${causeText}`;
    if (causeStack) {
      error.stack = error.stack
        ? `${error.stack}\nCaused By ${causeStack}`
        : `Caused By ${causeStack}`;
    }
  }

  Object.defineProperties(error, {
    code: {
      configurable: true,
      enumerable: true,
      value: descriptor.code,
      writable: true,
    },
    data: {
      configurable: true,
      enumerable: true,
      value: descriptor.data,
      writable: true,
    },
    ...(status === undefined
      ? {}
      : {
          status: {
            configurable: true,
            enumerable: true,
            value: status,
            writable: true,
          },
        }),
  });

  return error;
}

/**
 * Converts an ErrorDescriptor to an Error for an untrusted reader such as a
 * model-authored script: `CODE: message.` plus the descriptor's data. Unlike
 * {@link toThrowable}, nothing host-internal crosses: stack traces nested in
 * `data` are removed, `causedBy` is neither attached nor summarized, and the
 * Error's own stack carries no host frames. `code` and the redacted `data`
 * remain readable properties.
 */
export function toModelThrowable<
  E extends ErrorDescriptor<string, string, unknown>,
>(descriptor: E): Error {
  const data =
    descriptor.data === undefined
      ? undefined
      : withoutStacks(serializeValue(descriptor.data, new WeakSet(), 0));
  const message =
    data === undefined
      ? `${descriptor.code}: ${descriptor.message}.`
      : `${descriptor.code}: ${descriptor.message}.\n${safeStringify(data, 4)}`;
  const error = new Error(message);
  error.stack = `${error.name}: ${message}`;
  Object.defineProperties(error, {
    code: {
      configurable: true,
      enumerable: true,
      value: descriptor.code,
      writable: true,
    },
    data: { configurable: true, enumerable: true, value: data, writable: true },
  });
  return error;
}

function withoutStacks(value: SerializedErrorValue): SerializedErrorValue {
  if (Array.isArray(value)) return value.map(withoutStacks);
  if (value === null || typeof value !== 'object') return value;
  const result: { [key: string]: SerializedErrorValue } = {};
  for (const [key, entry] of Object.entries(value))
    if (key !== 'stack') result[key] = withoutStacks(entry);
  return result;
}

// -------------------------------------------------------------------------------------
// Built-in Error Types (using the new defineError pattern)
// -------------------------------------------------------------------------------------

/**
 * Error for uncaught/unhandled errors.
 *
 * @example
 * const error = UncaughtError.create(
 *   'Uncaught error purpose: Database connection failed',
 *   { originalError: err }
 * );
 */
export const UncaughtError = defineError<
  'UNCAUGHT',
  { originalError?: unknown }
>('UNCAUGHT').message<`Uncaught error purpose: ${string}`>();
