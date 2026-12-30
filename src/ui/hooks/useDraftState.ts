import { useCallback, useRef, useState } from 'react';

// Input, dismissal and submit events can share a render. Publish each replacement
// once so the next event can check the exact draft before React repaints.
export function useDraftState<T>(initial: T | (() => T)): readonly [T, { readonly current: T }, (next: T) => void] {
  const [draft, render] = useState<T>(initial);
  const latest = useRef(draft);
  const publish = useCallback((next: T) => {
    latest.current = next;
    render(() => next);
  }, []);
  return [draft, latest, publish];
}
