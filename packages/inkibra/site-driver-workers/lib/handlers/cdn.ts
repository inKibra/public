import {
  type RemoteBinaryLocatorRequest,
  RemoteBinaryLocatorUtil,
} from '@inkibra/api-base/constants/remote-binary-locator';
import type { SiteDriverConfig } from '@inkibra/site-driver-core';
import { getCdnBucketBindingName } from '../config';
import { validateSignedRemoteBinaryLocatorRequest } from '../remote-binary-locator-signing';

type CdnEnv = Record<string, unknown> & {
  IMAGES?: ImagesBinding;
  CDN_SIGNATURE_SECRET?: string;
  CDN_SIGNATURE_ISSUER?: string;
};

type ImageTransformOptions = {
  width?: number;
  height?: number;
  fit?: 'scale-down' | 'contain' | 'cover' | 'crop' | 'pad';
  format?: 'auto' | 'webp' | 'avif' | 'json' | 'jpeg' | 'png';
  quality?: number;
};

type PrivateAccessValidationResult =
  { ok: true } | { ok: false; response: Response };

const CACHE_CONTROL_PUBLIC = 'public, max-age=31536000, immutable';
const CACHE_CONTROL_ERROR = 'public, max-age=300';
const DEFAULT_MAX_WIDTH_FOR_FORMAT_ONLY = 1600;

export async function handleCdnRequest(
  request: Request,
  env: CdnEnv,
  ctx: ExecutionContext,
  config: SiteDriverConfig,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const privacyLevel = getPrivacyLevel(pathname);
    const isPrivateRequest = privacyLevel === 'private';

    const hasRange = request.headers.has('Range');
    if (!isPrivateRequest && request.method === 'GET' && !hasRange) {
      const cache = await caches.open('default');
      const cachedResponse = await cache.match(request);
      if (cachedResponse) {
        return cachedResponse;
      }
    }

    const imageTransformOptions = parseImageTransformOptions(url);
    const contentType = getContentType(pathname);
    const hasTransforms = imageTransformOptions && isImageType(contentType);
    const response = await serveAsset(
      request,
      env,
      pathname,
      config,
      hasTransforms ? imageTransformOptions : undefined,
    );

    if (
      !isPrivateRequest &&
      response.ok &&
      request.method === 'GET' &&
      !hasRange
    ) {
      ctx.waitUntil(
        caches
          .open('default')
          .then((cache) => cache.put(request, response.clone())),
      );
    }

    return response;
  } catch {
    return new Response('Internal Server Error', {
      status: 500,
      headers: {
        'Content-Type': 'text/plain',
        'Cache-Control': CACHE_CONTROL_ERROR,
      },
    });
  }
}

function createErrorResponse(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: {
      'Content-Type': 'text/plain',
      'Cache-Control': CACHE_CONTROL_ERROR,
    },
  });
}

function getBucketName(pathname: string): string | null {
  const parts = pathname.split('/').filter(Boolean);
  return parts[0] || null;
}

function getR2Key(pathname: string): string | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length < 2) {
    return null;
  }
  return parts.slice(1).join('/');
}

function getPrivacyLevel(pathname: string): 'public' | 'private' | null {
  const parts = pathname.split('/').filter(Boolean);
  const privacyLevel = parts[2];
  if (privacyLevel === 'public' || privacyLevel === 'private') {
    return privacyLevel;
  }
  return null;
}

function getContentType(pathname: string): string {
  const ext = pathname.split('.').pop()?.toLowerCase();
  const mimeTypes: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    pdf: 'application/pdf',
    json: 'application/json',
    txt: 'text/plain',
    html: 'text/html',
    css: 'text/css',
    js: 'text/javascript',
  };

  return mimeTypes[ext || ''] || 'application/octet-stream';
}

function isImageType(contentType: string): boolean {
  return contentType.startsWith('image/') && !contentType.includes('svg');
}

