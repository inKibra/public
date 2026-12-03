import { describe, expect, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from './api-route';
import {
  type ApiRouteHandler,
  type ApiRouteHandlerConfig,
  type ApiRouteRunExecuteContext,
  type ApiRouteRunHandlerContext,
  clientTransportFailureMessage,
  createApiRouteHandler,
  createClientTransportFailure,
} from './api-route-handler';
import {
  CONTEXT_DECODE_WARNINGS_SYMBOL,
  type ContextDecodeFailure,
  createContextCodec,
} from './context-codec';
import { defineContextSchema } from './context-schema';
import { SerializableResult } from './result';

type NativeBody = { action: string };
type NativeResponseValue = {
  accountId: string;
  include: string;
  action: string;
  subject: string;
  runTraceId: string;
};
type NativeResponse = SerializableResult.OkWithStatusCode<
  NativeResponseValue,
  StatusCode.OK
>;
type AuthContext = { subject: string };
type RunContext = { traceId: string };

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

function validateBody(input: unknown): IValidation<NativeBody> {
  if (isRecord(input) && typeof input.action === 'string') {
    return okValidation({ action: input.action });
  }

  return invalidValidation(input);
}

function validateResponse(input: unknown): IValidation<NativeResponse> {
  if (
    isRecord(input) &&
    input.type === 'Ok' &&
    input.statusCode === StatusCode.OK &&
    isRecord(input.value) &&
    typeof input.value.accountId === 'string' &&
    typeof input.value.include === 'string' &&
    typeof input.value.action === 'string' &&
    typeof input.value.subject === 'string' &&
    typeof input.value.runTraceId === 'string'
  ) {
    return okValidation({
      type: 'Ok',
      value: {
        accountId: input.value.accountId,
        include: input.value.include,
        action: input.value.action,
        subject: input.value.subject,
        runTraceId: input.value.runTraceId,
      },
      statusCode: StatusCode.OK,
    });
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

const nativeRoute = createAPIRoute({
  name: 'NativeApiExecute',
  method: HttpMethod.POST,
  path: '/api/native/:accountId',
  schema: defineRouteSchema<
    { accountId: string },
    { include: string },
    NativeBody,
    NativeResponse
  >({
    pathParams: (input) =>
      isRecord(input) && typeof input.accountId === 'string'
        ? okValidation({ accountId: input.accountId })
        : invalidValidation(input),
    pathQuery: (input) =>
      isRecord(input) && typeof input.include === 'string'
        ? okValidation({ include: input.include })
        : invalidValidation(input),
    body: validateBody,
    response: validateResponse,
  }),
  contextCodec: { auth: authCodec },
});

/**
 * A runtime package's bound factory: it reads only `traceId` and passes the
 * host's whole run context through, so `Run` stays a type parameter.
 */
function createTracedHandler<
  R extends typeof nativeRoute,
  Run extends RunContext,
>(
  config: ApiRouteHandlerConfig<R, ApiRouteRunHandlerContext<R, Run>>,
): ApiRouteHandler<
  R,
  ApiRouteRunExecuteContext<R, Run>,
  ApiRouteRunHandlerContext<R, Run>
> {
  return createApiRouteHandler<R, Run>(config);
}

describe('createApiRouteHandler', () => {
  test('a factory generic over the run context reads ctx.run and receives the host run unchanged', async () => {
    type HostRun = RunContext & { readonly hostname: string };
    let seen: HostRun | undefined;
    const handler = createTracedHandler<typeof nativeRoute, HostRun>({
      route: nativeRoute,
      handler: async (args, ctx) => {
        seen = ctx.run;
        if (ctx.auth.type !== 'Ok') throw new Error('Expected auth context');
        return SerializableResult.toOk(
          {
            accountId: args.pathParams.accountId,
            include: args.pathQuery.include,
            action: args.body.action,
            subject: ctx.auth.value.subject,
            runTraceId: ctx.run.traceId,
          },
          StatusCode.OK,
        );
      },
    });
    const result = await handler.execute(
      {
        pathParams: { accountId: 'acct_123' },
        pathQuery: { include: 'full' },
        body: { action: 'archive' },
        files: undefined,
      },
      {
        auth: { subject: 'user_42' },
        run: { traceId: 'trace-generic', hostname: 'api.example.test' },
      },
    );
    expect(seen).toEqual({
      traceId: 'trace-generic',
      hostname: 'api.example.test',
    });
    expect(result.type === 'Ok' && result.value.runTraceId).toBe(
      'trace-generic',
    );
  });

  test('execute passes route args, resolved context, and run metadata to the handler and returns its route result unchanged', async () => {
    const handler = createApiRouteHandler<typeof nativeRoute, RunContext>({
      route: nativeRoute,
      handler: async (args, ctx) => {
        expect(args).toEqual({
          pathParams: { accountId: 'acct_123' },
          pathQuery: { include: 'full' },
          body: { action: 'archive' },
          files: undefined,
        });
        expect(ctx.auth.type).toBe('Ok');

        if (ctx.auth.type !== 'Ok') {
          throw new Error('Expected auth context to resolve successfully');
        }

        return SerializableResult.toOk(
          {
            accountId: args.pathParams.accountId,
            include: args.pathQuery.include,
            action: args.body.action,
            subject: ctx.auth.value.subject,
            runTraceId: ctx.run.traceId,
          },
          StatusCode.OK,
        );
      },
    });

    const result = await handler.execute(
      {
        pathParams: { accountId: 'acct_123' },
        pathQuery: { include: 'full' },
        body: { action: 'archive' },
        files: undefined,
      },
      {
        auth: { subject: 'user_42' },
        run: { traceId: 'trace-api-1' },
      },
    );

    expect(result).toEqual({
      type: 'Ok',
      value: {
        accountId: 'acct_123',
        include: 'full',
        action: 'archive',
        subject: 'user_42',
        runTraceId: 'trace-api-1',
      },
      statusCode: StatusCode.OK,
    });
  });

  test('execute exposes terminal parse decode warnings as Err with the codec default and exact failure', async () => {
    const decodeFailure = {
      type: 'ContextParseError',
      message: 'stored auth context is not JSON',
    } satisfies ContextDecodeFailure;
    const handler = createApiRouteHandler<typeof nativeRoute, RunContext>({
      route: nativeRoute,
      handler: async (_args, ctx) => {
        expect(ctx.auth.type).toBe('Err');

        if (ctx.auth.type !== 'Err') {
          throw new Error('Expected auth context parse warning to be terminal');
        }

        expect(ctx.auth.value).toBe(authCodec.defaultValue);
        expect(ctx.auth.decodeWarnings).toEqual([decodeFailure]);
        expect(ctx.auth.warnings).toEqual([]);
        expect(ctx.auth.error).toBe(decodeFailure);

        return SerializableResult.toOk(
          {
            accountId: 'acct_123',
            include: 'full',
            action: 'archive',
            subject: ctx.auth.value.subject,
            runTraceId: ctx.run.traceId,
          },
          StatusCode.OK,
        );
      },
    });
    const executeContext = {
      auth: { subject: 'fallthrough-user' },
      run: { traceId: 'trace-api-terminal-decode' },
      [CONTEXT_DECODE_WARNINGS_SYMBOL]: {
        auth: [decodeFailure],
      },
    };

    const result = await handler.execute(
      {
        pathParams: { accountId: 'acct_123' },
        pathQuery: { include: 'full' },
        body: { action: 'archive' },
        files: undefined,
      },
      executeContext,
    );

    expect(result).toEqual({
      type: 'Ok',
      value: {
        accountId: 'acct_123',
        include: 'full',
        action: 'archive',
        subject: 'visitor',
        runTraceId: 'trace-api-terminal-decode',
      },
      statusCode: StatusCode.OK,
    });
  });
});

describe('clientTransportFailureMessage', () => {
  const cases = [
    {
      name: 'TransportError preserves its exact message',
      createFailure: () =>
        createClientTransportFailure({
          type: 'TransportError',
          message: 'request failed before receiving a response',
        }),
      expected: 'request failed before receiving a response',
    },
    {
      name: 'ParseError preserves its exact message',
      createFailure: () =>
        createClientTransportFailure({
          type: 'ParseError',
          message: 'response body was not valid JSON',
        }),
      expected: 'response body was not valid JSON',
    },
    {
      name: 'ValidationError uses the response validation message',
      createFailure: () =>
        createClientTransportFailure({
          type: 'ValidationError',
          errors: [],
        }),
      expected: 'Response validation failed',
    },
  ];

  for (const { name, createFailure, expected } of cases) {
    test(name, () => {
      expect(clientTransportFailureMessage(createFailure())).toBe(expected);
    });
  }
});
