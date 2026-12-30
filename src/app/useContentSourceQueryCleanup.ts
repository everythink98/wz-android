import { useEffect, useRef } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Source } from '@/domain/forum/models';
import { forumQueryKeys } from '@/platform/query/serverState';
import {
  cancelForumSourceQueries,
  removeUnconfirmedForumSourceQueries
} from '@/features/account/sessionQueryOwnership';

export function cleanupContentSourceQueries(client: QueryClient, previous: readonly Source[], next: readonly Source[]) {
  const removed = previous.filter((source) => !next.includes(source));
  if (!removed.length && previous.length === next.length) return;
  client.removeQueries({ queryKey: forumQueryKeys.aggregateFeed(previous) });
  for (const source of removed) {
    void cancelForumSourceQueries(source, client, false);
    removeUnconfirmedForumSourceQueries(source, client);
  }
}

export function useContentSourceQueryCleanup(enabledSources: readonly Source[]) {
  const last = useRef(enabledSources);
  const client = useQueryClient();
  useEffect(() => {
    cleanupContentSourceQueries(client, last.current, enabledSources);
    last.current = enabledSources;
  }, [client, enabledSources]);
}
