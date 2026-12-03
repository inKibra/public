import { describe, expect, test } from 'bun:test';
import { extractOgTemplate } from '@inkibra/og';
import {
  EDGE_POLICY_HEADER,
  PAGE_PRESENTATION_HEADER,
  parseEdgePolicyHeader,
  parsePagePresentationHeader,
} from '@inkibra/site-driver-core';
import { renderToString } from 'react-dom/server';
import {
  applyRoutePolicyResponseHeaders,
  createPagePresentationCollector,
  deriveEdgePolicyFromPresentation,
  PagePresentation,
  PagePresentationFeedLinks,
  PagePresentationHeadTags,
  PagePresentationProvider,
} from './index';

type PresentationOnlyEdgePolicyInput = Parameters<
  typeof deriveEdgePolicyFromPresentation
>[0];
type PresentationOnlyEdgePolicyKeys = keyof PresentationOnlyEdgePolicyInput;
const presentationInputHasNoRouteClassKey: Extract<
  PresentationOnlyEdgePolicyKeys,
  'routeClass'
> extends never
  ? true
  : never = true;
const presentationInputHasNoCatchAllIndex: string extends PresentationOnlyEdgePolicyKeys
  ? never
  : true = true;
void presentationInputHasNoRouteClassKey;
void presentationInputHasNoCatchAllIndex;

describe('site-driver-react PagePresentation', () => {
  test('collects page presentation data during SSR', () => {
    const collector = createPagePresentationCollector();

    renderToString(
      <PagePresentationProvider collector={collector}>
        <PagePresentation
          data={{
            title: 'October Playlist',
            description: 'Our favorite tracks.',
            canonicalUrl: 'https://example.com/october-playlist',
            og: { type: 'article' },
            sitemap: { include: true },
          }}
          ogTemplate={<div>Poster</div>}
        />
      </PagePresentationProvider>,
    );

    expect(collector.getSnapshot()).toEqual({
      data: {
        title: 'October Playlist',
        description: 'Our favorite tracks.',
        canonicalUrl: 'https://example.com/october-playlist',
        og: { type: 'article', hasTemplate: true },
        sitemap: { include: true },
      },
    });
  });

  test('merges nested page presentation contributions', () => {
    const collector = createPagePresentationCollector();

    renderToString(
      <PagePresentationProvider collector={collector}>
        <div>
          <PagePresentation
            data={{
              title: 'Base title',
              og: { type: 'website' },
              sitemap: { include: true },
            }}
          />
          <PagePresentation
            data={{
              title: 'Child title',
              description: 'Nested description',
              feeds: [
                {
                  key: 'main',
                  entryId: 'page:/blog/october-playlist',
                  publishedTime: '2026-04-10T12:00:00Z',
                },
              ],
            }}
          />
        </div>
      </PagePresentationProvider>,
    );

    expect(collector.getSnapshot()).toEqual({
      data: {
        title: 'Child title',
        description: 'Nested description',
        og: { type: 'website' },
        sitemap: { include: true },
        feeds: [
          {
            key: 'main',
            entryId: 'page:/blog/october-playlist',
            publishedTime: '2026-04-10T12:00:00Z',
          },
        ],
      },
    });
  });

  test('renders inert named artifact templates and derives presentation flags', () => {
    const collector = createPagePresentationCollector();

    const html = renderToString(
      <PagePresentationProvider collector={collector}>
        <PagePresentation
          data={{ title: 'Artifact page' }}
          ogTemplate={<div className="poster">Poster content</div>}
          pdfTemplate={<article className="document">Document content</article>}
        />
      </PagePresentationProvider>,
    );

    expect(collector.getSnapshot()).toEqual({
      data: {
        title: 'Artifact page',
        og: { hasTemplate: true },
        pdf: { hasTemplate: true },
      },
    });
    expect(html).toContain('data-og-template');
    expect(extractOgTemplate(html)).toEqual({
      templateHtml: '<div class="poster">Poster content</div>',
    });
    expect(html).toContain(
      '<template data-pdf-template=""><article class="document">Document content</article></template>',
    );
  });
});

