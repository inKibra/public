/**
 * The router NSH binding's test app: the router's stack (`createTestApp`,
 * from the bun-built logic bundle) drawn by `RouterStack`, its pages the
 * modules in `pages/`. The first path comes from Storage (`path`), as tests
 * set it.
 */
import { mount, signal, Storage, View } from 'nsh';
import { type NshPageModule, RouterStack } from '../index';
import { createTestApp, type PageKey, pageKeyOf } from './logic.bundle.js';
import * as broken from './pages/broken';
import * as child from './pages/child';
import * as home from './pages/home';
import * as item from './pages/item';
import * as parent from './pages/parent';
import * as shell from './pages/shell';

const modules: Record<PageKey, NshPageModule> = {
  shell,
  home,
  item,
  parent,
  child,
  broken,
};

const app = signal<ReturnType<typeof createTestApp> | undefined>(undefined);
void Storage.getItem('path').then((path) =>
  app.set(
    createTestApp({
      path: path ?? '/home',
      hasSkeleton: (page) => modules[page].skeleton !== undefined,
    }),
  ),
);

mount(() => (
  <View style={{ flex: 1 }}>
    {() => {
      const running = app();
      return running ? (
        <RouterStack
          app={running}
          testID="router-stack"
          resolvePage={(component) => {
            const key = pageKeyOf(component);
            return key ? modules[key] : undefined;
          }}
        />
      ) : (
        <View />
      );
    }}
  </View>
));
