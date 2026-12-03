import { describe, expect, test } from 'bun:test';
import { TypedBlob } from '@inkibra/api-base/classes/typed-blob';
import { TypedFormData } from '@inkibra/api-base/classes/typed-form-data';
import {
  createAPIRoute,
  createApiRouteHandler,
  createEventStreamHandler,
  createEventStreamRoute,
  createInMemoryChannelFactory,
  createPublicAPIRoute,
  defineEventStreamSchema,
  defineRouteSchema,
  HttpMethod,
  Ok,
  type Result,
  SerializableResult,
} from '@inkibra/router';
import { MimeType, StatusCode } from '@inkibra/router/constants';
import {
  EDGE_POLICY_HEADER,
  parseEdgePolicyHeader,
  privateOriginRoutePolicy,
  publicOriginRoutePolicy,
} from '@inkibra/site-driver-core';
import type { IValidation } from 'typia/lib/module';
import {
  crashRoute,
  echoRoute,
  loginRoute,
  notificationsStreamRoute,
  profileRoute,
  sessionCodec,
} from './fixtures/router-integration.schemas';
import { createBackend, createWebhookHandler } from '@inkibra/router-runtime';

const uploadImageResponse = SerializableResult.toOk({ ok: true as const }, 200);
const uploadImageSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  { note?: string },
  SerializableResult<{ ok: true }, never>
>({
  pathParams: () => ({ success: true, data: {} }),
  pathQuery: () => ({ success: true, data: {} }),
  body: (input) => ({
    success: true,
    data: (input as { note?: string }) ?? {},
  }),
  response: () => ({ success: true, data: uploadImageResponse }),
});

const uploadImageRoute = createAPIRoute({
  name: 'uploadImage',
  method: HttpMethod.POST,
  path: '/api/upload-image',
  schema: uploadImageSchema,
  fileInput: {
    image: {
      allowableMimeTypes: [MimeType.IMAGE_JPEG],
      required: false,
    },
  },
});

const uploadHtmlRoute = createAPIRoute({
  name: 'uploadHtml',
  method: HttpMethod.POST,
  path: '/api/upload-html',
  schema: uploadImageSchema,
  fileInput: {
    document: {
      allowableMimeTypes: [MimeType.TEXT_HTML],
      required: false,
    },
  },
});

const requiredUploadImageRoute = createAPIRoute({
  name: 'requiredUploadImage',
  method: HttpMethod.POST,
  path: '/api/required-upload-image',
  schema: uploadImageSchema,
  fileInput: {
    image: {
      allowableMimeTypes: [MimeType.IMAGE_JPEG],
    },
  },
});

type PolicyStatusRouteContract = {
  pathParams: Record<string, never>;
  pathQuery: {
    authorization?: string;
    authorizationToken?: string;
    topic?: string;
  };
  body: Record<string, never>;
  response: SerializableResult<{ ok: true }, never>;
};

type PolicyFailureRouteContract = {
  pathParams: PolicyStatusRouteContract['pathParams'];
  pathQuery: PolicyStatusRouteContract['pathQuery'];
  body: PolicyStatusRouteContract['body'];
  response: SerializableResult<never, { code: 'PUBLIC_FAILURE' }>;
};

const policyStatusResponse = SerializableResult.toOk(
  { ok: true as const },
  200,
);
const policyFailureResponse = SerializableResult.toErr(
  { code: 'PUBLIC_FAILURE' as const },
  404,
);
const policyStatusSchema = defineRouteSchema<
  PolicyStatusRouteContract['pathParams'],
  PolicyStatusRouteContract['pathQuery'],
  PolicyStatusRouteContract['body'],
  PolicyStatusRouteContract['response']
>({
  pathParams: () => ({ success: true, data: {} }),
  pathQuery: () => ({ success: true, data: {} }),
  body: () => ({ success: true, data: {} }),
  response: () => ({ success: true, data: policyStatusResponse }),
});
const policyFailureSchema = defineRouteSchema<
  PolicyFailureRouteContract['pathParams'],
  PolicyFailureRouteContract['pathQuery'],
  PolicyFailureRouteContract['body'],
  PolicyFailureRouteContract['response']
>({
  pathParams: () => ({ success: true, data: {} }),
  pathQuery: () => ({ success: true, data: {} }),
  body: () => ({ success: true, data: {} }),
  response: () => ({ success: true, data: policyFailureResponse }),
});
const publicPolicyRoute = createPublicAPIRoute({
  name: 'publicPolicy',
  method: HttpMethod.GET,
  path: '/api/cache-policy/public',
  schema: policyStatusSchema,
});
const publicPolicyFailureRoute = createPublicAPIRoute({
  name: 'publicPolicyFailure',
  method: HttpMethod.GET,
  path: '/api/cache-policy/public-failure',
  schema: policyFailureSchema,
});
const forgedPolicyRoute = createAPIRoute({
  name: 'forgedPolicy',
  method: HttpMethod.GET,
  path: '/api/cache-policy/forged',
  schema: policyStatusSchema,
});

for (const symbol of Object.getOwnPropertySymbols(publicPolicyRoute)) {
  const descriptor = Object.getOwnPropertyDescriptor(publicPolicyRoute, symbol);
  if (descriptor) {
    Object.defineProperty(forgedPolicyRoute, symbol, descriptor);
  }
}

type RedirectFixtureValue = Readonly<{
  type: 'RedirectFixture';
  id: string;
}>;

type RedirectFixtureFailure = Readonly<{
  code: 'REDIRECT_FIXTURE_FAILURE';
}>;

type RedirectRouteContract = {
  pathParams: Record<string, never>;
  pathQuery: Record<string, never>;
  body: Record<string, never>;
  response:
    | SerializableResult.RedirectOk<
        RedirectFixtureValue,
        StatusCode.MOVED_TEMPORARILY
      >
    | SerializableResult.ErrWithStatusCode<
        RedirectFixtureFailure,
        StatusCode.BAD_REQUEST
      >;
};

type RedirectWithContextRouteContract = {
  pathParams: RedirectRouteContract['pathParams'];
  pathQuery: RedirectRouteContract['pathQuery'];
  body: RedirectRouteContract['body'];
  response: SerializableResult.RedirectOk<
    RedirectFixtureValue,
    StatusCode.MOVED_TEMPORARILY
  >;
};

type NonRedirectMetadataRouteContract = {
  pathParams: RedirectRouteContract['pathParams'];
  pathQuery: RedirectRouteContract['pathQuery'];
  body: RedirectRouteContract['body'];
  response: SerializableResult.OkWithStatusCodeAndMetadata<
    RedirectFixtureValue,
    StatusCode.OK,
    SerializableResult.RedirectMetadata
  >;
};

