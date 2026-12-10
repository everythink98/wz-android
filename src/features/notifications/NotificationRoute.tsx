import { mergeRefreshedNotificationPages, refreshPage, type NotificationRefreshPage } from './notificationRefreshMerge';
import { createNotificationRecoveryOwner } from './notificationRecoveryOwner';
import {
  createNotificationListReads,
  type NotificationListReadFilter,
  type NotificationListReadTicket,
  type NotificationListScopeAccess,
  type NotificationSourceAccessCheck,
  type NotificationSourceAuthority
} from './notificationListReads';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert } from 'react-native';
import { useFocusEffect, useIsFocused, type CompositeScreenProps } from '@react-navigation/native';
import type { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import { focusManager, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { SourceErrorInfo } from '@/domain/forum/models';
import type { LinuxDoReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { notificationSources, sourceCatalog } from '@/domain/forum/sourceCatalog';
import type { ForumNotification, NotificationCategory } from '@/domain/notifications/models';
import { notificationPageError } from '@/domain/notifications/notificationQuality';
import type { MainTabParamList, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { errorMessage } from '@/platform/network/errors';
import { RequestCanceledError } from '@/platform/network/request';
import { forumQueryKeys } from '@/platform/query/serverState';
import { resumeExactQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { notificationErrorAction, sortNotifications } from './notificationPresentation';
import {
  commitNotificationSourceRetry,
  findNotificationSourceRetryTarget,
  resolveNotificationNextPage,
  type NotificationListPage,
  type NotificationPageParam
} from './notificationPagination';
import { NotificationsScreen, type NotificationFilterSource } from './NotificationScreens';
import { useNotificationRouteRuntime } from './NotificationRouteRuntime';

type NotificationMarkAllRun = {
  phase: 'confirming' | 'submitting';
  controller: AbortController;
};

type ConfirmedSourceRetryAdmission = {
  key: readonly unknown[];
  epoch: number;
  baselineSeq: number;
};

export function NotificationsRoute({
  navigation,
  route
}: CompositeScreenProps<
  BottomTabScreenProps<MainTabParamList, 'notifications'>,
  NativeStackScreenProps<RootStackParamList>
>) {
  const runtime = useNotificationRouteRuntime();
  const isFocused = useIsFocused();
  const appFocused = useSyncExternalStore(focusManager.subscribe, () => focusManager.isFocused());
  const setCenterVisible = runtime.setCenterVisible;
  const refreshSnapshots = runtime.refreshSnapshots;
  const queryClient = useQueryClient();
  const enabledSourcesKey = runtime.enabledNotificationSources.join('|');
  const [source, setSource] = useState<NotificationFilterSource>(() => {
    const requested = route.params?.source;
    return requested && runtime.enabledNotificationSources.includes(requested) ? requested : 'all';
  });
  const [selectedCategoryId, setCategoryId] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [markAllBusy, setMarkAllBusy] = useState(false);
  const markAllRef = useRef<{ phase: 'idle' } | NotificationMarkAllRun>({ phase: 'idle' });
  const [listReads] = useState(createNotificationListReads);
  const refreshing = useSyncExternalStore(listReads.subscribeRefresh, listReads.getRefreshing);
  const [listRecoveries] = useState(createNotificationRecoveryOwner);
  const latestRuntimeRef = useCommittedRef(runtime);
  const confirmedSourceRetries = useRef(new Map<NotificationSource, ConfirmedSourceRetryAdmission>());
  const observedAggregateActiveRef = useRef<{
    key: readonly unknown[] | null;
    active: NotificationSource[];
  }>({ key: null, active: [] });
  const previousSourceAuthRef = useRef<
    Partial<
      Record<
        NotificationSource,
        { identityKey: string | undefined; sessionEpoch: number; active: boolean; enabled: boolean }
      >
    >
  >({});
  const accountRetryRunRef = useRef<object | null>(null);
  const cancelMarkAll = useCallback(() => {
    const current = markAllRef.current;
    if (current.phase !== 'idle') current.controller.abort();
    markAllRef.current = { phase: 'idle' };
    setMarkAllBusy(false);
  }, []);
  useEffect(() => {
    const requested = route.params?.source;
    if (!requested) return;
    setSource(runtime.enabledNotificationSources.includes(requested) ? requested : 'all');
    setCategoryId('');
    const frame = requestAnimationFrame(() => navigation.setParams({ source: undefined }));
    return () => cancelAnimationFrame(frame);
  }, [enabledSourcesKey, navigation, route.params?.source, runtime.enabledNotificationSources]);
  useEffect(() => {
    if (source === 'all' || runtime.enabledNotificationSources.includes(source)) return;
    cancelMarkAll();
    listReads.invalidateScope();
    void queryClient.cancelQueries({ queryKey: forumQueryKeys.notifications(source) });
    setCategoryId('');
    setSource('all');
  }, [cancelMarkAll, enabledSourcesKey, queryClient, runtime.enabledNotificationSources, source, listReads]);
  useFocusEffect(
    useCallback(() => {
      setCenterVisible(true);
      void refreshSnapshots(undefined, { ifStale: true });
      return () => setCenterVisible(false);
    }, [refreshSnapshots, setCenterVisible])
  );
  const identityKey = source === 'all' ? runtime.identitySignature : runtime.identityKeys[source] || `${source}:none`;
  const selectedSourceEpoch = source === 'all' ? 0 : runtime.sessionEpochs[source];
  const sourceAvailable = source === 'all' ? runtime.activeSources.length > 0 : runtime.activeSources.includes(source);
  const categoriesQueryKey = useMemo(
    () => forumQueryKeys.notificationCategories({ source, identityKey }),
    [source, identityKey]
  );
  const categoriesQuery = useQuery<readonly NotificationCategory[]>({
    queryKey: categoriesQueryKey,
    enabled: runtime.ready && source !== 'all' && sourceAvailable && isFocused,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: (query) => query.state.data === undefined,
    queryFn: async ({ signal }) => {
      if (source === 'all') return [];
      if (!isFocused || !focusManager.isFocused() || signal.aborted) throw new RequestCanceledError();
      const blocked = runtime.getReadBlock(source);
      if (blocked) throw blocked;
      try {
        return await runtime.gateway.getCategories(source, identityKey, signal);
      } catch (error) {
        if (
          !signal.aborted &&
          focusManager.isFocused() &&
          latestRuntimeRef.current.enabledNotificationSources.includes(source) &&
          latestRuntimeRef.current.identityKeys[source] === runtime.identityKeys[source] &&
          latestRuntimeRef.current.sessionEpochs[source] === runtime.sessionEpochs[source]
        )
          runtime.reportReadError(source, sourceErrorFromUnknown(source, error), runtime.sessionEpochs[source]);
        throw error;
      }
    }
  });
  const categories = useMemo(
    () => (source === 'all' ? [] : categoriesQuery.data || []),
    [categoriesQuery.data, source]
  );
  const categoryId =
    source === 'all'
      ? ''
      : categories.find((category) => category.id === selectedCategoryId)?.id || categories[0]?.id || '';
  const retryCategories = source !== 'all' && (!categoryId || Boolean(categoriesQuery.error));
  const listQueryKey = useMemo(
    () =>
      forumQueryKeys.notificationList({
        source,
        categoryId: source === 'all' ? null : categoryId,
        identityKey,
        unreadOnly
      }),
    [categoryId, identityKey, source, unreadOnly]
  );
  const listReadFilter = useMemo<NotificationListReadFilter>(
    () => ({
      source,
      categoryId: source === 'all' ? '' : categoryId,
      unreadOnly,
      queryKey: listQueryKey
    }),
    [categoryId, listQueryKey, source, unreadOnly]
  );
  const listReadFilterRef = useCommittedRef(listReadFilter);
  const activeList = useMemo(
    () =>
      isFocused && runtime.ready
        ? { queryKey: listQueryKey, categoriesKey: source === 'all' ? null : categoriesQueryKey, sourceAvailable }
        : null,
    [categoriesQueryKey, isFocused, listQueryKey, runtime.ready, source, sourceAvailable]
  );
  const activeListRef = useCommittedRef(activeList);
  const currentList = useCallback(
    () => (activeListRef.current === activeList && focusManager.isFocused() ? activeList : null),
    [activeList, activeListRef]
  );
  const readScopeAccess = useCallback((): NotificationListScopeAccess => {
    const currentActive = activeListRef.current;
    return {
      focused: Boolean(currentActive),
      appFocused: focusManager.isFocused(),
      ready: latestRuntimeRef.current.ready,
      queryKey: currentActive?.queryKey ?? null
    };
  }, [activeListRef, latestRuntimeRef]);
  const readSourceAccess = useCallback(
    (candidate: NotificationSource): NotificationSourceAccessCheck => {
      const latestRuntime = latestRuntimeRef.current;
      return {
        ...readScopeAccess(),
        enabled: latestRuntime.enabledNotificationSources.includes(candidate),
        active: latestRuntime.activeSources.includes(candidate),
        identityKey: latestRuntime.identityKeys[candidate],
        sessionEpoch: latestRuntime.sessionEpochs[candidate]
      };
    },
    [latestRuntimeRef, readScopeAccess]
  );
  useLayoutEffect(
    () => () => {
      cancelMarkAll();
      listReads.invalidateScope();
    },
    [
      cancelMarkAll,
      identityKey,
      selectedSourceEpoch,
      source,
      categoryId,
      unreadOnly,
      isFocused,
      runtime.ready,
      sourceAvailable,
      listReads
    ]
  );
  useLayoutEffect(() => {
    const prev = previousSourceAuthRef.current;
    const next: typeof prev = {};
    for (const candidate of notificationSources) {
      const current = {
        identityKey: runtime.identityKeys[candidate],
        sessionEpoch: runtime.sessionEpochs[candidate],
        active: runtime.activeSources.includes(candidate),
        enabled: runtime.enabledNotificationSources.includes(candidate)
      };
      const before = prev[candidate];
      if (
        before &&
        (before.identityKey !== current.identityKey ||
          before.sessionEpoch !== current.sessionEpoch ||
          (before.active && !current.active) ||
          (before.enabled && !current.enabled))
      ) {
        listReads.invalidateSource(candidate);
      }
      next[candidate] = current;
    }
    previousSourceAuthRef.current = next;
  }, [
    enabledSourcesKey,
    listReads,
    runtime.activeSources,
    runtime.enabledNotificationSources,
    runtime.identityKeys,
    runtime.sessionEpochs
  ]);
  useEffect(
    () => () => {
      accountRetryRunRef.current = null;
      listRecoveries.cancel();
    },
    [source, categoryId, unreadOnly, isFocused, listRecoveries]
  );
  useEffect(
    () =>
      focusManager.subscribe((focused) => {
        if (!focused) {
          accountRetryRunRef.current = null;
          confirmedSourceRetries.current.clear();
          listReads.invalidateScope();
          if (listRecoveries.pending) listRecoveries.cancel();
          const visit = activeListRef.current;
          if (visit) {
            void queryClient.cancelQueries({ queryKey: visit.queryKey, exact: true });
            if (visit.categoriesKey) void queryClient.cancelQueries({ queryKey: visit.categoriesKey, exact: true });
          }
        }
      }),
    [activeListRef, listReads, listRecoveries, queryClient]
  );
  const listQuery = useInfiniteQuery<
    NotificationRefreshPage,
    Error,
    InfiniteData<NotificationListPage, NotificationPageParam>,
    ReturnType<typeof forumQueryKeys.notificationList>,
    NotificationPageParam
  >({
    queryKey: listQueryKey,
    enabled: runtime.ready && sourceAvailable && isFocused && (source === 'all' || Boolean(categoryId)),
    staleTime: 0,
    // Resume a canceled first read without rereading loaded history on an AppState change.
    refetchOnWindowFocus: (query) => query.state.data === undefined,
    refetchInterval: (query) =>
      isFocused &&
      (query.state.data?.pages.length || 0) <= 1 &&
      (source === 'all'
        ? runtime.activeSources.some((candidate) => !runtime.getReadBlock(candidate))
        : !runtime.getReadBlock(source))
        ? 60_000
        : false,
    refetchIntervalInBackground: false,
    initialPageParam: {} as NotificationPageParam,
    structuralSharing: (previous, incoming) =>
      mergeRefreshedNotificationPages(previous, incoming, source, listReads.newerSourceRetry),
    queryFn: async ({ pageParam, signal }): Promise<NotificationRefreshPage> => {
      if (!isFocused || !focusManager.isFocused() || signal.aborted) throw new RequestCanceledError();
      const launchRuntime = latestRuntimeRef.current;
      const isInitialPage = source === 'all' ? !pageParam.allCursors : !pageParam.sourceCursor;
      const fetchDirection = queryClient.getQueryState(listQueryKey)?.fetchMeta?.fetchMore?.direction;
      const mode = isInitialPage || fetchDirection !== 'forward' ? 'full-chain' : 'pagination';
      if (source === 'all') {
        const paginationCursors = pageParam.allCursors;
        const blockedSources = launchRuntime.activeSources.filter((candidate) =>
          Boolean(launchRuntime.getReadBlock(candidate))
        );
        const querySources = launchRuntime.activeSources.filter(
          (candidate) =>
            !blockedSources.includes(candidate) && (!paginationCursors || paginationCursors[candidate] != null)
        );
        const sourceAuthorities: Partial<Record<NotificationSource, NotificationSourceAuthority>> = {};
        for (const candidate of querySources) {
          const candidateIdentity = launchRuntime.identityKeys[candidate];
          if (candidateIdentity) {
            sourceAuthorities[candidate] = {
              identityKey: candidateIdentity,
              sessionEpoch: launchRuntime.sessionEpochs[candidate]
            };
          }
        }
        const ticket = listReads.beginQueryRead({
          mode,
          signal,
          filter: listReadFilter,
          requestedSources: querySources,
          sourceAuthorities,
          cursor: pageParam
        });
        const page = await launchRuntime.gateway.listAllPage({
          cursors: paginationCursors,
          limit: 30,
          signal,
          sources: querySources,
          unreadOnly
        });
        if (signal.aborted) throw new RequestCanceledError();
        if (!listReads.isScopeCurrent(ticket, readScopeAccess())) {
          void queryClient.cancelQueries({ queryKey: listQueryKey, exact: true });
          throw new RequestCanceledError();
        }
        const commitRuntime = latestRuntimeRef.current;
        const previous =
          queryClient.getQueryData<InfiniteData<NotificationListPage, NotificationPageParam>>(listQueryKey);
        const exactPrevIndex = previous
          ? previous.pageParams.findIndex((param) => JSON.stringify(param) === JSON.stringify(pageParam))
          : -1;
        const previousPageFor = (candidate: NotificationSource): NotificationListPage | undefined => {
          if (!previous?.pages.length) return undefined;
          if (isInitialPage) return previous.pages[0];
          if (exactPrevIndex >= 0) return previous.pages[exactPrevIndex];
          const requestedCursor = paginationCursors?.[candidate];
          if (requestedCursor != null) {
            const matchedIndex = previous.pageParams.findIndex(
              (param) => param.allCursors?.[candidate] === requestedCursor
            );
            if (matchedIndex >= 0) return previous.pages[matchedIndex];
          }
          return undefined;
        };
        const mergedItems: ForumNotification[] = [];
        const mergedErrors: Partial<Record<NotificationSource, SourceErrorInfo>> = {};
        const nextCursors: Partial<Record<NotificationSource, string | null>> = {};
        const mergedHistoryNotices: Partial<Record<NotificationSource, string>> = {};
        const retaining = new Set<NotificationSource>();
        const failures: NotificationListPage['errors'] = {};
        for (const candidate of commitRuntime.activeSources) {
          const prevPage = previousPageFor(candidate);
          const sourceOwnsRead =
            querySources.includes(candidate) &&
            listReads.ownsSourceRead(ticket, candidate, readSourceAccess(candidate));
          if (mode === 'full-chain') {
            if (!sourceOwnsRead) {
              if (isInitialPage || paginationCursors?.[candidate] != null) retaining.add(candidate);
              if (paginationCursors?.[candidate] === null) nextCursors[candidate] = null;
              if (blockedSources.includes(candidate)) {
                const block = commitRuntime.getReadBlock(candidate);
                if (block) {
                  mergedErrors[candidate] = block;
                  if (isInitialPage) failures[candidate] = block;
                }
              }
              continue;
            }
            const quality = page.qualities[candidate];
            if (quality === 'invalid' || quality === 'partial') {
              retaining.add(candidate);
              const error = page.errors[candidate];
              if (error && !listReads.newerSourceRetry(ticket, candidate)) {
                commitRuntime.reportReadError(candidate, error, ticket.sourceAuthorities[candidate]!.sessionEpoch);
                mergedErrors[candidate] = error;
                failures[candidate] = error;
                if (quality === 'partial') mergedItems.push(...page.items.filter((item) => item.source === candidate));
              }
              continue;
            }
          }
          if (sourceOwnsRead) {
            const error = page.errors[candidate];
            if (error) {
              if (mode !== 'full-chain' || !listReads.newerSourceRetry(ticket, candidate)) {
                commitRuntime.reportReadError(candidate, error, ticket.sourceAuthorities[candidate]!.sessionEpoch);
              }
              mergedErrors[candidate] = error;
            }
            if (page.qualities[candidate] === 'invalid') {
              if (prevPage) {
                mergedItems.push(...prevPage.items.filter((item) => item.source === candidate));
                if (prevPage.historyNotices?.[candidate]) {
                  mergedHistoryNotices[candidate] = prevPage.historyNotices[candidate]!;
                }
              }
              nextCursors[candidate] = page.nextCursors[candidate] ?? null;
            } else {
              mergedItems.push(...page.items.filter((item) => item.source === candidate));
              nextCursors[candidate] = page.nextCursors[candidate] ?? null;
            }
          } else {
            if (!isInitialPage && paginationCursors?.[candidate] === null) {
              nextCursors[candidate] = null;
              continue;
            }
            if (!isInitialPage && paginationCursors?.[candidate] === undefined) {
              if (prevPage) {
                mergedItems.push(...prevPage.items.filter((item) => item.source === candidate));
                if (prevPage.errors[candidate]) mergedErrors[candidate] = prevPage.errors[candidate]!;
                if (prevPage.historyNotices?.[candidate]) {
                  mergedHistoryNotices[candidate] = prevPage.historyNotices[candidate]!;
                }
                if (prevPage.nextPage.allCursors && candidate in prevPage.nextPage.allCursors) {
                  nextCursors[candidate] = prevPage.nextPage.allCursors[candidate];
                }
              } else if (mode === 'pagination') {
                const prevTailCursor = previous?.pages.at(-1)?.nextPage.allCursors?.[candidate];
                if (prevTailCursor !== undefined) nextCursors[candidate] = prevTailCursor;
              }
              continue;
            }
            if (prevPage) {
              mergedItems.push(...prevPage.items.filter((item) => item.source === candidate));
              if (prevPage.errors[candidate]) mergedErrors[candidate] = prevPage.errors[candidate]!;
              if (prevPage.historyNotices?.[candidate]) {
                mergedHistoryNotices[candidate] = prevPage.historyNotices[candidate]!;
              }
              if (prevPage.nextPage.allCursors && candidate in prevPage.nextPage.allCursors) {
                nextCursors[candidate] = prevPage.nextPage.allCursors[candidate];
              }
            }
            if (!mergedErrors[candidate] && blockedSources.includes(candidate)) {
              const currentBlock = commitRuntime.getReadBlock(candidate);
              if (currentBlock) mergedErrors[candidate] = currentBlock;
            }
          }
        }
        return {
          items: mergedItems,
          errors: mergedErrors,
          hasMore: Object.values(nextCursors).some((cursor) => cursor != null),
          nextPage: { allCursors: nextCursors } satisfies NotificationPageParam,
          ...(mode === 'full-chain' ? { [refreshPage]: { ticket, retaining, failures } } : {}),
          ...(Object.keys(mergedHistoryNotices).length ? { historyNotices: mergedHistoryNotices } : {})
        };
      }
      let ticket: NotificationListReadTicket | null = null;
      const trackRefresh = (data: NotificationListPage): NotificationRefreshPage =>
        ticket && mode === 'full-chain'
          ? { ...data, [refreshPage]: { ticket, retaining: new Set(), failures: {} } }
          : data;
      try {
        const blocked = launchRuntime.getReadBlock(source);
        if (blocked) throw blocked;
        const expectedSourceIdentity = launchRuntime.identityKeys[source] || identityKey;
        ticket = listReads.beginQueryRead({
          mode,
          signal,
          filter: listReadFilter,
          requestedSources: [source],
          sourceAuthorities: {
            [source]: {
              identityKey: expectedSourceIdentity,
              sessionEpoch: launchRuntime.sessionEpochs[source]
            }
          },
          cursor: pageParam.sourceCursor
        });
        const page = await launchRuntime.gateway.listPage(source, {
          categoryId,
          cursor: pageParam.sourceCursor,
          expectedIdentityKey: identityKey,
          limit: 30,
          signal,
          unreadOnly
        });
        if (signal.aborted) throw new RequestCanceledError();
        if (!listReads.isScopeCurrent(ticket, readScopeAccess())) {
          void queryClient.cancelQueries({ queryKey: listQueryKey, exact: true });
          throw new RequestCanceledError();
        }
        const qualityError = notificationPageError(page.quality);
        if (page.quality === 'invalid') throw qualityError;
        const commitRuntime = latestRuntimeRef.current;
        if (!listReads.ownsSourceRead(ticket, source, readSourceAccess(source))) {
          const previous =
            queryClient.getQueryData<InfiniteData<NotificationListPage, NotificationPageParam>>(listQueryKey);
          const previousPage =
            previous?.pages[
              isInitialPage
                ? 0
                : previous.pageParams.findIndex((param) => param.sourceCursor === pageParam.sourceCursor)
            ];
          return trackRefresh(
            previousPage || {
              items: [],
              errors: {},
              hasMore: false,
              nextPage: {} satisfies NotificationPageParam
            }
          );
        }
        const errors: Partial<Record<NotificationSource, SourceErrorInfo>> = {};
        if (qualityError && (mode !== 'full-chain' || !listReads.newerSourceRetry(ticket, source))) {
          errors[source] = sourceErrorFromUnknown(source, qualityError);
          commitRuntime.reportReadError(source, errors[source], ticket.sourceAuthorities[source]!.sessionEpoch);
        }
        return trackRefresh({
          items: page.items,
          errors,
          hasMore: page.hasMore && !qualityError,
          nextPage: { sourceCursor: page.cursor } satisfies NotificationPageParam,
          historyNotices: page.historyNotice ? { [source]: page.historyNotice } : {}
        });
      } catch (error) {
        if (signal.aborted || error instanceof RequestCanceledError) throw error;
        if (ticket && !listReads.isScopeCurrent(ticket, readScopeAccess())) {
          void queryClient.cancelQueries({ queryKey: listQueryKey, exact: true });
          throw new RequestCanceledError();
        }
        const previous =
          queryClient.getQueryData<InfiniteData<NotificationListPage, NotificationPageParam>>(listQueryKey);
        const previousPage =
          previous?.pages[
            isInitialPage ? 0 : previous.pageParams.findIndex((param) => param.sourceCursor === pageParam.sourceCursor)
          ];
        if (ticket && !listReads.ownsSourceRead(ticket, source, readSourceAccess(source))) {
          return trackRefresh(
            previousPage || {
              items: [],
              errors: {},
              hasMore: false,
              nextPage: {} satisfies NotificationPageParam
            }
          );
        }
        const info = sourceErrorFromUnknown(source, error);
        const commitRuntime = latestRuntimeRef.current;
        if (ticket && (mode !== 'full-chain' || !listReads.newerSourceRetry(ticket, source))) {
          commitRuntime.reportReadError(source, info, ticket.sourceAuthorities[source]!.sessionEpoch);
        } else if (
          !ticket &&
          activeListRef.current?.queryKey === listQueryKey &&
          focusManager.isFocused() &&
          commitRuntime.enabledNotificationSources.includes(source)
        ) {
          commitRuntime.reportReadError(source, info, commitRuntime.sessionEpochs[source]);
        }
        return trackRefresh({
          items: previousPage?.items || [],
          errors: { [source]: info },
          hasMore: false,
          nextPage: {} satisfies NotificationPageParam,
          historyNotices: previousPage?.historyNotices
        });
      }
    },
    getNextPageParam: (lastPage, pages, _pageParam, allPageParams) =>
      resolveNotificationNextPage({ source, ...lastPage, consumedPages: allPageParams, retainedFailures: pages })
        .nextPage
  });
  useEffect(() => {
    if (isFocused) return;
    void queryClient.cancelQueries({ queryKey: listQueryKey, exact: true, type: 'inactive' });
    if (source !== 'all')
      void queryClient.cancelQueries({ queryKey: categoriesQueryKey, exact: true, type: 'inactive' });
  }, [categoriesQueryKey, isFocused, listQueryKey, queryClient, source]);
  useEffect(
    () => () => {
      void queryClient.cancelQueries({ queryKey: listQueryKey, exact: true, type: 'inactive' });
      if (source !== 'all')
        void queryClient.cancelQueries({ queryKey: categoriesQueryKey, exact: true, type: 'inactive' });
    },
    [categoriesQueryKey, listQueryKey, queryClient, source]
  );
  const items = useMemo(() => {
    const unique = new Map<string, ForumNotification>();
    listQuery.data?.pages.forEach((page) => {
      page.items.forEach((item) => unique.set(`${item.source}:${item.id}`, item));
    });
    return sortNotifications([...unique.values()]);
  }, [listQuery.data]);
  const fetchNextPage = listQuery.fetchNextPage;
  const hasNextPage = listQuery.hasNextPage;
  const isFetchingNextPage = listQuery.isFetchingNextPage;
  const autoPageAvailable = (listQuery.data?.pages.length ?? 0) < 3;
  const loadMore = useCallback(() => {
    const visit = currentList();
    if (!visit?.sourceAvailable || !hasNextPage || listReads.getRefreshing()) return;
    const current = queryClient.getQueryState(visit.queryKey);
    if (!current?.data || current.data !== listQuery.data) return;
    const fetchingNextPage = current?.fetchStatus !== 'idle' && current?.fetchMeta?.fetchMore?.direction === 'forward';
    if (!fetchingNextPage) void fetchNextPage();
  }, [currentList, fetchNextPage, hasNextPage, listQuery.data, listReads, queryClient]);
  useEffect(() => {
    if (
      source === 'all' ||
      !isFocused ||
      !appFocused ||
      items.length ||
      !hasNextPage ||
      isFetchingNextPage ||
      !autoPageAvailable
    ) {
      return;
    }
    loadMore();
  }, [
    loadMore,
    autoPageAvailable,
    hasNextPage,
    isFetchingNextPage,
    isFocused,
    appFocused,
    items.length,
    listQuery.data?.pages.length,
    refreshing,
    runtime.ready,
    source,
    sourceAvailable
  ]);
  const errors = useMemo(() => {
    const result: Partial<Record<NotificationSource, SourceErrorInfo>> = Object.assign(
      {},
      ...(listQuery.data?.pages.map((page) => page.errors) || [])
    );
    listQuery.data?.pages.forEach((page, index) => {
      const { repeatedSources } = resolveNotificationNextPage({
        source,
        ...page,
        consumedPages: listQuery.data.pageParams.slice(0, index + 1)
      });
      for (const candidate of repeatedSources) {
        result[candidate] ||= sourceErrorFromUnknown(candidate, new Error('来源返回了重复的消息分页，请重试该站。'));
      }
    });
    if (source !== 'all' && categoriesQuery.error) {
      result[source] = sourceErrorFromUnknown(source, categoriesQuery.error);
    }
    for (const candidate of runtime.enabledNotificationSources) {
      if (source !== 'all' && source !== candidate) continue;
      const block = runtime.getReadBlock(candidate);
      if (block) result[candidate] = block;
      const cleanup = runtime.sourceCleanupFailures[candidate];
      if (cleanup) result[candidate] = { kind: 'ordinary', message: cleanup.message };
    }
    Object.keys(result).forEach((candidate) => {
      if (!runtime.enabledNotificationSources.includes(candidate as NotificationSource)) {
        delete result[candidate as NotificationSource];
      }
    });
    return result;
  }, [categoriesQuery.error, listQuery.data, runtime, source]);
  const historyNotices = useMemo<Partial<Record<NotificationSource, string>>>(
    () => Object.assign({}, ...(listQuery.data?.pages.map((page) => page.historyNotices) || [])),
    [listQuery.data]
  );
  const pagination = useMemo(() => {
    const lastPage = listQuery.data?.pages.at(-1);
    const result: Partial<Record<NotificationSource, 'more' | 'complete'>> = {};
    if (!lastPage) return result;
    if (source !== 'all') {
      if (!errors[source]) result[source] = lastPage.hasMore ? 'more' : 'complete';
      return result;
    }
    for (const candidate of runtime.activeSources) {
      const cursor = lastPage.nextPage.allCursors?.[candidate];
      if (!errors[candidate] && cursor !== undefined) result[candidate] = cursor === null ? 'complete' : 'more';
    }
    return result;
  }, [errors, listQuery.data, runtime.activeSources, source]);
  const refetch = listQuery.refetch;
  const refetchCategories = categoriesQuery.refetch;
  const refresh = useCallback(() => {
    const visit = currentList();
    if (!visit?.sourceAvailable) return;
    const request = listReads.beginRefresh();
    if (!request) return;
    const listRead = source !== 'all' && !categoryId ? refetchCategories() : refetch();
    void Promise.allSettled([listRead, refreshSnapshots()]).finally(() => listReads.finishRefresh(request));
  }, [categoryId, currentList, listReads, refetch, refetchCategories, refreshSnapshots, source]);
  const aggregateSourceCovered = useCallback(
    (candidate: NotificationSource, baselineSeq: number) => {
      const latestRuntime = latestRuntimeRef.current;
      const expectedIdentityKey = latestRuntime.identityKeys[candidate];
      if (!expectedIdentityKey) return false;
      const authority: NotificationSourceAuthority = {
        identityKey: expectedIdentityKey,
        sessionEpoch: latestRuntime.sessionEpochs[candidate]
      };
      return listReads.sourceReadSeq(candidate, authority, listReadFilterRef.current) > baselineSeq;
    },
    [latestRuntimeRef, listReadFilterRef, listReads]
  );
  const retryReadSource = useCallback(
    async (candidate: NotificationSource, resumeSignal?: AbortSignal): Promise<LinuxDoReadResumeOutcome> => {
      const launchRuntime = latestRuntimeRef.current;
      const expectedIdentityKey = launchRuntime.identityKeys[candidate];
      const epoch = launchRuntime.sessionEpochs[candidate];
      if (
        !expectedIdentityKey ||
        !launchRuntime.activeSources.includes(candidate) ||
        !launchRuntime.enabledNotificationSources.includes(candidate) ||
        activeListRef.current?.queryKey !== listQueryKey ||
        resumeSignal?.aborted ||
        !focusManager.isFocused()
      ) {
        return 'stale';
      }
      const cached = queryClient.getQueryData<InfiniteData<NotificationListPage, NotificationPageParam>>(listQueryKey);
      const target = findNotificationSourceRetryTarget(cached, source, candidate);
      const { pageIndex, cursor: expectedCursor } = target;
      const ticket = listReads.beginSourceRetry({
        source: candidate,
        authority: { identityKey: expectedIdentityKey, sessionEpoch: epoch },
        filter: listReadFilter,
        pageIndex,
        cursor: expectedCursor
      });
      const { signal } = ticket;
      const abort = () => listReads.finishSourceRetry(ticket, 'aborted');
      resumeSignal?.addEventListener('abort', abort, { once: true });
      if (resumeSignal?.aborted) abort();
      const current = () =>
        !resumeSignal?.aborted && listReads.ownsSourceRead(ticket, candidate, readSourceAccess(candidate));
      const waitForListQueryIdle = async () => {
        while (current()) {
          const query = queryClient.getQueryCache().find({ queryKey: listQueryKey, exact: true });
          if (!query || query.state.fetchStatus !== 'fetching') return;
          await new Promise<void>((resolve) => {
            const finish = () => {
              unsubscribe();
              signal.removeEventListener('abort', finish);
              resolve();
            };
            const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
              if (event.query === query && (event.type === 'removed' || query.state.fetchStatus !== 'fetching')) {
                finish();
              }
            });
            signal.addEventListener('abort', finish, { once: true });
            if (query.state.fetchStatus !== 'fetching' || signal.aborted) finish();
          });
        }
      };
      try {
        if (!current()) return 'stale';
        let result: Parameters<typeof commitNotificationSourceRetry>[2] | undefined;
        try {
          if (retryCategories) {
            const categoryRead = {
              queryKey: categoriesQueryKey,
              queryFn: async () => {
                const categories = await launchRuntime.gateway.getCategories(candidate, expectedIdentityKey, signal);
                if (!current()) throw new RequestCanceledError();
                return categories;
              }
            };
            if (resumeSignal) {
              const resumed = await resumeExactQuery(queryClient, categoryRead, current, resumeSignal);
              if (resumed.kind === 'stale') return 'stale';
              if (resumed.kind === 'failed') throw resumed.error;
            } else {
              await queryClient.fetchQuery({ ...categoryRead, staleTime: 0 });
            }
          } else {
            const page = await launchRuntime.gateway.listPage(candidate, {
              ...(source === 'all' ? { cursor: expectedCursor } : { categoryId, cursor: expectedCursor }),
              expectedIdentityKey,
              limit: 30,
              signal,
              unreadOnly
            });
            const qualityError = notificationPageError(page.quality);
            if (page.quality === 'invalid') throw qualityError;
            result = { page, error: qualityError ? sourceErrorFromUnknown(candidate, qualityError) : undefined };
          }
        } catch (error) {
          result = { error: sourceErrorFromUnknown(candidate, error) };
        }
        if (!current()) return 'stale';
        const outcome = result;
        if (!retryCategories && outcome) {
          await waitForListQueryIdle();
          if (!current()) return 'stale';
          queryClient.setQueryData<InfiniteData<NotificationListPage, NotificationPageParam>>(listQueryKey, (data) =>
            commitNotificationSourceRetry(data, target, outcome)
          );
        }
        if (!current()) return 'stale';
        const latest = latestRuntimeRef.current;
        latest.clearReadBlock(candidate, epoch);
        const info = outcome?.error;
        if (!info) return 'completed';
        latest.reportReadError(candidate, info, epoch);
        return info.kind === 'verification-required' ? 'verification-required' : 'failed';
      } finally {
        resumeSignal?.removeEventListener('abort', abort);
        listReads.finishSourceRetry(ticket);
      }
    },
    [
      activeListRef,
      retryCategories,
      categoriesQueryKey,
      categoryId,
      latestRuntimeRef,
      listQueryKey,
      listReadFilter,
      listReads,
      queryClient,
      readSourceAccess,
      source,
      unreadOnly
    ]
  );
  const retryReadSourceRef = useCommittedRef(retryReadSource);
  const settleConfirmedAggregateSource = useCallback(
    async (candidate: NotificationSource, epoch: number, baselineSeq: number) => {
      const latestRuntime = latestRuntimeRef.current;
      const currentKey = activeListRef.current?.queryKey;
      if (
        !currentKey ||
        !focusManager.isFocused() ||
        !latestRuntime.enabledNotificationSources.includes(candidate) ||
        latestRuntime.sessionEpochs[candidate] !== epoch
      ) {
        return;
      }
      const fetching = queryClient.isFetching({ queryKey: currentKey, exact: true }) > 0;
      const cached = queryClient.getQueryData<InfiniteData<NotificationListPage, NotificationPageParam>>(currentKey);
      if (!latestRuntime.activeSources.includes(candidate) || fetching || !cached?.pages[0]) {
        confirmedSourceRetries.current.set(candidate, {
          key: currentKey,
          epoch,
          baselineSeq
        });
        return;
      }
      if (aggregateSourceCovered(candidate, baselineSeq)) return;
      await retryReadSourceRef.current(candidate);
    },
    [activeListRef, aggregateSourceCovered, latestRuntimeRef, queryClient, retryReadSourceRef]
  );
  useEffect(() => {
    if (!isFocused || !runtime.ready || source !== 'all') {
      observedAggregateActiveRef.current = { key: null, active: [] };
    } else if (observedAggregateActiveRef.current.key !== listQueryKey) {
      observedAggregateActiveRef.current = { key: listQueryKey, active: [...runtime.activeSources] };
    } else {
      const previousActive = observedAggregateActiveRef.current.active;
      if (previousActive.length > 0 && focusManager.isFocused()) {
        for (const candidate of runtime.activeSources) {
          if (
            !previousActive.includes(candidate) &&
            !runtime.getReadBlock(candidate) &&
            !confirmedSourceRetries.current.has(candidate) &&
            !aggregateSourceCovered(candidate, 0)
          ) {
            confirmedSourceRetries.current.set(candidate, {
              key: listQueryKey,
              epoch: runtime.sessionEpochs[candidate],
              baselineSeq: 0
            });
          }
        }
      }
      observedAggregateActiveRef.current.active = [...runtime.activeSources];
    }
    const fetching = listQuery.isFetching || queryClient.isFetching({ queryKey: listQueryKey, exact: true }) > 0;
    const cached = queryClient.getQueryData<InfiniteData<NotificationListPage, NotificationPageParam>>(listQueryKey);
    for (const [candidate, admission] of confirmedSourceRetries.current) {
      if (
        !isFocused ||
        !focusManager.isFocused() ||
        !runtime.ready ||
        admission.key !== listQueryKey ||
        runtime.sessionEpochs[candidate] !== admission.epoch ||
        !runtime.enabledNotificationSources.includes(candidate)
      ) {
        confirmedSourceRetries.current.delete(candidate);
      } else if (runtime.activeSources.includes(candidate) && !fetching) {
        if (source === 'all' && !cached?.pages[0]) continue;
        confirmedSourceRetries.current.delete(candidate);
        if (source === 'all' && aggregateSourceCovered(candidate, admission.baselineSeq)) continue;
        void retryReadSource(candidate);
      }
    }
  }, [
    aggregateSourceCovered,
    isFocused,
    listQuery.dataUpdatedAt,
    listQuery.isFetching,
    listQueryKey,
    queryClient,
    retryReadSource,
    runtime,
    source
  ]);
  const retrySource = useCallback(
    (candidate: NotificationSource, aggregateBaselineSeq?: number) => {
      if (
        !currentList() ||
        !focusManager.isFocused() ||
        !runtime.enabledNotificationSources.includes(candidate) ||
        listRecoveries.pending
      )
        return;
      const cleanup = runtime.sourceCleanupFailures[candidate];
      if (cleanup) return cleanup.retry();
      const intent = listRecoveries.begin();
      if (!intent) return;
      const epoch = runtime.sessionEpochs[candidate];
      const expectedIdentityKey = runtime.identityKeys[candidate];
      const wasActive = runtime.activeSources.includes(candidate);
      const startKey = listQueryKey;
      const baselineSeq = aggregateBaselineSeq ?? listReads.currentSeq;
      const startSourceSeq = expectedIdentityKey
        ? listReads.sourceReadSeq(candidate, { identityKey: expectedIdentityKey, sessionEpoch: epoch }, listReadFilter)
        : 0;
      const surfaceCurrent = () =>
        listRecoveries.current(intent) &&
        focusManager.isFocused() &&
        latestRuntimeRef.current.enabledNotificationSources.includes(candidate);
      const current = () =>
        surfaceCurrent() &&
        latestRuntimeRef.current.sessionEpochs[candidate] === epoch &&
        (!expectedIdentityKey || latestRuntimeRef.current.identityKeys[candidate] === expectedIdentityKey);
      const recovery: ReadRecovery = {
        queryKey: retryCategories ? categoriesQueryKey : listQueryKey,
        explicit: true,
        isCurrent: current,
        cancel: () => {
          if (listRecoveries.current(intent)) listRecoveries.cancel();
        },
        resume: (signal) => (current() ? retryReadSourceRef.current(candidate, signal) : Promise.resolve('stale'))
      };
      return (async () => {
        let info = errors[candidate];
        if (notificationErrorAction(info) === '重试') {
          const result = await runtime.reconcileAccountStatus(candidate);
          if (result.status === 'anonymous' && surfaceCurrent()) {
            await runtime.openAccountSurface(candidate, '登录已失效，请重新登录。');
            return;
          }
          if (!current()) return;
          if (result.status === 'unknown') {
            if (result.errorInfo.kind !== 'verification-required') {
              runtime.notify(`${info?.message || '消息读取失败'}；账号状态暂不可确认：${result.error}`);
              return;
            }
            info = result.errorInfo;
            runtime.reportReadError(candidate, info, epoch);
          } else if (result.status !== 'same') return;
          else if (source === 'all' && !wasActive) {
            const currentKey = activeListRef.current?.queryKey;
            if (!currentKey) return;
            await settleConfirmedAggregateSource(candidate, epoch, currentKey === startKey ? baselineSeq : 0);
            return;
          }
        }
        if (!current()) return;
        if (info && notificationErrorAction(info) !== '重试') {
          await runtime.openAccountSurface(
            candidate,
            info.message,
            info.kind === 'verification-required' ? recovery : undefined
          );
        } else if (
          !wasActive ||
          !expectedIdentityKey ||
          listReads.sourceReadSeq(
            candidate,
            { identityKey: expectedIdentityKey, sessionEpoch: epoch },
            listReadFilter
          ) === startSourceSeq
        ) {
          await retryReadSourceRef.current(candidate);
        }
      })()
        .catch((error) => {
          if (current()) runtime.notify(errorMessage(error));
        })
        .finally(() => {
          listRecoveries.settled(intent);
        });
    },
    [
      activeListRef,
      retryCategories,
      categoriesQueryKey,
      currentList,
      errors,
      latestRuntimeRef,
      listQueryKey,
      listReadFilter,
      listReads,
      retryReadSourceRef,
      runtime,
      settleConfirmedAggregateSource,
      source,
      listRecoveries
    ]
  );
  const selectedSourcesKey =
    source === 'all' ? enabledSourcesKey : runtime.enabledNotificationSources.includes(source) ? source : '';
  const selectedSessionEpochsKey = useMemo(() => {
    const selected = selectedSourcesKey ? (selectedSourcesKey.split('|') as NotificationSource[]) : [];
    return selected.map((candidate) => `${candidate}:${runtime.sessionEpochs[candidate]}`).join('|');
  }, [runtime.sessionEpochs, selectedSourcesKey]);
  const accountRetryAccessKey = useMemo(() => {
    const selected = selectedSourcesKey ? (selectedSourcesKey.split('|') as NotificationSource[]) : [];
    return [
      enabledSourcesKey,
      identityKey,
      ...selected.map((candidate) => {
        const session = runtime.sessions[candidate];
        return [
          candidate,
          runtime.identityKeys[candidate] || 'none',
          session.currentUser?.id || 'none',
          runtime.sessionEpochs[candidate],
          runtime.activeSources.includes(candidate) ? '1' : '0',
          session.isLoggedIn ? '1' : '0',
          session.identityTrust,
          session.isVerifying ? '1' : '0'
        ].join(':');
      })
    ].join('|');
  }, [
    enabledSourcesKey,
    identityKey,
    runtime.activeSources,
    runtime.identityKeys,
    runtime.sessionEpochs,
    runtime.sessions,
    selectedSourcesKey
  ]);
  const accountRetryBatchScope = useMemo(
    () => (isFocused && runtime.ready ? { source, categoryId, unreadOnly, enabledSourcesKey } : null),
    [categoryId, enabledSourcesKey, isFocused, runtime.ready, source, unreadOnly]
  );
  const accountRetryBatchScopeRef = useCommittedRef(accountRetryBatchScope);
  const accountRetryScope = useMemo(
    () =>
      accountRetryBatchScope
        ? {
            batch: accountRetryBatchScope,
            accessKey: accountRetryAccessKey,
            sourceAvailable
          }
        : null,
    [accountRetryAccessKey, accountRetryBatchScope, sourceAvailable]
  );
  const accountRetryScopeRef = useCommittedRef(accountRetryScope);
  useEffect(
    () => () => {
      accountRetryRunRef.current = null;
    },
    [accountRetryBatchScope, selectedSessionEpochsKey]
  );
  const latestRetryStateRef = useCommittedRef({
    listQueryKey,
    retrySource
  });
  const markAll = useCallback(() => {
    if (
      markAllRef.current.phase !== 'idle' ||
      !currentList()?.sourceAvailable ||
      source === 'all' ||
      source === 'yaohuo' ||
      !runtime.enabledNotificationSources.includes(source) ||
      !runtime.activeSources.includes(source) ||
      categoryId !== categories[0]?.id
    ) {
      return;
    }
    const expectedIdentityKey = runtime.identityKeys[source];
    if (!expectedIdentityKey) return;
    const controller = new AbortController();
    const run: NotificationMarkAllRun = { phase: 'confirming', controller };
    markAllRef.current = run;
    const cancelConfirmation = () => {
      if (markAllRef.current === run && run.phase === 'confirming') cancelMarkAll();
    };
    Alert.alert(
      '全部标记为已读',
      `将 ${sourceCatalog[source].label} ${source === 'linuxdo' ? '现有通知' : '现有消息'}全部标记为已读？`,
      [
        {
          text: '取消',
          style: 'cancel',
          onPress: cancelConfirmation
        },
        {
          text: '确认',
          onPress: () => {
            if (
              !currentList()?.sourceAvailable ||
              run.phase !== 'confirming' ||
              markAllRef.current !== run ||
              controller.signal.aborted
            )
              return;
            run.phase = 'submitting';
            setMarkAllBusy(true);
            void runtime.gateway
              .markAllRead(source, expectedIdentityKey, controller.signal)
              .then((result) => {
                if (markAllRef.current !== run || controller.signal.aborted) return;
                runtime.notify(result.confirmed ? '已按原站状态标记全部已读' : result.message || '原站未确认已读');
              })
              .catch((error) => {
                if (markAllRef.current === run && !controller.signal.aborted) {
                  const message = errorMessage(error);
                  if (source === 'linuxdo' && isLinuxDoCloudflareError(error)) {
                    const isCurrent = () =>
                      Boolean(currentList()?.sourceAvailable) &&
                      latestRuntimeRef.current.identityKeys.linuxdo === expectedIdentityKey &&
                      latestRuntimeRef.current.sessionEpochs.linuxdo === selectedSourceEpoch;
                    if (isCurrent()) void runtime.openAccountSurface(source, message, { kind: 'website', isCurrent });
                  } else runtime.notify(message);
                }
              })
              .finally(() => {
                if (markAllRef.current === run) {
                  markAllRef.current = { phase: 'idle' };
                  setMarkAllBusy(false);
                }
                return Promise.allSettled([
                  queryClient.invalidateQueries({ queryKey: [...forumQueryKeys.notifications(source), 'list'] }),
                  queryClient.invalidateQueries({ queryKey: [...forumQueryKeys.notifications('all'), 'list'] }),
                  runtime.refreshSnapshots({
                    source,
                    identityKey: expectedIdentityKey,
                    sessionEpoch: selectedSourceEpoch
                  })
                ]);
              });
          }
        }
      ],
      { cancelable: true, onDismiss: cancelConfirmation }
    );
  }, [
    cancelMarkAll,
    categories,
    categoryId,
    currentList,
    latestRuntimeRef,
    queryClient,
    runtime,
    selectedSourceEpoch,
    source
  ]);
  const changeSource = useCallback(
    (nextSource: NotificationFilterSource) => {
      if (nextSource === source) return;
      if (nextSource !== 'all' && !runtime.enabledNotificationSources.includes(nextSource)) return;
      setCategoryId('');
      setSource(nextSource);
    },
    [runtime.enabledNotificationSources, source]
  );
  const retryAccountStatus = useCallback(async () => {
    const startRuntime = latestRuntimeRef.current;
    if (
      !accountRetryScope ||
      accountRetryScopeRef.current !== accountRetryScope ||
      accountRetryScope.sourceAvailable ||
      !focusManager.isFocused() ||
      !startRuntime.ready ||
      accountRetryRunRef.current
    )
      return;
    const run = {};
    accountRetryRunRef.current = run;
    const startSource = accountRetryScope.batch.source;
    let baselineKey = latestRetryStateRef.current.listQueryKey;
    let baselineSeq = listReads.currentSeq;
    const candidates =
      startSource === 'all'
        ? startRuntime.enabledNotificationSources.filter(
            (candidate) => startRuntime.sessions[candidate].identityTrust === 'unknown'
          )
        : startRuntime.enabledNotificationSources.includes(startSource) &&
            startRuntime.sessions[startSource].identityTrust === 'unknown'
          ? [startSource]
          : [];
    const startEpochs = Object.fromEntries(
      candidates.map((candidate) => [candidate, startRuntime.sessionEpochs[candidate]])
    ) as Partial<Record<NotificationSource, number>>;
    const startIdentities = Object.fromEntries(
      candidates.map((candidate) => [candidate, startRuntime.identityKeys[candidate]])
    ) as Partial<Record<NotificationSource, string | undefined>>;
    const batchCurrent = () => {
      const latestRuntime = latestRuntimeRef.current;
      return (
        accountRetryRunRef.current === run &&
        accountRetryBatchScopeRef.current === accountRetryScope.batch &&
        focusManager.isFocused() &&
        latestRuntime.ready &&
        candidates.every(
          (candidate) =>
            latestRuntime.sessionEpochs[candidate] === startEpochs[candidate] &&
            (!startIdentities[candidate] || latestRuntime.identityKeys[candidate] === startIdentities[candidate])
        )
      );
    };
    try {
      for (const candidate of candidates) {
        if (!batchCurrent()) return;
        const latest = latestRetryStateRef.current;
        const latestRuntime = latestRuntimeRef.current;
        if (!latestRuntime.enabledNotificationSources.includes(candidate)) continue;
        if (latest.listQueryKey !== baselineKey) {
          baselineKey = latest.listQueryKey;
          baselineSeq = 0;
        }
        const session = latestRuntime.sessions[candidate];
        if (session.identityTrust === 'unknown') {
          await latest.retrySource(candidate, baselineSeq);
        } else if (startSource === 'all' && session.identityTrust === 'confirmed' && session.isLoggedIn) {
          await settleConfirmedAggregateSource(candidate, latestRuntime.sessionEpochs[candidate], baselineSeq);
        }
      }
    } finally {
      if (accountRetryRunRef.current === run) accountRetryRunRef.current = null;
    }
  }, [
    accountRetryBatchScopeRef,
    accountRetryScope,
    accountRetryScopeRef,
    latestRetryStateRef,
    latestRuntimeRef,
    listReads,
    settleConfirmedAggregateSource
  ]);
  return (
    <NotificationsScreen
      active={isFocused}
      initializationError={runtime.initializationError}
      storageReady={runtime.ready}
      onRetryInitialization={() => void runtime.retryInitialization()}
      activeSources={runtime.activeSources}
      categories={categories}
      categoryId={categoryId}
      errors={errors}
      enabledSources={runtime.enabledNotificationSources}
      fetchingMore={listQuery.isFetchingNextPage}
      hasMore={Boolean(listQuery.hasNextPage)}
      items={items}
      loading={(listQuery.isLoading || (source !== 'all' && categoriesQuery.isLoading)) && sourceAvailable}
      markAllBusy={markAllBusy}
      historyNotices={historyNotices}
      pagination={pagination}
      refreshing={refreshing}
      sessions={runtime.sessions}
      source={source}
      unreadOnly={unreadOnly}
      onChangeCategory={setCategoryId}
      onChangeSource={changeSource}
      onChangeUnreadOnly={setUnreadOnly}
      onItemPress={(notification) => {
        if (
          !navigation.isFocused() ||
          !runtime.enabledNotificationSources.includes(notification.source) ||
          !runtime.activeSources.includes(notification.source)
        ) {
          return;
        }
        const identityKey = runtime.identityKeys[notification.source];
        if (identityKey) navigation.navigate('NotificationDetail', { identityKey, notification });
      }}
      onLoadMore={loadMore}
      onLoginSource={(candidate) => {
        if (isFocused && runtime.enabledNotificationSources.includes(candidate)) {
          void runtime
            .openAccountSurface(candidate, '请登录并确认账号身份。')
            .catch((error) => runtime.notify(errorMessage(error)));
        }
      }}
      onMarkAll={markAll}
      onRefresh={refresh}
      onRetryAccountStatus={retryAccountStatus}
      onRetrySource={(candidate) => {
        void retrySource(candidate);
      }}
    />
  );
}
