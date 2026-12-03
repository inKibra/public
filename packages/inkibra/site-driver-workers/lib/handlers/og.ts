import {
  createSiteDriverOgImagePath,
  PAGE_PRESENTATION_HEADER,
  type PagePresentationRecord,
  parsePagePresentationHeader,
  parseSiteDriverOgImagePath,
  type SiteDriverConfig,
} from '@inkibra/site-driver-core';
import {
  getDiscoveryBindingName,
  getPreviewRecordTtlSeconds,
  getRenderedArtifactBucketBindingName,
} from '../config';
import {
  createPagePresentationRecord,
  getDiscoveryNamespace,
  getPagePresentationRecord,
  putPagePresentationRecord,
  shouldPersistPagePresentationRecord,
} from '../discovery-registry';
import { getSiteManifest } from '../site-manifest';
import { privateArtifactResponse } from './artifact-response';
import {
  fetchValidatedPublicOriginPage,
  type ValidatedPublicOriginPage,
} from './public-origin-page';

const OG_CONTENT_TYPE = 'image/png';
// The deployment-keyed R2 object remains the render cache, but every public
// request must reach this handler so current origin policy can authorize the
// object before it is served.
const OG_CACHE_CONTROL = 'no-store';

type OgRenderEnv = Record<string, unknown> & {
  SITE_DRIVER_OG_RENDER_MODE?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
};

/**
 * Serve `/.og/<b64>.png` OG images.
 *
 * Flow:
 * 1. Parse the canonical URL and load the current site manifest.
 * 2. Fetch the canonical page through the origin and require a current,
 *    origin-confirmed public route policy before any KV or R2 read.
 * 3. Read the current-generation presentation record; on a miss, stale
 *    generation, or non-renderable record, self-heal it from the validated
 *    Page-Presentation response header and HTML.
 * 4. Return a current-generation R2 PNG hit, or capture the validated page
 *    after promoting `<template data-og-template>` into the document body.
 * 5. Store the rendered PNG in R2 under host + deployment generation + path.
 */
