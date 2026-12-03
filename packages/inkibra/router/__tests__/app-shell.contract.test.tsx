/** @jsxImportSource react */

import { afterEach, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act } from 'react';
import { renderToString } from 'react-dom/server';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from '../lib/api-route';
import { createAppRouteTree, PARENT } from '../lib/app-routes';
import { hydrate, start } from '../lib/app-shell-client';
import { runServerSideRender } from '../lib/app-shell-server';
import { createContextCodec } from '../lib/context-codec';
import { defineContextSchema } from '../lib/context-schema';
import { createApp, prepare } from '../lib/create-app';
import { defineAppSchema } from '../lib/create-app-shared';
import {
  createHashSource,
  createSegmentSource,
  type LocationSource,
} from '../lib/location-source';
import { SerializableResult } from '../lib/result';
import { brandRouterHref, type RouterHref } from '../lib/router-href';
import { useReenterCurrentRoute } from '../lib/router';
import { strategy, type StrategyComponentModule } from '../lib/strategy';

type TestConfig = {
  message: string;
};

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function errValidation<T>(data: unknown): IValidation<T> {
  return {
    success: false,
    data,
    errors: [{ path: '$input.message', expected: 'string', value: data }],
  };
}

const schema = defineAppSchema<TestConfig>({
  config(input) {
    if (
      typeof input === 'object' &&
      input !== null &&
      'message' in input &&
      typeof input.message === 'string'
    ) {
      return okValidation({ message: input.message });
    }
    return errValidation<TestConfig>(input);
  },
});

function RootPage(): React.ReactNode {
  return <span data-phase0="router-native-start">phase0 shell</span>;
}

function makeApp(appId: string) {
  const routes = createAppRouteTree({})
    .page({ component: RootPage })
    .outlets(() => ({}));
  return createApp({
    appId,
    schema,
    routes,
    defaultConfig: { message: 'default' },
  });
}

function createSynchronousSource(initialPath: string): LocationSource {
  let path = initialPath;
  const subscribers = new Set<() => void>();
  return {
    getPath: () => path,
    getQuery: () => ({}),
    navigate: (nextPath, _options = {}) => {
      path = new URL(nextPath, 'https://example.com').pathname;
      for (const subscriber of [...subscribers]) subscriber();
    },
    subscribe: (callback) => {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },
    getCheckpointState: () => ({ path }),
  };
}
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushRouter() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  if (typeof document !== 'undefined') {
    document.body.innerHTML = '';
  }
  await GlobalRegistrator.unregister().catch(() => undefined);
});

