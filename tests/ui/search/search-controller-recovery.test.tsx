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
import { DEFAULT_SEARCH_FILTERS, type SourceSearchFilter } from '@/domain/forum/searchFilters';
import { createReadGateway } from '@/sources/readGateway';
import type { SearchResponse, Topic } from '@/domain/forum/models';
import { appQueryClient, forumQueryKeys, forumQueryKind } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { expectCalledOnce, expectNoCalls } from '../checks';

function expectSearchRequests(
  searchTopics: ReturnType<typeof mockSearchTopics>,
  query: string,
  filter: SourceSearchFilter,
  pages: number[]
) {
  expect(searchTopics.mock.calls.map(([request]) => request)).toMatchObject(
    pages.map((page) => ({ source: filter.source, query, filter, page }))
  );
}

function loginRequiredError(message = '妖火需要登录') {
  return Object.assign(new Error(message), { kind: 'login-required' as const });
}

function renderV2exHttpSearch(fetcher: (input: string) => Promise<Response>) {
  const gateway = createReadGateway({
    ...inactiveReadingDependencies(),
    beforeRequest: async () => undefined,
    fetcher,
    anonymousFetcher: fetcher,
    getVisibleContentSources: () => ['v2ex'],
    nodeSeekUserAgent: () => 'fixture',
    readSessionRuntimeSnapshot: (source) =>
      createSessionRuntimeSnapshot(source, { identityTrust: 'none', sessionEpoch: 0, sourceEnabled: false })
  });
  return renderSearch({ gateway, enabledSearchSources: ['v2ex'] });
}

function refetchYaohuoSearch() {
  return appQueryClient.refetchQueries({
    queryKey: forumQueryKeys.source('yaohuo'),
    predicate: ({ queryKey }) => forumQueryKind(queryKey) === 'search'
  });
}

