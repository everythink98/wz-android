import { isCancelledError, notifyManager, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { removeFeedTopic } from '@/domain/forum/feed';
import type { TopicDetail } from '@/domain/forum/models';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';
import { getQueryEntry, mapQueryPages, markQueryStale, projectQueryData, projectQueryViews } from './queryEntry';
import { forumQueryKeys, forumQueryScopes, topicListFor } from './serverState';
import { removeSearchHit } from './searchPages';
import { removeAuthorTopic } from './userActivity';

export function invalidateTopicLists(
  client: QueryClient,
  source: TopicCreationSource,
  receipt: 'posted' | 'saved',
  epoch: number
) {
  void client.invalidateQueries({
    queryKey: forumQueryKeys.all,
    refetchType: receipt === 'posted' ? 'active' : 'none',
    predicate: ({ queryKey }) => {
      const list = topicListFor(queryKey, source, epoch);
      return list === 'feed' || (receipt === 'saved' && list !== undefined);
    }
  });
}

// Start the verification visit at page one even after a previous empty list.
export function discardYaohuoUserTopics(client: QueryClient, sessionEpoch: number, userId: string) {
  const user = forumQueryScopes.user('yaohuo', sessionEpoch, userId);
  client.removeQueries({ queryKey: forumQueryKeys.userLane(user, 'topics') });
}

export function removeDeletedYaohuoTopic(
  client: QueryClient,
  { sessionEpoch, topicId, authorId }: { sessionEpoch: number; topicId: string; authorId: string }
) {
  const source = 'yaohuo';
  const target = { source, id: topicId } as const;
  const change = source + ':' + topicId;
  notifyManager.batch(() => {
    client.removeQueries({ queryKey: forumQueryScopes.topic(source, sessionEpoch, topicId) });
    client.removeQueries({ queryKey: forumQueryScopes.quotes(source, sessionEpoch, topicId) });
    const feed = mapQueryPages(removeFeedTopic(target));
    for (const key of forumQueryScopes.feeds(source, sessionEpoch)) projectQueryViews(client, key, feed, change);
    const search = removeSearchHit(target);
    projectQueryViews(client, forumQueryScopes.search(source, sessionEpoch, 'preview'), search.preview, change);
    projectQueryViews(client, forumQueryScopes.search(source, sessionEpoch, 'pages'), search.pages, change);
    removeAuthorTopic(client, forumQueryScopes.user(source, sessionEpoch, authorId), target, change);
  });
}

function replaceOpening(current: TopicDetail, fresh: TopicDetail): TopicDetail {
  return {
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
    ...(fresh.source === 'yaohuo' && {
      editHistory: fresh.editHistory,
      canEdit: fresh.canEdit,
      yaohuoManagement: fresh.yaohuoManagement,
      closed: fresh.closed
    }),
    polls: fresh.polls,
    policy:
      current.policy?.postId === fresh.policy?.postId && current.policy?.version === fresh.policy?.version
        ? current.policy
        : fresh.policy
  };
}

export async function refreshTopicOpening(
  client: QueryClient,
  key: QueryKey,
  isCurrent: () => boolean,
  load: (previous: TopicDetail, signal: AbortSignal) => Promise<TopicDetail>
) {
  const entry = getQueryEntry<TopicDetail>(client, key);
  if (!entry) return;
  const previous = entry.state.data;
  const refresh = forumQueryKeys.openingRefresh(key);
  client.removeQueries({ queryKey: refresh, exact: true });
  // A confirmed edit supersedes the old read. Keep its live interactions, replies and read time.
  const cancelled = entry.cancel({ revert: true });
  markQueryStale(client, key);
  const ownsRead = () => isCurrent() && client.getQueryCache().get(entry.queryHash) === entry;
  try {
    if (!previous) {
      await cancelled;
      if (ownsRead())
        await client.refetchQueries(
          { queryKey: key, exact: true, type: 'active' },
          { throwOnError: true, cancelRefetch: false }
        );
      return;
    }
    await client.query({
      queryKey: refresh,
      gcTime: 0,
      networkMode: 'always',
      retry: false,
      queryFn: async ({ signal }) => {
        await cancelled;
        if (signal.aborted || !ownsRead()) return null;
        const fresh = await load(previous, signal);
        if (signal.aborted || !ownsRead()) return null;
        if (fresh.id !== previous.id || fresh.source !== previous.source) throw new Error('主题与保存目标不匹配');
        projectQueryData<TopicDetail>(client, key, (current) => replaceOpening(current, fresh));
        return null;
      }
    });
  } catch (error) {
    if (!isCancelledError(error) && ownsRead()) throw error;
  }
}
