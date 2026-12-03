import {
  PAGE_PRESENTATION_HEADER,
  type PagePresentationRecord,
  parsePagePresentationHeader,
  SITEMAP_PATH,
  type SiteDriverConfig,
  type SiteDriverSiteManifest,
} from '@inkibra/site-driver-core';
import { getDiscoveryBindingName } from '../config';
import {
  getDiscoveryNamespace,
  getPagePresentationRecord,
  listPagePresentationKeys,
  type PagePresentationKeyEntry,
} from '../discovery-registry';
import { getSiteManifest } from '../site-manifest';
import { privateArtifactResponse } from './artifact-response';
import { fetchValidatedPublicOriginPage } from './public-origin-page';

/**
 * Serve `/sitemap.xml`. KV only supplies current-generation candidate paths;
 * each candidate is live-probed against the canonical origin before it can be
 * published, so stale discovery metadata never authorizes sitemap output.
 */
export async function handleSitemapRequest(
  request: Request,
  env: Record<string, unknown>,
  ctx: ExecutionContext,
  config: SiteDriverConfig,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== SITEMAP_PATH) {
    return privateArtifactResponse('Not the sitemap path', { status: 404 });
  }

  const host = url.hostname;
  const manifest = await getSiteManifest(env, config, host, ctx);
  if (!manifest) {
    return privateArtifactResponse('Site manifest unavailable', {
      status: 503,
      headers: { 'Retry-After': '30' },
    });
  }

  const bindingName = getDiscoveryBindingName(config);
  const namespace = bindingName
    ? getDiscoveryNamespace(env, bindingName)
    : undefined;
  if (!namespace) {
    return privateArtifactResponse(
      'Missing discovery namespace for sitemap render',
      { status: 500 },
    );
  }

  const entries = await listPagePresentationKeys(namespace, host);
  const candidates = entries.filter(
    (entry) => entry.metadata?.deploymentId === manifest.deploymentId,
  );
  const included = await collectLiveSitemapEntries({
    env,
    config,
    host,
    records: await loadCurrentGenerationCandidateRecords({
      namespace,
      host,
      candidates,
      deploymentId: manifest.deploymentId,
    }),
    publicRouteRules: manifest.publicRouteRules,
  });

  const body = renderSitemapXml({
    siteUrl: `https://${host}`,
    entries: included,
  });

  return new Response(body, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Site-Driver-Artifact': 'sitemap',
    },
  });
}

async function loadCurrentGenerationCandidateRecords(args: {
  namespace: KVNamespace;
  host: string;
  candidates: PagePresentationKeyEntry[];
  deploymentId: string;
}): Promise<PagePresentationRecord[]> {
  const records = await Promise.all(
    args.candidates.map((candidate) =>
      getPagePresentationRecord(args.namespace, args.host, candidate.path),
    ),
  );
  return records.filter(
    (record): record is PagePresentationRecord =>
      record?.deploymentId === args.deploymentId,
  );
}

async function collectLiveSitemapEntries(args: {
  env: Record<string, unknown>;
  config: SiteDriverConfig;
  host: string;
  records: PagePresentationRecord[];
  publicRouteRules: SiteDriverSiteManifest['publicRouteRules'];
}): Promise<Array<{ path: string; lastModified?: string }>> {
  const entries = await Promise.all(
    args.records.map((record) =>
      collectLiveSitemapEntry({
        env: args.env,
        config: args.config,
        host: args.host,
        record,
        publicRouteRules: args.publicRouteRules,
      }),
    ),
  );
  return entries.filter(
    (entry): entry is { path: string; lastModified?: string } =>
      entry !== undefined,
  );
}

async function collectLiveSitemapEntry(args: {
  env: Record<string, unknown>;
  config: SiteDriverConfig;
  host: string;
  record: PagePresentationRecord;
  publicRouteRules: SiteDriverSiteManifest['publicRouteRules'];
}): Promise<{ path: string; lastModified?: string } | undefined> {
  let canonicalPage: URL;
  try {
    canonicalPage = new URL(args.record.canonicalUrl);
  } catch {
    return undefined;
  }
  const fetched = await fetchValidatedPublicOriginPage({
    env: args.env,
    config: args.config,
    host: args.host,
    canonicalPage,
    publicRouteRules: args.publicRouteRules,
  });

  if (!fetched) return undefined;
  const presentation = parsePagePresentationHeader(
    fetched.response.headers.get(PAGE_PRESENTATION_HEADER),
  );
  if (presentation?.sitemap?.include !== true) return undefined;

  return {
    path: canonicalPage.pathname,
    lastModified: presentation.sitemap.lastModified,
  };
}

function renderSitemapXml(args: {
  siteUrl: string;
  entries: Array<{ path: string; lastModified?: string }>;
}): string {
  const urls = args.entries
    .map((entry) => ({
      loc: new URL(entry.path, args.siteUrl).toString(),
      lastModified: entry.lastModified,
    }))
    .sort((left, right) => left.loc.localeCompare(right.loc))
    .map((entry) => {
      const parts = [
        `<loc>${escapeXml(entry.loc)}</loc>`,
        entry.lastModified
          ? `<lastmod>${escapeXml(entry.lastModified)}</lastmod>`
          : undefined,
      ].filter((part): part is string => part !== undefined);
      return `<url>${parts.join('')}</url>`;
    })
    .join('');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    urls,
    '</urlset>',
  ].join('');
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
