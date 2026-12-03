import { afterEach, describe, expect, mock, test } from 'bun:test';
import { TypedFormData } from '@inkibra/api-base/classes/typed-form-data';
import initLogger, { type Logger } from '@inkibra/logger';
import { HttpMethod } from '../constants/http-method';
import { MimeType } from '../constants/mime-type';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from './api-route';
import {
  createFetchTransport,
  createMemoryStorageAdapter,
  implementApiRoutes,
} from './fetch-provider';
import { SerializableResult } from './result';

const createMockLogger = (): Logger =>
  initLogger('fetch-provider-multipart-test');

const okRouteResponse = SerializableResult.toOk(
  { ok: true as const },
  StatusCode.OK,
);

const uploadRoute = createAPIRoute({
  name: 'UploadFiles',
  method: HttpMethod.POST,
  path: '/api/upload',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    { note?: string },
    typeof okRouteResponse
  >({
    pathParams: () => ({ success: true, data: {} }),
    pathQuery: () => ({ success: true, data: {} }),
    body: (input) => ({
      success: true,
      data: (input as { note?: string }) ?? {},
    }),
    response: () => ({ success: true, data: okRouteResponse }),
  }),
  fileInput: {
    attachments: { allowableMimeTypes: [MimeType.IMAGE_PNG], maxCount: 2 },
  },
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('FetchProvider multipart upload transport', () => {
  test('serializes file routes as multipart form data with __body__', async () => {
    const fetchMock = mock(async (request: Request) => {
      const formData = await request.formData();
      const attachments = formData.getAll('attachments');
      expect(attachments).toHaveLength(2);
      expect((attachments[0] as File).name).toBe('one.png');
      expect((attachments[1] as File).name).toBe('two.png');
      expect(formData.get('__body__')).toBe('{"note":"hello"}');
      expect(request.headers.get('Content-Type')).toMatch(
        /^multipart\/form-data; boundary=/,
      );
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: true,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });

    const files = new TypedFormData(uploadRoute.fileInput);
    files.append(
      'attachments',
      new File(['a'], 'one.png', { type: MimeType.IMAGE_PNG }),
    );
    files.append(
      'attachments',
      new File(['b'], 'two.png', { type: MimeType.IMAGE_PNG }),
    );

    const handler = transport.createApiHandler(uploadRoute);
    const result = await handler.execute(
      {
        pathParams: {},
        pathQuery: {},
        body: { note: 'hello' },
        files,
      },
      {},
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.type).toBe('Ok');
  });

  test('implementApiRoutes preserves multipart uploads for execute handlers', async () => {
    const fetchMock = mock(async (request: Request) => {
      const formData = await request.formData();
      expect(formData.getAll('attachments')).toHaveLength(1);
      expect(formData.get('__body__')).toBe('{"note":"from route object"}');
      expect(request.headers.get('Content-Type')).toMatch(
        /^multipart\/form-data; boundary=/,
      );
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: true,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });

    const files = new TypedFormData(uploadRoute.fileInput);
    files.append(
      'attachments',
      new File(['a'], 'one.png', { type: MimeType.IMAGE_PNG }),
    );

    const apiRoutes = implementApiRoutes(transport.provider, {
      upload: uploadRoute,
    });

    const result = await apiRoutes.upload.execute(
      {
        pathParams: {},
        pathQuery: {},
        body: { note: 'from route object' },
        files,
      },
      {},
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.type).toBe('Ok');
  });

  test('serializes empty file routes as multipart form data with __body__', async () => {
    const fetchMock = mock(async (request: Request) => {
      const formData = await request.formData();
      expect(formData.getAll('attachments')).toHaveLength(0);
      expect(formData.get('__body__')).toBe('{"note":"hello"}');
      expect(request.headers.get('Content-Type')).toMatch(
        /^multipart\/form-data; boundary=/,
      );
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: true,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });

    const files = new TypedFormData(uploadRoute.fileInput);
    const handler = transport.createApiHandler(uploadRoute);
    const result = await handler.execute(
      {
        pathParams: {},
        pathQuery: {},
        body: { note: 'hello' },
        files,
      },
      {},
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.type).toBe('Ok');
  });
});
