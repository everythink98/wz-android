import { testReadAccess } from '../../helpers/readPlans';
import { lastTopicPage } from '../../helpers/topicPage';
import {
  createLoggedInSession,
  createSiteSessionStates,
  projectTestAccountSessions
} from '../../helpers/accountSessions';
import { afterEach, beforeEach, expect, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { actAndWait, actResolveAndWait } from '../../helpers/actAndWait';
import { useSearchController } from '@/features/search/useSearchController';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { DEFAULT_SEARCH_FILTERS, type SearchFilterState } from '@/domain/forum/searchFilters';
import type { SiteSessionState, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { type ReadGateway } from '@/sources/readGateway';
import type { FeedSource, SearchResponse, Source, Topic } from '@/domain/forum/models';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { resolveForumReadPlan, type ForumReadOperation } from '@/domain/forum/readPlan';
import { appQueryClient } from '@/platform/query/serverState';
import { initialForumSessionEpochs, type ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { createTestTopic } from '../../helpers/topicFixtures';

export const mockStorageGetItem = jest.fn<(key: string) => Promise<string | null>>(async () => null);

export const mockStorageSetItem = jest.fn<(key: string, value: string) => Promise<void>>(async () => undefined);

jest.mock('@react-native-async-storage/async-storage', () =>
  require('../storageMock').createEmptyAsyncStorageMock({
    getItem: (key: string) => mockStorageGetItem(key),
    setItem: (key: string, value: string) => mockStorageSetItem(key, value)
  })
);

export type Deferred<T> = ReturnType<typeof Promise.withResolvers<T>>;

const defaultSearchSources = projectContentSourcePreferences(undefined).enabledSources;

const DEFAULT_CATEGORIES: Parameters<typeof useSearchController>[0]['categories'] = [
  { source: 'linuxdo', id: '4', name: '开发调优', slug: 'dev' }
];

export const standardTopic: Topic = createTestTopic('linuxdo', '1', {
  title: '普通结果',
  createdAt: '2026-07-17T00:00:00.000Z',
  replyCount: 1
});

const SOURCE_TOPIC_URLS: Record<Source, (id: string) => string> = {
  linuxdo: (id) => `https://linux.do/t/${id}`,
  v2ex: (id) => `https://www.v2ex.com/t/${id}`,
  nodeseek: (id) => `https://www.nodeseek.com/post-${id}-1`,
  yaohuo: (id) => `https://www.yaohuo.me/bbs-${id}.html`
};

export function topicFor(source: Source, id = '1', overrides: Partial<Topic> = {}): Topic {
  return { ...standardTopic, source, id, url: SOURCE_TOPIC_URLS[source](id), ...overrides };
}

export const LINUXDO_LATEST_FILTERS: SearchFilterState = {
  ...DEFAULT_SEARCH_FILTERS,
  linuxdo: { ...DEFAULT_SEARCH_FILTERS.linuxdo, order: 'latest' }
};

export function loggedInSession(site: SessionSource): SiteSessionState {
  return createLoggedInSession(site, { cookieSummary: ['session-present'] });
}

export const anonymousSessions = projectTestAccountSessions(createSiteSessionStates());

export const loggedInSessions = projectTestAccountSessions(
  createSiteSessionStates({
    linuxdo: loggedInSession('linuxdo'),
    nodeseek: loggedInSession('nodeseek')
  })
);

export const loggedInYaohuoSessions = projectTestAccountSessions(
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

export function firstSearchPage(items: Topic[], nextPage = 2) {
  return { items, errors: {}, hasMore: true, nextPage };
}

export function ordinaryErrorPage(
  source: Source,
  message: string,
  overrides: Partial<SearchResponse> = {}
): SearchResponse {
  return { ...lastTopicPage([]), errors: { [source]: { kind: 'ordinary', message } }, ...overrides };
}

export function mockSearchTopics(impl?: ReadGateway['searchTopics']) {
  return impl ? jest.fn<ReadGateway['searchTopics']>(impl) : jest.fn<ReadGateway['searchTopics']>();
}

export function mockSemanticTopics(impl?: ReadGateway['searchSemanticTopics']) {
  return impl ? jest.fn<ReadGateway['searchSemanticTopics']>(impl) : jest.fn<ReadGateway['searchSemanticTopics']>();
}

function buildReadPlan({
  getVisibleContentSources = () => defaultSearchSources,
  getSessions = () => loggedInYaohuoSessions,
  getSessionEpochs = () => initialForumSessionEpochs,
  getAuthSurfaceOpen = () => false,
  getForegroundReadDuringHandoff = () => false
}: {
  getVisibleContentSources?: () => readonly Source[];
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
      getVisibleContentSources().includes(source),
      session && isSessionSource(source)
        ? {
            source,
            authenticated: session.isLoggedIn,
            sessionTransitionPending: getAuthSurfaceOpen(source),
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

export async function reconcileSameIdentity(source: SessionSource): Promise<AccountReconcileResult> {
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

export async function renderSearch({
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
  const requestYaohuoVerification = jest.fn<(message: string, recovery: ReadRecovery) => void>();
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
      ...testReadAccess(buildReadPlan()),
      searchTopics: searchTopicsMock,
      searchSemanticTopics: searchSemanticTopicsMock,
      searchTagOptions: searchTagOptionsMock,
      searchUserOptions: searchUserOptionsMock
    } as unknown as ReadGateway);
  const getReadPlan = buildReadPlan({
    getVisibleContentSources: getEnabledSearchSources,
    getSessions: getSessionViewModels,
    getSessionEpochs,
    getAuthSurfaceOpen,
    getForegroundReadDuringHandoff
  });
  const readGateway = preserveGatewayReadPlan
    ? baseGateway
    : ({
        ...baseGateway,
        ...testReadAccess(getReadPlan),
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
        linuxDoVerificationActive: getLinuxDoVerificationActive(),
        notify,
        onOpenExternalSearch,
        reconcileIdentityStatus: reconcileIdentityStatusMock,
        active: getActive(),
        sessionViewModels: getSessionViewModels(),
        showLinuxDoVerification,
        showNodeSeekVerification,
        requestYaohuoVerification,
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
    requestYaohuoVerification,
    showYaohuoLogin: showYaohuoLoginMock,
    onOpenExternalSearch,
    reconcileIdentityStatus: reconcileIdentityStatusMock
  };
}

export type SearchHook = Awaited<ReturnType<typeof renderSearch>>['hook'];

export function waitForFirstGroup(
  hook: SearchHook,
  ids: string[],
  expected: Partial<Omit<SearchHook['result']['current']['searchGroups'][number], 'items' | 'error'>> & {
    error?: string | ReturnType<typeof expect.stringContaining>;
  }
) {
  const items = ids.map((id) => expect.objectContaining({ id }));
  return waitFor(() => expect(hook.result.current.searchGroups[0]).toMatchObject({ items, ...expected }));
}

export function runSearch(hook: SearchHook, options?: Parameters<SearchHook['result']['current']['runSearch']>[0]) {
  return actAndWait(() => hook.result.current.runSearch(options));
}

export async function prepareSearch(hook: SearchHook, query: string, source?: FeedSource) {
  await act(async () => {
    if (source) hook.result.current.setSearchSource(source);
    hook.result.current.setSearchQuery(query);
  });
  await waitFor(() => {
    if (source) expect(hook.result.current.searchSource).toBe(source);
    expect(hook.result.current.searchQuery).toBe(query);
  });
}

export function setSearchSource(hook: SearchHook, source: FeedSource) {
  return act(async () => {
    hook.result.current.setSearchSource(source);
  });
}

export function loadMore(hook: SearchHook, source: Source, page: number, retry?: boolean) {
  return actAndWait(() => hook.result.current.loadMoreSearchSource(source, page, retry));
}

export function retrySource(hook: SearchHook, source: Source) {
  return act(async () => {
    hook.result.current.retrySearchSource(source);
  });
}

export function groupOf(hook: SearchHook, source: Source) {
  return hook.result.current.searchGroups.find((group) => group.source === source);
}

export function itemIds(hook: SearchHook) {
  return hook.result.current.searchGroups[0]?.items.map(({ id }) => id);
}

export function requestedPages(searchTopics: jest.Mock<ReadGateway['searchTopics']>) {
  return searchTopics.mock.calls.map(([request]) => request.page);
}

export function resolveDeferred<T>(deferred: Deferred<T>, value: T) {
  return actResolveAndWait(deferred, () => deferred.promise, value);
}

export function rejectDeferred<T>(deferred: Deferred<T>, error: Error) {
  return actAndWait(() => {
    deferred.reject(error);
    return Promise.allSettled([deferred.promise]);
  });
}

export async function loadFirstPageAndMore(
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

export function setupSearchController() {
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
}
