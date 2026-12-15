import { lastTopicPage, verificationRequiredPage } from '../../helpers/topicPage';
import { captureDiagnosticEvents } from '../../helpers/diagnosticEvents';
import {
  createLoggedInSession,
  createSessionRuntimeSnapshot,
  createSiteSessionStates,
  projectTestAccountSessions
} from '../../helpers/accountSessions';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actRejectAndWait, actStart, actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { useLayoutEffect } from 'react';
import { useSearchCandidateQueries } from '@/features/search/DiscourseFilterPickers';
import { useSearchController } from '@/features/search/useSearchController';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { DEFAULT_SEARCH_FILTERS, type SearchFilterState } from '@/domain/forum/searchFilters';
import type { SiteSessionState, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { createReadGateway, type ReadGateway } from '@/sources/readGateway';
import type { FeedSource, SearchResponse, Source, Topic } from '@/domain/forum/models';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { resolveForumReadPlan, type ForumReadOperation } from '@/domain/forum/readPlan';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { resetForumSourceQueries } from '@/features/account/sessionQueryOwnership';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { createTestTopic } from '../../helpers/topicFixtures';

const mockStorageGetItem = jest.fn<(key: string) => Promise<string | null>>(async () => null);
const mockStorageSetItem = jest.fn<(key: string, value: string) => Promise<void>>(async () => undefined);

jest.mock('@react-native-async-storage/async-storage', () =>
  require('../storageMock').createEmptyAsyncStorageMock({
    getItem: (key: string) => mockStorageGetItem(key),
    setItem: (key: string, value: string) => mockStorageSetItem(key, value)
  })
);

type Deferred<T> = ReturnType<typeof Promise.withResolvers<T>>;
type DiagnosticEvents = ReturnType<typeof captureDiagnosticEvents>;

const defaultSearchSources = projectContentSourcePreferences(undefined).enabledSources;
const DEFAULT_CATEGORIES: Parameters<typeof useSearchController>[0]['categories'] = [
  { source: 'linuxdo', id: '4', name: '开发调优', slug: 'dev' }
];
const EMPTY_CATEGORIES: Parameters<typeof useSearchController>[0]['categories'] = [];

const standardTopic: Topic = createTestTopic('linuxdo', '1', {
  title: '普通结果',
  createdAt: '2026-07-17T00:00:00.000Z',
  replyCount: 1
});

const aiOnlyTopic: Topic = {
  ...standardTopic,
  id: 'ai-2',
  title: 'AI 独有结果',
  url: 'https://linux.do/t/ai-2',
  isAiGenerated: true
};

const SOURCE_TOPIC_URLS: Record<Source, (id: string) => string> = {
  linuxdo: (id) => `https://linux.do/t/${id}`,
  v2ex: (id) => `https://www.v2ex.com/t/${id}`,
  nodeseek: (id) => `https://www.nodeseek.com/post-${id}-1`,
  yaohuo: (id) => `https://www.yaohuo.me/bbs-${id}.html`
};

function topicFor(source: Source, id = '1', overrides: Partial<Topic> = {}): Topic {
  return { ...standardTopic, source, id, url: SOURCE_TOPIC_URLS[source](id), ...overrides };
}

const LINUXDO_RELEVANCE_FILTERS: SearchFilterState = {
  ...DEFAULT_SEARCH_FILTERS,
  linuxdo: { ...DEFAULT_SEARCH_FILTERS.linuxdo, order: 'relevance' }
};

const LINUXDO_LATEST_FILTERS: SearchFilterState = {
  ...DEFAULT_SEARCH_FILTERS,
  linuxdo: { ...DEFAULT_SEARCH_FILTERS.linuxdo, order: 'latest' }
};

const ORDINARY_EMPTY_PAGE = { ...lastTopicPage([]), noMatches: true as const };

function loggedInSession(site: SessionSource): SiteSessionState {
  return createLoggedInSession(site, { cookieSummary: ['session-present'] });
}

const anonymousSessions = projectTestAccountSessions(createSiteSessionStates());

const loggedInSessions = projectTestAccountSessions(
  createSiteSessionStates({
    linuxdo: loggedInSession('linuxdo'),
    nodeseek: loggedInSession('nodeseek')
  })
);

const loggedInYaohuoSessions = projectTestAccountSessions(
  createSiteSessionStates({
    linuxdo: loggedInSession('linuxdo'),
    nodeseek: loggedInSession('nodeseek'),
    yaohuo: {
      ...loggedInSession('yaohuo'),
      currentUser: {
        source: 'yaohuo',
        id: '7',
        username: 'tester',
        url: 'https://www.yaohuo.me/space-7.html'
      }
    }
  })
);

function sessionsWithUnknownIdentity(site: SessionSource, summaryLabel = '账号状态尚未核对'): SiteSessionViewModels {
  return {
    ...loggedInSessions,
    [site]: { ...loggedInSessions[site], canWrite: false, identityTrust: 'unknown', summaryLabel }
  };
}

function firstSearchPage(items: Topic[], nextPage = 2) {
  return { items, errors: {}, hasMore: true, nextPage };
}

function timedOutPage(items: Topic[] = []): SearchResponse {
  return { ...lastTopicPage(items), timedOut: true };
}

function ordinaryErrorPage(source: Source, message: string, overrides: Partial<SearchResponse> = {}): SearchResponse {
  return { ...lastTopicPage([]), errors: { [source]: { kind: 'ordinary', message } }, ...overrides };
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

function loginRequiredError(message = '妖火需要登录') {
  return Object.assign(new Error(message), { kind: 'login-required' as const });
}

function rateLimitError(message = '您执行此操作的次数过多，请稍后再试。') {
  return Object.assign(new Error(message), { status: 429 });
}

function mockSearchTopics(impl?: ReadGateway['searchTopics']) {
  return impl ? jest.fn<ReadGateway['searchTopics']>(impl) : jest.fn<ReadGateway['searchTopics']>();
}

function mockSemanticTopics(impl?: ReadGateway['searchSemanticTopics']) {
  return impl ? jest.fn<ReadGateway['searchSemanticTopics']>(impl) : jest.fn<ReadGateway['searchSemanticTopics']>();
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

function buildReadPlan({
  getEnabledSources = () => defaultSearchSources,
  getSessions = () => loggedInYaohuoSessions,
  getSessionEpochs = () => initialForumSessionEpochs,
  getAuthSurfaceOpen = () => false,
  getForegroundReadDuringHandoff = () => false
}: {
  getEnabledSources?: () => readonly Source[];
  getSessions?: () => SiteSessionViewModels;
  getSessionEpochs?: () => ForumSessionEpochs;
  getAuthSurfaceOpen?: (source: SessionSource) => boolean;
  getForegroundReadDuringHandoff?: (source: SessionSource) => boolean;
} = {}): ReadGateway['getReadPlan'] {
  return (source: Source, operation: ForumReadOperation) => {
    const session = isSessionSource(source) ? getSessions()[source] : undefined;
    return resolveForumReadPlan(
      source,
      operation,
      getEnabledSources().includes(source),
      session && isSessionSource(source)
        ? {
            source,
            authenticated: session.isLoggedIn,
            authSurfaceOpen: getAuthSurfaceOpen(source),
            identityKey: session.isLoggedIn ? `${source}:test` : `${source}:anonymous`,
            identityTrust: session.identityTrust,
            sessionEpoch: getSessionEpochs()[source],
            sourceEnabled: true,
            ...(getForegroundReadDuringHandoff(source) ? { foregroundReadDuringHandoff: true } : {})
          }
        : undefined
    );
  };
}

function asMock<F extends (...args: never[]) => unknown>(fn: F | undefined, fallback: F): jest.Mock<F> {
  return fn && jest.isMockFunction(fn) ? (fn as jest.Mock<F>) : jest.fn<F>(fn ?? fallback);
}

async function reconcileSameIdentity(source: SessionSource): Promise<AccountReconcileResult> {
  return { status: 'same', session: loggedInSession(source) };
}

type RenderSearchOptions = {
  gateway?: ReadGateway;
  searchTopics?: ReadGateway['searchTopics'];
  searchSemanticTopics?: ReadGateway['searchSemanticTopics'];
  bareSemantic?: boolean;
  searchTagOptions?: ReadGateway['searchTagOptions'];
  searchUserOptions?: ReadGateway['searchUserOptions'];
  preserveGatewayReadPlan?: boolean;
  categories?: Parameters<typeof useSearchController>[0]['categories'];
  enabledSearchSources?: readonly Source[];
  sessionViewModels?: SiteSessionViewModels;
  reconcileIdentityStatus?: (source: SessionSource) => Promise<AccountReconcileResult>;
  showYaohuoLogin?: (message?: string, recovery?: ReadRecovery) => void;
  getActive?: () => boolean;
  getLinuxDoVerificationActive?: () => boolean;
  getSessionViewModels?: () => SiteSessionViewModels;
  getSessionEpochs?: () => ForumSessionEpochs;
  getEnabledSearchSources?: () => readonly Source[];
  getAuthSurfaceOpen?: (source: SessionSource) => boolean;
  getForegroundReadDuringHandoff?: (source: SessionSource) => boolean;
  onRender?: (controller: ReturnType<typeof useSearchController>) => void;
};

async function renderSearch({
  gateway,
  searchTopics,
  searchSemanticTopics,
  bareSemantic = false,
  searchTagOptions,
  searchUserOptions,
  preserveGatewayReadPlan = false,
  categories = DEFAULT_CATEGORIES,
  enabledSearchSources = defaultSearchSources,
  sessionViewModels = loggedInSessions,
  reconcileIdentityStatus,
  showYaohuoLogin,
  getActive = () => true,
  getLinuxDoVerificationActive = () => false,
  getSessionViewModels = () => sessionViewModels,
  getSessionEpochs = () => initialForumSessionEpochs,
  getEnabledSearchSources = () => enabledSearchSources,
  getAuthSurfaceOpen = () => false,
  getForegroundReadDuringHandoff = () => false,
  onRender
}: RenderSearchOptions = {}) {
  appQueryClient.clear();
  const notify = jest.fn<(message: string) => void>();
  const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
  const showNodeSeekVerification = jest.fn<(message: string, recovery: ReadRecovery) => void>();
  const showYaohuoLoginMock = showYaohuoLogin
    ? jest.fn<(message?: string, recovery?: ReadRecovery) => void>(showYaohuoLogin)
    : jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
  const onOpenExternalSearch = jest.fn<(url: string) => void>();
  const reconcileIdentityStatusMock = asMock(reconcileIdentityStatus, reconcileSameIdentity);
  const emptyPage = async () => lastTopicPage([]);
  const searchTopicsMock = asMock<ReadGateway['searchTopics']>(searchTopics, emptyPage);
  const searchSemanticTopicsMock = bareSemantic
    ? mockSemanticTopics()
    : asMock<ReadGateway['searchSemanticTopics']>(searchSemanticTopics, emptyPage);
  const searchTagOptionsMock = asMock<ReadGateway['searchTagOptions']>(searchTagOptions, async () => []);
  const searchUserOptionsMock = asMock<ReadGateway['searchUserOptions']>(searchUserOptions, async () => []);
  const baseGateway =
    gateway ??
    ({
      getReadPlan: buildReadPlan(),
      searchTopics: searchTopicsMock,
      searchSemanticTopics: searchSemanticTopicsMock,
      searchTagOptions: searchTagOptionsMock,
      searchUserOptions: searchUserOptionsMock
    } as unknown as ReadGateway);
  const getReadPlan = buildReadPlan({
    getEnabledSources: getEnabledSearchSources,
    getSessions: getSessionViewModels,
    getSessionEpochs,
    getAuthSurfaceOpen,
    getForegroundReadDuringHandoff
  });
  const readGateway = preserveGatewayReadPlan
    ? baseGateway
    : ({
        ...baseGateway,
        getReadPlan,
        searchTopics: async (
          request: Parameters<ReadGateway['searchTopics']>[0],
          context?: Parameters<ReadGateway['searchTopics']>[1]
        ) => {
          const plan = getReadPlan(request.source, 'search');
          if (plan.state === 'blocked') {
            const loginRequired = plan.reason === 'login-required';
            throw Object.assign(new Error(loginRequired ? '请先登录该内容源' : '登录状态核对失败，请重试'), {
              kind: loginRequired ? ('login-required' as const) : ('ordinary' as const),
              reason: plan.reason,
              retryable: !loginRequired,
              source: request.source
            });
          }
          return baseGateway.searchTopics(request, context);
        }
      } as ReadGateway);
  const hook = await renderHook(
    () => {
      const controller = useSearchController({
        categories,
        enabledSearchSources: getEnabledSearchSources(),
        sessionEpochs: getSessionEpochs(),
        linuxDoVerificationActive: getLinuxDoVerificationActive(),
        notify,
        onOpenExternalSearch,
        reconcileIdentityStatus: reconcileIdentityStatusMock,
        active: getActive(),
        sessionViewModels: getSessionViewModels(),
        showLinuxDoVerification,
        showNodeSeekVerification,
        showYaohuoLogin: showYaohuoLoginMock,
        readGateway
      });
      onRender?.(controller);
      return controller;
    },
    { wrapper: QueryTestWrapper }
  );
  return {
    hook,
    gateway: baseGateway,
    searchTopics: searchTopicsMock,
    searchSemanticTopics: searchSemanticTopicsMock,
    searchTagOptions: searchTagOptionsMock,
    searchUserOptions: searchUserOptionsMock,
    notify,
    showLinuxDoVerification,
    showNodeSeekVerification,
    showYaohuoLogin: showYaohuoLoginMock,
    onOpenExternalSearch,
    reconcileIdentityStatus: reconcileIdentityStatusMock
  };
}

type SearchHook = Awaited<ReturnType<typeof renderSearch>>['hook'];

function waitForFirstGroup(
  hook: SearchHook,
  ids: string[],
  expected: Partial<Omit<SearchHook['result']['current']['searchGroups'][number], 'items' | 'error'>> & {
    error?: string | ReturnType<typeof expect.stringContaining>;
  }
) {
  const items = ids.map((id) => expect.objectContaining({ id }));
  return waitFor(() => expect(hook.result.current.searchGroups[0]).toMatchObject({ items, ...expected }));
}

function runSearch(hook: SearchHook, options?: Parameters<SearchHook['result']['current']['runSearch']>[0]) {
  return actAndWait(() => hook.result.current.runSearch(options));
}

async function prepareSearch(hook: SearchHook, query: string, source?: FeedSource) {
  await act(async () => {
    if (source) hook.result.current.setSearchSource(source);
    hook.result.current.setSearchQuery(query);
  });
  await waitFor(() => {
    if (source) expect(hook.result.current.searchSource).toBe(source);
    expect(hook.result.current.searchQuery).toBe(query);
  });
}

function setSearchSource(hook: SearchHook, source: FeedSource) {
  return act(async () => {
    hook.result.current.setSearchSource(source);
  });
}

function loadMore(hook: SearchHook, source: Source, page: number, retry?: boolean) {
  return actAndWait(() => hook.result.current.loadMoreSearchSource(source, page, retry));
}

function retrySource(hook: SearchHook, source: Source) {
  return act(async () => {
    hook.result.current.retrySearchSource(source);
  });
}

function groupOf(hook: SearchHook, source: Source) {
  return hook.result.current.searchGroups.find((group) => group.source === source);
}

function itemIds(hook: SearchHook) {
  return hook.result.current.searchGroups[0]?.items.map(({ id }) => id);
}

function requestedPages(searchTopics: jest.Mock<ReadGateway['searchTopics']>) {
  return searchTopics.mock.calls.map(([request]) => request.page);
}

function resolveDeferred<T>(deferred: Deferred<T>, value: T) {
  return actResolveAndWait(deferred, () => deferred.promise, value);
}

function rejectDeferred<T>(deferred: Deferred<T>, error: Error) {
  return actAndWait(() => {
    deferred.reject(error);
    return Promise.allSettled([deferred.promise]);
  });
}

async function loadFirstPageAndMore(
  hook: SearchHook,
  source: Source,
  query = 'codex',
  filters: SearchFilterState = DEFAULT_SEARCH_FILTERS
) {
  await prepareSearch(hook, query, source);
  await runSearch(hook, { query, source, filters });
  await waitFor(() => expect(hook.result.current.searchGroups[0]?.nextPage).toBe(2));
  const firstPageItems = hook.result.current.searchGroups[0]!.items;
  await loadMore(hook, source, 2);
  return firstPageItems;
}

function mockHistoryStorage(initial: string[] = [], { blockFirstWrite = false } = {}) {
  const disk = new Map([['reader-search-history', JSON.stringify(initial)]]);
  const pending = Promise.withResolvers<void>();
  const writes: Promise<void>[] = [];
  mockStorageGetItem.mockImplementation(async (key) => disk.get(key) ?? null);
  mockStorageSetItem.mockImplementation((key, value) => {
    const gate = blockFirstWrite && writes.length === 0 ? pending.promise : Promise.resolve();
    const write = gate.then(() => {
      disk.set(key, value);
    });
    writes.push(write);
    return write;
  });
  return {
    pending,
    writes,
    getSaved: () => disk.get('reader-search-history'),
    getParsed: () => JSON.parse(disk.get('reader-search-history') ?? '[]') as string[],
    blockNextWrite: () => {
      const next = Promise.withResolvers<void>();
      mockStorageSetItem.mockImplementationOnce(() => next.promise);
      return next;
    }
  };
}

async function expectReopenedRecentSearches(gateway: ReadGateway, expected: string[]) {
  const { hook: reopened } = await renderSearch({ gateway });
  try {
    await waitFor(() => expect(reopened.result.current.recentSearches).toEqual(expected));
  } finally {
    await reopened.unmount();
  }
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

describe('linux.do AI search controller', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStorageGetItem.mockReset().mockResolvedValue(null);
    mockStorageSetItem.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    setDiagnosticWriter(null);
    await actAndWait(() => new Promise((resolve) => setTimeout(resolve, 0)));
    appQueryClient.clear();
  });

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

  it('resumes the exact foreground search without recursively reopening verification', async () => {
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(verificationRequiredPage('linuxdo', 'linux.do 需要验证'))
      .mockResolvedValue(lastTopicPage([standardTopic]));
    const { hook, showLinuxDoVerification } = await renderSearch({ searchTopics, bareSemantic: true });
    await prepareSearch(hook, 'codex', 'linuxdo');

    await act(async () => {
      hook.result.current.applySearchFilter('linuxdo', LINUXDO_LATEST_FILTERS.linuxdo);
      await hook.result.current.runSearch({ filters: LINUXDO_LATEST_FILTERS, query: 'codex', source: 'linuxdo' });
    });

    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    expect(recovery.queryKey.slice(0, 3)).toEqual(['forum', 'linuxdo', 'search']);
    await act(async () => {
      const filter = hook.result.current.searchFilters.linuxdo;
      hook.result.current.applySearchFilter('linuxdo', {
        ...filter,
        tags: [...filter.tags],
        visited: [...filter.visited]
      });
    });
    expectCalledOnce({ searchTopics, showLinuxDoVerification });
    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
    expect(searchTopics).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    await runSearch(hook, { query: 'replacement', source: 'linuxdo' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(3));
    const reads = searchTopics.mock.calls.length;
    await actAndWait(() => expect(recovery.resume()).resolves.toBe('stale'));
    expect(searchTopics).toHaveBeenCalledTimes(reads);
  });

  it('reports an ordinary search recovery failure instead of completed', async () => {
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(verificationRequiredPage('linuxdo', 'linux.do 需要验证'))
      .mockResolvedValueOnce(verificationRequiredPage('linuxdo', 'linux.do 仍需验证'))
      .mockResolvedValueOnce(ordinaryErrorPage('linuxdo', '恢复后网络失败'));
    const { hook, showLinuxDoVerification } = await renderSearch({ searchTopics });
    await prepareSearch(hook, 'recovery', 'linuxdo');

    await runSearch(hook, { query: 'recovery', source: 'linuxdo' });
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1];

    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('verification-required'));
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    await actAndWait(() => expect(recovery?.resume()).resolves.toBe('failed'));
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
    expect(searchTopics).toHaveBeenCalledTimes(3);
  });

  it('preserves the loaded search page while verification resumes pagination', async () => {
    const secondPageTopic = topicFor('linuxdo', '2', { title: '第二页结果' });
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([standardTopic]))
      .mockResolvedValueOnce(verificationRequiredPage('linuxdo', 'linux.do 需要验证'))
      .mockResolvedValueOnce(lastTopicPage([secondPageTopic]));
    const { hook, showLinuxDoVerification } = await renderSearch({ searchTopics, bareSemantic: true });
    await loadFirstPageAndMore(hook, 'linuxdo', 'codex', LINUXDO_LATEST_FILTERS);

    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    expect(recovery).toBeDefined();

    expect(hook.result.current.searchGroups[0]).toMatchObject({
      source: 'linuxdo',
      items: [standardTopic],
      hasMore: true,
      nextPage: 2,
      loadingMore: false
    });

    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));

    expect(searchTopics).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([standardTopic, secondPageTopic]));
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
  });

  it('retains partial SOV2EX matches and retries the same first and later pages without duplicate results', async () => {
    const topic = (id: string) => topicFor('v2ex', id);
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(timedOutPage([topic('1')]))
      .mockResolvedValueOnce(firstSearchPage([topic('2')]))
      .mockResolvedValueOnce(timedOutPage([topic('3')]))
      .mockResolvedValueOnce(lastTopicPage([topic('3'), topic('4')]));
    const { hook } = await renderSearch({ searchTopics });
    const group = () => hook.result.current.searchGroups[0];
    await runSearch(hook, { source: 'v2ex', query: 'partial' });
    await waitFor(() => expect(group()).toMatchObject({ items: [topic('1')], retainedResults: { retryPage: 1 } }));
    await loadMore(hook, 'v2ex', 1, true);
    await waitFor(() => expect(group()).toMatchObject({ items: [topic('1'), topic('2')], nextPage: 2 }));
    await loadMore(hook, 'v2ex', 2);
    await waitFor(() =>
      expect(group()).toMatchObject({ items: [topic('1'), topic('2'), topic('3')], retainedResults: { retryPage: 2 } })
    );
    const observedPages: number[][] = [];
    const unsubscribe = appQueryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      const data = event.query.state.data as { pageParams?: number[] } | undefined;
      if (data?.pageParams) observedPages.push([...data.pageParams]);
    });
    try {
      await loadMore(hook, 'v2ex', 2, true);
    } finally {
      unsubscribe();
    }
    expect(observedPages).toContainEqual([1, 2]);
    expect(observedPages).not.toContainEqual([1, 2, 2]);
    await waitFor(() => expect(group()?.items).toEqual(['1', '2', '3', '4'].map(topic)));
    expect(group()?.error).toBeUndefined();
    expect(requestedPages(searchTopics)).toEqual([1, 1, 2, 2]);
  });

  it('allows retrying an empty SOV2EX preview on the original page', async () => {
    const topic = topicFor('v2ex', '1');
    const readV2ex = jest
      .fn()
      .mockReturnValueOnce(timedOutPage())
      .mockReturnValueOnce(lastTopicPage([topic]));
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ source }) => (source === 'v2ex' ? (readV2ex() as SearchResponse) : lastTopicPage([]))
    });
    const group = () => groupOf(hook, 'v2ex');
    await runSearch(hook, { source: 'all', query: 'partial-overview' });
    await waitFor(() => expect(group()).toMatchObject({ items: [], timedOut: true, error: expect.any(String) }));
    await retrySource(hook, 'v2ex');
    await waitFor(() => expect(group()?.items).toEqual([topic]));
    expect(group()?.error).toBeUndefined();
    expect(
      searchTopics.mock.calls.filter(([options]) => options.source === 'v2ex').map(([options]) => options.page)
    ).toEqual([1, 1]);
  });

  it('does not auto-open login or verification panels for aggregated search', async () => {
    const { hook, searchTopics, showLinuxDoVerification, showNodeSeekVerification, showYaohuoLogin } =
      await renderSearch({
        bareSemantic: true,
        sessionViewModels: loggedInYaohuoSessions,
        searchTopics: async ({ source }) => {
          if (source === 'yaohuo') throw loginRequiredError();
          if (source === 'linuxdo' || source === 'nodeseek') {
            return verificationRequiredPage(source, `${source} 需要验证`);
          }
          return lastTopicPage(
            source === 'v2ex' ? [{ ...standardTopic, source: 'v2ex', id: 'successful-source' }] : []
          );
        }
      });
    await prepareSearch(hook, 'codex');

    await runSearch(hook, { query: 'codex', source: 'all' });

    await waitFor(() => expect(groupOf(hook, 'nodeseek')?.error).toBe('nodeseek 需要验证'));
    expect(searchTopics).toHaveBeenCalledTimes(4);
    expect(groupOf(hook, 'v2ex')?.items).toEqual([
      expect.objectContaining({ id: 'successful-source', source: 'v2ex' })
    ]);
    expectNoCalls({ showLinuxDoVerification, showNodeSeekVerification, showYaohuoLogin });
    const nodeSeekQuery = appQueryClient
      .getQueryCache()
      .findAll({ queryKey: ['forum', 'nodeseek', 'search'] })
      .at(-1);
    expect(nodeSeekQuery?.state.data).toBeUndefined();
    expect(nodeSeekQuery?.state.error).toEqual(expect.any(Error));
  });

  it('uses clean newest-topic defaults for every aggregated source', async () => {
    const { hook, searchTopics } = await renderSearch({ sessionViewModels: loggedInYaohuoSessions });
    await act(async () => {
      hook.result.current.applySearchFilter('linuxdo', {
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        category: '4',
        order: 'relevance'
      });
    });
    await runSearch(hook, { query: 'codex', source: 'all' });

    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(4));
    const expectedFilters = {
      v2ex: { source: 'v2ex', sort: 'time' },
      linuxdo: { source: 'linuxdo', category: '', order: 'latest' },
      nodeseek: { source: 'nodeseek', category: '', sort: 'postTime' },
      yaohuo: { source: 'yaohuo', category: '0' }
    } as const;

    for (const [source, expectedFilter] of Object.entries(expectedFilters)) {
      const request = searchTopics.mock.calls.find(([options]) => options.source === source)?.[0];
      expect(request?.filter).toMatchObject(expectedFilter);
      const expectedSort = source === 'v2ex' ? 'time' : 'relevance';
      const queryKeys = appQueryClient
        .getQueryCache()
        .findAll({ queryKey: ['forum', source, 'search'] })
        .map(({ queryKey }) => queryKey[3]);
      expect(queryKeys).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            filter: expect.objectContaining(expectedFilter),
            query: 'codex',
            sort: expectedSort
          })
        ])
      );
    }
  });

  it.each([false, true])(
    'keeps all matching HTTP search results through paging (empty first page: %s)',
    async (emptyFirstPage) => {
      const hits = Array.from({ length: 110 }, (_, index) => ({
        _source: {
          id: index + 1,
          title: (emptyFirstPage && index < 30) || index % 7 === 0 ? 'keep excluded' : 'keep match',
          member: 'alice',
          created: '2026-09-01T00:00:00.000Z',
          replies: 0
        }
      }));
      const fetcher = jest.fn(async (input: string) => {
        const url = new URL(input);
        const from = Number(url.searchParams.get('from'));
        const size = Number(url.searchParams.get('size'));
        // SOV2EX API.md and server validateParams cap one response at 50 results.
        if (size > 50) return Response.json({ message: 'too large size' }, { status: 400 });
        return Response.json({ hits: hits.slice(from, from + size), total: hits.length });
      });
      const gateway = createReadGateway({
        fetcher,
        anonymousFetcher: fetcher,
        getEnabledSources: () => ['v2ex'],
        nodeSeekUserAgent: () => 'fixture',
        readSessionRuntimeSnapshot: (source) =>
          createSessionRuntimeSnapshot(source, { identityTrust: 'none', sessionEpoch: 0, sourceEnabled: false })
      });
      const { hook } = await renderSearch({ gateway, enabledSearchSources: ['v2ex'] });
      try {
        await runSearch(hook, { query: 'keep -excluded', source: 'all' });
        await waitFor(() => expect(hook.result.current.searchGroups[0]?.loading).toBe(false));
        expect(hook.result.current.searchGroups[0]?.error).toBeUndefined();
        if (emptyFirstPage) {
          expect(hook.result.current.searchGroups[0]).toMatchObject({ items: [], hasMore: true, nextPage: 2 });
        } else {
          expect(hook.result.current.searchGroups[0]?.items.length).toBeGreaterThan(0);
        }
        const previewItems = hook.result.current.searchGroups[0].items;
        const previewRequests = fetcher.mock.calls.length;
        expect(previewRequests).toBe(1);
        await setSearchSource(hook, 'v2ex');
        await waitFor(() => expect(hook.result.current.searchSource).toBe('v2ex'));
        expect(hook.result.current.searchGroups[0].items).toEqual(previewItems);
        expect(fetcher).toHaveBeenCalledTimes(previewRequests);

        for (let request = 0; request < hits.length + 1; request += 1) {
          const group = hook.result.current.searchGroups[0];
          if (!group.hasMore) break;
          expect(group.nextPage).toEqual(expect.any(Number));
          const previousIds = group.items.map(({ id }) => id);
          const previousRequests = fetcher.mock.calls.length;
          await loadMore(hook, 'v2ex', group.nextPage!);
          await waitFor(() => expect(hook.result.current.searchGroups[0]?.nextPage).not.toBe(group.nextPage));
          expect(fetcher).toHaveBeenCalledTimes(previousRequests + 1);
          expect(hook.result.current.searchGroups[0].items.slice(0, previousIds.length).map(({ id }) => id)).toEqual(
            previousIds
          );
        }
        expect(hook.result.current.searchGroups[0].hasMore).toBe(false);
        expect(itemIds(hook)).toEqual(
          hits.filter(({ _source: hit }) => !hit.title.includes('excluded')).map(({ _source: hit }) => String(hit.id))
        );
      } finally {
        await hook.unmount();
      }
    }
  );

  it('reuses a settled aggregate first page when opening the matching paged source', async () => {
    const v2exTopics: Topic[] = [1, 2, 3].map((id) =>
      topicFor('v2ex', `v2ex-${id}`, { title: `V2EX 结果 ${id}`, url: `https://www.v2ex.com/t/${id}` })
    );
    const nextV2exTopic = topicFor('v2ex', 'v2ex-4', { title: 'V2EX 结果 4', url: 'https://www.v2ex.com/t/4' });
    const { hook, searchTopics } = await renderSearch({
      sessionViewModels: loggedInYaohuoSessions,
      searchTopics: async ({ page, source }) => ({
        items: source === 'v2ex' ? (page === 1 ? v2exTopics : [nextV2exTopic]) : [],
        errors: {},
        hasMore: source === 'v2ex' && page === 1,
        nextPage: source === 'v2ex' && page === 1 ? 2 : null
      })
    });

    await runSearch(hook, { query: 'codex', source: 'all' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(groupOf(hook, 'v2ex')?.items).toEqual(v2exTopics));

    await setSearchSource(hook, 'v2ex');

    await waitFor(() => expect(hook.result.current.searchSource).toBe('v2ex'));
    await waitFor(() =>
      expect(hook.result.current.searchGroups).toEqual([
        expect.objectContaining({ source: 'v2ex', items: v2exTopics, hasMore: true, nextPage: 2 })
      ])
    );
    expect(searchTopics).toHaveBeenCalledTimes(4);

    const v2exQueries = appQueryClient
      .getQueryCache()
      .findAll({ queryKey: ['forum', 'v2ex', 'search'] })
      .filter(
        ({ queryKey, state }) => (queryKey[3] as { query?: string }).query === 'codex' && state.data !== undefined
      );
    expect(v2exQueries).toHaveLength(2);
    expect(v2exQueries.map(({ queryKey }) => queryKey[3])).toEqual(
      expect.arrayContaining([expect.objectContaining({ lane: 'preview' }), expect.objectContaining({ lane: 'pages' })])
    );
    expect(v2exQueries.find(({ queryKey }) => (queryKey[3] as { lane?: string }).lane === 'pages')?.state.data).toEqual(
      { pageParams: [1], pages: [expect.objectContaining({ kind: 'success' })] }
    );

    await loadMore(hook, 'v2ex', 2);

    expect(searchTopics).toHaveBeenCalledTimes(5);
    expect(searchTopics.mock.calls[4]?.[0]).toMatchObject({ source: 'v2ex', page: 2 });
    await waitFor(() =>
      expect(hook.result.current.searchGroups).toEqual([
        expect.objectContaining({
          source: 'v2ex',
          items: [...v2exTopics, nextV2exTopic],
          hasMore: false,
          nextPage: null
        })
      ])
    );
    await runSearch(hook, { query: 'codex', source: 'v2ex' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual(v2exTopics));
    expect(searchTopics.mock.calls.slice(5).map(([request]) => request.page)).toEqual([1]);
  });

  it.each([-1000, 1000])(
    'keeps existing search pages and first-page order when preview age differs by %i ms',
    async (age) => {
      const first = topicFor('v2ex', 'cached-first', { url: 'https://www.v2ex.com/t/1' });
      const restrictedFirst: Topic = {
        ...first,
        accessRequirement: { type: 'level', label: '需等级', detail: 'Lv5' }
      };
      const second = { ...first, id: 'cached-second', url: 'https://www.v2ex.com/t/2' };
      const preview = { ...first, id: 'preview-first', url: 'https://www.v2ex.com/t/3' };
      const { hook, gateway, searchTopics } = await renderSearch({
        sessionViewModels: loggedInYaohuoSessions,
        searchTopics: async ({ source }) => lastTopicPage(source === 'v2ex' ? [preview] : [])
      });
      await runSearch(hook, { query: 'cached pages', source: 'all' });
      await waitFor(() => expect(groupOf(hook, 'v2ex')?.items).toEqual([preview]));
      const pageKey = forumQueryKeys.search({
        source: 'v2ex',
        lane: 'pages',
        query: 'cached pages',
        readPlanScope: gateway.getReadPlan('v2ex', 'search').cacheScope,
        sort: 'time',
        filter: DEFAULT_SEARCH_FILTERS.v2ex,
        scope: initialForumSessionEpochs
      });
      const firstPage = {
        kind: 'success',
        group: { source: 'v2ex', label: 'V2EX', items: [first, restrictedFirst], hasMore: true, nextPage: 2 }
      };
      const cached = {
        pages: [
          firstPage,
          { kind: 'success', group: { ...firstPage.group, items: [second, first], hasMore: false, nextPage: null } }
        ],
        pageParams: [1, 2]
      };
      appQueryClient.setQueryData(pageKey, cached, { updatedAt: Date.now() + age });
      const stored = appQueryClient.getQueryData(pageKey);
      await setSearchSource(hook, 'v2ex');
      expect(appQueryClient.getQueryData(pageKey)).toBe(stored);
      await waitFor(() =>
        expect(hook.result.current.searchGroups[0]?.items).toEqual([restrictedFirst, restrictedFirst, second])
      );
      expect(searchTopics).toHaveBeenCalledTimes(4);
    }
  );

  it('requests a fresh first page when source filters do not match the aggregate preview', async () => {
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic]),
      sessionViewModels: loggedInYaohuoSessions
    });

    await act(async () => {
      hook.result.current.applySearchFilter('v2ex', { ...DEFAULT_SEARCH_FILTERS.v2ex, sort: 'relevance' });
    });
    await runSearch(hook, { query: 'codex', source: 'all' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(4));

    await setSearchSource(hook, 'v2ex');

    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(5));
    expect(searchTopics.mock.calls[4]?.[0]).toMatchObject({
      source: 'v2ex',
      page: 1,
      sort: 'relevance',
      filter: expect.objectContaining({ source: 'v2ex', sort: 'relevance' })
    });
  });

  it('rearms Yaohuo login only for an explicit failed-page retry', async () => {
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([topicFor('yaohuo')]))
      .mockRejectedValue(loginRequiredError('请登录妖火'));
    const { hook, showYaohuoLogin: showLogin } = await renderSearch({
      searchTopics,
      sessionViewModels: loggedInYaohuoSessions
    });
    await runSearch(hook, { source: 'yaohuo', query: 'test' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toHaveLength(1));
    await loadMore(hook, 'yaohuo', 2);
    await waitFor(() => expect(showLogin).toHaveBeenCalledTimes(1));
    await loadMore(hook, 'yaohuo', 2, true);
    await waitFor(() => expect(showLogin).toHaveBeenCalledTimes(2));
  });

  it('recovers the original Yaohuo Search query after verification', async () => {
    const searchTopics = mockSearchTopics()
      .mockRejectedValueOnce(Object.assign(new Error('验证'), { reason: 'cloudflare' }))
      .mockResolvedValue(lastTopicPage([]));
    const { hook, showYaohuoLogin } = await renderSearch({ searchTopics, sessionViewModels: loggedInYaohuoSessions });
    await runSearch(hook, { query: 'test', source: 'yaohuo' });
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));
    const recovery = showYaohuoLogin.mock.calls[0][1]!;
    expect(recovery).toBeDefined();
    await act(async () => expect(await recovery.resume()).toBe('completed'));
    expect(searchTopics).toHaveBeenCalledTimes(2);
  });

  it('deduplicates pending Yaohuo retries and rearms login after submission or success', async () => {
    const pending = Promise.withResolvers<SearchResponse>();
    const loginError = loginRequiredError();
    const searchTopics = mockSearchTopics()
      .mockImplementationOnce(() => pending.promise)
      .mockRejectedValue(loginError);
    const { hook, showYaohuoLogin } = await renderSearch({ searchTopics, sessionViewModels: loggedInYaohuoSessions });

    try {
      await runSearch(hook, { query: 'codex', source: 'yaohuo' });
      await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));
      await retrySource(hook, 'yaohuo');
      expect(searchTopics).toHaveBeenCalledTimes(1);
    } finally {
      await rejectDeferred(pending, loginError);
    }

    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));
    expect(showYaohuoLogin).toHaveBeenCalledWith('妖火需要登录');
    await act(async () => hook.result.current.runSearch());
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(2));
    const refetch = () => appQueryClient.refetchQueries({ queryKey: ['forum', 'yaohuo', 'search'] });
    await act(refetch);
    expect(showYaohuoLogin).toHaveBeenCalledTimes(2);

    searchTopics.mockResolvedValueOnce(lastTopicPage([]));
    await act(refetch);
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.error).toBeUndefined());
    await act(refetch);
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(3));
    await setSearchSource(hook, 'v2ex');
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    await setSearchSource(hook, 'yaohuo');
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    expect(showYaohuoLogin).toHaveBeenCalledTimes(3);
    await retrySource(hook, 'yaohuo');
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(4));
  });

  it('keeps a dismissed anonymous Yaohuo login closed until explicit retry', async () => {
    let authSurfaceOpen = false;
    const { hook, showYaohuoLogin } = await renderSearch({
      searchTopics: async () => {
        throw loginRequiredError();
      },
      sessionViewModels: anonymousSessions,
      showYaohuoLogin: () => {
        authSurfaceOpen = true;
      },
      reconcileIdentityStatus: jest.fn<typeof reconcileSameIdentity>(),
      getAuthSurfaceOpen: (source) => source === 'yaohuo' && authSurfaceOpen
    });

    await runSearch(hook, { query: 'codex', source: 'yaohuo' });
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));

    await act(async () => hook.rerender(undefined));
    authSurfaceOpen = false;
    await act(async () => hook.rerender(undefined));
    await actAndWait(() => appQueryClient.refetchQueries({ queryKey: ['forum', 'yaohuo', 'search'] }));

    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);

    await retrySource(hook, 'yaohuo');
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(2));
  });

  it('keeps an initial source failure out of trusted Query data', async () => {
    const { hook } = await renderSearch({
      searchTopics: async () => ordinaryErrorPage('nodeseek', 'NodeSeek 首次搜索失败')
    });

    await runSearch(hook, { query: 'codex', source: 'nodeseek' });
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.error).toBe('NodeSeek 首次搜索失败'));

    const query = appQueryClient
      .getQueryCache()
      .findAll({ queryKey: ['forum', 'nodeseek', 'search'] })
      .at(-1);
    expect(query?.state.data).toBeUndefined();
    expect(query?.state.error).toEqual(expect.any(Error));
  });

  it('keeps trusted aggregate results visible but refetches after preview refresh fails', async () => {
    let nodeSeekAttempts = 0;
    const nodeSeekTopic = topicFor('nodeseek', 'ns-1', { url: 'https://www.nodeseek.com/post-1-1' });
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ source }) => {
        if (source !== 'nodeseek') return lastTopicPage([]);
        nodeSeekAttempts += 1;
        return nodeSeekAttempts === 1
          ? lastTopicPage([nodeSeekTopic])
          : ordinaryErrorPage('nodeseek', 'NodeSeek 刷新失败');
      }
    });

    await runSearch(hook, { query: 'codex', source: 'all' });
    await waitFor(() => expect(groupOf(hook, 'nodeseek')).toMatchObject({ items: [nodeSeekTopic], error: undefined }));

    await runSearch(hook, { query: 'codex', source: 'all' });

    await waitFor(() =>
      expect(groupOf(hook, 'nodeseek')).toMatchObject({
        items: [nodeSeekTopic],
        error: 'NodeSeek 刷新失败',
        errorKind: 'ordinary'
      })
    );
    expect(searchTopics).toHaveBeenCalledTimes(6);

    await setSearchSource(hook, 'nodeseek');
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(7));
    expect(searchTopics.mock.calls[6]?.[0]).toMatchObject({ source: 'nodeseek', page: 1 });
  });

  it('judges a whole-source retry by that source instead of unrelated aggregate errors', async () => {
    let nodeSeekAttempts = 0;
    const { hook, notify } = await renderSearch({
      bareSemantic: true,
      searchTopics: async ({ source }) => {
        if (source === 'linuxdo') return ordinaryErrorPage('linuxdo', 'linux.do 暂时失败');
        if (source === 'nodeseek') {
          nodeSeekAttempts += 1;
          return nodeSeekAttempts === 1
            ? ordinaryErrorPage('nodeseek', 'NodeSeek 暂时失败')
            : lastTopicPage([topicFor('nodeseek', 'ns-1', { url: 'https://www.nodeseek.com/post-1-1' })]);
        }
        return lastTopicPage([]);
      }
    });
    await prepareSearch(hook, 'codex');
    await runSearch(hook, { query: 'codex', source: 'all' });
    notify.mockClear();

    await retrySource(hook, 'nodeseek');

    await waitFor(() =>
      expect(groupOf(hook, 'nodeseek')).toMatchObject({
        items: [expect.objectContaining({ id: 'ns-1' })],
        error: undefined
      })
    );
    expect(groupOf(hook, 'linuxdo')?.error).toBe('linux.do 暂时失败');
    expect(notify).not.toHaveBeenCalled();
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

  it.each([{ original: [] }, { original: ['A'] }])(
    'persists deletion during a pending history write from $original',
    async ({ original }) => {
      const storage = mockHistoryStorage(original, { blockFirstWrite: true });
      const { hook, gateway } = await renderSearch();
      try {
        await waitFor(() => expect(hook.result.current.recentSearches).toEqual(original));
        await runSearch(hook, { query: 'B', source: 'v2ex' });
        await waitFor(() => expect(storage.writes).toHaveLength(1));
        await act(async () => hook.result.current.removeRecentSearch('B'));
        expect(hook.result.current.recentSearches).toEqual(original);
        await hook.unmount();
        await act(async () => {
          storage.pending.resolve();
          await Promise.all(storage.writes);
        });
        await waitFor(() => expect(storage.getSaved()).toBe(JSON.stringify(original)));
        await hook.unmount();
        await expectReopenedRecentSearches(gateway, original);
      } finally {
        storage.pending.resolve();
        await Promise.allSettled(storage.writes);
        await hook.unmount();
        mockStorageGetItem.mockReset().mockResolvedValue(null);
        mockStorageSetItem.mockReset().mockResolvedValue(undefined);
      }
    }
  );

  it.each([false, true])(
    'retries a failed history write without invalidating a newer intent: %s',
    async (newerIntent) => {
      const storage = mockHistoryStorage([], { blockFirstWrite: true });
      const { hook } = await renderSearch();
      try {
        await runSearch(hook, { query: 'B', source: 'v2ex' });
        await waitFor(() => expect(storage.writes).toHaveLength(1));
        if (newerIntent) await act(async () => hook.result.current.removeRecentSearch('B'));
        await actRejectAndWait(
          storage.pending,
          () => Promise.allSettled(storage.writes),
          new Error('storage unavailable')
        );
        if (newerIntent) {
          await waitFor(() => expect(storage.writes).toHaveLength(2));
          await act(async () => hook.result.current.removeRecentSearch('missing'));
          expect(storage.getSaved()).toBe('[]');
        } else {
          expect(storage.writes).toHaveLength(1);
          await runSearch(hook, { query: 'B', source: 'v2ex' });
          await waitFor(() => expect(storage.getSaved()).toBe('["B"]'));
        }
        expect(storage.writes).toHaveLength(2);
      } finally {
        storage.pending.resolve();
        await Promise.allSettled(storage.writes);
        await hook.unmount();
        mockStorageGetItem.mockReset().mockResolvedValue(null);
        mockStorageSetItem.mockReset().mockResolvedValue(undefined);
      }
    }
  );

  it('persists a search submitted before saved history finishes loading', async () => {
    const storedHistory = Promise.withResolvers<string | null>();
    mockStorageGetItem.mockImplementationOnce(async () => storedHistory.promise);
    const { hook } = await renderSearch({
      bareSemantic: true,
      searchTopics: async () => lastTopicPage([standardTopic])
    });

    await act(async () => {
      await hook.result.current.runSearch({ query: 'removed before restore', source: 'linuxdo' });
      hook.result.current.removeRecentSearch('removed before restore');
      await hook.result.current.runSearch({ query: 'new query', source: 'linuxdo' });
    });
    expect(hook.result.current.recentSearches).toEqual(['new query']);

    await resolveDeferred(storedHistory, JSON.stringify(['saved query', 'removed before restore']));

    await waitFor(() => {
      expect(hook.result.current.recentSearches).toEqual(['new query', 'saved query']);
      expect(mockStorageSetItem).toHaveBeenCalledWith(
        'reader-search-history',
        JSON.stringify(['new query', 'saved query'])
      );
    });
  });

  it.each([
    { label: 'full cap', prefixLength: 120 },
    { label: 'space at the cap', prefixLength: 119 }
  ])('keeps a re-added long query when saved history finishes loading ($label)', async ({ prefixLength }) => {
    const storedHistory = Promise.withResolvers<string | null>();
    mockStorageGetItem.mockReturnValueOnce(storedHistory.promise);
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async () => lastTopicPage([standardTopic])
    });
    const displayedQuery = 'A'.repeat(prefixLength);
    const fullQuery = displayedQuery + ' over the history cap';
    const restoredQuery = displayedQuery.toLowerCase();

    await runSearch(hook, { query: fullQuery, source: 'v2ex' });
    expect(hook.result.current.recentSearches).toEqual([displayedQuery]);
    await act(async () => hook.result.current.removeRecentSearch(displayedQuery));
    expect(hook.result.current.recentSearches).toEqual([]);
    await runSearch(hook, { query: fullQuery.toLowerCase(), source: 'v2ex' });
    expect(hook.result.current.recentSearches).toEqual([restoredQuery]);

    await resolveDeferred(storedHistory, JSON.stringify([displayedQuery, 'saved query']));

    expect(hook.result.current.recentSearches).toEqual([restoredQuery, 'saved query']);
    expect(searchTopics.mock.calls.map(([request]) => request.query)).toContain(fullQuery.toLowerCase());
    await waitFor(() =>
      expect(mockStorageSetItem).toHaveBeenCalledWith(
        'reader-search-history',
        JSON.stringify([restoredQuery, 'saved query'])
      )
    );
  });

  it('does not overwrite saved history when the initial storage read fails', async () => {
    const storedHistory = Promise.withResolvers<string | null>();
    mockStorageGetItem.mockImplementationOnce(async () => storedHistory.promise);
    const { hook } = await renderSearch({ bareSemantic: true, searchTopics: mockSearchTopics() });

    await rejectDeferred(storedHistory, new Error('storage unavailable'));

    expect(hook.result.current.recentSearches).toEqual([]);
    expect(mockStorageSetItem).not.toHaveBeenCalled();
  });

  it.each(['add', 'remove'] as const)(
    'restores the last saved search history when the %s write fails',
    async (mode) => {
      const storage = mockHistoryStorage(['saved query']);
      const { hook, gateway, notify } = await renderSearch();
      let latestSaved: string[];
      let pending: Deferred<void> | undefined;
      try {
        await waitFor(() => expect(hook.result.current.recentSearches).toEqual(['saved query']));
        await runSearch(hook, { query: 'last successful search', source: 'v2ex' });
        latestSaved = ['last successful search', 'saved query'];
        await waitFor(() => expect(storage.getParsed()).toEqual(latestSaved));
        pending = storage.blockNextWrite();
        const change = async () => {
          if (mode === 'remove') {
            hook.result.current.removeRecentSearch('saved query');
          } else {
            await hook.result.current.runSearch({ query: 'new search', source: 'v2ex' });
          }
        };
        const edited = mode === 'remove' ? ['last successful search'] : ['new search', ...latestSaved];
        await act(change);
        expect(hook.result.current.recentSearches).toEqual(edited);
        await act(async () => pending!.reject(new Error('temporary local write failure')));
        expect(hook.result.current.recentSearches).toEqual(latestSaved);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('最近搜索保存失败'));
        await act(change);
        await waitFor(() => expect(storage.getParsed()).toEqual(edited));
        latestSaved = edited;
      } finally {
        pending?.resolve();
        await hook.unmount();
      }
      await expectReopenedRecentSearches(gateway, latestSaved);
    }
  );

  it('keeps a newer search intent after an older history write fails', async () => {
    const storage = mockHistoryStorage(['saved query']);
    const pending = storage.blockNextWrite();
    const { hook, notify } = await renderSearch();
    try {
      await waitFor(() => expect(hook.result.current.recentSearches).toEqual(['saved query']));
      await runSearch(hook, { query: 'first search', source: 'v2ex' });
      await waitFor(() => expect(mockStorageSetItem).toHaveBeenCalledTimes(1));
      await runSearch(hook, { query: 'second search', source: 'v2ex' });
      const latest = ['second search', 'first search', 'saved query'];
      expect(hook.result.current.recentSearches).toEqual(latest);
      await act(async () => pending.reject(new Error('temporary local write failure')));
      await waitFor(() => expect(storage.getParsed()).toEqual(latest));
      expect(hook.result.current.recentSearches).toEqual(latest);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      pending.resolve();
      await hook.unmount();
    }
  });

  it('does not report a failed search history write after its route closes', async () => {
    const stored = JSON.stringify(['saved query']);
    mockStorageGetItem.mockResolvedValueOnce(stored);
    const pending = Promise.withResolvers<void>();
    mockStorageSetItem.mockImplementationOnce(() => pending.promise);
    const { hook, gateway, notify } = await renderSearch();
    try {
      await waitFor(() => expect(hook.result.current.recentSearches).toEqual(['saved query']));
      await act(async () => hook.result.current.removeRecentSearch('saved query'));
      await waitFor(() => expect(mockStorageSetItem).toHaveBeenCalledTimes(1));
    } finally {
      await hook.unmount();
      await act(async () => pending.reject(new Error('temporary local write failure')));
    }
    expect(notify).not.toHaveBeenCalled();
    mockStorageGetItem.mockResolvedValueOnce(stored);
    await expectReopenedRecentSearches(gateway, ['saved query']);
  });

  it('retries a failed history read before persisting a new search', async () => {
    mockStorageGetItem
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValueOnce(JSON.stringify(['saved query']));
    const { hook } = await renderSearch({
      bareSemantic: true,
      searchTopics: async () => lastTopicPage([standardTopic])
    });
    await waitFor(() => expect(mockStorageGetItem).toHaveBeenCalledTimes(1));

    await runSearch(hook, { query: 'new query', source: 'linuxdo' });

    await waitFor(() => {
      expect(mockStorageGetItem).toHaveBeenCalledTimes(2);
      expect(hook.result.current.recentSearches).toEqual(['new query', 'saved query']);
      expect(mockStorageSetItem).toHaveBeenCalledWith(
        'reader-search-history',
        JSON.stringify(['new query', 'saved query'])
      );
    });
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

    await loadMore(hook, 'linuxdo', 2);

    expect(requestedPages(searchTopics)).toEqual([1, 2, 2]);
    await waitForFirstGroup(hook, ['1', '2'], {
      error: undefined,
      hasMore: false,
      nextPage: null
    });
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

    await loadMore(hook, 'linuxdo', 2);

    expect(requestedPages(searchTopics)).toEqual([1, 2, 2]);
    await waitForFirstGroup(hook, ['1', '2'], {
      error: undefined,
      hasMore: false,
      nextPage: null
    });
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
    expect(hook.result.current.searchBusy).toBe(true);

    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
    });
    expect(hook.result.current.searchBusy).toBe(true);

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
    expect(hook.result.current.searchBusy).toBe(true);

    await act(async () => {
      resetForumSourceQueries('nodeseek', appQueryClient);
    });
    expect(hook.result.current.searchBusy).toBe(true);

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
    await waitFor(() => expect(hook.result.current.searchGroups.map(({ source }) => source)).toEqual(['v2ex']));
    expect(hook.result.current.submittedSearchQuery).toBe('direct source');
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
