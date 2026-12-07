import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createSearchRecoveryOwner } from './searchRecoveryOwner';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';
import {
  hashKey,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type UseQueryResult
} from '@tanstack/react-query';
import {
  isDiscourseSource,
  isSessionSource,
  type DiscourseSource,
  type SessionSource
} from '@/domain/forum/sourceCatalog';
import { mergeTopics, positiveSearchQuery, type SearchSort } from '@/domain/forum/feed';
import {
  buildDiscourseSearchQuery,
  DEFAULT_SEARCH_FILTERS,
  type SearchFilterState,
  type SourceSearchFilter
} from '@/domain/forum/searchFilters';
import { normalizeSearchHistory, normalizeSearchHistoryEntry, sameSearchHistory } from './history';
import {
  consumeSearchHistoryPreload,
  peekPreloadedSearchHistory,
  readStoredSearchHistory,
  writeStoredSearchHistory
} from './searchHistoryStorage';
import type { ReadGateway } from '@/sources/readGateway';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceLabel } from '@/domain/forum/presentation';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  sourceErrorFromUnknown,
  sourceReadRecoveryOutcome,
  yaohuoErrorRequiresLoginPanel
} from '@/sources/sourceErrors';
import { authNoticeForSource, authNoticeForSourceError } from '@/domain/session/siteSessionPrompts';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { Category, FeedSource, LinuxDoSearchContinuation, Source, SourceErrorInfo } from '@/domain/forum/models';
import { nextSearchPage, type RemoteSearchSourceResult, type SearchGroup } from './listItems';
import { linuxDoAiFailureState, mergeLinuxDoAiTopics, type LinuxDoAiSearchState } from './aiSearch';
import { remoteSearchSort, snapshotSearchFilters, type SearchRunOptions } from './searchRun';
import {
  buildExternalForumSearchUrl,
  isExternalForumSearchSource,
  type ExternalForumSearchSource
} from '@/domain/forum/externalSearch';
import type { AccountReconcileResult, LinuxDoReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { forumQueryKeys } from '@/platform/query/serverState';
import {
  resumeInfiniteQueryPage,
  useFirstPageInfiniteQuery,
  type FirstPageInfiniteQueryOptions
} from '@/platform/query/useFirstPageInfiniteQuery';
import { RequestCanceledError } from '@/platform/network/request';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type RecentSearchHistoryOwner = {
  read: 'waiting' | 'retryable' | 'hydrated';
  pending?: string[];
  stored: string[];
  removedKeys: Set<string>;
  writer: ReturnType<typeof createKeyedSerialRunner<null>>;
};
type SubmittedSearch = {
  filters: SearchFilterState;
  query: string;
  source: FeedSource;
};
type LinuxDoAiRun = {
  scope: string | null;
  revision: number;
  choice: 'default' | 'on' | 'off';
};
type AggregateSearchQueryProjection = Pick<
  UseQueryResult<RemoteSearchSourceResult>,
  'data' | 'dataUpdatedAt' | 'error' | 'errorUpdatedAt' | 'isFetching' | 'isPending' | 'refetch'
>;

function combineAggregateSearchQueries(results: AggregateSearchQueryProjection[]): AggregateSearchQueryProjection[] {
  return results.map(({ data, dataUpdatedAt, error, errorUpdatedAt, isFetching, isPending, refetch }) => ({
    data,
    dataUpdatedAt,
    error,
    errorUpdatedAt,
    isFetching,
    isPending,
    refetch
  }));
}

const hiddenAggregateSearchResults: AggregateSearchQueryProjection[] = [];
const selectHiddenAggregateSearch = () => hiddenAggregateSearchResults;

async function runSearchOptions<Item>(
  source: DiscourseSource,
  trace: DiagnosticTrace,
  signal: AbortSignal | undefined,
  read: () => Promise<Item[]>
) {
  try {
    const items = await read();
    markDiagnosticStage(trace, 'apply', { source, itemCount: items.length });
    finishDiagnosticTrace(trace, 'success', { source, itemCount: items.length });
    return items;
  } catch (error) {
    finishDiagnosticTrace(trace, signal?.aborted ? 'canceled' : 'failure', {
      source,
      reason: signal?.aborted ? 'canceled' : normalizeDiagnosticReason(error)
    });
    throw error;
  }
}

type SearchPageParam = number | { page: number; continuation?: LinuxDoSearchContinuation; cursor?: string };

function searchPageNumber(param: SearchPageParam) {
  return typeof param === 'number' ? param : param.page;
}

function nextSearchPageParam(group: SearchGroup, previous: SearchPageParam): SearchPageParam | undefined {
  if (group.timedOut) return previous;
  const page = nextSearchPage(group, searchPageNumber(previous));
  return page !== undefined && (group.continuation || group.nextCursor)
    ? { page, continuation: group.continuation, cursor: group.nextCursor ?? undefined }
    : page;
}

function firstSearchPageData(
  result: RemoteSearchSourceResult
): InfiniteData<RemoteSearchSourceResult, SearchPageParam> {
  return { pages: [result], pageParams: [1] };
}

function searchCacheKey(
  plan: ForumReadPlan,
  lane: 'pages' | 'preview',
  query: string,
  sort: SearchSort,
  filter: SourceSearchFilter | undefined,
  scope: ForumSessionEpochs
) {
  return forumQueryKeys.search({
    source: plan.source,
    lane,
    query,
    readPlanScope: plan.cacheScope,
    sort,
    filter,
    scope
  });
}

class SearchPageError extends Error {
  constructor(
    readonly pageParam: SearchPageParam,
    readonly result: RemoteSearchSourceResult
  ) {
    super(result.group.error || '搜索失败');
  }

  get page() {
    return searchPageNumber(this.pageParam);
  }
}

function remoteSearchResult(group: SearchGroup): RemoteSearchSourceResult {
  return group.error && !group.timedOut ? { kind: 'failed', group } : { kind: 'success', group };
}

function searchErrorKind(error?: SourceErrorInfo): SearchGroup['errorKind'] {
  return error?.reason === 'query-too-short' || error?.reason === 'invalid-query' ? 'invalid-query' : error?.kind;
}

function searchGroupForUnexpectedError(source: Source, error: unknown): SearchGroup {
  const sourceError = sourceErrorFromUnknown(source, error);
  return {
    source,
    label: sourceLabel(source),
    items: [],
    error: sourceError.message,
    errorKind: searchErrorKind(sourceError),
    authNotice: authNoticeForSourceError(sourceError) || undefined,
    hasMore: false,
    nextPage: null
  };
}

function mergeSearchPages(pages: RemoteSearchSourceResult[]): SearchGroup | null {
  if (!pages.length) {
    return null;
  }
  const groups = pages.map(({ group }) => group);
  return {
    ...groups.at(-1)!,
    items: mergeTopics(
      groups[0].items,
      groups.flatMap((group) => group.items)
    ),
    authNotice: groups.reduce((notice, group) => group.authNotice || notice, groups[0].authNotice)
  };
}

function externalSearchUrlForPlan(plan: ForumReadPlan, query: string) {
  return query.trim() && searchPlanUsesExternalBrowser(plan)
    ? buildExternalForumSearchUrl(plan.source, query)
    : undefined;
}

function searchPlanUsesExternalBrowser(
  plan: ForumReadPlan
): plan is ForumReadPlan & { source: ExternalForumSearchSource } {
  return plan.state === 'ready' && plan.lane === 'public' && isExternalForumSearchSource(plan.source);
}

const NO_AGGREGATE_QUERY_SOURCES: readonly Source[] = [];

export function useSearchController({
  active,
  categories,
  enabledSearchSources,
  sessionEpochs = initialForumSessionEpochs,
  linuxDoVerificationActive,
  notify,
  onOpenExternalSearch,
  reconcileIdentityStatus,
  sessionViewModels,
  showLinuxDoVerification,
  showNodeSeekVerification,
  showYaohuoLogin,
  readGateway
}: {
  active: boolean;
  categories: Category[];
  enabledSearchSources: readonly Source[];
  sessionEpochs?: ForumSessionEpochs;
  linuxDoVerificationActive: boolean;
  notify: (message: string) => void;
  onOpenExternalSearch?: (url: string) => void | Promise<void>;
  reconcileIdentityStatus: (source: SessionSource) => Promise<AccountReconcileResult>;
  sessionViewModels: SiteSessionViewModels;
  showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
  showNodeSeekVerification: (message: string, recovery: ReadRecovery) => void;
  showYaohuoLogin: (message?: string) => void;
  readGateway: ReadGateway;
}) {
  const queryClient = useQueryClient();
  const searchActive = active;
  const aggregateSources = enabledSearchSources;
  const [initialHistory] = useState(peekPreloadedSearchHistory);
  const recentSearchHistoryRef = useRef<RecentSearchHistoryOwner>({
    read: initialHistory ? 'hydrated' : 'waiting',
    stored: initialHistory ?? [],
    writer: createKeyedSerialRunner<null>('after-reaction'),
    removedKeys: new Set<string>()
  });
  const [searchRecovery] = useState(createSearchRecoveryOwner);
  const yaohuoLoginHandledRef = useRef(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchSource, setSearchSourceState] = useState<FeedSource>('all');
  const [searchFilters, setSearchFilters] = useState<SearchFilterState>(DEFAULT_SEARCH_FILTERS);
  const [submittedSearch, setSubmittedSearch] = useState<SubmittedSearch | null>(null);
  const [linuxDoAiRun, setLinuxDoAiRun] = useState<LinuxDoAiRun>({ scope: null, revision: 0, choice: 'default' });
  const linuxDoAiOwner = useId();
  const [{ entries: recentSearches, writeFailed }, setRecentSearchHistory] = useState<{
    entries: string[];
    writeFailed: boolean;
  }>({ entries: initialHistory ?? [], writeFailed: false });
  const [recentSearchWritePermission, setRecentSearchWritePermission] = useState<'protected' | 'writable'>(
    initialHistory ? 'writable' : 'protected'
  );
  const [recentSearchHistoryReadAttempt, setRecentSearchHistoryReadAttempt] = useState(0);
  useEffect(() => {
    if (!searchActive || !writeFailed) return;
    notify('最近搜索保存失败，已恢复上次保存的记录。');
    setRecentSearchHistory((current) => ({ ...current, writeFailed: false }));
  }, [notify, searchActive, writeFailed]);
  const enabledSearchSourcesRef = useCommittedRef(enabledSearchSources);
  const searchSourceIncluded = searchSource === 'all' || enabledSearchSources.includes(searchSource);
  const submittedSearchSourceIncluded =
    !submittedSearch || submittedSearch.source === 'all' || enabledSearchSources.includes(submittedSearch.source);
  useLayoutEffect(() => {
    if (searchSourceIncluded && submittedSearchSourceIncluded) return;
    if (!searchSourceIncluded) setSearchSourceState('all');
    if (!submittedSearchSourceIncluded) {
      setSubmittedSearch((current) => (current && current.source !== 'all' ? { ...current, source: 'all' } : current));
    }
  }, [searchSourceIncluded, submittedSearchSourceIncluded]);
  useEffect(() => {
    if (initialHistory) {
      consumeSearchHistoryPreload();
      return;
    }
    let observation: 'live' | 'retired' = 'live';
    if (recentSearchHistoryRef.current.read !== 'hydrated') recentSearchHistoryRef.current.read = 'waiting';
    readStoredSearchHistory()
      .then((storedHistory) => {
        if (observation === 'retired') return;
        const removedKeys = new Set(recentSearchHistoryRef.current.removedKeys);
        recentSearchHistoryRef.current.read = 'hydrated';
        recentSearchHistoryRef.current.removedKeys.clear();
        recentSearchHistoryRef.current.stored = storedHistory;
        setRecentSearchHistory((current) => {
          const merged = normalizeSearchHistory([...current.entries, ...storedHistory], removedKeys);
          return sameSearchHistory(current.entries, merged) ? current : { ...current, entries: merged };
        });
        setRecentSearchWritePermission('writable');
      })
      .catch(() => {
        if (observation === 'live' && recentSearchHistoryRef.current.read !== 'hydrated') {
          recentSearchHistoryRef.current.read = 'retryable';
        }
      });
    return () => {
      observation = 'retired';
    };
  }, [initialHistory, recentSearchHistoryReadAttempt]);

  useEffect(() => {
    if (recentSearchWritePermission !== 'writable') return;
    const owner = recentSearchHistoryRef.current;
    if (sameSearchHistory(owner.pending ?? owner.stored, recentSearches)) return;
    const next = recentSearches;
    owner.pending = next;
    void owner.writer
      .run(null, async () => {
        await writeStoredSearchHistory(next);
        owner.stored = next;
        if (owner.pending === next) owner.pending = undefined;
      })
      .catch(() => {
        if (owner.pending !== next) return;
        owner.pending = undefined;
        const stored = owner.stored;
        setRecentSearchHistory((current) =>
          sameSearchHistory(current.entries, next) ? { entries: stored, writeFailed: true } : current
        );
      });
  }, [recentSearches, recentSearchWritePermission]);

  const retryRecentSearchHistoryRead = useCallback(() => {
    if (recentSearchHistoryRef.current.read === 'retryable') {
      recentSearchHistoryRef.current.read = 'waiting';
      setRecentSearchHistoryReadAttempt((current) => current + 1);
    }
  }, []);

  const addRecentSearch = useCallback(
    (query: string) => {
      const { query: clean, key } = normalizeSearchHistoryEntry(query);
      if (!clean) return;
      recentSearchHistoryRef.current.removedKeys.delete(key);
      retryRecentSearchHistoryRead();
      setRecentSearchHistory((current) => ({
        ...current,
        entries: normalizeSearchHistory([clean, ...current.entries])
      }));
    },
    [retryRecentSearchHistoryRead]
  );

  const removeRecentSearch = useCallback(
    (query: string) => {
      const { key } = normalizeSearchHistoryEntry(query);
      if (recentSearchHistoryRef.current.read !== 'hydrated') {
        recentSearchHistoryRef.current.removedKeys.add(key);
      }
      retryRecentSearchHistoryRead();
      setRecentSearchHistory((current) => ({
        ...current,
        entries: current.entries.filter((item) => normalizeSearchHistoryEntry(item).key !== key)
      }));
    },
    [retryRecentSearchHistoryRead]
  );

  const runRemoteSearchSource = useCallback(
    async (
      plan: ForumReadPlan,
      query: string,
      param: SearchPageParam,
      signal: AbortSignal,
      sort: SearchSort,
      filter: SourceSearchFilter | undefined
    ): Promise<RemoteSearchSourceResult> => {
      const source = plan.source;
      const page = searchPageNumber(param);
      const trace = beginDiagnosticTrace('search', page > 1 ? 'load-more' : 'run', { source, page });
      const sourceStatusNotice =
        plan.state === 'ready' && plan.lane === 'public'
          ? undefined
          : authNoticeForSource(source, sessionViewModels, 'search') || undefined;
      try {
        markDiagnosticStage(trace, 'guard', { source, page, state: page > 1 ? 'load-more' : 'started' });
        const activeFilter = filter?.source === source ? filter : undefined;
        const data = await readGateway.searchTopics(
          {
            query,
            source,
            page,
            ...(typeof param === 'number' ? {} : { continuation: param.continuation, cursor: param.cursor }),
            limit: source === 'linuxdo' ? 50 : 30,
            categories,
            sort: source === 'v2ex' ? sort : 'relevance',
            filter: activeFilter,
            signal
          },
          { plan, trace }
        );
        const parserSummary = sourceDiagnosticSummary(data);
        const sourceError =
          data.errors?.[source] ||
          (parserSummary?.isParseEmpty
            ? {
                kind: 'ordinary' as const,
                message: '搜索结果返回内容无法解析，请重试。',
                reason: 'parse_empty',
                retryable: true
              }
            : undefined);
        const nextPage = sourceError || data.timedOut ? undefined : nextSearchPage(data, page);
        const group: SearchGroup = {
          source,
          label: sourceLabel(source),
          items: data.items,
          ...(data.noMatches ? { noMatches: true } : {}),
          authNotice: sourceError ? authNoticeForSourceError(sourceError) || undefined : sourceStatusNotice,
          error: data.timedOut ? 'SOV2EX 搜索超时，当前结果可能不完整。' : sourceError?.message,
          errorKind: searchErrorKind(sourceError),
          hasMore: nextPage !== undefined,
          nextPage: nextPage ?? null,
          ...(nextPage !== undefined && data.continuation ? { continuation: data.continuation } : {}),
          ...(nextPage !== undefined && data.nextCursor ? { nextCursor: data.nextCursor } : {}),
          ...(data.timedOut ? { timedOut: true as const, retainedResults: { retryPage: page } } : {})
        };
        const result: RemoteSearchSourceResult =
          sourceError?.kind === 'verification-required' && (source === 'nodeseek' || source === 'linuxdo')
            ? {
                kind: 'action-required',
                group,
                action: {
                  type: `${source === 'nodeseek' ? 'nodeseek' : 'linuxdo'}-verification`,
                  message: sourceError.message
                }
              }
            : remoteSearchResult(group);
        finishDiagnosticTrace(trace, data.timedOut ? 'partial' : sourceError ? 'failure' : 'success', {
          source,
          itemCount: data.items.length,
          ...(sourceError ? { reason: normalizeDiagnosticReason(sourceError.message) } : {})
        });
        return result;
      } catch (error) {
        if (signal.aborted) {
          finishDiagnosticTrace(trace, 'canceled', { source, reason: 'canceled' });
          throw error;
        }
        let sourceError = sourceErrorFromUnknown(source, error);
        if (
          source === 'linuxdo' &&
          plan.state === 'ready' &&
          plan.lane === 'authenticated' &&
          sourceError.kind === 'ordinary' &&
          typeof error === 'object' &&
          error !== null &&
          'status' in error &&
          error.status === 429
        ) {
          const reconciliation = await reconcileIdentityStatus(source);
          if (signal.aborted) {
            finishDiagnosticTrace(trace, 'canceled', { source, reason: 'canceled' });
            throw new RequestCanceledError();
          }
          const currentPlan = readGateway.getReadPlan(source, 'search');
          if (
            currentPlan.cacheScope !== plan.cacheScope ||
            reconciliation.status === 'anonymous' ||
            reconciliation.status === 'changed'
          ) {
            finishDiagnosticTrace(trace, 'stale', { source, reason: 'superseded' });
            throw new RequestCanceledError();
          }
          if (reconciliation.status === 'unknown') {
            sourceError = {
              ...sourceError,
              message: 'linux.do 登录状态暂时无法确认；原站搜索同时返回频控，请稍后重试。'
            };
          }
        }
        const group: SearchGroup = {
          source,
          label: sourceLabel(source),
          items: [],
          error: sourceError.message,
          errorKind: searchErrorKind(sourceError),
          authNotice: authNoticeForSourceError(sourceError) || sourceStatusNotice,
          hasMore: false,
          nextPage: null
        };
        finishDiagnosticTrace(
          trace,
          sourceError.kind === 'verification-required' ||
            sourceError.kind === 'login-required' ||
            sourceError.kind === 'permission-denied'
            ? 'blocked'
            : 'failure',
          { source, reason: normalizeDiagnosticReason(error) }
        );
        if (source === 'yaohuo' && yaohuoErrorRequiresLoginPanel(sourceError)) {
          return { kind: 'action-required', group, action: { type: 'yaohuo-login', message: sourceError.message } };
        }
        if (source === 'nodeseek' && sourceError.kind === 'verification-required') {
          return {
            kind: 'action-required',
            group,
            action: { type: 'nodeseek-verification', message: sourceError.message }
          };
        }
        if (source === 'linuxdo' && sourceError.kind === 'verification-required') {
          return {
            kind: 'action-required',
            group,
            action: { type: 'linuxdo-verification', message: sourceError.message }
          };
        }
        return { kind: 'failed', group };
      }
    },
    [categories, reconcileIdentityStatus, sessionViewModels, readGateway]
  );

  const submittedSource = submittedSearch?.source === 'all' ? 'v2ex' : submittedSearch?.source || 'v2ex';
  const readSearchPage = useCallback(
    async (
      plan: ForumReadPlan,
      query: string,
      param: SearchPageParam,
      signal: AbortSignal,
      sort: SearchSort,
      filter?: SourceSearchFilter,
      retained?: SearchGroup
    ) => {
      const result = await runRemoteSearchSource(plan, query, param, signal, sort, filter);
      if (result.kind !== 'success') throw new SearchPageError(param, result);
      if (retained?.timedOut)
        return { ...result, group: { ...result.group, items: mergeTopics(retained.items, result.group.items) } };
      return result;
    },
    [runRemoteSearchSource]
  );
  const submittedFilter = submittedSearch?.source === 'all' ? undefined : submittedSearch?.filters[submittedSource];
  const submittedSort = submittedSearch
    ? remoteSearchSort(submittedSearch.source, submittedSearch.filters)
    : 'relevance';
  const singleSearchPlan = readGateway.getReadPlan(submittedSource, 'search');
  const singleExternalSearchUrl = externalSearchUrlForPlan(singleSearchPlan, submittedSearch?.query || '');
  const singleSearchKey = useMemo(
    () =>
      searchCacheKey(
        singleSearchPlan,
        'pages',
        submittedSearch?.query || '',
        submittedSort,
        submittedFilter,
        sessionEpochs
      ),
    [
      submittedSource,
      submittedSearch?.query,
      singleSearchPlan.cacheScope,
      submittedSort,
      submittedFilter,
      sessionEpochs
    ]
  );

  const aggregatePlans = aggregateSources.map((source) => readGateway.getReadPlan(source, 'search'));
  const externalSearchSources = aggregatePlans.filter(searchPlanUsesExternalBrowser).map((plan) => plan.source);
  const aggregateQuerySources = submittedSearch ? aggregateSources : NO_AGGREGATE_QUERY_SOURCES;
  const overviewSources = submittedSearch?.source === 'all' ? aggregateSources : NO_AGGREGATE_QUERY_SOURCES;
  const aggregateExternalSearchUrls =
    submittedSearch?.source === 'all'
      ? aggregatePlans.map((plan) => externalSearchUrlForPlan(plan, submittedSearch.query))
      : [];
  const aggregateExternalSearchKey = aggregateExternalSearchUrls.join('\u0000');
  const aggregateSorts = aggregateQuerySources.map((source) => remoteSearchSort(source, DEFAULT_SEARCH_FILTERS));
  const aggregateKeys = aggregateQuerySources.map((source, index) => {
    const plan = aggregatePlans[index];
    return searchCacheKey(
      plan,
      'preview',
      submittedSearch?.query || '',
      aggregateSorts[index],
      DEFAULT_SEARCH_FILTERS[source],
      sessionEpochs
    );
  });
  const aggregatePageKeys = overviewSources.map((source, index) => {
    const plan = aggregatePlans[index];
    return searchCacheKey(
      plan,
      'pages',
      submittedSearch?.query || '',
      aggregateSorts[index],
      DEFAULT_SEARCH_FILTERS[source],
      sessionEpochs
    );
  });
  const searchReadScope = hashKey(submittedSearch?.source === 'all' ? aggregateKeys : singleSearchKey);
  const activeSearchRead = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeSearchRead.current = searchActive ? searchReadScope : null;
    return () => {
      activeSearchRead.current = null;
    };
  }, [searchActive, searchReadScope]);
  const searchReadIsCurrent = useCallback(() => activeSearchRead.current === searchReadScope, [searchReadScope]);
  const aggregateQueries = useQueries({
    queries: aggregateQuerySources.map((source, index) => ({
      queryKey: aggregateKeys[index],
      enabled: Boolean(
        searchActive &&
        submittedSearch?.query &&
        submittedSearch.source === 'all' &&
        !aggregateExternalSearchUrls[index]
      ),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        readSearchPage(
          aggregatePlans[index],
          submittedSearch?.query || '',
          1,
          signal,
          aggregateSorts[index],
          DEFAULT_SEARCH_FILTERS[source],
          queryClient.getQueryData<RemoteSearchSourceResult>(aggregateKeys[index])?.group
        )
    })),
    // Keep in-flight previews warm when opening one source. Only publish them to the overview.
    combine: submittedSearch?.source === 'all' ? combineAggregateSearchQueries : selectHiddenAggregateSearch
  });

  const promoteAggregateSearchPage = useCallback(
    (source: Source) => {
      if (submittedSearch?.source !== 'all' || submittedSearch.query !== searchQuery.trim()) return;
      const index = aggregateSources.indexOf(source);
      if (index < 0 || aggregateExternalSearchUrls[index]) return;
      const preview = aggregateQueries[index];
      const pageKey = aggregatePageKeys[index];
      if (
        !preview?.data ||
        preview.data.kind !== 'success' ||
        preview.data.group.timedOut ||
        preview.error ||
        preview.isFetching ||
        !pageKey
      )
        return;
      const targetKey = forumQueryKeys.search({
        source,
        lane: 'pages',
        query: submittedSearch.query,
        readPlanScope: readGateway.getReadPlan(source, 'search').cacheScope,
        sort: remoteSearchSort(source, searchFilters),
        filter: searchFilters[source],
        scope: sessionEpochs
      });
      if (hashKey(pageKey) !== hashKey(targetKey)) return;
      const targetState = queryClient.getQueryState(targetKey);
      if (targetState?.data !== undefined) return;
      queryClient.setQueryData<InfiniteData<RemoteSearchSourceResult, SearchPageParam>>(
        targetKey,
        firstSearchPageData(preview.data),
        { updatedAt: preview.dataUpdatedAt }
      );
    },
    [
      aggregatePageKeys,
      aggregateQueries,
      aggregateExternalSearchUrls,
      aggregateSources,
      queryClient,
      readGateway,
      searchFilters,
      searchQuery,
      sessionEpochs,
      submittedSearch
    ]
  );

  const singleSearchOptions: FirstPageInfiniteQueryOptions<RemoteSearchSourceResult, SearchPageParam> = {
    queryKey: singleSearchKey,
    enabled: Boolean(
      searchActive &&
      submittedSearch?.query &&
      submittedSearch.source !== 'all' &&
      submittedSearchSourceIncluded &&
      !singleExternalSearchUrl
    ),
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) => {
      const cached = queryClient.getQueryData<InfiniteData<RemoteSearchSourceResult, SearchPageParam>>(singleSearchKey);
      const index = cached?.pageParams.findLastIndex((param) => hashKey([param]) === hashKey([pageParam])) ?? -1;
      return readSearchPage(
        singleSearchPlan,
        submittedSearch?.query || '',
        pageParam,
        signal,
        submittedSort,
        submittedFilter,
        cached?.pages[index]?.group
      );
    },
    getNextPageParam: (lastPage, _pages, lastPageParam) => {
      const group = lastPage.group;
      return nextSearchPageParam(group, lastPageParam);
    }
  };
  const [singleSearchQuery, refreshSearchFirstPage] = useFirstPageInfiniteQuery(singleSearchOptions);

  const aggregateGroups = useMemo(
    () =>
      overviewSources.map((source, index): SearchGroup => {
        const externalSearchUrl = aggregateExternalSearchUrls[index];
        if (externalSearchUrl) {
          return {
            source,
            label: sourceLabel(source),
            items: [],
            externalSearchUrl,
            settled: true,
            hasMore: false,
            nextPage: null
          };
        }
        const query = aggregateQueries[index];
        if (query.error) {
          const failed =
            query.error instanceof SearchPageError
              ? query.error.result.group
              : searchGroupForUnexpectedError(source, query.error);
          if (query.data) {
            return {
              ...query.data.group,
              authNotice: failed.authNotice,
              error: failed.error,
              errorKind: failed.errorKind,
              retainedResults: { retryPage: null },
              loading: query.isFetching
            };
          }
          return { ...failed, loading: query.isFetching };
        }
        if (query.data) {
          return { ...query.data.group, loading: query.isFetching };
        }
        return {
          source,
          label: sourceLabel(source),
          items: [],
          settled: false,
          loading: Boolean(searchActive && submittedSearch?.query && submittedSearch.source === 'all')
        };
      }),
    [
      aggregateExternalSearchKey,
      aggregateQueries,
      overviewSources,
      searchActive,
      submittedSearch?.query,
      submittedSearch?.source
    ]
  );
  const mergedSinglePages = useMemo(
    () => mergeSearchPages(singleSearchQuery.data?.pages || []),
    [singleSearchQuery.data?.pages]
  );
  const singleGroup = useMemo<SearchGroup | null>(() => {
    if (!submittedSearchSourceIncluded) return null;
    if (singleExternalSearchUrl) {
      return {
        source: submittedSource,
        label: sourceLabel(submittedSource),
        items: [],
        externalSearchUrl: singleExternalSearchUrl,
        settled: true,
        hasMore: false,
        nextPage: null
      };
    }
    let merged = mergedSinglePages;
    const error = singleSearchQuery.error;
    if (merged && error) {
      const failed =
        error instanceof SearchPageError ? error.result.group : searchGroupForUnexpectedError(submittedSource, error);
      const retryPage = singleSearchQuery.isFetchNextPageError && error instanceof SearchPageError ? error.page : null;
      merged = {
        ...merged,
        error: failed.error,
        errorKind: failed.errorKind,
        authNotice: failed.authNotice || merged.authNotice,
        retainedResults: { retryPage }
      };
    }
    if (merged) {
      return {
        ...merged,
        loading: singleSearchQuery.isFetching && !singleSearchQuery.isFetchingNextPage,
        loadingMore: singleSearchQuery.isFetchingNextPage
      };
    }
    if (singleSearchQuery.error instanceof SearchPageError) {
      return { ...singleSearchQuery.error.result.group, loading: singleSearchQuery.isFetching };
    }
    if (singleSearchQuery.error) {
      return {
        ...searchGroupForUnexpectedError(submittedSource, singleSearchQuery.error),
        loading: singleSearchQuery.isFetching
      };
    }
    return null;
  }, [
    mergedSinglePages,
    singleSearchQuery.error,
    singleSearchQuery.isFetchNextPageError,
    singleSearchQuery.isFetching,
    singleSearchQuery.isFetchingNextPage,
    submittedSearchSourceIncluded,
    submittedSource,
    singleExternalSearchUrl
  ]);
  const baseSearchGroups = useMemo(
    () =>
      submittedSearch?.source === 'all'
        ? aggregateGroups
        : submittedSearchSourceIncluded && singleGroup
          ? [singleGroup]
          : [],
    [aggregateGroups, singleGroup, submittedSearch?.source, submittedSearchSourceIncluded]
  );

  const linuxDoAiVisible = Boolean(
    aggregateSources.includes('linuxdo') &&
    submittedSearch?.query &&
    submittedSearch.source === 'linuxdo' &&
    submittedSearch.filters.linuxdo.order === 'relevance' &&
    sessionViewModels.linuxdo.isLoggedIn
  );
  const linuxDoAiFullQuery =
    linuxDoAiVisible && submittedSearch
      ? buildDiscourseSearchQuery(submittedSearch.query, submittedSearch.filters.linuxdo, categories)
      : '';
  const linuxDoSemanticPlan = readGateway.getReadPlan('linuxdo', 'semantic-search');
  const linuxDoAiScope =
    linuxDoAiVisible &&
    singleSearchPlan.state === 'ready' &&
    singleSearchPlan.lane === 'authenticated' &&
    linuxDoSemanticPlan.state === 'ready'
      ? hashKey([
          searchReadScope,
          linuxDoAiFullQuery,
          linuxDoSemanticPlan.cacheScope,
          sessionViewModels.linuxdo.currentUser?.id
        ])
      : null;
  const aiRun: LinuxDoAiRun =
    linuxDoAiRun.scope === linuxDoAiScope
      ? linuxDoAiRun
      : { scope: linuxDoAiScope, revision: linuxDoAiRun.revision + 1, choice: 'default' };
  if (aiRun !== linuxDoAiRun) setLinuxDoAiRun(aiRun);

  const linuxDoAiQuery = useQuery({
    queryKey: [
      ...forumQueryKeys.semanticSearch(linuxDoAiFullQuery, sessionEpochs, linuxDoSemanticPlan.cacheScope),
      { owner: linuxDoAiOwner, revision: aiRun.revision }
    ],
    enabled: searchActive && !linuxDoVerificationActive && linuxDoAiScope !== null,
    queryFn: async ({ signal }) => {
      const trace = beginDiagnosticTrace('search', 'searchSemanticTopics', { source: 'linuxdo' });
      try {
        markDiagnosticStage(trace, 'guard', { source: 'linuxdo', state: 'started' });
        const result = await readGateway.searchSemanticTopics(
          { source: 'linuxdo', query: linuxDoAiFullQuery, signal },
          { plan: linuxDoSemanticPlan, trace }
        );
        if (!result) throw new Error('AI 搜索未返回结果');
        if (result.errors.linuxdo) throw new Error(result.errors.linuxdo.message);
        if (sourceDiagnosticSummary(result)?.isParseEmpty) throw new Error('AI 搜索结果返回内容无法解析，请重试。');
        if (signal.aborted) {
          finishDiagnosticTrace(trace, 'canceled', { source: 'linuxdo', reason: 'canceled' });
          return result;
        }
        markDiagnosticStage(trace, 'apply', { source: 'linuxdo', itemCount: result.items.length });
        finishDiagnosticTrace(trace, 'success', { source: 'linuxdo', itemCount: result.items.length });
        return result;
      } catch (error) {
        finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
          source: 'linuxdo',
          reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error)
        });
        throw error;
      }
    }
  });
  useEffect(() => {
    if (!linuxDoVerificationActive) return;
    void queryClient.cancelQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] === 'forum' &&
        queryKey[1] === 'linuxdo' &&
        (queryKey[2] === 'semantic-search' || queryKey[2] === 'search-tags' || queryKey[2] === 'search-users')
    });
  }, [linuxDoVerificationActive, queryClient]);
  const linuxDoNoExactMatches =
    singleGroup?.noMatches === true &&
    !singleGroup.items.length &&
    !singleGroup.error &&
    !singleGroup.loading &&
    !singleGroup.hasMore;
  const linuxDoAiDefaultEnabled = linuxDoNoExactMatches && linuxDoAiQuery.isSuccess;
  const linuxDoAiEnabled = aiRun.choice === 'default' ? linuxDoAiDefaultEnabled : aiRun.choice === 'on';
  const linuxDoAiState = useMemo<LinuxDoAiSearchState>(() => {
    if (linuxDoAiScope === null) return { status: 'idle', enabled: false, count: 0 };
    const count = linuxDoAiQuery.data?.items.length || 0;
    const enabled = count > 0 && linuxDoAiEnabled;
    if (linuxDoAiQuery.isPending || (linuxDoAiQuery.isError && linuxDoAiQuery.isFetching))
      return { status: 'loading', enabled, count };
    if (linuxDoAiQuery.isError) {
      const failure = linuxDoAiFailureState(linuxDoAiQuery.error);
      return failure.status === 'error' ? { ...failure, enabled, count } : failure;
    }
    return count
      ? { status: 'ready', enabled, count, ...(enabled && linuxDoNoExactMatches ? { noExactMatches: true } : {}) }
      : { status: 'empty', enabled: false, count: 0, message: '未找到 AI 结果' };
  }, [
    linuxDoAiEnabled,
    linuxDoAiQuery.data?.items.length,
    linuxDoAiQuery.error,
    linuxDoAiQuery.isError,
    linuxDoAiQuery.isFetching,
    linuxDoAiQuery.isPending,
    linuxDoAiScope,
    linuxDoNoExactMatches
  ]);
  const searchGroups = useMemo(
    () =>
      linuxDoAiState.enabled
        ? baseSearchGroups.map((group) =>
            group.source === 'linuxdo' && !group.error && !group.externalSearchUrl
              ? { ...group, items: mergeLinuxDoAiTopics(group.items, linuxDoAiQuery.data?.items || [], true) }
              : group
          )
        : baseSearchGroups,
    [baseSearchGroups, linuxDoAiQuery.data?.items, linuxDoAiState.enabled]
  );

  const loadMoreSearchSource = useCallback(
    async (source: Source, page: number, explicitRetry = false): Promise<LinuxDoReadResumeOutcome> => {
      if (
        !searchReadIsCurrent() ||
        !enabledSearchSourcesRef.current.includes(source) ||
        submittedSearch?.source === 'all' ||
        source !== submittedSource
      ) {
        return 'stale';
      }
      const current =
        queryClient.getQueryState<InfiniteData<RemoteSearchSourceResult, SearchPageParam>>(singleSearchKey);
      if (!current || current.fetchStatus !== 'idle') return 'stale';
      const last = current.data?.pages.at(-1);
      const group = last?.group ?? null;
      const retryPage =
        current.status === 'error' &&
        current.fetchMeta?.fetchMore?.direction === 'forward' &&
        current.error instanceof SearchPageError
          ? current.error.page
          : (group?.retainedResults?.retryPage ?? group?.nextPage);
      if (retryPage !== page) return 'stale';
      if (explicitRetry && source === 'yaohuo' && current.status === 'error') {
        searchRecovery.newIntent();
        yaohuoLoginHandledRef.current = false;
      }
      const result = await singleSearchQuery.fetchNextPage({ cancelRefetch: false });
      if (!searchReadIsCurrent()) return 'stale';
      if (!result.isError && group?.timedOut) {
        queryClient.setQueryData<InfiniteData<RemoteSearchSourceResult, SearchPageParam>>(singleSearchKey, (data) => {
          if (!data || data.pageParams.length < 2) return data;
          const last = data.pageParams.length - 1;
          if (hashKey([data.pageParams[last - 1]]) !== hashKey([data.pageParams[last]])) return data;
          return {
            pages: data.pages.filter((_, index) => index !== last - 1),
            pageParams: data.pageParams.filter((_, index) => index !== last - 1)
          };
        });
      }
      return result.isError ? 'failed' : 'completed';
    },
    [
      queryClient,
      searchReadIsCurrent,
      searchRecovery,
      singleSearchKey,
      singleSearchQuery.fetchNextPage,
      submittedSearch?.source,
      submittedSource
    ]
  );

  const retrySearchSource = useCallback(
    (source: Source) => {
      if (!searchReadIsCurrent() || !enabledSearchSourcesRef.current.includes(source)) return;
      const plan = readGateway.getReadPlan(source, 'search');
      if (searchPlanUsesExternalBrowser(plan)) return;
      searchRecovery.newIntent();
      if (source === 'yaohuo') yaohuoLoginHandledRef.current = false;
      if (
        plan.state === 'blocked' &&
        (plan.reason === 'identity-pending' || plan.reason === 'identity-unavailable') &&
        isSessionSource(source)
      ) {
        void reconcileIdentityStatus(source);
        return;
      }
      if (submittedSearch?.source === 'all') {
        const index = aggregateSources.indexOf(source);
        if (index >= 0) void aggregateQueries[index].refetch({ cancelRefetch: false });
        return;
      }
      if (source !== submittedSource) return;
      const timedOutPage = singleSearchQuery.data?.pages.at(-1)?.group.retainedResults?.retryPage;
      if (timedOutPage) {
        void loadMoreSearchSource(source, timedOutPage, true);
      } else if (singleSearchQuery.isFetchNextPageError) {
        void singleSearchQuery.fetchNextPage({ cancelRefetch: false });
      } else {
        void refreshSearchFirstPage();
      }
    },
    [
      aggregateQueries,
      aggregateSources,
      loadMoreSearchSource,
      reconcileIdentityStatus,
      readGateway,
      searchReadIsCurrent,
      singleSearchQuery.fetchNextPage,
      singleSearchQuery.data,
      singleSearchQuery.isFetchNextPageError,
      refreshSearchFirstPage,
      submittedSearch?.source,
      submittedSource,
      searchRecovery
    ]
  );

  const recoveryScope =
    searchActive &&
    submittedSearch &&
    submittedSearchSourceIncluded &&
    submittedSearch.source !== 'all' &&
    searchQuery.trim() === submittedSearch.query
      ? hashKey([
          submittedSearch.source,
          submittedSearch.query,
          submittedFilter,
          submittedSort,
          isSessionSource(submittedSource)
            ? [sessionEpochs[submittedSource], sessionViewModels[submittedSource].currentUser?.id]
            : null
        ])
      : null;
  useLayoutEffect(() => {
    searchRecovery.observe(recoveryScope);
    return () => searchRecovery.observe(null);
  }, [recoveryScope, searchRecovery]);
  useEffect(() => {
    if (
      !searchActive ||
      !submittedSearch ||
      !submittedSearchSourceIncluded ||
      submittedSearch.source === 'all' ||
      searchQuery.trim() !== submittedSearch.query
    )
      return;
    const error = singleSearchQuery.error;
    const result = error instanceof SearchPageError ? error.result : singleSearchQuery.data?.pages.at(-1);
    if (result?.kind === 'success' && submittedSearch.source === 'yaohuo') {
      yaohuoLoginHandledRef.current = false;
      return;
    }
    if (result?.kind !== 'action-required' || !searchRecovery.accept(result)) return;
    const { type, message } = result.action;
    if (type === 'yaohuo-login') {
      if (yaohuoLoginHandledRef.current) return;
      yaohuoLoginHandledRef.current = true;
      showYaohuoLogin(message);
      return;
    }
    const source = type === 'linuxdo-verification' ? 'linuxdo' : 'nodeseek';
    if (source !== submittedSearch.source || !(error instanceof SearchPageError)) return;
    const recoveryTicket = searchRecovery.capture();
    const isCurrent = () => searchRecovery.current(recoveryTicket) && enabledSearchSourcesRef.current.includes(source);
    const ownsRead = () =>
      isCurrent() && readGateway.getReadPlan(source, 'search').cacheScope === singleSearchPlan.cacheScope;
    const page =
      singleSearchQuery.isFetchNextPageError && error.page > 1
        ? ({ kind: 'next', pageParam: error.pageParam } as const)
        : ({ kind: 'first' } as const);
    const recovery: ReadRecovery = {
      queryKey: singleSearchKey,
      isCurrent,
      resume: async (signal) => {
        const resumed = await resumeInfiniteQueryPage(queryClient, singleSearchOptions, page, ownsRead, signal);
        if (resumed.kind === 'stale') return 'stale';
        if (resumed.kind === 'success') return 'completed';
        if (
          resumed.error instanceof SearchPageError &&
          resumed.error.result.kind === 'action-required' &&
          resumed.error.result.action.type === type
        ) {
          searchRecovery.remember(resumed.error.result);
          return 'verification-required';
        }
        return sourceReadRecoveryOutcome(source, resumed.error);
      }
    };
    if (source === 'linuxdo') void showLinuxDoVerification(message, recovery);
    else showNodeSeekVerification(message, recovery);
  }, [
    queryClient,
    readGateway,
    showLinuxDoVerification,
    showNodeSeekVerification,
    showYaohuoLogin,
    singleSearchKey,
    singleSearchOptions,
    singleSearchPlan.cacheScope,
    singleSearchQuery.data?.pages,
    singleSearchQuery.error,
    singleSearchQuery.errorUpdatedAt,
    singleSearchQuery.isFetchNextPageError,
    searchQuery,
    searchActive,
    submittedSearch,
    submittedSearchSourceIncluded,
    searchRecovery
  ]);

  const runSearch = useCallback(
    async (runOptions: Partial<SearchRunOptions> = {}): Promise<LinuxDoReadResumeOutcome> => {
      if (!searchReadIsCurrent()) return 'stale';
      const query = (runOptions.query ?? searchQuery).trim();
      if (!query) {
        notify('请输入搜索词');
        return 'completed';
      }
      if (!positiveSearchQuery(query).trim()) {
        notify('请输入至少一个搜索关键词');
        return 'completed';
      }
      const source = runOptions.source ?? searchSource;
      if (source !== 'all' && !enabledSearchSourcesRef.current.includes(source)) return 'stale';
      searchRecovery.newIntent();
      if (source === 'yaohuo') yaohuoLoginHandledRef.current = false;
      const filters = snapshotSearchFilters(runOptions.filters ?? searchFilters);
      if (runOptions.query !== undefined) setSearchQuery(query);
      if (runOptions.source !== undefined) setSearchSourceState(source);
      addRecentSearch(query);
      if (source === 'linuxdo' && linuxDoAiScope !== null) {
        setLinuxDoAiRun((current) => ({ ...current, revision: current.revision + 1, choice: 'default' }));
      }
      const next = { query, source, filters };
      const same =
        submittedSearch &&
        submittedSearch.query === query &&
        submittedSearch.source === source &&
        JSON.stringify(submittedSearch.filters) === JSON.stringify(filters);
      if (same) {
        if (source === 'all') {
          aggregateQueries.forEach((result, index) => {
            const aggregateSource = aggregateSources[index];
            if (
              aggregateSource &&
              !externalSearchUrlForPlan(readGateway.getReadPlan(aggregateSource, 'search'), query)
            ) {
              void result.refetch({ cancelRefetch: false });
            }
          });
        } else if (!externalSearchUrlForPlan(readGateway.getReadPlan(source, 'search'), query)) {
          void refreshSearchFirstPage();
        }
      } else {
        for (const target of source === 'all' ? aggregateSources : [source]) {
          const plan = readGateway.getReadPlan(target, 'search');
          if (externalSearchUrlForPlan(plan, query)) continue;
          const targetFilters = source === 'all' ? DEFAULT_SEARCH_FILTERS : filters;
          const filter = targetFilters[target];
          const sort = remoteSearchSort(target, targetFilters);
          const key = searchCacheKey(plan, source === 'all' ? 'preview' : 'pages', query, sort, filter, sessionEpochs);
          if (queryClient.getQueryData(key) === undefined) continue;
          const reload =
            source === 'all'
              ? queryClient.fetchQuery({
                  queryKey: key,
                  staleTime: 0,
                  queryFn: ({ signal }) => readSearchPage(plan, query, 1, signal, sort, filter)
                })
              : queryClient.fetchInfiniteQuery({
                  queryKey: key,
                  staleTime: 0,
                  initialPageParam: 1 as SearchPageParam,
                  pages: 1,
                  queryFn: ({ pageParam, signal }) => readSearchPage(plan, query, pageParam, signal, sort, filter),
                  getNextPageParam: (last, _pages, param) => nextSearchPageParam(last.group, param)
                });
          void reload.catch(() => undefined);
        }
        setSubmittedSearch(next);
      }
      if (source !== 'all') {
        const externalSearchUrl = externalSearchUrlForPlan(readGateway.getReadPlan(source, 'search'), query);
        if (externalSearchUrl) {
          try {
            await onOpenExternalSearch?.(externalSearchUrl);
          } catch {
            notify('无法打开 Google 搜索');
          }
        }
      }
      return 'completed';
    },
    [
      addRecentSearch,
      aggregateQueries,
      aggregateSources,
      linuxDoAiScope,
      notify,
      onOpenExternalSearch,
      queryClient,
      readGateway,
      readSearchPage,
      searchReadIsCurrent,
      searchFilters,
      searchQuery,
      searchSource,
      refreshSearchFirstPage,
      sessionEpochs,
      submittedSearch,
      searchRecovery
    ]
  );

  const editSearchQuery = useCallback((query: string) => {
    setSearchQuery(query);
    setSubmittedSearch((current) => (current?.query === query.trim() ? current : null));
  }, []);

  const setSearchSource = useCallback(
    (source: FeedSource) => {
      if (source !== 'all' && !enabledSearchSourcesRef.current.includes(source)) return;
      searchRecovery.newIntent();
      if (source !== 'all') promoteAggregateSearchPage(source);
      setSearchSourceState(() => source);
      setSubmittedSearch((current) =>
        current && current.query === searchQuery.trim()
          ? { ...current, source, filters: snapshotSearchFilters(searchFilters) }
          : current
      );
    },
    [promoteAggregateSearchPage, searchFilters, searchQuery, searchRecovery]
  );

  const applySearchFilter = useCallback(
    (source: Source, filter: SourceSearchFilter) => {
      if (!enabledSearchSourcesRef.current.includes(source)) return;
      if (
        submittedSearch?.source === source &&
        submittedSearch.query === searchQuery.trim() &&
        hashKey([submittedSearch.filters[source]]) !== hashKey([filter])
      )
        searchRecovery.newIntent();
      const next = { ...searchFilters, [source]: filter };
      setSearchFilters(next);
      setSubmittedSearch((submitted) =>
        submitted && submitted.source === source && submitted.query === searchQuery.trim()
          ? { ...submitted, filters: snapshotSearchFilters(next) }
          : submitted
      );
    },
    [searchFilters, searchQuery, searchRecovery, submittedSearch]
  );

  const candidateSource = searchSource !== 'all' && isDiscourseSource(searchSource) ? searchSource : 'linuxdo';
  const tagReadPlan = readGateway.getReadPlan(candidateSource, 'search-tags');
  const userReadPlan = readGateway.getReadPlan(candidateSource, 'search-users');
  const searchCandidateReadPlanScopes = useMemo(
    () => ({ tags: tagReadPlan.cacheScope, users: userReadPlan.cacheScope }),
    [tagReadPlan.cacheScope, userReadPlan.cacheScope]
  );
  const searchDiscourseTags = useCallback(
    async (options: Omit<Parameters<ReadGateway['searchTagOptions']>[0], 'source'> & { source?: DiscourseSource }) => {
      const source = options.source || 'linuxdo';
      if (!enabledSearchSourcesRef.current.includes(source)) return [];
      const { source: _source, ...request } = options;
      const trace = beginDiagnosticTrace('search', 'searchTagOptions', { source });
      markDiagnosticStage(trace, 'guard', {
        source,
        state: 'started',
        hasQuery: Boolean(options.query?.trim())
      });
      return runSearchOptions(source, trace, options.signal, () =>
        readGateway.searchTagOptions({ source, ...request }, { plan: tagReadPlan, trace })
      );
    },
    [readGateway, candidateSource, tagReadPlan.cacheScope]
  );

  const searchDiscourseUsers = useCallback(
    async (options: Omit<Parameters<ReadGateway['searchUserOptions']>[0], 'source'> & { source?: DiscourseSource }) => {
      const source = options.source || 'linuxdo';
      if (!enabledSearchSourcesRef.current.includes(source)) return [];
      const { source: _source, ...request } = options;
      const trace = beginDiagnosticTrace('search', 'searchUserOptions', { source });
      markDiagnosticStage(trace, 'guard', { source, state: 'started', hasQuery: Boolean(options.term.trim()) });
      return runSearchOptions(source, trace, options.signal, () =>
        readGateway.searchUserOptions({ source, ...request }, { plan: userReadPlan, trace })
      );
    },
    [readGateway, candidateSource, userReadPlan.cacheScope]
  );

  const toggleLinuxDoAiSearch = useCallback(() => {
    if (!searchReadIsCurrent() || linuxDoAiState.status !== 'ready') return;
    setLinuxDoAiRun((current) => {
      if (current.revision !== aiRun.revision) return current;
      const enabled = current.choice === 'default' ? linuxDoAiDefaultEnabled : current.choice === 'on';
      return { ...current, choice: enabled ? 'off' : 'on' };
    });
  }, [aiRun.revision, linuxDoAiDefaultEnabled, linuxDoAiState.status, searchReadIsCurrent]);
  const retryLinuxDoAiSearch = useCallback(() => {
    if (
      searchReadIsCurrent() &&
      enabledSearchSourcesRef.current.includes('linuxdo') &&
      !linuxDoVerificationActive &&
      linuxDoAiScope !== null &&
      linuxDoAiQuery.isError
    ) {
      void linuxDoAiQuery.refetch({ cancelRefetch: false });
    }
  }, [linuxDoAiQuery.isError, linuxDoAiQuery.refetch, linuxDoAiScope, linuxDoVerificationActive, searchReadIsCurrent]);
  const abortSearchRequests = useCallback(() => {
    searchRecovery.observe(null);
    void queryClient.cancelQueries({
      predicate: ({ queryKey }) =>
        queryKey[0] === 'forum' &&
        typeof queryKey[2] === 'string' &&
        (queryKey[2].startsWith('search') || queryKey[2] === 'semantic-search')
    });
  }, [queryClient, searchRecovery]);
  useEffect(() => {
    if (!searchActive) abortSearchRequests();
  }, [abortSearchRequests, searchActive]);
  useEffect(() => abortSearchRequests, [abortSearchRequests]);

  return {
    applySearchFilter,
    externalSearchSources,
    loadMoreSearchSource,
    recentSearches,
    removeRecentSearch,
    retrySearchSource,
    retryLinuxDoAiSearch,
    runSearch,
    searchBusy:
      !searchActive || !submittedSearch
        ? false
        : submittedSearch.source === 'all'
          ? aggregateQueries.some((query, index) => !aggregateExternalSearchUrls[index] && query.isPending)
          : submittedSearchSourceIncluded && !singleExternalSearchUrl && singleSearchQuery.isFetching,
    searchFilters,
    searchGroups,
    searchCandidateReadPlanScopes,
    searchCandidateRequestsEnabled:
      searchActive &&
      !(candidateSource === 'linuxdo' && linuxDoVerificationActive) &&
      tagReadPlan.state === 'ready' &&
      userReadPlan.state === 'ready',
    searchDiscourseTags,
    searchDiscourseUsers,
    linuxDoAiState,
    linuxDoAiVisible,
    searchQuery,
    searchReadScope,
    searchSource,
    submittedSearchQuery: submittedSearch?.query || '',
    setSearchQuery: editSearchQuery,
    setSearchSource,
    toggleLinuxDoAiSearch
  };
}
