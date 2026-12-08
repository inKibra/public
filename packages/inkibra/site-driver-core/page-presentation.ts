export type PagePresentationOgData = {
  type?: string;
  imageUrl?: string;
  imageAlt?: string;
  hasTemplate?: boolean;
  /** Open Graph article facts, for `og:type` article pages. */
  article?: {
    publishedTime?: string;
    tags?: string[];
  };
};

/** Search-engine directives; absent means index and follow. */
export type PagePresentationRobotsData = {
  index: boolean;
  follow: boolean;
};

export type PagePresentationPdfData = {
  hasTemplate?: boolean;
};

export type PagePresentationSitemapData = {
  include?: boolean;
  lastModified?: string;
  changeFrequency?:
    'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never';
  priority?: number;
};

export type PagePresentationFeedVisibility = 'public' | 'private';

export type PagePresentationFeedMembership = {
  key: string;
  entryId: string;
  publishedTime: string;
  modifiedTime?: string;
  visibility?: PagePresentationFeedVisibility;
  title?: string;
  summary?: string;
};

/** A JSON value, as JSON-LD carries it. */
export type PagePresentationJson =
  | string
  | number
  | boolean
  | null
  | PagePresentationJson[]
  | { [key: string]: PagePresentationJson };
/** A schema.org JSON-LD document describing the page. */
export type PagePresentationStructuredData = {
  [key: string]: PagePresentationJson;
};
export type PagePresentationData = {
  title?: string;
  description?: string;
  canonicalUrl?: string;
  og?: PagePresentationOgData;
  pdf?: PagePresentationPdfData;
  sitemap?: PagePresentationSitemapData;
  feeds?: PagePresentationFeedMembership[];
  robots?: PagePresentationRobotsData;
  /**
   * The page has nothing at this address (an unknown slug, a removed item).
   * The router answers its HTML with 404 and never as agent Markdown.
   */
  notFound?: true;
  /** Other formats of the page or its section, as `<link rel="alternate">`. */
  alternates?: { type: string; href: string }[];
  /** The page's JSON-LD, rendered in its head. */
  structuredData?: PagePresentationStructuredData;
  /**
   * The page's version for AI agents, as Markdown. A request that prefers
   * `text/markdown`, or the page's `.md` address, receives it instead of the
   * HTML (see `agent-markdown.ts`).
   */
  markdown?: string;
};

/** Whether a decoded value is page-presentation data (typia, page-presentation.schemas.ts). */
export { isPagePresentationData } from './page-presentation.schemas';

export type PagePresentationSnapshot = {
  data: PagePresentationData;
};

export const PAGE_PRESENTATION_CONTEXT_CHANGE_KEY = 'page-presentation';

export function getPagePresentationContextChange(
  contextChanges: Record<string, unknown> | null | undefined,
): PagePresentationSnapshot | undefined {
  const value = contextChanges?.[PAGE_PRESENTATION_CONTEXT_CHANGE_KEY];
  return value as PagePresentationSnapshot | undefined;
}

export function setPagePresentationContextChange(
  contextChanges: Record<string, unknown>,
  snapshot: PagePresentationSnapshot | undefined,
): void {
  if (snapshot) {
    contextChanges[PAGE_PRESENTATION_CONTEXT_CHANGE_KEY] = snapshot;
  }
}

function mergePagePresentationFeeds(
  base: PagePresentationFeedMembership[] | undefined,
  next: PagePresentationFeedMembership[] | undefined,
): PagePresentationFeedMembership[] | undefined {
  if (!next) return base;
  if (!base?.length) return next;

  const mergedFeeds = new Map(
    base.map(
      (feed) =>
        [feed.key, { ...feed }] satisfies [
          string,
          PagePresentationFeedMembership,
        ],
    ),
  );

  for (const feed of next) {
    const existing = mergedFeeds.get(feed.key);
    mergedFeeds.set(
      feed.key,
      existing ? { ...existing, ...feed } : { ...feed },
    );
  }

  return Array.from(mergedFeeds.values());
}

export function mergePagePresentationData(
  base: PagePresentationData,
  next: PagePresentationData,
): PagePresentationData {
  return {
    ...base,
    ...next,
    og: next.og ? { ...base.og, ...next.og } : base.og,
    pdf: next.pdf ? { ...base.pdf, ...next.pdf } : base.pdf,
    sitemap: next.sitemap ? { ...base.sitemap, ...next.sitemap } : base.sitemap,
    feeds: mergePagePresentationFeeds(base.feeds, next.feeds),
  };
}

export function isPublicPagePresentationFeed(
  feed: PagePresentationFeedMembership,
): boolean {
  return feed.visibility === undefined || feed.visibility === 'public';
}

export function getPublicPagePresentationFeeds(
  presentation: PagePresentationData | undefined,
): PagePresentationFeedMembership[] {
  return (presentation?.feeds ?? []).filter(isPublicPagePresentationFeed);
}