// Annotated so the `type` literal survives inference: an inline object widens
// it to `string` and no longer satisfies the route contract.
const redirectFixtureValue: RedirectFixtureValue = {
  type: 'RedirectFixture',
  id: 'manual-redirect',
};
const redirectFixtureResponse = SerializableResult.toRedirect(
  redirectFixtureValue,
  StatusCode.MOVED_TEMPORARILY,
  { location: '/signed-object' },
);
const redirectWithContextFixtureValue: RedirectFixtureValue = {
  type: 'RedirectFixture',
  id: 'context-refresh',
};
const redirectWithContextFixtureResponse = SerializableResult.toRedirect(
  redirectWithContextFixtureValue,
  StatusCode.MOVED_TEMPORARILY,
  { location: '/signed-object-with-context' },
);
const nonRedirectMetadataFixtureValue: RedirectFixtureValue = {
  type: 'RedirectFixture',
  id: 'json-metadata',
};
const nonRedirectMetadataFixtureResponse = SerializableResult.toOkWithMetadata(
  nonRedirectMetadataFixtureValue,
  StatusCode.OK,
  { location: '/json-only-location' },
);

const redirectRouteSchema = defineRouteSchema<
  RedirectRouteContract['pathParams'],
  RedirectRouteContract['pathQuery'],
  RedirectRouteContract['body'],
  RedirectRouteContract['response']
>({
  pathParams: () => ({ success: true, data: {} }),
  pathQuery: () => ({ success: true, data: {} }),
  body: () => ({ success: true, data: {} }),
  response: () => ({ success: true, data: redirectFixtureResponse }),
});

const redirectWithContextRouteSchema = defineRouteSchema<
  RedirectWithContextRouteContract['pathParams'],
  RedirectWithContextRouteContract['pathQuery'],
  RedirectWithContextRouteContract['body'],
  RedirectWithContextRouteContract['response']
>({
  pathParams: () => ({ success: true, data: {} }),
  pathQuery: () => ({ success: true, data: {} }),
  body: () => ({ success: true, data: {} }),
  response: () => ({
    success: true,
    data: redirectWithContextFixtureResponse,
  }),
});

const nonRedirectMetadataRouteSchema = defineRouteSchema<
  NonRedirectMetadataRouteContract['pathParams'],
  NonRedirectMetadataRouteContract['pathQuery'],
  NonRedirectMetadataRouteContract['body'],
  NonRedirectMetadataRouteContract['response']
>({
  pathParams: () => ({ success: true, data: {} }),
  pathQuery: () => ({ success: true, data: {} }),
  body: () => ({ success: true, data: {} }),
  response: () => ({
    success: true,
    data: nonRedirectMetadataFixtureResponse,
  }),
});

const redirectRoute = createAPIRoute({
  name: 'manualRedirect',
  method: HttpMethod.GET,
  path: '/api/redirect/manual',
  schema: redirectRouteSchema,
});

const redirectWithContextRoute = createAPIRoute({
  name: 'redirectWithContext',
  method: HttpMethod.GET,
  path: '/api/redirect/with-context',
  schema: redirectWithContextRouteSchema,
  createsContextCodec: { session: sessionCodec },
});

const nonRedirectMetadataRoute = createAPIRoute({
  name: 'nonRedirectMetadata',
  method: HttpMethod.GET,
  path: '/api/redirect/non-redirect-metadata',
  schema: nonRedirectMetadataRouteSchema,
});

const redirectBackend = createBackend({
  logLevel: 'fatal',
  apiHandlers: {
    manualRedirect: createApiRouteHandler({
      route: redirectRoute,
      handler: async () => redirectFixtureResponse,
    }),
    redirectWithContext: createApiRouteHandler({
      route: redirectWithContextRoute,
      handler: async () => ({
        ...redirectWithContextFixtureResponse,
        ctx: {
          session: {
            userId: 'redirect-user',
          },
        },
      }),
    }),
    nonRedirectMetadata: createApiRouteHandler({
      route: nonRedirectMetadataRoute,
      handler: async () => nonRedirectMetadataFixtureResponse,
    }),
  },
});

const publicApiPolicy = publicOriginRoutePolicy({
  kind: 'api',
  routeClass: 'api-public-cache',
});
const privateApiPolicy = privateOriginRoutePolicy({
  kind: 'api',
  routeClass: 'api-private',
  taints: [],
});

function expectRoutePolicyHeaders(
  response: Response,
  expectedPolicy: typeof publicApiPolicy | typeof privateApiPolicy,
  caseName?: string,
) {
  const edgePolicy = parseEdgePolicyHeader(
    response.headers.get(EDGE_POLICY_HEADER),
  );
  expect(edgePolicy, caseName).toEqual(
    expect.objectContaining({ routeClass: expectedPolicy.routeClass }),
  );
  expect(response.headers.get('Cache-Control'), caseName).toBe(
    expectedPolicy.cacheControl,
  );
}

async function assertPolicyStatusResponse(
  response: Response,
  caseName: string,
) {
  expect(response.status, caseName).toBe(200);
  const payload = (await response.json()) as Result<{ ok: true }, never>;
  expect(payload.type, caseName).toBe('Ok');
  if (payload.type === 'Ok') {
    expect(payload.value, caseName).toEqual({ ok: true });
  }
}

type ObservedUpload = {
  filesIsTypedFormData: boolean;
  imageIsTypedBlob: boolean;
  imageName: string | null;
  imageMimeType: MimeType | null;
  body: unknown;
};

type ObservedHtmlUpload = {
  filesIsTypedFormData: boolean;
  documentIsTypedBlob: boolean;
  documentName: string | null;
  documentMimeType: MimeType | null;
  body: unknown;
};

function createUploadBackend(observed: ObservedUpload[]) {
  return createBackend({
    logLevel: 'fatal',
    apiHandlers: {
      uploadImage: createApiRouteHandler({
        route: uploadImageRoute,
        handler: async (args) => {
          const image = args.files.get('image');
          observed.push({
            filesIsTypedFormData: args.files instanceof TypedFormData,
            imageIsTypedBlob: image instanceof TypedBlob,
            imageName: image?.name ?? null,
            imageMimeType: image?.mimeType ?? null,
            body: args.body,
          });
          return uploadImageResponse;
        },
      }),
    },
  });
}

function createRequiredUploadBackend(observed: ObservedUpload[]) {
  return createBackend({
    logLevel: 'fatal',
    apiHandlers: {
      requiredUploadImage: createApiRouteHandler({
        route: requiredUploadImageRoute,
        handler: async (args) => {
          const image = args.files.get('image');
          observed.push({
            filesIsTypedFormData: args.files instanceof TypedFormData,
            imageIsTypedBlob: image instanceof TypedBlob,
            imageName: image?.name ?? null,
            imageMimeType: image?.mimeType ?? null,
            body: args.body,
          });
          return uploadImageResponse;
        },
      }),
    },
  });
}

