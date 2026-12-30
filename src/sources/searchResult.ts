import type { SearchResponse } from '@/domain/forum/models';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';

// Check the original rows before local filters can legitimately remove every match.
export function parsedSearchPage(
  parserVariant: NonNullable<DiagnosticFields['parserVariant']>,
  candidateCount: number,
  page: Pick<SearchResponse, 'items' | 'timedOut' | 'noMatches'> & { nextPage: number | null },
  failure = '无法解析搜索结果，请重试'
): SearchResponse {
  const validCount = page.items.length;
  if (candidateCount && !validCount) throw Object.assign(new Error(failure), { reason: 'parse_empty' });
  return annotateSourceDiagnosticSummary(
    { ...page, hasMore: page.nextPage !== null },
    {
      parserVariant,
      candidateCount,
      validCount,
      isExpectedEmpty: !candidateCount && !page.timedOut,
      hasDegradation: page.timedOut
    }
  );
}
