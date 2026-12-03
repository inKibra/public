const CANONICAL_CDN_ORIGIN = 'https://c.inkibra.com';
const LEGACY_PREFIX = 'media/public/legacy';

const LEGACY_BUCKET_BY_HOST = {
  'cdn.recordless.app': 'recordless-public-assets',
  'cdn.tonetempo.com': 'tonetempo-public-assets',
} as const;

const SUPPORTED_IMAGE_OPTIONS: Record<string, true> = {
  width: true,
  height: true,
  fit: true,
  format: true,
  quality: true,
};

const FORWARDED_HEADERS = [
  'Accept',
  'If-Modified-Since',
  'If-None-Match',
  'Range',
] as const;

function translateLegacyImagePath(url: URL): {
  key: string;
  query: URLSearchParams;
} {
  const imagePrefix = '/cdn-cgi/image/';
  if (!url.pathname.startsWith(imagePrefix)) {
    return {
      key: url.pathname.slice(1),
      query: new URLSearchParams(url.searchParams),
    };
  }

  const remainder = url.pathname.slice(imagePrefix.length);
  const separatorIndex = remainder.indexOf('/');
  if (separatorIndex < 0) {
    return { key: '', query: new URLSearchParams() };
  }

  const query = new URLSearchParams();
  for (const option of remainder.slice(0, separatorIndex).split(',')) {
    const [name, value] = option.split('=', 2);
    if (name && value && SUPPORTED_IMAGE_OPTIONS[name]) {
      query.set(name, value);
    }
  }

  return {
    key: remainder.slice(separatorIndex + 1),
    query,
  };
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const bucket =
      LEGACY_BUCKET_BY_HOST[url.hostname as keyof typeof LEGACY_BUCKET_BY_HOST];
    if (!bucket) {
      return new Response('Not found', { status: 404 });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: { Allow: 'GET, HEAD' },
      });
    }

    const { key, query } = translateLegacyImagePath(url);
    if (!key) {
      return new Response('Not found', { status: 404 });
    }

    const canonicalUrl = new URL(
      `/${bucket}/${LEGACY_PREFIX}/${key}`,
      CANONICAL_CDN_ORIGIN,
    );
    canonicalUrl.search = query.toString();

    const headers = new Headers();
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }

    return fetch(canonicalUrl, { method: request.method, headers });
  },
};