describe('client app mounting', () => {
  test('start validates config and renders into an explicit empty mount point without SSR meta', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/' });
    document.body.innerHTML = '<main><div id="native-root"></div></main>';
    const app = makeApp('phase0-start-native');

    await act(async () => {
      await start({
        app,
        config: { message: 'native' },
        source: createHashSource('#/tt'),
        apiImplementations: {},
        mountPointId: 'native-root',
        mountPath: '/tt',
      });
    });

    expect(document.getElementById('native-root')?.textContent).toBe(
      'phase0 shell',
    );
    expect(
      document.head.querySelector(
        'meta[property="phase0-start-native:config"]',
      ),
    ).toBeNull();
  });

  test('start rejects invalid config before mounting', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/' });
    document.body.innerHTML = '<div id="native-invalid-root"></div>';
    const app = makeApp('phase0-start-invalid');

    await expect(
      start({
        app,
        config: { message: undefined },
        source: createHashSource('#/tt'),
        apiImplementations: {},
        mountPointId: 'native-invalid-root',
        mountPath: '/tt',
      }),
    ).rejects.toThrow('Invalid app config');
    expect(document.getElementById('native-invalid-root')?.textContent).toBe(
      '',
    );
  });

  test('hydrate preserves SSR hydration entrypoint against prepared app config', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    const app = makeApp('phase0-hydrate-ssr');
    const serverMarkup = renderToString(<RootPage />);
    document.body.innerHTML = `<div id="hydrate-root">${serverMarkup}</div>`;

    await act(async () => {
      await hydrate({
        preparedApp: {
          app,
          config: { message: 'hydrated' },
          mountPointId: 'hydrate-root',
        },
        source: createHashSource('#/tt'),
        apiImplementations: {},
      });
    });

    expect(document.getElementById('hydrate-root')?.innerHTML).toContain(
      'data-phase0="router-native-start"',
    );
    expect(document.getElementById('hydrate-root')?.textContent).toBe(
      'phase0 shell',
    );
  });

  test('navigation loaders receive context rebuilt from mutable storage', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/#/tt' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML =
      '<main><div id="mutable-context-root"></div></main>';

    type AuthContext = { subject: string };
    const authCodec = createContextCodec({
      name: 'auth',
      scope: 'session',
      secure: 'signed',
      signing: {
        classify: (data) => ({ kind: 'principal', value: data }) as const,
        subject: (credential) => credential.value.subject,
        lifetimeSeconds: (_credential, runtime) =>
          runtime.principalValiditySeconds,
        envelope: (credential) => ({
          contextType: 'AUTH',
          session: credential.value.subject,
        }),
      },
      defaultValue: { subject: 'visitor' },
      schema: defineContextSchema<AuthContext>({
        dataValidator: (input) => okValidation(input as AuthContext),
      }),
    });
    const loaderSubjects: string[] = [];
    const loaderSchema = {
      response: (input: unknown) => okValidation(input as { subject: string }),
      error: (input: unknown) => okValidation(input),
    };
    const routes = createAppRouteTree({ auth: authCodec })
      .page({ component: RootPage })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          next: s.leaf('next').page<typeof loaderSchema>({
            component: RootPage,
            loader: {
              schema: loaderSchema,
              load: async (_api, { ctx }) => {
                loaderSubjects.push(ctx.auth.subject);
                return SerializableResult.toOk(
                  { subject: ctx.auth.subject },
                  StatusCode.OK,
                );
              },
            },
          }),
        })),
      }));
    const app = createApp({
      appId: 'phase4-mutable-context-navigation',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });
    let authSubject = 'initial';
    const source = createHashSource(window.location.href);
    const shell = await start({
      app,
      config: { message: 'native' },
      source,
      apiImplementations: {},
      mountPointId: 'mutable-context-root',
      mountPath: '/tt',
      readContext: (_appName, codec) => {
        if (codec.name !== 'auth' || codec.scope !== 'session')
          return undefined;
        const validation = codec.schema.dataValidator({ subject: authSubject });
        if (!validation.success) {
          throw new Error('invalid mutable auth fixture context');
        }
        return {
          type: 'Ok',
          value: validation.data,
          decodeWarnings: [],
          warnings: [],
        };
      },
    });

    authSubject = 'refreshed';
    await act(async () => {
      shell.navigate(brandRouterHref('/tt/next'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(loaderSubjects).toEqual(['refreshed']);
  });

  test('re-entering the current route keeps its query and fragment and rebuilds context', async () => {
    GlobalRegistrator.register({
      url: 'https://example.com/#/tt/next?section=privacy&ttsim=ios#account',
    });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<main><div id="reenter-root"></div></main>';

    type AuthContext = { subject: string };
    const authCodec = createContextCodec({
      name: 'auth',
      scope: 'session',
      secure: 'signed',
      signing: {
        classify: (data) => ({ kind: 'principal', value: data }) as const,
        subject: (credential) => credential.value.subject,
        lifetimeSeconds: (_credential, runtime) =>
          runtime.principalValiditySeconds,
        envelope: (credential) => ({
          contextType: 'AUTH',
          session: credential.value.subject,
        }),
      },
      defaultValue: { subject: 'visitor' },
      schema: defineContextSchema<AuthContext>({
        dataValidator: (input) => okValidation(input as AuthContext),
      }),
    });
    const loaderSubjects: string[] = [];
    const loaderSchema = {
      response: (input: unknown) => okValidation(input as { subject: string }),
      error: (input: unknown) => okValidation(input),
    };
    let reenter: (() => void) | undefined;
    function ReenterRootPage(props: Record<string, unknown>) {
      const getOutlet = props.getOutlet as (
        name?: string,
      ) => React.ComponentType;
      const MainOutlet = getOutlet('main');
      return <MainOutlet />;
    }
    function ReenteringPage(): React.ReactNode {
      reenter = useReenterCurrentRoute();
      return <span>reentering</span>;
    }
    const routes = createAppRouteTree({ auth: authCodec })
      .page({ component: ReenterRootPage })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          next: s.leaf('next').page<typeof loaderSchema>({
            component: ReenteringPage,
            loader: {
              schema: loaderSchema,
              load: async (_api, { ctx }) => {
                loaderSubjects.push(ctx.auth.subject);
                return SerializableResult.toOk(
                  { subject: ctx.auth.subject },
                  StatusCode.OK,
                );
              },
            },
          }),
        })),
      }));
    const app = createApp({
      appId: 'reenter-current-route',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });
    let authSubject = 'visitor';
    const source = createHashSource(window.location.href);
    await act(async () => {
      await start({
        app,
        config: { message: 'native' },
        source,
        apiImplementations: {},
        mountPointId: 'reenter-root',
        mountPath: '/tt',
        readContext: (_appName, codec) => {
          if (codec.name !== 'auth' || codec.scope !== 'session')
            return undefined;
          const validation = codec.schema.dataValidator({
            subject: authSubject,
          });
          if (!validation.success) {
            throw new Error('invalid mutable auth fixture context');
          }
          return {
            type: 'Ok',
            value: validation.data,
            decodeWarnings: [],
            warnings: [],
          };
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flushRouter();
    if (!reenter) throw new Error('Re-entering page did not render');
    const before = source.getCheckpointState().path;
    expect(before).toBe('/tt/next?section=privacy&ttsim=ios#account');

    authSubject = 'signed-in';
    await act(async () => {
      reenter?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(source.getCheckpointState().path).toBe(before);
    expect(window.location.hash).toBe(
      '#/tt/next?section=privacy&ttsim=ios#account',
    );
    expect(loaderSubjects.at(-1)).toBe('signed-in');
  });

  test('failed client navigation rolls the source back to the last rendered route', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML =
      '<main><div id="navigation-failure-root"></div></main>';

    type AuthContext = { subject: string };
    const authCodec = createContextCodec({
      name: 'auth',
      scope: 'session',
      secure: 'signed',
      signing: {
        classify: (data) => ({ kind: 'principal', value: data }) as const,
        subject: (credential) => credential.value.subject,
        lifetimeSeconds: (_credential, runtime) =>
          runtime.principalValiditySeconds,
        envelope: (credential) => ({
          contextType: 'AUTH',
          session: credential.value.subject,
        }),
      },
      defaultValue: { subject: 'visitor' },
      schema: defineContextSchema<AuthContext>({
        dataValidator: (input) => okValidation(input as AuthContext),
      }),
    });

    function RollbackRootPage(props: Record<string, unknown>) {
      const getOutlet = props.getOutlet as (
        name?: string,
      ) => React.ComponentType;
      const emptyOutlets = props.emptyOutlets as readonly string[];
      const MainOutlet = getOutlet('main');
      return (
        <main>
          {emptyOutlets.includes('main') ? (
            <span data-route="home">home route</span>
          ) : null}
          <MainOutlet />
        </main>
      );
    }

    function BlockedPage(): React.ReactNode {
      return <span data-route="blocked">blocked route</span>;
    }

    const routes = createAppRouteTree({ auth: authCodec })
      .page({ component: RollbackRootPage })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          blocked: s.leaf('blocked').page({ component: BlockedPage }),
        })),
      }));
    const app = createApp({
      appId: 'phase4-navigation-failure-rollback',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });

    let path = '/tt';
    let query: Record<string, string> = {};
    const sourceNavigations: Array<{ path: string; replace: boolean }> = [];
    const subscribers = new Set<() => void>();
    const source: LocationSource = {
      getPath: () => path,
      getQuery: () => query,
      navigate: (nextPath, options = {}) => {
        const parsed = new URL(nextPath, 'https://example.com');
        path = parsed.pathname;
        query = Object.fromEntries(parsed.searchParams);
        const sourcePath = `${parsed.pathname}${parsed.search}`;
        sourceNavigations.push({
          path: sourcePath,
          replace: options.replace === true,
        });
        for (const subscriber of [...subscribers]) {
          subscriber();
        }
      },
      subscribe: (callback) => {
        subscribers.add(callback);
        return () => {
          subscribers.delete(callback);
        };
      },
      getCheckpointState: () => {
        const search = new URLSearchParams(query).toString();
        return { path: `${path}${search ? `?${search}` : ''}` };
      },
    };

    const flushNavigation = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    const navigationError = new Error('readContext refused /tt/blocked');
    let shouldFailBlockedNavigation = true;
    const routerNavigationErrors: unknown[][] = [];
    const unhandledRejections: unknown[] = [];
    const originalError = console.error;
    const recordUnhandledRejection = (event: PromiseRejectionEvent) => {
      unhandledRejections.push(event.reason);
    };

    try {
      window.addEventListener('unhandledrejection', recordUnhandledRejection);
      console.error = (...args: unknown[]) => {
        if (
          typeof args[0] === 'string' &&
          args[0].startsWith('[Router] Navigation to ')
        ) {
          routerNavigationErrors.push(args);
          return;
        }
        originalError(...args);
      };

      let navigate: ((to: RouterHref) => void) | undefined;
      await act(async () => {
        const shell = await start({
          app,
          config: { message: 'native' },
          source,
          apiImplementations: {},
          mountPointId: 'navigation-failure-root',
          mountPath: '/tt',
          readContext: (_appName, codec) => {
            if (codec.name !== 'auth' || codec.scope !== 'session') {
              return undefined;
            }
            if (
              source.getPath() === '/tt/blocked' &&
              shouldFailBlockedNavigation
            ) {
              throw navigationError;
            }
            const validation = codec.schema.dataValidator({
              subject: 'signed-user',
            });
            if (!validation.success) {
              throw new Error('invalid navigation auth fixture context');
            }
            return {
              type: 'Ok',
              value: validation.data,
              decodeWarnings: [],
              warnings: [],
            };
          },
        });
        navigate = shell.navigate;
        await flushNavigation();
      });

      const root = document.getElementById('navigation-failure-root');
      expect(root?.textContent).toBe('home route');
      expect(source.getCheckpointState().path).toBe('/tt');
      const navigateClient = navigate;
      if (!navigateClient) {
        throw new Error('start did not return a client navigation function');
      }

      await act(async () => {
        navigateClient(brandRouterHref('/blocked'));
        await flushNavigation();
      });

      expect(sourceNavigations.slice(0, 2)).toEqual([
        { path: '/tt/blocked', replace: false },
        { path: '/tt', replace: true },
      ]);
      expect(routerNavigationErrors).toHaveLength(1);
      expect(routerNavigationErrors[0]?.[0]).toBe(
        '[Router] Navigation to "/tt/blocked" failed',
      );
      expect(routerNavigationErrors[0]?.[1]).toBe(navigationError);
      expect(source.getCheckpointState().path).toBe('/tt');
      expect(root?.textContent).toBe('home route');
      expect(unhandledRejections).toEqual([]);

      shouldFailBlockedNavigation = false;
      await act(async () => {
        navigateClient(brandRouterHref('/blocked'));
        await flushNavigation();
      });

      expect(sourceNavigations.at(-1)).toEqual({
        path: '/tt/blocked',
        replace: false,
      });
      expect(source.getCheckpointState().path).toBe('/tt/blocked');
      expect(root?.textContent).toBe('blocked route');
      expect(routerNavigationErrors).toHaveLength(1);
      expect(unhandledRejections).toEqual([]);
    } finally {
      console.error = originalError;
      window.removeEventListener(
        'unhandledrejection',
        recordUnhandledRejection,
      );
    }
  });
  test('older delayed navigation failure cannot roll back or suppress a newer navigation', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML =
      '<main><div id="concurrent-navigation-root"></div></main>';

    function ConcurrentRootPage(props: Record<string, unknown>) {
      const getOutlet = props.getOutlet as (
        name?: string,
      ) => React.ComponentType;
      const emptyOutlets = props.emptyOutlets as readonly string[];
      const MainOutlet = getOutlet('main');
      return (
        <main>
          {emptyOutlets.includes('main') ? (
            <span data-route="home">home route</span>
          ) : null}
          <MainOutlet />
        </main>
      );
    }

    function FastPage(): React.ReactNode {
      return <span data-route="fast">fast route</span>;
    }

    const loaderSchema = {
      response: (input: unknown) => okValidation(input as { route: string }),
      error: (input: unknown) => okValidation(input),
    };
    const delayedNavigationError = new Error('slow preload failed after fast');
    let markSlowPreloadStarted: (() => void) | undefined;
    const slowPreloadStarted = new Promise<void>((resolve) => {
      markSlowPreloadStarted = resolve;
    });
    let rejectSlowPreload: ((reason: unknown) => void) | undefined;
    const delayedSlowPreload = new Promise<never>((_resolve, reject) => {
      rejectSlowPreload = reject;
    });
    const navigationEvents: string[] = [];

    const routes = createAppRouteTree({})
      .page({ component: ConcurrentRootPage })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          slow: s.leaf('slow').page({
            component: strategy.lazy(async () => {
              navigationEvents.push('slow:preload:start');
              markSlowPreloadStarted?.();
              return await delayedSlowPreload;
            }),
          }),
          fast: s.leaf('fast').page<typeof loaderSchema>({
            component: FastPage,
            loader: {
              schema: loaderSchema,
              load: async () => {
                navigationEvents.push('fast:loader');
                return SerializableResult.toOk(
                  { route: 'fast' },
                  StatusCode.OK,
                );
              },
            },
          }),
        })),
      }));
    const app = createApp({
      appId: 'phase4-overlapping-navigation-failure',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });

    let path = '/tt';
    let query: Record<string, string> = {};
    const sourceNavigations: Array<{ path: string; replace: boolean }> = [];
    const subscribers = new Set<() => void>();
    const source: LocationSource = {
      getPath: () => path,
      getQuery: () => query,
      navigate: (nextPath, options = {}) => {
        const parsed = new URL(nextPath, 'https://example.com');
        path = parsed.pathname;
        query = Object.fromEntries(parsed.searchParams);
        const sourcePath = `${parsed.pathname}${parsed.search}`;
        sourceNavigations.push({
          path: sourcePath,
          replace: options.replace === true,
        });
        for (const subscriber of [...subscribers]) {
          subscriber();
        }
      },
      subscribe: (callback) => {
        subscribers.add(callback);
        return () => {
          subscribers.delete(callback);
        };
      },
      getCheckpointState: () => {
        const search = new URLSearchParams(query).toString();
        return { path: `${path}${search ? `?${search}` : ''}` };
      },
    };

    const flushNavigation = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };
    const routerNavigationErrors: unknown[][] = [];
    const unhandledRejections: unknown[] = [];
    const originalError = console.error;
    const recordUnhandledRejection = (event: PromiseRejectionEvent) => {
      unhandledRejections.push(event.reason);
    };

    try {
      window.addEventListener('unhandledrejection', recordUnhandledRejection);
      console.error = (...args: unknown[]) => {
        if (
          typeof args[0] === 'string' &&
          args[0].startsWith('[Router] Navigation to ')
        ) {
          routerNavigationErrors.push(args);
          return;
        }
        originalError(...args);
      };

      let navigate: ((to: RouterHref) => void) | undefined;
      await act(async () => {
        const shell = await start({
          app,
          config: { message: 'native' },
          source,
          apiImplementations: {},
          mountPointId: 'concurrent-navigation-root',
          mountPath: '/tt',
        });
        navigate = shell.navigate;
        await flushNavigation();
      });

      const root = document.getElementById('concurrent-navigation-root');
      expect(root?.textContent).toBe('home route');
      const navigateClient = navigate;
      if (!navigateClient) {
        throw new Error('start did not return a client navigation function');
      }

      await act(async () => {
        navigateClient(brandRouterHref('/slow?attempt=a'));
        await slowPreloadStarted;
        await flushNavigation();
      });
      expect(source.getCheckpointState().path).toBe('/tt/slow?attempt=a');
      expect(root?.textContent).toBe('home route');
      expect(navigationEvents).toEqual(['slow:preload:start']);
      expect(routerNavigationErrors).toEqual([]);

      await act(async () => {
        navigateClient(brandRouterHref('/fast?attempt=b'));
        await flushNavigation();
      });
      expect(sourceNavigations).toEqual([
        { path: '/tt/slow?attempt=a', replace: false },
        { path: '/tt/fast?attempt=b', replace: false },
      ]);
      expect(source.getCheckpointState().path).toBe('/tt/fast?attempt=b');
      expect(root?.textContent).toBe('fast route');
      expect(navigationEvents).toEqual(['slow:preload:start', 'fast:loader']);
      expect(routerNavigationErrors).toEqual([]);

      await act(async () => {
        if (!rejectSlowPreload) {
          throw new Error('slow preload did not start');
        }
        rejectSlowPreload(delayedNavigationError);
        await flushNavigation();
      });

      expect(routerNavigationErrors).toHaveLength(1);
      expect(routerNavigationErrors[0]?.[0]).toBe(
        '[Router] Navigation to "/tt/slow?attempt=a" failed',
      );
      expect(routerNavigationErrors[0]?.[1]).toBe(delayedNavigationError);
      expect(sourceNavigations).toEqual([
        { path: '/tt/slow?attempt=a', replace: false },
        { path: '/tt/fast?attempt=b', replace: false },
      ]);
      expect(source.getCheckpointState().path).toBe('/tt/fast?attempt=b');
      expect(root?.textContent).toBe('fast route');
      expect(navigationEvents).toEqual(['slow:preload:start', 'fast:loader']);
      expect(unhandledRejections).toEqual([]);
    } finally {
      console.error = originalError;
      window.removeEventListener(
        'unhandledrejection',
        recordUnhandledRejection,
      );
    }
  });
  test('renders a destination skeleton while a sync strategy component is unresolved', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<div id="sync-skeleton-root"></div>';

    function ShellPage(props: Record<string, unknown>): React.ReactNode {
      const getOutlet = props.getOutlet as (
        name?: string,
      ) => React.ComponentType;
      const MainOutlet = getOutlet('main');
      return (
        <main>
          <span data-route="source">source route</span>
          <MainOutlet />
        </main>
      );
    }
    function DestinationSkeleton(): React.ReactNode {
      return <span data-route="destination-skeleton">destination loading</span>;
    }
    function DestinationPage(): React.ReactNode {
      return <span data-route="destination">destination route</span>;
    }

    const component = deferred<StrategyComponentModule>();
    let markPreloadStarted: (() => void) | undefined;
    const preloadStarted = new Promise<void>((resolve) => {
      markPreloadStarted = resolve;
    });
    const destinationComponent = strategy.sync(async () => {
      markPreloadStarted?.();
      return component.promise;
    });
    const routes = createAppRouteTree({})
      .page({ component: ShellPage })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          destination: s.leaf('destination').page({
            component: destinationComponent,
            skeleton: DestinationSkeleton,
          }),
        })),
      }));
    const app = createApp({
      appId: 'router-phase1-sync-skeleton',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });

    const source = createSynchronousSource('/tt');
    let navigate!: (to: RouterHref) => void;
    await act(async () => {
      navigate = (
        await start({
          app,
          config: { message: 'native' },
          source,
          apiImplementations: {},
          mountPointId: 'sync-skeleton-root',
          mountPath: '/tt',
        })
      ).navigate;
    });

    const root = document.getElementById('sync-skeleton-root');
    expect(root?.querySelector('[data-route="source"]')).not.toBeNull();

    await act(async () => {
      navigate(brandRouterHref('/destination'));
      await preloadStarted;
      await flushRouter();
    });
    expect(
      root?.querySelector('[data-route="destination-skeleton"]'),
    ).not.toBeNull();
    expect(root?.querySelector('[data-route="destination"]')).toBeNull();

    await act(async () => {
      component.resolve({ default: DestinationPage });
      await flushRouter();
    });
    expect(root?.querySelector('[data-route="destination"]')).not.toBeNull();
    expect(
      root?.querySelector('[data-route="destination-skeleton"]'),
    ).toBeNull();
  });
  test('commits a declared placeholder before a delayed loader and then commits the target', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<div id="placeholder-root"></div>';

    function ShellPage(props: Record<string, unknown>): React.ReactNode {
      const getOutlet = props.getOutlet as (
        name?: string,
      ) => React.ComponentType;
      const MainOutlet = getOutlet('main');
      return (
        <main>
          <span data-route="home">home route</span>
          <MainOutlet />
        </main>
      );
    }
    function TargetPage(props: Record<string, unknown>): React.ReactNode {
      const result = props.loaderData as { type?: string };
      return (
        <span data-route={result.type === 'Err' ? 'target-error' : 'target'}>
          {result.type === 'Err' ? 'target loader error' : 'target route'}
        </span>
      );
    }
    function TargetPlaceholder(): React.ReactNode {
      return <span data-route="target-placeholder">target loading</span>;
    }

    const loaderSchema = {
      response: (input: unknown) => okValidation(input as { loaded: true }),
      error: (input: unknown) => okValidation(input),
    };
    let resolveLoader: ((value: { loaded: true }) => void) | undefined;
    const delayedLoader = new Promise<{ loaded: true }>((resolve) => {
      resolveLoader = resolve;
    });
    let rejectLoader: ((reason: unknown) => void) | undefined;
    const rejectedLoader = new Promise<never>((_, reject) => {
      rejectLoader = reject;
    });
    let loadCount = 0;
    const load = async () =>
      SerializableResult.toOk(
        await (loadCount++ === 0 ? delayedLoader : rejectedLoader),
        StatusCode.OK,
      );
    const routes = createAppRouteTree({})
      .page({ component: ShellPage })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          target: s.leaf('target').page<typeof loaderSchema>({
            component: TargetPage,
            skeleton: TargetPlaceholder,
            loader: { schema: loaderSchema, load },
          }),
          retry: s.leaf('retry').page<typeof loaderSchema>({
            component: TargetPage,
            skeleton: TargetPlaceholder,
            loader: { schema: loaderSchema, load },
          }),
        })),
      }));
    const app = createApp({
      appId: 'router-phase1-placeholder',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });

    const source = createSynchronousSource('/tt');
    let navigate: ((to: RouterHref) => void) | undefined;
    await act(async () => {
      const shell = await start({
        app,
        config: { message: 'native' },
        source,
        apiImplementations: {},
        mountPointId: 'placeholder-root',
        mountPath: '/tt',
      });
      navigate = shell.navigate;
    });

    const root = document.getElementById('placeholder-root');
    expect(root?.textContent).toContain('home route');
    if (!navigate) throw new Error('missing client navigation');
    await act(async () => {
      navigate?.(brandRouterHref('/target'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(root?.textContent).toContain('target loading');
    expect(root?.textContent).not.toContain('target route');

    await act(async () => {
      resolveLoader?.({ loaded: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(root?.textContent).toContain('target route');
    expect(root?.textContent).not.toContain('target loading');

    await act(async () => {
      navigate?.(brandRouterHref('/retry'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(root?.textContent).toContain('target loading');
    await act(async () => {
      rejectLoader?.(new Error('loader rejected'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(source.getCheckpointState().path).toBe('/tt/retry');
    expect(root?.textContent).toContain('target loader error');
    expect(root?.textContent).not.toContain('target route');
  });

  test('retains the committed root when an incoming branch has no renderable placeholder', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<div id="retain-root"></div>';

    function ShellPage(props: Record<string, unknown>): React.ReactNode {
      const getOutlet = props.getOutlet as (
        name?: string,
      ) => React.ComponentType;
      const MainOutlet = getOutlet('main');
      return (
        <main>
          <span data-route="home">home route</span>
          <MainOutlet />
        </main>
      );
    }
    function UncoveredPage(): React.ReactNode {
      return <span data-route="uncovered">uncovered route</span>;
    }
    const loaderSchema = {
      response: (input: unknown) => okValidation(input as { loaded: true }),
      error: (input: unknown) => okValidation(input),
    };
    const delayedLoader = deferred<{ loaded: true }>();
    const routes = createAppRouteTree({})
      .page({ component: ShellPage })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          uncovered: s.leaf('uncovered').page<typeof loaderSchema>({
            component: UncoveredPage,
            loader: {
              schema: loaderSchema,
              load: async () =>
                SerializableResult.toOk(
                  await delayedLoader.promise,
                  StatusCode.OK,
                ),
            },
          }),
        })),
      }));
    const app = createApp({
      appId: 'router-phase1-retain',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });

    const source = createSynchronousSource('/tt');
    let navigate: ((to: RouterHref) => void) | undefined;
    await act(async () => {
      const shell = await start({
        app,
        config: { message: 'native' },
        source,
        apiImplementations: {},
        mountPointId: 'retain-root',
        mountPath: '/tt',
      });
      navigate = shell.navigate;
    });
    const root = document.getElementById('retain-root');
    expect(root?.textContent).toContain('home route');
    if (!navigate) throw new Error('missing client navigation');
    await act(async () => {
      navigate?.(brandRouterHref('/uncovered'));
      await flushRouter();
    });
    expect(root?.textContent).toContain('home route');
    expect(root?.textContent).not.toContain('uncovered route');
    await act(async () => {
      delayedLoader.resolve({ loaded: true });
      await flushRouter();
    });
    expect(root?.textContent).toContain('uncovered route');
  });
  test('keeps unchanged ancestors and their loader data for a depth-two descendant placeholder', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt/parent/old' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<div id="nested-root"></div>';
    const loaderSchema = {
      response: (input: unknown) => okValidation(input as { label: string }),
      error: (input: unknown) => okValidation(input),
    };
    const querySchema = {
      view: (input: unknown): IValidation<string> =>
        typeof input === 'string'
          ? okValidation(input)
          : { success: false, data: input, errors: [] },
    };
    const parentLoader = async () =>
      SerializableResult.toOk({ label: 'parent-committed' }, StatusCode.OK);
    const childGate = deferred<{ label: string }>();
    function Root(props: Record<string, unknown>) {
      const Main = (props.getOutlet as (name?: string) => React.ComponentType)(
        'main',
      );
      return (
        <section data-root="committed">
          <Main />
        </section>
      );
    }
    function Parent(props: Record<string, unknown>) {
      const Detail = (
        props.getOutlet as (
          name?: string,
        ) => React.FC<{ capabilities?: unknown }>
      )('detail');
      return (
        <article data-parent={JSON.stringify(props.loaderData)}>
          <Detail />
        </article>
      );
    }
    const Old = () => <span data-page="old">old</span>;
    const New = () => <span data-page="new">new</span>;
    const Loading = () => <span data-page="loading">loading</span>;
    const routes = createAppRouteTree({})
      .page({ component: Root })
      .outlets((o) => ({
        main: o.outlet('main', { querySchema }).segments((s) => ({
          parent: s
            .segment('parent')
            .page<typeof loaderSchema>({
              component: Parent,
              loader: { schema: loaderSchema, load: parentLoader },
            })
            .outlets((p) => ({
              detail: p.outlet('detail').segments((d) => ({
                old: d.leaf('old').page({ component: Old }),
                new: d.leaf('new').page<typeof loaderSchema>({
                  component: New,
                  skeleton: Loading,
                  loader: {
                    schema: loaderSchema,
                    load: async () =>
                      SerializableResult.toOk(
                        await childGate.promise,
                        StatusCode.OK,
                      ),
                  },
                }),
              })),
            })),
        })),
      }));
    const app = createApp({
      appId: 'router-phase1-nested-depth',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });
    const source = createSynchronousSource('/tt');
    let navigate!: (to: RouterHref) => void;
    await act(async () => {
      navigate = (
        await start({
          app,
          config: { message: 'native' },
          source,
          apiImplementations: {},
          mountPointId: 'nested-root',
          mountPath: '/tt',
        })
      ).navigate;
    });
    const root = document.getElementById('nested-root');
    expect(root?.querySelector('[data-root]')).not.toBeNull();
    await act(async () => {
      navigate(brandRouterHref('/parent/old'));
      await flushRouter();
    });
    expect(root?.querySelector('[data-parent]')).not.toBeNull();
    expect(
      root?.querySelector('[data-parent]')?.getAttribute('data-parent'),
    ).toContain('parent-committed');
    await act(async () => {
      navigate(brandRouterHref('/parent/new'));
      await flushRouter();
    });
    expect(root?.querySelector('[data-root]')).not.toBeNull();
    expect(root?.querySelector('[data-parent]')).not.toBeNull();
    expect(
      root?.querySelector('[data-parent] [data-page="loading"]'),
    ).not.toBeNull();
    expect(root?.querySelector('[data-page="old"]')).toBeNull();
    expect(root?.querySelector('[data-page="new"]')).toBeNull();
    expect(
      root?.querySelector('[data-parent]')?.getAttribute('data-parent'),
    ).toContain('parent-committed');
    await act(async () => {
      childGate.resolve({ label: 'new' });
      await flushRouter();
    });
    expect(root?.querySelector('[data-page="new"]')).not.toBeNull();
  });
  test('transitions between a concrete routine library and its replacement create page in both directions', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt/routines' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<div id="routine-transition-root"></div>';

    const Library = () => (
      <span data-routine-page="library">routine library</span>
    );
    const CreateRoutine = () => (
      <span data-routine-page="create">create routine</span>
    );
    const Root = (props: Record<string, unknown>) => {
      const Main = (props.getOutlet as (name?: string) => React.ComponentType)(
        'main',
      );
      return (
        <main>
          <Main />
        </main>
      );
    };
    const routes = createAppRouteTree({})
      .page({ component: Root })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          routines: s
            .segment('routines')
            .page({ component: Library })
            .outlets((routineOutlets) => ({
              [PARENT]: routineOutlets.replacement((routineSegments) => ({
                create: routineSegments
                  .leaf('create')
                  .page({ component: CreateRoutine }),
              })),
            })),
        })),
      }));
    const app = createApp({
      appId: 'router-branch-renderer-routine-transition',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });

    let navigate!: (to: RouterHref) => void;
    await act(async () => {
      navigate = (
        await start({
          app,
          config: { message: 'native' },
          source: createSynchronousSource('/tt/routines'),
          apiImplementations: {},
          mountPointId: 'routine-transition-root',
          mountPath: '/tt',
        })
      ).navigate;
    });

    const root = document.getElementById('routine-transition-root');
    expect(root?.querySelector('[data-routine-page="library"]')).not.toBeNull();

    await act(async () => {
      navigate(brandRouterHref('/routines/create'));
      await flushRouter();
    });
    expect(root?.querySelector('[data-routine-page="create"]')).not.toBeNull();
    expect(root?.querySelector('[data-routine-page="library"]')).toBeNull();

    await act(async () => {
      navigate(brandRouterHref('/routines'));
      await flushRouter();
    });
    expect(root?.querySelector('[data-routine-page="library"]')).not.toBeNull();
    expect(root?.querySelector('[data-routine-page="create"]')).toBeNull();
  });
  test('renders a replacement skeleton in one parallel outlet while retaining the other outlet', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt/parent/old' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<div id="parallel-root"></div>';
    const loaderSchema = {
      response: (input: unknown) => okValidation(input as { value: string }),
      error: (input: unknown) => okValidation(input),
    };
    const gate = deferred<{ value: string }>();
    function Root(props: Record<string, unknown>) {
      const getOutlet = props.getOutlet as (
        name?: string,
      ) => React.ComponentType;
      const Main = getOutlet('main');
      const Aside = getOutlet('aside');
      return (
        <main>
          <Main />
          <Aside />
        </main>
      );
    }
    function Parent(props: Record<string, unknown>) {
      const Detail = (
        props.getOutlet as (name?: string) => React.ComponentType
      )('detail');
      return (
        <section>
          <div data-unchanged>
            <Detail />
          </div>
        </section>
      );
    }
    const Keep = () => <span data-parallel="keep">keep</span>;
    const Old = () => <span data-parallel="old">old</span>;
    const New = () => <span data-parallel="new">new</span>;
    const Loading = () => <span data-parallel="loading">loading</span>;
    const routes = createAppRouteTree({})
      .page({ component: Root })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          parent: s
            .segment('parent')
            .page({ component: Parent })
            .outlets((p) => ({
              detail: p.outlet('detail').segments((d) => ({
                old: d.leaf('old').page({ component: Old }),
                new: d.leaf('new').page<typeof loaderSchema>({
                  component: New,
                  skeleton: Loading,
                  loader: {
                    schema: loaderSchema,
                    load: async () =>
                      SerializableResult.toOk(
                        await gate.promise,
                        StatusCode.OK,
                      ),
                  },
                }),
              })),
            })),
        })),
        aside: o.outlet('aside').segments((s) => ({
          parent: s.leaf('parent').page({ component: Keep }),
        })),
      }));
    const app = createApp({
      appId: 'router-phase1-parallel',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });
    const source = createSynchronousSource('/tt/parent/old');
    let navigate!: (to: RouterHref) => void;
    await act(async () => {
      navigate = (
        await start({
          app,
          config: { message: 'native' },
          source,
          apiImplementations: {},
          mountPointId: 'parallel-root',
          mountPath: '/tt',
        })
      ).navigate;
    });
    const root = document.getElementById('parallel-root');
    expect(root?.querySelector('[data-parallel="keep"]')).not.toBeNull();
    await act(async () => {
      navigate(brandRouterHref('/parent/new'));
      await flushRouter();
    });
    expect(root?.querySelector('[data-parallel="loading"]')).not.toBeNull();
    expect(root?.querySelector('[data-parallel="keep"]')).not.toBeNull();
    expect(root?.querySelector('[data-parallel="old"]')).toBeNull();
    await act(async () => {
      gate.resolve({ value: 'new' });
      await flushRouter();
    });
    expect(root?.querySelector('[data-parallel="new"]')).not.toBeNull();
  });
  test('retains the committed root when a nested committed outlet is removed', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt/parent/old' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<div id="removed-root"></div>';
    const gate = deferred<{ ok: true }>();
    const schemaForLoader = {
      response: (input: unknown) => okValidation(input as { ok: true }),
      error: (input: unknown) => okValidation(input),
    };
    function Root(props: Record<string, unknown>) {
      const Main = (props.getOutlet as (name?: string) => React.ComponentType)(
        'main',
      );
      return (
        <main data-removed-root>
          <Main />
        </main>
      );
    }
    function Parent(props: Record<string, unknown>) {
      const getOutlet = props.getOutlet as (
        name?: string,
      ) => React.FC<{ capabilities?: unknown }>;
      const Detail = getOutlet('detail');
      const Extra = getOutlet('extra');
      return (
        <section data-parent="old">
          <Detail />
          <div>
            <Extra />
          </div>
        </section>
      );
    }
    const NewSkeleton = () => <span data-new-skeleton>new loading</span>;
    const routes = createAppRouteTree({})
      .page({ component: Root })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          parent: s
            .segment('parent')
            .page({ component: Parent })
            .outlets((p) => ({
              detail: p.outlet('detail').segments((d) => ({
                old: d
                  .leaf('old')
                  .page({ component: () => <span data-old>old</span> }),
                new: d.leaf('new').page<typeof schemaForLoader>({
                  component: () => <span data-new>new</span>,
                  skeleton: NewSkeleton,
                  loader: {
                    schema: schemaForLoader,
                    load: async () =>
                      SerializableResult.toOk(
                        await gate.promise,
                        StatusCode.OK,
                      ),
                  },
                }),
              })),
              extra: p.outlet('extra').segments((d) => ({
                old: d
                  .leaf('old')
                  .page({ component: () => <span data-extra>two</span> }),
              })),
            })),
        })),
      }));
    const app = createApp({
      appId: 'router-phase1-removed-nested',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });
    const source = createSynchronousSource('/tt/parent/old');
    let navigate!: (to: RouterHref) => void;
    await act(async () => {
      navigate = (
        await start({
          app,
          config: { message: 'native' },
          source,
          apiImplementations: {},
          mountPointId: 'removed-root',
          mountPath: '/tt',
        })
      ).navigate;
    });
    const root = document.getElementById('removed-root');
    expect(root?.querySelector('[data-extra]')).not.toBeNull();
    await act(async () => {
      navigate(brandRouterHref('/parent/new'));
      await flushRouter();
    });
    expect(root?.querySelector('[data-removed-root]')).not.toBeNull();
    expect(root?.querySelector('[data-parent="old"]')).not.toBeNull();
    expect(root?.querySelector('[data-old]')).not.toBeNull();
    expect(root?.querySelector('[data-extra]')).not.toBeNull();
    expect(root?.querySelector('[data-new-skeleton]')).toBeNull();
    await act(async () => {
      gate.resolve({ ok: true });
      await flushRouter();
    });
    expect(root?.querySelector('[data-new]')).not.toBeNull();
    expect(root?.querySelector('[data-extra]')).toBeNull();
  });
  test('does not render a superseded navigation when its successful preload resolves late', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/tt' });
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/tt">';
    document.body.innerHTML = '<div id="late-success-root"></div>';
    const slow = deferred<StrategyComponentModule>();
    const events: string[] = [];
    const Root = (props: Record<string, unknown>) => {
      const Main = (props.getOutlet as (name?: string) => React.ComponentType)(
        'main',
      );
      return (
        <main>
          <span data-late="home">home</span>
          <Main />
        </main>
      );
    };
    const Slow = () => <span data-late="slow">slow</span>;
    const Fast = () => <span data-late="fast">fast</span>;
    const routes = createAppRouteTree({})
      .page({ component: Root })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          slow: s.leaf('slow').page({
            component: strategy.lazy(async () => {
              events.push('slow:start');
              return slow.promise;
            }),
          }),
          fast: s.leaf('fast').page({ component: Fast }),
        })),
      }));
    const app = createApp({
      appId: 'router-phase1-late-success',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });
    const source = createSynchronousSource('/tt');
    let navigate!: (to: RouterHref) => void;
    await act(async () => {
      navigate = (
        await start({
          app,
          config: { message: 'native' },
          source,
          apiImplementations: {},
          mountPointId: 'late-success-root',
          mountPath: '/tt',
        })
      ).navigate;
    });
    const root = document.getElementById('late-success-root');
    await act(async () => {
      navigate(brandRouterHref('/slow'));
      await flushRouter();
    });
    await act(async () => {
      navigate(brandRouterHref('/fast'));
      await flushRouter();
    });
    expect(root?.querySelector('[data-late="fast"]')).not.toBeNull();
    expect(root?.querySelector('[data-late="slow"]')).toBeNull();
    await act(async () => {
      slow.resolve({ default: Slow });
      await flushRouter();
    });
    expect(root?.querySelector('[data-late="fast"]')).not.toBeNull();
    expect(root?.querySelector('[data-late="slow"]')).toBeNull();
    expect(events).toEqual(['slow:start']);
  });
});