describe('search controller recovery', () => {
  setupSearchController();

  it('does not restart a repeated search when cancellation finishes on another tab', async () => {
    let active = true;
    const result = Promise.withResolvers<SearchResponse>();
    const { hook, searchTopics } = await renderSearch({ getActive: () => active, searchTopics: () => result.promise });
    const query = { query: 'search', source: 'v2ex' as const };
    await runSearch(hook, query);
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(1));
    const cancel = appQueryClient.cancelQueries.bind(appQueryClient);
    const gate = Promise.withResolvers<void>();
    const spy = jest.spyOn(appQueryClient, 'cancelQueries').mockImplementationOnce(async (...args) => {
      await cancel(...args);
      await gate.promise;
    });
    try {
      await runSearch(hook, query);
      active = false;
      await hook.rerender(undefined);
      await act(async () => gate.resolve());
      expect(searchTopics).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      gate.resolve();
      result.resolve(lastTopicPage([]));
    }
  });
  it.each(['unmount', 'blur and return', 'resubmit the same term'] as const)(
    'rejects a previous verification after %s',
    async (change) => {
      let active = true;
      const searchTopics = mockSearchTopics().mockResolvedValue(
        verificationRequiredPage('linuxdo', 'linux.do 需要验证')
      );
      const { hook, requestReadVerification } = await renderSearch({
        searchTopics,
        bareSemantic: true,
        getActive: () => active
      });
      const submit = () => runSearch(hook, { query: 'codex', source: 'linuxdo' });
      await submit();
      await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
      const [site, , recovery] = requestReadVerification.mock.calls[0];
      expect(site).toBe('linuxdo');
      if (change === 'unmount') await hook.unmount();
      else if (change === 'blur and return') {
        active = false;
        await hook.rerender(undefined);
        active = true;
        await hook.rerender(undefined);
      } else {
        await submit();
        await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(2));
      }
      const reads = searchTopics.mock.calls.length;
      await expect(recovery.resume()).resolves.toBe('stale');
      expect(searchTopics).toHaveBeenCalledTimes(reads);
    }
  );

  it('resumes the exact foreground search without recursively reopening verification', async () => {
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(verificationRequiredPage('linuxdo', 'linux.do 需要验证'))
      .mockResolvedValue(lastTopicPage([standardTopic]));
    const { hook, requestReadVerification } = await renderSearch({ searchTopics, bareSemantic: true });
    await prepareSearch(hook, 'codex', 'linuxdo');

    await act(async () => {
      hook.result.current.applySearchFilter('linuxdo', LINUXDO_LATEST_FILTERS.linuxdo);
      await hook.result.current.runSearch({ filters: LINUXDO_LATEST_FILTERS, query: 'codex', source: 'linuxdo' });
    });

    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('linuxdo');
    await act(async () => {
      const filter = hook.result.current.searchFilters.linuxdo;
      hook.result.current.applySearchFilter('linuxdo', {
        ...filter,
        tags: [...filter.tags],
        visited: [...filter.visited]
      });
    });
    expectCalledOnce({ searchTopics, requestReadVerification });
    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
    expectSearchRequests(searchTopics, 'codex', LINUXDO_LATEST_FILTERS.linuxdo, [1, 1]);
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    await runSearch(hook, { query: 'replacement', source: 'linuxdo' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(3));
    await actAndWait(() => expect(recovery.resume()).resolves.toBe('stale'));
    expect(searchTopics).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['login-required', { loginRequired: true }],
    ['login-expired', { status: 401 }],
    ['permission-denied', { status: 403 }]
  ] as const)('hides earlier search results when the next page reports %s', async (errorKind, cause) => {
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([standardTopic]))
      .mockRejectedValueOnce(Object.assign(new Error('无法访问搜索结果'), cause));
    const { hook } = await renderSearch({ searchTopics, bareSemantic: true });
    await loadFirstPageAndMore(hook, 'linuxdo', 'codex', LINUXDO_LATEST_FILTERS);
    await waitForFirstGroup(hook, [], { errorKind, error: '无法访问搜索结果', hasMore: false, nextPage: null });
  });

  it('preserves the loaded search page while verification resumes pagination', async () => {
    const secondPageTopic = topicFor('linuxdo', '2', { title: '第二页结果' });
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([standardTopic]))
      .mockResolvedValueOnce(verificationRequiredPage('linuxdo', 'linux.do 需要验证'))
      .mockResolvedValueOnce(lastTopicPage([secondPageTopic]));
    const { hook, requestReadVerification } = await renderSearch({ searchTopics, bareSemantic: true });
    await loadFirstPageAndMore(hook, 'linuxdo', 'codex', LINUXDO_LATEST_FILTERS);

    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('linuxdo');

    expect(hook.result.current.searchGroups[0]).toMatchObject({
      source: 'linuxdo',
      items: [standardTopic],
      hasMore: true,
      nextPage: 2,
      loadingMore: false
    });

    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));

    expectSearchRequests(searchTopics, 'codex', LINUXDO_LATEST_FILTERS.linuxdo, [1, 2, 2]);
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([standardTopic, secondPageTopic]));
    expect(requestReadVerification).toHaveBeenCalledTimes(1);
  });

  it('does not auto-open login or verification panels for aggregated search', async () => {
    const { hook, searchTopics, requestReadVerification, showYaohuoLogin } = await renderSearch({
      bareSemantic: true,
      sessionViewModels: loggedInYaohuoSessions,
      searchTopics: async ({ source }) => {
        if (source === 'yaohuo') throw loginRequiredError();
        if (source === 'linuxdo' || source === 'nodeseek') {
          return verificationRequiredPage(source, `${source} 需要验证`);
        }
        return lastTopicPage(source === 'v2ex' ? [{ ...standardTopic, source: 'v2ex', id: 'successful-source' }] : []);
      }
    });
    await prepareSearch(hook, 'codex');

    await runSearch(hook, { query: 'codex', source: 'all' });

    await waitFor(() => expect(groupOf(hook, 'nodeseek')?.error).toBe('nodeseek 需要验证'));
    expect(searchTopics).toHaveBeenCalledTimes(4);
    expect(groupOf(hook, 'v2ex')?.items).toEqual([
      expect.objectContaining({ id: 'successful-source', source: 'v2ex' })
    ]);
    expectNoCalls({ requestReadVerification, showYaohuoLogin });
    expect(groupOf(hook, 'nodeseek')?.items).toEqual([]);
  });

  it('pins SOV2EX gte for retries and pagination and isolates a fresh time window on resubmit', async () => {
    const start = Date.parse('2026-12-24T23:59:59Z');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const requests: [number, number][] = [];
      const { hook } = await renderV2exHttpSearch(async (input) => {
        const params = new URL(input).searchParams;
        requests.push([Number(params.get('from')), Number(params.get('gte'))]);
        const id = requests.length;
        const hit = { _source: { id, title: 'database', member: 'reader', created: '2026-12-24T10:00:00Z' } };
        return Response.json({ hits: [hit], timed_out: id === 1 || id === 3, total: 31 });
      });
      const filters = {
        ...DEFAULT_SEARCH_FILTERS,
        v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, timeRange: 'day' as const }
      };
      const submit = () => runSearch(hook, { source: 'v2ex', query: 'database', filters });
      await submit();
      await waitForFirstGroup(hook, ['1'], { timedOut: true });
      clock.mockReturnValue(start + 30_000);
      await loadMore(hook, 'v2ex', 1, true);
      await waitForFirstGroup(hook, ['1', '2'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitForFirstGroup(hook, ['1', '2', '3'], { timedOut: true });
      await submit();
      await waitForFirstGroup(hook, ['4'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitForFirstGroup(hook, ['4', '5'], { hasMore: false });
      const gte = start / 1000 - 86_400;
      expect(requests).toEqual([
        [0, gte],
        [0, gte],
        [30, gte],
        [0, gte + 30],
        [30, gte + 30]
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['time', 'relevance', 'preview'] as const)(
    '[SEARCH-04] keeps absent hits but drops explicitly excluded hits after a SOV2EX timeout (%s)',
    async (mode) => {
      const hit = (id: number, title: string) => ({
        _source: { id, title, member: 'reader', created: `2026-10-${10 + id}T01:00:00Z` }
      });
      const responses = [
        { hits: [hit(4, 'keep old'), hit(2, 'keep missing'), hit(1, 'keep original')], timed_out: true },
        { hits: [hit(4, 'keep excluded'), hit(3, 'keep new'), hit(1, 'keep updated')] }
      ];
      const { hook } = await renderV2exHttpSearch(async () => Response.json(responses.shift()));
      const sort = mode === 'preview' ? 'time' : mode;
      const filters = { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, sort } };
      await runSearch(hook, { query: 'keep -excluded', source: mode === 'preview' ? 'all' : 'v2ex', filters });
      await waitForFirstGroup(hook, ['4', '2', '1'], { timedOut: true });
      await retrySource(hook, 'v2ex');
      await waitForFirstGroup(hook, sort === 'time' ? ['3', '2', '1'] : ['3', '1', '2'], {});
      expect(hook.result.current.searchGroups[0].items.find((item) => item.id === '1')?.title).toBe('keep updated');
    }
  );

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
        { hits: [hit(1, 'keep A', 2), old, hit(4, 'keep C', 1)] },
        { hits: [fresh], timed_out: true },
        { hits: [fresh, hit(3, 'keep B', 3), hit(4, 'keep excluded', 1)] }
      ];
      const requests: URLSearchParams[] = [];
      const fetcher = async (input: string) => {
        requests.push(new URL(input).searchParams);
        return Response.json({ ...responses[requests.length - 1], total: 32 });
      };
      const { hook } = await renderV2exHttpSearch(fetcher);
      const filters = { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, sort } };
      await runSearch(hook, { query: 'keep -excluded', source: 'v2ex', filters });
      await waitForFirstGroup(hook, ['2'], { timedOut: true });
      await loadMore(hook, 'v2ex', 1, true);
      await waitForFirstGroup(hook, ['1', '2', '4'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitForFirstGroup(hook, ['1', '2', '4'], { timedOut: true });
      const partial = hook.result.current.searchGroups[0].items[1];
      await loadMore(hook, 'v2ex', 2, true);
      await waitForFirstGroup(hook, ['1', '2', '3'], {});
      expect(requests.map((params) => params.get('from'))).toEqual(['0', '0', '30', '30']);
      for (const params of requests) {
        expect(params.get('sort')).toBe(sort === 'time' ? 'created' : 'sumup');
        expect(params.get('order')).toBe(sort === 'time' ? '0' : null);
      }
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
      const { hook } = await renderV2exHttpSearch(fetcher);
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

  it('recovers the original Yaohuo Search query after verification', async () => {
    const searchTopics = mockSearchTopics()
      .mockRejectedValueOnce(Object.assign(new Error('验证'), { reason: 'cloudflare' }))
      .mockResolvedValue(lastTopicPage([]));
    const { hook, requestReadVerification } = await renderSearch({
      searchTopics,
      sessionViewModels: loggedInYaohuoSessions
    });
    await runSearch(hook, { query: 'test', source: 'yaohuo' });
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('yaohuo');
    await act(async () => expect(await recovery.resume()).toBe('completed'));
    expectSearchRequests(searchTopics, 'test', DEFAULT_SEARCH_FILTERS.yaohuo, [1, 1]);
  });

  it('ends verification when the recovered Yaohuo search requires login', async () => {
    const searchTopics = mockSearchTopics()
      .mockRejectedValueOnce(Object.assign(new Error('验证'), { reason: 'cloudflare' }))
      .mockRejectedValue(loginRequiredError());
    const { hook, requestReadVerification, showYaohuoLogin } = await renderSearch({
      searchTopics,
      sessionViewModels: loggedInYaohuoSessions
    });
    await runSearch(hook, { query: 'test', source: 'yaohuo' });
    await waitFor(() => expect(requestReadVerification).toHaveBeenCalledTimes(1));
    const [site, , recovery] = requestReadVerification.mock.calls[0];
    expect(site).toBe('yaohuo');
    await act(async () => expect(await recovery.resume()).toBe('failed'));
    await waitFor(() => expect(groupOf(hook, 'yaohuo')?.errorKind).toBe('login-required'));
    expect(showYaohuoLogin).not.toHaveBeenCalled();
    expect(requestReadVerification).toHaveBeenCalledTimes(1);
    expect(searchTopics).toHaveBeenCalledTimes(2);
  });

  it('keeps Yaohuo Search login user-initiated through failures and background refreshes', async () => {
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

    await waitFor(() => expect(groupOf(hook, 'yaohuo')?.errorKind).toBe('login-required'));
    expect(showYaohuoLogin).not.toHaveBeenCalled();
    expect(groupOf(hook, 'yaohuo')?.authNotice?.message).toBe('登录妖火后查看');
    await retrySource(hook, 'yaohuo');
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
    expect(searchTopics).toHaveBeenCalledTimes(1);
    await runSearch(hook, { query: 'codex', source: 'yaohuo' });
    await waitFor(() => expect(searchTopics).toHaveBeenCalledTimes(2));
    await act(refetchYaohuoSearch);
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);

    searchTopics.mockResolvedValueOnce(lastTopicPage([]));
    await act(refetchYaohuoSearch);
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.error).toBeUndefined());
    await act(refetchYaohuoSearch);
    await waitFor(() => expect(groupOf(hook, 'yaohuo')?.errorKind).toBe('login-required'));
    await setSearchSource(hook, 'v2ex');
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    await setSearchSource(hook, 'yaohuo');
    await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
    await retrySource(hook, 'yaohuo');
    expect(showYaohuoLogin).toHaveBeenCalledTimes(2);
  });

  it.each(['yaohuo', 'all'] as const)(
    'never submits the old %s keyword to Yaohuo after login or an account change',
    async (source) => {
      let sessions = anonymousSessions;
      let epochs = initialForumSessionEpochs;
      const { hook, showYaohuoLogin, searchTopics, onOpenExternalSearch } = await renderSearch({
        enabledSearchSources: ['v2ex', 'yaohuo'],
        getSessionViewModels: () => sessions,
        getSessionEpochs: () => epochs,
        searchTopics: async ({ source }) => lastTopicPage([topicFor(source, '8')])
      });
      const reads = () => searchTopics.mock.calls.filter(([request]) => request.source === 'yaohuo');
      const search = { query: 'old', source };
      await runSearch(hook, search);
      await waitFor(() => expect(groupOf(hook, 'yaohuo')?.errorKind).toBe('login-required'));
      await waitFor(() => expect(hook.result.current.searchBusy).toBe(false));
      expectNoCalls({ showYaohuoLogin, onOpenExternalSearch });
      const staleAction = hook.result.current.retrySearchSource;
      await retrySource(hook, 'yaohuo');
      expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
      sessions = loggedInYaohuoSessions;
      epochs = { ...epochs, yaohuo: 1 };
      await act(async () => hook.rerender(undefined));
      await act(async () => staleAction('yaohuo'));
      expect(hook.result.current.searchQuery).toBe('old');
      expect(reads()).toHaveLength(0);
      expect(groupOf(hook, 'yaohuo')).toBeUndefined();
      if (source === 'all') expect(groupOf(hook, 'v2ex')?.items[0]?.id).toBe('8');
      await runSearch(hook, search);
      await waitFor(() => expect(groupOf(hook, 'yaohuo')?.items[0]?.id).toBe('8'));
      epochs = { ...epochs, yaohuo: 2 };
      await act(async () => hook.rerender(undefined));
      expect(groupOf(hook, 'yaohuo')).toBeUndefined();
      expect(reads()).toHaveLength(1);
      expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
      expect(onOpenExternalSearch).not.toHaveBeenCalled();
    }
  );

  it('does not retry a rejected keyword after closing Yaohuo login on the same session', async () => {
    let open = false;
    const searchTopics = mockSearchTopics().mockRejectedValue(loginRequiredError());
    const { hook, showYaohuoLogin } = await renderSearch({
      getAuthSurfaceOpen: (source) => source === 'yaohuo' && open,
      searchTopics,
      sessionViewModels: loggedInYaohuoSessions
    });
    await runSearch(hook, { query: 'closed', source: 'yaohuo' });
    await waitFor(() => expect(groupOf(hook, 'yaohuo')?.errorKind).toBe('login-required'));
    await retrySource(hook, 'yaohuo');
    open = true;
    await act(async () => hook.rerender(undefined));
    open = false;
    await act(async () => hook.rerender(undefined));
    expect(searchTopics).toHaveBeenCalledTimes(1);
    expect(showYaohuoLogin).toHaveBeenCalledTimes(1);
    expect(hook.result.current.searchQuery).toBe('closed');
  });

  it('does not resubmit a visible Yaohuo search when its account changes without opening login', async () => {
    let epochs = initialForumSessionEpochs;
    const { hook, searchTopics } = await renderSearch({
      sessionViewModels: loggedInYaohuoSessions,
      getSessionEpochs: () => epochs,
      searchTopics: async () => lastTopicPage([topicFor('yaohuo', '7')])
    });
    await runSearch(hook, { query: 'private', source: 'yaohuo' });
    await waitFor(() => expect(groupOf(hook, 'yaohuo')?.items[0]?.id).toBe('7'));
    epochs = { ...epochs, yaohuo: 1 };
    await act(async () => hook.rerender(undefined));
    expect(searchTopics).toHaveBeenCalledTimes(1);
    expect(hook.result.current.searchGroups).toEqual([]);
    expect(hook.result.current.searchQuery).toBe('private');
  });

  it('opens the refreshed preview instead of a previous visit to the same source', async () => {
    let id = '1';
    const { hook, searchTopics } = await renderSearch({
      searchTopics: async ({ source }) => lastTopicPage([topicFor(source, id)])
    });
    await runSearch(hook, { query: 'codex', source: 'all' });
    await waitFor(() => expect(groupOf(hook, 'nodeseek')?.items[0]?.id).toBe('1'));
    await setSearchSource(hook, 'nodeseek');
    await setSearchSource(hook, 'all');
    id = '2';
    await runSearch(hook, { query: 'codex', source: 'all' });
    await waitFor(() => expect(groupOf(hook, 'nodeseek')?.items[0]?.id).toBe('2'));
    const requests = searchTopics.mock.calls.length;
    await setSearchSource(hook, 'nodeseek');
    expect(groupOf(hook, 'nodeseek')?.items[0]?.id).toBe('2');
    expect(searchTopics).toHaveBeenCalledTimes(requests);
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
});