function parseImageTransformOptions(url: URL): ImageTransformOptions | null {
  const width = url.searchParams.get('width');
  const height = url.searchParams.get('height');
  const fit = url.searchParams.get('fit');
  const format = url.searchParams.get('format');
  const quality = url.searchParams.get('quality');

  if (!width && !height && !fit && !format && !quality) {
    return null;
  }

  const options: ImageTransformOptions = {};
  if (width) {
    const parsed = Number.parseInt(width, 10);
    if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 4096) {
      options.width = parsed;
    }
  }
  if (height) {
    const parsed = Number.parseInt(height, 10);
    if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 4096) {
      options.height = parsed;
    }
  }
  if (fit && ['scale-down', 'contain', 'cover', 'crop', 'pad'].includes(fit)) {
    options.fit = fit as ImageTransformOptions['fit'];
  }
  if (
    format &&
    ['auto', 'webp', 'avif', 'json', 'jpeg', 'png'].includes(format)
  ) {
    options.format = format as ImageTransformOptions['format'];
  }
  if (quality) {
    const parsed = Number.parseInt(quality, 10);
    if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 100) {
      options.quality = parsed;
    }
  }

  return Object.keys(options).length > 0 ? options : null;
}

type ByteRange = {
  offset: number;
  length: number;
};

type ByteRangeResult =
  | { status: 'satisfiable'; range: ByteRange }
  | { status: 'unsatisfiable' }
  | { status: 'ignore' };

function parseByteRange(value: string, size: number): ByteRangeResult {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match) return { status: 'ignore' };

  const [, startValue = '', endValue = ''] = match;
  if (startValue.length === 0 && endValue.length === 0) {
    return { status: 'ignore' };
  }
  if (size === 0) return { status: 'unsatisfiable' };

  if (startValue.length === 0) {
    const suffix = Number(endValue);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { status: 'ignore' };
    }
    const length = Math.min(suffix, size);
    return {
      status: 'satisfiable',
      range: { offset: size - length, length },
    };
  }

  const offset = Number(startValue);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return { status: 'ignore' };
  }
  if (offset >= size) return { status: 'unsatisfiable' };
  if (endValue.length === 0) {
    return {
      status: 'satisfiable',
      range: { offset, length: size - offset },
    };
  }

  const requestedEnd = Number(endValue);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < offset) {
    return { status: 'ignore' };
  }
  const end = Math.min(requestedEnd, size - 1);
  return {
    status: 'satisfiable',
    range: { offset, length: end - offset + 1 },
  };
}

function ifRangeMatches(value: string, object: R2Object): boolean {
  const etag = object.httpEtag || object.etag;
  if (value.startsWith('"')) return value === etag;
  if (value.startsWith('W/')) return false;

  const validatorTime = Date.parse(value);
  if (!Number.isFinite(validatorTime) || !object.uploaded) return false;
  return (
    Math.floor(object.uploaded.getTime() / 1000) <=
    Math.floor(validatorTime / 1000)
  );
}

async function applyImageTransformations(
  bucket: R2Bucket,
  key: string,
  options: ImageTransformOptions,
  request: Request,
  env: CdnEnv,
): Promise<Response> {
  const object = await bucket.get(key);
  if (!object) {
    throw new Error(`Object not found in R2: ${key}`);
  }
  if (!env.IMAGES) {
    throw new Error('Images binding not configured on worker');
  }

  const acceptHeader = request.headers.get('Accept') || '';
  const hasExplicitSize = Boolean(options.width || options.height);
  const transformOptions: {
    width?: number;
    height?: number;
    fit?: 'scale-down' | 'contain' | 'cover' | 'crop' | 'pad';
    quality?: number;
  } = {};
  if (options.width) transformOptions.width = options.width;
  if (options.height) transformOptions.height = options.height;
  if (options.fit) transformOptions.fit = options.fit;
  if (options.quality) transformOptions.quality = options.quality;

  if (options.format && !hasExplicitSize) {
    transformOptions.width = DEFAULT_MAX_WIDTH_FOR_FORMAT_ONLY;
    transformOptions.fit ??= 'scale-down';
  }

  let outputFormat:
    | 'image/webp'
    | 'image/avif'
    | 'image/jpeg'
    | 'image/png'
    | 'image/gif'
    | 'rgb'
    | 'rgba' = 'image/webp';

  if (
    options.format &&
    options.format !== 'auto' &&
    options.format !== 'json'
  ) {
    const formatMap: Record<
      string,
      | 'image/webp'
      | 'image/avif'
      | 'image/jpeg'
      | 'image/png'
      | 'image/gif'
      | 'rgb'
      | 'rgba'
    > = {
      webp: 'image/webp',
      avif: 'image/avif',
      jpeg: 'image/jpeg',
      png: 'image/png',
    };
    outputFormat = formatMap[options.format] ?? outputFormat;
  } else if (options.format === 'auto') {
    if (/image\/webp/.test(acceptHeader)) {
      outputFormat = 'image/webp';
    } else if (/image\/avif/.test(acceptHeader)) {
      outputFormat = 'image/avif';
    }
  }

  let transformer = env.IMAGES.input(object.body);
  if (Object.keys(transformOptions).length > 0) {
    transformer = transformer.transform(transformOptions);
  }

  const result = await transformer.output({
    format: outputFormat,
    quality: options.quality,
  });
  return result.response();
}

