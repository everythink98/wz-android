import { describe, expect, it } from 'vitest';
import type { TopicRecord } from '@/domain/reader/readerData';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';
import {
  createLibraryListItems,
  createLibraryPageProjection,
  libraryDataItemKey,
  type LibraryPage
} from './libraryScreenItems';

const day = new Date(2026, 8, 12).getTime();
function visit(id: string, date: number): TopicRecord {
  return { topic: createTestTopic('nodeseek', id, {}), savedAt: new Date(2026, 8, date, 12).toISOString() };
}

describe('library list projection (LIBRARY-01, LIBRARY-03)', () => {
  it('keeps cross-site keys in order for favorites and 100 incremental history pages', () => {
    const project = createLibraryPageProjection();
    const pages: LibraryPage[] = [];
    const favorites: TopicRecord[] = [];
    const expected = ['section:今天'];
    const savedAt = new Date(day).toISOString();
    let reads = 0;
    for (let i = 0; i < 100; i++) {
      const records = Array.from({ length: 50 }, (_, j) => {
        const source = j % 2 ? 'v2ex' : 'nodeseek';
        const id = String(i * 25 + Math.floor(j / 2) + 1);
        expected.push(`${source}:${id}`);
        return { topic: createTestTopic(source, id, {}), savedAt };
      });
      favorites.push(...records);
      pages.push({
        records: new Proxy(records, {
          get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
            return Reflect.get(target, key, receiver);
          }
        })
      });
      const items = project([...pages], day);
      expect(items).toHaveLength(expected.length);
    }
    expect(project(pages, day).map(libraryDataItemKey)).toEqual(expected);
    expect(createLibraryListItems(favorites, new Date(day)).map(libraryDataItemKey)).toEqual(expected);
    // Allow two passes over new rows, but no full regrouping of every preceding page.
    expect(reads).toBeLessThanOrEqual(2 * 5000);
  });

  it('joins a group across pages, then handles reordering, deletion, refresh and midnight without stale rows', () => {
    const today = visit('1', 12);
    const recent = visit('2', 11);
    const recentEnd = visit('3', 6);
    const older = visit('4', 1);
    const first = { records: [today, recent] };
    const second = { records: [recentEnd, older] };
    const project = createLibraryPageProjection();
    const initial = project([first], day);
    const joined = project([first, second], day);
    expect(initial.map(libraryDataItemKey)).toEqual(['section:今天', 'nodeseek:1', 'section:近 7 天', 'nodeseek:2']);
    expect(joined.map(libraryDataItemKey)).toEqual([
      'section:今天',
      'nodeseek:1',
      'section:近 7 天',
      'nodeseek:2',
      'nodeseek:3',
      'section:更早',
      'nodeseek:4'
    ]);
    expect(joined[4]).toMatchObject({ type: 'record', record: recentEnd, first: false });
    const deleted = project([second], day);
    expect(deleted[1]).toMatchObject({ record: recentEnd, first: true });
    expect(deleted.map(libraryDataItemKey)).toEqual(['section:近 7 天', 'nodeseek:3', 'section:更早', 'nodeseek:4']);
    expect(joined[4]?.first).toBe(false);
    const reordered = project([second, first], day);
    expect(reordered.map(libraryDataItemKey)).toEqual([
      'section:今天',
      'nodeseek:1',
      'section:近 7 天',
      'nodeseek:3',
      'nodeseek:2',
      'section:更早',
      'nodeseek:4'
    ]);
    const revisited = visit('3', 12);
    const refresh = { records: [revisited, today, recent, older] };
    const refreshed = project([refresh], day);
    expect(refreshed[1]).toMatchObject({ record: revisited, first: true });
    expect(refreshed[2]).toMatchObject({ record: today, first: false });
    const tomorrow = project([refresh], new Date(2026, 8, 13).getTime());
    expect(tomorrow.map(libraryDataItemKey)).toEqual([
      'section:近 7 天',
      'nodeseek:3',
      'nodeseek:1',
      'nodeseek:2',
      'section:更早',
      'nodeseek:4'
    ]);
    expect(project([], day)).toEqual([]);
  });
});
