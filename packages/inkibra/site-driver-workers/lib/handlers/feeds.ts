import {
  getFeedContentType,
  isFeedPath,
  PAGE_PRESENTATION_HEADER,
  type PagePresentationData,
  type PagePresentationFeedMembership,
  type PagePresentationRecord,
  parsePagePresentationHeader,
  type SiteDriverConfig,
  type SiteDriverSiteFeed,
  type SiteDriverSiteManifest,
} from '@inkibra/site-driver-core';
import { getDiscoveryBindingName } from '../config';
import {
  createPagePresentationRecord,
  getDiscoveryNamespace,
  getPagePresentationRecord,
  listPagePresentationKeys,
  type PagePresentationKeyEntry,
} from '../discovery-registry';
import { getSiteManifest } from '../site-manifest';
import { privateArtifactResponse } from './artifact-response';
import { fetchValidatedPublicOriginPage } from './public-origin-page';

/** Feed output size cap to protect the origin from runaway scans. */
const DEFAULT_FEED_ITEM_LIMIT = 100;

/**
 * Serve `/feed-{key}.xml`. Dispatches based on path convention matching
 * {@link isFeedPath} — no manifest config drives dispatch, only the fixed
 * regex.
 */
export async function handleFeedRequest(
  request: Request,
  env: Record<string, unknown>,
  ctx: ExecutionContext,
  config: SiteDriverConfig,
): Promise<Response> {
  const url = new URL(request.url);
  if (!isFeedPath(url.pathname)) {
    return privateArtifactResponse('Not a feed path', { status: 404 });
  }

  const host = url.hostname;
  const manifest = await getSiteManifest(env, config, host, ctx);
  if (!manifest) {
    return privateArtifactResponse('Site manifest unavailable', {
      status: 503,
      headers: { 'Retry-After': '30' },
    });
  }

  const feed = manifest.feeds?.find((entry) => entry.path === url.pathname);
  if (!feed) {
    return privateArtifactResponse('Feed not configured', { status: 404 });
  }

  const bindingName = getDiscoveryBindingName(config);
  const namespace = bindingName
    ? getDiscoveryNamespace(env, bindingName)
    : undefined;
  if (!namespace) {
    return privateArtifactResponse(
      'Missing discovery namespace for feed render',
      { status: 500 },
    );
  }

  const keyEntries = await listPagePresentationKeys(namespace, host);
  const matchingKeys = keyEntries.filter(
    (entry) =>
      entry.metadata?.deploymentId === manifest.deploymentId &&
      entry.metadata.feedKeys.includes(feed.key),
  );

  const records = await loadCurrentPublicFeedRecords({
    env,
    config,
    namespace,
    host,
    keys: matchingKeys,
    deploymentId: manifest.deploymentId,
    feedKey: feed.key,
    publicRouteRules: manifest.publicRouteRules,
  });
  const body = renderFeedXml({
    feed,
    manifest,
    siteUrl: `https://${host}`,
    records,
  });
  const contentType = `${getFeedContentType(feed.format)}; charset=utf-8`;

  return new Response(body, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Site-Driver-Artifact': `feed:${feed.key}`,
    },
  });
}

async function loadCurrentPublicFeedRecords(args: {
  env: Record<string, unknown>;
  config: SiteDriverConfig;
  namespace: KVNamespace;
  host: string;
  keys: PagePresentationKeyEntry[];
  deploymentId: string;
  feedKey: string;
  publicRouteRules: SiteDriverSiteManifest['publicRouteRules'];
}): Promise<PagePresentationRecord[]> {
  const records = await Promise.all(
    args.keys.map((entry) => loadCurrentPublicFeedRecord(args, entry.path)),
  );
  return records.filter((record): record is PagePresentationRecord =>
    Boolean(record),
  );
}

async function loadCurrentPublicFeedRecord(
  args: {
    env: Record<string, unknown>;
    config: SiteDriverConfig;
    namespace: KVNamespace;
    host: string;
    deploymentId: string;
    feedKey: string;
    publicRouteRules: SiteDriverSiteManifest['publicRouteRules'];
  },
  path: string,
): Promise<PagePresentationRecord | undefined> {
  const candidate = await getPagePresentationRecord(
    args.namespace,
    args.host,
    path,
  );
  if (candidate?.deploymentId !== args.deploymentId) return undefined;

  const candidateUrl = parseCurrentOriginUrl(candidate.canonicalUrl, args.host);
  if (!candidateUrl) return undefined;

  const validatedPage = await fetchValidatedPublicOriginPage({
    env: args.env,
    config: args.config,
    host: args.host,
    canonicalPage: candidateUrl,
    publicRouteRules: args.publicRouteRules,
  });
  if (!validatedPage) return undefined;
  const presentation = parsePagePresentationHeader(
    validatedPage.response.headers.get(PAGE_PRESENTATION_HEADER),
  );
  if (!presentation || !pickPublicFeedMembership(presentation, args.feedKey)) {
    return undefined;
  }

  const canonicalUrl = presentation.canonicalUrl
    ? parseCurrentOriginUrl(presentation.canonicalUrl, args.host)?.toString()
    : candidateUrl.toString();
  if (!canonicalUrl) return undefined;

  return createPagePresentationRecord({
    host: args.host,
    path: candidateUrl.pathname,
    canonicalUrl,
    deploymentId: args.deploymentId,
    presentation,
  });
}