describe('site-driver-react head and header helpers', () => {
  test('renders head tags from page presentation data', () => {
    const html = renderToString(
      <PagePresentationHeadTags
        presentation={{
          title: 'October Playlist',
          description: 'Our favorite tracks.',
          canonicalUrl: 'https://example.com/blog/october-playlist',
          og: {
            type: 'article',
            imageAlt: 'Playlist poster',
            hasTemplate: true,
          },
        }}
        requestUrl="https://example.com/blog/october-playlist"
        siteName="Example Web App"
        twitterHandle="@exampleapp"
      />,
    );

    expect(html).toContain('<title>October Playlist</title>');
    expect(html).toContain('name="description" content="Our favorite tracks."');
    expect(html).toContain(
      'rel="canonical" href="https://example.com/blog/october-playlist"',
    );
    expect(html).toContain('property="og:type" content="article"');
    expect(html).toContain(
      'property="og:image" content="https://example.com/.og/aHR0cHM6Ly9leGFtcGxlLmNvbS9ibG9nL29jdG9iZXItcGxheWxpc3Q.png"',
    );
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('name="twitter:site" content="@exampleapp"');
  });

  test('renders alternate feed links for matching public feed memberships', () => {
    const html = renderToString(
      <PagePresentationFeedLinks
        presentation={{
          feeds: [
            {
              key: 'main',
              entryId: 'page:/blog/october-playlist',
              publishedTime: '2026-04-10T12:00:00Z',
            },
            {
              key: 'members',
              entryId: 'page:/blog/october-playlist',
              publishedTime: '2026-04-10T12:00:00Z',
              visibility: 'private',
            },
          ],
        }}
        feeds={[
          {
            key: 'main',
            path: '/feed-main.xml',
            format: 'rss',
            title: 'Main Feed',
          },
          {
            key: 'members',
            path: '/feed-members.xml',
            format: 'atom',
            title: 'Members Feed',
            visibility: 'private',
          },
        ]}
        requestUrl="https://example.com/blog/october-playlist"
      />,
    );

    expect(html).toContain(
      'rel="alternate" type="application/rss+xml" title="Main Feed" href="https://example.com/feed-main.xml"',
    );
    expect(html).not.toContain('Members Feed');
  });

  test('derives discoverability from presentation without route cache authority', () => {
    const edgePolicy = deriveEdgePolicyFromPresentation({
      snapshot: {
        data: {
          og: { hasTemplate: true },
          sitemap: { include: true },
          feeds: [
            {
              key: 'main',
              entryId: 'page:/blog/october-playlist',
              publishedTime: '2026-04-10T12:00:00Z',
            },
            {
              key: 'members',
              entryId: 'page:/blog/october-playlist',
              publishedTime: '2026-04-10T12:00:00Z',
              visibility: 'private',
            },
          ],
        },
      },
      canonicalKey: 'page:/blog/october-playlist',
      rateLimitClass: 'public-get',
    });

    expect(edgePolicy).toEqual({
      canonicalKey: 'page:/blog/october-playlist',
      discoverability: { sitemap: true, feed: true, og: true },
      rateLimitClass: 'public-get',
    });
    expect(edgePolicy && 'routeClass' in edgePolicy).toBe(false);
  });

  test('applies route policy headers when presentation is absent', () => {
    const headers = new Headers();

    applyRoutePolicyResponseHeaders(headers, {
      policy: {
        kind: 'ssr',
        routeClass: 'public-ssr',
        cacheControl: 'public, max-age=60, stale-while-revalidate=300',
        taints: [],
        notes: [],
      },
    });

    expect(headers.get(PAGE_PRESENTATION_HEADER)).toBeNull();
    expect(headers.get('Cache-Control')).toBe(
      'public, max-age=60, stale-while-revalidate=300',
    );
    expect(parseEdgePolicyHeader(headers.get(EDGE_POLICY_HEADER))).toEqual({
      routeClass: 'public-ssr',
    });
  });

  test('applies page presentation and route policy headers together', () => {
    const headers = new Headers();

    applyRoutePolicyResponseHeaders(headers, {
      snapshot: {
        data: {
          title: 'October Playlist',
          description: 'Our favorite tracks.',
          og: { hasTemplate: true },
          sitemap: { include: true },
        },
      },
      policy: {
        kind: 'ssr',
        routeClass: 'private',
        cacheControl: 'no-store',
        taints: [],
        notes: [],
      },
      canonicalKey: 'page:/blog/october-playlist',
    });

    expect(
      parsePagePresentationHeader(headers.get(PAGE_PRESENTATION_HEADER)),
    ).toEqual({
      title: 'October Playlist',
      description: 'Our favorite tracks.',
      og: { hasTemplate: true },
      sitemap: { include: true },
    });

    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(parseEdgePolicyHeader(headers.get(EDGE_POLICY_HEADER))).toEqual({
      routeClass: 'private',
      canonicalKey: 'page:/blog/october-playlist',
      discoverability: { sitemap: true, feed: undefined, og: true },
      rateLimitClass: undefined,
    });
  });
});
