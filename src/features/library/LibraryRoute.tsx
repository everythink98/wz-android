import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  StackActions,
  useFocusEffect,
  useIsFocused,
  useNavigation,
  useRoute,
  useScrollToTop,
  type RouteProp
} from '@react-navigation/native';
import type { FlashListRef } from '@shopify/flash-list';
import type { Topic, UserReference, FeedSource } from '@/domain/forum/models';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import type { LibraryTab } from '@/domain/forum/feed';

import { normalizeUserReference } from '@/domain/forum/userNavigation';

import type { FollowedUserRecord, TopicRecord } from '@/domain/reader/readerData';
import { dispatchFocusedRoute, dispatchTopicRoute, manageContentSourcesAction } from '@/ui/navigation/appRouteActions';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { LibraryListItem } from './libraryScreenItems';
import { LibraryScreen } from './LibraryScreen';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { queryReaderCategories, queryReaderPage } from '@/platform/storage/readerDataStore';
import { readerLibraryQueryKeys } from '@/platform/query/serverState';
import type { ReaderCommand, ReaderPageRequest } from '@/domain/reader/readerRecordState';

import { useReaderDataActionsController } from './useReaderDataActionsController';
import { useLibraryRouteRuntime } from './LibraryRouteRuntime';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { allLibraryFilters, resolveLibraryFilters } from './model/libraryFilters';

function useCollectionPages(request: Omit<ReaderPageRequest, 'after'>, enabled: boolean) {
  const query = useInfiniteQuery({
    queryKey: readerLibraryQueryKeys.page(request),
    enabled,
    initialPageParam: undefined as ReaderPageRequest['after'],
    queryFn: ({ pageParam }) => queryReaderPage({ ...request, after: pageParam }),
    getNextPageParam: (last) => last.next,
    staleTime: Infinity,
    retry: false
  });
  const records = useMemo(() => query.data?.pages.flatMap((page) => page.records) ?? [], [query.data]);
  return { query, records };
}

