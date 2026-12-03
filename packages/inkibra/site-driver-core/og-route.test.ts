import { describe, expect, test } from 'bun:test';
import {
  createSiteDriverOgImagePath,
  createSiteDriverOgImageUrl,
  parseSiteDriverOgImagePath,
} from './og-route';

describe('site-driver-core og route helpers', () => {
  test('round-trips canonical URLs through /.og paths', () => {
    const canonicalUrl = 'https://example.com/blog/post-1?ref=home';
    const path = createSiteDriverOgImagePath(canonicalUrl);

    expect(path).toMatch(/^\/\.og\/.+\.png$/);
    expect(parseSiteDriverOgImagePath(path)).toEqual({ canonicalUrl });
  });

  test('creates absolute og image URLs relative to the current site', () => {
    expect(
      createSiteDriverOgImageUrl(
        'https://example.com/blog/post-1',
        'https://example.com/blog/post-1',
      ),
    ).toBe(
      'https://example.com/.og/aHR0cHM6Ly9leGFtcGxlLmNvbS9ibG9nL3Bvc3QtMQ.png',
    );
  });

  test('rejects non-og paths', () => {
    expect(parseSiteDriverOgImagePath('/feed.xml')).toBeUndefined();
    expect(parseSiteDriverOgImagePath('/.og/not-a-png.jpg')).toBeUndefined();
  });
});
