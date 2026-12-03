import { describe, expect, test } from 'bun:test';
import type { ComponentType } from 'react';
import { createAppRouteTree } from './app-routes';
import { collectSyncChunkUrls } from './app-shell-preload';
import { matchAppRoute } from './route-matcher';
import { strategy } from './strategy';
// Dynamic import is intentional: this fixture exercises explicit strategy
// import-path metadata when a presentation wrapper hides the import expression.
const loadRoot = async () => ({
  default: (await import('./router')).Outlet as ComponentType<never>,
});
const RootPage = strategy.sync(() => loadRoot(), './router');

const routes = createAppRouteTree({})
  .page({ component: RootPage })
  .outlets(() => ({}));
const match = matchAppRoute(routes, new URL('https://example.com/'));

describe('matched sync chunk preloads', () => {
  test('resolves a unique manifest basename when Bun omits sourcefile metadata', () => {
    expect(
      collectSyncChunkUrls(match, {
        './router': '/dist/exact.js',
      }),
    ).toEqual(['/dist/exact.js']);
    expect(
      collectSyncChunkUrls(match, {
        './generated/router': '/dist/fallback.js',
      }),
    ).toEqual(['/dist/fallback.js']);
  });

  test('does not guess when manifest basenames are ambiguous', () => {
    expect(
      collectSyncChunkUrls(match, {
        './one/router': '/dist/one.js',
        './two/router': '/dist/two.js',
      }),
    ).toEqual([]);
  });
});
