import { describe, expect, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { MimeType } from '../constants/mime-type';
import { StatusCode } from '../constants/status-code';
import {
  type AnyApiRoute,
  createAPIRoute,
  createPublicAPIRoute,
  defineRouteSchema,
  isContextualApiRoute,
  isPublicApiRoute,
} from './api-route';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
} from './event-stream-route';
import { SerializableResult } from './result';

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function isNoteBody(input: unknown): input is { note?: string } {
  return (
    typeof input === 'object' &&
    input !== null &&
    (!('note' in input) || typeof input.note === 'string')
  );
}

const okRouteResponse = SerializableResult.toOk(
  { ok: true as const },
  StatusCode.OK,
);

const emptyGetSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof okRouteResponse
>({
  pathParams: () => okValidation({}),
  pathQuery: () => okValidation({}),
  body: () => okValidation(undefined),
  response: () => okValidation(okRouteResponse),
});

const noteUploadSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  { note?: string },
  typeof okRouteResponse
>({
  pathParams: () => okValidation({}),
  pathQuery: () => okValidation({}),
  body: (input) => okValidation(isNoteBody(input) ? input : {}),
  response: () => okValidation(okRouteResponse),
});

const authCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  defaultValue: { subject: 'visitor' },
  schema: defineContextSchema<{ subject: string }>({
    dataValidator: (input) =>
      typeof input === 'object' &&
      input !== null &&
      'subject' in input &&
      typeof input.subject === 'string'
        ? okValidation({ subject: input.subject })
        : { success: false, errors: [], data: input },
  }),
});

const publicStatusRoute = createPublicAPIRoute({
  name: 'PublicStatus',
  method: HttpMethod.GET,
  path: '/api/public/status',
  schema: emptyGetSchema,
});

const uploadFileInput = {
  attachments: { allowableMimeTypes: [MimeType.IMAGE_PNG], maxCount: 2 },
};

const publicUploadRoute = createPublicAPIRoute({
  name: 'PublicUpload',
  method: HttpMethod.POST,
  path: '/api/public/upload',
  schema: noteUploadSchema,
  fileInput: uploadFileInput,
});

const codecFreePrivateRoute = createAPIRoute({
  name: 'CodecFreePrivate',
  method: HttpMethod.GET,
  path: '/api/private/codec-free',
  schema: emptyGetSchema,
});

const contextualReadRoute = createAPIRoute({
  name: 'ContextualRead',
  method: HttpMethod.GET,
  path: '/api/private/read-auth',
  schema: emptyGetSchema,
  contextCodec: { auth: authCodec },
});

const createsContextRoute = createAPIRoute({
  name: 'CreatesContext',
  method: HttpMethod.POST,
  path: '/api/private/create-auth',
  schema: emptyGetSchema,
  createsContextCodec: { auth: authCodec },
});

const eventStreamRoute = createEventStreamRoute({
  name: 'PublicControlStream',
  path: '/api/public/events',
  schema: defineEventStreamSchema({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    eventTypes: () => okValidation({ tick: { count: 1 } }),
  }),
});

const wellKnownPublicApiRouteSymbol = Symbol.for(
  'inkibra.router.publicApiRoute',
);

function readAnyApiRoute(route: AnyApiRoute) {
  return {
    name: route.name,
    method: route.method,
    path: route.constructPath({ pathParams: {}, pathQuery: undefined }),
    body: route.validateBody({ note: 'ordinary route behavior' }),
  };
}

