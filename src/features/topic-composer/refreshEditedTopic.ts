import { isCancelledError, type QueryClient } from '@tanstack/react-query';
import type { TopicDetail } from '@/domain/forum/models';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';
import { siteSessionIdentityKey } from '@/domain/session/siteSessionState';
import { getQueryEntry, markQueryStale } from '@/platform/query/queryEntry';
import { forumQueryKeys } from '@/platform/query/serverState';
import { markEditedTopicListsStale } from '@/platform/query/topicWriteCache';
import type { TopicComposerRouteRuntimeValue } from './TopicComposerRouteRuntime';

export function refreshEditedTopic(
  queryClient: QueryClient,
  runtime: () => TopicComposerRouteRuntimeValue,
  source: TopicCreationSource,
  topicId: string
) {
  markEditedTopicListsStale(queryClient, source);
  const { getReadPlan, sessionEpochs, sessions } = runtime();
  const epoch = sessionEpochs[source];
  const identityKey = siteSessionIdentityKey(sessions[source]);
  const plan = getReadPlan(source, 'topic');
  if (plan.state !== 'ready' || plan.lane !== 'authenticated') return;
  const isCurrent = () => {
    const current = runtime();
    return (
      current.sessionEpochs[source] === epoch &&
      siteSessionIdentityKey(current.sessions[source]) === identityKey &&
      current.getReadPlan(source, 'topic').cacheScope === plan.cacheScope
    );
  };
  const detailKey = forumQueryKeys.topic({
    source,
    scope: sessionEpochs,
    topicId,
    readPlanScope: plan.cacheScope
  });
  const topicCache = getQueryEntry<TopicDetail>(queryClient, detailKey);
  const previous = topicCache?.state.data;

  if (!topicCache) return;
  if (!previous) return markQueryStale(queryClient, detailKey);
  // linux.do's settled visit observer intentionally disables automatic detail refetches.
  // Refresh the opening from the same authority while the reader retains its route and live data.
  const refreshKey = [...detailKey, 'edit-refresh', identityKey];
  queryClient.removeQueries({ queryKey: refreshKey, exact: true });
  void queryClient
    .fetchQuery({
      queryKey: refreshKey,
      gcTime: 0,
      networkMode: 'always',
      retry: false,
      queryFn: async ({ signal }) => {
        await queryClient.cancelQueries({ predicate: (query) => query === topicCache });
        if (signal.aborted || !isCurrent()) return null;
        const fresh = await runtime().getTopic(
          { source, id: topicId, topic: previous, trackVisit: false, signal },
          { plan }
        );
        if (signal.aborted || !isCurrent() || queryClient.getQueryCache().get(topicCache.queryHash) !== topicCache)
          return null;
        queryClient.setQueryData<TopicDetail>(
          detailKey,
          (current) =>
            current && {
              ...current,
              title: fresh.title,
              category: fresh.category,
              categoryId: fresh.categoryId,
              tags: fresh.tags,
              contentHtml: fresh.contentHtml,
              preparedContent: fresh.preparedContent,
              excerpt: fresh.excerpt,
              mediaReferrer: fresh.mediaReferrer,
              accessRequirement: fresh.accessRequirement,
              polls: fresh.polls,
              policy:
                current.policy?.postId === fresh.policy?.postId && current.policy?.version === fresh.policy?.version
                  ? current.policy
                  : fresh.policy
            }
        );
        return null;
      }
    })
    .catch((error) => {
      if (!isCancelledError(error) && isCurrent()) {
        runtime().notify('修改已保存，正文刷新失败，可在主题菜单刷新全文');
      }
    });
  // Canceling the previous read restores its pre-fetch state. Invalidate after the cancellation starts.
  markQueryStale(queryClient, detailKey);
}
