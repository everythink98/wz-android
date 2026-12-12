import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useLatestCallback } from './useLatestCallback';

export type ScopedVisit = { readonly scope: string | null; isCurrent: () => boolean };

function createVisit(scope: string | null, committed: RefObject<ScopedVisit | null>): ScopedVisit {
  const visit: ScopedVisit = { scope, isCurrent: () => scope !== null && committed.current === visit };
  return visit;
}

// Read the latest data within one visit, without letting a queued event enter another one.
export function useVisitCallback<Args extends unknown[], Result>(
  visit: ScopedVisit,
  callback: (...args: Args) => Result
) {
  const latest = useLatestCallback(callback);
  return useCallback(
    (...args: Args) => {
      if (visit.isCurrent()) return latest(...args);
    },
    [latest, visit]
  );
}

// Returning to the same scope creates a new visit. An earlier handler cannot adopt it.
export function useScopedVisit(scope: string | null) {
  const committed = useRef<ScopedVisit | null>(null);
  const [visit, setVisit] = useState(() => createVisit(scope, committed));
  if (visit.scope !== scope) setVisit(createVisit(scope, committed));
  useLayoutEffect(() => {
    committed.current = visit;
    return () => {
      committed.current = null;
    };
  }, [visit]);
  return visit;
}
