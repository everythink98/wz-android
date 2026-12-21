import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { claimReadError, getQueryEntry } from '@/platform/query/queryEntry';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  focusManager,
  hashKey,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type Query,
  type QueryKey
} from '@tanstack/react-query';
import type { ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import type { FeedReadGateway } from '@/sources/readGateway';
import { useDiscourseVisited } from '@/platform/query/useDiscourseVisited';
import {
  shouldAllowFeedRemotePagination,
  shouldLoadCategoriesForSource,
  shouldUseReadingFilter
} from '@/domain/forum/feedOptions';
import { applyFeedFilter, createTopicPageProjection, mergeCategories, TopicMerge } from '@/domain/forum/feed';
import { mapChanged } from '@/domain/forum/mapChanged';
import type { ReaderView } from '@/domain/reader/readerRecordState';
import { applyFeedTopicUpdate } from '@/sources/feedRead';
import { YAOHUO_CATEGORIES } from '@/domain/forum/yaohuoCategories';
import {
  aggregateForumReadPlan,
  resolveForumReadPlan,
  forumReadSites,
  sameReadAccess,
  type AggregateForumReadPlan,
  type ForumReadPlan
} from '@/domain/forum/readPlan';
import { nextPagePosition, type PagePosition } from '@/domain/forum/pagination';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceLabel } from '@/domain/forum/presentation';
import { sourcesInCatalogOrder, type Source } from '@/domain/forum/sourceCatalog';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  siteReadVerificationRequired,
  formatSourceErrorMessages,
  linuxDoVerificationNavigationMessage,
  sourceErrorFromUnknown,
  sourceReadRecoveryOutcome,
  yaohuoErrorRequiresLoginPanel
} from '@/sources/sourceErrors';
import type {
  Category,
  CategoriesResponse,
  FeedCursor,
  FeedResponse,
  SourceFeedFilter,
  FeedSource,
  SourceErrorInfo,
  SourceErrors,
  SourceLoadOutcomeKind,
  Topic
} from '@/domain/forum/models';
import { forumQueryKeys, forumQueryKind } from '@/platform/query/serverState';
import {
  resumeExactQuery,
  resumeInfiniteQueryPage,
  samePageParam,
  useFirstPageInfiniteQuery,
  type FirstPageInfiniteQueryOptions
} from '@/platform/query/useFirstPageInfiniteQuery';
import { createFeedRefreshIntent } from './feedRefreshIntent';
import { categoryQuery } from './categoryQuery';
import { createFeedVerification, type FeedVerificationReceipt } from './feedVerification';
import { useFeedSelection } from './useFeedSelection';
import { useYaohuoLoginPrompt } from '@/ui/hooks/useYaohuoLoginPrompt';
import { useLinuxDoNewTopics, type FeedPageTiming } from './useLinuxDoNewTopics';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';

type FeedPageParam = PagePosition<FeedCursor>;
type FeedPage = FeedResponse & FeedPageParam & FeedPageTiming;
type FeedRead = {
  selection: { category?: string; feedFilter?: SourceFeedFilter };
  queryKey: ReturnType<typeof forumQueryKeys.feed>;
  plan: ForumReadPlan | AggregateForumReadPlan;
};
type FeedSnapshot = { read: FeedRead; data: InfiniteData<FeedPage> };

const emptyFeedPages: FeedPage[] = [];
const emptyMembership: ReaderView['history'] = {};
const BACKGROUND_REFRESH_AFTER_MS = 30 * 60_000;

type FeedSourceState = {
  hasMore: boolean;
  items: Topic[];
  loadMoreFailureSignal: number;
  loadMoreErrorMessage?: string;
  loadingMore: boolean;
  manualContinuation: boolean;
  nextCursor?: FeedCursor;
  page: number;
  refreshing: boolean;
};

class FeedQueryError extends Error {
  constructor(
    message: string,
    readonly pageParam: FeedPageParam,
    readonly sourceErrors: SourceErrors = {},
    readonly parseEmpty = false
  ) {
    super(message);
  }
}

function nextFeedPage(lastPage: FeedPage): FeedPageParam | undefined {
  return nextPagePosition(lastPage, lastPage, samePageParam);
}

const isLinuxDoVerify = (e?: SourceErrorInfo) => e?.kind === 'verification-required';
const hasLinuxDoVerifyPage = (pages: readonly FeedPage[]) => pages.some((p) => isLinuxDoVerify(p.errors?.linuxdo));
const omitLinuxDoVerify = (e: SourceErrors): SourceErrors =>
  isLinuxDoVerify(e.linuxdo) ? Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'linuxdo')) : e;
const isOnlyLinuxDoVerify = (e: SourceErrors) =>
  isLinuxDoVerify(e.linuxdo) && !Object.values(omitLinuxDoVerify(e)).some(Boolean);
const hasValidLinuxDoRead = (r: FeedResponse, page: number) =>
  r.validSources
    ? r.validSources.includes('linuxdo')
    : !r.errors?.linuxdo &&
      sourceDiagnosticSummary(r)?.isParseEmpty !== true &&
      (page === 1 || r.items.some((t) => t.source === 'linuxdo'));
const loadMoreVerifyParam = (e: unknown) =>
  e instanceof FeedQueryError && e.pageParam.page > 1 && isLinuxDoVerify(e.sourceErrors.linuxdo)
    ? e.pageParam
    : undefined;
function deriveCachedLinuxDo(
  scope: string,
  pages: readonly FeedPage[],
  q?: { status: string; error: unknown; dataUpdatedAt: number; errorUpdatedAt: number }
): FeedVerificationReceipt | undefined {
  const qErr = q?.status === 'error' ? sourceErrorsFromFeedError('all', q.error).linuxdo : undefined;
  if (isLinuxDoVerify(qErr)) {
    const nextParam = hasLinuxDoVerifyPage(pages) ? undefined : loadMoreVerifyParam(q!.error);
    return { scope, at: q!.errorUpdatedAt, error: qErr, nextParam };
  }
  const p = [...pages].reverse().find((x) => isLinuxDoVerify(x.errors?.linuxdo) || hasValidLinuxDoRead(x, x.page));
  const e = p?.errors?.linuxdo;
  return p && { scope, at: q?.dataUpdatedAt ?? 0, error: isLinuxDoVerify(e) ? e : undefined };
}

