import type { QueryClient } from '@tanstack/react-query';
import type { Source } from '@/domain/forum/models';
import { forumQueryKeys } from '@/platform/query/serverState';
import { endForumWrites } from '@/forum/forumWrites';

export function resetForumSourceQueries(source: Source, client: QueryClient) {
  endForumWrites(client, source);
  const keys = [forumQueryKeys.source(source), forumQueryKeys.source('all')];
  for (const queryKey of keys) {
    void client.cancelQueries({ queryKey });
    client.removeQueries({ queryKey });
  }
}

export function removeUnconfirmedForumSourceQueries(source: Source, client: QueryClient) {
  client.removeQueries({ queryKey: forumQueryKeys.source(source) });
}
