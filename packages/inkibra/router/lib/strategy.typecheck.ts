/**
 * Presentation identity: a strategy reference carries whatever its host
 * renders. The web's React components are the default, unchanged; another
 * host names its presentation type explicitly, and route trees accept it.
 */
import type { ComponentType } from 'react';
import { createAppRouteTree } from './app-routes';
import {
  type StrategyPresentationModule,
  strategy,
  type SyncComponentRef,
} from './strategy';

type Expect<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

declare const reactPage: () => Promise<{
  default: (props: { id: string }) => null;
}>;

// The web default: route props are erased, nothing is inferred from the module.
const webRef = strategy.sync(reactPage);
export type WebRefIsErased = Expect<
  Equal<typeof webRef, SyncComponentRef<ComponentType<never>>>
>;

// Another host's presentation, named explicitly.
type HostScreen = { readonly render: (props: { title: string }) => unknown };
declare const hostScreen: HostScreen;
const hostRef = strategy
  .for<HostScreen>()
  .sync(async () => ({ default: hostScreen }));
export type HostRefCarriesItsPresentation = Expect<
  Equal<typeof hostRef, SyncComponentRef<HostScreen>>
>;
export type HostModule = Expect<
  Equal<
    Awaited<ReturnType<(typeof hostRef)['importFn']>>,
    StrategyPresentationModule<HostScreen>
  >
>;

// A route tree accepts either presentation for its pages.
export const hostTree = createAppRouteTree({}).page({ component: hostRef });
export const webTree = createAppRouteTree({}).page({ component: webRef });

// @ts-expect-error A host presentation must match the module it loads.
strategy.for<HostScreen>().sync(reactPage);
