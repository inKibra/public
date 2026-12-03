import type { ComponentType } from 'react';
import { createAppRouteTree, type RoutePageProps } from './app-routes';
import {
  type CapabilityImplementation,
  type CapabilitySlot,
  createCapabilityDefinition,
  requireCapability,
} from './capability';
import {
  useCapabilityCallback,
  useCapabilityValue,
  useLayoutCapabilityValue,
} from './capability-react';

const showToast = createCapabilityDefinition<{ message: string }, void>(
  'showToast',
);
const openUrl = createCapabilityDefinition<{ url: string }, Promise<boolean>>(
  'openUrl',
);
const Noop = (() => null) as ComponentType<Record<string, unknown>>;

const tree = createAppRouteTree({})
  .page({ component: Noop })
  .outlets((o) => ({
    main: o
      .outlet('main', { providesCapabilities: { showToast, openUrl } })
      .segments((s) => ({
        child: s.leaf('child').page({ component: Noop }),
      })),
  }));

type ChildProps = RoutePageProps<typeof tree.$pages.main.child>;

declare const props: ChildProps;

const toastSlot: CapabilitySlot<{ message: string }, void> =
  props.capabilities.showToast;
void toastSlot;
const openUrlSlot: CapabilitySlot<{ url: string }, Promise<boolean>> = props
  .capabilities.openUrl;
void openUrlSlot;

// @ts-expect-error capability slots are not directly callable implementations
props.capabilities.showToast({ message: 'hello' });

// @ts-expect-error capability slots are not assignable to implementations
const directImplementation: CapabilityImplementation<
  { message: string },
  void
> = props.capabilities.showToast;
void directImplementation;

const implementation = requireCapability(props.capabilities.showToast);
void implementation({ message: 'hello' });

const openImplementation = requireCapability(props.capabilities.openUrl);
const result = openImplementation({ url: 'https://example.com' });
void result;

const callback = useCapabilityCallback(props.capabilities.showToast);
callback?.({ message: 'hello' });
// @ts-expect-error callback params stay typed
callback?.({ wrong: 'shape' });

const openCallback = useCapabilityCallback(props.capabilities.openUrl);
const callbackResult = openCallback?.({ url: 'https://example.com' });
void callbackResult satisfies Promise<boolean> | undefined;

const value = useCapabilityValue(
  openUrlSlot,
  { url: 'https://example.com' },
  false,
);
void (value satisfies boolean);

const layoutValue = useLayoutCapabilityValue(
  toastSlot,
  { message: 'hello' },
  'fallback',
);
void (layoutValue satisfies void | 'fallback');

// @ts-expect-error hook params stay typed
useCapabilityValue(openUrlSlot, { message: 'hello' }, false);