function createUploadHtmlBackend(observed: ObservedHtmlUpload[]) {
  return createBackend({
    logLevel: 'fatal',
    apiHandlers: {
      uploadHtml: createApiRouteHandler({
        route: uploadHtmlRoute,
        handler: async (args) => {
          const document = args.files.get('document');
          observed.push({
            filesIsTypedFormData: args.files instanceof TypedFormData,
            documentIsTypedBlob: document instanceof TypedBlob,
            documentName: document?.name ?? null,
            documentMimeType: document?.mimeType ?? null,
            body: args.body,
          });
          return uploadImageResponse;
        },
      }),
    },
  });
}

const backend = createBackend({
  logLevel: 'fatal',
  apiHandlers: {
    publicPolicy: createApiRouteHandler({
      route: publicPolicyRoute,
      handler: async () => policyStatusResponse,
    }),
    publicPolicyFailure: createApiRouteHandler({
      route: publicPolicyFailureRoute,
      handler: async () => policyFailureResponse,
    }),
    forgedPolicy: createApiRouteHandler({
      route: forgedPolicyRoute,
      handler: async () => policyStatusResponse,
    }),
    echo: createApiRouteHandler({
      route: echoRoute,
      handler: async (args) =>
        SerializableResult.toOk(
          {
            echo: args.body.message,
            id: args.pathParams.id,
            q: args.pathQuery.q,
          },
          200,
        ),
    }),
    login: createApiRouteHandler({
      route: loginRoute,
      handler: async (args) => ({
        ...SerializableResult.toOk({ ok: true as const }, 201),
        ctx: {
          session: {
            userId: args.body.userId,
          },
        },
      }),
    }),
    profile: createApiRouteHandler({
      route: profileRoute,
      handler: async (_args, ctx) =>
        SerializableResult.toOk(
          {
            userId:
              ctx.session.type === 'Ok'
                ? (ctx.session.value?.userId ?? null)
                : null,
          },
          200,
        ),
    }),
    crash: createApiRouteHandler({
      route: crashRoute,
      handler: async () => {
        throw new Error('boom');
      },
    }),
  },
});

type ValidatedRequestContract = {
  pathParams: { id: number };
  pathQuery: { q: string };
  body: { message: string };
  response: SerializableResult<
    { id: number; q: string; message: string },
    never
  >;
};

function validationFailure<T>(
  input: unknown,
  expected: string,
): IValidation<T> {
  return {
    success: false,
    data: input,
    errors: [{ path: '$input', expected, value: input }],
  };
}

const validatedRequestSchema = defineRouteSchema<
  ValidatedRequestContract['pathParams'],
  ValidatedRequestContract['pathQuery'],
  ValidatedRequestContract['body'],
  ValidatedRequestContract['response']
>({
  pathParams: (input) => {
    if (
      typeof input !== 'object' ||
      input === null ||
      !('id' in input) ||
      typeof input.id !== 'string' ||
      !/^\d+$/.test(input.id)
    ) {
      return validationFailure(input, '{ id: numeric string }');
    }
    return { success: true, data: { id: Number(input.id) } };
  },
  pathQuery: (input) => {
    if (
      typeof input !== 'object' ||
      input === null ||
      !('q' in input) ||
      typeof input.q !== 'string' ||
      input.q.length === 0
    ) {
      return validationFailure(input, '{ q: non-empty string }');
    }
    return { success: true, data: { q: input.q.toLowerCase() } };
  },
  body: (input) => {
    if (
      typeof input !== 'object' ||
      input === null ||
      !('message' in input) ||
      typeof input.message !== 'string' ||
      input.message.trim().length === 0
    ) {
      return validationFailure(input, '{ message: non-empty string }');
    }
    return { success: true, data: { message: input.message.trim() } };
  },
  response: (input) => {
    if (
      typeof input !== 'object' ||
      input === null ||
      !('type' in input) ||
      input.type !== 'Ok' ||
      !('value' in input) ||
      typeof input.value !== 'object' ||
      input.value === null ||
      !('id' in input.value) ||
      typeof input.value.id !== 'number' ||
      !('q' in input.value) ||
      typeof input.value.q !== 'string' ||
      !('message' in input.value) ||
      typeof input.value.message !== 'string'
    ) {
      return validationFailure(input, 'validated request response');
    }
    return {
      success: true,
      data: SerializableResult.toOk(
        {
          id: input.value.id,
          q: input.value.q,
          message: input.value.message,
        },
        200,
      ),
    };
  },
});

const validatedRequestRoute = createAPIRoute({
  name: 'validatedRequest',
  method: HttpMethod.POST,
  path: '/api/validated/:id',
  schema: validatedRequestSchema,
});

let validatedRequestHandlerCalls = 0;
const validatedRequestBackend = createBackend({
  logLevel: 'fatal',
  apiHandlers: {
    validatedRequest: createApiRouteHandler({
      route: validatedRequestRoute,
      handler: async (args) => {
        validatedRequestHandlerCalls++;
        return SerializableResult.toOk(
          {
            id: args.pathParams.id,
            q: args.pathQuery.q,
            message: args.body.message,
          },
          200,
        );
      },
    }),
  },
});
type ValidatedEventStreamContract = {
  pathParams: (input: unknown) => IValidation<Record<string, never>>;
  pathQuery: (input: unknown) => IValidation<{ cursor: string }>;
  eventTypes: (input: unknown) => IValidation<{ cursor: { value: string } }>;
  completionData: (input: unknown) => IValidation<{ done: true }>;
  completionError: (input: unknown) => IValidation<never>;
};

const validatedEventStreamSchema =
  defineEventStreamSchema<ValidatedEventStreamContract>({
    pathParams: (_input: unknown) => ({ success: true, data: {} }),
    pathQuery: (input: unknown) => {
      if (
        typeof input !== 'object' ||
        input === null ||
        Object.keys(input).length !== 1 ||
        !('cursor' in input) ||
        typeof input.cursor !== 'string' ||
        input.cursor.length === 0
      ) {
        return validationFailure(input, 'exactly { cursor: non-empty string }');
      }
      return { success: true, data: { cursor: input.cursor } };
    },
    eventTypes: (_input: unknown) => ({
      success: true,
      data: { cursor: { value: 'example' } },
    }),
    completionData: (_input: unknown) => ({
      success: true,
      data: { done: true },
    }),
    completionError: (input: unknown) =>
      validationFailure<never>(input, 'never'),
  });

const validatedEventStreamRoute = createEventStreamRoute({
  name: 'validatedEventStream',
  path: '/api/validated-stream',
  schema: validatedEventStreamSchema,
  contextCodec: { session: sessionCodec },
});