function validateFeedPage(source: FeedSource, pageParam: FeedPageParam, response: FeedResponse): FeedPage {
  const errors = response.errors || {};
  const diagnostic = sourceDiagnosticSummary(response);
  const loadMore = pageParam.page > 1;
  const parseEmpty = diagnostic?.isParseEmpty === true && (loadMore || Number(diagnostic.validCount || 0) === 0);
  const rejectsPartial =
    Object.keys(errors).length > 0 &&
    (source !== 'all' || response.items.length === 0 || (loadMore && !isOnlyLinuxDoVerify(errors)));
  if (parseEmpty) {
    throw new FeedQueryError(
      loadMore ? '加载下一页失败：返回内容无法解析，请重试。' : `${sourceLabel(source)} 返回内容无法解析，请重试。`,
      pageParam,
      errors,
      true
    );
  }
  if (rejectsPartial) {
    throw new FeedQueryError(formatSourceErrorMessages(errors, sourceLabel), pageParam, errors);
  }
  return { ...response, ...pageParam, errors };
}

function selectedLinuxDoTopicIds(pages: readonly FeedPage[]) {
  const ids = new Set<string>();
  for (const page of pages) {
    for (const topic of page.items) {
      if (topic.source === 'linuxdo') ids.add(topic.id);
    }
  }
  return ids;
}

function mergeFeedPages(
  pages: readonly FeedPage[],
  source: FeedSource,
  project: ReturnType<typeof createTopicPageProjection>
) {
  const rows = pages.map((page) => page.items);
  const errors: SourceErrors = {};
  for (const page of pages) Object.assign(errors, page.errors);

  if (!pages.some((page) => page.topicUpdates?.length)) return { errors, items: project(rows) };
  // Updates may refer to a topic that arrives on a later page.
  project([]);
  const merged = new TopicMerge([], rows);
  let changed = false;
  for (const page of pages) {
    if (!page.topicUpdates) continue;
    for (const update of page.topicUpdates) {
      if (merged.update(update, applyFeedTopicUpdate)) changed = true;
    }
  }
  const items = changed && source === 'all' ? merged.items.filter((topic) => topic.pinned !== true) : merged.items;
  return { errors, items };
}

function safeFeedSnapshot(previous: FeedSnapshot | undefined, current: FeedRead) {
  if (!previous || previous.read.plan.source !== current.plan.source) return undefined;
  const previousFilter = previous.read.selection;
  const currentFilter = current.selection;
  if (previousFilter.category !== currentFilter.category || previousFilter.feedFilter !== currentFilter.feedFilter)
    return undefined;
  const nextPlans = new Map(forumReadSites(current.plan).map((plan) => [plan.source, plan]));
  const retainedSources = new Set(
    forumReadSites(previous.read.plan)
      .filter((site) => sameReadAccess(site, nextPlans.get(site.source)))
      .map((site) => site.source)
  );
  if (retainedSources.size === nextPlans.size && previous.read.plan.cacheScope === current.plan.cacheScope)
    return previous.data;
  const pages = previous.data.pages.map((page) => ({
    ...page,
    errors: Object.fromEntries(
      Object.entries(page.errors || {}).filter(([source]) => retainedSources.has(source as Source))
    ),
    ...(page.validSources && { validSources: page.validSources.filter((s) => retainedSources.has(s)) }),
    hasMore: false,
    items: page.items.filter((topic) => retainedSources.has(topic.source)),
    ...(page.topicUpdates
      ? { topicUpdates: page.topicUpdates.filter((topic) => retainedSources.has(topic.source)) }
      : {}),
    cursor: undefined,
    carouselTopics: page.carouselTopics?.filter((topic) => retainedSources.has(topic.source)),
    nextCursor: null,
    nextPage: null
  }));
  return pages.some((page) => page.items.length)
    ? { pages, pageParams: pages.map(({ page }) => ({ page })) }
    : undefined;
}

function sourceErrorsFromFeedError(source: FeedSource, error: unknown): SourceErrors {
  if (error instanceof FeedQueryError && Object.keys(error.sourceErrors).length) {
    return error.sourceErrors;
  }
  const sourceError = sourceErrorFromUnknown(source, error);
  return source === 'all' ? {} : { [source]: sourceError };
}

function firstSourceError(errors: SourceErrors): SourceErrorInfo | undefined {
  return Object.values(errors).find(Boolean);
}

export function feedOutcomeKind(
  itemCount: number,
  errors: SourceErrors,
  options?: { partialAuth?: boolean }
): SourceLoadOutcomeKind {
  const sourceErrors = Object.values(errors).filter((error): error is SourceErrorInfo => Boolean(error));
  if (
    sourceErrors.some(
      (error) =>
        error.kind === 'login-required' || error.kind === 'login-expired' || error.kind === 'verification-required'
    )
  ) {
    return options?.partialAuth && itemCount > 0 ? 'partial' : 'auth';
  }
  if (sourceErrors.length) {
    return itemCount ? 'partial' : 'error';
  }
  return itemCount ? 'data' : 'empty';
}

// The app can resume while a topic still covers the Feed. Only the original list may use that resume.
function useFeedResume(active: boolean, read: ReturnType<typeof useScopedVisit>, refresh: (since: number) => void) {
  const onResume = useLatestCallback(refresh);
  const [pending, setPending] = useState<{ read: typeof read; since: number }>();
  useEffect(() => {
    let since: number | undefined;
    return focusManager.subscribe((focused) => {
      if (!focused) {
        since ??= Date.now();
        return;
      }
      if (since !== undefined && Date.now() - since > BACKGROUND_REFRESH_AFTER_MS) {
        setPending({ read, since });
      }
      since = undefined;
    });
  }, [read]);
  useEffect(() => {
    if (!pending || !active) return;
    setPending(undefined);
    if (pending.read.isCurrent()) onResume(pending.since);
  }, [active, onResume, pending]);
}