export async function handleOgImageRequest(
  request: Request,
  env: Record<string, unknown>,
  ctx: ExecutionContext,
  config: SiteDriverConfig,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const parsed = parseSiteDriverOgImagePath(url.pathname);
  if (!parsed) return undefined;

  const host = url.hostname;

  const discoveryBindingName = getDiscoveryBindingName(config);
  const discoveryNamespace = discoveryBindingName
    ? getDiscoveryNamespace(env, discoveryBindingName)
    : undefined;
  if (!discoveryNamespace) {
    return privateArtifactResponse(
      'Missing discovery namespace for OG lookup',
      { status: 500 },
    );
  }

  const ogBucketBindingName = getRenderedArtifactBucketBindingName(config);
  if (!ogBucketBindingName) {
    return privateArtifactResponse(
      'Missing rendered artifact bucket binding configuration',
      { status: 500 },
    );
  }
  const bucket = getR2Bucket(env, ogBucketBindingName);
  if (!bucket) {
    return privateArtifactResponse(
      `Missing R2 bucket binding: ${ogBucketBindingName}`,
      { status: 500 },
    );
  }

  const canonicalPage = new URL(parsed.canonicalUrl);
  const manifest = await getSiteManifest(env, config, host, ctx);
  if (!manifest) {
    return privateArtifactResponse('Site manifest unavailable', {
      status: 503,
      headers: { 'Retry-After': '30' },
    });
  }

  const validatedCanonicalPage = await fetchValidatedPublicOriginPage({
    env,
    config,
    host,
    canonicalPage,
    publicRouteRules: manifest.publicRouteRules,
    readHtml: true,
  });
  if (!validatedCanonicalPage?.html) {
    return privateArtifactResponse('OG page not discovered', { status: 404 });
  }

  let record =
    (await getPagePresentationRecord(
      discoveryNamespace,
      host,
      canonicalPage.pathname,
    )) ?? undefined;

  let extractedTemplateHtml: string | undefined;

  if (
    !record ||
    record.deploymentId !== manifest.deploymentId ||
    !isOgRenderableRecord(record, parsed.canonicalUrl)
  ) {
    const healed = await selfHealPresentation({
      config,
      host,
      canonicalPage,
      deploymentId: manifest.deploymentId,
      namespace: discoveryNamespace,
      fetched: {
        response: validatedCanonicalPage.response,
        html: validatedCanonicalPage.html,
      },
    });
    if (!healed) {
      return privateArtifactResponse('OG page not discovered', { status: 404 });
    }
    record = healed.record;
    extractedTemplateHtml = healed.templateHtml;
    if (!isOgRenderableRecord(record, parsed.canonicalUrl)) {
      return privateArtifactResponse('Page is not OG-renderable', {
        status: 422,
      });
    }
  }

  // Generation-key the OG object by the current manifest's deploymentId (the
  // same `__sdg` the router caches by), so a publish/deploy renders a fresh
  // card and old-generation objects become unreachable.
  const deploymentId = manifest.deploymentId;
  const objectKey = createOgImageObjectKey(
    host,
    parsed.canonicalUrl,
    deploymentId,
  );
  const cached = await bucket.get(objectKey);
  if (cached) {
    const headers = new Headers();
    cached.writeHttpMetadata(headers);
    headers.set(
      'Content-Type',
      cached.httpMetadata?.contentType ?? OG_CONTENT_TYPE,
    );
    headers.set('Cache-Control', OG_CACHE_CONTROL);
    headers.set('X-Site-Driver-Og-Cache', 'hit');
    return new Response(cached.body, { headers });
  }

  if (!extractedTemplateHtml) {
    extractedTemplateHtml = extractOgTemplateHtml(
      validatedCanonicalPage.html,
    )?.templateHtml;
    if (!extractedTemplateHtml) {
      return privateArtifactResponse(
        'No data-og-template found on canonical page',
        { status: 422 },
      );
    }
  }

  const renderResult = await renderOgImageInternal({
    env,
    canonicalUrl: parsed.canonicalUrl,
  });
  if (renderResult.status === 'error') {
    return privateArtifactResponse(renderResult.reason, { status: 501 });
  }

  const imageBytes = renderResult.imageBytes;
  await bucket.put(objectKey, imageBytes, {
    httpMetadata: { contentType: OG_CONTENT_TYPE },
  });

  return new Response(imageBytes, {
    headers: {
      'Content-Type': OG_CONTENT_TYPE,
      'Cache-Control': OG_CACHE_CONTROL,
      'X-Site-Driver-Og-Cache': 'miss',
    },
  });
}

export function createOgImageObjectKey(
  host: string,
  canonicalUrl: string,
  deploymentId: string,
): string {
  const suffix = createSiteDriverOgImagePath(canonicalUrl).replace(
    /^\/\.og\//,
    '',
  );
  return `og/${host}/${deploymentId}/${suffix}`;
}

async function selfHealPresentation(args: {
  config: SiteDriverConfig;
  host: string;
  canonicalPage: URL;
  deploymentId: string;
  namespace: KVNamespace;
  fetched: ValidatedPublicOriginPage & { html: string };
}): Promise<
  { record: PagePresentationRecord; templateHtml?: string } | undefined
