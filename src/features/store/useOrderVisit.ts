import { useLayoutEffect, useRef, useState } from 'react';
import { StoreError } from '@/domain/store/store';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useStore } from './StoreContext';

// A keyed checkout/detail view owns one visit. Advance its phase immediately
// so a second press cannot reuse the previous phase before React commits.
export function useOrderVisit<State>(
  initial: State,
  unavailable: State,
  retainInBackground?: (state: State) => boolean
) {
  const store = useStore();
  const live = useCommittedRef(store);
  const [state, setState] = useState(initial);
  const current = useRef<{ state: State; signal?: AbortSignal }>({ state });

  const enabled = store.active || retainInBackground?.(state);
  useLayoutEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    current.current.signal = controller.signal;
    return () => controller.abort();
  }, [enabled]);

  function resume(signal: AbortSignal, error?: unknown) {
    // A lost account check can leave this page mounted after the cashier
    // closes. Discard the response but leave a read-only retry on this visit.
    if (signal.aborted) return false;
    const expired = error instanceof StoreError && (error.status === 401 || error.code === 'SESSION_CHANGED');
    if (!expired && live.current.isCurrent()) return true;
    publish(unavailable);
    return false;
  }
  function visit() {
    const { signal } = current.current;
    if (signal && resume(signal)) return signal;
  }
  function ready() {
    if (current.current.state === state) return visit();
  }
  function publish(next: State) {
    current.current.state = next;
    setState(next);
  }
  return { store, live, state, resume, ready, visit, publish };
}