export function LibraryRoute() {
  const runtime = useLibraryRouteRuntime();
  const active = useIsFocused();
  const navigation = useNavigation();
  const route = useRoute<RouteProp<RootStackParamList, 'Library'>>();
  const focusOwner = useRef<symbol | null>(null);
  useFocusEffect(
    useCallback(() => {
      focusOwner.current = Symbol();
      return () => {
        focusOwner.current = null;
      };
    }, [])
  );
  const getFocusOwner = useCallback(() => (navigation.isFocused() ? focusOwner.current : null), [navigation]);
  const listRef = useRef<FlashListRef<FollowedUserRecord | LibraryListItem> | null>(null);
  useScrollToTop(listRef);
  const [selection, setSelection] = useState(() => ({
    tab: route.params?.initialTab ?? 'favorites',
    ...allLibraryFilters
  }));
  const libraryTab = selection.tab;
  const commit = runtime.reader.commit;
  const commitReaderData = useCallback(
    (command: ReaderCommand) => {
      if (getFocusOwner()) commit(command);
    },
    [commit, getFocusOwner]
  );
  const actions = useReaderDataActionsController({
    commitReaderData,
    readerDataRef: runtime.reader.dataRef
  });
  const collection = libraryTab === 'users' ? 'followedUsers' : libraryTab;
  const categoryQuery = useQuery({
    queryKey: readerLibraryQueryKeys.categories(collection, runtime.enabledSources),
    enabled: active && runtime.reader.loaded && collection !== 'followedUsers',
    queryFn: () => queryReaderCategories({ collection, sources: runtime.enabledSources }),
    placeholderData: (previous, previousQuery) =>
      readerLibraryQueryKeys.collection(collection).every((part, index) => previousQuery?.queryKey[index] === part)
        ? previous
        : undefined,
    staleTime: Infinity,
    retry: false
  });
  const categoriesReady = categoryQuery.data !== undefined && !categoryQuery.isPlaceholderData;
  const { source, category, categoryItems } = useMemo(
    () => resolveLibraryFilters(selection, runtime.enabledSources, categoryQuery.data ?? [], categoriesReady),
    [selection, runtime.enabledSources, categoryQuery.data, categoriesReady]
  );
  if (source !== selection.source || category !== selection.category) {
    setSelection({ tab: libraryTab, source, category });
  }
  const changeTab = useCallback((tab: LibraryTab) => {
    setSelection((current) => (current.tab === tab ? current : { tab, ...allLibraryFilters }));
  }, []);
  const changeSource = useCallback((nextSource: FeedSource) => {
    setSelection((current) =>
      current.source === nextSource ? current : { ...current, source: nextSource, category: 'all' }
    );
  }, []);
  const changeCategory = useCallback((nextCategory: string) => {
    setSelection((current) => (current.category === nextCategory ? current : { ...current, category: nextCategory }));
  }, []);
  const { refetch: refetchCategories } = categoryQuery;
  const retryCategories = useCallback(() => {
    void refetchCategories();
  }, [refetchCategories]);
  const requestFor = (candidate: ReaderPageRequest['collection']): Omit<ReaderPageRequest, 'after'> => ({
    collection: candidate,
    sources: runtime.enabledSources,
    source: candidate === collection ? source : 'all',
    category: candidate === collection ? category : 'all'
  });
  const favorites = useCollectionPages(
    requestFor('favorites'),
    active && runtime.reader.loaded && collection === 'favorites'
  );
  const history = useCollectionPages(
    requestFor('history'),
    active && runtime.reader.loaded && collection === 'history'
  );
  const users = useCollectionPages(
    requestFor('followedUsers'),
    active && runtime.reader.loaded && collection === 'followedUsers'
  );
  const { query: pages, records } = libraryTab === 'favorites' ? favorites : libraryTab === 'history' ? history : users;
  const { history: historyKeys, counts } = runtime.reader.data;
  const historyPageLoaded = runtime.reader.loaded && history.query.data !== undefined;
  const historyCountToClear = useMemo(() => {
    if (!historyPageLoaded || !counts.history || !runtime.enabledSources.length) return 0;
    if (runtime.enabledSources.length === sourceValues.length) return counts.history;
    for (const key in historyKeys) {
      if (runtime.enabledSources.some((source) => key.startsWith(`${source}:`))) return counts.history;
    }
    return 0;
  }, [historyPageLoaded, counts.history, runtime.enabledSources, historyKeys]);
  const currentTabRef = useCommittedRef(active ? libraryTab : undefined);
  const readingAttempts = useRef(new Set<string>());
  const readingScope = runtime.readingGateway?.reading?.scope();
  useEffect(() => {
    if (!active || !readingScope || !runtime.readingGateway || collection === 'followedUsers') return;
    const ids = records.flatMap((record) => {
      if (!('topic' in record)) return [];
      const { topic } = record;
      const key = `${readingScope}:${topic.id}`;
      if (
        topic.source !== 'linuxdo' ||
        topic.isPrivateMessage ||
        runtime.reader.data.history[`linuxdo:${topic.id}`] ||
        readingAttempts.current.has(key)
      )
        return [];
      readingAttempts.current.add(key);
      return [topic.id];
    });
    if (!ids.length) return;
    // Returning only republishes local records; previously attempted IDs never trigger a return fetch.
    void runtime.readingGateway.getReadingBatch(ids).catch(() => undefined);
  }, [active, collection, readingScope, records, runtime.readingGateway, runtime.reader.data.history]);
  const favoriteRecords = useMemo(
    () => favorites.records.filter((record): record is TopicRecord => 'topic' in record),
    [favorites.records]
  );
  const historyRecords = useMemo(
    () => history.records.filter((record): record is TopicRecord => 'topic' in record),
    [history.records]
  );
  const followedUsers = useMemo(
    () => users.records.filter((record): record is FollowedUserRecord => 'user' in record),
    [users.records]
  );
  const loadMore = useLatestCallback((tab: LibraryTab) => {
    if (tab !== libraryTab || currentTabRef.current !== tab) return;
    if (pages.hasNextPage && !pages.isFetching && !pages.isError) void pages.fetchNextPage({ cancelRefetch: false });
  });
  const retry = useLatestCallback(() => {
    if (!active || pages.isFetching) return;
    if (pages.isFetchNextPageError) void pages.fetchNextPage({ cancelRefetch: false });
    else void pages.refetch({ cancelRefetch: false });
  });
  const openTopic = useCallback(
    (topic: Topic) => dispatchTopicRoute(() => dispatchFocusedRoute(navigation, StackActions.push('Topic', { topic }))),
    [navigation]
  );
  const openUser = useCallback(
    (user: UserReference) => {
      const normalized = normalizeUserReference(user);
      if (!normalized) {
        runtime.notify('用户信息不完整');
        return;
      }
      dispatchFocusedRoute(navigation, StackActions.push('User', { user: normalized }));
    },
    [navigation, runtime]
  );
  const openContentSourceSettings = useCallback(
    () => dispatchFocusedRoute(navigation, manageContentSourcesAction()),
    [navigation]
  );

  return (
    <LibraryScreen
      active={active}
      getFocusOwner={getFocusOwner}
      categoryItems={categoryItems}
      onRetryCategories={categoryQuery.isError ? retryCategories : undefined}
      enabledSources={runtime.enabledSources}
      favoriteRecords={favoriteRecords}
      followedUsers={followedUsers}
      historyRecords={historyRecords}
      libraryTab={libraryTab}
      loaded={runtime.reader.loaded && Boolean(pages.data)}
      loadingMore={pages.isFetchingNextPage}
      sourceFilter={source}
      categoryFilter={category}
      onSourceFilter={changeSource}
      onCategoryFilter={changeCategory}
      historyCountToClear={historyCountToClear}
      error={pages.isError}
      onRetry={retry}
      onLoadMore={loadMore}
      scrollRef={listRef}
      topicStateIndex={runtime.topicStateIndex}
      onClearHistory={actions.clearHistory}
      onManageContentSources={openContentSourceSettings}
      onOpenTopic={openTopic}
      onOpenUser={openUser}
      onRemove={actions.removeLibraryTopic}
      onRemoveUser={actions.removeFollowedUser}
      onTabChange={changeTab}
    />
  );
}
