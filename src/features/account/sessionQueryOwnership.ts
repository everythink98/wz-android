import type { QueryClient } from '@tanstack/react-query';
import type { FeedSource, Source } from '@/domain/forum/models';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { endForumWrites } from '@/platform/query/forumWrites';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';

export function resetForumSourceQueries(source: Source, client: QueryClient = appQueryClient) {
  endForumWrites(client, source);
  const keys = [forumQueryKeys.source(source), forumQueryKeys.source('all')];
  for (const queryKey of keys) {
    void client.cancelQueries({ queryKey });
    client.removeQueries({ queryKey });
  }
}

export async function cancelForumSourceQueries(
  source: Source,
  client: QueryClient = appQueryClient,
  includeAggregate = true
) {
  const owners: FeedSource[] = includeAggregate ? [source, 'all'] : [source];
  await Promise.all(owners.map((owner) => client.cancelQueries({ queryKey: forumQueryKeys.source(owner) })));
}

export function removeUnconfirmedForumSourceQueries(source: Source, client: QueryClient = appQueryClient) {
  client.removeQueries({ queryKey: forumQueryKeys.source(source) });
}

export function forumSessionEpochsAfterSourceChange(
  currentEpochs: ForumSessionEpochs,
  source: SessionSite
): ForumSessionEpochs {
  return {
    ...currentEpochs,
    [source]: currentEpochs[source] + 1
  };
}
