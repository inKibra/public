// Workers' Cache API on Cell (cache.ts): kept per process, with Workers' rules for what is kept and for how long.

import { expect, test } from 'bun:test';
import { CellCacheStorage } from './cache';

test('a GET response is kept by URL and answered as a copy with cf-cache-status', async () => {
  const caches = new CellCacheStorage();
  const cache = await caches.open('c');
  await cache.put(
    'https://x.test/a',
    new Response('one', { headers: { 'cache-control': 'max-age=60' } }),
  );
  const hit = await cache.match('https://x.test/a');
  expect(await hit?.text()).toBe('one');
  expect(hit?.headers.get('cf-cache-status')).toBe('HIT');
  expect(
    await (await cache.match(new Request('https://x.test/a')))?.text(),
  ).toBe('one');
  expect(
    await cache.match(new Request('https://x.test/a', { method: 'POST' })),
  ).toBeUndefined();
  // Named caches and the default one are apart.
  expect(await caches.default.match('https://x.test/a')).toBeUndefined();
  expect(await cache.delete('https://x.test/a')).toBe(true);
  expect(await cache.delete('https://x.test/a')).toBe(false);
});

test('what Workers does not keep is not kept, and what it refuses is refused', async () => {
  const cache = new CellCacheStorage().default;
  await cache.put(
    'https://x.test/n',
    new Response('n', { headers: { 'cache-control': 'no-store' } }),
  );
  await cache.put(
    'https://x.test/p',
    new Response('p', { headers: { 'cache-control': 'private' } }),
  );
  await cache.put(
    'https://x.test/c',
    new Response('c', { headers: { 'set-cookie': 'a=1' } }),
  );
  await cache.put(
    'https://x.test/e',
    new Response('e', { headers: { 'cache-control': 'max-age=0' } }),
  );
  for (const path of ['n', 'p', 'c', 'e'])
    expect(await cache.match(`https://x.test/${path}`)).toBeUndefined();
  await expect(
    cache.put('https://x.test/r', new Response('r', { status: 206 })),
  ).rejects.toThrow('206');
  await expect(
    cache.put(
      new Request('https://x.test/m', { method: 'POST' }),
      new Response('m'),
    ),
  ).rejects.toThrow('non-GET');
  await expect(
    cache.put(
      'https://x.test/v',
      new Response('v', { headers: { vary: '*' } }),
    ),
  ).rejects.toThrow('Vary');
});
