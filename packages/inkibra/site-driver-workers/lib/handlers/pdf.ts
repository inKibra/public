import {
  createSiteDriverPdfPath,
  PAGE_PRESENTATION_HEADER,
  parsePagePresentationHeader,
  parseSiteDriverPdfPath,
  type SiteDriverConfig,
} from '@inkibra/site-driver-core';
import { getRenderedArtifactBucketBindingName } from '../config';
import { getSiteManifest } from '../site-manifest';
import { privateArtifactResponse } from './artifact-response';
import { fetchValidatedPublicOriginPage } from './public-origin-page';

const PDF_CONTENT_TYPE = 'application/pdf';
const PDF_CACHE_CONTROL = 'no-store';

type PdfRenderEnv = Record<string, unknown> & {
  SITE_DRIVER_PDF_RENDER_MODE?: string;
  SITE_DRIVER_PDF_RENDER_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
};

export async function handlePdfRequest(
  request: Request,
  env: Record<string, unknown>,
  ctx: ExecutionContext,
  config: SiteDriverConfig,
): Promise<Response | undefined> {
  const requestUrl = new URL(request.url);
  const parsed = parseSiteDriverPdfPath(requestUrl.pathname);
  if (!parsed) return undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return privateArtifactResponse('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    });
  }

  let canonicalPage: URL;
  try {
    canonicalPage = new URL(parsed.canonicalUrl);
  } catch {
    return privateArtifactResponse('Invalid PDF source URL', { status: 404 });
  }

  const host = requestUrl.hostname;
  const manifest = await getSiteManifest(env, config, host, ctx);
  if (!manifest) {
    return privateArtifactResponse('Site manifest unavailable', {
      status: 503,
      headers: { 'Retry-After': '30' },
    });
  }

  const validatedPage = await fetchValidatedPublicOriginPage({
    env,
    config,
    host,
    canonicalPage,
    publicRouteRules: manifest.publicRouteRules,
    readHtml: true,
    authorizePdfRender: true,
  });
  if (!validatedPage?.html) {
    return privateArtifactResponse('PDF page not discovered', { status: 404 });
  }

  const presentation = parsePagePresentationHeader(
    validatedPage.response.headers.get(PAGE_PRESENTATION_HEADER),
  );
  if (
    presentation?.canonicalUrl !== parsed.canonicalUrl ||
    presentation.pdf?.hasTemplate !== true ||
    !extractPdfTemplateHtml(validatedPage.html)
  ) {
    return privateArtifactResponse('Page is not PDF-renderable', {
      status: 422,
    });
  }

  const bindingName = getRenderedArtifactBucketBindingName(config);
  if (!bindingName) {
    return privateArtifactResponse(
      'Missing rendered artifact bucket binding configuration',
      { status: 500 },
    );
  }
  const bucket = getR2Bucket(env, bindingName);
  if (!bucket) {
    return privateArtifactResponse(
      `Missing R2 bucket binding: ${bindingName}`,
      {
        status: 500,
      },
    );
  }

  const objectKey = createPdfObjectKey(
    host,
    parsed.canonicalUrl,
    manifest.deploymentId,
  );
  const filename = createPdfDownloadFilename(presentation.title, canonicalPage);
  const responseHeaders = new Headers({
    'Content-Type': PDF_CONTENT_TYPE,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': PDF_CACHE_CONTROL,
  });

  const cached = await bucket.get(objectKey);
  if (cached) {
    cached.writeHttpMetadata(responseHeaders);
    responseHeaders.set('Content-Type', PDF_CONTENT_TYPE);
    responseHeaders.set(
      'Content-Disposition',
      `attachment; filename="${filename}"`,
    );
    responseHeaders.set('Cache-Control', PDF_CACHE_CONTROL);
    responseHeaders.set('X-Site-Driver-Pdf-Cache', 'hit');
    return new Response(request.method === 'HEAD' ? null : cached.body, {
      headers: responseHeaders,
    });
  }

  const renderResult = await renderPdf({
    env,
    canonicalUrl: parsed.canonicalUrl,
  });
  if (renderResult.status === 'error') {
    return privateArtifactResponse(renderResult.reason, { status: 502 });
  }

  await bucket.put(objectKey, renderResult.pdfBytes, {
    httpMetadata: { contentType: PDF_CONTENT_TYPE },
  });
  responseHeaders.set('X-Site-Driver-Pdf-Cache', 'miss');
  return new Response(
    request.method === 'HEAD' ? null : renderResult.pdfBytes,
    {
      headers: responseHeaders,
    },
  );
}

