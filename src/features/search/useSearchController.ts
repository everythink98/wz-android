import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useState } from 'react';
import { createSearchRecoveryOwner } from './searchRecoveryOwner';
import { hashKey, useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { isSessionSource, type DiscourseSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import { createTopicPageProjection } from '@/domain/forum/feed';
import {
  type SearchPage,
  type SearchPageParam,
  type SearchPages,
  searchPageNumber,
  searchPageGroup,
  mergeSearchPages,
  retainedSearchPage,
  nextSearchPage,
  type RemoteSearchSourceResult,
  type SearchGroup
} from '@/platform/query/searchPages';
import {
  buildDiscourseSearchQuery,
  DEFAULT_SEARCH_FILTERS,
  parseSearchExpression,
  type SearchFilterState,
  type SourceSearchFilter
} from '@/domain/forum/searchFilters';
import { useRecentSearchHistory } from './useRecentSearchHistory';
import type { SearchReadGateway } from '@/sources/readGateway';
import { sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceLabel } from '@/domain/forum/presentation';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { sourceErrorFromUnknown, sourceReadAction, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { authNoticeForSource, authNoticeForSourceError } from '@/domain/session/siteSessionPrompts';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { Category, FeedSource, Source, SourceErrorInfo } from '@/domain/forum/models';
import { searchGroupRetryPage } from './listItems';
import { linuxDoAiFailureState, mergeLinuxDoAiTopics, type LinuxDoAiSearchState } from './aiSearch';
import {
  searchPagesQuery,
  canPromotePreview,
  searchRequest,
  searchPreview,
  searchSubmission,
  sameSearch,
  siteSearch,
  type SearchRequest,
  type SubmittedSearch,
  type SearchRunOptions
} from './searchRun';
import {
  buildExternalForumSearchUrl,
  isExternalForumSearchSource,
  type ExternalForumSearchSource
} from '@/domain/forum/externalSearch';
import type { AccountReconcileResult, ReadResumeOutcome } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { forumQueryKeys, forumQueryKind } from '@/platform/query/serverState';
import {
  resumeInfiniteQueryPage,
  useFirstPageInfiniteQuery,
  type FirstPageInfiniteQueryOptions
} from '@/platform/query/useFirstPageInfiniteQuery';
import { RequestCanceledError } from '@/platform/network/request';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

type LinuxDoAiRun = {
  scope: string | null;
  revision: number;
  choice: 'default' | 'on' | 'off';
};
type AggregateSearchQueryProjection = Pick<
  UseQueryResult<SearchPage>,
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

type CandidateSearch = 'searchTagOptions' | 'searchUserOptions';
type CandidateOptions<K extends CandidateSearch> = Omit<Parameters<SearchReadGateway[K]>[0], 'source'> & {
  source?: DiscourseSource;
};

async function runSearchOptions<Item>(
  source: DiscourseSource,
  operation: CandidateSearch,
  term: string | undefined,
  signal: AbortSignal | undefined,
  read: (trace: DiagnosticTrace) => Promise<Item[]>
) {
  const trace = beginDiagnosticTrace('search', operation, { source });
  markDiagnosticStage(trace, 'guard', { source, state: 'started', hasQuery: Boolean(term?.trim()) });
  try {
    const items = await read(trace);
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

function failedSearch(group: SearchGroup, error: SourceErrorInfo): RemoteSearchSourceResult {
  const action = sourceReadAction(group.source, error);
  return action ? { kind: 'action-required', group, action } : { kind: 'failed', group };
}

function searchErrorKind(error?: SourceErrorInfo): SearchGroup['errorKind'] {
  return error?.reason === 'query-too-short' || error?.reason === 'invalid-query' ? 'invalid-query' : error?.kind;
}

function externalSearchGroup(source: Source, externalSearchUrl: string): SearchGroup {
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

function searchGroupForError(source: Source, error: unknown): SearchGroup {
  if (error instanceof SearchPageError) return error.result.group;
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
  linuxDoVerificationActive,
  notify,
  onOpenExternalSearch,
  reconcileIdentityStatus,
  sessionViewModels,
  showLinuxDoVerification,
  showNodeSeekVerification,
  requestYaohuoVerification,
  showYaohuoLogin,
  readGateway
}: {
  active: boolean;
  categories: Category[];
  enabledSearchSources: readonly Source[];
  linuxDoVerificationActive: boolean;
  notify: (message: string) => void;
  onOpenExternalSearch?: (url: string) => void | Promise<void>;
  reconcileIdentityStatus: (source: SessionSource) => Promise<AccountReconcileResult>;
  sessionViewModels: SiteSessionViewModels;
  showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
  showNodeSeekVerification: (message: string, recovery: ReadRecovery) => void;
  showYaohuoLogin: (message?: string) => void;
  requestYaohuoVerification: (message: string, recovery: ReadRecovery) => boolean | void;
  readGateway: SearchReadGateway;
}) {
  const queryClient = useQueryClient();
  const searchActive = active;
  const aggregateSources = enabledSearchSources;
  const { recentSearches, addRecentSearch, removeRecentSearch } = useRecentSearchHistory(searchActive, notify);
  const [searchRecovery] = useState(createSearchRecoveryOwner);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchSource, setSearchSourceState] = useState<FeedSource>('all');
  const [searchFilters, setSearchFilters] = useState<SearchFilterState>(DEFAULT_SEARCH_FILTERS);
  const [submittedSearch, setSubmittedSearch] = useState<SubmittedSearch | null>(null);
  const [linuxDoAiRun, setLinuxDoAiRun] = useState<LinuxDoAiRun>({ scope: null, revision: 0, choice: 'default' });
  const linuxDoAiOwner = useId();
  const enabledSearchSourcesRef = useCommittedRef(enabledSearchSources);
  const searchSourceIncluded = searchSource === 'all' || enabledSearchSources.includes(searchSource);
  const submittedSearchSourceIncluded =
    !submittedSearch || submittedSearch.source === 'all' || enabledSearchSources.includes(submittedSearch.source);
  useLayoutEffect(() => {
    if (!searchSourceIncluded) setSearchSourceState('all');
    // Keep the draft, but a single-site submission never authorizes sending it elsewhere.
    if (!submittedSearchSourceIncluded) setSubmittedSearch(null);
  }, [searchSourceIncluded, submittedSearchSourceIncluded]);
  const runRemoteSearchSource = useCallback(
    async (
      { plan, input }: SearchRequest,
      param: SearchPageParam,
      signal: AbortSignal
    ): Promise<RemoteSearchSourceResult> => {
      const { source, query, sort, filter } = input;
      const page = searchPageNumber(param);
      const trace = beginDiagnosticTrace('search', page > 1 ? 'load-more' : 'run', { source, page });
      const sourceStatusNotice =
        plan.state === 'ready' && plan.lane === 'public'
          ? undefined
          : authNoticeForSource(source, sessionViewModels, 'search') || undefined;
      try {
        markDiagnosticStage(trace, 'guard', { source, page, state: page > 1 ? 'load-more' : 'started' });
        const data = await readGateway.searchTopics(
          {
            query,
            source,
            page,
            ...(typeof param === 'number' ? {} : { continuation: param.continuation, cursor: param.cursor }),
            limit: source === 'linuxdo' ? 50 : 30,
            categories,
            sort,
            filter,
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
        finishDiagnosticTrace(trace, data.timedOut ? 'partial' : sourceError ? 'failure' : 'success', {
          source,
          itemCount: data.items.length,
          ...(sourceError ? { reason: normalizeDiagnosticReason(sourceError.message) } : {})
        });
        return sourceError && !data.timedOut ? failedSearch(group, sourceError) : { kind: 'success', group };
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
            !sameReadAccess(plan, currentPlan) ||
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
        return failedSearch(group, sourceError);
      }
    },
    [categories, reconcileIdentityStatus, sessionViewModels, readGateway]
  );

  const readSearchPage = useCallback(
    async (request: SearchRequest, param: SearchPageParam, signal: AbortSignal) => {
      const {
        lane,
        queryKey: key,
        input: { sort }
      } = request;
      const retained =
        lane === 'preview'
          ? searchPageGroup(queryClient.getQueryData<SearchPage>(key))
          : retainedSearchPage(queryClient.getQueryData<SearchPages>(key), param);
      const result = await runRemoteSearchSource(request, param, signal);
      if (result.kind !== 'success') throw new SearchPageError(param, result);
      if (retained?.timedOut && retained.items.length)
        return { ...result, earlierHits: { items: retained.items, sort } };
      return result;
    },
    [queryClient, runRemoteSearchSource]
  );
  const singleRun = submittedSearch?.source === 'all' ? null : submittedSearch;
  const submittedSource = singleRun?.source;
  const discourse = readGateway.getReadPlans('linuxdo', 'search', 'semantic-search', 'search-tags', 'search-users');
  const aggregatePlans = aggregateSources.map((source) =>
    source === 'linuxdo' ? discourse.search : readGateway.getReadPlan(source, 'search')
  );
  const accessKey = hashKey(aggregatePlans);
  const singleSearchPlan = aggregatePlans.find((plan) => plan.source === submittedSource);
  const singleExternalSearchUrl =
    singleSearchPlan && singleRun ? externalSearchUrlForPlan(singleSearchPlan, singleRun.query) : undefined;
  const singleTarget = useMemo(
    () => (singleRun && singleSearchPlan ? searchRequest(singleSearchPlan, singleRun) : null),
    [accessKey, singleRun]
  );
  const pagesQuery = searchPagesQuery(singleTarget, readSearchPage);
  const singleSearchKey = pagesQuery.queryKey;

  const externalSearchSources = aggregatePlans.filter(searchPlanUsesExternalBrowser).map((plan) => plan.source);
  const overviewSources = submittedSearch?.source === 'all' ? aggregateSources : NO_AGGREGATE_QUERY_SOURCES;
  const previewQuery = submittedSearch?.query;
  const previews = useMemo(
    () =>
      previewQuery
        ? aggregatePlans.map((plan) => ({
            ...searchPreview(plan, previewQuery, readSearchPage),
            externalUrl: externalSearchUrlForPlan(plan, previewQuery)
          }))
        : [],
    [accessKey, previewQuery, readSearchPage]
  );
  const searchReadScope = hashKey(
    submittedSearch?.source === 'all' ? previews.map(({ options }) => options.queryKey) : singleSearchKey
  );
  const { isCurrent: searchReadIsCurrent } = useScopedVisit(searchActive ? searchReadScope : null);
  const aggregateQueries = useQueries({
    queries: previews.map(({ options, externalUrl }) => ({
      ...options,
      enabled: Boolean(searchActive && submittedSearch?.query && submittedSearch.source === 'all' && !externalUrl)
    })),
    // Keep in-flight previews warm when opening one source. Only publish them to the overview.
    combine: submittedSearch?.source === 'all' ? combineAggregateSearchQueries : selectHiddenAggregateSearch
  });

  const promoteAggregateSearchPage = useCallback(
    (source: Source) => {
      if (submittedSearch?.source !== 'all' || submittedSearch.query !== searchQuery.trim()) return;
      const index = aggregateSources.indexOf(source);
      if (index < 0 || previews[index]?.externalUrl) return;
      const preview = aggregateQueries[index];
      const previewRequest = previews[index]?.request;
      if (
        !preview?.data ||
        preview.data.kind !== 'success' ||
        preview.data.group.timedOut ||
        preview.error ||
        preview.isFetching ||
        !previewRequest
      )
        return;
      const target = searchRequest(
        readGateway.getReadPlan(source, 'search'),
        siteSearch(source, submittedSearch.query, searchFilters)
      );
      if (!canPromotePreview(previewRequest, target)) return;
      const targetKey = target.queryKey;
      const targetState = queryClient.getQueryState(targetKey);
      if (targetState?.data !== undefined) return;
      queryClient.setQueryData<SearchPages>(
        targetKey,
        { pages: [preview.data], pageParams: [1] },
        { updatedAt: preview.dataUpdatedAt }
      );
    },
    [
      previews,
      aggregateQueries,
      aggregateSources,
      queryClient,
      readGateway,
      searchFilters,
      searchQuery,
      submittedSearch
    ]
  );

  const singleSearchOptions: FirstPageInfiniteQueryOptions<SearchPage, SearchPageParam> = {
    ...pagesQuery,
    enabled: Boolean(searchActive && singleRun?.query && submittedSearchSourceIncluded && !singleExternalSearchUrl)
  };
  const [singleSearchQuery, refreshSearchFirstPage] = useFirstPageInfiniteQuery(singleSearchOptions);

  const aggregateGroups = useMemo(
    () =>
      overviewSources.map((source, index): SearchGroup => {
        const externalSearchUrl = previews[index]?.externalUrl;
        if (externalSearchUrl) return externalSearchGroup(source, externalSearchUrl);
        const query = aggregateQueries[index];
        const group = searchPageGroup(query.data);
        if (query.error) {
          const failed = searchGroupForError(source, query.error);
          if (group) {
            return {
              ...group,
              authNotice: failed.authNotice,
              error: failed.error,
              errorKind: failed.errorKind,
              retainedResults: { retryPage: null },
              loading: query.isFetching
            };
          }
          return { ...failed, loading: query.isFetching };
        }
        if (group) {
          return { ...group, loading: query.isFetching };
        }
        return {
          source,
          label: sourceLabel(source),
          items: [],
          settled: false,
          loading: Boolean(searchActive && submittedSearch?.query && submittedSearch.source === 'all')
        };
      }),
    [previews, aggregateQueries, overviewSources, searchActive, submittedSearch?.query, submittedSearch?.source]
  );
  // First-page hits can refer to different matches within a single topic.
  const [projectPages] = useState(() => createTopicPageProjection(true));
  const mergedSinglePages = useMemo(
    () => mergeSearchPages(singleSearchQuery.data?.pages || [], projectPages),
    [singleSearchQuery.data?.pages, projectPages]
  );
  const singleGroup = useMemo<SearchGroup | null>(() => {
    if (!submittedSource || !submittedSearchSourceIncluded) return null;
    if (singleExternalSearchUrl) return externalSearchGroup(submittedSource, singleExternalSearchUrl);
    let merged = mergedSinglePages;
    const error = singleSearchQuery.error;
    const failed = error && searchGroupForError(submittedSource, error);
    if (!merged) return failed ? { ...failed, loading: singleSearchQuery.isFetching } : null;
    if (failed) {
      const retryPage = singleSearchQuery.isFetchNextPageError && error instanceof SearchPageError ? error.page : null;
      merged = {
        ...merged,
        error: failed.error,
        errorKind: failed.errorKind,
        authNotice: failed.authNotice || merged.authNotice,
        retainedResults: { retryPage }
      };
    }
    return {
      ...merged,
      loading: singleSearchQuery.isFetching && !singleSearchQuery.isFetchingNextPage,
      loadingMore: singleSearchQuery.isFetchingNextPage
    };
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

  const linuxDoFilter = singleRun?.filter.source === 'linuxdo' ? singleRun.filter : undefined;
  const linuxDoAiVisible = Boolean(
    aggregateSources.includes('linuxdo') &&
    singleRun?.query &&
    linuxDoFilter?.order === 'relevance' &&
    sessionViewModels.linuxdo.isLoggedIn
  );
  const linuxDoAiFullQuery =
    linuxDoAiVisible && singleRun && linuxDoFilter
      ? buildDiscourseSearchQuery(singleRun.query, linuxDoFilter, categories)
      : '';
  const linuxDoSemanticPlan = discourse['semantic-search'];
  const linuxDoAiScope =
    linuxDoAiVisible &&
    singleSearchPlan?.state === 'ready' &&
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
      ...forumQueryKeys.semanticSearch(linuxDoSemanticPlan, linuxDoAiFullQuery),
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
      queryKey: forumQueryKeys.source('linuxdo'),
      predicate: ({ queryKey }) => {
        const kind = forumQueryKind(queryKey);
        return kind === 'semantic-search' || kind === 'search-tags' || kind === 'search-users';
      }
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
    async (source: Source, page: number, explicitRetry = false): Promise<ReadResumeOutcome> => {
      if (
        !searchReadIsCurrent() ||
        !enabledSearchSourcesRef.current.includes(source) ||
        submittedSearch?.source === 'all' ||
        source !== submittedSource
      ) {
        return 'stale';
      }
      const current = queryClient.getQueryState<SearchPages>(singleSearchKey);
      if (!current || current.fetchStatus !== 'idle') return 'stale';
      const last = current.data?.pages.at(-1);
      const group = last?.group ?? null;
      const retryPage =
        current.status === 'error'
          ? current.fetchMeta?.fetchMore?.direction === 'forward' && current.error instanceof SearchPageError
            ? current.error.page
            : null
          : group && searchGroupRetryPage(group);
      if (retryPage !== page) return 'stale';
      if (explicitRetry && current.status === 'error') searchRecovery.newIntent('retry', source);
      const result = await singleSearchQuery.fetchNextPage({ cancelRefetch: false });
      if (!searchReadIsCurrent()) return 'stale';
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
      searchRecovery.newIntent('retry', source);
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
      const retryPage = singleGroup?.error ? searchGroupRetryPage(singleGroup) : null;
      if (retryPage) {
        void loadMoreSearchSource(source, retryPage);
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
      singleGroup,
      refreshSearchFirstPage,
      submittedSearch?.source,
      submittedSource,
      searchRecovery
    ]
  );

  const recoveryScope =
    searchActive && singleTarget && submittedSearchSourceIncluded && searchQuery.trim() === singleTarget.input.query
      ? hashKey([
          singleTarget.input,
          singleTarget.plan.sessionEpoch,
          submittedSource && isSessionSource(submittedSource)
            ? sessionViewModels[submittedSource].currentUser?.id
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
      !singleSearchPlan ||
      !submittedSearch ||
      !submittedSearchSourceIncluded ||
      submittedSearch.source === 'all' ||
      searchQuery.trim() !== submittedSearch.query
    )
      return;
    const error = singleSearchQuery.error;
    const result = error instanceof SearchPageError ? error.result : singleSearchQuery.data?.pages.at(-1);
    const action = searchRecovery.takeAction(submittedSearch.source, result);
    if (!action) return;
    const { type, source, message } = action;
    if (type === 'login') {
      showYaohuoLogin(message);
      return;
    }
    if (!(error instanceof SearchPageError)) return;
    const recoveryTicket = searchRecovery.capture();
    const isCurrent = () => searchRecovery.current(recoveryTicket) && enabledSearchSourcesRef.current.includes(source);
    const ownsRead = () => isCurrent() && sameReadAccess(singleSearchPlan, readGateway.getReadPlan(source, 'search'));
    const page =
      singleSearchQuery.isFetchNextPageError && error.page > 1
        ? ({ kind: 'next', pageParam: error.pageParam } as const)
        : ({ kind: 'first' } as const);
    const recovery: ReadRecovery = {
      queryKey: singleSearchKey,
      plans: [singleSearchPlan],
      isCurrent,
      resume: async (signal) => {
        const resumed = await resumeInfiniteQueryPage(queryClient, singleSearchOptions, page, ownsRead, signal);
        if (resumed.kind === 'stale') return 'stale';
        if (resumed.kind === 'success') return 'completed';
        if (
          resumed.error instanceof SearchPageError &&
          resumed.error.result.kind === 'action-required' &&
          resumed.error.result.action.type === type &&
          resumed.error.result.action.source === source
        ) {
          searchRecovery.remember(resumed.error.result);
          return 'verification-required';
        }
        return sourceReadRecoveryOutcome(source, resumed.error);
      }
    };
    if (source === 'linuxdo') void showLinuxDoVerification(message, recovery);
    else if (source === 'yaohuo') requestYaohuoVerification(message, recovery);
    else showNodeSeekVerification(message, recovery);
  }, [
    queryClient,
    readGateway,
    showLinuxDoVerification,
    showNodeSeekVerification,
    requestYaohuoVerification,
    showYaohuoLogin,
    singleSearchKey,
    singleSearchOptions,
    singleSearchPlan?.cacheScope,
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
    async (runOptions: Partial<SearchRunOptions> = {}): Promise<ReadResumeOutcome> => {
      if (!searchReadIsCurrent()) return 'stale';
      const query = (runOptions.query ?? searchQuery).trim();
      if (!query) {
        notify('请输入搜索词');
        return 'completed';
      }
      if (!parseSearchExpression(query).adapterQuery.trim()) {
        notify('请输入至少一个搜索关键词');
        return 'completed';
      }
      const source = runOptions.source ?? searchSource;
      if (source !== 'all' && !enabledSearchSourcesRef.current.includes(source)) return 'stale';
      searchRecovery.newIntent('submit', source);
      const filters = runOptions.filters ?? searchFilters;
      if (runOptions.query !== undefined) setSearchQuery(query);
      if (runOptions.source !== undefined) setSearchSourceState(source);
      addRecentSearch(query);
      if (source === 'linuxdo' && linuxDoAiScope !== null) {
        setLinuxDoAiRun((current) => ({ ...current, revision: current.revision + 1, choice: 'default' }));
      }
      const next = searchSubmission({ query, source, filters });
      const repeated = sameSearch(submittedSearch, next);
      const targets = next.source === 'all' ? aggregateSources : [next.source];
      for (const [index, target] of targets.entries()) {
        const plan = readGateway.getReadPlan(target, 'search');
        const external = externalSearchUrlForPlan(plan, query);
        if (external) {
          if (next.source !== 'all') {
            if (!repeated) setSubmittedSearch(next);
            try {
              await onOpenExternalSearch?.(external);
            } catch {
              notify('无法打开 Google 搜索');
            }
            return 'completed';
          }
          continue;
        }
        if (repeated) {
          if (next.source === 'all') void aggregateQueries[index]?.refetch({ cancelRefetch: false });
          else void refreshSearchFirstPage();
        } else if (next.source === 'all') {
          const { options } = searchPreview(plan, query, readSearchPage);
          if (queryClient.getQueryData(options.queryKey) !== undefined)
            void queryClient.fetchQuery({ ...options, staleTime: 0 }).catch(() => undefined);
        } else {
          const pages = searchRequest(plan, next);
          if (queryClient.getQueryData(pages.queryKey) !== undefined)
            void queryClient
              .fetchInfiniteQuery({ ...searchPagesQuery(pages, readSearchPage), pages: 1, staleTime: 0 })
              .catch(() => undefined);
        }
      }
      if (!repeated) setSubmittedSearch(next);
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
      searchRecovery.newIntent('switch-source', source);
      if (source !== 'all') promoteAggregateSearchPage(source);
      setSearchSourceState(() => source);
      setSubmittedSearch((current) =>
        current && current.query === searchQuery.trim()
          ? searchSubmission({ source, query: current.query, filters: searchFilters })
          : current
      );
    },
    [promoteAggregateSearchPage, searchFilters, searchQuery, searchRecovery]
  );

  const applySearchFilter = useCallback(
    (source: Source, filter: SourceSearchFilter) => {
      if (filter.source !== source || !enabledSearchSourcesRef.current.includes(source)) return;
      const next = { ...searchFilters, [source]: filter };
      setSearchFilters(next);
      if (submittedSearch?.source !== source || submittedSearch.query !== searchQuery.trim()) return;
      const updated = siteSearch(source, submittedSearch.query, next);
      if (sameSearch(submittedSearch, updated)) return;
      searchRecovery.newIntent('filter', source);
      setSubmittedSearch(updated);
    },
    [searchFilters, searchQuery, searchRecovery, submittedSearch]
  );

  const { 'search-tags': tagReadPlan, 'search-users': userReadPlan } = discourse;
  const searchCandidatePlans = useMemo(
    () => ({ tags: tagReadPlan, users: userReadPlan }),
    [tagReadPlan.cacheScope, tagReadPlan.sessionEpoch, userReadPlan.cacheScope, userReadPlan.sessionEpoch]
  );
  const searchDiscourseTags = useCallback(
    async (options: CandidateOptions<'searchTagOptions'>) => {
      const source = options.source || 'linuxdo';
      if (!enabledSearchSourcesRef.current.includes(source)) return [];
      return runSearchOptions(source, 'searchTagOptions', options.query, options.signal, (trace) =>
        readGateway.searchTagOptions({ ...options, source }, { plan: tagReadPlan, trace })
      );
    },
    [readGateway, tagReadPlan.cacheScope, tagReadPlan.sessionEpoch]
  );

  const searchDiscourseUsers = useCallback(
    async (options: CandidateOptions<'searchUserOptions'>) => {
      const source = options.source || 'linuxdo';
      if (!enabledSearchSourcesRef.current.includes(source)) return [];
      return runSearchOptions(source, 'searchUserOptions', options.term, options.signal, (trace) =>
        readGateway.searchUserOptions({ ...options, source }, { plan: userReadPlan, trace })
      );
    },
    [readGateway, userReadPlan.cacheScope, userReadPlan.sessionEpoch]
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
      predicate: ({ queryKey }) => {
        const kind = forumQueryKind(queryKey);
        return kind?.startsWith('search') || kind === 'semantic-search';
      }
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
          ? aggregateQueries.some((query, index) => !previews[index]?.externalUrl && query.isPending)
          : submittedSearchSourceIncluded && !singleExternalSearchUrl && singleSearchQuery.isFetching,
    searchFilters,
    searchGroups,
    searchCandidatePlans,
    searchCandidateRequestsEnabled:
      searchActive && !linuxDoVerificationActive && tagReadPlan.state === 'ready' && userReadPlan.state === 'ready',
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
