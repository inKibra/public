export type PagePresentationOgData = {
  type?: string;
  imageUrl?: string;
  imageAlt?: string;
  hasTemplate?: boolean;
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

export type PagePresentationData = {
  title?: string;
  description?: string;
  canonicalUrl?: string;
  og?: PagePresentationOgData;
  pdf?: PagePresentationPdfData;
  sitemap?: PagePresentationSitemapData;
  feeds?: PagePresentationFeedMembership[];
};

const SITEMAP_CHANGE_FREQUENCIES = new Set([
  'always',
  'hourly',
  'daily',
  'weekly',
  'monthly',
  'yearly',
  'never',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isPagePresentationFeedMembership(
  value: unknown,
): value is PagePresentationFeedMembership {
  if (!isRecord(value)) return false;
  return (
    typeof value.key === 'string' &&
    value.key.length > 0 &&
    typeof value.entryId === 'string' &&
    value.entryId.length > 0 &&
    typeof value.publishedTime === 'string' &&
    value.publishedTime.length > 0 &&
    isOptionalString(value.modifiedTime) &&
    (value.visibility === undefined ||
      value.visibility === 'public' ||
      value.visibility === 'private') &&
    isOptionalString(value.title) &&
    isOptionalString(value.summary)
  );
}

export function isPagePresentationData(
  value: unknown,
): value is PagePresentationData {
  if (!isRecord(value)) return false;
  if (
    !isOptionalString(value.title) ||
    !isOptionalString(value.description) ||
    !isOptionalString(value.canonicalUrl)
  ) {
    return false;
  }
  if (value.og !== undefined) {
    if (!isRecord(value.og)) return false;
    if (
      !isOptionalString(value.og.type) ||
      !isOptionalString(value.og.imageUrl) ||
      !isOptionalString(value.og.imageAlt) ||
      (value.og.hasTemplate !== undefined &&
        typeof value.og.hasTemplate !== 'boolean')
    ) {
      return false;
    }
  }
  if (value.pdf !== undefined) {
    if (!isRecord(value.pdf)) return false;
    if (
      value.pdf.hasTemplate !== undefined &&
      typeof value.pdf.hasTemplate !== 'boolean'
    ) {
      return false;
    }
  }
  if (value.sitemap !== undefined) {
    if (!isRecord(value.sitemap)) return false;
    if (
      (value.sitemap.include !== undefined &&
        typeof value.sitemap.include !== 'boolean') ||
      !isOptionalString(value.sitemap.lastModified) ||
      (value.sitemap.changeFrequency !== undefined &&
        !SITEMAP_CHANGE_FREQUENCIES.has(
          value.sitemap.changeFrequency as string,
        )) ||
      (value.sitemap.priority !== undefined &&
        (typeof value.sitemap.priority !== 'number' ||
          !Number.isFinite(value.sitemap.priority)))
    ) {
      return false;
    }
  }
  return (
    value.feeds === undefined ||
    (Array.isArray(value.feeds) &&
      value.feeds.every(isPagePresentationFeedMembership))
  );
}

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
