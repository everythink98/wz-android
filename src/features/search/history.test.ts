import { describe, expect, it } from 'vitest';
import {
  MAX_RECENT_SEARCHES,
  MAX_SEARCH_HISTORY_QUERY_LENGTH,
  normalizeSearchHistory,
  sameSearchHistory,
  searchHistoryFromRaw
} from './history';

describe('search history helpers', () => {
  it('loads only clean deduplicated search terms from storage', () => {
    const longQuery = 'x'.repeat(MAX_SEARCH_HISTORY_QUERY_LENGTH + 20);

    expect(searchHistoryFromRaw(JSON.stringify(['  AI  ', '', 'ai', 123, longQuery, 'linux']))).toEqual([
      'AI',
      'x'.repeat(MAX_SEARCH_HISTORY_QUERY_LENGTH),
      'linux'
    ]);
  });

  it('keeps only the most recent search terms', () => {
    const history = Array.from({ length: MAX_RECENT_SEARCHES + 5 }, (_, index) => `query ${index}`);

    expect(normalizeSearchHistory(history)).toHaveLength(MAX_RECENT_SEARCHES);
    expect(normalizeSearchHistory(history).at(-1)).toBe(`query ${MAX_RECENT_SEARCHES - 1}`);
  });

  it('keeps complete characters at the length limit and repairs older truncated entries', () => {
    const prefix = 'x'.repeat(MAX_SEARCH_HISTORY_QUERY_LENGTH - 1);
    const complete = 'y'.repeat(MAX_SEARCH_HISTORY_QUERY_LENGTH - 2) + '🌙';
    const raw = JSON.stringify([prefix + '🌙', prefix + '\uD83C', complete, 'a\uDC00b']);
    const history = searchHistoryFromRaw(raw);
    expect(history).toEqual([prefix, complete, 'ab']);
    expect(() => history.map(encodeURIComponent)).not.toThrow();
  });

  it('treats malformed stored history as empty', () => {
    expect(searchHistoryFromRaw('{bad json')).toEqual([]);
    expect(searchHistoryFromRaw(JSON.stringify({ query: 'AI' }))).toEqual([]);
  });

  it('fills the history limit with nonremoved queries after a late read', () => {
    const stored = Array.from({ length: MAX_RECENT_SEARCHES }, (_, index) => `query ${index}`);
    expect(normalizeSearchHistory(['new query', ...stored], new Set(['query 0']))).toEqual([
      'new query',
      ...stored.slice(1)
    ]);
  });

  it('detects unchanged search history snapshots', () => {
    expect(sameSearchHistory(['AI', 'linux'], ['AI', 'linux'])).toBe(true);
    expect(sameSearchHistory(['AI', 'linux'], ['linux', 'AI'])).toBe(false);
    expect(sameSearchHistory(['AI'], ['ai'])).toBe(false);
  });
});
