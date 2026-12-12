import { searchNodeSeek } from '@/sources/nodeseek/reader';
import { searchV2ex } from '@/sources/v2ex/search';
import { searchYaohuoDirect } from '@/sources/yaohuo/reader';
import { searchLinuxDo } from '@/sources/linuxdo/search';
import type { LinuxDoReadAuth } from '@/sources/linuxdo/reader';
import { isDiscourseSource } from '@/domain/forum/sourceCatalog';
import type { SearchSort } from '@/domain/forum/feed';
import {
  buildDiscourseSearchQuery,
  filterSearchResponseItems,
  isDiscourseSearchFilter,
  parseSearchExpression,
  type SearchExpression,
  type SourceSearchFilter
} from '@/domain/forum/searchFilters';
import type { Category, LinuxDoSearchContinuation, SearchResponse, Source } from '@/domain/forum/models';
import type { Fetcher } from '@/platform/network/request';
import {
  annotateSourceDiagnosticSummary,
  copySourceDiagnosticSummary,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import { unsupportedSourceRead } from './readAggregation';

function filterSearchItems(
  response: SearchResponse,
  expression: SearchExpression,
  filter?: SourceSearchFilter
): SearchResponse {
  // The server cursor has consumed the whole page. Keep every surviving result.
  const { items, missingTitleCount } = filterSearchResponseItems(response.items, filter, expression);
  if (missingTitleCount && missingTitleCount === response.items.length) {
    throw Object.assign(new Error('搜索结果缺少标题'), { reason: 'parse_empty' });
  }
  const result = { ...response, items };
  const summary = missingTitleCount && sourceDiagnosticSummary(response);
  if (!summary) return copySourceDiagnosticSummary(result, response);
  return annotateSourceDiagnosticSummary(result, {
    ...summary,
    validCount: summary.validCount - missingTitleCount,
    missingTitleCount: (summary.missingTitleCount ?? 0) + missingTitleCount
  });
}

export async function searchTopics({
  source,
  query,
  limit = source === 'yaohuo' ? 30 : 20,
  page = 1,
  continuation,
  cursor,
  yaohuoScope,
  categories = [],
  fetcher,
  nodeSeekAuthenticated,
  nodeSeekUserAgent,
  discourseAuth,
  sort = 'relevance',
  filter,
  signal,
  timeoutMs
}: {
  source: Source;
  query: string;
  limit?: number;
  page?: number;
  continuation?: LinuxDoSearchContinuation;
  cursor?: string;
  yaohuoScope?: string;
  categories?: Category[];
  fetcher?: Fetcher;
  nodeSeekAuthenticated?: boolean;
  nodeSeekUserAgent?: string;
  discourseAuth?: LinuxDoReadAuth;
  sort?: SearchSort;
  filter?: SourceSearchFilter;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SearchResponse> {
  const expression = parseSearchExpression(query);
  const { adapterQuery } = expression;
  if (source === 'yaohuo') {
    const response = await searchYaohuoDirect({
      query: adapterQuery,
      page,
      cursor,
      scope: yaohuoScope,
      categories,
      limit,
      category: filter?.source === 'yaohuo' ? filter.category : undefined,
      yaohuoFetcher: fetcher,
      signal,
      timeoutMs
    });
    return filterSearchItems(response, expression);
  }
  const activeFilter = filter?.source === source ? filter : undefined;
  let response: SearchResponse;
  if (isDiscourseSource(source)) {
    const searchQuery =
      activeFilter && isDiscourseSearchFilter(activeFilter)
        ? buildDiscourseSearchQuery(adapterQuery, activeFilter, categories)
        : adapterQuery;
    response = await searchLinuxDo(searchQuery, {
      linuxDoAccess: discourseAuth,
      fetcher,
      limit,
      page,
      continuation,
      signal,
      timeoutMs
    });
  } else {
    const options = {
      authenticated: nodeSeekAuthenticated,
      limit,
      page,
      fetcher,
      nodeSeekUserAgent,
      signal,
      timeoutMs
    };
    if (source === 'nodeseek') {
      response = await searchNodeSeek(adapterQuery, {
        ...options,
        filter: activeFilter?.source === 'nodeseek' ? activeFilter : undefined
      });
    } else if (source === 'v2ex') {
      const v2exFilter = activeFilter?.source === 'v2ex' ? activeFilter : undefined;
      response = await searchV2ex(adapterQuery, {
        ...options,
        sort: v2exFilter ? v2exFilter.sort : sort,
        filter: v2exFilter
      });
    } else return unsupportedSourceRead(source);
  }
  return filterSearchItems(response, expression, activeFilter);
}
