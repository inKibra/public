import { describe, expect, test } from 'bun:test';
import {
  createSiteDriverPdfPath,
  createSiteDriverPdfUrl,
  parseSiteDriverPdfPath,
} from './pdf-route';

describe('site-driver-core PDF route helpers', () => {
  test('round-trips a canonical URL with query parameters', () => {
    const canonicalUrl =
      'https://example.com/labs/print/business-card?palette=signal-blue';
    const path = createSiteDriverPdfPath(canonicalUrl);

    expect(path).toMatch(/^\/\.pdf\/.+\.pdf$/);
    expect(parseSiteDriverPdfPath(path)).toEqual({ canonicalUrl });
  });

  test('creates an absolute PDF URL relative to the current site', () => {
    expect(
      createSiteDriverPdfUrl(
        'https://example.com/services',
        'https://example.com/current',
      ),
    ).toBe(
      'https://example.com/.pdf/aHR0cHM6Ly9leGFtcGxlLmNvbS9zZXJ2aWNlcw.pdf',
    );
  });

  test('rejects non-PDF artifact paths', () => {
    expect(parseSiteDriverPdfPath('/feed.xml')).toBeUndefined();
    expect(parseSiteDriverPdfPath('/.pdf/not-a-pdf.png')).toBeUndefined();
  });
});