let validatedEventStreamHandlerCalls = 0;
const validatedEventStreamBackend = createBackend({
  logLevel: 'fatal',
  apiHandlers: {},
  streamHandlers: {
    validatedEventStream: createEventStreamHandler({
      route: validatedEventStreamRoute,
      handler: async function* (args) {
        validatedEventStreamHandlerCalls++;
        yield {
          event: 'cursor' as const,
          data: { value: args.pathQuery.cursor },
        };
        return Ok({ done: true as const });
      },
    }),
  },
  channelFactory: createInMemoryChannelFactory(),
});

describe('createBackend integration', () => {
  test('validates and normalizes owner route inputs before handler execution', async () => {
    const response = await validatedRequestBackend.fetch(
      new Request('http://localhost/api/validated/42?q=LOUD', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '  hello  ' }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(
      expect.objectContaining({
        type: 'Ok',
        value: { id: 42, q: 'loud', message: 'hello' },
      }),
    );
    expect(validatedRequestHandlerCalls).toBe(1);
  });

  test('strips the exact codec-derived context query key before strict EventStream route validation', async () => {
    const validResponse = await validatedEventStreamBackend.fetch(
      new Request(
        'http://localhost/api/validated-stream?cursor=alpha&ctx-session-session=ignored',
        { headers: { Accept: 'text/event-stream' } },
      ),
    );

    expect(validResponse.status).toBe(200);
    expect(await validResponse.text()).toContain('data: {"value":"alpha"}');
    expect(validatedEventStreamHandlerCalls).toBe(1);

    const routeOwnedResponse = await validatedEventStreamBackend.fetch(
      new Request(
        'http://localhost/api/validated-stream?cursor=alpha&ctx-session-sessionExtra=route-owned',
        { headers: { Accept: 'text/event-stream' } },
      ),
    );

    expect(routeOwnedResponse.status).toBe(400);
    expect(await routeOwnedResponse.json()).toEqual(
      expect.objectContaining({
        error: 'Request validation failed',
        details: expect.objectContaining({ part: 'pathQuery' }),
      }),
    );
    expect(validatedEventStreamHandlerCalls).toBe(1);

    const malformedResponse = await validatedEventStreamBackend.fetch(
      new Request('http://localhost/api/validated-stream?cursor=', {
        headers: { Accept: 'text/event-stream' },
      }),
    );

    expect(malformedResponse.status).toBe(400);
    expect(await malformedResponse.json()).toEqual(
      expect.objectContaining({
        error: 'Request validation failed',
        details: expect.objectContaining({ part: 'pathQuery' }),
      }),
    );
    expect(validatedEventStreamHandlerCalls).toBe(1);
  });

  test('rejects each invalid request part without invoking the handler', async () => {
    const cases = [
      {
        part: 'pathParams',
        request: new Request(
          'http://localhost/api/validated/not-a-number?q=ok',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'hello' }),
          },
        ),
      },
      {
        part: 'pathQuery',
        request: new Request('http://localhost/api/validated/42', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'hello' }),
        }),
      },
      {
        part: 'body',
        request: new Request('http://localhost/api/validated/42?q=ok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: '   ' }),
        }),
      },
    ];

    for (const testCase of cases) {
      const response = await validatedRequestBackend.fetch(testCase.request);
      expect(response.status, testCase.part).toBe(400);
      expect(await response.json(), testCase.part).toEqual(
        expect.objectContaining({
          error: 'Request validation failed',
          details: expect.objectContaining({ part: testCase.part }),
        }),
      );
    }
    expect(validatedRequestHandlerCalls).toBe(1);
  });
  test('handles API route requests and preserves SerializableResult status', async () => {
    const request = new Request('http://localhost/api/echo/abc123?q=hello', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });

    const response = await backend.fetch(request);
    const payload = (await response.json()) as Result<
      { echo: string; id: string; q?: string },
      { type: 'EchoError' }
    > & { statusCode: number };

    expect(response.status).toBe(200);
    expect(payload.type).toBe('Ok');
    if (payload.type === 'Ok') {
      expect(payload.value).toEqual({
        echo: 'hi',
        id: 'abc123',
        q: 'hello',
      });
    }
    expect('ctx' in payload).toBe(false);
  });

  test('decodes captured path groups exactly once and rejects malformed escapes across public dispatch paths', async () => {
    let apiHandlerCalls = 0;
    let streamHandlerCalls = 0;
    let webhookHandlerCalls = 0;
    const pathBackend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {
        echo: createApiRouteHandler({
          route: echoRoute,
          handler: async (args) => {
            apiHandlerCalls++;
            return SerializableResult.toOk(
              { echo: args.body.message, id: args.pathParams.id },
              200,
            );
          },
        }),
      },
      streamHandlers: {
        notifications: createEventStreamHandler({
          route: notificationsStreamRoute,
          handler: async function* (args) {
            streamHandlerCalls++;
            yield {
              event: 'message' as const,
              data: { text: args.pathParams.roomId },
            };
            return Ok({ done: true as const });
          },
        }),
      },
      webhookHandlers: {
        pathDecodeWebhook: createWebhookHandler({
          name: 'pathDecodeWebhook',
          method: 'POST',
          path: '/api/webhook/:id',
          handler: (args) => {
            webhookHandlerCalls++;
            return new Response(args.pathParams.id);
          },
        }),
      },
      channelFactory: createInMemoryChannelFactory(),
    });

    const apiCases = [
      { encoded: 'runtime%3Aalpha', expected: 'runtime:alpha' },
      { encoded: 'space%20value', expected: 'space value' },
      { encoded: '%E6%9D%B1%E4%BA%AC', expected: '東京' },
      { encoded: 'folder%2Ffile', expected: 'folder/file' },
      { encoded: 'literal%252Fslash', expected: 'literal%2Fslash' },
    ];
    for (const testCase of apiCases) {
      const response = await pathBackend.fetch(
        new Request(`http://localhost/api/echo/${testCase.encoded}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'decoded' }),
        }),
      );

      expect(response.status, testCase.encoded).toBe(200);
      expect(await response.json(), testCase.encoded).toEqual(
        expect.objectContaining({
          type: 'Ok',
          value: expect.objectContaining({ id: testCase.expected }),
        }),
      );
    }
    expect(apiHandlerCalls).toBe(apiCases.length);

    const streamResponse = await pathBackend.fetch(
      new Request('http://localhost/api/stream/stream%2Froom', {
        headers: { Accept: 'text/event-stream' },
      }),
    );
    expect(streamResponse.status).toBe(200);
    expect(await streamResponse.text()).toContain(
      'data: {"text":"stream/room"}',
    );
    expect(streamHandlerCalls).toBe(1);

    const webhookResponse = await pathBackend.fetch(
      new Request('http://localhost/api/webhook/hook%20%E2%9C%93', {
        method: 'POST',
      }),
    );
    expect(webhookResponse.status).toBe(200);
    expect(await webhookResponse.text()).toBe('hook ✓');
    expect(webhookHandlerCalls).toBe(1);

    const malformedPathSegments = ['%', '%2', '%GG', '%E0%A4%A'];
    for (const malformedPathSegment of malformedPathSegments) {
      const apiResponse = await pathBackend.fetch(
        new Request(`http://localhost/api/echo/${malformedPathSegment}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'malformed' }),
        }),
      );
      const streamResponse = await pathBackend.fetch(
        new Request(`http://localhost/api/stream/${malformedPathSegment}`, {
          headers: { Accept: 'text/event-stream' },
        }),
      );
      const webhookResponse = await pathBackend.fetch(
        new Request(`http://localhost/api/webhook/${malformedPathSegment}`, {
          method: 'POST',
        }),
      );

      expect(apiResponse.status, `api ${malformedPathSegment}`).toBe(400);
      expect(streamResponse.status, `stream ${malformedPathSegment}`).toBe(400);
      expect(webhookResponse.status, `webhook ${malformedPathSegment}`).toBe(
        400,
      );
    }
    expect(apiHandlerCalls).toBe(apiCases.length);
    expect(streamHandlerCalls).toBe(1);
    expect(webhookHandlerCalls).toBe(1);
  });

  test('maps typed redirect metadata to Location while preserving JSON body for manual clients', async () => {
    const response = await redirectBackend.fetch(
      new Request('http://localhost/api/redirect/manual', {
        method: 'GET',
        redirect: 'manual',
      }),
    );

    expect(response.status).toBe(StatusCode.MOVED_TEMPORARILY);
    expect(response.headers.get('Location')).toBe('/signed-object');
    expect(response.headers.get('Content-Type')).toContain('application/json');
    const body = (await response.json()) as typeof redirectFixtureResponse;
    expect(body).toEqual(redirectFixtureResponse);
  });

  test('adds redirect Location through response context so created-context headers and cookies survive', async () => {
    const response = await redirectBackend.fetch(
      new Request('http://localhost/api/redirect/with-context', {
        method: 'GET',
        redirect: 'manual',
      }),
    );

    expect(response.status).toBe(StatusCode.MOVED_TEMPORARILY);
    expect(response.headers.get('Location')).toBe(
      '/signed-object-with-context',
    );
    expect(response.headers.get('X-Session-session')).toBe(
      JSON.stringify({ userId: 'redirect-user' }),
    );
    expect(response.headers.get('set-cookie')).toContain(
      'ctx-session-session=',
    );
    const body =
      (await response.json()) as typeof redirectWithContextFixtureResponse;
    expect(body).toEqual(redirectWithContextFixtureResponse);
  });

  test('keeps non-redirect location metadata JSON-only without setting Location header', async () => {
    const response = await redirectBackend.fetch(
      new Request('http://localhost/api/redirect/non-redirect-metadata', {
        method: 'GET',
        redirect: 'manual',
      }),
    );

    expect(response.status).toBe(StatusCode.OK);
    expect(response.headers.has('Location')).toBe(false);
    const body =
      (await response.json()) as typeof nonRedirectMetadataFixtureResponse;
    expect(body).toEqual(nonRedirectMetadataFixtureResponse);
  });

  test('applies W4 cache policy headers by backend route contract', async () => {
    const cases: Array<{
      name: string;
      request: () => Request;
      expectedPolicy: typeof publicApiPolicy | typeof privateApiPolicy;
      assertResponse: (response: Response, caseName: string) => Promise<void>;
    }> = [
      {
        name: 'branded codec-free public API is cacheable',
        request: () =>
          new Request('http://localhost/api/cache-policy/public?topic=status', {
            method: 'GET',
          }),
        expectedPolicy: publicApiPolicy,
        assertResponse: assertPolicyStatusResponse,
      },
      {
        name: 'unrelated authorization-like query keeps public API cacheable',
        request: () =>
          new Request(
            'http://localhost/api/cache-policy/public?authorizationToken=token',
            { method: 'GET' },
          ),
        expectedPolicy: publicApiPolicy,
        assertResponse: assertPolicyStatusResponse,
      },
      {
        name: 'exact authorization query forces private no-store',
        request: () =>
          new Request(
            'http://localhost/api/cache-policy/public?authorization=token',
            { method: 'GET' },
          ),
        expectedPolicy: privateApiPolicy,
        assertResponse: assertPolicyStatusResponse,
      },
      {
        name: 'factory-branded public API error response is private',
        request: () =>
          new Request('http://localhost/api/cache-policy/public-failure', {
            method: 'GET',
          }),
        expectedPolicy: privateApiPolicy,
        assertResponse: async (response, caseName) => {
          expect(response.status, caseName).toBe(404);
          const payload = (await response.json()) as SerializableResult<
            never,
            { code: 'PUBLIC_FAILURE' }
          >;
          expect(payload, caseName).toEqual({
            type: 'Err',
            error: { code: 'PUBLIC_FAILURE' },
            statusCode: 404,
          });
        },
      },
      {
        name: 'ordinary unbranded API route is private',
        request: () =>
          new Request('http://localhost/api/echo/private-id?q=private-query', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'private-body' }),
          }),
        expectedPolicy: privateApiPolicy,
        assertResponse: async (response, caseName) => {
          expect(response.status, caseName).toBe(200);
          const payload = (await response.json()) as Result<
            { echo: string; id: string; q?: string },
            { type: 'EchoError' }
          >;
          expect(payload.type, caseName).toBe('Ok');
          if (payload.type === 'Ok') {
            expect(payload.value, caseName).toEqual({
              echo: 'private-body',
              id: 'private-id',
              q: 'private-query',
            });
          }
        },
      },
      {
        name: 'context-reading API route is private',
        request: () =>
          new Request('http://localhost/api/profile', {
            method: 'GET',
            headers: {
              'X-Session-session': JSON.stringify({ userId: 'session-user' }),
            },
          }),
        expectedPolicy: privateApiPolicy,
        assertResponse: async (response, caseName) => {
          expect(response.status, caseName).toBe(200);
          const payload = (await response.json()) as Result<
            { userId: string | null },
            { type: 'AuthError' }
          >;
          expect(payload.type, caseName).toBe('Ok');
          if (payload.type === 'Ok') {
            expect(payload.value.userId, caseName).toBe('session-user');
          }
        },
      },
      {
        name: 'context-creating API route is private',
        request: () =>
          new Request('http://localhost/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: 'created-user' }),
          }),
        expectedPolicy: privateApiPolicy,
        assertResponse: async (response, caseName) => {
          expect(response.status, caseName).toBe(201);
          expect(response.headers.get('X-Session-session'), caseName).toBe(
            JSON.stringify({ userId: 'created-user' }),
          );
          expect(response.headers.get('set-cookie'), caseName).toContain(
            'ctx-session-session=',
          );
          const payload = (await response.json()) as Result<
            { ok: true },
            { type: 'LoginError' }
          >;
          expect(payload.type, caseName).toBe('Ok');
          if (payload.type === 'Ok') {
            expect(payload.value, caseName).toEqual({ ok: true });
          }
          expect('ctx' in payload, caseName).toBe(false);
        },
      },
      {
        name: 'copied public symbol on unregistered route stays private',
        request: () =>
          new Request('http://localhost/api/cache-policy/forged', {
            method: 'GET',
          }),
        expectedPolicy: privateApiPolicy,
        assertResponse: assertPolicyStatusResponse,
      },
    ];

    for (const policyCase of cases) {
      const response = await backend.fetch(policyCase.request());
      expectRoutePolicyHeaders(
        response,
        policyCase.expectedPolicy,
        policyCase.name,
      );
      await policyCase.assertResponse(response, policyCase.name);
    }
  });

  test('marks factory-branded public API business errors private without changing response', async () => {
    const response = await backend.fetch(
      new Request('http://localhost/api/cache-policy/public-failure', {
        method: 'GET',
      }),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(
      parseEdgePolicyHeader(response.headers.get(EDGE_POLICY_HEADER))
        ?.routeClass,
    ).toBe('api-private');

    const payload = (await response.json()) as SerializableResult<
      never,
      { code: 'PUBLIC_FAILURE' }
    >;
    expect(payload).toEqual({
      type: 'Err',
      error: { code: 'PUBLIC_FAILURE' },
      statusCode: 404,
    });
  });

  test('rejects malformed JSON without exposing the request body or invoking the handler', async () => {
    const secret = 'malformed-json-secret-9f4c';
    const malformedBody = `{"message":"${secret}`;
    const bodyExcerpt = malformedBody.slice(0, 20);
    let handlerCalls = 0;
    const malformedJsonBackend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {
        echo: createApiRouteHandler({
          route: echoRoute,
          handler: async (args) => {
            handlerCalls++;
            return SerializableResult.toOk(
              {
                echo: args.body.message,
                id: args.pathParams.id,
                q: args.pathQuery.q,
              },
              200,
            );
          },
        }),
      },
    });
    const request = new Request('http://localhost/api/echo/abc123', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: malformedBody,
    });

    const response = await malformedJsonBackend.fetch(request);
    const responseBody = await response.text();
    expect(responseBody).not.toContain(bodyExcerpt);

    expect(response.status).toBe(400);
    expectRoutePolicyHeaders(response, privateApiPolicy);
    expect(responseBody).not.toContain(secret);
    expect(responseBody).not.toContain(malformedBody);
    expect(JSON.parse(responseBody)).toEqual({
      error: 'Failed to parse JSON body',
    });
    expect(handlerCalls).toBe(0);
  });

  test('marks unmatched backend errors private without corrupting payload', async () => {
    const response = await backend.fetch(
      new Request('http://localhost/api/missing-route', {
        method: 'GET',
      }),
    );
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(404);
    expectRoutePolicyHeaders(response, privateApiPolicy);
    expect(payload.error).toBe('Not found');
  });

  test('dispatches webhook handlers by method and path before API JSON parsing', async () => {
    const observed: {
      body: string;
      header: string | null;
      pathParam: string | undefined;
      runRequestId: string | undefined;
    }[] = [];
    const passthroughHeaders = new Headers({
      'Content-Type': 'text/plain',
      'X-Webhook-Result': 'accepted',
    });
    const webhookResponse = new Response('webhook accepted', {
      status: 202,
      headers: passthroughHeaders,
    });
    const webhookBackend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {
        echo: createApiRouteHandler({
          route: echoRoute,
          handler: async () =>
            SerializableResult.toOk({ echo: 'api', id: 'same' }, 200),
        }),
      },
      webhookHandlers: {
        stripeWebhook: createWebhookHandler({
          name: 'stripeWebhook',
          method: 'POST',
          path: '/api/echo/:id',
          handler: (args, ctx) => {
            observed.push({
              body: args.body,
              header: args.headers.get('X-Signature'),
              pathParam: args.pathParams.id,
              runRequestId: ctx.run?.requestId,
            });
            return webhookResponse;
          },
        }),
      },
      buildHandlerRunContext: ({ request }) => ({
        requestId: request.headers.get('X-Request-ID') ?? undefined,
      }),
    });

    const exactBodyText = '{\n  "z": 1,\n  "a": [true, false]\n}';
    const webhookResult = await webhookBackend.fetch(
      new Request('http://localhost/api/echo/webhook-id', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Request-ID': 'req-webhook',
          'X-Signature': 'sig-123',
        },
        body: exactBodyText,
      }),
    );
    const wrongMethodResult = await webhookBackend.fetch(
      new Request('http://localhost/api/echo/webhook-id', {
        method: 'GET',
      }),
    );

    expect(webhookBackend.webhookHandlerNames).toEqual(['stripeWebhook']);
    expect(webhookBackend.webhookHandlers.stripeWebhook.route.name).toBe(
      'stripeWebhook',
    );
    expect(webhookResult).toBe(webhookResponse);
    expect(webhookResult.status).toBe(202);
    expect(webhookResult.headers.get('X-Webhook-Result')).toBe('accepted');
    expectRoutePolicyHeaders(webhookResult, privateApiPolicy);
    expect(await webhookResult.text()).toBe('webhook accepted');
    expect(wrongMethodResult.status).toBe(404);
    expectRoutePolicyHeaders(wrongMethodResult, privateApiPolicy);
    expect(observed).toEqual([
      {
        body: exactBodyText,
        header: 'sig-123',
        pathParam: 'webhook-id',
        runRequestId: 'req-webhook',
      },
    ]);
  });

  test('a webhook handler with maxBodyBytes refuses a longer body before it runs', async () => {
    const bodies: string[] = [];
    const bounded = createBackend({
      logLevel: 'fatal',
      apiHandlers: {},
      webhookHandlers: {
        boundedWebhook: createWebhookHandler({
          name: 'boundedWebhook',
          method: 'POST',
          path: '/api/bounded/:id',
          maxBodyBytes: 8,
          handler: (args) => {
            bodies.push(args.body);
            return new Response('accepted', { status: 202 });
          },
        }),
      },
    });
    const post = (body: string) =>
      bounded.fetch(
        new Request('http://localhost/api/bounded/one', {
          method: 'POST',
          body,
        }),
      );

    const within = await post('12345678');
    const beyond = await post('123456789');

    expect(within.status).toBe(202);
    expect(beyond.status).toBe(413);
    expectRoutePolicyHeaders(beyond, privateApiPolicy);
    expect(bodies).toEqual(['12345678']);
  });

  test('POST webhook with invalid JSON does not fall through to API body parsing', async () => {
    const webhookBackend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {
        echo: createApiRouteHandler({
          route: echoRoute,
          handler: async () =>
            SerializableResult.toOk({ echo: 'api', id: 'same' }, 200),
        }),
      },
      webhookHandlers: {
        invalidJsonWebhook: createWebhookHandler({
          name: 'invalidJsonWebhook',
          method: 'POST',
          path: '/api/echo/:id',
          handler: (args) =>
            new Response(args.body, {
              status: 209,
            }),
        }),
      },
    });

    const response = await webhookBackend.fetch(
      new Request('http://localhost/api/echo/not-json', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: '{"message":',
      }),
    );

    expect(response.status).toBe(209);
    expectRoutePolicyHeaders(response, privateApiPolicy);
  });

  test('exposes multipart route files as TypedFormData and TypedBlob values', async () => {
    const observed: ObservedUpload[] = [];
    const uploadBackend = createUploadBackend(observed);
    const formData = new FormData();
    formData.set('__body__', JSON.stringify({ note: 'hello' }));
    formData.set(
      'image',
      new File(['jpeg'], 'proof.jpg', { type: MimeType.IMAGE_JPEG }),
    );

    const response = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-image', {
        method: 'POST',
        body: formData,
      }),
    );

    expect(response.status).toBe(200);
    expect(observed).toEqual([
      {
        filesIsTypedFormData: true,
        imageIsTypedBlob: true,
        imageName: 'proof.jpg',
        imageMimeType: MimeType.IMAGE_JPEG,
        body: { note: 'hello' },
      },
    ]);
  });

  test('accepts multipart text/html file parameters and exposes canonical metadata', async () => {
    const observed: ObservedHtmlUpload[] = [];
    const uploadBackend = createUploadHtmlBackend(observed);
    const formData = new FormData();
    formData.set('__body__', JSON.stringify({ note: 'html upload' }));
    formData.set(
      'document',
      new File(['<h1>Proof</h1>'], 'proof.html', {
        type: 'text/html;charset=utf-8',
      }),
    );

    const response = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-html', {
        method: 'POST',
        body: formData,
      }),
    );

    expect(response.status).toBe(200);
    expect(observed).toEqual([
      {
        filesIsTypedFormData: true,
        documentIsTypedBlob: true,
        documentName: 'proof.html',
        documentMimeType: MimeType.TEXT_HTML,
        body: { note: 'html upload' },
      },
    ]);
  });

  test('classifies multipart requests by case-insensitive Content-Type essence', async () => {
    const observed: ObservedHtmlUpload[] = [];
    const uploadBackend = createUploadHtmlBackend(observed);
    const boundary = 'HtmlBoundaryCase';
    const multipartBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="__body__"',
      '',
      JSON.stringify({ note: 'case varied multipart' }),
      `--${boundary}`,
      'Content-Disposition: form-data; name="document"; filename="proof.html"',
      'Content-Type: text/html;charset=utf-8',
      '',
      '<h1>Proof</h1>',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    const response = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-html', {
        method: 'POST',
        headers: {
          'Content-Type': `Multipart/Form-Data; boundary=${boundary}`,
        },
        body: multipartBody,
      }),
    );

    expect(response.status).toBe(200);
    expect(observed).toEqual([
      {
        filesIsTypedFormData: true,
        documentIsTypedBlob: true,
        documentName: 'proof.html',
        documentMimeType: MimeType.TEXT_HTML,
        body: { note: 'case varied multipart' },
      },
    ]);
  });

  test('does not classify non-multipart Content-Type parameters as multipart', async () => {
    const observed: ObservedHtmlUpload[] = [];
    const uploadBackend = createUploadHtmlBackend(observed);

    const response = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-html', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; profile=multipart/form-data',
        },
        body: JSON.stringify({ note: 'json with misleading parameter' }),
      }),
    );

    expect(response.status).toBe(200);
    expect(observed).toEqual([
      {
        filesIsTypedFormData: true,
        documentIsTypedBlob: false,
        documentName: null,
        documentMimeType: null,
        body: { note: 'json with misleading parameter' },
      },
    ]);
  });

  test('classifies JSON requests by case-insensitive Content-Type essence', async () => {
    const observed: ObservedHtmlUpload[] = [];
    const uploadBackend = createUploadHtmlBackend(observed);

    const response = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-html', {
        method: 'POST',
        headers: { 'Content-Type': 'Application/JSON; Charset=UTF-8' },
        body: JSON.stringify({ note: 'case varied json' }),
      }),
    );

    expect(response.status).toBe(200);
    expect(observed).toEqual([
      {
        filesIsTypedFormData: true,
        documentIsTypedBlob: false,
        documentName: null,
        documentMimeType: null,
        body: { note: 'case varied json' },
      },
    ]);
  });

  test('rejects multipart file parameters when the MIME essence is unsupported', async () => {
    const observed: ObservedHtmlUpload[] = [];
    const uploadBackend = createUploadHtmlBackend(observed);
    const formData = new FormData();
    formData.set(
      'document',
      new File(['<svg />'], 'proof.svg', {
        type: 'application/xml;profile=text/html;charset=utf-8',
      }),
    );

    const response = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-html', {
        method: 'POST',
        body: formData,
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.text()).toContain('multipart field document');
    expect(observed).toEqual([]);
  });

  test('provides empty TypedFormData for optional file inputs without multipart files', async () => {
    const observed: ObservedUpload[] = [];
    const uploadBackend = createUploadBackend(observed);

    const response = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-image', {
        method: 'POST',
        headers: { 'Content-Type': MimeType.APPLICATION_JSON },
        body: JSON.stringify({ note: 'json body' }),
      }),
    );

    expect(response.status).toBe(200);
    expect(observed).toEqual([
      {
        filesIsTypedFormData: true,
        imageIsTypedBlob: false,
        imageName: null,
        imageMimeType: null,
        body: { note: 'json body' },
      },
    ]);
  });

  test('rejects missing required file inputs before handler execution', async () => {
    const observed: ObservedUpload[] = [];
    const uploadBackend = createRequiredUploadBackend(observed);
    const formData = new FormData();
    formData.set('__body__', JSON.stringify({ note: 'missing file' }));

    const missingMultipartFile = await uploadBackend.fetch(
      new Request('http://localhost/api/required-upload-image', {
        method: 'POST',
        body: formData,
      }),
    );
    expect(missingMultipartFile.status).toBe(400);
    expect(
      ((await missingMultipartFile.json()) as { error: string }).error,
    ).toBe('Missing required file for multipart field image');

    const jsonBody = await uploadBackend.fetch(
      new Request('http://localhost/api/required-upload-image', {
        method: 'POST',
        headers: { 'Content-Type': MimeType.APPLICATION_JSON },
        body: JSON.stringify({ note: 'json body' }),
      }),
    );
    expect(jsonBody.status).toBe(400);
    expect(((await jsonBody.json()) as { error: string }).error).toBe(
      'Expected multipart/form-data request for file route',
    );
    expect(observed).toEqual([]);
  });

  test('rejects invalid multipart body and file fields before handler execution', async () => {
    const observed: ObservedUpload[] = [];
    const uploadBackend = createUploadBackend(observed);
    const fileBody = new FormData();
    fileBody.set(
      '__body__',
      new File(['{}'], 'body.json', { type: MimeType.APPLICATION_JSON }),
    );

    const invalidBody = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-image', {
        method: 'POST',
        body: fileBody,
      }),
    );
    expect(invalidBody.status).toBe(400);
    expect(((await invalidBody.json()) as { error: string }).error).toBe(
      'Expected string value for multipart field __body__',
    );

    const wrongMime = new FormData();
    wrongMime.set(
      'image',
      new File(['png'], 'proof.png', { type: MimeType.IMAGE_PNG }),
    );
    const invalidFile = await uploadBackend.fetch(
      new Request('http://localhost/api/upload-image', {
        method: 'POST',
        body: wrongMime,
      }),
    );
    expect(invalidFile.status).toBe(400);
    expect(((await invalidFile.json()) as { error: string }).error).toBe(
      `Unsupported MIME type ${MimeType.IMAGE_PNG} for multipart field image`,
    );
    expect(observed).toEqual([]);
  });

  test('returns 500 when a handler throws', async () => {
    const request = new Request('http://localhost/api/crash', {
      method: 'GET',
    });

    const response = await backend.fetch(request);
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(500);
    expectRoutePolicyHeaders(response, privateApiPolicy);
    expect(payload.error).toBe('Internal server error');
  });

  test('prefers query context over header and cookie', async () => {
    const url = new URL('http://localhost/api/profile');
    url.searchParams.set(
      'ctx-session-session',
      JSON.stringify({ userId: 'query-user' }),
    );

    const request = new Request(url, {
      method: 'GET',
      headers: {
        'X-Session-session': JSON.stringify({ userId: 'header-user' }),
        Cookie: `ctx-session-session=${encodeURIComponent(JSON.stringify({ userId: 'cookie-user' }))}`,
      },
    });

    const response = await backend.fetch(request);
    const payload = (await response.json()) as Result<
      { userId: string | null },
      { type: 'AuthError' }
    >;

    expect(response.status).toBe(200);
    expect(payload.type).toBe('Ok');
    if (payload.type === 'Ok') {
      expect(payload.value.userId).toBe('query-user');
    }
  });

  test('falls back to default context on parse errors', async () => {
    const request = new Request('http://localhost/api/profile', {
      method: 'GET',
      headers: {
        'X-Session-session': 'not-json',
      },
    });

    const response = await backend.fetch(request);
    const payload = (await response.json()) as Result<
      { userId: string | null },
      { type: 'AuthError' }
    >;

    expect(response.status).toBe(200);
    expect(payload.type).toBe('Ok');
    if (payload.type === 'Ok') {
      expect(payload.value.userId).toBe(null);
    }
  });

  test('writes created context values to response headers and cookies', async () => {
    const request = new Request('http://localhost/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alice' }),
    });

    const response = await backend.fetch(request);

    expect(response.status).toBe(201);
    expect(response.headers.get('X-Session-session')).toBe(
      JSON.stringify({ userId: 'alice' }),
    );

    const setCookie = response.headers.get('set-cookie');
    expect(setCookie).toContain('ctx-session-session=');
    expect(setCookie).toContain('HttpOnly');

    const payload = (await response.json()) as Result<
      { ok: true },
      { type: 'LoginError' }
    >;
    expect('ctx' in payload).toBe(false);
  });

  test('keeps created context out of creates-context error response bodies', async () => {
    const errorBackend = createBackend({
      logLevel: 'fatal',
      apiHandlers: {
        login: createApiRouteHandler({
          route: loginRoute,
          handler: async (args) => ({
            ...SerializableResult.toErr({ type: 'LoginError' as const }, 403),
            ctx: {
              session: {
                userId: args.body.userId,
              },
            },
          }),
        }),
      },
    });

    const response = await errorBackend.fetch(
      new Request('http://localhost/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'denied-user' }),
      }),
    );

    const payload = (await response.json()) as Result<
      { ok: true },
      { type: 'LoginError' }
    >;

    expect(response.status).toBe(403);
    expect(response.headers.get('X-Session-session')).toBe(
      JSON.stringify({ userId: 'denied-user' }),
    );
    expect(response.headers.get('set-cookie')).toContain(
      'ctx-session-session=',
    );
    expect(payload.type).toBe('Err');
    if (payload.type === 'Err') {
      expect(payload.error).toEqual({ type: 'LoginError' });
    }
    expect('ctx' in payload).toBe(false);
  });

  test('does not write read-only context codec values back to the response', async () => {
    const request = new Request('http://localhost/api/profile', {
      method: 'GET',
      headers: {
        'X-Session-session': JSON.stringify({ userId: 'readonly-user' }),
      },
    });

    const response = await backend.fetch(request);

    expect(response.status).toBe(200);
    expect(response.headers.has('X-Session-session')).toBe(false);
    expect(response.headers.has('set-cookie')).toBe(false);
  });

  test('passes backend run context as ctx.run without route codec entries', async () => {
    const observedRunValues: string[] = [];
    const runBackend = createBackend({
      logLevel: 'fatal',
      buildHandlerRunContext: ({ request }) => ({
        requestId: request.headers.get('X-Request-ID') ?? 'missing',
      }),
      apiHandlers: {
        profile: createApiRouteHandler<
          typeof profileRoute,
          { requestId: string }
        >({
          route: profileRoute,
          handler: async (_args, ctx) => {
            observedRunValues.push(ctx.run.requestId);
            return SerializableResult.toOk(
              {
                userId:
                  ctx.session.type === 'Ok'
                    ? (ctx.session.value?.userId ?? null)
                    : null,
              },
              200,
            );
          },
        }),
      },
    });

    const response = await runBackend.fetch(
      new Request('http://localhost/api/profile', {
        method: 'GET',
        headers: {
          'X-Request-ID': 'run-123',
          'X-Session-session': JSON.stringify({ userId: 'alice' }),
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(observedRunValues).toEqual(['run-123']);
  });
});
