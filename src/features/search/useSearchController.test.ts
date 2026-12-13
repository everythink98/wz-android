import { describe, expect, it } from 'vitest';
import type { RemoteSearchSourceResult } from './listItems';
import { retainedSearchPage } from './useSearchController';

describe('search pagination', () => {
  it('advances without reading buffered hits in completed page parameters', () => {
    const completed: RemoteSearchSourceResult = {
      kind: 'success',
      group: { source: 'linuxdo', label: 'linux.do', items: [] }
    };
    const continuation = {
      page: 2,
      offset: 15,
      get bufferedPage(): never {
        throw new Error('Unexpected read of an earlier page');
      }
    };
    const cached = { pages: [completed, completed], pageParams: [1, { page: 2, continuation }] };
    expect(retainedSearchPage(cached, 3)).toBeUndefined();
  });

  it('returns the last cached result matching the exact page and cursor, even after reordering', () => {
    const partial: RemoteSearchSourceResult = {
      kind: 'success',
      group: { source: 'v2ex', label: 'V2EX', items: [], timedOut: true }
    };
    const cached = { pages: [partial], pageParams: [{ page: 2, cursor: 'a' }] };
    expect(retainedSearchPage(cached, { cursor: 'a', page: 2 })).toBe(partial.group);
    expect(retainedSearchPage(cached, { cursor: 'b', page: 2 })).toBeUndefined();
    expect(retainedSearchPage(cached, 1)).toBeUndefined();
    const completed: RemoteSearchSourceResult = { kind: 'success', group: { ...partial.group, timedOut: undefined } };
    const restored = { pages: [completed, partial, completed], pageParams: [1, 3, 2] };
    expect(retainedSearchPage(restored, 3)).toBe(partial.group);
    expect(retainedSearchPage({ pages: [partial], pageParams: [] }, 1)).toBeUndefined();
    expect(retainedSearchPage({ pages: [partial], pageParams: [1, 2] }, 2)).toBeUndefined();
    expect(retainedSearchPage({ pages: [partial, completed], pageParams: [1, 2] }, 1)).toBe(partial.group);
    expect(retainedSearchPage({ pages: [partial, completed], pageParams: [1, 1] }, 1)).toBe(completed.group);
  });
});
