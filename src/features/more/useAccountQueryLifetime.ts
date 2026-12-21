import { useEffect } from 'react';
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';

export function useAccountQueryLifetime(client: QueryClient, enabled: boolean, keys: readonly QueryKey[]) {
  const scope = hashKey(keys);
  const visit = useScopedVisit(enabled ? scope : null);
  const current = useCommittedRef(keys);
  // Observe after the queries so disabling this visit no longer counts it as an active reader.
  useEffect(() => {
    const owned = current.current;
    const release = () => {
      for (const key of owned)
        void client.cancelQueries({ queryKey: key, exact: true, predicate: (query) => !query.isActive() });
    };
    if (!enabled) release();
    return release;
  }, [client, current, enabled, scope]);
  return visit;
}
