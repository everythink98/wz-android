import { useEffect, useRef } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { Source } from '@/domain/forum/models';
import {
  cancelForumSourceQueries,
  removeUnconfirmedForumSourceQueries
} from '@/features/account/sessionQueryOwnership';

export function cleanupContentSourceQueries(client: QueryClient, previous: readonly Source[], next: readonly Source[]) {
  const disabled = previous.filter((source) => !next.includes(source));
  if (!disabled.length && previous.length === next.length) return;

  for (const source of disabled) {
    void cancelForumSourceQueries(source, client, false);
    removeUnconfirmedForumSourceQueries(source, client);
  }
  for (const kind of ['feed', 'categories'] as const) {
    const queryKey = forumQueryKeys.aggregate(kind, previous);
    void client.cancelQueries({ queryKey });
    client.removeQueries({ queryKey });
  }
}

export function useContentSourceQueryCleanup(enabledSources: readonly Source[]) {
  const client = useQueryClient();
  const previous = useRef(enabledSources);
  useEffect(() => {
    cleanupContentSourceQueries(client, previous.current, enabledSources);
    previous.current = enabledSources;
  }, [client, enabledSources]);
}
