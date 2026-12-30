import { describe, expect, it } from 'vitest';
import { retainedSearchHits } from '@/forum/searchPages';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

describe('search pagination', () => {
  it('returns the cached result matching the exact page and cursor, even after reordering', () => {
    const partial = { items: [createTestTopic('v2ex', '1', {})], timedOut: true as const };
    const cached = { pages: [partial], pageParams: [{ page: 2, cursor: 'a' }] };
    expect(retainedSearchHits(cached, { cursor: 'a', page: 2 })).toEqual(partial.items);
    expect(retainedSearchHits(cached, { cursor: 'b', page: 2 })).toBeUndefined();
    expect(retainedSearchHits(cached, { page: 1 })).toBeUndefined();
    const completed = { items: [] };
    const restored = { pages: [completed, partial, completed], pageParams: [{ page: 1 }, { page: 3 }, { page: 2 }] };
    expect(retainedSearchHits(restored, { page: 3 })).toEqual(partial.items);
  });
});
