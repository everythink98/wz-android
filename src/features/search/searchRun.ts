import { hashKey, skipToken } from '@tanstack/react-query';
import type { FeedSource, Source } from '@/domain/forum/models';
import { sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { DEFAULT_SEARCH_FILTERS, snapshotSearchFilter, type SearchFilterState } from '@/domain/forum/searchFilters';
import type { SearchSort } from '@/domain/forum/feed';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { FirstPageInfiniteQueryOptions } from '@/platform/query/useFirstPageInfiniteQuery';
import { shareV2exSearchPages, nextSearchPageParam, type SearchPage, type SearchPageParam } from '@/forum/searchPages';

export type SearchRunOptions = {
  filters: SearchFilterState;
  query: string;
  source: FeedSource;
};

// Submit just what this source will receive. Aggregate previews always use the site's defaults.
export function siteSearch(source: Source, query: string, filters: SearchFilterState) {
  const filter = snapshotSearchFilter(filters[source]);
  const sort: SearchSort = filter.source === 'v2ex' ? filter.sort : 'relevance';
  return { source, query, filter, sort };
}

type SiteSearch = ReturnType<typeof siteSearch>;
export type SubmittedSearch = { source: 'all'; query: string } | SiteSearch;

export function searchSubmission({ source, query, filters }: SearchRunOptions): SubmittedSearch {
  return source === 'all' ? { source, query } : siteSearch(source, query, filters);
}

export function sameSearch(left: SubmittedSearch | null, right: SubmittedSearch) {
  return !!left && hashKey([left]) === hashKey([right]);
}

export function searchRequest(plan: ForumReadPlan, input: SiteSearch, lane: 'preview' | 'pages' = 'pages') {
  if (plan.source !== input.source || plan.operation !== 'search') throw new Error('搜索来源与读取计划不匹配');
  const queryKey = forumQueryKeys.search(plan, { ...input, lane });
  return { input, plan, lane, queryKey };
}
export type SearchRequest = ReturnType<typeof searchRequest>;
type ReadSearchPage = (request: SearchRequest, param: SearchPageParam, signal: AbortSignal) => Promise<SearchPage>;

export function canPromotePreview(preview: SearchRequest, pages: SearchRequest) {
  return (
    preview.lane === 'preview' &&
    pages.lane === 'pages' &&
    preview.plan.state === 'ready' &&
    sameReadAccess(preview.plan, pages.plan) &&
    sameSearch(preview.input, pages.input)
  );
}

export function searchPreview(plan: ForumReadPlan, query: string, read: ReadSearchPage) {
  const request = searchRequest(plan, siteSearch(plan.source, query, DEFAULT_SEARCH_FILTERS), 'preview');
  return {
    request,
    options: { queryKey: request.queryKey, queryFn: ({ signal }: { signal: AbortSignal }) => read(request, 1, signal) }
  };
}

const idleSearchKey = ['forum', 'all', 'search', 'idle'] as const;

export function searchPagesQuery(request: SearchRequest | null, read: ReadSearchPage) {
  return {
    queryKey: request?.queryKey ?? idleSearchKey,
    ...(request?.plan.source === 'v2ex' ? { structuralSharing: shareV2exSearchPages } : {}),
    initialPageParam: 1 as SearchPageParam,
    queryFn: request ? ({ pageParam, signal }) => read(request, pageParam, signal) : skipToken,
    getNextPageParam: (last, _pages, param) => nextSearchPageParam(last, param)
  } satisfies Omit<FirstPageInfiniteQueryOptions<SearchPage, SearchPageParam>, 'enabled'>;
}
