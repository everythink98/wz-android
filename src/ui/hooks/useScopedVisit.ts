import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { focusManager } from '@tanstack/react-query';
import { useLatestCallback } from './useLatestCallback';

export type ScopedVisit = { readonly scope: string | null; isCurrent: () => boolean };

function createVisit(scope: string | null, committed: RefObject<ScopedVisit | null>): ScopedVisit {
  const visit: ScopedVisit = { scope, isCurrent: () => scope !== null && committed.current === visit };
  return visit;
}

// A callback from a previous opening cannot borrow the next owner's signal.
export function useOwnerSignal(owner: object | null) {
  const current = useRef<{ owner: object; signal: AbortSignal } | null>(null);
  useLayoutEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    current.current = { owner, signal: controller.signal };
    return () => {
      current.current = null;
      controller.abort();
    };
  }, [owner]);
  return useCallback(() => (current.current?.owner === owner ? current.current.signal : null), [owner]);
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

export function subscribeBackground(end: () => void) {
  return focusManager.subscribe((focused) => {
    if (!focused) end();
  });
}

// A departure and a return can be batched into a single render with the same scope.
// Revoke the committed visit at the event, before any pending handler can continue.
export function useScopedVisit(scope: string | null, subscribeEnd?: (end: () => void) => () => void) {
  const committed = useRef<ScopedVisit | null>(null);
  const [visit, setVisit] = useState(() => createVisit(scope, committed));
  if (visit.scope !== scope) setVisit(createVisit(scope, committed));
  useLayoutEffect(() => {
    committed.current = visit;
    const unsubscribe =
      visit.scope === null
        ? undefined
        : subscribeEnd?.(() => {
            if (committed.current !== visit) return;
            committed.current = null;
            setVisit(createVisit(visit.scope, committed));
          });
    return () => {
      committed.current = null;
      unsubscribe?.();
    };
  }, [visit, subscribeEnd]);
  return visit;
}
