import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type StoryRequestOutcome = 'success' | 'pending' | 'rejected';

/**
 * Holds only the external request boundary; the real page owns
 * pending/error/draft behavior. `controls` is a plain control set; stories
 * that compose their own panel use `outcome`, `pendingCount` and `settle`.
 */
export function useStoryRequestControls(label: string) {
  const [outcome, setOutcome] = useState<StoryRequestOutcome>('success');
  const current = useRef(outcome);
  current.current = outcome;
  const waiting = useRef(new Set<(accepted: boolean) => void>());
  const [pendingCount, setPendingCount] = useState(0);
  const settle = useCallback((accepted: boolean) => {
    for (const resolve of waiting.current) resolve(accepted);
    waiting.current.clear();
    setPendingCount(0);
  }, []);
  useEffect(
    () => () => {
      for (const resolve of waiting.current) resolve(false);
      waiting.current.clear();
    },
    [],
  );
  const request = useCallback(async () => {
    if (current.current !== 'pending') return current.current === 'success';
    const deferred = Promise.withResolvers<boolean>();
    waiting.current.add(deferred.resolve);
    setPendingCount(waiting.current.size);
    return deferred.promise;
  }, []);
  const controls = useMemo(
    () => (
      <fieldset>
        <legend>{label}</legend>
        <select
          aria-label={label}
          value={outcome}
          onChange={(event) => {
            const next = event.target.value;
            if (next === 'success' || next === 'pending' || next === 'rejected')
              setOutcome(next);
          }}
        >
          <option value="success">Success</option>
          <option value="pending">Pending until released</option>
          <option value="rejected">Rejected</option>
        </select>
        <button
          type="button"
          disabled={pendingCount === 0}
          onClick={() => settle(true)}
        >
          Complete {label}
        </button>
        <button
          type="button"
          disabled={pendingCount === 0}
          onClick={() => settle(false)}
        >
          Reject {label}
        </button>
        <output aria-label={`${label} pending requests`}>{pendingCount}</output>
      </fieldset>
    ),
    [label, outcome, pendingCount, settle],
  );
  return {
    label,
    request,
    controls,
    outcome,
    setOutcome,
    pendingCount,
    settle,
  };
}
