import { describe, expect, test } from 'bun:test';
import {
  applyEdgePolicyHeaders,
  applyPagePresentationHeaders,
  applyRoutePolicyResponseHeaders,
  deriveEdgePolicyFromPresentation,
  EDGE_POLICY_HEADER,
  PAGE_PRESENTATION_HEADER,
  parseEdgePolicyHeader,
  parsePagePresentationHeader,
} from './headers';
import {
  isPublicPagePresentationFeed,
  mergePagePresentationData,
  type PagePresentationFeedMembership,
} from './page-presentation';

function encodeUntrustedJsonHeader(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

describe('site-driver-core headers', () => {
  test('the presentation header leaves page content in the body', () => {
    const headers = new Headers();
    applyPagePresentationHeaders(headers, {
      title: 'Pricing',
      markdown: '# Pricing',
      structuredData: { '@context': 'https://schema.org' },
    });
    expect(
      parsePagePresentationHeader(headers.get(PAGE_PRESENTATION_HEADER)),
    ).toEqual({ title: 'Pricing' });
  });

  test('round-trips page presentation header', () => {
    const headers = new Headers();
    applyPagePresentationHeaders(headers, {
      title: 'October Playlist',
      description: 'Our favorite tracks.',
      og: { type: 'article', hasTemplate: true },
      pdf: { hasTemplate: true },
      sitemap: { include: true },
      feeds: [
        {
          key: 'main',
          entryId: 'page:/blog/october-playlist',
          publishedTime: '2026-04-10T12:00:00Z',
        },
      ],
    });

    expect(
      parsePagePresentationHeader(headers.get(PAGE_PRESENTATION_HEADER)),
    ).toEqual({
      title: 'October Playlist',
      description: 'Our favorite tracks.',
      og: { type: 'article', hasTemplate: true },
      pdf: { hasTemplate: true },
      sitemap: { include: true },
      feeds: [
        {
          key: 'main',
          entryId: 'page:/blog/october-playlist',
          publishedTime: '2026-04-10T12:00:00Z',
        },
      ],
    });
  });

  test('rejects structurally invalid page presentation headers', () => {
    const validFeed = {
      key: 'main',
      entryId: 'page:/blog/october-playlist',
      publishedTime: '2026-04-10T12:00:00Z',
    };
    const cases: { name: string; payload: unknown }[] = [
      { name: 'top-level null', payload: null },
      { name: 'top-level array', payload: [] },
      { name: 'top-level string', payload: 'October Playlist' },
      { name: 'feeds must be an array', payload: { feeds: validFeed } },
      {
        name: 'feed key is required',
        payload: {
          feeds: [
            {
              entryId: validFeed.entryId,
              publishedTime: validFeed.publishedTime,
            },
          ],
        },
      },
      {
        name: 'feed entryId is required',
        payload: {
          feeds: [
            {
              key: validFeed.key,
              publishedTime: validFeed.publishedTime,
            },
          ],
        },
      },
      {
        name: 'feed publishedTime is required',
        payload: {
          feeds: [
            {
              key: validFeed.key,
              entryId: validFeed.entryId,
            },
          ],
        },
      },
      {
        name: 'feed key must be a string',
        payload: { feeds: [{ ...validFeed, key: 404 }] },
      },
      {
        name: 'feed entryId must be a string',
        payload: { feeds: [{ ...validFeed, entryId: false }] },
      },
      {
        name: 'feed publishedTime must be a string',
        payload: { feeds: [{ ...validFeed, publishedTime: 0 }] },
      },
      {
        name: 'feed visibility must be exact',
        payload: { feeds: [{ ...validFeed, visibility: 'privat' }] },
      },
    ];

    for (const testCase of cases) {
      expect([
        testCase.name,
        parsePagePresentationHeader(
          encodeUntrustedJsonHeader(testCase.payload),
        ),
      ]).toEqual([testCase.name, undefined]);
    }
  });

  test('treats only absent or public feed visibility as public', () => {
    const feed = {
      key: 'main',
      entryId: 'page:/blog/october-playlist',
      publishedTime: '2026-04-10T12:00:00Z',
    } satisfies PagePresentationFeedMembership;

    expect(isPublicPagePresentationFeed(feed)).toBe(true);
    expect(
      isPublicPagePresentationFeed({ ...feed, visibility: 'public' }),
    ).toBe(true);
    expect(
      isPublicPagePresentationFeed({ ...feed, visibility: 'private' }),
    ).toBe(false);
    expect(
      isPublicPagePresentationFeed({
        ...feed,
        visibility: 'privat',
      } as unknown as PagePresentationFeedMembership),
    ).toBe(false);
  });

  test('round-trips edge policy header', () => {
    const headers = new Headers();
    applyEdgePolicyHeaders(headers, {
      routeClass: 'public-ssr',
      canonicalKey: 'tenant:post:october-playlist',
      discoverability: { sitemap: true, feed: true, og: true },
      rateLimitClass: 'public-get',
    });

    expect(parseEdgePolicyHeader(headers.get(EDGE_POLICY_HEADER))).toEqual({
      routeClass: 'public-ssr',
      canonicalKey: 'tenant:post:october-playlist',
      discoverability: { sitemap: true, feed: true, og: true },
      rateLimitClass: 'public-get',
    });
  });

  test('treats missing and malformed edge policy headers as absent', () => {
    expect(parseEdgePolicyHeader(null)).toBeUndefined();
    expect(parseEdgePolicyHeader('not-base64-json')).toBeUndefined();
  });

  test('derives presentation edge policy without route cache authority', () => {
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
    expect(deriveEdgePolicyFromPresentation({})).toBeUndefined();
  });

  test('applies route class and cache headers without page presentation', () => {
    const headers = new Headers();

    applyRoutePolicyResponseHeaders(headers, {
      policy: {
        kind: 'ssr',
        routeClass: 'private',
        cacheControl: 'no-store',
        taints: [],
        notes: [],
      },
    });

    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(headers.get('Cloudflare-CDN-Cache-Control')).toBe('no-store');
    expect(parseEdgePolicyHeader(headers.get(EDGE_POLICY_HEADER))).toEqual({
      routeClass: 'private',
    });
    expect(headers.get(PAGE_PRESENTATION_HEADER)).toBeNull();
    expect(headers.get('Cache-Tag')).toBeNull();
  });

  test('merges presentation discoverability without overriding route policy', () => {
    const headers = new Headers();

    applyRoutePolicyResponseHeaders(headers, {
      policy: {
        kind: 'ssr',
        routeClass: 'private',
        cacheControl: 'no-store',
        cacheTags: ['site:alpha', 'page:october-playlist'],
        taints: [],
        notes: [],
      },
      snapshot: {
        data: {
          title: 'October Playlist',
          description: 'Our favorite tracks.',
          og: { hasTemplate: true },
          sitemap: { include: true },
        },
      },
      canonicalKey: 'page:/blog/october-playlist',
      rateLimitClass: 'private-get',
    });

    expect(headers.get('Cache-Control')).toBe('no-store');
    expect(headers.get('Cache-Tag')).toBe('site:alpha,page:october-playlist');
    expect(
      parsePagePresentationHeader(headers.get(PAGE_PRESENTATION_HEADER)),
    ).toEqual({
      title: 'October Playlist',
      description: 'Our favorite tracks.',
      og: { hasTemplate: true },
      sitemap: { include: true },
    });
    expect(parseEdgePolicyHeader(headers.get(EDGE_POLICY_HEADER))).toEqual({
      routeClass: 'private',
      canonicalKey: 'page:/blog/october-playlist',
      discoverability: { sitemap: true, feed: undefined, og: true },
      rateLimitClass: 'private-get',
    });
  });

  test('round-trips page presentation header with unicode', () => {
    const headers = new Headers();
    applyPagePresentationHeaders(headers, {
      title: 'Café — “October” 🎧',
      description: 'Tracks ’n’ vibes — αβγ 𝕏 漢字',
      og: { type: 'article', hasTemplate: true },
    });

    expect(
      parsePagePresentationHeader(headers.get(PAGE_PRESENTATION_HEADER)),
    ).toEqual({
      title: 'Café — “October” 🎧',
      description: 'Tracks ’n’ vibes — αβγ 𝕏 漢字',
      og: { type: 'article', hasTemplate: true },
    });
  });

  test('merges page presentation data deeply', () => {
    expect(
      mergePagePresentationData(
        {
          title: 'Base',
          og: { type: 'website' },
          sitemap: { include: true },
        },
        {
          title: 'Child',
          description: 'Nested description',
          feeds: [
            {
              key: 'main',
              entryId: 'page:/blog/october-playlist',
              publishedTime: '2026-04-10T12:00:00Z',
            },
          ],
        },
      ),
    ).toEqual({
      title: 'Child',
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
    });
  });
});
