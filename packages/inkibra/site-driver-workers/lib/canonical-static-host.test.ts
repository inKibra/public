import { describe, expect, test } from 'bun:test';
import { redirectToCanonicalStaticHost } from './canonical-static-host';

const config = {
  staticSiteCanonicalHosts: { 'www.tonetempo.com': 'tonetempo.com' },
};
const at = (href: string, method = 'GET') => {
  const request = new Request(href, { method });
  return redirectToCanonicalStaticHost(request, new URL(request.url), config);
};

describe('redirectToCanonicalStaticHost', () => {
  test('moves an alias host to its canonical host, path and query kept', () => {
    const response = at('https://www.tonetempo.com/pricing?ref=ad');
    expect(response?.status).toBe(301);
    expect(response?.headers.get('location')).toBe(
      'https://tonetempo.com/pricing?ref=ad',
    );
    expect(at('https://www.tonetempo.com/', 'HEAD')?.status).toBe(301);
  });

  test('leaves the canonical host, other hosts and non-GET requests alone', () => {
    expect(at('https://tonetempo.com/pricing')).toBeUndefined();
    expect(at('https://coaches.tonetempo.com/')).toBeUndefined();
    expect(at('https://www.tonetempo.com/contact', 'POST')).toBeUndefined();
    expect(
      redirectToCanonicalStaticHost(
        new Request('https://www.tonetempo.com/'),
        new URL('https://www.tonetempo.com/'),
        {},
      ),
    ).toBeUndefined();
  });
});