describe('direct SSR native API context creation', () => {
  test('created native server context reaches final codec state and loader flat result', async () => {
    type AuthContext = { subject: string };
    type DeviceContext = { deviceId: string };
    type RunContext = { requestId: string };
    function validateAuthContext(input: unknown): IValidation<AuthContext> {
      if (
        input &&
        typeof input === 'object' &&
        'subject' in input &&
        typeof input.subject === 'string'
      ) {
        return okValidation({ subject: input.subject });
      }
      return errValidation<AuthContext>(input);
    }

    function validateDeviceContext(input: unknown): IValidation<DeviceContext> {
      if (
        input &&
        typeof input === 'object' &&
        'deviceId' in input &&
        typeof input.deviceId === 'string'
      ) {
        return okValidation({ deviceId: input.deviceId });
      }
      return errValidation<DeviceContext>(input);
    }

    const authCodec = createContextCodec({
      name: 'auth',
      scope: 'session',
      secure: 'signed',
      signing: {
        classify: (data) => ({ kind: 'principal', value: data }) as const,
        subject: (credential) => credential.value.subject,
        lifetimeSeconds: (_credential, runtime) =>
          runtime.principalValiditySeconds,
        envelope: (credential) => ({
          contextType: 'AUTH',
          session: credential.value.subject,
        }),
      },
      defaultValue: { subject: 'visitor' },
      schema: defineContextSchema<AuthContext>({
        dataValidator: validateAuthContext,
      }),
    });
    const deviceCodec = createContextCodec({
      name: 'device',
      scope: 'device',
      defaultValue: { deviceId: 'anonymous-device' },
      schema: defineContextSchema<DeviceContext>({
        dataValidator: validateDeviceContext,
      }),
    });
    const createdContext = {
      auth: { subject: 'route-user' },
      device: { deviceId: 'route-device' },
    };
    const routeResponse = SerializableResult.toOk(
      { subject: 'route-user', observedRun: 'ssr-run' },
      StatusCode.OK,
    );
    const createdResponse = {
      ...routeResponse,
      ctx: createdContext,
    };
    const createsAuthRoute = createAPIRoute({
      name: 'CreatesSsrAuth',
      method: HttpMethod.POST,
      path: '/api/ssr/creates-auth',
      schema: defineRouteSchema<
        Record<string, never>,
        Record<string, never>,
        undefined,
        typeof routeResponse
      >({
        pathParams: () => okValidation({}),
        pathQuery: () => okValidation({}),
        body: () => okValidation(undefined),
        response: () => okValidation(routeResponse),
      }),
      createsContextCodec: { auth: authCodec, device: deviceCodec },
    });
    const loaderObservations: unknown[] = [];
    const loaderSchema = {
      response: (input: unknown) => okValidation(input),
      error: (input: unknown) => okValidation(input),
    };
    const routes = createAppRouteTree({
      auth: authCodec,
      device: deviceCodec,
    })
      .api({ createAuth: createsAuthRoute })
      .page<typeof loaderSchema>({
        component: RootPage,
        loader: {
          schema: loaderSchema,
          load: async (api, { ctx }) => {
            const result = await api.createAuth.execute(
              {
                pathParams: {},
                pathQuery: {},
                body: undefined,
                files: undefined,
              },
              ctx,
            );
            loaderObservations.push(result);
            if (result.type !== 'Ok') {
              return SerializableResult.toErr(result.error, result.statusCode);
            }
            return SerializableResult.toOk(
              {
                resultType: result.type,
                subject: result.value.subject,
                observedRun: result.value.observedRun,
                ctx: (result as typeof createdResponse).ctx,
              },
              StatusCode.OK,
            );
          },
        },
      })
      .outlets(() => ({}));
    const app = createApp({
      appId: 'phase-n1-ssr-created-context',
      schema,
      routes,
      defaultConfig: { message: 'default' },
    });

    const ssrResult = await runServerSideRender(
      {
        preparedApp: prepare(app, { config: { message: 'ssr' } }),
        mountPath: '/tt',
        source: createSegmentSource('https://example.com/tt'),
        apiImplementations: {
          createAuth: {
            route: createsAuthRoute,
            execute: async (_args, ctx) => {
              expect(ctx.run).toEqual({ requestId: 'ssr-run' });
              return createdResponse;
            },
          },
        },
        createApiRunContext: (): RunContext => ({ requestId: 'ssr-run' }),
        mountPointId: 'ssr-root',
        hydration: 'static',
        sessionContext: { auth: { subject: 'initial-user' } },
        deviceContext: { device: { deviceId: 'initial-device' } },
      },
      ({ finalCodecContext }) => (
        // eslint-disable-next-line jsx-a11y/lang -- minimal SSR document fixture
        <html>
          <head />
          <body>
            <div id="ssr-root" />
            <span data-session-auth={finalCodecContext.session.auth?.subject} />
            <span data-device-id={finalCodecContext.device.device?.deviceId} />
          </body>
        </html>
      ),
    );

    expect(ssrResult.finalCodecContext.session.auth).toEqual({
      subject: 'route-user',
    });
    expect(ssrResult.finalCodecContext.device.device).toEqual({
      deviceId: 'route-device',
    });
    expect(loaderObservations).toEqual([
      expect.objectContaining({
        type: 'Ok',
        value: expect.objectContaining({
          subject: 'route-user',
          observedRun: 'ssr-run',
        }),
        ctx: expect.objectContaining({
          auth: { subject: 'route-user' },
          device: { deviceId: 'route-device' },
        }),
      }),
    ]);
    expect(ssrResult.initialLoaderData).toEqual(
      expect.objectContaining({
        '': expect.objectContaining({
          type: 'Ok',
          value: expect.objectContaining({
            resultType: 'Ok',
            subject: 'route-user',
            observedRun: 'ssr-run',
            ctx: expect.objectContaining({
              auth: { subject: 'route-user' },
              device: { deviceId: 'route-device' },
            }),
          }),
        }),
      }),
    );
    expect(ssrResult.html).toContain('data-session-auth="route-user"');
    expect(ssrResult.html).toContain('data-device-id="route-device"');
  });
});