export function useFeedController({
  active,
  isAtTop,
  enabledSources: enabledFeedSources,
  feedLayoutKey = '',
  catalogCategories,
  accountSurfaceActive,
  notify,
  readerData,
  readerDataLoaded,
  showLinuxDoVerification,
  showNodeSeekVerification,
  requestYaohuoVerification,
  showYaohuoLogin,
  readGateway
}: {
  active: boolean;
  isAtTop?: () => boolean;
  enabledSources: Source[];
  feedLayoutKey?: string;
  catalogCategories: Category[];
  accountSurfaceActive: boolean;
  notify: (message: string) => void;
  readerData: ReaderView;
  readerDataLoaded: boolean;
  showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
  showNodeSeekVerification: (message: string, recovery: ReadRecovery) => void;
  showYaohuoLogin: (message?: string) => void;
  requestYaohuoVerification: (message: string, recovery: ReadRecovery) => boolean | void;
  readGateway: FeedReadGateway;
}) {
  const queryClient = useQueryClient();
  const currentLinuxDoFeedPlan = useLatestCallback(() => readGateway.getReadPlan('linuxdo', 'feed'));
  const feedActive = active;
  const {
    feedSource,
    readingFilter,
    categoryFilter,
    feedFilter,
    feedFilters,
    selectSource,
    selectCategory: setCategoryFilter,
    visit: sourceVisit,
    setFeedFilter,
    setReadingFilter
  } = useFeedSelection(feedLayoutKey);
  const appliedReadingFilter = shouldUseReadingFilter(feedSource) ? readingFilter : 'all';
  const serverReading = useDiscourseVisited(
    appliedReadingFilter === 'read' || appliedReadingFilter === 'unread' ? readGateway.reading.scope() : null
  );
  const feedSourceIncluded = feedSource === 'all' || enabledFeedSources.includes(feedSource);
  const feedSourceRequestEnabled =
    feedSource === 'all' ? enabledFeedSources.length > 0 : enabledFeedSources.includes(feedSource);
  useLayoutEffect(() => {
    if (!feedSourceIncluded) selectSource('all');
  }, [feedSourceIncluded, selectSource]);
  const [handledReadErrors] = useState(() => new WeakMap<Query, number>());
  const claimFeedError = useCallback(
    (queryKey: QueryKey, error: unknown) => claimReadError(queryClient, handledReadErrors, queryKey, error),
    [handledReadErrors, queryClient]
  );
  const handledPartialErrorsRef = useRef<unknown>(undefined);
  const [linuxDoSettlement, publishReceipt] = useState<FeedVerificationReceipt>();
  const [verification] = useState(() => createFeedVerification(publishReceipt));
  const membership = hashKey(sourcesInCatalogOrder(enabledFeedSources));
  const access = enabledFeedSources.map((source) => readGateway.getReadPlans(source, 'feed', 'categories'));
  const selected = access.find((site) => site.feed.source === feedSource);
  const feedReadPlan =
    feedSource === 'all'
      ? aggregateForumReadPlan(
          'feed',
          access.map((site) => site.feed)
        )
      : (selected?.feed ?? resolveForumReadPlan(feedSource, 'feed', false));
  const selection = { category: categoryFilter || undefined, feedFilter };
  const participants = forumReadSites(feedReadPlan);
  const linuxDoEpoch = participants.find((plan) => plan.source === 'linuxdo')?.sessionEpoch;
  useLayoutEffect(() => verification.resetGroup(), [membership, linuxDoEpoch, verification]);
  const key = forumQueryKeys.feed(feedReadPlan, selection);
  // A single-site key only includes its own epoch. Keep that visit's subscription and reads intact.
  const feedQueryHash = hashKey(key);
  const feedRead = useMemo<FeedRead>(() => ({ selection, plan: feedReadPlan, queryKey: key }), [feedQueryHash]);
  const feedQueryKey = feedRead.queryKey;
  const waitingForReaderData = !readerDataLoaded && appliedReadingFilter !== 'all';
  const feedEnabled = feedSourceRequestEnabled && !waitingForReaderData;

  const needsSourceCategories =
    feedSourceRequestEnabled && feedSource !== 'all' && shouldLoadCategoriesForSource(catalogCategories, feedSource);
  const sourceCategoriesSource = feedSource === 'all' ? 'v2ex' : feedSource;
  const sourceCategoriesReadPlan =
    selected?.categories ?? resolveForumReadPlan(sourceCategoriesSource, 'categories', false);
  const sourceCategoriesOptions = categoryQuery(
    readGateway,
    sourceCategoriesReadPlan,
    feedActive && !accountSurfaceActive && needsSourceCategories
  );
  const sourceCategoriesQuery = useQuery(sourceCategoriesOptions);
  const categories = useMemo(
    () =>
      mergeCategories(
        catalogCategories,
        feedSource !== 'all' && feedSourceIncluded
          ? sourceCategoriesQuery.data?.items ||
              (feedSource === 'yaohuo' && sourceCategoriesQuery.isError ? YAOHUO_CATEGORIES : [])
          : []
      ),
    [
      catalogCategories,
      feedSource,
      feedSourceIncluded,
      sourceCategoriesQuery.data?.items,
      sourceCategoriesQuery.isError
    ]
  );
  const categoryPlans = access.map((site) => site.categories);
  const categoryScope = hashKey(categoryPlans);
  const feedCategories = useMemo(() => {
    const groups: Category[][] = [];
    for (const plan of categoryPlans) {
      const cached = queryClient.getQueryData<CategoriesResponse>(forumQueryKeys.categories(plan));
      if (cached?.items.length) groups.push(cached.items);
    }
    return groups.length ? mergeCategories(categories, ...groups) : categories;
  }, [categories, categoryScope, queryClient]);

  const [feedSnapshot, setFeedSnapshot] = useState<FeedSnapshot>();
  const feedScope = hashKey([feedQueryHash, feedLayoutKey]);
  const mountedFeedRead = useScopedVisit(feedSourceRequestEnabled ? feedScope : null);
  const activeFeedRead = useScopedVisit(feedActive && feedSourceRequestEnabled ? feedScope : null);
  const feedForeground = useCommittedRef(feedActive && feedSourceRequestEnabled);
  const canPublishFeed = useCallback(
    () => mountedFeedRead.isCurrent() && feedForeground.current,
    [feedForeground, mountedFeedRead]
  );
  useLayoutEffect(() => verification.selectRead(feedScope), [feedScope, verification]);
  const settleAggregateLinuxDo = (p: FeedPageParam, response: FeedResponse, rejected?: unknown) => {
    if (feedSource !== 'all' || !canPublishFeed()) return;
    const scoped = verification.receiptFor(feedScope);
    const qs = queryClient.getQueryState<InfiniteData<FeedPage>>(feedQueryKey);
    const cached = qs?.data?.pages ?? emptyFeedPages;
    const prior = scoped ?? deriveCachedLinuxDo(feedScope, cached, qs);
    const at = verification.nextReceiptAt(prior);
    const error = response.errors?.linuxdo;
    if (isLinuxDoVerify(error)) {
      const keep = rejected && p.page > 1 && !hasLinuxDoVerifyPage(cached) && !(prior?.error && !prior.nextParam);
      return verification.recordBlocked({ scope: feedScope, at, error, nextParam: keep ? p : undefined });
    }
    if (!rejected && hasValidLinuxDoRead(response, p.page)) {
      return verification.recordVerified(feedScope, at);
    }
    if (prior?.error && (!scoped || prior.promptAt || (p.page === 1 && !rejected && prior.nextParam)))
      verification.retainBlocked(prior, p.page === 1 && !rejected);
  };
  const nodeSeekReadScope = hashKey([
    feedLayoutKey,
    categoryFilter,
    feedFilter,
    feedReadPlan.source === 'nodeseek' ? feedReadPlan.sessionEpoch : undefined
  ]);
  const nodeSeekRead = useScopedVisit(
    feedActive && feedSourceRequestEnabled && feedSource === 'nodeseek' ? nodeSeekReadScope : null
  );
  const feedOptions: FirstPageInfiniteQueryOptions<FeedPage, FeedPageParam> = {
    queryKey: feedQueryKey,
    // Keep the selected result and its pagination alive without fetching underneath a detail screen.
    enabled: feedActive && feedEnabled,
    subscribed: feedActive || (feedEnabled && queryClient.getQueryState(feedQueryKey)?.status === 'success'),
    retryOnMount: false,
    refetchOnMount: (query) => query.state.status !== 'error',
    initialPageParam: { page: 1 } satisfies FeedPageParam,
    queryFn: async ({ pageParam, signal }) => {
      const trace = beginDiagnosticTrace('feed', 'load', {
        source: feedSource,
        page: pageParam.page,
        hasCursor: Boolean(pageParam.cursor),
        isLoadMore: pageParam.page > 1
      });
      let response: FeedResponse | undefined;
      try {
        markDiagnosticStage(trace, 'guard', {
          source: feedSource,
          state: pageParam.page > 1 ? 'load-more' : 'initial'
        });
        const readStartedAt = Date.now();
        response = await readGateway.getFeed(
          {
            source: feedSource,
            page: pageParam.page,
            cursor: pageParam.cursor,
            limit: 30,
            ...feedRead.selection,
            categories: feedCategories,
            signal
          },
          {
            plan: feedRead.plan,
            trace,
            getSelectedFeedTopicIds:
              pageParam.page > 1
                ? () =>
                    selectedLinuxDoTopicIds(
                      queryClient.getQueryData<InfiniteData<FeedPage>>(feedQueryKey)?.pages ?? emptyFeedPages
                    )
                : undefined,
            ...(pageParam.page === 1 && !queryClient.getQueryData(feedQueryKey)
              ? {
                  onProgress: (response: FeedResponse) => {
                    if (
                      pageParam.page !== 1 ||
                      signal.aborted ||
                      !canPublishFeed() ||
                      queryClient.getQueryData(feedQueryKey) ||
                      !response.items.length
                    )
                      return;
                    setFeedSnapshot({
                      read: feedRead,
                      data: { pages: [validateFeedPage(feedSource, pageParam, response)], pageParams: [pageParam] }
                    });
                  }
                }
              : {}),
            onBeforeSessionChange: (response) => {
              if (
                feedSource !== 'all' ||
                pageParam.page !== 1 ||
                signal.aborted ||
                !canPublishFeed() ||
                response.items.length === 0 ||
                !Object.keys(response.errors || {}).length
              )
                return;
              let page: FeedPage;
              try {
                page = validateFeedPage(feedSource, pageParam, response);
              } catch {
                // The normal Query path below still reports the invalid page.
                return;
              }
              setFeedSnapshot({ read: feedRead, data: { pages: [page], pageParams: [pageParam] } });
            }
          }
        );
        const page = validateFeedPage(feedSource, pageParam, response);
        if (!signal.aborted) settleAggregateLinuxDo(pageParam, response);
        markDiagnosticStage(trace, 'apply', {
          source: feedSource,
          itemCount: page.items.length,
          hasMore: Boolean(nextFeedPage(page))
        });
        finishDiagnosticTrace(trace, Object.keys(page.errors).length ? 'partial' : 'success', {
          source: feedSource,
          itemCount: page.items.length,
          partialErrorCount: Object.keys(page.errors).length
        });
        return feedSource === 'linuxdo' && feedFilter === 'latest' && pageParam.page === 1
          ? { ...page, readStartedAt }
          : page;
      } catch (error) {
        if (response && !signal.aborted) settleAggregateLinuxDo(pageParam, response, error);
        const sourceError = sourceErrorFromUnknown(feedSource, error);
        finishDiagnosticTrace(
          trace,
          signal.aborted
            ? 'canceled'
            : sourceError.kind === 'verification-required' ||
                sourceError.kind === 'login-required' ||
                sourceError.kind === 'permission-denied'
              ? 'blocked'
              : 'failure',
          { source: feedSource, reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error) }
        );
        throw error instanceof FeedQueryError
          ? error
          : new FeedQueryError(sourceError.message, pageParam, { [feedSource]: sourceError });
      }
    },
    getNextPageParam: nextFeedPage
  };
  const [feedQuery, refreshFeedFirstPage] = useFirstPageInfiniteQuery(feedOptions);
  const feedData = useMemo(
    () => feedQuery.data ?? safeFeedSnapshot(feedSnapshot, feedRead),
    [feedQuery.data, feedSnapshot, feedRead]
  );
  useLayoutEffect(() => {
    setFeedSnapshot((current) =>
      current?.read === feedRead && current?.data === feedData
        ? current
        : feedData
          ? { read: feedRead, data: feedData }
          : undefined
    );
  }, [feedData, feedRead]);
  const pages = feedData?.pages ?? emptyFeedPages;
  const [refreshIntent] = useState(createFeedRefreshIntent);
  const [manualRefreshing, setManualRefreshing] = useState(refreshIntent.refreshing);
  const queryErrors = feedQuery.isError ? sourceErrorsFromFeedError(feedSource, feedQuery.error) : {};
  const newTopics = useLinuxDoNewTopics({
    active: feedActive && feedEnabled,
    paused: accountSurfaceActive || isLinuxDoVerify(queryErrors.linuxdo),
    categories: feedCategories,
    showVerification: showLinuxDoVerification,
    scope: feedScope,
    queryKey: feedQueryKey,
    category: feedRead.selection.category,
    plan:
      feedRead.plan.source === 'linuxdo' && feedRead.plan.state === 'ready' && feedFilter === 'latest'
        ? feedRead.plan
        : undefined,
    data: feedQuery.data,
    busy: manualRefreshing || feedQuery.isFetching,
    readGateway,
    notify
  });
  const publishRefresh = useCallback(() => setManualRefreshing(refreshIntent.refreshing), [refreshIntent]);
  useLayoutEffect(
    () => () => {
      if (!refreshIntent.refreshing) return;
      refreshIntent.invalidate();
      publishRefresh();
    },
    [activeFeedRead, publishRefresh, refreshIntent]
  );
  const [projectPages] = useState(createTopicPageProjection);
  const mergedFeed = useMemo(() => mergeFeedPages(pages, feedSource, projectPages), [feedSource, pages, projectPages]);
  const canRefreshInPlace = useLatestCallback(
    () =>
      feedEnabled &&
      appliedReadingFilter === 'all' &&
      !accountSurfaceActive &&
      !refreshIntent.refreshing &&
      focusManager.isFocused() &&
      isAtTop?.() === true
  );
  useFeedResume(feedActive, mountedFeedRead, (since) => {
    const state = queryClient.getQueryState(feedQueryKey);
    if (
      state?.status !== 'success' ||
      state.fetchStatus !== 'idle' ||
      state.isInvalidated ||
      state.dataUpdatedAt > since ||
      Object.keys(mergedFeed.errors).length
    )
      return;
    // Check the position again on completion so a slow response cannot replace a list the reader has scrolled.
    void resumeInfiniteQueryPage(
      queryClient,
      feedOptions,
      { kind: 'first' },
      () => activeFeedRead.isCurrent() && canRefreshInPlace()
    );
  });
  const lastPage = pages.at(-1);
  const failedFeedSources = useMemo(
    () =>
      feedSource === 'all' && lastPage
        ? enabledFeedSources.filter((source) => {
            const error = lastPage.errors[source];
            return error?.kind === 'ordinary' && error.retryable !== false;
          })
        : undefined,
    [enabledFeedSources, feedSource, lastPage]
  );
  const hasFeedData = feedQuery.data !== undefined;
  const nextPage = useMemo(
    () => (feedSourceRequestEnabled && hasFeedData && lastPage ? nextFeedPage(lastPage) : undefined),
    [feedSourceRequestEnabled, hasFeedData, lastPage]
  );
  const hasSiblingFeedSources = feedSource === 'all' && enabledFeedSources.some((source) => source !== 'linuxdo');
  const canDeferLinuxDo = hasSiblingFeedSources && mergedFeed.items.length > 0;
  const loadMoreError = feedSourceRequestEnabled && feedQuery.isFetchNextPageError;
  const { claimLoginPrompt, allowNextPrompt } = useYaohuoLoginPrompt(
    feedSource === 'yaohuo' && feedSourceRequestEnabled ? hashKey([sourceVisit, categoryFilter]) : null
  );
  useLayoutEffect(() => {
    if (feedQuery.isSuccess) allowNextPrompt();
  }, [allowNextPrompt, feedQuery.isSuccess]);
  const activeFeedState = useMemo<FeedSourceState>(
    () => ({
      hasMore: Boolean(nextPage),
      items: feedSourceRequestEnabled ? mergedFeed.items : [],
      loadMoreFailureSignal: loadMoreError ? feedQuery.errorUpdatedAt : 0,
      loadMoreErrorMessage: loadMoreError ? feedQuery.error?.message : undefined,
      loadingMore: feedQuery.isFetchingNextPage,
      manualContinuation: Boolean(nextPage && lastPage?.manualContinuation),
      nextCursor: nextPage?.cursor,
      page: lastPage?.page || 1,
      refreshing: manualRefreshing || (feedQuery.isRefetching && !feedQuery.isFetchingNextPage)
    }),
    [
      feedQuery.error,
      feedQuery.errorUpdatedAt,
      feedQuery.isFetchingNextPage,
      feedQuery.isRefetching,
      feedSourceRequestEnabled,
      lastPage?.manualContinuation,
      lastPage?.page,
      loadMoreError,
      manualRefreshing,
      mergedFeed.items,
      nextPage
    ]
  );
  const feedAllowsRemotePagination =
    feedSourceRequestEnabled && shouldAllowFeedRemotePagination(feedSource, readingFilter);
  const filterFavorites = appliedReadingFilter === 'favorite' ? readerData.favorites : emptyMembership;
  const filterHistory =
    appliedReadingFilter === 'read' || appliedReadingFilter === 'unread' ? readerData.history : emptyMembership;
  const yaohuoCategoryNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const category of feedCategories) {
      if (category.source === 'yaohuo') names.set(category.id, category.name);
    }
    return names;
  }, [feedCategories]);
  const shownFeedItems = useMemo(() => {
    const filtered = applyFeedFilter(
      activeFeedState.items,
      { favorites: filterFavorites, history: filterHistory },
      appliedReadingFilter,
      serverReading
    );
    if (!yaohuoCategoryNames.size) return filtered;
    return mapChanged(filtered, (topic) => {
      const name =
        topic.source === 'yaohuo' && topic.categoryId ? yaohuoCategoryNames.get(topic.categoryId) : undefined;
      return name && name !== topic.category ? { ...topic, category: name } : topic;
    });
  }, [activeFeedState.items, appliedReadingFilter, filterFavorites, filterHistory, serverReading, yaohuoCategoryNames]);
  const activeLinuxDo =
    feedSource !== 'all' || !feedSourceRequestEnabled
      ? undefined
      : linuxDoSettlement?.scope === feedScope
        ? linuxDoSettlement
        : deriveCachedLinuxDo(feedScope, pages, feedQuery);
  let effectiveErrors = feedQuery.isError ? queryErrors : mergedFeed.errors;
  if (hasSiblingFeedSources && activeLinuxDo) {
    if (activeLinuxDo.error) effectiveErrors = { linuxdo: activeLinuxDo.error, ...effectiveErrors };
    else if (!feedQuery.isError) effectiveErrors = omitLinuxDoVerify(effectiveErrors);
  }
  const settledFeedOutcomeKind = !feedSourceRequestEnabled
    ? 'empty'
    : waitingForReaderData || feedQuery.isPending || feedQuery.isFetching
      ? undefined
      : feedOutcomeKind(mergedFeed.items.length, effectiveErrors, {
          partialAuth:
            hasSiblingFeedSources && (!feedQuery.isError || loadMoreError || isLinuxDoVerify(effectiveErrors.linuxdo))
        });

  const linuxDoClearedAt =
    feedSource === 'linuxdo' && feedQuery.isSuccess && feedQuery.data.pages.every((p) => !p.errors?.linuxdo)
      ? feedQuery.dataUpdatedAt
      : activeLinuxDo && !activeLinuxDo.error && enabledFeedSources.includes('linuxdo')
        ? activeLinuxDo.at
        : 0;
  useEffect(() => {
    if (feedActive) verification.clearGroupAfter(linuxDoClearedAt);
  }, [feedActive, verification, linuxDoClearedAt]);
  const requestLinuxDoFeedRecovery = useLatestCallback(
    (message: string, pageParam: FeedPageParam | undefined, at: number, explicit?: true) => {
      if (!canPublishFeed()) return;
      const plans = forumReadSites(feedRead.plan);
      const expected = plans.find((site) => site.source === 'linuxdo');
      if (!expected || !sameReadAccess(expected, currentLinuxDoFeedPlan())) return;
      const prompt = verification.openPrompt(feedScope, at);
      const key = feedOptions.queryKey;
      let completed = false;
      const isCurrent = () =>
        Boolean(canPublishFeed() && prompt.isCurrentRound() && sameReadAccess(expected, currentLinuxDoFeedPlan()));
      const ownsRead = () => !completed && isCurrent();
      const hasValidReceipt = () => {
        const cur = verification.receiptFor(feedScope);
        return !!cur && !cur.error && cur.at > at;
      };
      void showLinuxDoVerification(message, {
        queryKey: key,
        plans,
        ...(explicit && { explicit }),
        dismissalGroup: prompt.dismissalGroup,
        isCurrent,
        resume: async (signal): Promise<ReadResumeOutcome> => {
          const res = await prompt.resume(() =>
            resumeInfiniteQueryPage(
              queryClient,
              feedOptions,
              (state) => {
                if (feedSource !== 'all') return pageParam ? { kind: 'next', pageParam } : { kind: 'first' };
                if (hasValidReceipt() && !isLinuxDoVerify(sourceErrorsFromFeedError('all', state.error).linuxdo))
                  return { kind: 'settled' };
                const pages = state.data?.pages;
                const last = pages?.at(-1);
                if (!pages || !last || hasLinuxDoVerifyPage(pages)) return { kind: 'first' };
                const next = nextFeedPage(last);
                const receipt = verification.receiptFor(feedScope);
                const blocked = receipt ? receipt.nextParam : (loadMoreVerifyParam(state.error) ?? pageParam);
                return next && blocked && samePageParam(next, blocked)
                  ? { kind: 'next', pageParam: next }
                  : { kind: 'first' };
              },
              ownsRead,
              signal
            )
          );
          if (res.kind === 'stale') return 'stale';
          if (res.kind === 'failed') {
            claimFeedError(key, res.error);
            const e = res.error instanceof FeedQueryError ? (res.error.sourceErrors.linuxdo ?? res.error) : res.error;
            return sourceReadRecoveryOutcome('linuxdo', e);
          }
          const errs = queryClient.getQueryData<InfiniteData<FeedPage>>(key)?.pages.at(-1)?.errors || {};
          handledPartialErrorsRef.current = errs;
          if (errs.linuxdo) return sourceReadRecoveryOutcome('linuxdo', errs.linuxdo);
          if (feedSource === 'all' && !hasValidReceipt()) return 'failed';
          completed = true;
          return 'completed';
        }
      });
    }
  );
  const verifyLinuxDo = canDeferLinuxDo && feedSourceRequestEnabled && hasFeedData ? activeLinuxDo : undefined;
  const promptAggregateLinuxDo = useLatestCallback((s: FeedVerificationReceipt, explicit?: true) => {
    if (!s.error) return;
    const p = isLinuxDoVerify(mergedFeed.errors.linuxdo) ? undefined : s.nextParam;
    const msg = `${p ? '加载下一页失败：' : ''}${s.error.message || 'linux.do 需要完成 Cloudflare 验证'}`;
    requestLinuxDoFeedRecovery(msg, p, s.at, explicit);
  });
  const invokeVerifyLinuxDoFeed = useLatestCallback(() => {
    if (verifyLinuxDo) promptAggregateLinuxDo(verifyLinuxDo, true);
  });
  useEffect(() => {
    if (
      !feedActive ||
      feedSource !== 'all' ||
      !feedSourceRequestEnabled ||
      feedQuery.isFetching ||
      !activeLinuxDo?.error ||
      !activeLinuxDo.promptAt ||
      !verification.claimAutomaticPrompt(activeLinuxDo.promptAt)
    )
      return;
    promptAggregateLinuxDo(activeLinuxDo);
  }, [
    activeLinuxDo,
    feedActive,
    feedQuery.isFetching,
    feedSource,
    feedSourceRequestEnabled,
    promptAggregateLinuxDo,
    verification
  ]);

  const requestSiteReadRecovery = useLatestCallback((first: 'feed' | 'categories', message: string) => {
    const plan = feedRead.plan;
    if (plan.source !== 'yaohuo' && plan.source !== 'nodeseek') return;
    const source = plan.source;
    const yaohuo = source === 'yaohuo';
    const { isCurrent } = yaohuo ? activeFeedRead : nodeSeekRead;
    if (accountSurfaceActive || !isCurrent()) return;

    // A single website prompt owns the two reads of this visit. NodeSeek may
    // display the public lane while checking, so retain the original query keys.
    const reads = {
      feed: { key: feedQueryKey, plan, query: getQueryEntry(queryClient, feedQueryKey) },
      categories: {
        key: sourceCategoriesOptions.queryKey,
        plan: sourceCategoriesReadPlan,
        query: getQueryEntry(queryClient, sourceCategoriesOptions.queryKey)
      }
    };
    const challenge = (kind: keyof typeof reads) => {
      const { key, query } = reads[kind];
      if (!query || getQueryEntry(queryClient, key) !== query || query.state.fetchStatus !== 'idle') return;
      const error = query.state.error;
      const cause = error instanceof FeedQueryError ? error.sourceErrors[source] : error;
      return siteReadVerificationRequired(source, cause) ? error : undefined;
    };
    const second = first === 'feed' ? 'categories' : 'feed';
    const pending = challenge(second);
    if (pending) claimFeedError(reads[second].key, pending);
    const present = yaohuo ? requestYaohuoVerification : showNodeSeekVerification;
    present(message, {
      queryKey: reads[first].key,
      plans: [reads[first].plan, ...(pending ? [reads[second].plan] : [])],
      isCurrent,
      resume: async (signal) => {
        let completed = false;
        for (const kind of [first, second] as const) {
          const { key, plan } = reads[kind];
          const error = challenge(kind);
          if (!error) continue;
          const ownsRead = () => isCurrent() && sameReadAccess(plan, readGateway.getReadPlan(source, plan.operation));
          if (signal?.aborted || !ownsRead()) return 'stale';
          claimFeedError(key, error);
          const pageParam = error instanceof FeedQueryError ? error.pageParam : undefined;
          const result =
            kind === 'categories'
              ? await resumeExactQuery(queryClient, sourceCategoriesOptions, ownsRead, signal)
              : await resumeInfiniteQueryPage(
                  queryClient,
                  feedOptions,
                  pageParam && pageParam.page > 1 ? { kind: 'next', pageParam } : { kind: 'first' },
                  ownsRead,
                  signal
                );
          if (result.kind === 'stale') return 'stale';
          if (result.kind === 'failed') {
            claimFeedError(key, result.error);
            const cause = result.error instanceof FeedQueryError ? result.error.sourceErrors[source] : result.error;
            return sourceReadRecoveryOutcome(source, cause);
          }
          completed = true;
        }
        return completed ? 'completed' : 'stale';
      }
    });
  });

  useEffect(() => {
    if (
      !feedActive ||
      feedSource === 'all' ||
      !feedSourceRequestEnabled ||
      !sourceCategoriesQuery.isError ||
      !claimFeedError(sourceCategoriesOptions.queryKey, sourceCategoriesQuery.error)
    ) {
      return;
    }
    const error = sourceErrorFromUnknown(feedSource, sourceCategoriesQuery.error);
    if (siteReadVerificationRequired(feedSource, error)) requestSiteReadRecovery('categories', error.message);
    else notify(error.message);
  }, [
    claimFeedError,
    feedActive,
    feedSource,
    feedSourceRequestEnabled,
    notify,
    requestSiteReadRecovery,
    sourceCategoriesOptions.queryKey,
    sourceCategoriesQuery.errorUpdatedAt,
    sourceCategoriesQuery.isError,
    sourceCategoriesQuery.isFetching,
    sourceCategoriesQuery.error
  ]);

  useEffect(() => {
    if (
      !feedActive ||
      !feedSourceRequestEnabled ||
      !feedQuery.isError ||
      !claimFeedError(feedQueryKey, feedQuery.error)
    ) {
      return;
    }
    const errors = sourceErrorsFromFeedError(feedSource, feedQuery.error);
    const sourceError = firstSourceError(errors) || sourceErrorFromUnknown(feedSource, feedQuery.error);
    const loadMorePrefix = loadMoreError ? '加载下一页失败：' : '';
    const message = `${loadMorePrefix}${sourceError.message}`;
    if (siteReadVerificationRequired(feedSource, sourceError)) {
      requestSiteReadRecovery('feed', message);
      return;
    }
    const linuxDoMessage = linuxDoVerificationNavigationMessage(feedSource, errors);
    if (linuxDoMessage || (feedSource === 'linuxdo' && sourceError.kind === 'verification-required')) {
      if (feedSource === 'all') {
        const msg =
          canDeferLinuxDo && !loadMoreError && formatSourceErrorMessages(omitLinuxDoVerify(errors), sourceLabel);
        if (msg) notify(msg);
        return;
      }
      requestLinuxDoFeedRecovery(
        linuxDoMessage ? `${loadMorePrefix}${linuxDoMessage}` : message,
        loadMoreError && feedQuery.error instanceof FeedQueryError ? feedQuery.error.pageParam : undefined,
        feedQuery.errorUpdatedAt
      );
      return;
    }
    if (feedSource === 'yaohuo' && yaohuoErrorRequiresLoginPanel(sourceError)) {
      if (!claimLoginPrompt()) return;
      showYaohuoLogin(sourceError.kind === 'login-expired' ? '妖火登录已失效，请重新登录。' : message);
      return;
    }
    if (!loadMoreError) notify(message);
  }, [
    claimFeedError,
    claimLoginPrompt,
    feedQuery.error,
    feedQuery.errorUpdatedAt,
    feedQuery.isFetching,
    feedQuery.isError,
    feedQueryKey,
    canDeferLinuxDo,
    feedActive,
    feedSource,
    feedSourceRequestEnabled,
    loadMoreError,
    notify,
    requestLinuxDoFeedRecovery,
    requestSiteReadRecovery,
    showYaohuoLogin
  ]);

  useEffect(() => {
    if (!feedActive || !feedSourceRequestEnabled) {
      return;
    }
    const errors = feedQuery.data?.pages.at(-1)?.errors || {};
    if (!Object.keys(errors).length) {
      return;
    }
    if (handledPartialErrorsRef.current === errors) {
      return;
    }
    handledPartialErrorsRef.current = errors;
    if (feedSource === 'all') {
      const msg = formatSourceErrorMessages(omitLinuxDoVerify(errors), sourceLabel);
      if (msg) notify(msg);
      return;
    }
    const linuxDoMessage = linuxDoVerificationNavigationMessage(feedSource, errors);
    if (linuxDoMessage) {
      requestLinuxDoFeedRecovery(linuxDoMessage, undefined, feedQuery.dataUpdatedAt);
    } else {
      notify(formatSourceErrorMessages(errors, sourceLabel));
    }
  }, [
    feedActive,
    feedQuery.dataUpdatedAt,
    feedSource,
    feedSourceRequestEnabled,
    feedQuery.data,
    notify,
    requestLinuxDoFeedRecovery
  ]);

  const loadFeed = useCallback(async (): Promise<ReadResumeOutcome> => {
    if (!activeFeedRead.isCurrent() || !nextPage) return 'stale';
    const current = queryClient.getQueryState<InfiniteData<FeedPage, FeedPageParam>>(feedQueryKey);
    if (!current || current.fetchStatus !== 'idle') return 'stale';
    const last = current.data?.pages.at(-1);
    const currentNextPage = last ? nextFeedPage(last) : undefined;
    if (!samePageParam(currentNextPage, nextPage)) return 'stale';
    const result = await feedQuery.fetchNextPage({ cancelRefetch: false });
    if (!activeFeedRead.isCurrent()) return 'stale';
    return result.isError ? 'failed' : 'completed';
  }, [activeFeedRead, feedQuery.fetchNextPage, feedQueryKey, nextPage, queryClient]);

  const refreshDirectory = useLatestCallback(async () => {
    const { queryKey } = sourceCategoriesOptions;
    const previous = queryClient.getQueryState(queryKey);
    // A canceled challenge disables automatic refetch. An explicit refresh must
    // try the network again before offering a new verification.
    if (siteReadVerificationRequired(feedSource, previous?.error)) {
      const plan = sourceCategoriesReadPlan;
      if (previous?.fetchStatus === 'idle' && plan.state === 'ready' && !accountSurfaceActive) {
        await resumeExactQuery(
          queryClient,
          sourceCategoriesOptions,
          () => activeFeedRead.isCurrent() && sameReadAccess(plan, readGateway.getReadPlan(plan.source, 'categories'))
        );
      }
      return;
    }
    if ((feedSource !== 'all' && feedSource !== 'yaohuo') || !enabledFeedSources.includes('yaohuo')) return;
    const catalog = readGateway.getReadPlan('yaohuo', 'categories');
    if (catalog.state === 'ready' && catalog.lane === 'authenticated')
      await queryClient.invalidateQueries({
        queryKey: forumQueryKeys.categories(catalog),
        exact: true
      });
  });

  const refreshFeed = useCallback(async () => {
    if (!activeFeedRead.isCurrent()) return;
    allowNextPrompt();
    if (feedSource === 'all' || feedSource === 'linuxdo') {
      verification.refresh();
    }
    const refresh = refreshIntent.begin();
    publishRefresh();
    try {
      await queryClient.cancelQueries({ queryKey: feedQueryKey, exact: true });
      if (!activeFeedRead.isCurrent() || !refreshIntent.owns(refresh)) return;
      await Promise.all([refreshFeedFirstPage(), refreshDirectory()]);
    } finally {
      refreshIntent.finished(refresh);
      publishRefresh();
    }
  }, [
    activeFeedRead,
    allowNextPrompt,
    refreshFeedFirstPage,
    refreshDirectory,
    feedQueryKey,
    feedSource,
    verification,
    queryClient,
    refreshIntent,
    publishRefresh
  ]);

  const changeFeedSource = useCallback(
    (source: FeedSource) => {
      if (source === feedSource || (source !== 'all' && !enabledFeedSources.includes(source))) {
        return;
      }
      queryClient.removeQueries({ queryKey: forumQueryKeys.feedPrefix(source) });
      selectSource(source);
    },
    [enabledFeedSources, feedSource, queryClient, selectSource]
  );

  const abortFeedRequests = useCallback(() => {
    void queryClient.cancelQueries({
      predicate: (query) => {
        const kind = forumQueryKind(query.queryKey);
        return kind === 'feed' || (kind === 'categories' && !query.isActive());
      }
    });
  }, [queryClient]);

  useEffect(() => {
    if (feedActive) return;
    abortFeedRequests();
  }, [feedActive, abortFeedRequests]);
  useEffect(() => abortFeedRequests, [abortFeedRequests]);

  return {
    activeFeedState,
    carouselTopics: feedSourceRequestEnabled && feedSource === 'nodeseek' ? pages[0]?.carouselTopics : undefined,
    categories,
    categoryFilter,
    changeFeedSource,
    feedAllowsRemotePagination,
    feedBusy:
      feedActive &&
      feedSourceRequestEnabled &&
      (waitingForReaderData || feedQuery.isPending || (feedQuery.isError && feedQuery.isRefetching)) &&
      shownFeedItems.length === 0,
    feedCategories,
    enabledFeedSources,
    failedFeedSources,
    feedFilter,
    feedFilters,
    feedOutcomeKind: settledFeedOutcomeKind,
    feedRefreshFailed:
      feedQuery.isRefetchError &&
      !feedQuery.isFetchNextPageError &&
      !(canDeferLinuxDo && isOnlyLinuxDoVerify(queryErrors)),
    feedSource,
    feedScope,
    loadFeed,
    newTopics,
    readingFilter,
    refreshFeed,
    setCategoryFilter,
    setFeedFilter,
    setReadingFilter,
    shownFeedItems,
    verifyLinuxDoFeed: verifyLinuxDo?.error ? invokeVerifyLinuxDoFeed : undefined
  };
}
