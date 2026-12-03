import { stringPathSchema } from '../__tests__/fixtures/path.schemas';
import { describe, expect, test } from 'bun:test';
import { stub } from '@inkibra/test-support';
import { StatusCode } from '../constants/status-code';
import { createAppRouteTree, type LoaderSchema, PARENT } from './app-routes';
import { createCapabilityDefinition } from './capability';
import { createVirtualSource } from './location-source';
import { QUERY_RUNTIME } from './query-runtime';
import { SerializableResult } from './result';
import type { RouterHref } from './router-href';
import { createStackApp, type StackChange } from './stack-app';

const Page = () => null;
const Skeleton = () => null;
const PassThrough = () => null;
const loaderSchema = stub<LoaderSchema<{ n: number }, never>>()({
  used: {},
  unused: { response: true, error: true },
});
const greeting = createCapabilityDefinition<{ name: string }, string>(
  'test.greeting',
);

/**
 * The shell (the mount, with a `side` outlet beside the stack); `home`;
 * `slow` with a skeleton; `challenges` with a challenge pushed over it and
 * its standings over that; a page-less `/routines` with a routine; and
 * `profile` with an `about` panel inside it (a named outlet).
 */
function setup(options: { readonly startEmpty?: boolean; at?: string } = {}) {
  const loads: string[] = [];
  const loader = (name: string) => ({
    schema: loaderSchema,
    load: async () => {
      loads.push(name);
      return SerializableResult.toOk({ n: loads.length }, StatusCode.OK);
    },
  });
  const routes = createAppRouteTree({})
    .page({ component: Page })
    .outlets((o) => ({
      main: o
        .outlet('main', { providesCapabilities: { greeting } })
        .segments((s) => ({
          home: s
            .leaf('home')
            .page({ component: Page, loader: loader('home') }),
          slow: s.leaf('slow').page({
            component: Page,
            skeleton: Skeleton,
            loader: loader('slow'),
          }),
          challenges: s
            .segment('challenges')
            .page({ component: Page, loader: loader('challenges') })
            .outlets((c) => ({
              [PARENT]: c.replacement((r) => ({
                ':challengeId': r
                  .segment(':challengeId', { schema: stringPathSchema })
                  .page({ component: Page, loader: loader('challenge') })
                  .outlets((d) => ({
                    [PARENT]: d.replacement((e) => ({
                      standings: e.leaf('standings').page({ component: Page }),
                      notes: e.leaf('notes').page({
                        component: Page,
                        skeleton: Skeleton,
                        loader: loader('notes'),
                      }),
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
  const source = createVirtualSource(
    `https://app.test/?nav=${encodeURIComponent(options.at ?? '/home')}`,
    'nav',
  );
  const app = createStackApp({
    routes,
    source,
    baseUrl: 'https://app.test/',
    contextRuntimeDeps: { appName: 'stack-test', contextCodecs: {} },
    apiImplementations: {},
    levels: {
      isPassThrough: (page) =>
        (page as { component?: unknown }).component === PassThrough,
    },
    ...(options.startEmpty ? { startEmpty: true } : {}),
  });
  const changes: StackChange[] = [];
  app.subscribe((change) => changes.push(change));
  app.start();
  return { app, source, loads, changes, routes };
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
const paths = (app: ReturnType<typeof setup>['app']) =>
  app.levels().map((level) => level.path);
const go = (to: string) => to as RouterHref;

describe('stack app', () => {
  test('a navigation shows the location as levels: [PARENT] replacements stack over their parent', async () => {
    const { app, changes } = setup();
    expect(paths(app)).toEqual(['/home']);
    await app.navigate(go('/challenges'));
    // Elsewhere in the tree: the level is replaced.
    expect(paths(app)).toEqual(['/challenges']);
    await app.navigate(go('/challenges/abc/standings'));
    expect(paths(app)).toEqual([
      '/challenges',
      '/challenges/abc',
      '/challenges/abc/standings',
    ]);
    expect(changes).toEqual(['replace', 'push']);
    // Each level is its own page, with the router's props.
    const challenge = app.levels()[1]?.node;
    expect(challenge?.kind === 'page' && challenge.pattern).toBe(
      '/:challengeId',
    );
    expect(challenge?.kind === 'page' && challenge.props?.params).toEqual({
      challengeId: 'abc',
    });
    expect(
      challenge?.kind === 'page' &&
        QUERY_RUNTIME in (challenge.props?.ctx ?? {}),
    ).toBe(true);
  });

  test('levels the new location shares stay as they are', async () => {
    const { app, loads } = setup({ at: '/challenges' });
    const challenges = app.levels()[0];
    await app.navigate(go('/challenges/abc'));
    expect(app.levels()[0]).toBe(challenges);
    expect(loads).toEqual(['challenges', 'challenge']);
  });

  test('a deep link builds its chain; up goes to each level below; none at the first', async () => {
    const { app, changes } = setup({ at: '/challenges/abc/standings' });
    expect(paths(app)).toEqual([
      '/challenges',
      '/challenges/abc',
      '/challenges/abc/standings',
    ]);
    expect(app.up()).toBe(true);
    await settle();
    expect(paths(app)).toEqual(['/challenges', '/challenges/abc']);
    expect(app.up()).toBe(true);
    await settle();
    expect(paths(app)).toEqual(['/challenges']);
    expect(app.up()).toBe(false);
    expect(changes).toEqual(['pop', 'pop']);
  });

  test('a page-less segment is no level; a named outlet draws inside its page', async () => {
    const { app } = setup();
    await app.navigate(go('/routines/r1'));
    expect(paths(app)).toEqual(['/routines/r1']);
    await app.navigate(go('/profile/about'));
    expect(paths(app)).toEqual(['/profile']);
    const profile = app.levels()[0]?.node;
    const panel = profile?.kind === 'page' ? profile.outlets.panel : null;
    expect(panel?.kind === 'page' && panel.pattern).toBe('/about');
  });

  test('back walks the history, across the tree', async () => {
    const { app } = setup();
    await app.navigate(go('/challenges/abc'));
    await app.navigate(go('/routines/r1'));
    expect(app.back()).toBe(true);
    await settle();
    expect(paths(app)).toEqual(['/challenges', '/challenges/abc']);
    expect(app.back()).toBe(true);
    await settle();
    expect(paths(app)).toEqual(['/home']);
  });

  test('a page with a placeholder shows at once, then commits in place', async () => {
    const { app, changes, loads } = setup();
    void app.navigate(go('/slow'));
    await Promise.resolve();
    const pending = app.levels()[0];
    expect(pending?.pending).toBe(true);
    expect(pending?.node.kind === 'page' && pending.node.placeholder).toBe(
      true,
    );
    await settle();
    const committed = app.levels()[0];
    expect(committed?.key).toBe(pending?.key);
    expect(committed?.pending).toBe(false);
    expect(
      committed?.node.kind === 'page' && committed.node.props?.loaderData,
    ).toEqual(expect.objectContaining({ type: 'Ok' }));
    expect(changes).toEqual(['replace', 'update']);
    expect(loads).toEqual(['slow']);
  });

  test("the mount is the root page without its stack outlet; the outlet's capabilities reach each level", () => {
    const { app } = setup();
    const mount = app.mount();
    expect(mount?.pattern).toBe('');
    expect(Object.keys(mount?.outlets ?? {})).toEqual([]);
    const home = app.levels()[0]?.node;
    const slots =
      home?.kind === 'page'
        ? (home.capabilities({
            greeting: (params: unknown) => `hello ${String(params)}`,
          }) as { greeting?: { available: boolean } })
        : undefined;
    expect(slots?.greeting?.available).toBe(true);
  });

  test('a page opening in a named outlet of the level shown updates that level: its key stays, its outlet fills, then empties', async () => {
    const { app, changes } = setup({ at: '/profile' });
    const panelOf = () => {
      const profile = app.levels()[0]?.node;
      return profile?.kind === 'page' ? profile.outlets.panel : undefined;
    };
    const key = app.levels()[0]?.key ?? '';
    expect(panelOf()).toBeNull();
    changes.length = 0;
    await app.navigate(go('/profile/about'));
    // The same level (a host keeps its page), shown again with its outlet.
    expect(app.levels().map((level) => level.key)).toEqual([key]);
    expect(changes).toEqual(['update']);
    const panel = panelOf();
    expect(panel?.kind === 'page' && panel.pattern).toBe('/about');
    const profile = app.levels()[0]?.node;
    if (profile?.kind !== 'page') throw new Error('no profile');
    profile.props?.closeOutlet('panel');
    await settle();
    expect(app.location()).toBe('/profile');
    expect(panelOf()).toBeNull();
  });

  test('a page goes up, back, and closes its outlet through its props', async () => {
    const { app } = setup({ at: '/profile/about' });
    const profile = app.levels()[0]?.node;
    if (profile?.kind !== 'page') throw new Error('no profile');
    profile.props?.closeOutlet('panel');
    await settle();
    expect(app.location()).toBe('/profile');
    await app.navigate(go('/challenges/abc'));
    const challenge = app.levels()[1]?.node;
    if (challenge?.kind !== 'page') throw new Error('no challenge');
    expect(challenge.props?.up()).toBe(true);
    await settle();
    expect(paths(app)).toEqual(['/challenges']);
  });

  test('starting empty, the first navigation makes the levels, its loaders run', async () => {
    const { app, loads, changes } = setup({ startEmpty: true });
    expect(app.levels()).toEqual([]);
    await app.navigate(go('/challenges/abc'));
    expect(paths(app)).toEqual(['/challenges', '/challenges/abc']);
    expect(loads).toEqual(['challenges', 'challenge']);
    expect(changes).toEqual(['push']);
  });

  test('a navigation superseded before its commit resolves and is counted', async () => {
    const { app } = setup();
    const first = app.navigate(go('/slow'));
    const second = app.navigate(go('/challenges'));
    await first;
    await second;
    await settle();
    expect(paths(app)).toEqual(['/challenges']);
    expect(app.stats().supersededNavigations).toBe(1);
  });

  test('a page that navigates as it draws gets its own navigation', async () => {
    const { app } = setup();
    let redirected = false;
    app.subscribe(() => {
      if (redirected || app.levels().at(-1)?.path !== '/routines/r1') return;
      redirected = true;
      void app.navigate(go('/challenges'), { replace: true });
    });
    await app.openUrl(go('/routines/r1'));
    await settle();
    expect(paths(app)).toEqual(['/challenges']);
  });

  test('a lock refuses what it does not allow and holds the levels', async () => {
    const { app } = setup({ at: '/challenges' });
    const refused: string[] = [];
    const release = app.lock({
      allows: (destination) => destination.pathname.startsWith('/challenges'),
      onRefused: (location) => refused.push(location),
    });
    await app.navigate(go('/home'));
    await app.openUrl(go('/routines/r1'));
    expect(paths(app)).toEqual(['/challenges']);
    expect(refused).toEqual(['/home', '/routines/r1']);
    await app.navigate(go('/challenges/abc'));
    expect(paths(app)).toEqual(['/challenges', '/challenges/abc']);
    release();
    await app.navigate(go('/home'));
    expect(paths(app)).toEqual(['/home']);
  });

  test('a level pushed with a placeholder shows over its parent at once, then commits', async () => {
    const { app, changes } = setup({ at: '/challenges/abc' });
    void app.navigate(go('/challenges/abc/notes'));
    await Promise.resolve();
    expect(paths(app)).toEqual([
      '/challenges',
      '/challenges/abc',
      '/challenges/abc/notes',
    ]);
    expect(app.levels()[2]?.pending).toBe(true);
    await settle();
    const notes = app.levels()[2];
    expect(notes?.pending).toBe(false);
    expect(notes?.node.kind === 'page' && notes.node.props !== undefined).toBe(
      true,
    );
    expect(changes).toEqual(['push', 'update']);
  });
});
