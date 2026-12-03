/**
 * Capability System: React bindings.
 *
 * Hooks that resolve capability slots inside React components, the
 * linter-friendly implementation hook factory, and CapabilityBoundary. The
 * renderer-neutral model (definitions, slots, requireCapability) is in
 * capability.ts.
 */

import type React from 'react';
import {
  type DependencyList,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  CAPABILITY_SLOT_IMPLEMENTATION,
  type CapabilityAvailability,
  type CapabilityDefinition,
  type CapabilityImplementation,
  type CapabilitySlot,
  requireCapability,
} from './capability';

type CapabilityValueState<TValue> = {
  readonly value: TValue;
};

type EffectHook = (
  effect: () => void | (() => void),
  deps: DependencyList,
) => void;

function useCapabilityValueWithEffect<TParams, TReturn, TFallback>(
  effectHook: EffectHook,
  slot: CapabilitySlot<TParams, TReturn>,
  params: TParams,
  fallback: TFallback,
  deps: DependencyList,
): Awaited<TReturn> | TFallback {
  const currentDeps = [slot, ...deps];
  // Stale-while-revalidate: keep returning the last resolved value while a
  // changed slot identity (or params) re-resolves in the effect below.
  // Slot identities churn whenever a layout re-render re-registers
  // capabilities (BranchRenderer rebuilds every slot object); snapping to
  // `fallback` for the in-between render made every consumer flash its
  // fallback state — fatal where the fallback drives an early return that
  // unmounts live subtrees (observed: a training session destroyed by a
  // one-render platform flap). Genuine unavailability still lands: the
  // effect resolves a missing implementation to `fallback`.
  const [resolved, setResolved] = useState<
    CapabilityValueState<Awaited<TReturn> | TFallback>
  >(() => ({ value: fallback }));
  const runIdRef = useRef(0);
  const currentValue = resolved.value;

  effectHook(() => {
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    let cancelled = false;
    const implementation = slot[CAPABILITY_SLOT_IMPLEMENTATION];

    // Commit only when the resolved value changes. State is wrapped in
    // `{ value }` (so function values are stored, not run as updaters), which
    // defeats React's own Object.is bail-out; restore it here. Without it a
    // slot whose identity changes on every consumer render loops: each
    // re-resolve of an equal value schedules another render, which throws
    // React error #185 on the synchronous paths below.
    const setResolvedValue = (value: Awaited<TReturn> | TFallback) => {
      if (cancelled || runIdRef.current !== runId) return;
      setResolved((current) =>
        Object.is(current.value, value) ? current : { value },
      );
    };

    if (!implementation) {
      setResolvedValue(fallback);
      return () => {
        cancelled = true;
      };
    }

    try {
      void Promise.resolve(implementation(params)).then(
        (value) => setResolvedValue(value),
        () => {
          setResolvedValue(fallback);
        },
      );
    } catch {
      setResolvedValue(fallback);
    }

    return () => {
      cancelled = true;
    };
  }, currentDeps);

  return currentValue;
}

export function useCapabilityCallback<TParams, TReturn>(
  slot: CapabilitySlot<TParams, TReturn>,
): CapabilityImplementation<TParams, TReturn> | null {
  const callback = useCallback(
    (params: TParams) => requireCapability(slot)(params),
    [slot],
  );
  return slot.available ? callback : null;
}

export function useCapabilityValue<TParams, TReturn, TFallback>(
  slot: CapabilitySlot<TParams, TReturn>,
  params: TParams,
  fallback: TFallback,
  deps: DependencyList = [params],
): Awaited<TReturn> | TFallback {
  return useCapabilityValueWithEffect(useEffect, slot, params, fallback, deps);
}

export function useLayoutCapabilityValue<TParams, TReturn, TFallback>(
  slot: CapabilitySlot<TParams, TReturn>,
  params: TParams,
  fallback: TFallback,
  deps: DependencyList = [params],
): Awaited<TReturn> | TFallback {
  return useCapabilityValueWithEffect(
    useLayoutEffect,
    slot,
    params,
    fallback,
    deps,
  );
}

export type CapabilityBoundaryProps = {
  readonly capability?: CapabilityAvailability;
  readonly capabilities?: readonly CapabilityAvailability[];
  readonly fallback: React.ReactNode;
  readonly children: React.ReactNode;
};

export function CapabilityBoundary({
  capability,
  capabilities,
  fallback,
  children,
}: CapabilityBoundaryProps): React.ReactNode {
  const slots = capabilities ?? (capability ? [capability] : []);
  for (const slot of slots) {
    if (!slot.available) return fallback;
  }
  return children;
}

/**
 * Hook type returned by createCapabilityImplementation
 */
export type UseCapabilityImplementation<TParams, TReturn> = (
  impl: (params: TParams) => TReturn | Promise<TReturn>,
  deps: DependencyList,
) => CapabilityImplementation<TParams, TReturn>;

// ============================================================================
// createCapabilityImplementation
// ============================================================================

/**
 * Creates a hook for implementing a capability.
 *
 * The returned hook accepts an implementation function and a deps array,
 * making it linter-friendly (exhaustive-deps rule works).
 *
 * @example
 * ```typescript
 * // Create the hook from a definition
 * const useGetCurrentUserImpl = createCapabilityImplementation(getCurrentUser);
 *
 * // Use in component
 * function DashboardLayout() {
 *   const user = useAuth();
 *
 *   // Linter checks deps array!
 *   const getCurrentUserImpl = useGetCurrentUserImpl(() => user, [user]);
 *
 *   const Outlet = getOutlet('main', {
 *     capabilities: { getCurrentUser: getCurrentUserImpl },
 *   });
 * }
 * ```
 */
export function createCapabilityImplementation<TParams, TReturn>(
  _definition: CapabilityDefinition<TParams, TReturn>,
): UseCapabilityImplementation<TParams, TReturn> {
  return function useCapabilityImplementation(
    impl: (params: TParams) => TReturn | Promise<TReturn>,
    deps: DependencyList,
  ): CapabilityImplementation<TParams, TReturn> {
    // eslint-disable-next-line react/exhaustive-deps -- caller supplies the capability implementation dependency list.
    return useCallback(impl, deps);
  };
}
