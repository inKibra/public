import {
  createSiteDriverOgImageUrl,
  getFeedContentType,
  mergePagePresentationData,
  type PagePresentationData,
  type PagePresentationSnapshot,
  type SiteDriverSiteFeed,
} from '@inkibra/site-driver-core';
import {
  createContext,
  type PropsWithChildren,
  type ReactNode,
  useContext,
} from 'react';

export {
  applyRoutePolicyResponseHeaders,
  deriveEdgePolicyFromPresentation,
  deriveRoutePolicyEdgePolicy,
  type PagePresentationSnapshot,
} from '@inkibra/site-driver-core';

export type PagePresentationCollector = {
  collect(data: PagePresentationData): void;
  getSnapshot(): PagePresentationSnapshot | undefined;
};

export function createPagePresentationCollector(): PagePresentationCollector {
  let data: PagePresentationData | undefined;

  return {
    collect(next) {
      data = data ? mergePagePresentationData(data, next) : next;
    },
    getSnapshot() {
      if (!data) return undefined;
      return { data };
    },
  };
}

const PagePresentationContext = createContext<PagePresentationCollector | null>(
  null,
);

export function PagePresentationProvider({
  collector,
  children,
}: PropsWithChildren<{
  collector: PagePresentationCollector;
}>): ReactNode {
  return (
    <PagePresentationContext.Provider value={collector}>
      {children}
    </PagePresentationContext.Provider>
  );
}

export function usePagePresentationCollector(): PagePresentationCollector | null {
  return useContext(PagePresentationContext);
}

export type PagePresentationProps = {
  data: PagePresentationData;
  ogTemplate?: ReactNode;
  pdfTemplate?: ReactNode;
};

export function PagePresentation({
  data,
  ogTemplate,
  pdfTemplate,
}: PagePresentationProps): ReactNode {
  const collector = usePagePresentationCollector();
  const collectedData = {
    ...data,
    ...(ogTemplate
      ? {
          og: { ...data.og, hasTemplate: true },
        }
      : {}),
    ...(pdfTemplate
      ? {
          pdf: { ...data.pdf, hasTemplate: true },
        }
      : {}),
  };
  collector?.collect(collectedData);

  if (!ogTemplate && !pdfTemplate) {
    return null;
  }

  return (
    <>
      {ogTemplate ? (
        <template data-og-template="">{ogTemplate}</template>
      ) : null}
      {pdfTemplate ? (
        <template data-pdf-template="">{pdfTemplate}</template>
      ) : null}
    </>
  );
}

export type PagePresentationHeadTagsProps = {
  presentation?: PagePresentationData;
  requestUrl?: string | URL;
  siteName?: string;
  twitterHandle?: string;
};

export function PagePresentationHeadTags({
  presentation,
  requestUrl,
  siteName,
  twitterHandle,
}: PagePresentationHeadTagsProps): ReactNode {
  if (!presentation) {
    return null;
  }

  const title = presentation.title;
  const description = presentation.description;
  const canonicalUrl = presentation.canonicalUrl;
  const imageUrl =
    presentation.og?.imageUrl ??
    (presentation.og?.hasTemplate && canonicalUrl && requestUrl
      ? createSiteDriverOgImageUrl(canonicalUrl, requestUrl)
      : undefined);
  const imageAlt = presentation.og?.imageAlt;
  const ogType = presentation.og?.type ?? 'website';

  return (
    <>
      {title ? <title>{title}</title> : null}
      {description ? <meta name="description" content={description} /> : null}
      {canonicalUrl ? <link rel="canonical" href={canonicalUrl} /> : null}

      <meta property="og:type" content={ogType} />
      {title ? <meta property="og:title" content={title} /> : null}
      {description ? (
        <meta property="og:description" content={description} />
      ) : null}
      {canonicalUrl ? <meta property="og:url" content={canonicalUrl} /> : null}
      {imageUrl ? <meta property="og:image" content={imageUrl} /> : null}
      {imageAlt ? <meta property="og:image:alt" content={imageAlt} /> : null}
      {siteName ? <meta property="og:site_name" content={siteName} /> : null}

      <meta
        name="twitter:card"
        content={imageUrl ? 'summary_large_image' : 'summary'}
      />
      {twitterHandle ? (
        <meta name="twitter:site" content={twitterHandle} />
      ) : null}
      {title ? <meta name="twitter:title" content={title} /> : null}
      {description ? (
        <meta name="twitter:description" content={description} />
      ) : null}
      {imageUrl ? <meta name="twitter:image" content={imageUrl} /> : null}
      {imageAlt ? <meta name="twitter:image:alt" content={imageAlt} /> : null}
    </>
  );
}

export type PagePresentationFeedLinksProps = {
  presentation?: PagePresentationData;
  feeds?: SiteDriverSiteFeed[];
  requestUrl: string | URL;
};

export function PagePresentationFeedLinks({
  presentation,
  feeds,
  requestUrl,
}: PagePresentationFeedLinksProps): ReactNode {
  if (!feeds?.length || !presentation?.feeds?.length) {
    return null;
  }

  const baseUrl = new URL(requestUrl);
  const membershipKeys = new Set(
    presentation.feeds
      .filter((membership) => membership.visibility !== 'private')
      .map((membership) => membership.key),
  );

  const links = feeds
    .filter(
      (feed) => feed.visibility !== 'private' && membershipKeys.has(feed.key),
    )
    .map((feed) => ({
      key: feed.key,
      format: feed.format,
      title: feed.title,
      href: new URL(feed.path, baseUrl).toString(),
      type: getFeedContentType(feed.format),
    }));

  if (links.length === 0) return null;

  return (
    <>
      {links.map((link) => (
        <link
          key={`${link.key}:${link.format}`}
          rel="alternate"
          type={link.type}
          title={link.title}
          href={link.href}
        />
      ))}
    </>
  );
}
