import {
  type Deferred,
  standardTopic,
  topicFor,
  LINUXDO_LATEST_FILTERS,
  loggedInSession,
  anonymousSessions,
  loggedInSessions,
  loggedInYaohuoSessions,
  firstSearchPage,
  ordinaryErrorPage,
  mockSearchTopics,
  mockSemanticTopics,
  reconcileSameIdentity,
  renderSearch,
  type SearchHook,
  waitForFirstGroup,
  runSearch,
  prepareSearch,
  setSearchSource,
  loadMore,
  retrySource,
  groupOf,
  itemIds,
  requestedPages,
  resolveDeferred,
  loadFirstPageAndMore,
  setupSearchController
} from './searchControllerFixture';
import { lastTopicPage, verificationRequiredPage } from '../../helpers/topicPage';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import { createSiteSessionStates, projectTestAccountSessions } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { useLayoutEffect } from 'react';
import { useSearchCandidateQueries } from '@/features/search/DiscourseFilterPickers';
import { useSearchController } from '@/features/search/useSearchController';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { DEFAULT_SEARCH_FILTERS, type SearchFilterState } from '@/domain/forum/searchFilters';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { type ReadGateway } from '@/sources/readGateway';
import type { SearchResponse, Source, Topic } from '@/domain/forum/models';
import { type SessionSource } from '@/domain/forum/sourceCatalog';
import { appQueryClient } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { expectCalledOnce, expectNoCalls } from '../checks';

type DiagnosticEvents = ReturnType<typeof captureDiagnosticEvents>;

const EMPTY_CATEGORIES: Parameters<typeof useSearchController>[0]['categories'] = [];

const aiOnlyTopic: Topic = {
  ...standardTopic,
  id: 'ai-2',
  title: 'AI 独有结果',
  url: 'https://linux.do/t/ai-2',
  isAiGenerated: true
};

const LINUXDO_RELEVANCE_FILTERS: SearchFilterState = {
  ...DEFAULT_SEARCH_FILTERS,
  linuxdo: { ...DEFAULT_SEARCH_FILTERS.linuxdo, order: 'relevance' }
};

const ORDINARY_EMPTY_PAGE = { ...lastTopicPage([]), noMatches: true as const };

function sessionsWithUnknownIdentity(site: SessionSource, summaryLabel = '账号状态尚未核对'): SiteSessionViewModels {
  return {
    ...loggedInSessions,
    [site]: { ...loggedInSessions[site], canWrite: false, identityTrust: 'unknown', summaryLabel }
  };
}

function parseEmptyPage(nextPage: number): SearchResponse {
  return annotateSourceDiagnosticSummary(firstSearchPage([], nextPage), {
    parserVariant: 'discourse-search',
    candidateCount: 2,
    validCount: 0,
    droppedCount: 2,
    isExpectedEmpty: false
  });
}

function rateLimitError(message = '您执行此操作的次数过多，请稍后再试。') {
  return Object.assign(new Error(message), { status: 429 });
}

function abortablePromise<T>(signal?: AbortSignal, message = 'aborted'): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error(message)), { once: true });
  });
}

function abortFirstCallThen<T>(fallback: T) {
  const signals: AbortSignal[] = [];
  const fn = jest.fn(async ({ signal }: { signal?: AbortSignal }) => {
    if (signal) signals.push(signal);
    return signals.length === 1 ? abortablePromise<T>(signal) : fallback;
  });
  return { fn, signals };
}

async function resetNodeSeekDuringSearch(hook: SearchHook) {
  expect(hook.result.current.searchBusy).toBe(true);

  await act(async () => {
    resetForumSourceQueries('nodeseek', appQueryClient);
  });
  expect(hook.result.current.searchBusy).toBe(true);
}

async function expectSecondPageRetry(hook: SearchHook, searchTopics: jest.Mock<ReadGateway['searchTopics']>) {
  await loadMore(hook, 'linuxdo', 2);

  expect(requestedPages(searchTopics)).toEqual([1, 2, 2]);
  await waitForFirstGroup(hook, ['1', '2'], {
    error: undefined,
    hasMore: false,
    nextPage: null
  });
}

function expectSingleOperationTrace(recordedEvents: DiagnosticEvents, operation: string, traceId: string | undefined) {
  const events = recordedEvents.filter((event) => event.operation === operation);
  expect(events.map(({ phase }) => phase)).toEqual(['intent', 'guard', 'apply', 'finish']);
  expect(traceId).toBe(events[0]?.traceId);
  expect(new Set(events.map((event) => event.traceId))).toHaveProperty('size', 1);
}

function semanticFinishOutcomes(recordedEvents: DiagnosticEvents) {
  return recordedEvents
    .filter(({ operation, phase }) => operation === 'searchSemanticTopics' && phase === 'finish')
    .map(({ outcome }) => outcome);
}

