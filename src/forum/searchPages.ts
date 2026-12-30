import { hashKey, replaceEqualDeep, type InfiniteData } from '@tanstack/react-query';
import type { LinuxDoSearchContinuation, SearchTopic, Topic } from '@/domain/forum/models';
import type { createTopicPageProjection, SearchSort } from '@/domain/forum/feed';
import { sortTopicsByCreatedAt } from '@/domain/forum/html';
import { mapChanged } from '@/domain/forum/mapChanged';
import { nextPagePosition } from '@/domain/forum/pagination';
import { removeTopic } from '@/domain/forum/feed';
import type { FilteredSearchResponse } from '@/domain/forum/searchFilters';

export type SearchPage = Omit<FilteredSearchResponse, 'errors'> & {
  earlierHits?: { items: SearchTopic[]; sort: SearchSort };
};
export type SearchPageParam = number | { page: number; continuation?: LinuxDoSearchContinuation; cursor?: string };
export type SearchPages = InfiniteData<SearchPage, SearchPageParam> & {
  unfinished?: { param: SearchPageParam; items: SearchTopic[] }[];
};

export function searchPageNumber(param: SearchPageParam) {
  return typeof param === 'number' ? param : param.page;
}

export function nextSearchPageParam(result: SearchPage, previous: SearchPageParam): SearchPageParam | undefined {
  if (result.timedOut) return previous;
  const page = nextPagePosition(result, { page: searchPageNumber(previous) })?.page;
  return page !== undefined && (result.continuation || result.nextCursor)
    ? { page, continuation: result.continuation, cursor: result.nextCursor ?? undefined }
    : page;
}

function sameSearchPage(left: SearchPageParam, right: SearchPageParam) {
  if (left === right) return true;
  // Unrelated cursors can carry an entire buffered page. Compare their numbers before hashing.
  if (left != null && right != null && searchPageNumber(left) !== searchPageNumber(right)) return false;
  return hashKey([left]) === hashKey([right]);
}

export function retainedSearchHits(data: SearchPages | undefined, param: SearchPageParam) {
  if (!data) return;
  const index = data.pageParams.findLastIndex((previous) => sameSearchPage(previous, param));
  return index >= 0
    ? timedOutHits(data.pages[index])
    : data.unfinished?.find((page) => sameSearchPage(page.param, param))?.items;
}

export function timedOutHits(page: SearchPage | undefined) {
  if (page?.timedOut) return mergeTimedOutHits([page], page.items);
}

function mergeTimedOutHits(pages: SearchPage[], current: SearchTopic[]) {
  const retained = pages.find((page) => page.earlierHits)?.earlierHits;
  if (!retained) return current;
  // Current matches keep their server order. A retained ID needs only one position.
  const seen = new Set(current.map((item) => item.id));
  const origin = new Map<string, number>();
  const absent: SearchTopic[] = [];
  for (const [index, page] of pages.entries()) {
    for (const item of page.earlierHits?.items ?? []) {
      if (seen.has(item.id) || page.excludedIds?.includes(item.id)) continue;
      seen.add(item.id);
      absent.push(item);
      origin.set(item.id, index);
    }
    for (const item of page.items) {
      if (!origin.has(item.id)) origin.set(item.id, index);
    }
  }
  if (!absent.length) return current;
  if (retained.sort !== 'time') return [...current, ...absent];
  const missing = sortTopicsByCreatedAt(absent);
  // Keep the server's relative order. Break timestamp ties by page, then by first appearance.
  const items: SearchTopic[] = [];
  let next = 0;
  for (const item of current) {
    while (next < missing.length) {
      const earlier = missing[next];
      const delta = Date.parse(earlier.createdAt) - Date.parse(item.createdAt);
      if (!(delta > 0 || (delta === 0 && origin.get(earlier.id)! <= origin.get(item.id)!))) break;
      items.push(missing[next++]);
    }
    items.push(item);
  }
  return items.concat(missing.slice(next));
}

// Page numbers describe placement, not freshness. A restarted query can observe
// a newer copy on page one before it reaches an unfinished later page again.
function mapHits(data: SearchPages, change: (items: SearchTopic[]) => SearchTopic[]) {
  const update = <T extends { items: SearchTopic[] }>(page: T): T => {
    const items = change(page.items);
    return items === page.items ? page : { ...page, items };
  };
  const pages = mapChanged(data.pages, (page) => {
    const current = update(page);
    if (!page.earlierHits) return current;
    const earlierHits = update(page.earlierHits);
    return earlierHits === page.earlierHits ? current : { ...current, earlierHits };
  });
  const unfinished = data.unfinished && mapChanged(data.unfinished, update);
  return pages === data.pages && unfinished === data.unfinished
    ? data
    : { ...data, pages, ...(unfinished ? { unfinished } : {}) };
}

function updateSearchHits(data: SearchPages, incoming: SearchPage) {
  if (!incoming.items.length && !incoming.excludedIds?.length) return data;
  const latest = new Map(incoming.items.map((item) => [item.id, item]));
  const excluded = new Set(incoming.excludedIds);
  const keep = (item: SearchTopic) => !excluded.has(item.id) || latest.has(item.id);
  return mapHits(data, (items) => {
    if (items === incoming.items) return items;
    const matches = excluded.size && !items.every(keep) ? items.filter(keep) : items;
    return mapChanged(matches, (item) => latest.get(item.id) ?? item);
  });
}

export function removeSearchHit(target: Pick<Topic, 'source' | 'id'>) {
  return {
    preview(page: SearchPage) {
      const items = removeTopic(page.items, target);
      return items === page.items ? page : { ...page, items };
    },
    pages: (data: SearchPages) => mapHits(data, (items) => removeTopic(items, target))
  };
}

export function shareV2exSearchPages(previous: unknown, next: unknown) {
  const cached = previous as SearchPages | undefined;
  let data = next as SearchPages;
  const last = data.pages.length - 1;
  if (last > 0 && data.pages[last - 1]?.timedOut && sameSearchPage(data.pageParams[last - 1], data.pageParams[last])) {
    // The response already contains the retained matches. Replace the partial page before observers see it.
    data = {
      pages: [...data.pages.slice(0, last - 1), data.pages[last]],
      pageParams: data.pageParams.slice(0, last)
    };
  }
  // A first-page reload replaces the visible chain. Keep unfinished later pages with this query
  // until their exact cursor is reached again, or the new chain ends.
  const tail = data.pages.at(-1);
  if (cached && (tail?.timedOut || tail?.hasMore)) {
    const lastPage = searchPageNumber(data.pageParams.at(-1)!);
    const unfinished = (cached.unfinished ?? []).filter(({ param }) => searchPageNumber(param) > lastPage);
    const items = timedOutHits(cached.pages.at(-1));
    const param = cached.pageParams.at(-1);
    if (items && param !== undefined && searchPageNumber(param) > lastPage) unfinished.push({ param, items });
    if (unfinished.length) data = { ...data, unfinished };
  }
  return replaceEqualDeep(previous, tail ? updateSearchHits(data, tail) : data);
}

export function mergeSearchPages(pages: SearchPage[], project: ReturnType<typeof createTopicPageProjection>) {
  const last = pages.at(-1);
  if (!last) return;
  const current = pages.length === 1 ? last.items : project(pages.map((page) => page.items));
  return { ...last, items: mergeTimedOutHits(pages, current) };
}
