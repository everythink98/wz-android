import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useRoute,
  useScrollToTop,
  type RouteProp
} from '@react-navigation/native';
import type { FlashListRef } from '@shopify/flash-list';
import type { UserReference } from '@/domain/forum/models';
import { topicKey } from '@/domain/forum/entityKeys';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import type { LibraryTab } from '@/domain/forum/feed';

import { normalizeUserReference } from '@/domain/forum/userNavigation';

import type { FollowedUserRow, TopicRecord } from '@/domain/reader/readerData';
import { dispatchFocusedRoute, useTopicListNavigation } from '@/ui/navigation/appRouteActions';
import type { RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { LibraryListItem } from './libraryScreenItems';
import { LibraryScreen } from './LibraryScreen';
import { focusManager, hashKey, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { queryReaderCategories, type queryReaderPage } from '@/platform/storage/readerDataStore';
import { readerLibraryQueryKeys } from '@/platform/query/serverState';
import { subscribeBackground, useScopedVisit } from '@/ui/hooks/useScopedVisit';
import type { ReaderPageRequest } from '@/domain/reader/readerRecordState';

import { useReaderDataActionsController } from './useReaderDataActionsController';
import { useLibraryRouteRuntime } from './LibraryRouteRuntime';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { libraryPageOptions, useLibrarySelection } from './useLibrarySelection';
import { resolveLibraryFilters, scopeLibraryFilters } from './model/libraryFilters';

type LibraryRecord = TopicRecord | FollowedUserRow;
const emptyPages: readonly Awaited<ReturnType<typeof queryReaderPage>>[] = [];
const isTopicRecord = (record: LibraryRecord): record is TopicRecord => 'topic' in record;
const isUserRecord = (record: LibraryRecord): record is FollowedUserRow => 'user' in record;

function createRecordProjection<RecordType extends LibraryRecord>(
  isRecord: (record: LibraryRecord) => record is RecordType
) {
  let previous: readonly Awaited<ReturnType<typeof queryReaderPage>>[] = [];
  let flattened: RecordType[] = [];
  return (next: readonly Awaited<ReturnType<typeof queryReaderPage>>[]) => {
    const prefix = previous.every((page, i) => page === next[i]) ? previous.length : 0;
    const result = prefix ? flattened.slice() : [];
    for (let i = prefix; i < next.length; i++) {
      for (const record of next[i]!.records) if (isRecord(record)) result.push(record);
    }
    previous = next;
    flattened = result;
    return result;
  };
}

function useCollectionPages(request: Omit<ReaderPageRequest, 'after'>, enabled: boolean) {
  const options = libraryPageOptions(request);
  const query = useInfiniteQuery({ ...options, enabled });
  return { query, queryKey: options.queryKey, pages: query.data?.pages ?? emptyPages };
}

function useCollectionRecords<RecordType extends LibraryRecord>(
  request: Omit<ReaderPageRequest, 'after'>,
  enabled: boolean,
  isRecord: (record: LibraryRecord) => record is RecordType
) {
  const { query, queryKey, pages } = useCollectionPages(request, enabled);
  const collect = useMemo(() => createRecordProjection(isRecord), [isRecord]);
  const records = useMemo(() => collect(pages), [collect, pages]);
  return { query, queryKey, records };
}

export function LibraryRoute() {
  const runtime = useLibraryRouteRuntime();
  const active = useIsFocused();
  const navigation = useNavigation();
  const route = useRoute<RouteProp<RootStackParamList, 'Library'>>();
  const appFocused = useSyncExternalStore(focusManager.subscribe, () => focusManager.isFocused());
  const listRef = useRef<FlashListRef<FollowedUserRow | LibraryListItem> | null>(null);
  useScrollToTop(listRef);
  const readingScope = runtime.readingGateway.reading.scope();
  const { selection, switching, cancelSwitch, resetFilters, changeTab, changeSource, changeCategory } =
    useLibrarySelection(
      route.params?.initialTab ?? 'favorites',
      runtime.enabledSources,
      active && appFocused && runtime.reader.loaded,
      readingScope,
      runtime.notify
    );
  const libraryTab = selection.tab;
  const collection = libraryTab === 'users' ? 'followedUsers' : libraryTab;
  const requestedFilters = scopeLibraryFilters(selection, runtime.enabledSources);
  const requestFor = (candidate: ReaderPageRequest['collection']): Omit<ReaderPageRequest, 'after'> => ({
    collection: candidate,
    sources: runtime.enabledSources,
    source: candidate === collection ? requestedFilters.source : 'all',
    category: candidate === collection ? requestedFilters.category : 'all',
    legacyCategoryKey: candidate === collection ? requestedFilters.legacyCategoryKey : undefined
  });
  const canRead = active && runtime.reader.loaded;
  const favorites = useCollectionRecords(requestFor('favorites'), canRead && collection === 'favorites', isTopicRecord);
  const history = useCollectionPages(requestFor('history'), canRead && collection === 'history');
  const users = useCollectionRecords(
    requestFor('followedUsers'),
    canRead && collection === 'followedUsers',
    isUserRecord
  );
  const { query: pages, queryKey } =
    libraryTab === 'favorites' ? favorites : libraryTab === 'history' ? history : users;
  const visit = useScopedVisit(canRead && appFocused && !switching ? hashKey(queryKey) : null, subscribeBackground);
  const isCurrentVisit = useCallback(
    () => visit.isCurrent() && navigation.isFocused() && focusManager.isFocused(),
    [navigation, visit]
  );
  const actions = useReaderDataActionsController({ reader: runtime.reader, notify: runtime.notify, isCurrentVisit });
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
  const { source, category, legacyCategoryKey, categoryItems } = useMemo(
    () => resolveLibraryFilters(selection, runtime.enabledSources, categoryQuery.data ?? [], categoriesReady),
    [selection, runtime.enabledSources, categoryQuery.data, categoriesReady]
  );
  if (
    source !== selection.source ||
    category !== selection.category ||
    legacyCategoryKey !== selection.legacyCategoryKey
  ) {
    resetFilters({ source, category, legacyCategoryKey });
  }
  const selectCategory = useCallback(
    (value: string) => changeCategory(value, categoryItems.find((item) => item.value === value)?.legacyCategoryKey),
    [categoryItems, changeCategory]
  );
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
  useEffect(() => {
    // History rows already have a local visit. Only favorites can need the remote read state.
    if (!active || !readingScope || collection !== 'favorites') return;
    const ids: string[] = [];
    for (const { topic } of favorites.records) {
      if (topic.source !== 'linuxdo' || runtime.reader.data.history[topicKey(topic)]) continue;
      const key = `${readingScope}:${topic.id}`;
      if (readingAttempts.has(key)) continue;
      readingAttempts.add(key);
      ids.push(topic.id);
    }
    if (!ids.length) return;
    // Returning only republishes local records; previously attempted IDs never trigger a return fetch.
    void runtime.readingGateway.getReadingBatch(ids).catch(() => undefined);
  }, [
    active,
    collection,
    favorites.records,
    readingAttempts,
    readingScope,
    runtime.readingGateway,
    runtime.reader.data.history
  ]);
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
      switching={switching}
      onCancelSwitch={cancelSwitch}
      isCurrentVisit={isCurrentVisit}
      categoryItems={categoryItems}
      onRetryCategories={categoryQuery.isError ? retryCategories : undefined}
      enabledSources={runtime.enabledSources}
      favoriteRecords={favorites.records}
      followedUsers={users.records}
      historyPages={history.pages}
      libraryTab={libraryTab}
      loaded={runtime.reader.loaded && Boolean(pages.data)}
      loadingMore={pages.isFetchingNextPage}
      sourceFilter={source}
      categoryFilter={category}
      onSourceFilter={changeSource}
      onCategoryFilter={selectCategory}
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