function parseCurrentOriginUrl(value: string, host: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === host ? url : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Feed rendering (inlined — core no longer exports renderFeedXml).
// ---------------------------------------------------------------------------

type FeedEntry = {
  title: string;
  link: string;
  entryId: string;
  publishedTime: string;
  modifiedTime?: string;
  summary?: string;
};

function renderFeedXml(args: {
  feed: SiteDriverSiteFeed;
  manifest: { siteDescription?: string };
  siteUrl: string;
  records: PagePresentationRecord[];
  itemLimit?: number;
}): string {
  const entries = collectFeedEntries(args.records, args.feed.key)
    .sort((left, right) => {
      const timeDiff =
        Date.parse(right.publishedTime) - Date.parse(left.publishedTime);
      if (timeDiff !== 0 && !Number.isNaN(timeDiff)) return timeDiff;
      return left.link.localeCompare(right.link);
    })
    .slice(0, args.itemLimit ?? DEFAULT_FEED_ITEM_LIMIT);

  const feedUrl = new URL(args.feed.path, args.siteUrl).toString();
  return args.feed.format === 'atom'
    ? renderAtomFeed(args.feed, feedUrl, entries)
    : renderRssFeed(args.feed, feedUrl, args.siteUrl, entries);
}

function collectFeedEntries(
  records: PagePresentationRecord[],
  feedKey: string,
): FeedEntry[] {
  return records.flatMap((record) => {
    const matchingFeed = pickPublicFeedMembership(record.presentation, feedKey);
    if (!matchingFeed) return [];
    const title = matchingFeed.title ?? record.presentation.title;
    if (!title) return [];
    return [
      {
        title,
        link: record.canonicalUrl,
        entryId: matchingFeed.entryId,
        publishedTime: matchingFeed.publishedTime,
        modifiedTime: matchingFeed.modifiedTime,
        summary: matchingFeed.summary ?? record.presentation.description,
      },
    ];
  });
}

function pickPublicFeedMembership(
  presentation: PagePresentationData,
  feedKey: string,
): PagePresentationFeedMembership | undefined {
  return presentation.feeds?.find(
    (membership) =>
      membership.key === feedKey &&
      (membership.visibility === undefined ||
        membership.visibility === 'public'),
  );
}

function renderRssFeed(
  feed: SiteDriverSiteFeed,
  feedUrl: string,
  siteUrl: string,
  entries: FeedEntry[],
): string {
  const lastBuildDate = entries[0]?.modifiedTime ?? entries[0]?.publishedTime;
  const items = entries
    .map((entry) => {
      const pubDate = formatRssDate(entry.publishedTime);
      const parts = [
        `<title>${escapeXml(entry.title)}</title>`,
        `<link>${escapeXml(entry.link)}</link>`,
        `<guid isPermaLink="false">${escapeXml(entry.entryId)}</guid>`,
        pubDate ? `<pubDate>${escapeXml(pubDate)}</pubDate>` : undefined,
        entry.summary
          ? `<description>${escapeXml(entry.summary)}</description>`
          : undefined,
      ].filter((part): part is string => part !== undefined);

      return `<item>${parts.join('')}</item>`;
    })
    .join('');

  const channelParts = [
    `<title>${escapeXml(feed.title)}</title>`,
    `<link>${escapeXml(new URL('/', siteUrl).toString())}</link>`,
    `<atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />`,
    feed.description
      ? `<description>${escapeXml(feed.description)}</description>`
      : '<description></description>',
    (() => {
      if (!lastBuildDate) return undefined;
      const formatted = formatRssDate(lastBuildDate);
      return formatted
        ? `<lastBuildDate>${escapeXml(formatted)}</lastBuildDate>`
        : undefined;
    })(),
    items,
  ].filter((part): part is string => part !== undefined);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    `<channel>${channelParts.join('')}</channel>`,
    '</rss>',
  ].join('');
}

function renderAtomFeed(
  feed: SiteDriverSiteFeed,
  feedUrl: string,
  entries: FeedEntry[],
): string {
  const updated =
    entries[0]?.modifiedTime ??
    entries[0]?.publishedTime ??
    new Date(0).toISOString();
  const entryXml = entries
    .map((entry) => {
      const parts = [
        `<id>${escapeXml(entry.entryId)}</id>`,
        `<title>${escapeXml(entry.title)}</title>`,
        `<link href="${escapeXml(entry.link)}" />`,
        `<updated>${escapeXml(entry.modifiedTime ?? entry.publishedTime)}</updated>`,
        entry.summary
          ? `<summary>${escapeXml(entry.summary)}</summary>`
          : undefined,
      ].filter((part): part is string => part !== undefined);

      return `<entry>${parts.join('')}</entry>`;
    })
    .join('');

  const feedParts = [
    `<id>${escapeXml(feedUrl)}</id>`,
    `<title>${escapeXml(feed.title)}</title>`,
    `<updated>${escapeXml(updated)}</updated>`,
    `<link href="${escapeXml(feedUrl)}" rel="self" />`,
    feed.description
      ? `<subtitle>${escapeXml(feed.description)}</subtitle>`
      : undefined,
    entryXml,
  ].filter((part): part is string => part !== undefined);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    feedParts.join(''),
    '</feed>',
  ].join('');
}

function formatRssDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return undefined;
  return new Date(time).toUTCString();
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