> {
  const presentation = parsePagePresentationHeader(
    args.fetched.response.headers.get(PAGE_PRESENTATION_HEADER),
  );
  if (!presentation) return undefined;
  if (!shouldPersistPagePresentationRecord(presentation)) return undefined;

  const canonicalUrl =
    presentation.canonicalUrl ?? args.canonicalPage.toString();
  const record = createPagePresentationRecord({
    host: args.host,
    path: args.canonicalPage.pathname,
    canonicalUrl,
    deploymentId: args.deploymentId,
    presentation,
  });

  await putPagePresentationRecord(
    args.namespace,
    record,
    getPreviewRecordTtlSeconds(args.config),
  );

  const templateHtml = extractOgTemplateHtml(args.fetched.html)?.templateHtml;
  return { record, templateHtml };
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

function extractOgTemplateHtml(
  html: string,
): { templateHtml: string } | undefined {
  const match = html.match(
    /<template[^>]*data-og-template(?:=["'][^"']*["'])?[^>]*>([\s\S]*?)<\/template>/i,
  );
  const templateHtml = match?.[1]?.trim();
  return templateHtml ? { templateHtml } : undefined;
}

function isOgRenderableRecord(
  record: PagePresentationRecord,
  canonicalUrl: string,
): boolean {
  return (
    record.canonicalUrl === canonicalUrl &&
    record.presentation.og?.hasTemplate === true
  );
}

export function createOgImageRenderRequest(canonicalUrl: string): {
  url: string;
  gotoOptions: { waitUntil: 'networkidle0' };
  addScriptTag: { content: string }[];
  waitForSelector: { selector: string };
  viewport: { width: number; height: number; deviceScaleFactor: number };
  screenshotOptions: { type: 'png'; fullPage: false };
} {
  const markerSelector = 'html[data-og-render-ready="true"]';
  return {
    url: canonicalUrl,
    gotoOptions: { waitUntil: 'networkidle0' },
    addScriptTag: [
      {
        content: `(() => {
  const canonicalUrl = ${JSON.stringify(canonicalUrl)};
  const expectedOrigin = new URL(canonicalUrl).origin;
  if (window.location.origin !== expectedOrigin) return;

  const template = document.querySelector('template[data-og-template]');
  if (!(template instanceof HTMLTemplateElement)) return;

  // Parsed server HTML keeps template children in its content fragment; a hydrated
  // React tree renders them as the element's own children instead.
  const source = template.content.childNodes.length > 0 ? template.content : template;
  document.body.replaceChildren(
    ...Array.from(source.childNodes, (node) => node.cloneNode(true)),
  );

  const images = Array.from(document.body.querySelectorAll('img'));
  const imageSettles = images.map((image) => {
    if (image.complete) {
      return image.decode ? image.decode().catch(() => undefined) : Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers();
    image.addEventListener('load', resolve, { once: true });
    image.addEventListener('error', resolve, { once: true });
    return promise.then(() => (image.decode ? image.decode().catch(() => undefined) : undefined));
  });

  const fontReady = document.fonts ? document.fonts.ready : Promise.resolve();
  Promise.all([fontReady, ...imageSettles]).then(() => {
    document.documentElement.setAttribute('data-og-render-ready', 'true');
  });
})();`,
      },
    ],
    waitForSelector: { selector: markerSelector },
    viewport: {
      width: 1200,
      height: 630,
      deviceScaleFactor: 1,
    },
    screenshotOptions: {
      type: 'png',
      fullPage: false,
    },
  };
}

async function renderOgImageInternal(args: {
  env: Record<string, unknown>;
  canonicalUrl: string;
}): Promise<
  | { status: 'ok'; imageBytes: Uint8Array<ArrayBuffer> }
  | { status: 'error'; reason: string }
> {
  const env = args.env as OgRenderEnv;
  const renderRequest = createOgImageRenderRequest(args.canonicalUrl);

  if (env.SITE_DRIVER_OG_RENDER_MODE === 'stub') {
    return {
      status: 'ok',
      imageBytes: new TextEncoder().encode(
        `png:${args.canonicalUrl}:${JSON.stringify(renderRequest)}`,
      ) as Uint8Array<ArrayBuffer>,
    };
  }

  if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/browser-rendering/screenshot`,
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
        reason: `Browser Rendering screenshot failed with ${response.status}`,
      };
    }

    return {
      status: 'ok',
      imageBytes: new Uint8Array(await response.arrayBuffer()),
    };
  }

  return {
    status: 'error',
    reason: 'No internal OG rendering capability configured',
  };
}