async function serveAsset(
  request: Request,
  env: CdnEnv,
  pathname: string,
  config: SiteDriverConfig,
  imageTransformOptions?: ImageTransformOptions,
): Promise<Response> {
  const url = new URL(request.url);
  const bucketName = getBucketName(pathname);
  if (!bucketName) {
    return createErrorResponse(
      'Bad Request: Bucket name required in path',
      400,
    );
  }

  const bindingName = getCdnBucketBindingName(config, bucketName);
  const bucket = bindingName ? env[bindingName] : undefined;
  if (!isR2Bucket(bucket)) {
    return new Response(`Not Found: Bucket '${bucketName}' not found`, {
      status: 404,
      headers: {
        'Content-Type': 'text/plain',
        'Cache-Control': CACHE_CONTROL_ERROR,
      },
    });
  }

  const key = getR2Key(pathname);
  if (!key) {
    return createErrorResponse('Bad Request: Invalid path', 400);
  }

  const privacyLevel = getPrivacyLevel(pathname);
  if (!privacyLevel) {
    return createErrorResponse('Unauthorized: Invalid privacy level', 401);
  }
  if (privacyLevel === 'private') {
    const privateAccess = await validatePrivateAccess(env, pathname, url);
    if (!privateAccess.ok) {
      return privateAccess.response;
    }
  }

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, If-Range, If-None-Match',
      },
    });
  }

  let object: R2ObjectBody | null;
  let byteRange: ByteRange | undefined;
  if (imageTransformOptions) {
    object = await bucket.get(key);
    if (!object) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain',
          'Cache-Control': CACHE_CONTROL_ERROR,
        },
      });
    }

    try {
      const transformedResponse = await applyImageTransformations(
        bucket,
        key,
        imageTransformOptions,
        request,
        env,
      );
      if (transformedResponse.ok) {
        const headers = new Headers(transformedResponse.headers);
        headers.set('Access-Control-Allow-Origin', '*');
        headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        headers.set(
          'Access-Control-Allow-Headers',
          'Range, If-Range, If-None-Match',
        );

        const originalEtag = object.httpEtag || object.etag || '';
        const transformKey = JSON.stringify(imageTransformOptions);
        const transformedEtag = `"${btoa(originalEtag + transformKey).slice(0, 32)}"`;
        headers.set('ETag', transformedEtag);

        return new Response(transformedResponse.body, {
          status: transformedResponse.status,
          headers,
        });
      }
    } catch {
      // Fall back to original asset below.
    }

    object = await bucket.get(key);
  } else {
    const rangeHeader =
      request.method === 'GET' ? request.headers.get('Range') : null;
    if (rangeHeader) {
      const ifRange = request.headers.get('If-Range');
      const metadata = await bucket.head(key);
      if (!metadata) {
        object = null;
      } else if (ifRange && !ifRangeMatches(ifRange, metadata)) {
        object = await bucket.get(key);
      } else {
        const parsedRange = parseByteRange(rangeHeader, metadata.size);
        if (parsedRange.status === 'unsatisfiable') {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: {
              'Accept-Ranges': 'bytes',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
              'Access-Control-Allow-Headers': 'Range, If-Range, If-None-Match',
              'Access-Control-Expose-Headers':
                'Content-Length, Content-Range, ETag, Accept-Ranges',
              'Cache-Control': CACHE_CONTROL_ERROR,
              'Content-Length': '21',
              'Content-Range': `bytes */${metadata.size}`,
              'Content-Type': 'text/plain',
              ETag: metadata.httpEtag || metadata.etag,
            },
          });
        }
        if (parsedRange.status === 'satisfiable') {
          byteRange = parsedRange.range;
          object = await bucket.get(key, { range: byteRange });
        } else {
          object = await bucket.get(key);
        }
      }
    } else {
      object = await bucket.get(key);
    }
  }

  if (!object) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain',
        'Cache-Control': CACHE_CONTROL_ERROR,
      },
    });
  }

  const ifNoneMatch = request.headers.get('If-None-Match');
  const contentType =
    object.httpMetadata?.contentType || getContentType(pathname);
  const etag = object.httpEtag || object.etag;
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': CACHE_CONTROL_PUBLIC,
      },
    });
  }

  const headers = new Headers({
    'Content-Type': contentType,
    ETag: etag,
    'Cache-Control': CACHE_CONTROL_PUBLIC,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, If-Range, If-None-Match',
    'Access-Control-Expose-Headers':
      'Content-Length, Content-Range, ETag, Accept-Ranges',
    'Accept-Ranges': 'bytes',
    'Content-Length': (byteRange?.length ?? object.size).toString(),
  });
  if (object.uploaded) {
    headers.set('Last-Modified', object.uploaded.toUTCString());
  }
  if (byteRange) {
    headers.set(
      'Content-Range',
      `bytes ${byteRange.offset}-${byteRange.offset + byteRange.length - 1}/${object.size}`,
    );
  }

  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }

  return new Response(object.body, {
    status: byteRange ? 206 : 200,
    headers,
  });
}

