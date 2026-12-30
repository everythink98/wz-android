import { useCallback, useState, useLayoutEffect, useEffect, useMemo, useRef } from 'react';
import { hashKey, useQueryClient, useQuery, useQueries, skipToken } from '@tanstack/react-query';
import { createTopicPageProjection } from '@/domain/forum/feed';
import {
  buildExternalForumSearchUrl,
  isExternalForumSearchSource,
  type ExternalForumSearchSource
} from '@/domain/forum/externalSearch';
import type { Category, FeedSource, Source, SourceErrorInfo } from '@/domain/forum/models';
import { sourceLabel } from '@/domain/forum/presentation';
import { sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { isSessionSource, type SessionSource, type DiscourseSource } from '@/domain/forum/sourceCatalog';
import {
  DEFAULT_SEARCH_FILTERS,
  filterSearchResponseItems,
  parseSearchExpression,
  type SourceSearchFilter
} from '@/domain/forum/searchFilters';
import { authNoticeForSource, authNoticeForSourceError } from '@/domain/session/siteSessionPrompts';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { AccountReconcileResult, ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { ReadRecovery, RequestReadVerification } from '@/forum/readRecovery';
import { forumQueryKeys } from '@/platform/query/serverState';
import {
  mergeSearchPages,
  retainedSearchHits,
  searchPageNumber,
  timedOutHits,
  type SearchPage,
  type SearchPages,
  type SearchPageParam
} from '@/forum/searchPages';
import { useFirstPageInfiniteQuery, resumeInfiniteQueryPage } from '@/platform/query/useFirstPageInfiniteQuery';
import type { SearchReadGateway } from '@/sources/readGateway';
import { sourceReadAction, sourceErrorFromUnknown, sourceReadRecoveryOutcome } from '@/sources/sourceErrors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useStableQueryValue } from '@/ui/hooks/useStableQueryValue';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { yaohuoReadBlock } from '@/ui/yaohuoReadAccess';
import type { SearchGroup } from './listItems';
import {
  canPromotePreview,
  searchRequest,
  searchSubmission,
  searchPagesQuery,
  searchPreview,
  sameSearch,
  type SearchRunOptions,
  type SearchRequest,
  type SubmittedSearch
} from './searchRun';
import { useRecentSearchHistory } from './useRecentSearchHistory';
import { linuxDoAiFailureState, mergeLinuxDoAiTopics, type LinuxDoAiSearchState } from './aiSearch';

type Options = {
  active: boolean;
  categories: Category[];
  enabledSearchSources: readonly Source[];
  linuxDoVerificationActive: boolean;
  notify: (message: string) => void;
  onOpenExternalSearch?: (url: string) => void | Promise<void>;
  reconcileIdentityStatus: (source: SessionSource) => Promise<AccountReconcileResult>;
  sessionViewModels: SiteSessionViewModels;
  requestReadVerification: RequestReadVerification;
  showYaohuoLogin: (message?: string) => void;
  readGateway: SearchReadGateway;
};

type Search = SearchRunOptions & {
  submitted: SubmittedSearch | null;
  // Switching tabs can only use sites continuously enabled since the last submission.
  eligibleSources: readonly Source[];
  yaohuoEpoch?: number;
  restartCached?: boolean;
};

function restrict(search: Search, enabled: readonly Source[], yaohuo?: ForumReadPlan): Search {
  if (search.source !== 'all' && !enabled.includes(search.source))
    return {
      ...search,
      source: 'all',
      filters: { ...search.filters, [search.source]: DEFAULT_SEARCH_FILTERS[search.source] },
      submitted: null,
      eligibleSources: []
    };
  // Login does not grant permission to submit an earlier search to a new account.
  // Retain the draft and other sites' results until the user submits again.
  const eligibleSources = search.eligibleSources.filter(
    (source) =>
      enabled.includes(source) &&
      (source !== 'yaohuo' || yaohuo?.state !== 'ready' || yaohuo.sessionEpoch === search.yaohuoEpoch)
  );
  if (eligibleSources.length === search.eligibleSources.length) return search;
  return { ...search, eligibleSources, submitted: eligibleSources.length ? search.submitted : null };
}

function isPublic(plan: ForumReadPlan) {
  return isExternalForumSearchSource(plan.source) && (plan.state === 'blocked' || plan.lane !== 'authenticated');
}

class SearchFailure extends Error {
  constructor(
    readonly info: SourceErrorInfo,
    readonly param: SearchPageParam
  ) {
    super(info.message);
  }
}

async function tracked<T>(
  operation: 'searchTopics' | 'searchTagOptions' | 'searchUserOptions' | 'searchSemanticTopics',
  source: Source,
  signal: AbortSignal | undefined,
  run: (trace: DiagnosticTrace) => Promise<T>
) {
  const trace = beginDiagnosticTrace('search', operation, { source });
  markDiagnosticStage(trace, 'guard', { source });
  try {
    const data = await run(trace);
    markDiagnosticStage(trace, 'apply', { source });
    finishDiagnosticTrace(trace, signal?.aborted ? 'canceled' : 'success');
    return data;
  } catch (error) {
    finishDiagnosticTrace(trace, signal?.aborted ? 'canceled' : 'failure', {
      reason: normalizeDiagnosticReason(error)
    });
    throw error;
  }
}

function base(source: Source): SearchGroup {
  return {
    source,
    label: sourceLabel(source),
    items: [],
    error: undefined,
    loading: false,
    loadingMore: false,
    settled: true
  };
}

function showResult(
  source: Source,
  page: SearchPage | undefined,
  error: unknown,
  loading: boolean,
  loadingMore = false,
  param: SearchPageParam = 1
): SearchGroup {
  const issue = error instanceof SearchFailure ? error : undefined;
  const info = issue?.info;
  const errorKind = info?.reason === 'invalid-query' ? 'invalid-query' : info?.kind;
  const retryable = errorKind === 'ordinary' || errorKind === 'verification-required';
  // A login or permission failure invalidates the displayed result and its continuation.
  const retained = issue && !retryable ? undefined : page;
  return {
    source,
    label: sourceLabel(source),
    items: retained?.items ?? [],
    hasMore: retained?.hasMore ?? false,
    nextPage: retained?.nextPage ?? null,
    noMatches: retained?.noMatches,
    timedOut: retained?.timedOut,
    error: info?.message ?? (retained?.timedOut ? '搜索超时，请重试' : undefined),
    errorKind,
    authNotice: info ? (authNoticeForSourceError(info) ?? undefined) : undefined,
    retryPage:
      issue && retryable ? searchPageNumber(issue.param) : retained?.timedOut ? searchPageNumber(param) : undefined,
    loading,
    loadingMore,
    settled: !!page || !loading
  };
}

function useRelated(options: Options, request: SearchRequest | null, normal?: SearchGroup) {
  const { readGateway, active, linuxDoVerificationActive } = options;
  const plan = readGateway.getReadPlan('linuxdo', 'semantic-search');
  const filter = request?.input.filter;
  const visible =
    filter?.source === 'linuxdo' &&
    filter.order === 'relevance' &&
    plan.state === 'ready' &&
    plan.lane === 'authenticated';
  const expression = visible && request ? parseSearchExpression(request.input.query, filter) : undefined;
  const query = expression?.adapterQuery ?? '';
  const key = useStableQueryValue([...forumQueryKeys.semanticSearch(plan, query), request?.input] as const);
  const scope = hashKey(key);
  const [choice, choose] = useState<boolean>();
  useLayoutEffect(() => choose(undefined), [scope]);
  const client = useQueryClient();
  const enabled = active && visible && !linuxDoVerificationActive;
  const related = useQuery({
    queryKey: key,
    enabled,
    gcTime: 0,
    staleTime: 0,
    queryFn: expression
      ? async ({ signal }) =>
          tracked('searchSemanticTopics', 'linuxdo', signal, async (trace) => {
            const result = await readGateway.searchSemanticTopics(
              { source: 'linuxdo', query, signal },
              { plan, trace }
            );
            if (result.errors.linuxdo) throw result.errors.linuxdo;
            if (sourceDiagnosticSummary(result)?.isParseEmpty) throw new Error('无法解析 AI 搜索结果，请重试');
            return filterSearchResponseItems(result.items, filter, expression).items;
          })
      : skipToken
  });
  useEffect(() => {
    if (enabled)
      return () => {
        void client.cancelQueries({ queryKey: key, exact: true });
      };
  }, [client, enabled, key]);
  const count = related.data?.length ?? 0;
  const noExactMatches = !!normal?.noMatches && !normal.loading && !normal.error && !normal.items.length;
  const state: LinuxDoAiSearchState = !visible
    ? { status: 'idle', enabled: false, count: 0 }
    : related.isFetching || related.isPending
      ? { status: 'loading', enabled: false, count: 0 }
      : related.error
        ? linuxDoAiFailureState(related.error)
        : {
            status: count ? 'ready' : 'empty',
            count,
            ...(!count && { message: '未找到 AI 结果' }),
            enabled: !!count && (choice ?? noExactMatches),
            ...(noExactMatches && count && choice !== false ? { noExactMatches: true } : {})
          };
  const hits = normal?.items;
  const failedWithoutMatches = normal?.error && !hits?.length && (normal.retryPage ?? 1) === 1;
  const semanticHits = !failedWithoutMatches && (state.enabled || (choice && count)) ? related.data : undefined;
  const items = useMemo(
    () => (hits && semanticHits ? mergeLinuxDoAiTopics(hits, semanticHits) : hits),
    [hits, semanticHits]
  );
  return {
    visible,
    state,
    items,
    toggle: () => {
      if (visible && count) choose(!state.enabled);
    },
    reset: () => choose(undefined),
    retry: () => {
      if (enabled && state.status === 'error') void related.refetch({ cancelRefetch: false });
    },
    reload: () => enabled && related.refetch()
  };
}

type Candidate<K extends 'searchTagOptions' | 'searchUserOptions'> = Omit<
  Parameters<SearchReadGateway[K]>[0],
  'source'
> & { source?: DiscourseSource };

export function useSearchController(options: Options) {
  const {
    active,
    enabledSearchSources: enabled,
    sessionViewModels,
    readGateway,
    categories,
    notify,
    onOpenExternalSearch
  } = options;
  const client = useQueryClient();
  const history = useRecentSearchHistory(active, notify);
  const [input, setInput] = useState<Search>({
    query: '',
    source: 'all',
    filters: DEFAULT_SEARCH_FILTERS,
    submitted: null,
    eligibleSources: []
  });
  const plans = enabled.map((site) => readGateway.getReadPlan(site, 'search'));
  const yaohuo = plans.find((plan) => plan.source === 'yaohuo');
  const blocked = yaohuo && yaohuoReadBlock(yaohuo);
  const canRead = (plan: ForumReadPlan) => !isPublic(plan) && !(plan.source === 'yaohuo' && blocked);
  const draft = restrict(input, enabled, yaohuo);
  if (input !== draft) setInput(draft);
  const { query, source, filters, eligibleSources } = draft;
  const current = useCommittedRef(draft);
  const selected = (site: Source) => plans.find((p) => p.source === site)!;
  const externalSearchSources = plans.filter(isPublic).map((p) => p.source as ExternalForumSearchSource);
  const audience = enabled.filter((site) => (source === 'all' || source === site) && eligibleSources.includes(site));
  const submitted = audience.length ? draft.submitted : null;
  const inScope = (site: Source) =>
    !!selected(site) && sameReadAccess(selected(site), readGateway.getReadPlan(site, 'search'));
  const visit = useScopedVisit(hashKey([query, source, filters, plans]));
  const searchReadScope = hashKey([submitted, audience.map(selected)]);
  const reading = useScopedVisit(active && submitted ? searchReadScope : null);
  // One prompt per failed request. A new submit or retry invalidates the previous
  // prompt immediately, even when its query key and read permissions are unchanged.
  const [prompted] = useState(() => new WeakSet<SearchFailure>());
  const pendingVerification = useRef<SearchFailure | null>(null);
  const dismissVerification = useCallback(() => {
    pendingVerification.current = null;
  }, []);
  useLayoutEffect(() => dismissVerification, [active, submitted, dismissVerification]);

  function receivedPage(
    { input, lane, queryKey }: SearchRequest,
    param: SearchPageParam,
    page: SearchPage
  ): SearchPage {
    if (input.source !== 'v2ex') return page;
    const items =
      lane === 'pages'
        ? retainedSearchHits(client.getQueryData<SearchPages>(queryKey), param)
        : timedOutHits(client.getQueryData<SearchPage>(queryKey));
    // A promoted preview keeps only hits from the matching paged request.
    return items || page.earlierHits ? { ...page, earlierHits: items && { items, sort: input.sort } } : page;
  }

  const read = async (request: SearchRequest, param: SearchPageParam, signal: AbortSignal): Promise<SearchPage> => {
    const { plan, input } = request;
    const site = input.source;
    const page = searchPageNumber(param);
    try {
      const { errors, ...result } = await tracked('searchTopics', site, signal, async (trace) => {
        const response = await readGateway.searchTopics(
          {
            ...input,
            limit: site === 'linuxdo' ? undefined : 30,
            ...(typeof param === 'object' ? param : { page }),
            categories,
            signal
          },
          { trace, plan }
        );
        if (sourceDiagnosticSummary(response)?.isParseEmpty) throw new Error('无法解析搜索结果，请重试');
        return response;
      });
      if (errors[site]) throw errors[site];
      return receivedPage(request, param, result);
    } catch (error) {
      if (signal.aborted) throw error;
      if (site === 'linuxdo' && error instanceof Error && 'status' in error && error.status === 429) {
        const checked = await options.reconcileIdentityStatus(site);
        if (checked.status === 'unknown')
          throw new SearchFailure(
            { kind: 'ordinary', message: 'linux.do 登录状态暂时无法确认；原站搜索同时返回频控，请稍后重试。' },
            param
          );
      }
      const info = sourceErrorFromUnknown(site, error);
      throw new SearchFailure(yaohuoReadBlock(plan, info) ?? info, param);
    }
  };

  const previews =
    submitted?.source === 'all'
      ? audience
          .filter((site) => canRead(selected(site)))
          .map((site) => searchPreview(selected(site), submitted.query, read))
      : [];
  const cards = useQueries({
    queries: previews.map((preview) => ({ ...preview.options, enabled: active, refetchOnMount: true }))
  });
  const direct = submitted && submitted.source !== 'all' ? searchRequest(selected(submitted.source), submitted) : null;
  const directEnabled = direct !== null && canRead(direct.plan);
  const pages = {
    ...searchPagesQuery(direct, read),
    enabled: active && directEnabled,
    refetchOnMount: false
  };
  const [result, reload] = useFirstPageInfiniteQuery<SearchPage, SearchPageParam>(pages);
  const restartCached = useLatestCallback(() => {
    if (
      draft.restartCached &&
      directEnabled &&
      client.getQueryData(direct.queryKey) &&
      client.getQueryState(direct.queryKey)?.fetchStatus === 'idle'
    )
      void reload();
  });
  useLayoutEffect(() => {
    restartCached();
  }, [submitted, draft.restartCached, restartCached]);
  const [project] = useState(() => createTopicPageProjection(true));
  const merged = useMemo(() => result.data && mergeSearchPages(result.data.pages, project), [project, result.data]);
  const cardIndex = (site: Source) => previews.findIndex((p) => p.request.input.source === site);
  const waiting = directEnabled && !result.data && !result.error;
  const groups = (waiting ? [] : audience).map((site): SearchGroup => {
    if (site === 'yaohuo' && blocked) {
      if (blocked.reason === 'identity-pending') return { ...base(site), loading: true, settled: false };
      return {
        ...base(site),
        error: blocked.message,
        errorKind: blocked.kind,
        authNotice: authNoticeForSourceError(blocked) ?? undefined
      };
    }
    if (isExternalForumSearchSource(site) && isPublic(selected(site)))
      return {
        ...base(site),
        externalSearchUrl: buildExternalForumSearchUrl(site, submitted!.query),
        authNotice: authNoticeForSource(site, sessionViewModels) ?? undefined
      };
    if (direct)
      return showResult(
        site,
        merged,
        result.error,
        result.isFetching && !result.isFetchingNextPage,
        result.isFetchingNextPage,
        result.data?.pageParams.at(-1)
      );
    const preview = cards[cardIndex(site)];
    return showResult(
      site,
      preview.data && mergeSearchPages([preview.data], project),
      preview.error,
      preview.isFetching
    );
  });
  const ai = useRelated(options, direct, groups[0]);
  if (ai.items && groups[0] && ai.items !== groups[0].items) groups[0] = { ...groups[0], items: ai.items };
  const searchBusy = result.isFetching || groups.some((group) => group.loading || group.loadingMore);

  const searchKeys = useStableQueryValue([...previews.map((p) => p.request.queryKey), direct?.queryKey]);
  useLayoutEffect(() => {
    if (active) return;
    for (const queryKey of searchKeys) {
      if (queryKey) void client.cancelQueries({ queryKey, exact: true });
    }
  }, [active, client, searchKeys]);
  const directKey = hashKey(pages.queryKey);
  const observeDirect = useLatestCallback(() => {
    if (!active || !directEnabled) return;
    const issue = result.error;
    if (!(issue instanceof SearchFailure)) return;
    const action = sourceReadAction(direct.input.source, issue.info);
    if (action?.type !== 'verify' || prompted.has(issue)) return;
    prompted.add(issue);
    pendingVerification.current = issue;
    const owns = () =>
      pendingVerification.current === issue &&
      sameReadAccess(direct.plan, readGateway.getReadPlan(action.source, 'search'));
    const command: ReadRecovery = {
      queryKey: direct.queryKey,
      plans: [direct.plan],
      isCurrent: owns,
      resume: async (signal) => {
        if (!owns()) return 'stale';
        const outcome = await resumeInfiniteQueryPage(
          client,
          pages,
          searchPageNumber(issue.param) === 1 ? { kind: 'first' } : { kind: 'next', pageParam: issue.param },
          owns,
          signal
        );
        if (outcome.kind === 'stale') return 'stale';
        if (outcome.kind === 'failed') {
          if (outcome.error instanceof SearchFailure) {
            prompted.add(outcome.error);
            return sourceReadRecoveryOutcome(action.source, outcome.error.info);
          }
          return sourceReadRecoveryOutcome(action.source, outcome.error);
        }
        return 'completed';
      }
    };
    void options.requestReadVerification(action.source, action.message, command);
  });
  useEffect(() => {
    observeDirect();
  }, [active, directKey, result.error, observeDirect]);

  function select(next: SearchRunOptions, reason: 'submit' | 'switch-source' | 'filter') {
    const selection = searchSubmission(next);
    dismissVerification();
    ai.reset();
    if (selection.source !== 'all' && canRead(selected(selection.source))) {
      const target = searchRequest(selected(selection.source), selection);
      const preview = previews[cardIndex(selection.source)];
      const card = cards[cardIndex(selection.source)];
      const cached = client.getQueryState(target.queryKey);
      if (
        reason === 'switch-source' &&
        preview &&
        canPromotePreview(preview.request, target) &&
        card?.isSuccess &&
        !card.isFetching &&
        !card.data.timedOut &&
        (!cached || (cached.fetchStatus === 'idle' && card.dataUpdatedAt > cached.dataUpdatedAt))
      ) {
        // A refreshed first page also replaces its continuation. Never append pages from an older search.
        client.setQueryData<SearchPages>(
          target.queryKey,
          { pages: [receivedPage(target, 1, card.data)], pageParams: [1] },
          { updatedAt: card.dataUpdatedAt }
        );
      }
    }
    const nextInput = {
      ...next,
      submitted: selection,
      eligibleSources: reason === 'submit' ? [...enabled] : eligibleSources,
      yaohuoEpoch:
        reason !== 'submit' ? draft.yaohuoEpoch : yaohuo?.state === 'ready' ? yaohuo.sessionEpoch : undefined,
      restartCached: reason === 'submit' && !sameSearch(submitted, selection)
    };
    setInput(nextInput);
    return nextInput;
  }

  const runSearch = async (overrides: Partial<SearchRunOptions> = {}): Promise<ReadResumeOutcome> => {
    const next = {
      query: (overrides.query ?? query).trim(),
      source: overrides.source ?? source,
      filters: overrides.filters ?? filters
    };
    const sites = next.source === 'all' ? enabled : [next.source];
    if (!active || !visit.isCurrent() || current.current !== draft || !sites.length || !sites.every(inScope))
      return 'stale';
    if (!parseSearchExpression(next.query).adapterQuery) {
      notify('请输入至少一个搜索关键词');
      return 'failed';
    }
    const entry = select(next, 'submit');
    history.addRecentSearch(next.query);
    if (next.source !== 'all' && isExternalForumSearchSource(next.source) && isPublic(selected(next.source))) {
      await onOpenExternalSearch?.(buildExternalForumSearchUrl(next.source, next.query));
      return 'completed';
    }
    if (directEnabled && sameSearch(submitted, entry.submitted)) {
      if (client.getQueryState(direct.queryKey)?.fetchStatus === 'fetching') {
        void client.cancelQueries({ queryKey: direct.queryKey, exact: true }).then(() => {
          if (
            reading.isCurrent() &&
            (current.current === entry || current.current === draft) &&
            inScope(direct.input.source)
          )
            return reload();
        });
      } else void reload();
      if (ai.visible) void ai.reload();
    } else if (entry.submitted.source === 'all') {
      for (const site of sites) {
        const card = cards[cardIndex(site)];
        if (card && sameSearch(submitted, entry.submitted)) {
          void card.refetch();
          continue;
        }
        const { queryKey } = searchPreview(selected(site), next.query, read).request;
        void client.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
      }
    }
    return 'completed';
  };

  const loadMoreSearchSource = async (
    site: Source,
    page: number,
    explicitRetry = false
  ): Promise<ReadResumeOutcome> => {
    if (
      !reading.isCurrent() ||
      !directEnabled ||
      direct.input.source !== site ||
      !inScope(site) ||
      client.getQueryState(direct.queryKey)?.fetchStatus !== 'idle'
    )
      return 'stale';
    const cached = client.getQueryData<SearchPages>(direct.queryKey);
    const last = cached?.pages.at(-1);
    const next = !cached
      ? (groups[0]?.retryPage ?? groups[0]?.nextPage)
      : last?.timedOut
        ? searchPageNumber(cached.pageParams.at(-1)!)
        : last?.nextPage;
    if (next !== page) return 'stale';
    if (explicitRetry) dismissVerification();
    if (page === 1) return (await reload()).isError ? 'failed' : 'completed';
    return (await result.fetchNextPage({ cancelRefetch: false })).isError ? 'failed' : 'completed';
  };

  const retrySearchSource = (site: Source) => {
    if (!reading.isCurrent() || !audience.includes(site) || !inScope(site)) return;
    const plan = selected(site);
    const issue = groups.find((group) => group.source === site);
    if (site === 'yaohuo' && (issue?.errorKind === 'login-required' || issue?.errorKind === 'login-expired')) {
      // A server rejection can precede the local session change. Closing the
      // login page must not reattach that failed query, even on the same epoch.
      if (draft.yaohuoEpoch !== undefined) setInput({ ...draft, yaohuoEpoch: undefined });
      options.showYaohuoLogin(issue.error);
      return;
    }
    if (plan.state === 'blocked' && isSessionSource(site) && plan.reason === 'identity-unavailable') {
      void options.reconcileIdentityStatus(site);
      return;
    }
    if (direct) {
      if (client.getQueryState(direct.queryKey)?.fetchStatus === 'fetching') return;
      dismissVerification();
      void reload();
    } else {
      const card = cards[cardIndex(site)];
      if (card) void card.refetch({ cancelRefetch: false });
    }
  };

  const setSearchSource = (site: FeedSource) => {
    if (!active || site === source || (site !== 'all' && !enabled.includes(site))) return;
    if (draft.submitted) select({ source: site, query: draft.submitted.query, filters }, 'switch-source');
    else setInput((prev) => ({ ...prev, source: site }));
  };
  const applySearchFilter = (site: Source, filter: SourceSearchFilter) => {
    if (!active || !enabled.includes(site) || filter.source !== site || hashKey([filters[site]]) === hashKey([filter]))
      return;
    const updated = { ...filters, [site]: filter };
    if (submitted && source === site) select({ source: site, query: submitted.query, filters: updated }, 'filter');
    else setInput((prev) => ({ ...prev, filters: updated }));
  };
  const setSearchQuery = (query: string) => {
    if (!active) return;
    setInput((prev) =>
      query.trim() === prev.submitted?.query
        ? { ...prev, query }
        : { ...prev, query, submitted: null, eligibleSources: [] }
    );
  };
  const openExternalResult = (url: string) => {
    const group = groups.find((g) => g.externalSearchUrl === url);
    if (reading.isCurrent() && group && inScope(group.source)) void onOpenExternalSearch?.(url);
  };

  const searchCandidatePlans = useStableQueryValue({
    tags: readGateway.getReadPlan('linuxdo', 'search-tags'),
    users: readGateway.getReadPlan('linuxdo', 'search-users')
  });
  const verifying = options.linuxDoVerificationActive;
  useEffect(() => {
    if (verifying)
      for (const queryKey of [
        forumQueryKeys.searchTags(searchCandidatePlans.tags, ''),
        forumQueryKeys.searchUsers(searchCandidatePlans.users, '')
      ])
        void client.cancelQueries({ queryKey: queryKey.slice(0, 3) });
  }, [verifying, client, searchCandidatePlans]);
  const searchCandidateRequestsEnabled = active && !options.linuxDoVerificationActive && enabled.includes('linuxdo');
  const searchDiscourseTags = (request: Candidate<'searchTagOptions'>) =>
    searchCandidateRequestsEnabled
      ? tracked('searchTagOptions', 'linuxdo', request.signal, (trace) =>
          readGateway.searchTagOptions({ ...request, source: 'linuxdo' }, { plan: searchCandidatePlans.tags, trace })
        )
      : Promise.resolve([]);
  const searchDiscourseUsers = (request: Candidate<'searchUserOptions'>) =>
    searchCandidateRequestsEnabled
      ? tracked('searchUserOptions', 'linuxdo', request.signal, (trace) =>
          readGateway.searchUserOptions({ ...request, source: 'linuxdo' }, { plan: searchCandidatePlans.users, trace })
        )
      : Promise.resolve([]);
  const submit = useVisitCallback(visit, runSearch);
  return {
    applySearchFilter: useVisitCallback(visit, applySearchFilter),
    externalSearchSources: useStableQueryValue(externalSearchSources),
    loadMoreSearchSource,
    openExternalResult,
    recentSearches: history.recentSearches,
    removeRecentSearch: history.removeRecentSearch,
    retrySearchSource,
    retryLinuxDoAiSearch: useVisitCallback(reading, ai.retry),
    runSearch: useCallback(
      (overrides?: Partial<SearchRunOptions>): Promise<ReadResumeOutcome> =>
        submit(overrides) ?? Promise.resolve('stale'),
      [submit]
    ),
    searchBusy,
    searchFilters: filters,
    searchGroups: useStableQueryValue(groups),
    searchCandidatePlans,
    searchCandidateRequestsEnabled,
    searchDiscourseTags,
    searchDiscourseUsers,
    linuxDoAiState: useStableQueryValue(ai.state),
    linuxDoAiVisible: ai.visible,
    searchQuery: query,
    searchReadScope,
    searchSource: source,
    submittedSearchQuery: submitted?.query ?? '',
    setSearchQuery: useVisitCallback(visit, setSearchQuery),
    setSearchSource: useVisitCallback(visit, setSearchSource),
    toggleLinuxDoAiSearch: ai.toggle
  };
}
