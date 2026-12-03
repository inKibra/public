import { describe, expect, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import type { EventStreamEventTypes } from '../constants/event-stream';
import {
  CONTEXT_DECODE_WARNINGS_SYMBOL,
  type ContextDecodeWarning,
  createContextCodec,
} from './context-codec';
import { defineContextSchema } from './context-schema';
import {
  createEventStreamHandler,
  type EventStreamExecuteContext,
  type EventStreamHandlerContext,
} from './event-stream-handler';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
} from './event-stream-route';
import { Result } from './result';
import { validateParseEventStreamChannelWireMessage } from '../schemas';

type AuthContext = { subject: string };
type RunContext = { traceId: string };
type StreamParams = { streamId: string };
type StreamQuery = { verbose: boolean };
type ProgressEvent = {
  streamId: string;
  verbose: boolean;
  subject: string;
  runTraceId: string;
};
type StreamEvents = EventStreamEventTypes & { progress: ProgressEvent };
type StreamCompletionData = { delivered: number };
type StreamCompletionError = { reason: string };

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function invalidValidation<T>(input: unknown): IValidation<T> {
  return { success: false, errors: [], data: input };
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null;
}

function validateAuth(input: unknown): IValidation<AuthContext> {
  if (isRecord(input) && typeof input.subject === 'string') {
    return okValidation({ subject: input.subject });
  }

  return invalidValidation(input);
}

function validateStreamParams(input: unknown): IValidation<StreamParams> {
  if (isRecord(input) && typeof input.streamId === 'string') {
    return okValidation({ streamId: input.streamId });
  }

  return invalidValidation(input);
}

function validateStreamQuery(input: unknown): IValidation<StreamQuery> {
  if (isRecord(input) && typeof input.verbose === 'boolean') {
    return okValidation({ verbose: input.verbose });
  }

  return invalidValidation(input);
}

function validateCompletionData(
  input: unknown,
): IValidation<StreamCompletionData> {
  if (isRecord(input) && typeof input.delivered === 'number') {
    return okValidation({ delivered: input.delivered });
  }

  return invalidValidation(input);
}

function validateCompletionError(
  input: unknown,
): IValidation<StreamCompletionError> {
  if (isRecord(input) && typeof input.reason === 'string') {
    return okValidation({ reason: input.reason });
  }

  return invalidValidation(input);
}

const authCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  defaultValue: { subject: 'visitor' },
  schema: defineContextSchema<AuthContext>({
    dataValidator: validateAuth,
  }),
});

const nativeStreamRoute = createEventStreamRoute({
  name: 'NativeEventStreamExecute',
  path: '/api/native-stream/:streamId',
  schema: defineEventStreamSchema<
    StreamParams,
    StreamQuery,
    StreamEvents,
    StreamCompletionData,
    StreamCompletionError
  >({
    pathParams: validateStreamParams,
    pathQuery: validateStreamQuery,
    eventTypes: () =>
      okValidation<Partial<StreamEvents>>({
        progress: {
          streamId: 'example',
          verbose: true,
          subject: 'example-user',
          runTraceId: 'example-trace',
        },
      }),
    completionData: validateCompletionData,
    completionError: validateCompletionError,
  }),
  contextCodec: { auth: authCodec },
});