export function createPdfObjectKey(
  host: string,
  canonicalUrl: string,
  deploymentId: string,
): string {
  const suffix = createSiteDriverPdfPath(canonicalUrl).replace(
    /^\/\.pdf\//,
    '',
  );
  return `pdf/${host}/${deploymentId}/${suffix}`;
}

export function createPdfDownloadFilename(
  title: string | undefined,
  canonicalPage: URL,
): string {
  const pathFallback = decodeURIComponent(
    canonicalPage.pathname.split('/').filter(Boolean).at(-1) ?? '',
  );
  const source = title?.trim() || pathFallback || 'document';
  const slug = source
    .normalize('NFKD')
    .replace(/\p{Mark}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)
    .replace(/-+$/g, '');
  return `${slug || 'document'}.pdf`;
}

export function createPdfRenderRequest(
  canonicalUrl: string,
  renderToken: string,
): {
  url: string;
  gotoOptions: { waitUntil: 'networkidle0' };
  cookies: {
    name: string;
    value: string;
    url: string;
    path: string;
    secure: true;
    httpOnly: true;
    sameSite: 'Strict';
  }[];
  addScriptTag: { content: string }[];
  waitForSelector: { selector: string };
  pdfOptions: { printBackground: true; preferCSSPageSize: true };
} {
  return {
    url: canonicalUrl,
    gotoOptions: { waitUntil: 'networkidle0' },
    cookies: [
      {
        name: '__Secure-Inkibra-Pdf-Render',
        value: renderToken,
        url: new URL('/labs/print/', canonicalUrl).href,
        path: '/labs/print/',
        secure: true,
        httpOnly: true,
        sameSite: 'Strict',
      },
    ],
    addScriptTag: [
      {
        content: `(() => {
  const canonicalUrl = ${JSON.stringify(canonicalUrl)};
  if (window.location.href !== canonicalUrl) return;

  const template = document.querySelector('template[data-pdf-template]');
  if (!(template instanceof HTMLTemplateElement)) return;

  // The document takes the page's place inside the template's parent, so the
  // application root and its providers (theme, root-scoped styles) still
  // enclose it. A hydrated React tree renders the template's children as the
  // element's own live nodes: move them, so their client layout (measured text
  // compositions) resolves once they render. Parsed server HTML keeps them in
  // the content fragment instead; clone those.
  const host = template.parentElement ?? document.body;
  const nodes = template.childNodes.length > 0
    ? Array.from(template.childNodes)
    : Array.from(template.content.childNodes, (node) => node.cloneNode(true));
  host.replaceChildren(...nodes);
  // One deadline bounds the whole readiness wait (assets, then layout), so an
  // image that never loads or errors still yields a PDF.
  const deadline = Date.now() + 5000;
  const untilDeadline = () => new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));
  const images = Array.from(host.querySelectorAll('img'));
  const imageSettles = images.map((image) => {
    if (image.complete) {
      return image.decode ? image.decode().catch(() => undefined) : Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers();
    image.addEventListener('load', resolve, { once: true });
    image.addEventListener('error', resolve, { once: true });
    return promise.then(() => (image.decode ? image.decode().catch(() => undefined) : undefined));
  });

  // Client layout settles after fonts and images: wait until the document has
  // stopped changing for a quiet window, bounded so a restless page still renders.
  const settle = () => {
    const { promise, resolve } = Promise.withResolvers();
    let quiet = setTimeout(done, 250);
    const limit = setTimeout(done, Math.max(0, deadline - Date.now()));
    const observer = new MutationObserver(() => {
      clearTimeout(quiet);
      quiet = setTimeout(done, 250);
    });
    function done() {
      clearTimeout(quiet);
      clearTimeout(limit);
      observer.disconnect();
      resolve();
    }
    observer.observe(host, { attributes: true, characterData: true, childList: true, subtree: true });
    return promise;
  };

  // Layout can insert images while it settles: once quiet, wait for any image
  // still loading, then settle again, all within the same deadline.
  const imageLoads = (pending) => Promise.all(pending.map((image) => {
    const { promise, resolve } = Promise.withResolvers();
    image.addEventListener('load', resolve, { once: true });
    image.addEventListener('error', resolve, { once: true });
    return promise;
  }));
  const settleWithImages = async () => {
    for (;;) {
      await settle();
      const pending = Array.from(host.querySelectorAll('img')).filter((image) => !image.complete);
      if (pending.length === 0 || Date.now() >= deadline) return;
      await Promise.race([imageLoads(pending), untilDeadline()]);
    }
  };

  const fontReady = document.fonts ? document.fonts.ready : Promise.resolve();
  Promise.race([Promise.all([fontReady, ...imageSettles]), untilDeadline()])
    .then(settleWithImages)
    .then(() => {
      document.documentElement.setAttribute('data-pdf-render-ready', 'true');
    });
})();`,
      },
    ],
    waitForSelector: { selector: 'html[data-pdf-render-ready="true"]' },
    pdfOptions: {
      printBackground: true,
      preferCSSPageSize: true,
    },
  };
}

