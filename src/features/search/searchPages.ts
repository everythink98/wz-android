import { hashKey, replaceEqualDeep, type InfiniteData } from '@tanstack/react-query';
import type { LinuxDoSearchContinuation } from '@/domain/forum/models';
import type { createTopicPageProjection, SearchSort } from '@/domain/forum/feed';
import { sortTopicsByCreatedAt } from '@/domain/forum/html';
import { nextSearchPage, type RemoteSearchSourceResult, type SearchGroup } from './listItems';

export type SearchPage = RemoteSearchSourceResult & {
  earlierHits?: { items: SearchGroup['items']; sort: SearchSort };
};
export type SearchPageParam = number | { page: number; continuation?: LinuxDoSearchContinuation; cursor?: string };
export type SearchPages = InfiniteData<SearchPage, SearchPageParam> & {
  unfinished?: { param: SearchPageParam; group: SearchGroup }[];
};

export function searchPageNumber(param: SearchPageParam) {
  return typeof param === 'number' ? param : param.page;
}

export function nextSearchPageParam(group: SearchGroup, previous: SearchPageParam): SearchPageParam | undefined {
  if (group.timedOut) return previous;
  const page = nextSearchPage(group, searchPageNumber(previous));
  return page !== undefined && (group.continuation || group.nextCursor)
    ? { page, continuation: group.continuation, cursor: group.nextCursor ?? undefined }
    : page;
}

function sameSearchPage(left: SearchPageParam, right: SearchPageParam) {
  if (left === right) return true;
  // Unrelated cursors can carry an entire buffered page. Compare their numbers before hashing.
  if (left != null && right != null && searchPageNumber(left) !== searchPageNumber(right)) return false;
  return hashKey([left]) === hashKey([right]);
}

export function retainedSearchPage(data: SearchPages | undefined, param: SearchPageParam) {
  const index = data?.pageParams.findLastIndex((previous) => sameSearchPage(previous, param)) ?? -1;
  return index >= 0
    ? searchPageGroup(data?.pages[index])
    : data?.unfinished?.find((page) => sameSearchPage(page.param, param))?.group;
}

export function searchPageGroup(page: SearchPage | undefined) {
  if (!page?.earlierHits) return page?.group;
  return { ...page.group, items: mergeTimedOutHits([page], page.group.items) };
}

function mergeTimedOutHits(pages: SearchPage[], current: SearchGroup['items']) {
  const retained = pages.find((page) => page.earlierHits)?.earlierHits;
  if (!retained) return current;
  // Current matches keep their server order. A retained ID needs only one position.
  const seen = new Set(current.map((item) => item.id));
  const origin = new Map<string, number>();
  const absent: SearchGroup['items'] = [];
  for (const [index, page] of pages.entries()) {
    for (const item of page.earlierHits?.items ?? []) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      absent.push(item);
      origin.set(item.id, index);
    }
    for (const item of page.group.items) {
      if (!origin.has(item.id)) origin.set(item.id, index);
    }
  }
  if (!absent.length) return current;
  if (retained.sort !== 'time') return [...current, ...absent];
  const missing = sortTopicsByCreatedAt(absent);
  // Keep the server's relative order. Break timestamp ties by page, then by first appearance.
  const items: SearchGroup['items'] = [];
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
function updateSearchHits(data: SearchPages, incoming: SearchGroup) {
  if (incoming.source !== 'v2ex' || !incoming.items.length) return data;
  const latest = new Map(incoming.items.map((item) => [item.id, item]));
  const update = <T extends Pick<SearchGroup, 'items'>>(group: T) => ({
    ...group,
    items: group.items.map((item) => latest.get(item.id) ?? item)
  });
  return {
    ...data,
    pages: data.pages.map((page) => ({
      ...page,
      group: page.group === incoming ? incoming : update(page.group),
      ...(page.earlierHits ? { earlierHits: update(page.earlierHits) } : {})
    })),
    ...(data.unfinished
      ? { unfinished: data.unfinished.map(({ param, group }) => ({ param, group: update(group) })) }
      : {})
  };
}

export function shareSearchPages(previous: unknown, next: unknown) {
  const cached = previous as SearchPages | undefined;
  let data = next as SearchPages;
  const last = data.pages.length - 1;
  if (
    last > 0 &&
    data.pages[last - 1]?.group.timedOut &&
    sameSearchPage(data.pageParams[last - 1], data.pageParams[last])
  ) {
    // The response already contains the retained matches. Replace the partial page before observers see it.
    data = {
      pages: [...data.pages.slice(0, last - 1), data.pages[last]],
      pageParams: data.pageParams.slice(0, last)
    };
  }
  // A first-page reload replaces the visible chain. Keep unfinished later pages with this query
  // until their exact cursor is reached again, or the new chain ends.
  const tail = data.pages.at(-1)?.group;
  if (cached && (tail?.timedOut || tail?.hasMore)) {
    const lastPage = searchPageNumber(data.pageParams.at(-1)!);
    const unfinished = (cached.unfinished ?? []).filter(({ param }) => searchPageNumber(param) > lastPage);
    const lastCached = searchPageGroup(cached.pages.at(-1));
    const param = cached.pageParams.at(-1);
    if (lastCached?.timedOut && param !== undefined && searchPageNumber(param) > lastPage)
      unfinished.push({ param, group: lastCached });
    if (unfinished.length) data = { ...data, unfinished };
  }
  return replaceEqualDeep(previous, tail ? updateSearchHits(data, tail) : data);
}

export function mergeSearchPages(
  pages: SearchPage[],
  project: ReturnType<typeof createTopicPageProjection>
): SearchGroup | null {
  if (!pages.length) return null;
  const current = project(pages.map(({ group }) => group.items));
  const items = mergeTimedOutHits(pages, current);
  let authNotice: SearchGroup['authNotice'];
  for (const { group } of pages) authNotice = group.authNotice || authNotice;
  return { ...pages.at(-1)!.group, items, authNotice };
}