describe('createEventStreamHandler', () => {
  test('execute yields native generator events with resolved route context and run metadata before returning completion', async () => {
    const handler = createEventStreamHandler<
      typeof nativeStreamRoute,
      EventStreamExecuteContext<typeof nativeStreamRoute, RunContext>,
      EventStreamHandlerContext<typeof nativeStreamRoute, RunContext>
    >({
      route: nativeStreamRoute,
      handler: async function* (args, ctx) {
        expect(args).toEqual({
          pathParams: { streamId: 'stream_123' },
          pathQuery: { verbose: true },
        });
        expect(ctx.auth.type).toBe('Ok');

        if (ctx.auth.type !== 'Ok') {
          throw new Error('Expected auth context to resolve successfully');
        }

        yield {
          event: 'progress',
          data: {
            streamId: args.pathParams.streamId,
            verbose: args.pathQuery.verbose,
            subject: ctx.auth.value.subject,
            runTraceId: ctx.run.traceId,
          },
        };

        return Result.ok({ delivered: 1 });
      },
    });

    const stream = handler.execute(
      {
        pathParams: { streamId: 'stream_123' },
        pathQuery: { verbose: true },
      },
      {
        auth: { subject: 'user_42' },
        run: { traceId: 'trace-stream-1' },
      },
    );

    await expect(stream.next()).resolves.toEqual({
      done: false,
      value: {
        event: 'progress',
        data: {
          streamId: 'stream_123',
          verbose: true,
          subject: 'user_42',
          runTraceId: 'trace-stream-1',
        },
      },
    });
    await expect(stream.next()).resolves.toEqual({
      done: true,
      value: Result.ok({ delivered: 1 }),
    });
  });

  test('execute exposes terminal validation decode warnings as Err with the codec default and exact failure', async () => {
    const expectedErrors: IValidation.IError[] = [
      { path: '$input.subject', expected: 'string', value: 42 },
    ];
    const decodeFailure = {
      type: 'ContextValidationError',
      errors: expectedErrors,
    } satisfies ContextDecodeWarning;
    const handler = createEventStreamHandler<
      typeof nativeStreamRoute,
      EventStreamExecuteContext<typeof nativeStreamRoute, RunContext>,
      EventStreamHandlerContext<typeof nativeStreamRoute, RunContext>
    >({
      route: nativeStreamRoute,
      handler: async function* (_args, ctx) {
        expect(ctx.auth.type).toBe('Err');

        if (ctx.auth.type !== 'Err') {
          throw new Error(
            'Expected auth context validation warning to be terminal',
          );
        }

        expect(ctx.auth.value).toBe(authCodec.defaultValue);
        expect(ctx.auth.decodeWarnings).toEqual([decodeFailure]);
        expect(ctx.auth.warnings).toEqual([]);
        expect(ctx.auth.error).toBe(decodeFailure);

        yield {
          event: 'progress',
          data: {
            streamId: 'stream_123',
            verbose: true,
            subject: ctx.auth.value.subject,
            runTraceId: ctx.run.traceId,
          },
        };

        return Result.ok({ delivered: 1 });
      },
    });
    const executeContext = {
      auth: { subject: 'fallthrough-user' },
      run: { traceId: 'trace-stream-terminal-decode' },
      [CONTEXT_DECODE_WARNINGS_SYMBOL]: {
        auth: [decodeFailure],
      },
    };

    const stream = handler.execute(
      {
        pathParams: { streamId: 'stream_123' },
        pathQuery: { verbose: true },
      },
      executeContext,
    );

    await expect(stream.next()).resolves.toEqual({
      done: false,
      value: {
        event: 'progress',
        data: {
          streamId: 'stream_123',
          verbose: true,
          subject: 'visitor',
          runTraceId: 'trace-stream-terminal-decode',
        },
      },
    });
    await expect(stream.next()).resolves.toEqual({
      done: true,
      value: Result.ok({ delivered: 1 }),
    });
  });
});

describe('event stream wire validation', () => {
  test('accepts complete Ok and Err envelopes', () => {
    expect(
      validateParseEventStreamChannelWireMessage(
        JSON.stringify({
          type: 'complete',
          result: { type: 'Ok', value: { delivered: 1 } },
        }),
      ).success,
    ).toBe(true);
    expect(
      validateParseEventStreamChannelWireMessage(
        JSON.stringify({
          type: 'complete',
          result: { type: 'Err', error: { reason: 'failed' } },
        }),
      ).success,
    ).toBe(true);
  });

  test('rejects arbitrary and incomplete completion results', () => {
    for (const result of [
      null,
      {},
      { type: 'Ok' },
      { type: 'Err' },
      { type: 'Other', value: true },
    ]) {
      expect(
        validateParseEventStreamChannelWireMessage(
          JSON.stringify({ type: 'complete', result }),
        ).success,
      ).toBe(false);
    }
  });
});
