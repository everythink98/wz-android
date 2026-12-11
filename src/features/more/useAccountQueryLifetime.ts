import { useCallback, useEffect } from 'react';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

export function useAccountQueryLifetime(client: QueryClient, enabled: boolean, keys: readonly QueryKey[]) {
  const release = useCallback(() => {
    for (const key of keys)
      void client.cancelQueries({ queryKey: key, exact: true, predicate: (query) => !query.isActive() });
  }, [client, keys]);
  useEffect(() => {
    if (!enabled) release();
  }, [enabled, release]);
  useEffect(() => release, [release]);
}
