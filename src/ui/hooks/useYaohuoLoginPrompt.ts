import { useCallback, useRef } from 'react';
import { useScopedVisit, type ScopedVisit } from './useScopedVisit';

// Identity checks may replace a read plan without starting another visit.
export function useYaohuoLoginPrompt(selection: string | null) {
  const visit = useScopedVisit(selection);
  const prompted = useRef<ScopedVisit | null>(null);
  const allowNextPrompt = useCallback(() => {
    if (visit.isCurrent()) prompted.current = null;
  }, [visit]);
  const claimLoginPrompt = useCallback(() => {
    if (!visit.isCurrent() || prompted.current === visit) return false;
    prompted.current = visit;
    return true;
  }, [visit]);
  return { claimLoginPrompt, allowNextPrompt };
}