describe('search controller', () => {
  setupSearchController();

  it('does not open Google from a queued search submission after leaving Search', async () => {
    let active = true;
    const { hook, searchTopics, onOpenExternalSearch } = await renderSearch({
      categories: EMPTY_CATEGORIES,
      enabledSearchSources: ['linuxdo'],
      getActive: () => active,
      sessionViewModels: anonymousSessions
    });
    const queuedSubmit = hook.result.current.runSearch;
    active = false;
    await hook.rerender(undefined);

    await actAndWait(() => queuedSubmit({ query: 'candidate', source: 'linuxdo' }));
    expectNoCalls({ onOpenExternalSearch, searchTopics });
    expect(hook.result.current.recentSearches).toEqual([]);
  });

  it('does not carry a queued next-page event into a new search', async () => {
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ query, source, page }) => ({
        items: [{ ...standardTopic, source, id: query }],
        errors: {},
        hasMore: page === 1,
        nextPage: page === 1 ? 2 : null
      })
    });
    await runSearch(hook, { query: 'first', source: 'v2ex' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.nextPage).toBe(2));
    const queuedPage = hook.result.current.loadMoreSearchSource;
    await runSearch(hook, { query: 'second', source: 'v2ex' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items[0]?.id).toBe('second'));

    await actAndWait(() => queuedPage('v2ex', 2));
    expect(searchTopics.mock.calls.map(([{ query, page }]) => [query, page])).toEqual([
      ['first', 1],
      ['second', 1]
    ]);
  });

  it('commits an edited draft and its invalidated submission together', async () => {
    const commits: string[][] = [];
    const { hook, searchTopics } = await renderSearch({
      categories: EMPTY_CATEGORIES,
      enabledSearchSources: ['v2ex'],
      searchTopics: async () => lastTopicPage([standardTopic]),
      onRender: ({ searchQuery, submittedSearchQuery }) => {
        useLayoutEffect(() => {
          commits.push([searchQuery, submittedSearchQuery]);
        }, [searchQuery, submittedSearchQuery]);
      }
    });
    await runSearch(hook, { query: 'initial', source: 'v2ex' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items.length).toBe(1));
    commits.length = 0;
    await act(() => hook.result.current.setSearchQuery('initial '));
    await act(() => hook.result.current.setSearchQuery('initials'));
    expect(commits).toEqual([
      ['initial ', 'initial'],
      ['initials', '']
    ]);
    expect(searchTopics).toHaveBeenCalledTimes(1);
  });

  it('keeps the first search submit enabled before any Query has started', async () => {
    const { hook, searchTopics } = await renderSearch({ searchTopics: async () => lastTopicPage([standardTopic]) });

    expect(hook.result.current.searchBusy).toBe(false);
    await prepareSearch(hook, 'codex', 'linuxdo');
    await runSearch(hook);

    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
  });

  it('refreshes an explicitly resubmitted warm search after a different query', async () => {
    let version = 0;
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ query }) => lastTopicPage([{ ...standardTopic, title: `${query}-${++version}` }])
    });
    for (const [index, query] of ['alpha', 'beta', 'alpha', 'alpha'].entries()) {
      await runSearch(hook, { source: 'linuxdo', query });
      await waitFor(() => expect(hook.result.current.searchGroups[0]?.items[0]?.title).toBe(`${query}-${index + 1}`));
    }
    expect(searchTopics).toHaveBeenCalledTimes(4);
  });

  it('creates aggregate preview queries only after the first search is submitted', async () => {
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ source }) => lastTopicPage(source === 'linuxdo' ? [standardTopic] : []),
      sessionViewModels: loggedInYaohuoSessions
    });
    const aggregatePreviewQueries = appQueryClient
      .getQueryCache()
      .getAll()
      .filter(({ queryKey }) => {
        const details = queryKey[3];
        return (
          queryKey[2] === 'search' &&
          typeof details === 'object' &&
          details !== null &&
          'lane' in details &&
          details.lane === 'preview'
        );
      });
    expect(aggregatePreviewQueries.map(({ queryKey }) => queryKey[1])).toEqual([]);

    await runSearch(hook, { query: 'codex', source: 'all' });

    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(groupOf(hook, 'linuxdo')?.items).toEqual([standardTopic]));
  });

  it('exposes a same-key source refetch as busy until the replacement settles', async () => {
    const replacement = Promise.withResolvers<SearchResponse>();
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(lastTopicPage([standardTopic]))
      .mockImplementationOnce(async () => replacement.promise);
    const { hook } = await renderSearch({ searchTopics });
    await prepareSearch(hook, 'same key', 'linuxdo');

    await runSearch(hook, { query: 'same key', source: 'linuxdo' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([standardTopic]));
    const settledItems = hook.result.current.searchGroups[0]!.items;

    await act(async () => {
      void hook.result.current.runSearch({ query: 'same key', source: 'linuxdo' });
      await Promise.resolve();
    });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(2));
    expect(hook.result.current.searchBusy).toBe(true);
    expect(hook.result.current.searchGroups[0]?.loading).toBe(true);
    expect(hook.result.current.searchGroups[0]?.items).toBe(settledItems);

    await resolveDeferred(replacement, lastTopicPage([standardTopic]));
    await waitFor(() => {
      expect(hook.result.current.searchBusy).toBe(false);
      expect(hook.result.current.searchGroups[0]?.loading).toBe(false);
    });
  });

  it('does not open an action panel for a result whose input was just replaced', async () => {
    const pending = Promise.withResolvers<SearchResponse>();
    const { hook, searchTopics, showNodeSeekVerification } = await renderSearch({
      searchTopics: async () => pending.promise
    });
    await prepareSearch(hook, 'old query', 'nodeseek');
    await runSearch(hook, { query: 'old query', source: 'nodeseek' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));

    await act(async () => {
      hook.result.current.setSearchQuery('replacement');
      pending.resolve(verificationRequiredPage('nodeseek', '旧请求需要验证'));
      await pending.promise;
    });
    await actAndWait(() => Promise.resolve());

    expect(hook.result.current.searchQuery).toBe('replacement');
    expect(showNodeSeekVerification).not.toHaveBeenCalled();
  });

  it('exposes anonymous linux.do and NodeSeek searches without starting gateway transport', async () => {
    const { hook, searchTopics, onOpenExternalSearch } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic]),
      sessionViewModels: anonymousSessions,
      enabledSearchSources: ['linuxdo', 'nodeseek'],
      reconcileIdentityStatus: jest.fn<typeof reconcileSameIdentity>()
    });

    for (const [source, expectedUrl] of [
      ['linuxdo', 'https://www.google.com/search?q=site%3Alinux.do+%22AI+agent%22+-windows'],
      ['nodeseek', 'https://www.google.com/search?q=site%3Anodeseek.com+%22AI+agent%22+-windows']
    ] as const) {
      await runSearch(hook, { query: '  "AI agent" -windows  ', source });
      await waitFor(() =>
        expect(hook.result.current.searchGroups).toEqual([
          expect.objectContaining({ source, items: [], settled: true, externalSearchUrl: expectedUrl })
        ])
      );
      expect(onOpenExternalSearch).toHaveBeenLastCalledWith(expectedUrl);
    }

    await runSearch(hook, { query: '"AI agent" -windows', source: 'all' });
    await waitFor(() => expect(hook.result.current.searchGroups).toHaveLength(2));
    expect(onOpenExternalSearch).toHaveBeenCalledTimes(2);
    expect(searchTopics).not.toHaveBeenCalled();
    expect(hook.result.current.linuxDoAiState).toMatchObject({ status: 'idle', enabled: false });
  });

  it('keeps the active authenticated search identity while verification is in progress', async () => {
    const restartedSearch = Promise.withResolvers<SearchResponse>();
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(verificationRequiredPage('linuxdo', 'linux.do 需要验证'))
      .mockImplementation(async () => restartedSearch.promise);
    let sessionViewModels = loggedInSessions;
    const { hook, showLinuxDoVerification } = await renderSearch({
      searchTopics,
      getSessionViewModels: () => sessionViewModels,
      preserveGatewayReadPlan: true
    });
    await prepareSearch(hook, 'codex', 'linuxdo');

    await runSearch(hook, { query: 'codex', source: 'linuxdo' });
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;

    sessionViewModels = projectTestAccountSessions(
      createSiteSessionStates({
        linuxdo: { site: 'linuxdo', status: 'verifying', cookieSummary: ['session-present'], isVerifying: true }
      })
    );
    await act(async () => {
      await hook.rerender(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(appQueryClient.getQueryCache().find({ queryKey: recovery.queryKey, exact: true })?.isActive()).toBe(true);
    expect(searchTopics).toHaveBeenCalledTimes(1);
  });

  it('aborts an owned search after leaving Search and does not restart it for a new credential scope', async () => {
    const pendingSearch = Promise.withResolvers<SearchResponse>();
    let requestSignal: AbortSignal | undefined;
    let active = true;
    let sessionEpochs = initialForumSessionEpochs;
    const { hook, searchTopics, showLinuxDoVerification, showNodeSeekVerification, showYaohuoLogin } =
      await renderSearch({
        searchTopics: async (options) => {
          requestSignal = options.signal;
          return pendingSearch.promise;
        },
        getActive: () => active,
        getSessionEpochs: () => sessionEpochs,
        preserveGatewayReadPlan: true
      });
    await prepareSearch(hook, 'codex', 'linuxdo');
    await runSearch(hook, { query: 'codex', source: 'linuxdo' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));

    active = false;
    sessionEpochs = { ...initialForumSessionEpochs, linuxdo: 1 };
    await hook.rerender(undefined);
    await waitFor(() => expect(requestSignal?.aborted).toBe(true));
    await resolveDeferred(pendingSearch, verificationRequiredPage('linuxdo', '离开页面后的旧请求'));

    expect(searchTopics).toHaveBeenCalledTimes(1);
    expectNoCalls({ showLinuxDoVerification, showNodeSeekVerification, showYaohuoLogin });
  });

  it('pauses an in-flight AI read while verification is open and resumes it after closing', async () => {
    const { fn: searchSemanticTopics, signals: aiSignals } = abortFirstCallThen(lastTopicPage([aiOnlyTopic]));
    let linuxDoVerificationActive = false;
    const { hook } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic]),
      searchSemanticTopics,
      getLinuxDoVerificationActive: () => linuxDoVerificationActive
    });
    await prepareSearch(hook, 'codex', 'linuxdo');
    await runSearch(hook, { query: 'codex', source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    await waitFor(() => expect(searchSemanticTopics).toHaveBeenCalledTimes(1));

    linuxDoVerificationActive = true;
    await hook.rerender(undefined);
    await waitFor(() => expect(aiSignals[0]?.aborted).toBe(true));
    expect(hook.result.current.searchCandidateRequestsEnabled).toBe(false);
    expect(searchSemanticTopics).toHaveBeenCalledTimes(1);

    linuxDoVerificationActive = false;
    await hook.rerender(undefined);
    await waitFor(() => expect(searchSemanticTopics).toHaveBeenCalledTimes(2));
    expect(hook.result.current.searchCandidateRequestsEnabled).toBe(true);
  });

  it('cancels candidate reads while verification is open and resumes the current request after closing', async () => {
    const { fn: searchDiscourseTags, signals: tagSignals } = abortFirstCallThen<never[]>([]);
    let enabled = true;
    appQueryClient.clear();
    const hook = await renderHook(
      () =>
        useSearchCandidateQueries({
          sessionEpochs: initialForumSessionEpochs,
          enabled,
          readPlanScopes: { tags: 'public:omit', users: 'public:omit' },
          searchDiscourseTags,
          searchDiscourseUsers: jest.fn(async () => []),
          tagRequest: { source: 'linuxdo', query: 'react' },
          userRequest: null
        }),
      { wrapper: QueryTestWrapper }
    );
    await waitFor(() => expect(searchDiscourseTags).toHaveBeenCalledTimes(1));

    enabled = false;
    await hook.rerender(undefined);
    await waitFor(() => expect(tagSignals[0]?.aborted).toBe(true));
    expect(searchDiscourseTags).toHaveBeenCalledTimes(1);

    enabled = true;
    await hook.rerender(undefined);
    await waitFor(() => expect(searchDiscourseTags).toHaveBeenCalledTimes(2));
  });

  it('uses inline status instead of success notifications for search and pagination', async () => {
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([standardTopic]))
      .mockResolvedValueOnce(lastTopicPage([topicFor('linuxdo', '2')]));
    const { hook, notify } = await renderSearch({ searchTopics, bareSemantic: true });
    await loadFirstPageAndMore(hook, 'linuxdo', 'codex', LINUXDO_LATEST_FILTERS);

    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toHaveLength(2));
    expect(notify).not.toHaveBeenCalled();
  });

  it('submits a query override with the current source and stores one recent entry', async () => {
    const searchTopics = mockSearchTopics().mockResolvedValue(lastTopicPage([standardTopic]));
    const { hook } = await renderSearch({ searchTopics, bareSemantic: true });
    await setSearchSource(hook, 'linuxdo');
    await waitFor(() => expect(hook.result.current.searchSource).toBe('linuxdo'));
    await act(async () => {
      hook.result.current.applySearchFilter('linuxdo', LINUXDO_LATEST_FILTERS.linuxdo);
    });

    await runSearch(hook, { query: 'history query' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));
    await runSearch(hook, { query: 'history query' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(2));

    expect(hook.result.current.searchQuery).toBe('history query');
    expect(hook.result.current.recentSearches).toEqual(['history query']);
    expect(searchTopics).toHaveBeenCalledTimes(2);
    expect(searchTopics.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        query: 'history query',
        source: 'linuxdo',
        filter: expect.objectContaining({ order: 'latest' })
      })
    );
  });

  it('runs AI in parallel, caches it behind the switch, and keeps it after standard pagination', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const firstStandard = Promise.withResolvers<SearchResponse>();
    const ai = Promise.withResolvers<SearchResponse>();
    const searchTopics = mockSearchTopics()
      .mockImplementationOnce(async () => firstStandard.promise)
      .mockResolvedValueOnce(lastTopicPage([topicFor('linuxdo', '2', { title: '普通第二页' })]));
    const { hook, searchSemanticTopics } = await renderSearch({
      searchTopics,
      searchSemanticTopics: async () => ai.promise
    });
    await prepareSearch(hook, 'codex', 'linuxdo');
    const filters: SearchFilterState = {
      ...LINUXDO_RELEVANCE_FILTERS,
      linuxdo: {
        ...LINUXDO_RELEVANCE_FILTERS.linuxdo,
        category: '4',
        tags: ['人工智能', '快问快答'],
        tagMatch: 'all',
        expertResponse: true
      }
    };

    let searchPromise!: ReturnType<typeof hook.result.current.runSearch>;
    await act(async () => {
      searchPromise = hook.result.current.runSearch({ query: 'codex', source: 'linuxdo', filters });
      await Promise.resolve();
    });
    await waitFor(() => expect(searchSemanticTopics).toHaveBeenCalledTimes(1));
    expect(searchSemanticTopics.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        source: 'linuxdo',
        query: 'codex category:4 tags:人工智能+快问快答 with:category_expert_response'
      })
    );
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(true));

    await resolveDeferred(ai, lastTopicPage([{ ...standardTopic, isAiGenerated: true }, aiOnlyTopic]));
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('ready'));
    expect(hook.result.current.searchBusy).toBe(true);

    await actResolveAndWait(firstStandard, () => searchPromise, firstSearchPage([standardTopic]));
    await waitFor(() => expect(itemIds(hook)).toEqual(['1']));

    await act(async () => hook.result.current.toggleLinuxDoAiSearch());
    expect(itemIds(hook)).toEqual(['1', 'ai-2']);
    expect(hook.result.current.searchGroups[0]?.items[1]?.isAiGenerated).toBe(true);

    await loadMore(hook, 'linuxdo', 2);
    await waitFor(() => expect(itemIds(hook)).toEqual(['1', '2', 'ai-2']));

    await act(async () => hook.result.current.toggleLinuxDoAiSearch());
    await waitFor(() => expect(itemIds(hook)).toEqual(['1', '2']));
    await act(async () => hook.result.current.toggleLinuxDoAiSearch());
    expect(searchSemanticTopics).toHaveBeenCalledTimes(1);
    expectSingleOperationTrace(
      recordedEvents,
      'searchSemanticTopics',
      searchSemanticTopics.mock.calls[0]?.[1]?.trace?.traceId
    );
    expect(JSON.stringify(recordedEvents)).not.toContain('人工智能');
    expect(JSON.stringify(recordedEvents)).not.toContain('快问快答');
  });

  it('awaits both first-page reads on a repeat and restores the default after a manual opt-out', async () => {
    const nextOrdinary = Promise.withResolvers<SearchResponse>();
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(ORDINARY_EMPTY_PAGE)
      .mockImplementationOnce(() => nextOrdinary.promise);
    const nextRelated = { ...aiOnlyTopic, id: 'new-related' };
    const searchSemanticTopics = mockSemanticTopics()
      .mockResolvedValueOnce({ items: [aiOnlyTopic], errors: {}, hasMore: false })
      .mockResolvedValueOnce({ items: [nextRelated], errors: {}, hasMore: false });
    const { hook } = await renderSearch({ searchSemanticTopics, searchTopics });
    const submit = () => hook.result.current.runSearch({ source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    await prepareSearch(hook, 'repeat with related results', 'linuxdo');
    try {
      await act(submit);
      await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([aiOnlyTopic]));
      await act(() => hook.result.current.toggleLinuxDoAiSearch());
      await act(() => hook.result.current.applySearchFilter('linuxdo', { ...LINUXDO_RELEVANCE_FILTERS.linuxdo }));
      expect(hook.result.current.searchGroups[0]?.items).toEqual([]);
      expect(searchSemanticTopics).toHaveBeenCalledTimes(1);

      await act(submit);
      await waitFor(() => expect(searchSemanticTopics).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('ready'));
      expect(hook.result.current.searchGroups[0]?.items).toEqual([]);
      expect(hook.result.current.linuxDoAiState.enabled).toBe(false);
    } finally {
      await resolveDeferred(nextOrdinary, ORDINARY_EMPTY_PAGE);
    }
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([nextRelated]));
  });

  it.each(['filters', 'session epoch', 'read plan'] as const)(
    'keeps the same search text from reusing an old AI result or switch choice after changing %s',
    async (change) => {
      let epochs = initialForumSessionEpochs;
      let authSurfaceOpen = false;
      const pendingRelated = Promise.withResolvers<SearchResponse>();
      const nextRelated = { ...aiOnlyTopic, id: 'new-scope-related' };
      const searchSemanticTopics = mockSemanticTopics()
        .mockResolvedValueOnce({ items: [aiOnlyTopic], errors: {} })
        .mockImplementationOnce(() => pendingRelated.promise);
      const { hook } = await renderSearch({
        searchTopics: async () => ORDINARY_EMPTY_PAGE,
        searchSemanticTopics,
        getSessionEpochs: () => epochs,
        getAuthSurfaceOpen: (source) => source === 'linuxdo' && authSurfaceOpen
      });
      await prepareSearch(hook, 'same semantic request text', 'linuxdo');
      try {
        await act(() => hook.result.current.runSearch({ filters: LINUXDO_RELEVANCE_FILTERS }));
        await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([aiOnlyTopic]));
        await act(() => hook.result.current.toggleLinuxDoAiSearch());
        if (change === 'filters') {
          await act(() =>
            hook.result.current.applySearchFilter('linuxdo', { ...LINUXDO_RELEVANCE_FILTERS.linuxdo, tagMatch: 'all' })
          );
        } else if (change === 'session epoch') {
          epochs = { ...epochs, linuxdo: epochs.linuxdo + 1 };
          await hook.rerender(undefined);
        } else {
          authSurfaceOpen = true;
          await hook.rerender(undefined);
          expect(hook.result.current.linuxDoAiState.status).toBe('idle');
          authSurfaceOpen = false;
          await hook.rerender(undefined);
        }
        await waitFor(() => expect(searchSemanticTopics).toHaveBeenCalledTimes(2));
        expect(new Set(searchSemanticTopics.mock.calls.map(([request]) => request.query)).size).toBe(1);
        expect(hook.result.current.linuxDoAiState.status).toBe('loading');
        expect(hook.result.current.searchGroups.flatMap((group) => group.items)).toEqual([]);
      } finally {
        await resolveDeferred(pendingRelated, { items: [nextRelated], errors: {} });
      }
      await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([nextRelated]));
    }
  );

  it.each(['same query', 'unrelated session change', 'changed query'] as const)(
    'replaces in-flight pagination after an explicit repeat (%s)',
    async (transition) => {
      const third = Promise.withResolvers<SearchResponse>();
      let epochs = initialForumSessionEpochs;
      const { hook, searchTopics } = await renderSearch({
        searchTopics: async ({ page = 1 }) =>
          page === 3 ? third.promise : firstSearchPage([{ ...standardTopic, id: String(page) }], page + 1),
        getSessionEpochs: () => epochs
      });
      const submit = { query: '分页重搜', source: 'v2ex' as const };
      await runSearch(hook, submit);
      await waitFor(() => expect(hook.result.current.searchGroups[0]?.nextPage).toBe(2));
      await loadMore(hook, 'v2ex', 2);
      const { pending: pagination } = await actStart(() => hook.result.current.loadMoreSearchSource('v2ex', 3));
      await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(3));
      const canceled = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const cancel = appQueryClient.cancelQueries.bind(appQueryClient);
      const cancellation = jest.spyOn(appQueryClient, 'cancelQueries').mockImplementationOnce(async (...options) => {
        await cancel(...options);
        canceled.resolve();
        await release.promise;
      });
      try {
        await act(async () => {
          await hook.result.current.runSearch(submit);
          await canceled.promise;
        });
        if (transition === 'unrelated session change') {
          epochs = { ...epochs, nodeseek: epochs.nodeseek + 1 };
          await actAndWait(() => hook.rerender(undefined));
        } else if (transition === 'changed query') {
          await runSearch(hook, { ...submit, query: '新搜索词' });
        }
        await act(async () => release.resolve());
        await waitFor(() => expect(requestedPages(searchTopics)).toEqual([1, 2, 3, 1]));
        expect(searchTopics.mock.calls[3][0].query).toBe(transition === 'changed query' ? '新搜索词' : submit.query);
        expect(searchTopics.mock.calls[2][0].signal?.aborted).toBe(true);
        await waitFor(() => expect(itemIds(hook)).toEqual(['1']));
      } finally {
        release.resolve();
        cancellation.mockRestore();
        await actResolveAndWait(third, () => pagination, lastTopicPage([]));
      }
    }
  );

  it('preserves the failed page cursor and retries that page', async () => {
    const secondPageTopic = topicFor('linuxdo', '2', { title: '普通第二页' });
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([standardTopic]))
      .mockRejectedValueOnce(new Error('第二页请求失败'))
      .mockResolvedValueOnce(lastTopicPage([secondPageTopic]));
    const { hook } = await renderSearch({ searchTopics, bareSemantic: true });
    const settledItems = await loadFirstPageAndMore(hook, 'linuxdo');

    await waitForFirstGroup(hook, ['1'], {
      error: expect.any(String),
      hasMore: true,
      loadingMore: false,
      nextPage: 2
    });
    expect(hook.result.current.searchGroups[0]?.items).toBe(settledItems);

    await expectSecondPageRetry(hook, searchTopics);
  });

  it('keeps cached pages after a failed first-page refresh and retries the first page', async () => {
    const secondPageTopic = topicFor('linuxdo', '2', { title: '第二页' });
    let requestCount = 0;
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ page = 1 }) => {
        requestCount += 1;
        if (requestCount === 3) return ordinaryErrorPage('linuxdo', '刷新首页失败');
        if (page === 1) return firstSearchPage([standardTopic]);
        if (page === 2) return firstSearchPage([secondPageTopic], 3);
        return lastTopicPage([{ ...secondPageTopic, id: '3', title: '不应跳到第三页' }]);
      }
    });
    await loadFirstPageAndMore(hook, 'linuxdo', 'refresh pagination');
    await waitFor(() => expect(itemIds(hook)).toEqual(['1', '2']));

    await runSearch(hook, { query: 'refresh pagination', source: 'linuxdo' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.error).toBe('刷新首页失败'));
    expect(itemIds(hook)).toEqual(['1', '2']);
    await retrySource(hook, 'linuxdo');
    await waitFor(() => expect(itemIds(hook)).toEqual(['1']));

    expect(requestedPages(searchTopics)).toEqual([1, 2, 1, 1]);
  });

  it('does not append partial items from a failed search page', async () => {
    const partialTopic = topicFor('linuxdo', 'partial-2', { title: '失败页的非权威条目' });
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([standardTopic]))
      .mockResolvedValueOnce(
        ordinaryErrorPage('linuxdo', '第二页只返回了部分结果', { items: [partialTopic], hasMore: true, nextPage: 3 })
      );
    const { hook } = await renderSearch({ searchTopics, bareSemantic: true });
    await loadFirstPageAndMore(hook, 'linuxdo');

    await waitForFirstGroup(hook, ['1'], {
      error: '第二页只返回了部分结果',
      hasMore: true,
      loadingMore: false,
      nextPage: 2
    });
  });

  it('treats a parse-empty search page as retryable instead of advancing the cursor', async () => {
    const secondPageTopic = topicFor('linuxdo', '2', { title: '普通第二页' });
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([standardTopic]))
      .mockResolvedValueOnce(parseEmptyPage(3))
      .mockResolvedValueOnce(lastTopicPage([secondPageTopic]));
    const { hook } = await renderSearch({ searchTopics, bareSemantic: true });
    await loadFirstPageAndMore(hook, 'linuxdo');

    await waitForFirstGroup(hook, ['1'], {
      error: expect.stringContaining('无法解析'),
      retainedResults: { retryPage: 2 },
      hasMore: true,
      loadingMore: false,
      nextPage: 2
    });

    await expectSecondPageRetry(hook, searchTopics);
  });

  it('preserves existing results when a whole-source retry parses empty', async () => {
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([standardTopic]))
      .mockResolvedValueOnce(parseEmptyPage(2));
    const { hook } = await renderSearch({ searchTopics, bareSemantic: true });
    await prepareSearch(hook, 'codex', 'linuxdo');
    await runSearch(hook, { query: 'codex', source: 'linuxdo', filters: DEFAULT_SEARCH_FILTERS });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([standardTopic]));

    await retrySource(hook, 'linuxdo');

    await waitForFirstGroup(hook, ['1'], {
      error: expect.stringContaining('无法解析'),
      hasMore: true,
      retainedResults: { retryPage: null },
      nextPage: 2
    });
  });

  it('keeps a first-page partial failure on the whole-source retry path', async () => {
    const { hook } = await renderSearch({
      bareSemantic: true,
      searchTopics: async () =>
        ordinaryErrorPage('linuxdo', '首屏部分失败', { items: [standardTopic], hasMore: true, nextPage: 2 })
    });
    await prepareSearch(hook, 'codex', 'linuxdo');
    await runSearch(hook, { query: 'codex', source: 'linuxdo', filters: DEFAULT_SEARCH_FILTERS });

    await waitForFirstGroup(hook, ['1'], {
      error: '首屏部分失败',
      hasMore: false,
      nextPage: null
    });
  });

  it.each([false, true])('retries the original NodeSeek page across an auth handoff: %s', async (useAuthHandoff) => {
    let authSurfaceOpen = false;
    let foregroundReadDuringHandoff = false;
    const nodeSeekTopic = topicFor('nodeseek', '1');
    const secondPageTopic = topicFor('nodeseek', '2');
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([nodeSeekTopic]))
      .mockResolvedValueOnce(verificationRequiredPage('nodeseek', 'NodeSeek 需要验证'))
      .mockResolvedValueOnce(verificationRequiredPage('nodeseek', 'NodeSeek 仍需验证'))
      .mockResolvedValueOnce(lastTopicPage([secondPageTopic]));
    const { hook, showNodeSeekVerification: onVerificationRequired } = await renderSearch({
      searchTopics,
      bareSemantic: true,
      categories: EMPTY_CATEGORIES,
      sessionViewModels: projectTestAccountSessions(createSiteSessionStates({ nodeseek: loggedInSession('nodeseek') })),
      getAuthSurfaceOpen: (source) => source === 'nodeseek' && authSurfaceOpen,
      getForegroundReadDuringHandoff: (source) => source === 'nodeseek' && foregroundReadDuringHandoff
    });
    await loadFirstPageAndMore(hook, 'nodeseek');

    expect(hook.result.current.searchGroups[0]).toMatchObject({
      items: [expect.objectContaining({ id: '1' })],
      hasMore: true,
      nextPage: 2
    });
    await waitFor(() => expect(onVerificationRequired).toHaveBeenCalledTimes(1));

    const recovery = onVerificationRequired.mock.calls[0]?.[1];
    if (useAuthHandoff) {
      authSurfaceOpen = true;
      await act(async () => hook.rerender(undefined));
      expect(hook.result.current.searchGroups[0]?.externalSearchUrl).toContain('google.com');
      foregroundReadDuringHandoff = true;
    }
    await act(async () => {
      await expect(recovery?.resume()).resolves.toBe('verification-required');
      await expect(recovery?.resume()).resolves.toBe('completed');
    });
    if (useAuthHandoff) {
      authSurfaceOpen = false;
      foregroundReadDuringHandoff = false;
      await act(async () => hook.rerender(undefined));
    }
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(4));

    expect(requestedPages(searchTopics)).toEqual([1, 2, 2, 2]);
    expect(searchTopics.mock.calls.map(([, context]) => context?.plan?.cacheScope)).toEqual(
      Array(4).fill('authenticated:0')
    );
    expect(onVerificationRequired).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(itemIds(hook)).toEqual(['1', '2']));
  });

  it('keeps deferred candidate requests bound to the account that owns their query key', async () => {
    let epochs = { ...initialForumSessionEpochs, linuxdo: 7 };
    const {
      hook,
      searchTagOptions: tags,
      searchUserOptions: users
    } = await renderSearch({
      searchTopics: mockSearchTopics(),
      getSessionEpochs: () => epochs
    });
    const first = hook.result.current;
    epochs = { ...epochs, linuxdo: 8 };
    await hook.rerender(undefined);
    await act(async () => {
      await first.searchDiscourseTags({ query: 'before' });
      await first.searchDiscourseUsers({ term: 'before' });
      await hook.result.current.searchDiscourseTags({ query: 'after' });
      await hook.result.current.searchDiscourseUsers({ term: 'after' });
    });
    for (const [mock, kind] of [
      [tags, 'tags'],
      [users, 'users']
    ] as const) {
      const scopes = mock.mock.calls.map(([, context]) => context?.plan?.cacheScope);
      expect(scopes).toEqual([
        first.searchCandidateReadPlanScopes[kind],
        hook.result.current.searchCandidateReadPlanScopes[kind]
      ]);
      expect(scopes).toEqual(['authenticated:7', 'authenticated:8']);
    }
  });

  it('passes one safe controller trace into each generic candidate gateway read', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const { hook, searchTagOptions, searchUserOptions } = await renderSearch({
      bareSemantic: true,
      searchTopics: async () => lastTopicPage([standardTopic]),
      searchTagOptions: async () => [{ name: 'private-tag' }],
      searchUserOptions: async () => [{ id: '7', username: 'private-user' }]
    });

    await act(async () => {
      await hook.result.current.searchDiscourseTags({ query: 'private-tag' });
      await hook.result.current.searchDiscourseUsers({ term: 'private-user' });
    });

    for (const [operation, mock] of [
      ['searchTagOptions', searchTagOptions],
      ['searchUserOptions', searchUserOptions]
    ] as const) {
      expectSingleOperationTrace(recordedEvents, operation, mock.mock.calls[0]?.[1]?.trace?.traceId);
    }
    expect(JSON.stringify(recordedEvents)).not.toContain('private-tag');
    expect(JSON.stringify(recordedEvents)).not.toContain('private-user');
  });

  it('ignores an old AI response after a new query and retries only retryable failures', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const firstAi = Promise.withResolvers<SearchResponse>();
    const secondAi = Promise.withResolvers<SearchResponse>();
    const searchSemanticTopics = mockSemanticTopics()
      .mockImplementationOnce(async () => firstAi.promise)
      .mockImplementationOnce(async () => secondAi.promise)
      .mockRejectedValueOnce(rateLimitError('limited'))
      .mockResolvedValueOnce(lastTopicPage([aiOnlyTopic]));
    const { hook } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic]),
      searchSemanticTopics
    });
    await prepareSearch(hook, 'first', 'linuxdo');

    await runSearch(hook, { filters: LINUXDO_RELEVANCE_FILTERS });
    await act(async () => hook.result.current.setSearchQuery('second'));
    await runSearch(hook, { query: 'second', source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    expect(hook.result.current.linuxDoAiState.status).toBe('loading');

    await resolveDeferred(firstAi, lastTopicPage([{ ...aiOnlyTopic, id: 'stale' }]));
    expect(hook.result.current.linuxDoAiState.status).toBe('loading');

    await resolveDeferred(secondAi, lastTopicPage([{ ...aiOnlyTopic, id: 'fresh' }]));
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('ready'));

    await act(async () => hook.result.current.setSearchQuery('third'));
    await runSearch(hook, { query: 'third', source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('error'));
    await act(async () => hook.result.current.retryLinuxDoAiSearch());
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('ready'));
    expect(searchSemanticTopics).toHaveBeenCalledTimes(4);
    expect(semanticFinishOutcomes(recordedEvents)).toEqual(['canceled', 'success', 'failure', 'success']);
  });

  it('shows a single pending AI retry when a cached search failed to refresh', async () => {
    const result: SearchResponse = lastTopicPage([aiOnlyTopic]);
    const pending = Promise.withResolvers<SearchResponse>();
    const searchSemanticTopics = mockSemanticTopics()
      .mockResolvedValueOnce(result)
      .mockRejectedValueOnce(new Error('重试'))
      .mockImplementationOnce(() => pending.promise);
    const { hook } = await renderSearch({
      searchSemanticTopics,
      searchTopics: async () => ({ ...result, items: [standardTopic] })
    });
    await prepareSearch(hook, '已有搜索', 'linuxdo');
    await runSearch(hook, { source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('ready'));
    await act(async () => hook.result.current.toggleLinuxDoAiSearch());
    await actAndWait(() => appQueryClient.invalidateQueries({ queryKey: ['forum', 'linuxdo', 'semantic-search'] }));
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('error'));
    expect(itemIds(hook)).toContain(aiOnlyTopic.id);
    try {
      await act(async () => {
        hook.result.current.retryLinuxDoAiSearch();
        hook.result.current.retryLinuxDoAiSearch();
      });
      expect(searchSemanticTopics).toHaveBeenCalledTimes(3);
      await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('loading'));
    } finally {
      await resolveDeferred(pending, result);
    }
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('ready'));
  });

  it('records a transport rejection caused by Query cancellation as canceled', async () => {
    const recordedEvents = captureDiagnosticEvents();
    const searchSemanticTopics = mockSemanticTopics()
      .mockImplementationOnce(({ signal }) => abortablePromise<SearchResponse>(signal, 'transport aborted'))
      .mockResolvedValueOnce(lastTopicPage([aiOnlyTopic]));
    const { hook } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic]),
      searchSemanticTopics
    });
    await prepareSearch(hook, 'first cancellation', 'linuxdo');

    await runSearch(hook, { query: 'first cancellation', source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    await waitFor(() => expect(searchSemanticTopics).toHaveBeenCalledTimes(1));
    await act(async () => {
      hook.result.current.setSearchQuery('replacement');
      await Promise.resolve();
    });
    await runSearch(hook, { query: 'replacement', source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    await waitFor(() => expect(searchSemanticTopics).toHaveBeenCalledTimes(2));

    expect(semanticFinishOutcomes(recordedEvents)).toEqual(['canceled', 'success']);
  });

  it('does not expose or request AI search for latest-order results', async () => {
    const { hook, searchTopics, searchSemanticTopics } = await renderSearch({
      bareSemantic: true,
      searchTopics: async () => lastTopicPage([standardTopic])
    });
    await prepareSearch(hook, 'latest only', 'linuxdo');

    await act(async () => {
      hook.result.current.applySearchFilter('linuxdo', LINUXDO_LATEST_FILTERS.linuxdo);
    });
    await runSearch(hook, { query: 'latest only', source: 'linuxdo' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));

    expect(searchSemanticTopics).not.toHaveBeenCalled();
    expect(hook.result.current.linuxDoAiVisible).toBe(false);
    expect(hook.result.current.linuxDoAiState.status).toBe('idle');
  });

  it('switches an authenticated linux.do 429 to the Google lane after account reconciliation confirms anonymous', async () => {
    const anonymousSession = createSiteSessionStates().linuxdo;
    const sessionViewModels: SiteSessionViewModels = { ...loggedInSessions, linuxdo: { ...loggedInSessions.linuxdo } };
    let sessionEpochs = initialForumSessionEpochs;
    const { hook, searchTopics, reconcileIdentityStatus, onOpenExternalSearch } = await renderSearch({
      searchTopics: async () => {
        throw rateLimitError();
      },
      getSessionEpochs: () => sessionEpochs,
      sessionViewModels,
      reconcileIdentityStatus: async () => {
        sessionViewModels.linuxdo = anonymousSessions.linuxdo;
        resetForumSourceQueries('linuxdo', appQueryClient);
        sessionEpochs = { ...sessionEpochs, linuxdo: sessionEpochs.linuxdo + 1 };
        return { status: 'anonymous', session: anonymousSession };
      }
    });

    await runSearch(hook, { query: 'codex', source: 'linuxdo' });
    await waitFor(() => expect(reconcileIdentityStatus).toHaveBeenCalledTimes(1));
    await act(async () => hook.rerender(undefined));
    await waitFor(() =>
      expect(hook.result.current.searchGroups).toEqual([
        expect.objectContaining({
          source: 'linuxdo',
          externalSearchUrl: 'https://www.google.com/search?q=site%3Alinux.do+codex'
        })
      ])
    );

    expect(reconcileIdentityStatus).toHaveBeenCalledWith('linuxdo');
    expect(searchTopics).toHaveBeenCalledTimes(1);
    expect(hook.result.current.searchGroups[0]?.error).toBeUndefined();
    expect(onOpenExternalSearch).not.toHaveBeenCalled();
  });

  it('keeps the original linux.do 429 when account reconciliation confirms the same identity', async () => {
    const rateLimitMessage = '您执行此操作的次数过多，请稍后再试。';
    const { hook, reconcileIdentityStatus, onOpenExternalSearch } = await renderSearch({
      searchTopics: async () => {
        throw rateLimitError(rateLimitMessage);
      }
    });

    await runSearch(hook, { query: 'codex', source: 'linuxdo' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.error).toBe(rateLimitMessage));

    expect(reconcileIdentityStatus).toHaveBeenCalledTimes(1);
    expect(hook.result.current.searchGroups[0]?.externalSearchUrl).toBeUndefined();
    expect(onOpenExternalSearch).not.toHaveBeenCalled();
  });

  it('shows a combined linux.do status when 429 reconciliation is unknown without blocking aggregate siblings', async () => {
    const { hook, reconcileIdentityStatus } = await renderSearch({
      searchTopics: async ({ source }) => {
        if (source === 'linuxdo') throw rateLimitError();
        return lastTopicPage([{ ...standardTopic, source, id: `${source}-result` }]);
      },
      reconcileIdentityStatus: async () => ({
        status: 'unknown',
        error: '账号接口暂时不可用',
        errorInfo: {
          kind: 'ordinary',
          message: '账号接口暂时不可用',
          reason: 'account_probe_failed',
          retryable: true
        }
      })
    });

    await runSearch(hook, { query: 'codex', source: 'all' });
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));

    expect(reconcileIdentityStatus).toHaveBeenCalledTimes(1);
    expect(groupOf(hook, 'linuxdo')).toMatchObject({
      error: 'linux.do 登录状态暂时无法确认；原站搜索同时返回频控，请稍后重试。'
    });
    expect(groupOf(hook, 'v2ex')?.items).toEqual([expect.objectContaining({ id: 'v2ex-result' })]);
    expect(groupOf(hook, 'nodeseek')?.items).toEqual([expect.objectContaining({ id: 'nodeseek-result' })]);
    expect(loggedInSessions.linuxdo.isLoggedIn).toBe(true);
  });

  it('does not expose data from the previous credential scope while the replacement query loads', async () => {
    const replacement = Promise.withResolvers<SearchResponse>();
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(lastTopicPage([standardTopic]))
      .mockImplementationOnce(async () => replacement.promise);
    let sessionEpochs = initialForumSessionEpochs;
    const { hook } = await renderSearch({ searchTopics, getSessionEpochs: () => sessionEpochs });

    await runSearch(hook, { query: 'session result', source: 'linuxdo', filters: LINUXDO_LATEST_FILTERS });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([standardTopic]));

    await act(async () => {
      resetForumSourceQueries('linuxdo', appQueryClient);
      sessionEpochs = { ...sessionEpochs, linuxdo: sessionEpochs.linuxdo + 1 };
      await hook.rerender(undefined);
    });

    expect(hook.result.current.searchGroups).toEqual([]);
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(2));
    expect(hook.result.current.searchBusy).toBe(true);
    expect(hook.result.current.linuxDoAiState.status).toBe('idle');

    await resolveDeferred(replacement, lastTopicPage([]));
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
  });

  it('exposes an external search for an unknown public source while keeping AI blocked', async () => {
    const { hook, searchTopics, searchSemanticTopics, onOpenExternalSearch } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic]),
      searchSemanticTopics: async () => lastTopicPage([aiOnlyTopic]),
      sessionViewModels: sessionsWithUnknownIdentity('linuxdo'),
      reconcileIdentityStatus: jest.fn<typeof reconcileSameIdentity>()
    });

    await prepareSearch(hook, 'pending identity', 'linuxdo');
    await act(async () => {
      await hook.result.current.runSearch();
      await Promise.resolve();
    });

    expectNoCalls({ searchTopics, searchSemanticTopics });
    expect(hook.result.current.searchBusy).toBe(false);
    expect(hook.result.current.searchGroups).toEqual([
      expect.objectContaining({
        source: 'linuxdo',
        items: [],
        settled: true,
        externalSearchUrl: 'https://www.google.com/search?q=site%3Alinux.do+pending+identity'
      })
    ]);
    expect(onOpenExternalSearch).toHaveBeenCalledTimes(1);
    expect(hook.result.current.linuxDoAiState.status).toBe('idle');
  });

  it('replaces an external entry with fresh native results after identity becomes confirmed', async () => {
    let sessionViewModels = sessionsWithUnknownIdentity('linuxdo');
    const { hook, searchTopics, onOpenExternalSearch } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic]),
      categories: EMPTY_CATEGORIES,
      enabledSearchSources: ['linuxdo'],
      getSessionViewModels: () => sessionViewModels
    });

    await runSearch(hook, { query: 'identity scope', source: 'linuxdo' });
    expect(searchTopics).not.toHaveBeenCalled();
    expect(onOpenExternalSearch).toHaveBeenCalledTimes(1);
    expect(hook.result.current.searchGroups[0]).toMatchObject({
      source: 'linuxdo',
      externalSearchUrl: 'https://www.google.com/search?q=site%3Alinux.do+identity+scope'
    });

    sessionViewModels = loggedInSessions;
    await hook.rerender(undefined);

    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([standardTopic]));
    expect(onOpenExternalSearch).toHaveBeenCalledTimes(1);
    const readPlanScopes = appQueryClient
      .getQueryCache()
      .getAll()
      .filter(({ queryKey }) => queryKey[0] === 'forum' && queryKey[1] === 'linuxdo' && queryKey[2] === 'search')
      .map(({ queryKey }) => (queryKey[3] as { readPlanScope?: string }).readPlanScope);
    expect(readPlanScopes).toEqual(expect.arrayContaining(['public:omit', 'authenticated:0']));
  });

  it('settles an unknown forum source as an external action inside aggregate search', async () => {
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ source }) => lastTopicPage([{ ...standardTopic, source, id: source }]),
      sessionViewModels: sessionsWithUnknownIdentity('nodeseek')
    });

    await runSearch(hook, { query: 'aggregate pending', source: 'all' });
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));

    expect(searchTopics.mock.calls.map(([request]) => request.source)).toEqual(['v2ex', 'linuxdo']);
    expect(groupOf(hook, 'nodeseek')).toMatchObject({
      items: [],
      settled: true,
      externalSearchUrl: 'https://www.google.com/search?q=site%3Anodeseek.com+aggregate+pending'
    });
  });

  it('settles a timed-out private source and retries identity from all or single-source search', async () => {
    const { hook, searchTopics, reconcileIdentityStatus } = await renderSearch({
      sessionViewModels: sessionsWithUnknownIdentity('yaohuo', '登录状态核对失败'),
      enabledSearchSources: ['yaohuo']
    });

    await runSearch(hook, { query: 'aggregate terminal', source: 'all' });
    await waitFor(() => expect(hook.result.current.searchGroups).toHaveLength(1));
    expect(searchTopics).not.toHaveBeenCalled();
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    expect(hook.result.current.searchGroups[0]).toMatchObject({
      source: 'yaohuo',
      error: '登录状态核对失败，请重试',
      loading: false
    });
    expect(hook.result.current.searchGroups[0]?.settled).not.toBe(false);
    expect(reconcileIdentityStatus).not.toHaveBeenCalled();
    await retrySource(hook, 'yaohuo');
    expect(reconcileIdentityStatus).toHaveBeenCalledTimes(1);
    expect(reconcileIdentityStatus).toHaveBeenLastCalledWith('yaohuo');

    await runSearch(hook, { query: 'single terminal', source: 'yaohuo' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.error).toBe('登录状态核对失败，请重试'));
    expect(searchTopics).not.toHaveBeenCalled();
    expect(reconcileIdentityStatus).toHaveBeenCalledTimes(1);

    await retrySource(hook, 'yaohuo');
    expect(reconcileIdentityStatus).toHaveBeenCalledTimes(2);
  });

  it('keeps an unrelated source search in flight when another credential session changes', async () => {
    const pendingSearch = Promise.withResolvers<SearchResponse>();
    const { hook, searchTopics } = await renderSearch({ searchTopics: () => pendingSearch.promise });

    await prepareSearch(hook, 'v2ex request', 'v2ex');
    await act(async () => void hook.result.current.runSearch({ query: 'v2ex request', source: 'v2ex' }));
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));
    await resetNodeSeekDuringSearch(hook);

    await resolveDeferred(pendingSearch, lastTopicPage([standardTopic]));

    await waitFor(() =>
      expect(hook.result.current.searchGroups).toEqual([
        expect.objectContaining({ source: 'v2ex', items: [standardTopic], loading: false })
      ])
    );
  });

  it('lets unaffected aggregate search sources finish when one source session changes', async () => {
    const sources: Source[] = ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'];
    const requestSources = sources.filter((source) => source !== 'yaohuo');
    const pendingSearches = new Map<Source, Deferred<SearchResponse>>(
      requestSources.map((source) => [source, Promise.withResolvers<SearchResponse>()])
    );
    const { hook, searchTopics } = await renderSearch({
      searchTopics: ({ source }) => pendingSearches.get(source)!.promise
    });

    await act(async () => void hook.result.current.runSearch({ query: 'aggregate request', source: 'all' }));
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(3));
    await resetNodeSeekDuringSearch(hook);

    await act(async () => {
      for (const source of requestSources) {
        pendingSearches
          .get(source)!
          .resolve(lastTopicPage(source === 'nodeseek' ? [] : [{ ...standardTopic, source, id: source }]));
      }
      await Promise.all([...pendingSearches.values()].map(({ promise }) => promise));
    });

    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    expect(hook.result.current.searchGroups.map(({ source }) => source)).toEqual(sources);
  });

  it.each([
    { label: 'aggregate', source: 'all' as const, query: 'stable aggregate', expectedCalls: 3 },
    { label: 'single-source', source: 'v2ex' as const, query: 'stable single', expectedCalls: 1 }
  ])('keeps settled $label groups stable across an unrelated rerender', async ({ source, query, expectedCalls }) => {
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ source: itemSource }) =>
        lastTopicPage([{ ...standardTopic, source: itemSource, id: `${itemSource}-stable` }])
    });

    await runSearch(hook, { query, source });
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    const searchGroups = hook.result.current.searchGroups;

    await act(async () => hook.rerender({}));

    expect(hook.result.current.searchGroups).toBe(searchGroups);
    expect(searchTopics).toHaveBeenCalledTimes(expectedCalls);
  });

  it('aborts a removed aggregate source without interrupting an enabled source', async () => {
    const requests = new Map<Source, { deferred: Deferred<SearchResponse>; signal: AbortSignal }>();
    let enabledSearchSources: readonly Source[] = ['v2ex', 'nodeseek'];
    const { hook, searchTopics } = await renderSearch({
      getEnabledSearchSources: () => enabledSearchSources,
      searchTopics: ({ source, signal }) => {
        if (!signal) throw new Error('aggregate Search must dispatch one signaled source request');
        const deferred = Promise.withResolvers<SearchResponse>();
        signal.addEventListener('abort', () => deferred.reject(new DOMException('aborted', 'AbortError')), {
          once: true
        });
        requests.set(source, { deferred, signal });
        return deferred.promise;
      }
    });

    await runSearch(hook, { query: 'enabled sources', source: 'all' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(2));

    enabledSearchSources = ['v2ex'];
    await hook.rerender({});

    await waitFor(() => expect(requests.get('nodeseek')?.signal.aborted).toBe(true));
    expect(requests.get('v2ex')?.signal.aborted).toBe(false);
    await resolveDeferred(
      requests.get('v2ex')!.deferred,
      lastTopicPage([{ ...standardTopic, source: 'v2ex', id: 'v2ex-enabled' }])
    );

    await waitFor(() => expect(hook.result.current.searchGroups.map(({ source }) => source)).toEqual(['v2ex']));
  });

  it('reorders aggregate groups without refetching and settles an empty source set', async () => {
    let enabledSearchSources: readonly Source[] = ['v2ex', 'linuxdo'];
    const { hook, searchTopics } = await renderSearch({
      getEnabledSearchSources: () => enabledSearchSources,
      searchTopics: async ({ source }) => lastTopicPage([{ ...standardTopic, source, id: `${source}-enabled` }])
    });

    await runSearch(hook, { query: 'ordered sources', source: 'all' });
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    expect(searchTopics).toHaveBeenCalledTimes(2);

    enabledSearchSources = ['linuxdo', 'v2ex'];
    await hook.rerender({});

    expect(searchTopics).toHaveBeenCalledTimes(2);
    expect(hook.result.current.searchGroups.map(({ source }) => source)).toEqual(['linuxdo', 'v2ex']);
    expect(hook.result.current.searchSource).toBe('all');
    expect(hook.result.current.submittedSearchQuery).toBe('ordered sources');

    enabledSearchSources = [];
    await hook.rerender({});

    expect(searchTopics).toHaveBeenCalledTimes(2);
    expect(hook.result.current.searchGroups).toEqual([]);
    expect(hook.result.current.searchBusy).toBe(false);
    expect(hook.result.current.searchQuery).toBe('ordered sources');
    await runSearch(hook);
    expect(searchTopics).toHaveBeenCalledTimes(2);
  });

  it('requires a new submission before sending a disabled direct search to another provider on return', async () => {
    let active = true;
    let enabled: readonly Source[] = ['linuxdo', 'v2ex'];
    const { hook, searchTopics } = await renderSearch({
      getEnabledSearchSources: () => enabled,
      getActive: () => active
    });
    await runSearch(hook, { query: 'direct source', source: 'linuxdo' });
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    active = false;
    await hook.rerender({});
    enabled = ['v2ex'];
    await hook.rerender({});
    active = true;
    await hook.rerender({});
    expect(hook.result.current.searchQuery).toBe('direct source');
    expect(searchTopics.mock.calls.map(([opts]) => opts.source)).toEqual(['linuxdo']);
    await runSearch(hook);
    await waitFor(() => expect(searchTopics.mock.calls.map(([opts]) => opts.source)).toEqual(['linuxdo', 'v2ex']));
  });

  it('gates a disabled direct Search across queries, retries, pagination, AI and filter candidates', async () => {
    let enabledSearchSources: readonly Source[] = ['linuxdo', 'v2ex'];
    const { hook, searchTopics, searchSemanticTopics, searchTagOptions, searchUserOptions } = await renderSearch({
      searchTopics: async ({ source }) => firstSearchPage([{ ...standardTopic, source, id: `${source}-result` }]),
      searchSemanticTopics: async () => {
        throw new Error('AI unavailable');
      },
      getEnabledSearchSources: () => enabledSearchSources
    });

    await prepareSearch(hook, 'direct source', 'linuxdo');
    await runSearch(hook, { query: 'direct source', source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    await waitFor(() => expect(searchSemanticTopics).toHaveBeenCalledTimes(1));
    expect(searchTopics).toHaveBeenCalledTimes(1);

    enabledSearchSources = ['v2ex', 'linuxdo'];
    await hook.rerender({});

    expect(hook.result.current.searchSource).toBe('linuxdo');
    expect(hook.result.current.submittedSearchQuery).toBe('direct source');
    expect(hook.result.current.searchGroups.map(({ source }) => source)).toEqual(['linuxdo']);
    expectCalledOnce({ searchTopics, searchSemanticTopics });

    enabledSearchSources = ['v2ex'];
    await hook.rerender({});

    await waitFor(() => expect(hook.result.current.searchSource).toBe('all'));
    expect(hook.result.current.searchGroups).toEqual([]);
    expect(hook.result.current.submittedSearchQuery).toBe('');
    expect(searchTopics).toHaveBeenCalledTimes(1);
    expect(hook.result.current.searchQuery).toBe('direct source');
    const ordinaryRequestCount = searchTopics.mock.calls.length;
    const aiRequestCount = searchSemanticTopics.mock.calls.length;

    let loadOutcome: Awaited<ReturnType<typeof hook.result.current.loadMoreSearchSource>> | undefined;
    let runOutcome: Awaited<ReturnType<typeof hook.result.current.runSearch>> | undefined;
    await act(async () => {
      hook.result.current.setSearchSource('linuxdo');
      hook.result.current.retrySearchSource('linuxdo');
      loadOutcome = await hook.result.current.loadMoreSearchSource('linuxdo', 2);
      runOutcome = await hook.result.current.runSearch({ query: 'disabled source', source: 'linuxdo' });
      hook.result.current.applySearchFilter('linuxdo', LINUXDO_LATEST_FILTERS.linuxdo);
      hook.result.current.retryLinuxDoAiSearch();
      await hook.result.current.searchDiscourseTags({ source: 'linuxdo', query: 'ai' });
      await hook.result.current.searchDiscourseUsers({ source: 'linuxdo', term: 'alice' });
      await Promise.resolve();
    });

    expect(loadOutcome).toBe('stale');
    expect(runOutcome).toBe('stale');
    expect(hook.result.current.searchSource).toBe('all');
    expect(hook.result.current.searchQuery).toBe('direct source');
    expect(hook.result.current.searchFilters.linuxdo).toEqual(DEFAULT_SEARCH_FILTERS.linuxdo);
    expect(searchTopics).toHaveBeenCalledTimes(ordinaryRequestCount);
    expect(searchSemanticTopics).toHaveBeenCalledTimes(aiRequestCount);
    expectNoCalls({ searchTagOptions, searchUserOptions });
    expect(
      appQueryClient
        .getQueryCache()
        .findAll({ predicate: ({ queryKey }) => queryKey[0] === 'forum' && queryKey[1] === 'linuxdo' })
        .every((query) => query.state.fetchStatus === 'idle')
    ).toBe(true);
  });
});