export async function renderPdf(args: {
  env: Record<string, unknown>;
  canonicalUrl: string;
}): Promise<
  | { status: 'ok'; pdfBytes: Uint8Array<ArrayBuffer> }
  | { status: 'error'; reason: string }
> {
  const env = args.env as PdfRenderEnv;
  const renderToken = env.SITE_DRIVER_PDF_RENDER_TOKEN;
  if (typeof renderToken !== 'string' || renderToken.length === 0) {
    return {
      status: 'error',
      reason: 'No PDF render authorization configured',
    };
  }
  const renderRequest = createPdfRenderRequest(args.canonicalUrl, renderToken);

  if (env.SITE_DRIVER_PDF_RENDER_MODE === 'stub') {
    return {
      status: 'ok',
      pdfBytes: new TextEncoder().encode(
        `%PDF-1.7\n${args.canonicalUrl}:${JSON.stringify(renderRequest)}`,
      ) as Uint8Array<ArrayBuffer>,
    };
  }

  if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
    return {
      status: 'error',
      reason: 'No internal PDF rendering capability configured',
    };
  }

  let response: Response;
  let pdfBytes: Uint8Array<ArrayBuffer>;
  try {
    response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/browser-rendering/pdf`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(renderRequest),
      },
    );
    if (!response.ok) {
      return {
        status: 'error',
        reason: `Browser Rendering PDF failed with ${response.status}`,
      };
    }
    pdfBytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return {
      status: 'error',
      reason: 'Browser Rendering PDF transport failed',
    };
  }
  if (
    pdfBytes.byteLength < 5 ||
    new TextDecoder().decode(pdfBytes.subarray(0, 5)) !== '%PDF-'
  ) {
    return {
      status: 'error',
      reason: 'Browser Rendering returned a non-PDF response',
    };
  }
  return { status: 'ok', pdfBytes };
}

function getR2Bucket(
  env: Record<string, unknown>,
  bindingName: string,
): R2Bucket | undefined {
  const value = env[bindingName];
  if (
    !value ||
    typeof value !== 'object' ||
    !('get' in value) ||
    !('put' in value)
  ) {
    return undefined;
  }
  return value as R2Bucket;
}

function extractPdfTemplateHtml(html: string): string | undefined {
  const match = html.match(
    /<template[^>]*data-pdf-template(?:=["'][^"']*["'])?[^>]*>([\s\S]*?)<\/template>/i,
  );
  return match?.[1]?.trim() || undefined;
}
