import type { Category, LinuxDoSearchContinuation, Source } from '@/domain/forum/models';
import { pagePosition } from '@/domain/forum/pagination';
import {
  filterSearchResponseItems,
  parseSearchExpression,
  type FilteredSearchResponse,
  type SearchRequestFilter
} from '@/domain/forum/searchFilters';
import type { SearchSort } from '@/domain/forum/feed';
import {
  annotateSourceDiagnosticSummary,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import type { ReadRequest, SiteReadAccess } from './readSession';
import { searchLinuxDo } from '@/sources/linuxdo/search';
import { searchNodeSeek } from '@/sources/nodeseek/reader';
import { searchV2ex } from '@/sources/v2ex/search';
import { searchYaohuoDirect } from '@/sources/yaohuo/reader';

export type TopicSearchRequest = ReadRequest & {
  source: Source;
  query: string;
  limit?: number;
  page?: number;
  continuation?: LinuxDoSearchContinuation;
  cursor?: string;
  categories?: Category[];
  sort?: SearchSort;
  filter?: SearchRequestFilter;
};

type SearchInput = TopicSearchRequest & SiteReadAccess & { siteScope?: string };

function request(input: SearchInput, query: string) {
  const { source, filter, fetcher, signal, timeoutMs, limit, page, cursor } = input;
  const request = { limit, page, cursor, signal, timeoutMs };
  switch (source) {
    case 'nodeseek':
      return searchNodeSeek(query, {
        ...request,
        fetcher,
        filter: filter?.source === source ? filter : undefined,
        authenticated: input.nodeSeekAuthenticated,
        nodeSeekUserAgent: input.nodeSeekUserAgent
      });
    case 'linuxdo':
      return searchLinuxDo(query, {
        ...request,
        fetcher,
        continuation: input.continuation,
        linuxDoAccess: input.discourseAuth
      });
    case 'v2ex':
      return searchV2ex(query, {
        ...request,
        fetcher,
        sort: input.sort,
        filter: filter?.source === source ? filter : undefined
      });
    case 'yaohuo':
      return searchYaohuoDirect({
        ...request,
        query,
        category: filter?.source === source ? filter.category : undefined,
        categories: input.categories,
        scope: input.siteScope,
        yaohuoFetcher: fetcher
      });
  }
}

export async function searchTopics(input: SearchInput): Promise<FilteredSearchResponse> {
  if (!pagePosition(input.page ?? 1)) return { items: [], errors: {}, hasMore: false, nextPage: null };
  const expression = parseSearchExpression(
    input.query,
    input.source === 'linuxdo' && input.filter?.source === 'linuxdo' ? input.filter : undefined
  );
  if (!expression.adapterQuery) throw Object.assign(new Error('请输入至少一个搜索关键词'), { reason: 'invalid-query' });
  const raw = await request(input, expression.adapterQuery);
  const { items, missingTitleCount, excludedIds } = filterSearchResponseItems(raw.items, input.filter, expression);
  if (items.length === raw.items.length) return raw;
  const original = sourceDiagnosticSummary(raw);
  return annotateSourceDiagnosticSummary(
    { ...raw, items, ...(input.source === 'v2ex' && excludedIds.length ? { excludedIds } : {}) },
    {
      parserVariant: 'aggregate-search',
      ...original,
      candidateCount: original?.candidateCount ?? raw.items.length,
      validCount: items.length,
      isExpectedEmpty: !items.length && raw.items.length > missingTitleCount,
      droppedCount: (original?.droppedCount ?? 0) + missingTitleCount,
      missingTitleCount: (original?.missingTitleCount ?? 0) + missingTitleCount,
      filteredCount: (original?.filteredCount ?? 0) + raw.items.length - items.length - missingTitleCount,
      hasDegradation: !!original?.hasDegradation || missingTitleCount > 0
    }
  );
}
