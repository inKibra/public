import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import { err, ok, type Result } from 'neverthrow';
import type { IValidation } from 'typia/lib/module';

/** What a stream keeps. It always keeps the newest event: an append refuses `maxLen` below 1 and `maxAgeMs` of 0 or less. */
export type StreamRetention = {
  readonly maxAgeMs?: number;
  readonly maxLen?: number;
};

export type StreamValidationResult<TData> = IValidation<TData>;

export type StreamEventValidator<TData> = (
  input: unknown,
) => StreamValidationResult<TData>;

export type StreamFamilySchema<TEvents extends object> = {
  readonly name: string;
  readonly events: {
    readonly [K in keyof TEvents]: StreamEventValidator<TEvents[K]>;
  };
};

export type StreamFamilyMatcher =
  string | RegExp | ((streamKey: string) => boolean);

export type StreamFamilyDefinition<TEvents extends object = object> = {
  readonly name: string;
  readonly match: StreamFamilyMatcher;
  /**
   * The streams cell that owns a stream of this family: the id in
   * `streams/<id>`, one cell per owner (a member, a room). Called only with a
   * key `match` accepts; it must return a non-empty id.
   */
  readonly cell: (streamKey: string) => string;
  readonly schema: StreamFamilySchema<TEvents>;
  readonly retention?: StreamRetention;
};

export function defineStreamFamilySchema<TEvents extends object>(
  schema: StreamFamilySchema<TEvents>,
): StreamFamilySchema<TEvents> {
  return schema;
}

export function defineStreamFamily<TEvents extends object>(
  definition: StreamFamilyDefinition<TEvents>,
): StreamFamilyDefinition<TEvents> {
  return definition;
}

export function streamKeyMatchesFamily(
  match: StreamFamilyMatcher,
  streamKey: string,
): boolean {
  if (typeof match === 'string') return match === streamKey;
  if (match instanceof RegExp) {
    match.lastIndex = 0;
    const matches = match.test(streamKey);
    match.lastIndex = 0;
    return matches;
  }
  return match(streamKey);
}

export const StreamFamilyMismatchError = defineError<
  'STREAM_FAMILY_MISMATCH',
  { family: string; streamKey: string }
>('STREAM_FAMILY_MISMATCH').message<'Stream key does not match its family'>();
export type StreamFamilyMismatchError = ErrorDescriptorType<
  typeof StreamFamilyMismatchError
>;

export const StreamInvalidEventError = defineError<
  'STREAM_INVALID_EVENT',
  { family: string; event: string }
>('STREAM_INVALID_EVENT').message<'Stream event failed its family validator'>();
export type StreamInvalidEventError = ErrorDescriptorType<
  typeof StreamInvalidEventError
>;

export const StreamUnknownEventError = defineError<
  'STREAM_UNKNOWN_EVENT',
  { family: string; event: string }
>(
  'STREAM_UNKNOWN_EVENT',
).message<'Stream event is not declared by its family'>();
export type StreamUnknownEventError = ErrorDescriptorType<
  typeof StreamUnknownEventError
>;

export const StreamPayloadError = defineError<
  'STREAM_PAYLOAD',
  { family: string; event: string; reason: string }
>('STREAM_PAYLOAD').message<'Stream event payload is not wire-representable'>();
export type StreamPayloadError = ErrorDescriptorType<typeof StreamPayloadError>;

export type StreamEventInput<TEvents extends object> = {
  readonly [K in keyof TEvents & string]: {
    readonly event: K;
    readonly data: TEvents[K];
  };
}[keyof TEvents & string];

export function validateStreamFamilyEvent<TEvents extends object>(
  family: StreamFamilyDefinition<TEvents>,
  input: { readonly event: string; readonly data: unknown },
): Result<
  StreamEventInput<TEvents>,
  StreamInvalidEventError | StreamUnknownEventError
> {
  if (!Object.hasOwn(family.schema.events, input.event)) {
    return err(
      StreamUnknownEventError.create(
        'Stream event is not declared by its family',
        { family: family.name, event: input.event },
      ),
    );
  }
  const event = input.event as keyof TEvents & string;
  const result = family.schema.events[event](input.data);
  if (!result.success) {
    return err(
      StreamInvalidEventError.create(
        'Stream event failed its family validator',
        { family: family.name, event },
      ),
    );
  }
  return ok({ event, data: result.data } as StreamEventInput<TEvents>);
}
