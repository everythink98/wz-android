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
import type { FeedSource, SearchResponse, Topic } from '@/domain/forum/models';
import { appQueryClient } from '@/platform/query/serverState';

function timedOutPage(items: Topic[] = []): SearchResponse {
  return { ...lastTopicPage(items), timedOut: true };
}

describe('search controller sov2ex', () => {
  setupSearchController();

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

  async function revisitPartialSearch(source: FeedSource, first: Topic, next: SearchResponse) {
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(timedOutPage([first]))
      .mockResolvedValueOnce(lastTopicPage([topicFor('v2ex', 'other')]))
      .mockResolvedValueOnce(next);
    const { hook } = await renderSearch({ searchTopics, getEnabledSearchSources: () => ['v2ex'] });
    await runSearch(hook, { query: 'one', source });
    await waitForFirstGroup(hook, ['1'], { timedOut: true });
    await runSearch(hook, { query: 'two', source });
    await waitForFirstGroup(hook, ['other'], {});
    await runSearch(hook, { query: 'one', source });
    return { hook, searchTopics };
  }

  it.each(['v2ex', 'all'] as const)(
    'retains partial SOV2EX matches when returning to a cached %s query',
    async (source) => {
      const { hook, searchTopics } = await revisitPartialSearch(
        source,
        topicFor('v2ex', '1'),
        timedOutPage([topicFor('v2ex', '2')])
      );
      await waitForFirstGroup(hook, ['1', '2'], { timedOut: true });
      expect(searchTopics).toHaveBeenCalledTimes(3);
    }
  );

  it('revisits the same text without exchanging incomplete preview and paged hits (SEARCH-02, SEARCH-04)', async () => {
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
    await runSearch(hook, { source: 'v2ex', query });
    await waitForFirstGroup(hook, ['4', '2'], { nextPage: 2 });
    await loadMore(hook, 'v2ex', 2);
    await waitForFirstGroup(hook, ['4', '2', '5'], {});
    expect(requestedPages(searchTopics)).toEqual([1, 1, 1, 1, 2]);
  });

  it.each(['v2ex', 'all'] as const)(
    'uses the fresh order and fields when the complete %s response includes an earlier partial hit',
    async (source) => {
      const old = topicFor('v2ex', '1', { title: '旧标题', createdAt: '2026-10-09T01:00:00Z' });
      const fresh = [
        topicFor('v2ex', '2', { title: '较新的帖子', createdAt: '2026-10-11T01:00:00Z' }),
        { ...old, title: '修改后的标题' }
      ];
      const { hook } = await revisitPartialSearch(source, old, lastTopicPage(fresh));
      await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual(fresh));
      expect(hook.result.current.searchGroups[0]?.timedOut).toBeFalsy();
    }
  );

  it.each(['relevance', 'time'] as const)('keeps only absent hits from a partial page in %s order', async (sort) => {
    const old = topicFor('v2ex', '1', { createdAt: '2026-10-09T01:00:00Z' });
    const extra = topicFor('v2ex', '2', { createdAt: '2026-10-10T01:00:00Z' });
    const newer = topicFor('v2ex', '3', { createdAt: '2026-10-11T01:00:00Z' });
    const updated = { ...old, title: '修订' };
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(timedOutPage([extra, old]))
      .mockResolvedValueOnce(lastTopicPage([newer, updated]));
    const { hook } = await renderSearch({ searchTopics });
    const filters = { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, sort } };
    await runSearch(hook, { query: 'one', source: 'v2ex', filters });
    await waitForFirstGroup(hook, ['2', '1'], { timedOut: true });
    await loadMore(hook, 'v2ex', 1, true);
    const expected = sort === 'time' ? [newer, extra, updated] : [newer, updated, extra];
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toEqual(expected));
  });

  it.each([
    ['time', true],
    ['relevance', true],
    ['time', false],
    ['relevance', false]
  ] as const)('orders a retained hit across all %s pages when it reappears = %s', async (sort, reappears) => {
    const old = topicFor('v2ex', '1', { title: '旧标题', createdAt: '2026-10-09T01:00:00Z' });
    const first = topicFor('v2ex', '3', { createdAt: '2026-10-11T01:00:00Z' });
    const next = topicFor('v2ex', '2', { createdAt: '2026-10-10T01:00:00Z' });
    const updated = { ...old, title: '新标题' };
    const searchTopics = mockSearchTopics()
      .mockResolvedValueOnce(timedOutPage([old]))
      .mockResolvedValueOnce(firstSearchPage([first]))
      .mockResolvedValueOnce(lastTopicPage(reappears ? [next, updated] : [next]));
    const { hook } = await renderSearch({ searchTopics });
    const filters = { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, sort } };
    await runSearch(hook, { query: 'one', source: 'v2ex', filters });
    await waitForFirstGroup(hook, ['1'], { timedOut: true });
    await loadMore(hook, 'v2ex', 1, true);
    await waitForFirstGroup(hook, ['3', '1'], { nextPage: 2 });
    await loadMore(hook, 'v2ex', 2);
    await waitFor(() => expect(hook.result.current.searchGroups[0]?.items).toHaveLength(3));
    expect(hook.result.current.searchGroups[0]?.items).toEqual([first, next, reappears ? updated : old]);
  });

  it.each([
    ['time', false],
    ['relevance', false],
    ['time', true],
    ['relevance', true]
  ] as const)(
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

  it.each([
    ['time', false],
    ['relevance', false],
    ['time', true],
    ['relevance', true]
  ] as const)(
    'updates a current first-page hit from a later SOV2EX timeout in %s order (final hit %s, SEARCH-02, SEARCH-04)',
    async (sort, reappears) => {
      const first = topicFor('v2ex', '1', { createdAt: '2026-10-11T01:00:00Z' });
      const old = topicFor('v2ex', '2', { title: '旧标题', replyCount: 1, createdAt: '2026-10-10T01:00:00Z' });
      const fresh = { ...old, title: '新标题', replyCount: 12 };
      const last = { ...fresh, title: '修订标题', replyCount: 17 };
      const next = topicFor('v2ex', '3', { createdAt: '2026-10-09T01:00:00Z' });
      const searchTopics = mockSearchTopics()
        .mockResolvedValueOnce(firstSearchPage([first, old]))
        .mockResolvedValueOnce(timedOutPage([fresh]))
        .mockResolvedValueOnce(lastTopicPage(reappears ? [next, last] : [next]));
      const { hook } = await renderSearch({ searchTopics });
      const filters = { ...DEFAULT_SEARCH_FILTERS, v2ex: { ...DEFAULT_SEARCH_FILTERS.v2ex, sort } };
      const items = () => hook.result.current.searchGroups[0]?.items;
      await runSearch(hook, { query: 'one', source: 'v2ex', filters });
      await waitForFirstGroup(hook, ['1', '2'], { nextPage: 2 });
      await loadMore(hook, 'v2ex', 2);
      await waitForFirstGroup(hook, ['1', '2'], { timedOut: true });
      const partial = items();
      await loadMore(hook, 'v2ex', 2, true);
      await waitForFirstGroup(hook, ['1', '2', '3'], {});
      expect({ partial, complete: items() }).toEqual({
        partial: [first, fresh],
        complete: [first, reappears ? last : fresh, next]
      });
      expect(requestedPages(searchTopics)).toEqual([1, 2, 2]);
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
