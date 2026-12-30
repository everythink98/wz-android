import { describe, expect, it } from 'vitest';
import { DEFAULT_SEARCH_FILTERS } from '@/domain/forum/searchFilters';
import type { ForumReadPlan } from '@/domain/forum/readPlan';
import { canPromotePreview, sameSearch, searchRequest, searchSubmission, siteSearch } from './searchRun';

describe('submitted search model', () => {
  it('keeps submitted filters independent from later drafts', () => {
    const filters = {
      ...DEFAULT_SEARCH_FILTERS,
      linuxdo: { ...DEFAULT_SEARCH_FILTERS.linuxdo, tags: ['人工智能'], visited: ['seen' as const] }
    };
    const submitted = siteSearch('linuxdo', 'example', filters);
    filters.linuxdo.tags.push('快问快答');
    filters.linuxdo.visited.length = 0;
    expect(submitted.filter).toMatchObject({ tags: ['人工智能'], visited: ['seen'] });
  });

  it('refreshes the same request only when the filters actually sent match', () => {
    const base = { query: 'android', filters: DEFAULT_SEARCH_FILTERS };
    const changed = { ...base, filters: { ...base.filters, linuxdo: { ...base.filters.linuxdo, tags: ['手机'] } } };
    for (const source of ['all', 'v2ex', 'linuxdo'] as const) {
      expect(sameSearch(searchSubmission({ ...base, source }), searchSubmission({ ...changed, source }))).toBe(
        source !== 'linuxdo'
      );
    }
  });

  it('requires matching request, access and session before reusing a preview', () => {
    const input = siteSearch('linuxdo', 'android', DEFAULT_SEARCH_FILTERS);
    const plan: ForumReadPlan = {
      source: 'linuxdo',
      operation: 'search',
      state: 'ready',
      lane: 'authenticated',
      sessionEpoch: 3,
      transport: 'managed-session',
      cacheScope: 'opaque'
    };
    const preview = searchRequest(plan, input, 'preview');
    const pages = searchRequest(plan, input);
    expect(canPromotePreview(preview, pages)).toBe(true);
    expect(pages.queryKey[3]).toMatchObject({ sessionEpoch: 3, readPlanScope: 'opaque' });
    expect(canPromotePreview(preview, searchRequest(plan, { ...input, query: 'other' }))).toBe(false);
    const next = searchRequest({ ...plan, sessionEpoch: 4 }, input);
    expect(next.queryKey[3].sessionEpoch).toBe(4);
    expect(canPromotePreview(preview, next)).toBe(false);
    const publicPlan = { ...plan, lane: 'public', transport: 'none', cacheScope: 'public:omit' } as const;
    expect(canPromotePreview(preview, searchRequest(publicPlan, input))).toBe(false);
    const blocked: ForumReadPlan = {
      source: plan.source,
      operation: plan.operation,
      sessionEpoch: plan.sessionEpoch,
      state: 'blocked',
      reason: 'identity-pending',
      cacheScope: 'blocked:identity-pending'
    };
    expect(canPromotePreview(preview, searchRequest(blocked, input))).toBe(false);
    expect(
      canPromotePreview(
        searchRequest(publicPlan, input, 'preview'),
        searchRequest({ ...publicPlan, sessionEpoch: 4 }, input)
      )
    ).toBe(false);
  });
});
