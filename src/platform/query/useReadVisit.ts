import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

type ReadVisit = { readonly scope: string | null; isCurrent: () => boolean };

function createVisit(scope: string | null, committed: RefObject<ReadVisit | null>): ReadVisit {
  const visit: ReadVisit = { scope, isCurrent: () => scope !== null && committed.current === visit };
  return visit;
}

// Returning to the same query creates a new visit. An earlier handler cannot adopt it.
export function useReadVisit(scope: string | null) {
  const committed = useRef<ReadVisit | null>(null);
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
