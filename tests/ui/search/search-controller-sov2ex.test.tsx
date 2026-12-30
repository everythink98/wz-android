import {
  topicFor,
  firstSearchPage,
  mockSearchTopics,
  renderSearch,
  waitForFirstGroup,
  runSearch,
  setSearchSource,
  loadMore,
  retrySource,
  groupOf,
  requestedPages,
  setupSearchController
} from './searchControllerFixture';
import { lastTopicPage } from '../../helpers/topicPage';
import { describe, expect, it, jest } from '@jest/globals';
import { waitFor } from '@testing-library/react-native';
import { DEFAULT_SEARCH_FILTERS } from '@/domain/forum/searchFilters';
import type { SearchResponse, Topic } from '@/domain/forum/models';
import { appQueryClient } from '@/platform/query/serverState';

function timedOutPage(items: Topic[] = []): SearchResponse {
  return { ...lastTopicPage(items), timedOut: true };
}

describe('search controller sov2ex', () => {
  setupSearchController();

  it('rejects pure-exclude queries before calling searchTopics and maps SOV2EX invalid-query errors', async () => {
    const { hook, notify, searchTopics } = await renderSearch({
      categories: [],
      preserveGatewayReadPlan: true,
      searchTopics: async () => {
        throw Object.assign(new Error('too long keyword'), { status: 400, reason: 'invalid-query' });
      }
    });
    await runSearch(hook, { source: 'v2ex', query: '-excludeonly' });

    expect(notify).toHaveBeenCalledWith('请输入至少一个搜索关键词');
    expect(searchTopics).not.toHaveBeenCalled();

    await runSearch(hook, { source: 'v2ex', query: 'android' });

    await waitFor(() => {
      const group = groupOf(hook, 'v2ex');
      expect(group).toMatchObject({
        error: 'too long keyword',
        errorKind: 'invalid-query'
      });
    });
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
    await waitForFirstGroup(hook, ['1'], { timedOut: true });
    await loadMore(hook, 'v2ex', 1, true);
    await waitForFirstGroup(hook, ['1', '2'], { nextPage: 2 });
    await loadMore(hook, 'v2ex', 2);
    await waitForFirstGroup(hook, ['1', '2', '3'], { timedOut: true });
    const observedPages: number[][] = [];
    const unsubscribe = appQueryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      const data = event.query.state.data as { pageParams?: { page: number }[] } | undefined;
      if (data?.pageParams) observedPages.push(data.pageParams.map((position) => position.page));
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

  it.each(['submit', 'open preview'])(
    'keeps the single-site history when returning from a timed-out preview via %s',
    async (method) => {
      const post = (id: string, day: string) => topicFor('v2ex', id, { createdAt: `2026-10-${day}T01:00:00Z` });
      const searchTopics = mockSearchTopics()
        .mockResolvedValueOnce(timedOutPage([post('1', '10')]))
        .mockResolvedValueOnce(timedOutPage([post('2', '11')]))
        .mockResolvedValueOnce(lastTopicPage([post('3', '12')]))
        .mockResolvedValueOnce(firstSearchPage([post('4', '13')]))
        .mockResolvedValueOnce(lastTopicPage([post('5', '09')]));
      const { hook } = await renderSearch({ searchTopics, enabledSearchSources: ['v2ex'] });
      const query = 'shared text';
      await runSearch(hook, { source: 'all', query });
      await waitForFirstGroup(hook, ['1'], { timedOut: true });
      await setSearchSource(hook, 'v2ex');
      await waitForFirstGroup(hook, ['2'], { timedOut: true });
      await runSearch(hook, { source: 'all', query });
      await waitForFirstGroup(hook, ['3', '1'], {});
      if (method === 'open preview') {
        await setSearchSource(hook, 'v2ex');
        await waitForFirstGroup(hook, ['3', '2'], {});
        return;
      }
      await runSearch(hook, { source: 'v2ex', query });
      await waitForFirstGroup(hook, ['4', '2'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitForFirstGroup(hook, ['4', '2', '5'], {});
      expect(requestedPages(searchTopics)).toEqual([1, 1, 1, 1, 2]);
    }
  );

  const retainedHitCases = [
    ['time', true],
    ['relevance', true],
    ['time', false],
    ['relevance', false]
  ] as const;

  it.each(retainedHitCases)(
    'keeps the latest SOV2EX fields across two timed-out pages in %s order (final hit %s, SEARCH-02, SEARCH-04)',
    async (sort, reappears) => {
      const old = topicFor('v2ex', '1', { title: '旧标题', createdAt: '2026-10-10T01:00:00Z' });
      const updated = { ...old, title: '第二页新标题', replyCount: 12 };
      const first = topicFor('v2ex', '2', { createdAt: '2026-10-11T01:00:00Z' });
      const next = topicFor('v2ex', '3', { createdAt: '2026-10-09T01:00:00Z' });
      const searchTopics = mockSearchTopics()
        .mockResolvedValueOnce(timedOutPage([old]))
        .mockResolvedValueOnce(firstSearchPage([first]))
        .mockResolvedValueOnce(timedOutPage([updated]))
        .mockResolvedValueOnce(lastTopicPage(reappears ? [updated, next] : [next]));
      const { hook } = await renderSearch({ searchTopics });
      const filters = { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, sort } };
      const items = () => hook.result.current.searchGroups[0]?.items;
      await runSearch(hook, { query: 'one', source: 'v2ex', filters });
      await waitForFirstGroup(hook, ['1'], { timedOut: true });
      await loadMore(hook, 'v2ex', 1, true);
      await waitForFirstGroup(hook, ['2', '1'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitFor(() => expect(items()).toEqual([first, updated]));
      await loadMore(hook, 'v2ex', 2, true);
      await waitFor(() => expect(items()).toHaveLength(3));
      expect(items()).toEqual(sort === 'time' || reappears ? [first, updated, next] : [first, next, updated]);
      expect(requestedPages(searchTopics)).toEqual([1, 1, 2, 2]);
    }
  );

  it.each(['time', 'relevance'] as const)(
    'keeps the latest %s fields when restoring an older timed-out SOV2EX page (SEARCH-02, SEARCH-04)',
    async (sort) => {
      const old = topicFor('v2ex', '1', { title: 'old', createdAt: '2026-10-10T01:00:00Z' });
      const recent = { ...old, title: 'latest' };
      const first = topicFor('v2ex', '2', { createdAt: '2026-10-11T01:00:00Z' });
      const next = topicFor('v2ex', '3', { createdAt: '2026-10-09T01:00:00Z' });
      const searchTopics = mockSearchTopics()
        .mockResolvedValueOnce(firstSearchPage([first]))
        .mockResolvedValueOnce(timedOutPage([old]))
        .mockResolvedValueOnce(lastTopicPage([topicFor('v2ex', 'other')]))
        .mockResolvedValueOnce(timedOutPage([recent]))
        .mockResolvedValueOnce(firstSearchPage([first]))
        .mockResolvedValueOnce(lastTopicPage([next]));
      const { hook } = await renderSearch({ searchTopics });
      const filters = { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, sort } };
      const input = { source: 'v2ex' as const, query: 'one', filters };
      await runSearch(hook, input);
      await waitForFirstGroup(hook, ['2'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitForFirstGroup(hook, ['2', '1'], { timedOut: true });
      await runSearch(hook, { ...input, query: 'two' });
      await waitForFirstGroup(hook, ['other'], {});
      await runSearch(hook, input);
      await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual([recent]));
      await loadMore(hook, 'v2ex', 1, true);
      await waitForFirstGroup(hook, ['2', '1'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toHaveLength(3));
      expect(requestedPages(searchTopics)).toEqual([1, 2, 1, 1, 1, 2]);
      expect(hook.result.current.searchGroups[0]?.items).toEqual(
        sort === 'time' ? [first, recent, next] : [first, next, recent]
      );
    }
  );

  it('retains only the matching unfinished page when restarting a paginated SOV2EX query', async () => {
    const topic = (id: string) => topicFor('v2ex', id);
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(firstSearchPage([topic('1')]))
      .mockResolvedValueOnce(timedOutPage([topic('2')]))
      .mockResolvedValueOnce(lastTopicPage([topic('other')]))
      .mockResolvedValueOnce(firstSearchPage([topic('new')]))
      .mockResolvedValueOnce(timedOutPage([topic('3')]));
    const { hook } = await renderSearch({ searchTopics });
    await runSearch(hook, { query: 'one', source: 'v2ex' });
    await waitForFirstGroup(hook, ['1'], { nextPage: 2 });
    await loadMore(hook, 'v2ex', 2);
    await waitForFirstGroup(hook, ['1', '2'], { timedOut: true });
    await runSearch(hook, { query: 'two', source: 'v2ex' });
    await waitForFirstGroup(hook, ['other'], {});
    await runSearch(hook, { query: 'one', source: 'v2ex' });
    await waitForFirstGroup(hook, ['new'], { nextPage: 2 });
    await loadMore(hook, 'v2ex', 2);
    await waitForFirstGroup(hook, ['new', '2', '3'], { timedOut: true });
    expect(requestedPages(searchTopics)).toEqual([1, 2, 1, 1, 2]);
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
});