function isR2Bucket(value: unknown): value is R2Bucket {
  return (
    !!value && typeof value === 'object' && 'get' in value && 'put' in value
  );
}

async function validatePrivateAccess(
  env: CdnEnv,
  pathname: string,
  url: URL,
): Promise<PrivateAccessValidationResult> {
  const secret = env.CDN_SIGNATURE_SECRET;
  if (typeof secret !== 'string' || secret.length === 0) {
    return {
      ok: false,
      response: createErrorResponse(
        'Service Unavailable: CDN signing secret missing',
        503,
      ),
    };
  }

  const token = url.searchParams.get('access_token');
  if (!token) {
    return {
      ok: false,
      response: createErrorResponse('Unauthorized: Missing access token', 401),
    };
  }

  const issuer = env.CDN_SIGNATURE_ISSUER;
  if (typeof issuer !== 'string' || issuer.length === 0) {
    return {
      ok: false,
      response: createErrorResponse(
        'Service Unavailable: CDN signing issuer missing',
        503,
      ),
    };
  }

  let locatorRequest: RemoteBinaryLocatorRequest<string>;
  try {
    locatorRequest = await validateSignedRemoteBinaryLocatorRequest(
      token,
      secret,
      issuer,
    );
  } catch {
    return {
      ok: false,
      response: createErrorResponse('Unauthorized: Invalid access token', 401),
    };
  }

  const expectedPathname = `/${locatorRequest.bucket}${RemoteBinaryLocatorUtil.buildStoragePathFromRequest(locatorRequest)}`;
  const bucketName = getBucketName(pathname);
  const requestedKey = getR2Key(pathname);
  if (!bucketName || !requestedKey) {
    return {
      ok: false,
      response: createErrorResponse('Unauthorized: Invalid request path', 401),
    };
  }

  const keySegments = requestedKey.split('/');
  const [
    requestedMediaType,
    requestedPrivacyLevel,
    requestedContentType,
    requestedOwnerId,
    ,
    ,
    ,
    requestedFilename,
  ] = keySegments;
  const requestedId = requestedFilename?.split('.')[0];

  const coreMatches =
    bucketName === locatorRequest.bucket &&
    requestedMediaType === locatorRequest.mediaType &&
    requestedPrivacyLevel === locatorRequest.privacyLevel &&
    requestedContentType === locatorRequest.contentType &&
    requestedOwnerId === locatorRequest.ownerId &&
    requestedId === locatorRequest.id &&
    locatorRequest.privacyLevel === 'private';

  if (!coreMatches) {
    return {
      ok: false,
      response: createErrorResponse('Unauthorized: Invalid access token', 401),
    };
  }

  if (expectedPathname !== pathname) {
    return { ok: true };
  }

  return { ok: true };
}
