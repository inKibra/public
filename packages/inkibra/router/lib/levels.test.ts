import { stringPathSchema } from '../__tests__/fixtures/path.schemas';
import { describe, expect, test } from 'bun:test';
import { createAppRouteTree, PARENT } from './app-routes';
import { matchLevels, upPath } from './levels';
import { matchAppRoute } from './route-matcher';

const Page = () => null;
const PassThrough = () => null;

/** Challenges with a challenge pushed over it, its standings over that; a
 * page-less `/routines` with a routine; a profile with a panel inside it. */
const routes = createAppRouteTree({})
  .page({ component: Page })
  .outlets((o) => ({
    main: o.outlet('main').segments((s) => ({
      challenges: s
        .segment('challenges')
        .page({ component: Page })
        .outlets((c) => ({
          [PARENT]: c.replacement((r) => ({
            ':challengeId': r
              .segment(':challengeId', { schema: stringPathSchema })
              .page({ component: Page })
              .outlets((d) => ({
                [PARENT]: d.replacement((e) => ({
                  standings: e.leaf('standings').page({ component: Page }),
                })),
              })),
          })),
        })),
      routines: s
        .segment('routines')
        .page({ component: PassThrough })
        .outlets((r) => ({
          [PARENT]: r.replacement((t) => ({
            ':id': t
              .leaf(':id', { schema: stringPathSchema })
              .page({ component: Page }),
          })),
        })),
      profile: s
        .segment('profile')
        .page({ component: Page })
        .outlets((p) => ({
          panel: p.outlet('panel').segments((q) => ({
            about: q.leaf('about').page({ component: Page }),
          })),
        })),
    })),
  }));

const levelsAt = (path: string) =>
  matchLevels(matchAppRoute(routes, new URL(path, 'https://app.test/')), {
    isPassThrough: (page) =>
      (page as { component?: unknown }).component === PassThrough,
  }).map((level) => level.path);

describe('levels', () => {
  test('each [PARENT] replacement is a level over its parent', () => {
    expect(levelsAt('/challenges')).toEqual(['/challenges']);
    expect(levelsAt('/challenges/abc')).toEqual([
      '/challenges',
      '/challenges/abc',
    ]);
    expect(levelsAt('/challenges/abc/standings')).toEqual([
      '/challenges',
      '/challenges/abc',
      '/challenges/abc/standings',
    ]);
  });

  test('a page-less segment is no level: the routine is the first', () => {
    expect(levelsAt('/routines/r1')).toEqual(['/routines/r1']);
  });

  test("a named outlet's page is drawn inside its parent, not a level", () => {
    expect(levelsAt('/profile/about')).toEqual(['/profile']);
  });

  test('up is the level below the top; none at the first', () => {
    const at = (path: string) =>
      upPath(matchAppRoute(routes, new URL(path, 'https://app.test/')));
    expect(at('/challenges/abc/standings')).toBe('/challenges/abc');
    expect(at('/challenges/abc')).toBe('/challenges');
    expect(at('/challenges')).toBeUndefined();
  });
});
