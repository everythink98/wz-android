import { expect, vi } from 'vitest';
import { linuxDoListResponse } from './jsonResponse';

type TopicFactory = (id: number) => unknown;

export function orderedFeedFetcher(requestedPages: (string | null)[], respond: (page: number) => Response) {
  return vi.fn(async (input: string) => {
    const url = new URL(input);
    if (!url.searchParams.has('order')) return linuxDoListResponse([]);
    const param = url.searchParams.get('page');
    requestedPages.push(param);
    return respond(Number(param || 0));
  });
}

export function pagedFeedFetcher(requestedPages: (string | null)[], pages: readonly (readonly unknown[])[]) {
  return orderedFeedFetcher(requestedPages, (page) =>
    linuxDoListResponse(pages[page] ?? [], page < pages.length - 1 ? '/latest?order=created&page=' + (page + 1) : null)
  );
}

export function overlappingFeedPages(topic: TopicFactory) {
  const range = (start: number, length = 30) => Array.from({ length }, (_, i) => topic(start + i));
  return [range(1), range(31), range(1), range(16, 15), range(61)];
}

export function loopingFeedFetcher(
  requestedPages: (string | null)[],
  topic: TopicFactory,
  mode: 'advancing-url' | 'wrapping-url'
) {
  const pages = Array.from({ length: 8 }, (_, page) =>
    Array.from({ length: 30 }, (_, offset) => topic(page * 30 + offset + 1))
  );
  return orderedFeedFetcher(requestedPages, (page) => {
    if (page > 13) throw new Error('infinite 8-page loop');
    const nextPage = mode === 'wrapping-url' && page === 7 ? 0 : page + 1;
    return linuxDoListResponse(
      page < 8 ? pages[page]! : [...pages[page % 8]!].reverse(),
      '/latest?order=created&page=' + nextPage
    );
  });
}

export function expectFeedPageIds(items: readonly { id: string }[], firstId: number) {
  expect(items.map((item) => item.id)).toEqual(Array.from({ length: 30 }, (_, index) => String(firstId + index)));
}

export function expectUniqueTopicCount(ids: readonly string[], count: number) {
  expect(ids).toHaveLength(count);
  expect(new Set(ids).size).toBe(count);
}
