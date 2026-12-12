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
import type { UserReference, FeedSource } from '@/domain/forum/models';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import type { LibraryTab } from '@/domain/forum/feed';

import { normalizeUserReference } from '@/domain/forum/userNavigation';

import type { FollowedUserRecord, TopicRecord } from '@/domain/reader/readerData';
import { dispatchFocusedRoute, useTopicListNavigation } from '@/ui/navigation/appRouteActions';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { LibraryListItem } from './libraryScreenItems';
import { LibraryScreen } from './LibraryScreen';
import { hashKey, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { queryReaderCategories, queryReaderPage } from '@/platform/storage/readerDataStore';
import { readerLibraryQueryKeys } from '@/platform/query/serverState';
import { useReadVisit } from '@/platform/query/useReadVisit';
import type { ReaderCommand, ReaderPageRequest } from '@/domain/reader/readerRecordState';

import { useReaderDataActionsController } from './useReaderDataActionsController';
import { useLibraryRouteRuntime } from './LibraryRouteRuntime';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { allLibraryFilters, resolveLibraryFilters, scopeLibraryFilters } from './model/libraryFilters';

type LibraryRecord = TopicRecord | FollowedUserRecord;
const isTopicRecord = (record: LibraryRecord): record is TopicRecord => 'topic' in record;
const isUserRecord = (record: LibraryRecord): record is FollowedUserRecord => 'user' in record;

function useCollectionPages<RecordType extends LibraryRecord>(
  request: Omit<ReaderPageRequest, 'after'>,
  enabled: boolean,
  isRecord: (record: LibraryRecord) => record is RecordType
) {
  const queryKey = readerLibraryQueryKeys.page(request);
  const query = useInfiniteQuery({
    queryKey,
    enabled,
    initialPageParam: undefined as ReaderPageRequest['after'],
    queryFn: ({ pageParam }) => queryReaderPage({ ...request, after: pageParam }),
    getNextPageParam: (last) => last.next,
    refetchOnMount: true,
    staleTime: Infinity,
    retry: false
  });
  const pages = query.data?.pages;
  const records = useMemo(() => {
    const result: RecordType[] = [];
    for (const page of pages ?? []) {
      for (const record of page.records) {
        if (isRecord(record)) result.push(record);
      }
    }
    return result;
  }, [isRecord, pages]);
  return { query, queryKey, records };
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
  const requestedFilters = scopeLibraryFilters(selection, runtime.enabledSources);
  const requestFor = (candidate: ReaderPageRequest['collection']): Omit<ReaderPageRequest, 'after'> => ({
    collection: candidate,
    sources: runtime.enabledSources,
    source: candidate === collection ? requestedFilters.source : 'all',
    category: candidate === collection ? requestedFilters.category : 'all'
  });
  const canRead = active && runtime.reader.loaded;
  const favorites = useCollectionPages(requestFor('favorites'), canRead && collection === 'favorites', isTopicRecord);
  const history = useCollectionPages(requestFor('history'), canRead && collection === 'history', isTopicRecord);
  const users = useCollectionPages(
    requestFor('followedUsers'),
    canRead && collection === 'followedUsers',
    isUserRecord
  );
  const {
    query: pages,
    queryKey,
    records
  } = libraryTab === 'favorites' ? favorites : libraryTab === 'history' ? history : users;
  const visit = useReadVisit(canRead ? hashKey(queryKey) : null);
  const currentPages = useCommittedRef(pages);
  // The full category scan shares the SQLite queue with the visible page.
  // A selected category still needs the catalog to recover when it disappears.
  const canReadCategories = requestedFilters.category !== 'all' || pages.data !== undefined || pages.isError;
  const categoryQuery = useQuery({
    queryKey: readerLibraryQueryKeys.categories(collection, runtime.enabledSources),
    enabled: canRead && collection !== 'followedUsers' && canReadCategories,
    queryFn: () => queryReaderCategories({ collection, sources: runtime.enabledSources }),
    placeholderData: (previous, previousQuery) =>
      readerLibraryQueryKeys.collection(collection).every((part, index) => previousQuery?.queryKey[index] === part)
        ? previous
        : undefined,
    refetchOnMount: true,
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
    if (visit.isCurrent()) void refetchCategories();
  }, [refetchCategories, visit]);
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
  const [readingAttempts] = useState(() => new Set<string>());
  const readingScope = runtime.readingGateway?.reading?.scope();
  useEffect(() => {
    if (!active || !readingScope || !runtime.readingGateway || collection === 'followedUsers') return;
    const ids: string[] = [];
    for (const record of records) {
      if (!('topic' in record)) continue;
      const { topic } = record;
      if (topic.source !== 'linuxdo' || runtime.reader.data.history[`linuxdo:${topic.id}`]) continue;
      const key = `${readingScope}:${topic.id}`;
      if (readingAttempts.has(key)) continue;
      readingAttempts.add(key);
      ids.push(topic.id);
    }
    if (!ids.length) return;
    // Returning only republishes local records; previously attempted IDs never trigger a return fetch.
    void runtime.readingGateway.getReadingBatch(ids).catch(() => undefined);
  }, [active, collection, readingAttempts, readingScope, records, runtime.readingGateway, runtime.reader.data.history]);
  const loadMore = useCallback(
    (tab: LibraryTab) => {
      if (tab !== libraryTab || !visit.isCurrent()) return;
      const query = currentPages.current;
      if (query.hasNextPage && !query.isFetching && !query.isError) void query.fetchNextPage({ cancelRefetch: false });
    },
    [currentPages, libraryTab, visit]
  );
  const retry = useCallback(() => {
    if (!visit.isCurrent()) return;
    const query = currentPages.current;
    if (query.isFetching) return;
    if (query.isFetchNextPageError) void query.fetchNextPage({ cancelRefetch: false });
    else void query.refetch({ cancelRefetch: false });
  }, [currentPages, visit]);
  const { openTopic, manageContentSources } = useTopicListNavigation(navigation);
  const notify = runtime.notify;
  const openUser = useCallback(
    (user: UserReference) => {
      const normalized = normalizeUserReference(user);
      if (!normalized) {
        notify('用户信息不完整');
        return;
      }
      dispatchFocusedRoute(navigation, StackActions.push('User', { user: normalized }));
    },
    [navigation, notify]
  );

  return (
    <LibraryScreen
      active={active}
      getFocusOwner={getFocusOwner}
      categoryItems={categoryItems}
      onRetryCategories={categoryQuery.isError ? retryCategories : undefined}
      enabledSources={runtime.enabledSources}
      favoriteRecords={favorites.records}
      followedUsers={users.records}
      historyRecords={history.records}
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
      onManageContentSources={manageContentSources}
      onOpenTopic={openTopic}
      onOpenUser={openUser}
      onRemove={actions.removeLibraryTopic}
      onRemoveUser={actions.removeFollowedUser}
      onTabChange={changeTab}
    />
  );
}