describe('createPublicAPIRoute runtime brand', () => {
  test('brands explicit public routes without exposing the brand during enumeration', () => {
    const symbolDescriptors = Object.getOwnPropertySymbols(publicStatusRoute)
      .map((symbol) =>
        Object.getOwnPropertyDescriptor(publicStatusRoute, symbol),
      )
      .filter((descriptor) => descriptor !== undefined);

    expect(isPublicApiRoute(publicStatusRoute)).toBe(true);
    expect(symbolDescriptors).toContainEqual(
      expect.objectContaining({ enumerable: false, value: true }),
    );
    expect(symbolDescriptors).not.toContainEqual(
      expect.objectContaining({ enumerable: true, value: true }),
    );
    expect(Object.keys(publicStatusRoute)).toEqual([]);
  });

  test('keeps public API routes codec-free while preserving ordinary route behavior and file input', () => {
    expect(publicStatusRoute.contextCodec).toBeUndefined();
    expect(publicStatusRoute.createsContextCodec).toBeUndefined();
    expect(publicUploadRoute.contextCodec).toBeUndefined();
    expect(publicUploadRoute.createsContextCodec).toBeUndefined();

    expect(publicUploadRoute.fileInput).toBe(uploadFileInput);
    expect(publicUploadRoute.hasFileInput).toBe(true);

    const compatibleRoute = readAnyApiRoute(publicUploadRoute);
    expect(compatibleRoute).toEqual({
      name: 'PublicUpload',
      method: HttpMethod.POST,
      path: '/api/public/upload',
      body: okValidation({ note: 'ordinary route behavior' }),
    });
  });
});

describe('API route runtime predicates', () => {
  test('distinguish explicit public intent from codec absence and contextual private routes', () => {
    expect(codecFreePrivateRoute.contextCodec).toBeUndefined();
    expect(codecFreePrivateRoute.createsContextCodec).toBeUndefined();

    const cases: Array<{
      name: string;
      route: AnyApiRoute;
      public: boolean;
      contextual: boolean;
    }> = [
      {
        name: 'branded public codec-free route',
        route: publicStatusRoute,
        public: true,
        contextual: false,
      },
      {
        name: 'unbranded codec-free route',
        route: codecFreePrivateRoute,
        public: false,
        contextual: false,
      },
      {
        name: 'context-reading route',
        route: contextualReadRoute,
        public: false,
        contextual: true,
      },
      {
        name: 'context-creating route',
        route: createsContextRoute,
        public: false,
        contextual: true,
      },
    ];

    for (const routeCase of cases) {
      expect(isPublicApiRoute(routeCase.route), routeCase.name).toBe(
        routeCase.public,
      );
      expect(isContextualApiRoute(routeCase.route), routeCase.name).toBe(
        routeCase.contextual,
      );
    }
  });

  test('does not accept globally registered public symbol forgeries', () => {
    const forgedContextualRoute = createAPIRoute({
      name: 'ForgedContextualRead',
      method: HttpMethod.GET,
      path: '/api/private/forged-read-auth',
      schema: emptyGetSchema,
      contextCodec: { auth: authCodec },
    });
    const forgedCodecFreeRoute = createAPIRoute({
      name: 'ForgedCodecFreePrivate',
      method: HttpMethod.GET,
      path: '/api/private/forged-codec-free',
      schema: emptyGetSchema,
    });

    Object.defineProperty(
      forgedContextualRoute,
      wellKnownPublicApiRouteSymbol,
      {
        value: true,
        enumerable: false,
      },
    );
    Object.defineProperty(forgedCodecFreeRoute, wellKnownPublicApiRouteSymbol, {
      value: true,
      enumerable: false,
    });

    expect(Object.getOwnPropertySymbols(forgedContextualRoute)).toContain(
      wellKnownPublicApiRouteSymbol,
    );
    expect(Object.getOwnPropertySymbols(forgedCodecFreeRoute)).toContain(
      wellKnownPublicApiRouteSymbol,
    );
    expect(isPublicApiRoute(forgedContextualRoute)).toBe(false);
    expect(isPublicApiRoute(forgedCodecFreeRoute)).toBe(false);
    expect(isContextualApiRoute(forgedContextualRoute)).toBe(true);
    expect(isContextualApiRoute(forgedCodecFreeRoute)).toBe(false);
  });

  test('does not treat event-stream controls as public API routes', () => {
    expect(isPublicApiRoute(eventStreamRoute)).toBe(false);
  });
});
