import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import { isRecord } from '@/domain/forum/html';
import { mapChanged } from '@/domain/forum/mapChanged';
import type { FeedResponse, Topic, UserTopicsPage, SearchTopic } from '@/domain/forum/models';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';
import type { ForumSessionEpochs } from './sessionEpochs';
import { forumQueryKeys } from './serverState';

export function refreshPublishedFeeds(queryClient: QueryClient, source: TopicCreationSource) {
  void queryClient.invalidateQueries({ queryKey: [...forumQueryKeys.source(source), 'feed'] });
  void queryClient.invalidateQueries({
    queryKey: [...forumQueryKeys.source('all'), 'feed'],
    predicate: ({ queryKey }) => {
      const filters = queryKey[3];
      return (
        !isRecord(filters) ||
        typeof filters.enabledSources !== 'string' ||
        filters.enabledSources.split(',').includes(source)
      );
    }
  });
}

export function markEditedTopicListsStale(queryClient: QueryClient, source: TopicCreationSource) {
  void queryClient.invalidateQueries({
    predicate: ({ queryKey }) => {
      if (queryKey[0] !== 'forum' || (queryKey[1] !== source && queryKey[1] !== 'all')) return false;
      return (
        ['feed', 'search', 'semantic-search'].includes(String(queryKey[2])) ||
        (queryKey[2] === 'user' && queryKey[4] === 'topics')
      );
    },
    refetchType: 'none'
  });
}

// The verification visit must start at page one, even if the previous visit ended with an empty list.
export function discardYaohuoUserTopics(client: QueryClient, scope: ForumSessionEpochs, userId: string) {
  const user = forumQueryKeys.user({ source: 'yaohuo', scope, userId });
  client.removeQueries({ queryKey: forumQueryKeys.userLane(user, 'topics') });
}

function updateLists<T>(client: QueryClient, prefix: QueryKey, update: (data: T) => T) {
  for (const query of client.getQueryCache().findAll({ queryKey: prefix })) {
    const { queryKey } = query;
    if (queryKey.length !== prefix.length) continue;
    const data = client.getQueryData<T>(queryKey);
    if (!data) continue;
    const next = update(data);
    if (next === data) continue;
    // Do not let a list request started before deletion put the item back.
    if (query.state.fetchStatus !== 'idle') void client.cancelQueries({ queryKey, exact: true });
    client.setQueryData(queryKey, next);
  }
}

function mapPages<T>(update: (page: T) => T) {
  return (data: InfiniteData<T>) => {
    const pages = mapChanged(data.pages, update);
    return pages === data.pages ? data : { ...data, pages };
  };
}

export function removeDeletedYaohuoTopic(
  client: QueryClient,
  scope: ForumSessionEpochs,
  topicId: string,
  userId: string
) {
  const source = 'yaohuo';
  const sessionEpoch = scope.yaohuo;
  // All read plans, sort orders and route-owned windows for this topic share this prefix.
  client.removeQueries({ queryKey: forumQueryKeys.topic({ source, scope, topicId }) });
  client.removeQueries({ queryKey: ['forum', source, 'topic-reply', { sessionEpoch, topicId }] });

  const keep = (item: Topic) => item.source !== source || item.id !== topicId;
  function filter<T extends Topic>(items: T[]) {
    return items.every(keep) ? items : items.filter(keep);
  }
  const feed = mapPages((page: FeedResponse) => {
    const items = filter(page.items);
    const carouselTopics = page.carouselTopics && filter(page.carouselTopics);
    const topicUpdates = page.topicUpdates && filter(page.topicUpdates);
    return items === page.items && carouselTopics === page.carouselTopics && topicUpdates === page.topicUpdates
      ? page
      : { ...page, items, carouselTopics, topicUpdates };
  });
  updateLists(client, ['forum', source, 'feed', { sessionEpoch }], feed);
  updateLists(client, ['forum', 'all', 'feed', { sessionEpoch: { yaohuo: sessionEpoch } }], feed);
  const user = forumQueryKeys.user({ source, scope, userId });
  updateLists(
    client,
    forumQueryKeys.userLane(user, 'topics'),
    mapPages((page: UserTopicsPage) => {
      const topics = filter(page.topics);
      return topics === page.topics ? page : { ...page, topics };
    })
  );
  const search = (page: { group: { items: SearchTopic[] } }) => {
    const items = filter(page.group.items);
    return items === page.group.items ? page : { ...page, group: { ...page.group, items } };
  };
  updateLists(client, ['forum', source, 'search', { sessionEpoch, lane: 'preview' }], search);
  updateLists(client, ['forum', source, 'search', { sessionEpoch, lane: 'pages' }], mapPages(search));
}
