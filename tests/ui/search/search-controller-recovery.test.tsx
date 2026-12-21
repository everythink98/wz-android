import { inactiveReadingDependencies } from '../../helpers/reading';
import {
  standardTopic,
  topicFor,
  LINUXDO_LATEST_FILTERS,
  anonymousSessions,
  loggedInYaohuoSessions,
  firstSearchPage,
  ordinaryErrorPage,
  mockSearchTopics,
  reconcileSameIdentity,
  renderSearch,
  waitForFirstGroup,
  runSearch,
  prepareSearch,
  setSearchSource,
  loadMore,
  retrySource,
  groupOf,
  itemIds,
  rejectDeferred,
  loadFirstPageAndMore,
  setupSearchController
} from './searchControllerFixture';
import { lastTopicPage, verificationRequiredPage } from '../../helpers/topicPage';
import { createSessionRuntimeSnapshot } from '../../helpers/accountSessions';
import { describe, expect, it, jest } from '@jest/globals';
import { act, waitFor } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import { DEFAULT_SEARCH_FILTERS } from '@/domain/forum/searchFilters';
import { createReadGateway } from '@/sources/readGateway';
import type { SearchResponse, Topic } from '@/domain/forum/models';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { expectCalledOnce, expectNoCalls } from '../checks';

function loginRequiredError(message = '妖火需要登录') {
  return Object.assign(new Error(message), { kind: 'login-required' as const });
}

describe('search controller recovery', () => {
  setupSearchController();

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

  it.each(['time', 'relevance'] as const)(
    'refreshes HTTP SOV2EX matches on pages at offsets 0 and 30 in %s order (SEARCH-02, SEARCH-04)',
    async (sort) => {
      const hit = (id: number, title: string, replies: number) => ({
        _source: { id, title, replies, member: 'reader', created: '2026-10-11T01:00:00Z' }
      });
      const old = hit(2, 'keep 旧标题', 1);
      const fresh = hit(2, 'keep 新标题', 12);
      const responses = [
        { hits: [old], timed_out: true },
        { hits: [hit(1, 'keep A', 2), old] },
        { hits: [fresh], timed_out: true },
        { hits: [fresh, hit(3, 'keep B', 3)] }
      ];
      const offsets: number[] = [];
      const fetcher = async (input: string) => {
        offsets.push(Number(new URL(input).searchParams.get('from')));
        return Response.json({ ...responses[offsets.length - 1], total: 32 });
      };
      const gateway = createReadGateway({
        ...inactiveReadingDependencies(),
        onSessionExpired: () => undefined,
        requestAccountRecheck: () => undefined,
        pendingLinuxDoReadRecheck: () => undefined,
        beforeRequest: async () => undefined,
        fetcher,
        anonymousFetcher: fetcher,
        getVisibleContentSources: () => ['v2ex'],
        nodeSeekUserAgent: () => 'fixture',
        readSessionRuntimeSnapshot: (source) =>
          createSessionRuntimeSnapshot(source, { identityTrust: 'none', sessionEpoch: 0, sourceEnabled: false })
      });
      const { hook } = await renderSearch({ gateway, enabledSearchSources: ['v2ex'] });
      const filters = { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, sort } };
      await runSearch(hook, { query: 'keep', source: 'v2ex', filters });
      await waitForFirstGroup(hook, ['2'], { timedOut: true });
      await loadMore(hook, 'v2ex', 1, true);
      await waitForFirstGroup(hook, ['1', '2'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitForFirstGroup(hook, ['1', '2'], { timedOut: true });
      const partial = hook.result.current.searchGroups[0].items[1];
      await loadMore(hook, 'v2ex', 2, true);
      await waitForFirstGroup(hook, ['1', '2', '3'], {});
      expect(offsets).toEqual([0, 0, 30, 30]);
      for (const item of [partial, hook.result.current.searchGroups[0].items[1]]) {
        expect(item).toMatchObject({ id: '2', title: 'keep 新标题', replyCount: 12 });
      }
    }
  );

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
        ...inactiveReadingDependencies(),
        onSessionExpired: () => undefined,
        requestAccountRecheck: () => undefined,
        pendingLinuxDoReadRecheck: () => undefined,
        beforeRequest: async () => undefined,
        fetcher,
        anonymousFetcher: fetcher,
        getVisibleContentSources: () => ['v2ex'],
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
      const pageKey = forumQueryKeys.search(gateway.getReadPlan('v2ex', 'search'), {
        lane: 'pages',
        query: 'cached pages',
        sort: 'time',
        filter: DEFAULT_SEARCH_FILTERS.v2ex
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
      searchTopics: async ({ source, sort }) => lastTopicPage([topicFor(source, sort === 'relevance' ? '2' : '1')]),
      sessionViewModels: loggedInYaohuoSessions
    });

    await act(async () => {
      hook.result.current.applySearchFilter('v2ex', { ...DEFAULT_SEARCH_FILTERS.v2ex, sort: 'relevance' });
    });
    await runSearch(hook, { query: 'codex', source: 'all' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(groupOf(hook, 'v2ex')?.items).toEqual([topicFor('v2ex', '1')]));

    await setSearchSource(hook, 'v2ex');

    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(5));
    await waitForFirstGroup(hook, ['2'], {});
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
    const { hook, requestYaohuoVerification } = await renderSearch({
      searchTopics,
      sessionViewModels: loggedInYaohuoSessions
    });
    await runSearch(hook, { query: 'test', source: 'yaohuo' });
    await waitFor(() => expect(requestYaohuoVerification).toHaveBeenCalledTimes(1));
    const recovery = requestYaohuoVerification.mock.calls[0][1]!;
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
    let sessionTransitionPending = false;
    const { hook, showYaohuoLogin } = await renderSearch({
      searchTopics: async () => {
        throw loginRequiredError();
      },
      sessionViewModels: anonymousSessions,
      showYaohuoLogin: () => {
        sessionTransitionPending = true;
      },
      reconcileIdentityStatus: jest.fn<typeof reconcileSameIdentity>(),
      getAuthSurfaceOpen: (source) => source === 'yaohuo' && sessionTransitionPending
    });

    await runSearch(hook, { query: 'codex', source: 'yaohuo' });
    await waitFor(() => expect(showYaohuoLogin).toHaveBeenCalledTimes(1));

    await act(async () => hook.rerender(undefined));
    sessionTransitionPending = false;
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
});
