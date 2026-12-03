import { stringPathSchema } from '../__tests__/fixtures/path.schemas';
import { describe, expect, test } from 'bun:test';
import { type AppNavigationState, createAppNavigation } from './app-navigation';
import { createAppRouteTree, PARENT } from './app-routes';
import { createVirtualSource } from './location-source';
import { canRenderPending, type RenderTree } from './render-phase';
import type { RouterHref } from './router-href';

const Page = () => null;
const Skeleton = () => null;

const routes = createAppRouteTree({})
  .page({ component: Page })
  .outlets((o) => ({
    main: o.outlet('main').segments((s) => ({
      first: s.leaf('first').page({ component: Page }),
      second: s.leaf('second').page({ component: Page, skeleton: Skeleton }),
    })),
  }));

function setup(preloadDelay?: (path: string) => Promise<void>) {
  const source = createVirtualSource('https://app.test/?nav=/first', 'nav');
  const presented: Array<{ kind: string; path: string }> = [];
  const errors: string[] = [];
  const navigation = createAppNavigation({
    routes,
    source,
    baseUrl: 'https://app.test/',
    contextRuntimeDeps: { appName: 'nav-test', contextCodecs: {} },
    apiImplementations: {},
    // The path being preloaded is the source's (it moved first).
    preloadComponents: async () => {
      await preloadDelay?.(source.getPath());
    },
    present: (state: AppNavigationState<typeof routes>) =>
      presented.push({ kind: state.phase.kind, path: state.path }),
    onError: (path) => errors.push(path),
  });
  return { source, navigation, presented, errors };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('app navigation', () => {
  test('starts committed at the source, then presents pending and committed for a move', async () => {
    const { navigation, presented } = setup();
    expect(navigation.initial.phase.kind).toBe('committed');
    expect(navigation.initial.path).toBe('/first');
    navigation.start();
    navigation.navigate(routes.$paths.second.makeLink({}));
    await tick();
    await tick();
    expect(presented).toEqual([
      { kind: 'pending', path: '/second' },
      { kind: 'committed', path: '/second' },
    ]);
    expect(navigation.committed().path).toBe('/second');
  });

  test('a newer navigation supersedes one still loading', async () => {
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { navigation, presented } = setup(async (path) => {
      if (path === '/second') await slow;
    });
    navigation.start();
    navigation.navigate(routes.$paths.second.makeLink({}));
    navigation.navigate(routes.$paths.first.makeLink({}));
    await tick();
    release();
    await tick();
    await tick();
    expect(presented.filter((p) => p.kind === 'committed')).toEqual([
      { kind: 'committed', path: '/first' },
    ]);
  });

  test('a failed navigation restores the committed location', async () => {
    const { navigation, source, errors } = setup(async (path) => {
      if (path === '/second') throw new Error('preload failed');
    });
    navigation.start();
    navigation.navigate(routes.$paths.second.makeLink({}));
    await tick();
    await tick();
    expect(errors).toEqual(['/second']);
    expect(source.getPath()).toBe('/first');
  });
});

describe('render phase placeholders', () => {
  const match = (path: string) =>
    createAppNavigation({
      routes,
      source: createVirtualSource(`https://app.test/?nav=${path}`, 'nav'),
      baseUrl: 'https://app.test/',
      contextRuntimeDeps: { appName: 'nav-test', contextCodecs: {} },
      apiImplementations: {},
      preloadComponents: async () => {},
      present: () => {},
    }).initial.phase;

  test('the route skeleton decides by default; a host resolver may decide instead', () => {
    const first = match('/first');
    const second = match('/second');
    if (first.kind !== 'committed' || second.kind !== 'committed')
      throw new Error('committed phases expected');
    // `second` has a route skeleton; `first` has none.
    expect(canRenderPending<RenderTree>(second.match, first.match)).toBe(true);
    expect(canRenderPending<RenderTree>(first.match, second.match)).toBe(false);
    // A host whose pages carry their own placeholders (NSH page modules).
    expect(
      canRenderPending<RenderTree>(first.match, second.match, () => true),
    ).toBe(true);
  });

  describe('up, back and locks', () => {
    const nested = createAppRouteTree({})
      .page({ component: Page })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          home: s.leaf('home').page({ component: Page }),
          challenges: s
            .segment('challenges')
            .page({ component: Page })
            .outlets((c) => ({
              [PARENT]: c.replacement((r) => ({
                ':challengeId': r
                  .leaf(':challengeId', { schema: stringPathSchema })
                  .page({ component: Page }),
              })),
            })),
        })),
      }));
    const open = (path: string) => {
      const source = createVirtualSource(
        `https://app.test/?nav=${encodeURIComponent(path)}`,
        'nav',
      );
      const navigation = createAppNavigation({
        routes: nested,
        source,
        baseUrl: 'https://app.test/',
        contextRuntimeDeps: { appName: 'nav-test', contextCodecs: {} },
        apiImplementations: {},
        preloadComponents: async () => {},
        present: () => {},
      });
      navigation.start();
      return { source, navigation };
    };
    const settled = async () => {
      for (let i = 0; i < 4; i++) await tick();
    };

    test('up after a deep link goes to the parent, replacing the location', async () => {
      const { source, navigation } = open('/challenges/abc');
      expect(navigation.upLocation()).toBe('/challenges');
      expect(navigation.up()).toBe(true);
      await settled();
      expect(navigation.committed().path).toBe('/challenges');
      // Replaced: there is nothing to go back to.
      expect(source.previous?.()).toBeUndefined();
      expect(navigation.up()).toBe(false);
    });

    test('up from a page reached from its parent is history back', async () => {
      const { source, navigation } = open('/home');
      navigation.navigate('/challenges' as RouterHref);
      await settled();
      navigation.navigate('/challenges/abc' as RouterHref);
      await settled();
      expect(navigation.up()).toBe(true);
      await settled();
      expect(navigation.committed().path).toBe('/challenges');
      // Back, not a new entry: home is still before it.
      expect(source.previous?.()).toBe('/home');
    });

    test('back walks the history, whatever the tree says', async () => {
      const { navigation } = open('/challenges/abc');
      navigation.navigate('/home' as RouterHref);
      await settled();
      expect(navigation.back()).toBe(true);
      await settled();
      expect(navigation.committed().path).toBe('/challenges/abc');
      expect(navigation.back()).toBe(false);
    });

    test('a lock refuses what it does not allow, reports it, and holds the location', async () => {
      const { source, navigation } = open('/home');
      navigation.navigate('/challenges' as RouterHref);
      await settled();
      const refused: string[] = [];
      const release = navigation.lock({
        allows: (destination) => destination.pathname === '/challenges',
        onRefused: (location) => refused.push(location),
      });
      navigation.navigate('/challenges/abc?from=link' as RouterHref);
      expect(navigation.back()).toBe(false);
      expect(navigation.allows('/home' as RouterHref)).toBe(false);
      await settled();
      expect(navigation.committed().path).toBe('/challenges');
      expect(source.getCheckpointState().path).toBe('/challenges');
      expect(refused).toEqual(['/challenges/abc?from=link', '/home']);
      release();
      navigation.navigate('/challenges/abc' as RouterHref);
      await settled();
      expect(navigation.committed().path).toBe('/challenges/abc');
    });

    test('a lock puts the location back when the source moves on its own', async () => {
      const { source, navigation } = open('/home');
      navigation.navigate('/challenges' as RouterHref);
      await settled();
      const refused: string[] = [];
      navigation.lock({
        allows: (destination) => destination.pathname === '/challenges',
        onRefused: (location) => refused.push(location),
      });
      // The browser's back button: the source moves first.
      source.back?.();
      await settled();
      expect(source.getCheckpointState().path).toBe('/challenges');
      expect(navigation.committed().path).toBe('/challenges');
      expect(refused).toEqual(['/home']);
    });
  });
});
