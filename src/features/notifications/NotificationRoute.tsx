import { mergeRefreshedNotificationPages, refreshPage, type NotificationRefreshPage } from './notificationRefreshMerge';
import { createNotificationRecoveryOwner, retryNotificationRead } from './notificationRecoveryOwner';
import {
  createNotificationListReads,
  sameNotificationList,
  type NotificationListReadFilter,
  type NotificationListReadTicket,
  type NotificationListScopeAccess,
  type NotificationSourceAccessCheck,
  type NotificationSourceConfirmation,
  type NotificationSourceAuthority
} from './notificationListReads';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { subscribeBackground, useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useFocusEffect, useIsFocused, type CompositeScreenProps } from '@react-navigation/native';
import type { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import { focusManager, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { SourceErrorInfo } from '@/domain/forum/models';
import { accountCheck } from '@/domain/session/siteSessionState';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/forum/readRecovery';
import type { ForumNotification, NotificationCategory, NotificationPage } from '@/domain/notifications/models';
import { notificationPageError } from '@/domain/notifications/notificationQuality';
import type { MainTabParamList, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import { errorMessage } from '@/platform/network/errors';
import { RequestCanceledError } from '@/platform/network/request';
import { getQueryEntry, waitForQueryFetch } from '@/platform/query/queryEntry';
import { forumQueryKeys } from '@/platform/query/serverState';
import { resumeExactQuery } from '@/platform/query/useFirstPageInfiniteQuery';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { useNotificationMarkAll } from './useNotificationMarkAll';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { createNotificationPageProjection } from './notificationPresentation';
import {
  commitNotificationSourceRetry,
  findNotificationSourceRetryTarget,
  notificationPageFeedback,
  previousAggregateSourcePage,
  resolveNotificationNextPage,
  type NotificationListData,
  type NotificationListPage,
  type NotificationListSource,
  type NotificationPageParam
} from './notificationPagination';
import { NotificationsScreen } from './NotificationScreens';
import { useNotificationRouteRuntime } from './NotificationRouteRuntime';

const NOTIFICATION_PAGE_SIZE = 30;

function selectedNotificationSources(source: NotificationListSource, enabled: readonly NotificationSource[]) {
  if (source === 'all') return enabled;
  return enabled.includes(source) ? [source] : [];
}

function requestedNotificationSource(
  requested: NotificationSource | undefined,
  enabled: readonly NotificationSource[]
): NotificationListSource {
  return requested && enabled.includes(requested) ? requested : 'all';
}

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
  const enabledSourcesKey = runtime.visibleNotificationSources.join('|');
  const { notificationOpen } = runtime;
  const receipt = route.params?.openReceiptId;
  const requested =
    receipt && !notificationOpen.isCurrent(receipt, route.params?.source) ? undefined : route.params?.source;
  const [source, setSource] = useState<NotificationListSource>(() =>
    requestedNotificationSource(requested, runtime.visibleNotificationSources)
  );
  const [selectedCategoryId, setCategoryId] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [listReads] = useState(createNotificationListReads);
  const refreshing = useSyncExternalStore(listReads.subscribeRefresh, listReads.getRefreshing);
  const [listRecoveries] = useState(createNotificationRecoveryOwner);
  const latestRuntimeRef = useCommittedRef(runtime);
  const accountRetryRunRef = useRef<object | null>(null);
  useEffect(() => {
    if (!requested || (receipt && !notificationOpen.isCurrent(receipt, requested))) return;
    setSource(requestedNotificationSource(requested, latestRuntimeRef.current.visibleNotificationSources));
    setCategoryId('');
    if (receipt) return;
    const frame = requestAnimationFrame(() => navigation.setParams({ source: undefined }));
    return () => cancelAnimationFrame(frame);
  }, [latestRuntimeRef, navigation, notificationOpen, receipt, requested]);
  useEffect(() => {
    if (!receipt || !requested || source !== requested || !isFocused || !appFocused || !runtime.ready) return;
    if (!runtime.visibleNotificationSources.includes(requested)) return;
    const frame = requestAnimationFrame(() => {
      if (!navigation.isFocused() || !focusManager.isFocused() || !notificationOpen.isCurrent(receipt, requested))
        return;
      navigation.setParams({ source: undefined, openReceiptId: undefined });
      notificationOpen.arrived(receipt, requested);
    });
    return () => cancelAnimationFrame(frame);
  }, [
    appFocused,
    isFocused,
    navigation,
    notificationOpen,
    receipt,
    requested,
    runtime.ready,
    runtime.visibleNotificationSources,
    source
  ]);
  useEffect(() => {
    if (source === 'all' || runtime.visibleNotificationSources.includes(source)) return;
    setCategoryId('');
    setSource('all');
  }, [runtime.visibleNotificationSources, source]);
  useFocusEffect(
    useCallback(() => {
      setCenterVisible(true);
      return () => setCenterVisible(false);
    }, [setCenterVisible])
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
          latestRuntimeRef.current.visibleNotificationSources.includes(source) &&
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
    () => ({ source, queryKey: listQueryKey }),
    [listQueryKey, source]
  );
  const { selectedSessionEpochsKey, accountRetryAccessKey } = useMemo(() => {
    const epochs: string[] = [];
    const access = [enabledSourcesKey, identityKey];
    for (const candidate of selectedNotificationSources(source, runtime.visibleNotificationSources)) {
      const session = runtime.sessions[candidate];
      const epoch = runtime.sessionEpochs[candidate];
      epochs.push(`${candidate}:${epoch}`);
      access.push(
        [
          candidate,
          runtime.identityKeys[candidate] || 'none',
          session.currentUser?.id || 'none',
          epoch,
          runtime.activeSources.includes(candidate) ? '1' : '0',
          session.isLoggedIn ? '1' : '0',
          session.identityTrust,
          session.isVerifying ? '1' : '0'
        ].join(':')
      );
    }
    return { selectedSessionEpochsKey: epochs.join('|'), accountRetryAccessKey: access.join('|') };
  }, [
    enabledSourcesKey,
    identityKey,
    runtime.activeSources,
    runtime.visibleNotificationSources,
    runtime.identityKeys,
    runtime.sessionEpochs,
    runtime.sessions,
    source
  ]);
  const activeListRef = useCommittedRef(
    isFocused && runtime.ready
      ? { ...listReadFilter, categoriesKey: source === 'all' ? null : categoriesQueryKey, sourceAvailable }
      : null
  );
  const interactive = isFocused && runtime.ready && appFocused;
  const markAllSource =
    source !== 'all' &&
    source !== 'yaohuo' &&
    sourceAvailable &&
    runtime.visibleNotificationSources.includes(source) &&
    categoryId === categories[0]?.id
      ? source
      : null;
  const listScope = runtime.ready
    ? JSON.stringify([listQueryKey, selectedSessionEpochsKey, sourceAvailable, markAllSource])
    : null;
  const listVisit = useScopedVisit(interactive ? listScope : null);
  // Returning from detail keeps the same rows. Pending list actions expire as soon as the tab loses focus.
  const navigationVisit = useScopedVisit(appFocused ? listScope : null);
  const isRouteFocused = navigation.isFocused;
  const currentList = useCallback(
    (visit = listVisit) =>
      visit.isCurrent() && isRouteFocused?.() !== false && focusManager.isFocused() ? activeListRef.current : null,
    [activeListRef, isRouteFocused, listVisit]
  );
  const markAll = useNotificationMarkAll(markAllSource, listVisit, isRouteFocused);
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
        enabled: latestRuntime.visibleNotificationSources.includes(candidate),
        active: latestRuntime.activeSources.includes(candidate),
        identityKey: latestRuntime.identityKeys[candidate],
        sessionEpoch: latestRuntime.sessionEpochs[candidate]
      };
    },
    [latestRuntimeRef, readScopeAccess]
  );
  useLayoutEffect(
    () => () => {
      listReads.invalidateScope();
    },
    [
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
    if (interactive) listReads.updateSources(listReadFilter, runtime);
  }, [interactive, listReadFilter, listReads, runtime]);
  useEffect(
    () => () => {
      accountRetryRunRef.current = null;
      listRecoveries.cancel();
    },
    [source, categoryId, unreadOnly, isFocused, listRecoveries]
  );
  useEffect(
    () =>
      subscribeBackground(() => {
        accountRetryRunRef.current = null;
        listReads.invalidateScope();
        if (listRecoveries.pending) listRecoveries.cancel();
        const visit = activeListRef.current;
        if (visit) {
          void queryClient.cancelQueries({ queryKey: visit.queryKey, exact: true });
          if (visit.categoriesKey) void queryClient.cancelQueries({ queryKey: visit.categoriesKey, exact: true });
        }
      }),
    [activeListRef, listReads, listRecoveries, queryClient]
  );
  const listQuery = useInfiniteQuery<
    NotificationRefreshPage,
    Error,
    NotificationListData,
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
        ? runtime.activeSources.some((candidate) => !runtime.readBlocks[candidate])
        : !runtime.readBlocks[source])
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
      const assertCurrentPage = (ticket: NotificationListReadTicket) => {
        if (signal.aborted) throw new RequestCanceledError();
        if (!listReads.isScopeCurrent(ticket, readScopeAccess())) {
          void queryClient.cancelQueries({ queryKey: listQueryKey, exact: true });
          throw new RequestCanceledError();
        }
      };
      if (source === 'all') {
        const paginationCursors = pageParam.allCursors;
        const blockedSources: NotificationSource[] = [];
        const querySources: NotificationSource[] = [];
        const sourceAuthorities: Partial<Record<NotificationSource, NotificationSourceAuthority>> = {};
        for (const candidate of launchRuntime.activeSources) {
          if (launchRuntime.getReadBlock(candidate)) {
            blockedSources.push(candidate);
            continue;
          }
          if (paginationCursors && paginationCursors[candidate] == null) continue;
          querySources.push(candidate);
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
          limit: NOTIFICATION_PAGE_SIZE,
          signal,
          sources: querySources,
          unreadOnly
        });
        assertCurrentPage(ticket);
        const commitRuntime = latestRuntimeRef.current;
        const previous = queryClient.getQueryData<NotificationListData>(listQueryKey);
        const mergedItems: ForumNotification[] = [];
        const mergedErrors: Partial<Record<NotificationSource, SourceErrorInfo>> = {};
        const nextCursors: Partial<Record<NotificationSource, string | null>> = {};
        const mergedHistoryNotices: Partial<Record<NotificationSource, string>> = {};
        const retaining = new Set<NotificationSource>();
        const failures: NotificationListPage['errors'] = {};
        for (const candidate of commitRuntime.activeSources) {
          const requestedCursor = paginationCursors?.[candidate];
          if (!listReads.ownsSourceRead(ticket, candidate, readSourceAccess(candidate))) {
            const blocked = blockedSources.includes(candidate) && commitRuntime.getReadBlock(candidate);
            if (mode === 'full-chain') {
              if (isInitialPage || requestedCursor != null) retaining.add(candidate);
              if (requestedCursor === null) nextCursors[candidate] = null;
              if (blocked) {
                mergedErrors[candidate] = blocked;
                if (isInitialPage) failures[candidate] = blocked;
              }
              continue;
            }
            if (requestedCursor === null) {
              nextCursors[candidate] = null;
              continue;
            }
            const previousPage = previousAggregateSourcePage(previous, pageParam, candidate);
            if (previousPage) {
              mergedItems.push(...previousPage.items.filter((item) => item.source === candidate));
              const error = previousPage.errors[candidate];
              const notice = previousPage.historyNotices?.[candidate];
              if (error) mergedErrors[candidate] = error;
              if (notice) mergedHistoryNotices[candidate] = notice;
              if (previousPage.nextPage.allCursors && candidate in previousPage.nextPage.allCursors) {
                nextCursors[candidate] = previousPage.nextPage.allCursors[candidate];
              }
            } else if (requestedCursor === undefined) {
              const tail = previous?.pages.at(-1)?.nextPage.allCursors?.[candidate];
              if (tail !== undefined) nextCursors[candidate] = tail;
            }
            if (requestedCursor !== undefined && !mergedErrors[candidate] && blocked) mergedErrors[candidate] = blocked;
            continue;
          }
          const quality = page.qualities[candidate];
          const retainingFault = mode === 'full-chain' && (quality === 'invalid' || quality === 'partial');
          const error = page.errors[candidate];
          const reportError = error && (mode !== 'full-chain' || !listReads.newerSourceRetry(ticket, candidate));
          if (reportError) {
            commitRuntime.reportReadError(candidate, error, ticket.sourceAuthorities[candidate]!.sessionEpoch);
          }
          if (error && (!retainingFault || reportError)) mergedErrors[candidate] = error;
          const notice = page.historyNotices?.[candidate];
          if (notice) mergedHistoryNotices[candidate] = notice;
          if (retainingFault) {
            retaining.add(candidate);
            if (reportError) failures[candidate] = error;
            if (quality === 'partial' && reportError)
              mergedItems.push(...page.items.filter((item) => item.source === candidate));
            continue;
          }
          const previousPage =
            quality === 'invalid' ? previousAggregateSourcePage(previous, pageParam, candidate) : undefined;
          const rows = quality === 'invalid' ? (previousPage?.items ?? []) : page.items;
          mergedItems.push(...rows.filter((item) => item.source === candidate));
          const previousNotice = previousPage?.historyNotices?.[candidate];
          if (previousNotice) mergedHistoryNotices[candidate] = previousNotice;
          nextCursors[candidate] = page.nextCursors[candidate] ?? null;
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
      let page: NotificationPage | undefined;
      let readError: SourceErrorInfo | undefined;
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
        page = await launchRuntime.gateway.listPage(source, {
          categoryId,
          cursor: pageParam.sourceCursor,
          expectedIdentityKey: identityKey,
          limit: NOTIFICATION_PAGE_SIZE,
          signal,
          unreadOnly
        });
        const qualityError = notificationPageError(page.quality);
        if (qualityError) readError = sourceErrorFromUnknown(source, qualityError);
        if (page.quality === 'invalid') page = undefined;
      } catch (error) {
        if (signal.aborted || error instanceof RequestCanceledError) throw error;
        readError = sourceErrorFromUnknown(source, error);
      }

      if (ticket) assertCurrentPage(ticket);
      const commitRuntime = latestRuntimeRef.current;
      const owned = !ticket || listReads.ownsSourceRead(ticket, source, readSourceAccess(source));
      const previous =
        !owned || (!page && !ticket) ? queryClient.getQueryData<NotificationListData>(listQueryKey) : undefined;
      const previousPage =
        previous?.pages[
          isInitialPage ? 0 : previous.pageParams.findIndex((param) => param.sourceCursor === pageParam.sourceCursor)
        ];
      let result: NotificationListPage;
      if (!owned) {
        result = previousPage ?? { items: [], errors: {}, hasMore: false, nextPage: {} };
      } else {
        const errors: NotificationListPage['errors'] = {};
        if (readError) {
          const report = ticket
            ? mode !== 'full-chain' || !listReads.newerSourceRetry(ticket, source)
            : sameNotificationList(activeListRef.current?.queryKey, listQueryKey) &&
              focusManager.isFocused() &&
              commitRuntime.visibleNotificationSources.includes(source);
          if (report)
            commitRuntime.reportReadError(
              source,
              readError,
              ticket?.sourceAuthorities[source]?.sessionEpoch ?? commitRuntime.sessionEpochs[source]
            );
          if (report || !page) errors[source] = readError;
        }
        result = page
          ? {
              items: page.items,
              errors,
              hasMore: page.hasMore && !readError,
              nextPage: { sourceCursor: page.cursor },
              historyNotices: page.historyNotice ? { [source]: page.historyNotice } : {}
            }
          : {
              items: previousPage?.items ?? [],
              errors,
              hasMore: false,
              nextPage: {},
              historyNotices: previousPage?.historyNotices
            };
      }
      return ticket && mode === 'full-chain'
        ? { ...result, [refreshPage]: { ticket, retaining: new Set(), failures: result.errors } }
        : result;
    },
    getNextPageParam: (lastPage, pages, _pageParam, allPageParams) =>
      resolveNotificationNextPage({ source, ...lastPage, consumedPages: allPageParams, retainedFailures: pages })
  });
  const cancelInactiveQueries = useCallback(() => {
    void queryClient.cancelQueries({ queryKey: listQueryKey, exact: true, type: 'inactive' });
    if (source !== 'all')
      void queryClient.cancelQueries({ queryKey: categoriesQueryKey, exact: true, type: 'inactive' });
  }, [categoriesQueryKey, listQueryKey, queryClient, source]);
  useEffect(() => {
    if (!isFocused) cancelInactiveQueries();
  }, [cancelInactiveQueries, isFocused]);
  useEffect(() => cancelInactiveQueries, [cancelInactiveQueries]);
  const [projectPages] = useState(createNotificationPageProjection);
  const items = useMemo(() => projectPages(listQuery.data?.pages ?? []), [listQuery.data?.pages, projectPages]);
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
  const { errors: pageErrors, historyNotices } = useMemo(
    () => notificationPageFeedback(listQuery.data, source),
    [listQuery.data, source]
  );
  const { readBlocks, sourceCleanupFailures, visibleNotificationSources } = runtime;
  const errors = useMemo(() => {
    const result: NotificationListPage['errors'] = {};
    for (const candidate of visibleNotificationSources) {
      let error = pageErrors[candidate];
      if (source === 'all' || source === candidate) {
        const block = readBlocks[candidate];
        const cleanup = sourceCleanupFailures[candidate];
        if (cleanup) error = { kind: 'ordinary', message: cleanup.message };
        else if (block) error = block;
        else if (source === candidate && categoriesQuery.error)
          error = sourceErrorFromUnknown(candidate, categoriesQuery.error);
      }
      if (error) result[candidate] = error;
    }
    return result;
  }, [categoriesQuery.error, pageErrors, readBlocks, source, sourceCleanupFailures, visibleNotificationSources]);
  const pagination = useMemo(() => {
    const lastPage = listQuery.data?.pages.at(-1);
    const result: Partial<Record<NotificationSource, 'more' | 'complete'>> = {};
    if (!lastPage || source !== 'all') return result;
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
  const retryReadSource = useCallback(
    async (candidate: NotificationSource, resumeSignal?: AbortSignal): Promise<ReadResumeOutcome> => {
      const launchRuntime = latestRuntimeRef.current;
      const expectedIdentityKey = launchRuntime.identityKeys[candidate];
      const epoch = launchRuntime.sessionEpochs[candidate];
      if (
        !expectedIdentityKey ||
        !launchRuntime.activeSources.includes(candidate) ||
        !launchRuntime.visibleNotificationSources.includes(candidate) ||
        !sameNotificationList(activeListRef.current?.queryKey, listQueryKey) ||
        resumeSignal?.aborted ||
        !focusManager.isFocused()
      ) {
        return 'stale';
      }
      const cached = queryClient.getQueryData<NotificationListData>(listQueryKey);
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
          const query = getQueryEntry(queryClient, listQueryKey);
          if (!query || query.state.fetchStatus !== 'fetching') return;
          await waitForQueryFetch(queryClient, query, signal);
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
              categoryId: source === 'all' ? 'all' : categoryId,
              cursor: expectedCursor,
              expectedIdentityKey,
              limit: NOTIFICATION_PAGE_SIZE,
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
          queryClient.setQueryData<NotificationListData>(listQueryKey, (data) =>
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
  const retryConfirmedSources = useCallback(
    async (confirmation?: NotificationSourceConfirmation, fetching = false) => {
      const filter = activeListRef.current;
      if (!filter || !focusManager.isFocused()) return;
      const query = queryClient.getQueryState<NotificationListData>(filter.queryKey);
      const firstPageReady = !fetching && query?.fetchStatus !== 'fetching' && Boolean(query?.data?.pages[0]);
      const sources = listReads.takeConfirmedSources(filter, latestRuntimeRef.current, firstPageReady, confirmation);
      await Promise.all(sources.map((source) => retryReadSourceRef.current(source)));
    },
    [activeListRef, latestRuntimeRef, listReads, queryClient, retryReadSourceRef]
  );
  useEffect(() => {
    if (source === 'all' && interactive) void retryConfirmedSources(undefined, listQuery.isFetching);
  }, [
    interactive,
    listQuery.dataUpdatedAt,
    listQuery.isFetching,
    listReadFilter,
    retryConfirmedSources,
    runtime,
    source
  ]);
  const retrySource = useCallback(
    (candidate: NotificationSource, aggregateBaselineSeq?: number) => {
      if (!currentList() || !runtime.visibleNotificationSources.includes(candidate) || listRecoveries.pending) return;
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
        latestRuntimeRef.current.visibleNotificationSources.includes(candidate);
      const current = () =>
        surfaceCurrent() &&
        latestRuntimeRef.current.sessionEpochs[candidate] === epoch &&
        (!expectedIdentityKey || latestRuntimeRef.current.identityKeys[candidate] === expectedIdentityKey);
      const recovery: ReadRecovery = {
        queryKey: retryCategories ? categoriesQueryKey : listQueryKey,
        explicit: true,
        isCurrent: current,
        cancel: () => listRecoveries.cancel(intent),
        resume: (signal) => (current() ? retryReadSourceRef.current(candidate, signal) : Promise.resolve('stale'))
      };
      return retryNotificationRead({
        source: candidate,
        runtime,
        error: errors[candidate],
        current,
        surfaceCurrent,
        recovery,
        failureLabel: errors[candidate]?.message || '消息读取失败',
        reportVerification: (info) => runtime.reportReadError(candidate, info, epoch),
        read: () => {
          if (source === 'all' && !wasActive) {
            const currentKey = activeListRef.current?.queryKey;
            if (currentKey)
              return retryConfirmedSources({
                source: candidate,
                epoch,
                baselineSeq: sameNotificationList(currentKey, startKey) ? baselineSeq : 0
              });
          } else if (
            !wasActive ||
            !expectedIdentityKey ||
            listReads.sourceReadSeq(
              candidate,
              { identityKey: expectedIdentityKey, sessionEpoch: epoch },
              listReadFilter
            ) === startSourceSeq
          ) {
            return retryReadSourceRef.current(candidate);
          }
        }
      })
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
      retryConfirmedSources,
      source,
      listRecoveries
    ]
  );
  // A successful check changes account access, but the rest of this batch can still run.
  const batchScope = interactive
    ? JSON.stringify([source, categoryId, unreadOnly, enabledSourcesKey, selectedSessionEpochsKey])
    : null;
  const accountBatch = useScopedVisit(batchScope);
  const accountRetry = useScopedVisit(
    batchScope && !sourceAvailable ? JSON.stringify([batchScope, accountRetryAccessKey]) : null
  );
  useLayoutEffect(
    () => () => {
      accountRetryRunRef.current = null;
    },
    [accountBatch]
  );
  const latestRetryStateRef = useCommittedRef({
    listQueryKey,
    retrySource
  });
  const changeSource = useCallback(
    (nextSource: NotificationListSource) => {
      if (nextSource === source) return;
      if (nextSource !== 'all' && !runtime.visibleNotificationSources.includes(nextSource)) return;
      setCategoryId('');
      setSource(nextSource);
    },
    [runtime.visibleNotificationSources, source]
  );
  const retryAccountStatus = useCallback(async () => {
    const startRuntime = latestRuntimeRef.current;
    if (!accountRetry.isCurrent() || !focusManager.isFocused() || !startRuntime.ready || accountRetryRunRef.current)
      return;
    const run = {};
    accountRetryRunRef.current = run;
    const startSource = source;
    let baselineKey = latestRetryStateRef.current.listQueryKey;
    let baselineSeq = listReads.currentSeq;
    const candidates = selectedNotificationSources(startSource, startRuntime.visibleNotificationSources)
      .filter((candidate) => accountCheck(startRuntime.sessions[candidate]).required)
      .map((candidate) => ({
        candidate,
        epoch: startRuntime.sessionEpochs[candidate],
        identity: startRuntime.identityKeys[candidate]
      }));
    const batchCurrent = () => {
      const latestRuntime = latestRuntimeRef.current;
      return (
        accountRetryRunRef.current === run &&
        accountBatch.isCurrent() &&
        focusManager.isFocused() &&
        latestRuntime.ready &&
        candidates.every(
          ({ candidate, epoch, identity }) =>
            latestRuntime.sessionEpochs[candidate] === epoch &&
            (!identity || latestRuntime.identityKeys[candidate] === identity)
        )
      );
    };
    try {
      for (const { candidate } of candidates) {
        if (!batchCurrent()) return;
        const latest = latestRetryStateRef.current;
        const latestRuntime = latestRuntimeRef.current;
        if (!latestRuntime.visibleNotificationSources.includes(candidate)) continue;
        if (!sameNotificationList(latest.listQueryKey, baselineKey)) {
          baselineKey = latest.listQueryKey;
          baselineSeq = 0;
        }
        const session = latestRuntime.sessions[candidate];
        if (accountCheck(session).required) {
          await latest.retrySource(candidate, baselineSeq);
        } else if (startSource === 'all' && session.hasConfirmedAccount) {
          await retryConfirmedSources({
            source: candidate,
            epoch: latestRuntime.sessionEpochs[candidate],
            baselineSeq
          });
        }
      }
    } finally {
      if (accountRetryRunRef.current === run) accountRetryRunRef.current = null;
    }
  }, [accountBatch, accountRetry, source, latestRetryStateRef, latestRuntimeRef, listReads, retryConfirmedSources]);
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
      enabledSources={runtime.visibleNotificationSources}
      fetchingMore={listQuery.isFetchingNextPage}
      hasMore={Boolean(listQuery.hasNextPage)}
      items={items}
      loading={(listQuery.isLoading || (source !== 'all' && categoriesQuery.isLoading)) && sourceAvailable}
      sourceAvailable={sourceAvailable}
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
        if (!currentList(navigationVisit)) return;
        const { active, enabled, identityKey } = readSourceAccess(notification.source);
        if (active && enabled && identityKey) navigation.navigate('NotificationDetail', { identityKey, notification });
      }}
      onLoadMore={loadMore}
      onLoginSource={(candidate) => {
        if (currentList() && runtime.visibleNotificationSources.includes(candidate)) {
          void runtime
            .openAccountSurface(candidate, '请登录并确认账号身份。')
            .catch((error) => runtime.notify(errorMessage(error)));
        }
      }}
      markAll={markAll}
      onRefresh={refresh}
      onRetryAccountStatus={retryAccountStatus}
      onRetrySource={(candidate) => {
        void retrySource(candidate);
      }}
    />
  );
}
