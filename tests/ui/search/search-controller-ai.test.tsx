import { candidatePlans } from '../../helpers/readPlans';
import {
  type Deferred,
  standardTopic,
  topicFor,
  LINUXDO_LATEST_FILTERS,
  loggedInSession,
  anonymousSessions,
  loggedInSessions,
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
import { useSearchCandidateQueries } from '@/features/search/DiscourseFilterPickers';
import { useSearchController } from '@/features/search/useSearchController';
import { searchLinuxDoSemantic } from '@/sources/linuxdo/search';
import { searchTopics as readSearchPage } from '@/sources/searchRead';
import {
  buildDiscourseSearchQuery,
  DEFAULT_SEARCH_FILTERS,
  type SearchFilterState
} from '@/domain/forum/searchFilters';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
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
    [site]: { ...loggedInSessions[site], hasConfirmedAccount: false, identityTrust: 'unknown', summaryLabel }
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

async function expectSecondPageRetry(
  failure: SearchResponse | Error,
  error: Parameters<typeof waitForFirstGroup>[2]['error']
) {
  const searchTopics = mockSearchTopics().mockResolvedValueOnce(firstSearchPage([standardTopic]));
  if (failure instanceof Error) searchTopics.mockRejectedValueOnce(failure);
  else searchTopics.mockResolvedValueOnce(failure);
  searchTopics.mockResolvedValueOnce(lastTopicPage([topicFor('linuxdo', '2', { title: '普通第二页' })]));
  const { hook } = await renderSearch({ searchTopics, bareSemantic: true });
  const settledItems = await loadFirstPageAndMore(hook, 'linuxdo');
  await waitForFirstGroup(hook, ['1'], { error, hasMore: true, loadingMore: false, nextPage: 2 });
  expect(hook.result.current.searchGroups[0]?.items).toBe(settledItems);

  await loadMore(hook, 'linuxdo', 2);
  expect(requestedPages(searchTopics)).toEqual([1, 2, 2]);
  await waitForFirstGroup(hook, ['1', '2'], { error: undefined, hasMore: false, nextPage: null });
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

  it.each(['before render', 'after render'] as const)(
    'does not turn an authenticated draft into a Google search when the session ends %s',
    async (timing) => {
      let sessions = loggedInSessions;
      const { hook, searchTopics, onOpenExternalSearch } = await renderSearch({
        enabledSearchSources: ['linuxdo'],
        getSessionViewModels: () => sessions
      });
      await prepareSearch(hook, 'draft', 'linuxdo');
      const queuedSubmit = hook.result.current.runSearch;
      sessions = anonymousSessions;
      if (timing === 'after render') await hook.rerender(undefined);

      await actAndWait(() => expect(queuedSubmit()).resolves.toBe('stale'));
      expectNoCalls({ onOpenExternalSearch, searchTopics });
      expect(hook.result.current.recentSearches).toEqual([]);
      expect(hook.result.current.submittedSearchQuery).toBe('');

      if (timing === 'before render') await hook.rerender(undefined);
      await runSearch(hook);
      expect(onOpenExternalSearch).toHaveBeenCalledTimes(1);
    }
  );

  it('revokes queued text and history submissions on an edit or source change, even after switching back', async () => {
    const { hook, searchTopics, onOpenExternalSearch } = await renderSearch({
      enabledSearchSources: ['linuxdo', 'v2ex'],
      sessionViewModels: anonymousSessions
    });
    await prepareSearch(hook, 'old', 'linuxdo');
    const beforeEdit = hook.result.current.runSearch;
    await prepareSearch(hook, 'new');
    await actAndWait(() => expect(beforeEdit()).resolves.toBe('stale'));
    const beforeSwitch = hook.result.current.runSearch;
    await setSearchSource(hook, 'v2ex');
    await actAndWait(() => expect(beforeSwitch()).resolves.toBe('stale'));
    await setSearchSource(hook, 'linuxdo');
    await actAndWait(() => expect(beforeSwitch({ query: 'history' })).resolves.toBe('stale'));

    expectNoCalls({ onOpenExternalSearch, searchTopics });
    expect(hook.result.current.searchQuery).toBe('new');
    expect(hook.result.current.recentSearches).toEqual([]);
    expect(hook.result.current.submittedSearchQuery).toBe('');
    await runSearch(hook, { query: 'history' });
    expect(onOpenExternalSearch).toHaveBeenCalledWith('https://www.google.com/search?q=site%3Alinux.do+history');
  });

  it('only reopens an external search from the active results and session', async () => {
    let sessions = anonymousSessions;
    const { hook, onOpenExternalSearch } = await renderSearch({
      enabledSearchSources: ['linuxdo'],
      getSessionViewModels: () => sessions
    });
    await runSearch(hook, { query: 'first', source: 'all' });
    const url = hook.result.current.searchGroups[0]!.externalSearchUrl!;
    const open = hook.result.current.openExternalResult;
    open(url);
    expect(onOpenExternalSearch).toHaveBeenCalledTimes(1);
    sessions = loggedInSessions;
    open(url);
    sessions = anonymousSessions;
    await prepareSearch(hook, 'replacement');
    open(url);
    expect(onOpenExternalSearch).toHaveBeenCalledTimes(1);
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
    const { hook, requestReadVerification } = await renderSearch({
      searchTopics,
      getSessionViewModels: () => sessionViewModels,
      preserveGatewayReadPlan: true
    });
    await prepareSearch(hook, 'codex', 'linuxdo');

    await runSearch(hook, { query: 'codex', source: 'linuxdo' });
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('linuxdo');

    sessionViewModels = projectTestAccountSessions(
      createSiteSessionStates({
        linuxdo: { site: 'linuxdo', status: 'verifying', cookieSummary: ['session-present'], isVerifying: true }
      })
    );
    await act(async () => {
      await hook.rerender(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(recovery.isCurrent()).toBe(true);
    expect(searchTopics).toHaveBeenCalledTimes(1);
  });

  it('aborts an owned search after leaving Search and does not restart it for a new credential scope', async () => {
    const pendingSearch = Promise.withResolvers<SearchResponse>();
    let requestSignal: AbortSignal | undefined;
    let active = true;
    let sessionEpochs = initialForumSessionEpochs;
    const { hook, searchTopics, requestReadVerification, showYaohuoLogin } = await renderSearch({
      searchTopics: async (options) => {
        requestSignal = options.signal;
        return pendingSearch.promise;
      },
      getActive: () => active,
      getSessionEpochs: () => sessionEpochs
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
    expectNoCalls({ requestReadVerification, showYaohuoLogin });
  });

  it('cancels candidate reads while verification is open and resumes the current request after closing', async () => {
    const { fn: searchDiscourseTags, signals: tagSignals } = abortFirstCallThen<never[]>([]);
    let enabled = true;
    appQueryClient.clear();
    const hook = await renderHook(
      () =>
        useSearchCandidateQueries({
          enabled,
          readPlans: candidatePlans('authenticated:0'),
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

  it('keeps the submitted linux.do date and AI opt-out across UTC midnight until the next submit', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-24T23:59:59Z'));
    try {
      const { hook, searchTopics, searchSemanticTopics } = await renderSearch({
        searchTopics: async () => ORDINARY_EMPTY_PAGE,
        searchSemanticTopics: async () => lastTopicPage([aiOnlyTopic])
      });
      const filter = { ...LINUXDO_RELEVANCE_FILTERS.linuxdo, timeRange: 'day' as const };
      await prepareSearch(hook, 'database', 'linuxdo');
      await act(() => hook.result.current.applySearchFilter('linuxdo', filter));
      await runSearch(hook);
      await waitFor(() => expect(hook.result.current.linuxDoAiState.enabled).toBe(true));
      await act(() => hook.result.current.toggleLinuxDoAiSearch());

      clock.mockReturnValue(Date.parse('2026-12-25T00:00:01Z'));
      await hook.rerender(undefined);
      await act(() => hook.result.current.applySearchFilter('linuxdo', { ...filter }));
      expect(hook.result.current.linuxDoAiState).toMatchObject({ status: 'ready', enabled: false });
      expect(hook.result.current.searchFilters.linuxdo).toEqual(filter);
      expectCalledOnce({ searchTopics, searchSemanticTopics });

      await runSearch(hook);
      await waitFor(() => expect(hook.result.current.linuxDoAiState.enabled).toBe(true));
      const expected = ['database after:2026-12-23', 'database after:2026-12-24'];
      expect(searchSemanticTopics.mock.calls.map(([request]) => request.query)).toEqual(expected);
      expect(
        searchTopics.mock.calls.map(([request]) => {
          if (request.filter?.source !== 'linuxdo') throw new Error('Expected a linux.do filter');
          return buildDiscourseSearchQuery(request.query, request.filter);
        })
      ).toEqual(expected);
    } finally {
      clock.mockRestore();
    }
  });

  it('applies exclusion and title filters before counting or showing AI matches', async () => {
    const match = { ...aiOnlyTopic, title: 'Database tips' };
    const related = [
      match,
      { ...match, id: 'excluded', title: 'Database MySQL' },
      { ...match, id: 'author', authorId: 'mysql' },
      { ...match, id: 'body', title: 'Other topic', excerpt: 'Database' },
      { ...match, id: 'missing', title: '' }
    ];
    const { hook, searchSemanticTopics } = await renderSearch({
      searchTopics: async () => ORDINARY_EMPTY_PAGE,
      searchSemanticTopics: async () => lastTopicPage(related)
    });
    const filters: SearchFilterState = {
      ...LINUXDO_RELEVANCE_FILTERS,
      linuxdo: { ...LINUXDO_RELEVANCE_FILTERS.linuxdo, scope: 'title' }
    };
    await runSearch(hook, { source: 'linuxdo', filters, query: 'database -MySQL' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([match]));
    expect(hook.result.current.linuxDoAiState).toMatchObject({ status: 'ready', count: 1, enabled: true });
    await runSearch(hook, { source: 'linuxdo', filters, query: 'database -MySQL -tips' });
    await waitFor(() =>
      expect(hook.result.current.linuxDoAiState).toMatchObject({ status: 'empty', count: 0, enabled: false })
    );
    expect(searchSemanticTopics.mock.calls.map(([request]) => request.query)).toEqual([
      'database in:title',
      'database in:title'
    ]);
    expect(hook.result.current.searchGroups[0]?.items).toEqual([]);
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

  it.each(['filters', 'session epoch', 'read plan'] as const)(
    'keeps the same search text from reusing an old AI result or switch choice after changing %s',
    async (change) => {
      let epochs = initialForumSessionEpochs;
      let sessionTransitionPending = false;
      const pendingRelated = Promise.withResolvers<SearchResponse>();
      const nextRelated = { ...aiOnlyTopic, id: 'new-scope-related' };
      const searchSemanticTopics = mockSemanticTopics()
        .mockResolvedValueOnce({ items: [aiOnlyTopic], errors: {} })
        .mockImplementationOnce(() => pendingRelated.promise);
      const { hook } = await renderSearch({
        searchTopics: async () => ORDINARY_EMPTY_PAGE,
        searchSemanticTopics,
        getSessionEpochs: () => epochs,
        getAuthSurfaceOpen: (source) => source === 'linuxdo' && sessionTransitionPending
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
          sessionTransitionPending = true;
          await hook.rerender(undefined);
          expect(hook.result.current.linuxDoAiState.status).toBe('idle');
          sessionTransitionPending = false;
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
    await expectSecondPageRetry(
      ordinaryErrorPage('linuxdo', '第二页只返回了部分结果', { items: [partialTopic], hasMore: true, nextPage: 3 }),
      '第二页只返回了部分结果'
    );
  });

  it('treats a parse-empty search page as retryable instead of advancing the cursor', () =>
    expectSecondPageRetry(parseEmptyPage(3), expect.stringContaining('无法解析')));

  it.each([false, true])('retries the original NodeSeek page across an auth handoff: %s', async (useAuthHandoff) => {
    let sessionTransitionPending = false;
    let foregroundReadDuringHandoff = false;
    const nodeSeekTopic = topicFor('nodeseek', '1');
    const secondPageTopic = topicFor('nodeseek', '2');
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([nodeSeekTopic]))
      .mockResolvedValueOnce(verificationRequiredPage('nodeseek', 'NodeSeek 需要验证'))
      .mockResolvedValueOnce(verificationRequiredPage('nodeseek', 'NodeSeek 仍需验证'))
      .mockResolvedValueOnce(lastTopicPage([secondPageTopic]));
    const { hook, requestReadVerification } = await renderSearch({
      searchTopics,
      bareSemantic: true,
      categories: EMPTY_CATEGORIES,
      sessionViewModels: projectTestAccountSessions(createSiteSessionStates({ nodeseek: loggedInSession('nodeseek') })),
      getAuthSurfaceOpen: (source) => source === 'nodeseek' && sessionTransitionPending,
      getForegroundReadDuringHandoff: (source) => source === 'nodeseek' && foregroundReadDuringHandoff
    });
    await loadFirstPageAndMore(hook, 'nodeseek');

    expect(hook.result.current.searchGroups[0]).toMatchObject({
      items: [expect.objectContaining({ id: '1' })],
      hasMore: true,
      nextPage: 2
    });
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));

    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('nodeseek');
    if (useAuthHandoff) {
      sessionTransitionPending = true;
      await act(async () => hook.rerender(undefined));
      expect(hook.result.current.searchGroups[0]?.externalSearchUrl).toContain('google.com');
      foregroundReadDuringHandoff = true;
    }
    await act(async () => {
      await expect(recovery.resume()).resolves.toBe('verification-required');
      await expect(recovery.resume()).resolves.toBe('completed');
    });
    if (useAuthHandoff) {
      sessionTransitionPending = false;
      foregroundReadDuringHandoff = false;
      await act(async () => hook.rerender(undefined));
    }
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(4));

    expect(requestedPages(searchTopics)).toEqual([1, 2, 2, 2]);
    expect(searchTopics.mock.calls.map(([, context]) => context?.plan?.cacheScope)).toEqual(
      Array(4).fill('authenticated:0')
    );
    expect(requestReadVerification).toHaveBeenCalledTimes(1);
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
        first.searchCandidatePlans[kind].cacheScope,
        hook.result.current.searchCandidatePlans[kind].cacheScope
      ]);
      expect(scopes).toEqual(['authenticated:7', 'authenticated:8']);
    }
  });

  it('[SEARCH-04] offers an AI-only retry for unparseable rows but accepts a truly empty result', async () => {
    let empty = false;
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic]),
      searchSemanticTopics: ({ query }) =>
        searchLinuxDoSemantic(query, { fetcher: async () => Response.json({ topics: empty ? [] : [null] }) })
    });
    await prepareSearch(hook, 'android', 'linuxdo');
    await runSearch(hook, { filters: LINUXDO_RELEVANCE_FILTERS });
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('error'));
    expect(itemIds(hook)).toEqual(['1']);
    empty = true;
    await act(async () => hook.result.current.retryLinuxDoAiSearch());
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('empty'));
    expect(searchTopics).toHaveBeenCalledTimes(1);
    expect(itemIds(hook)).toEqual(['1']);
  });

  it.each([5, 50])('[SEARCH-02] delivers all %i linux.do matches before the next server page', async (count) => {
    let offline = true;
    const requests: number[] = [];
    const { hook } = await renderSearch({
      searchTopics: (input) =>
        readSearchPage({
          ...input,
          discourseAuth: { authenticated: true, userAgent: 'fixture' },
          fetcher: async (url) => {
            if (url.endsWith('/session/csrf.json')) return Response.json({});
            const page = Number(new URL(url).searchParams.get('page'));
            requests.push(page);
            if (page === 2 && offline) throw new Error('offline');
            const rows = Array.from({ length: page === 1 ? count : 1 }, (_, i) => ({
              id: page === 1 ? i + 1 : count + 1,
              title: 'android',
              posts_count: 1,
              created_at: standardTopic.createdAt
            }));
            return Response.json({
              topics: page === 1 && count === 5 ? [null, ...rows, null] : rows,
              grouped_search_result: { more_full_page_results: page === 1 }
            });
          }
        })
    });
    await prepareSearch(hook, 'android', 'linuxdo');
    await runSearch(hook, { filters: LINUXDO_LATEST_FILTERS });
    const ids = Array.from({ length: count }, (_, i) => String(i + 1));
    await waitFor(() => expect(itemIds(hook)).toEqual(ids));
    expect(requests).toEqual([1]);
    await loadMore(hook, 'linuxdo', 2);
    await waitForFirstGroup(hook, ids, { error: 'offline', nextPage: 2 });
    offline = false;
    await loadMore(hook, 'linuxdo', 2);
    await waitForFirstGroup(hook, [...ids, String(count + 1)], { hasMore: false, nextPage: null });
    expect(requests).toEqual([1, 2, 2]);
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
    sessionViewModels = sessionsWithUnknownIdentity('linuxdo');
    await hook.rerender(undefined);
    await waitFor(() => expect(groupOf(hook, 'linuxdo')?.items).toEqual([]));
    expect(searchTopics).toHaveBeenCalledTimes(1);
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
      error: '暂时无法确认妖火登录状态',
      loading: false
    });
    expect(hook.result.current.searchGroups[0]?.settled).not.toBe(false);
    expect(reconcileIdentityStatus).not.toHaveBeenCalled();
    await retrySource(hook, 'yaohuo');
    expect(reconcileIdentityStatus).toHaveBeenCalledTimes(1);
    expect(reconcileIdentityStatus).toHaveBeenLastCalledWith('yaohuo');

    await runSearch(hook, { query: 'single terminal', source: 'yaohuo' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.error).toBe('暂时无法确认妖火登录状态'));
    expect(searchTopics).not.toHaveBeenCalled();
    expect(reconcileIdentityStatus).toHaveBeenCalledTimes(1);

    await retrySource(hook, 'yaohuo');
    expect(reconcileIdentityStatus).toHaveBeenCalledTimes(2);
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
        pendingSearches.get(source)!.resolve(lastTopicPage(source === 'nodeseek' ? [] : [topicFor(source, source)]));
      }
      await Promise.all([...pendingSearches.values()].map(({ promise }) => promise));
    });

    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    expect(hook.result.current.searchGroups.map(({ source }) => source)).toEqual(sources);
    for (const source of ['v2ex', 'linuxdo'] as const)
      expect(groupOf(hook, source)?.items).toEqual([topicFor(source, source)]);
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
    const original = requests.get('v2ex')!;

    enabledSearchSources = ['v2ex'];
    await hook.rerender({});

    await waitFor(() => expect(requests.get('nodeseek')?.signal.aborted).toBe(true));
    expect(original.signal.aborted).toBe(false);
    expect(searchTopics).toHaveBeenCalledTimes(2);
    await resolveDeferred(original.deferred, lastTopicPage([topicFor('v2ex', 'v2ex-enabled')]));
    await waitForFirstGroup(hook, ['v2ex-enabled'], { source: 'v2ex', loading: false });
    expect(hook.result.current.searchGroups).toHaveLength(1);
    expect(searchTopics).toHaveBeenCalledTimes(2);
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
    enabledSearchSources = ['nodeseek', 'v2ex'];
    await hook.rerender({});
    expect(searchTopics).toHaveBeenCalledTimes(2);
    expect(hook.result.current.searchGroups).toEqual([]);
    await runSearch(hook);
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(4));
    expect(
      searchTopics.mock.calls
        .slice(2)
        .map(([request]) => request.source)
        .sort()
    ).toEqual(['nodeseek', 'v2ex']);
    expect(searchTopics.mock.calls[2][0].query).toBe('ordered sources');
  });

  it('limits an existing all-source query to its continuously enabled recipients until resubmission (L30)', async () => {
    let sources: readonly Source[] = ['linuxdo', 'v2ex'];
    let active = true;
    const { hook, searchTopics } = await renderSearch({
      getActive: () => active,
      getEnabledSearchSources: () => sources,
      searchTopics: async ({ source }) => lastTopicPage([{ ...standardTopic, source, id: source }])
    });
    const sent = () => searchTopics.mock.calls.map(([request]) => request.source);
    await runSearch(hook, { query: 'old words', source: 'all' });
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    expect(sent().sort()).toEqual(['linuxdo', 'v2ex']);
    active = false;
    await hook.rerender({});
    sources = ['linuxdo'];
    await hook.rerender({});
    sources = ['linuxdo', 'v2ex', 'nodeseek'];
    await hook.rerender({});
    active = true;
    await hook.rerender({});
    await setSearchSource(hook, 'linuxdo');
    await waitForFirstGroup(hook, ['linuxdo'], { loading: false });
    await setSearchSource(hook, 'all');
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    await retrySource(hook, 'v2ex');
    await retrySource(hook, 'nodeseek');
    expect(sent().slice(2)).toEqual([]);
    expect(hook.result.current.searchGroups.map((group) => group.source)).toEqual(['linuxdo']);
    await runSearch(hook);
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    expect(hook.result.current.searchGroups.map((group) => group.source)).toEqual(sources);
    expect(sent().slice(2).sort()).toEqual(['linuxdo', 'nodeseek', 'v2ex']);
  });

  it('keeps filters, retry and pagination private to continuously enabled sites across source switches', async () => {
    let sources: readonly Source[] = ['v2ex', 'nodeseek'];
    const { hook, searchTopics, searchSemanticTopics } = await renderSearch({
      getEnabledSearchSources: () => sources,
      searchTopics: async ({ source, page }) => firstSearchPage([topicFor(source, String(page))])
    });
    const sent = () => searchTopics.mock.calls.map(([{ source, page }]) => [source, page]);
    await runSearch(hook, { query: 'old words', source: 'v2ex' });
    await waitForFirstGroup(hook, ['1'], { source: 'v2ex' });
    sources = [...sources, 'linuxdo'];
    await hook.rerender({});
    await setSearchSource(hook, 'linuxdo');
    await act(async () => hook.result.current.applySearchFilter('linuxdo', LINUXDO_RELEVANCE_FILTERS.linuxdo));
    await retrySource(hook, 'linuxdo');
    await loadMore(hook, 'linuxdo', 2, true);
    expect(sent()).toEqual([['v2ex', 1]]);
    expect(searchSemanticTopics).not.toHaveBeenCalled();
    expect(hook.result.current.searchQuery).toBe('old words');
    expect(hook.result.current.submittedSearchQuery).toBe('');
    await setSearchSource(hook, 'nodeseek');
    await waitForFirstGroup(hook, ['1'], { source: 'nodeseek' });
    await loadMore(hook, 'nodeseek', 2);
    expect(sent().slice(1)).toEqual([
      ['nodeseek', 1],
      ['nodeseek', 2]
    ]);
    await setSearchSource(hook, 'linuxdo');
    await runSearch(hook);
    await waitForFirstGroup(hook, ['1'], { source: 'linuxdo' });
    expect(sent().slice(3)).toEqual([['linuxdo', 1]]);
    expect(searchSemanticTopics).toHaveBeenCalledTimes(1);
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
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('error'));
    const previous = hook.result.current;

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

    enabledSearchSources = ['v2ex', 'linuxdo'];
    await hook.rerender({});
    await runSearch(hook, { query: 'new words', source: 'linuxdo', filters: LINUXDO_RELEVANCE_FILTERS });
    await waitFor(() => expect(hook.result.current.linuxDoAiState.status).toBe('error'));
    await act(async () => {
      previous.retrySearchSource('linuxdo');
      previous.retryLinuxDoAiSearch();
      await expect(previous.loadMoreSearchSource('linuxdo', 2)).resolves.toBe('stale');
    });
    expect(searchTopics.mock.calls.map(([{ query }]) => query)).toEqual(['direct source', 'new words']);
    expect(searchSemanticTopics.mock.calls.map(([{ query }]) => query)).toEqual(['direct source', 'new words']);
  });
});
