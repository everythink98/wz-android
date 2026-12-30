import { describe, expect, it } from 'vitest';
import { buildSearchListItems, type SearchGroup } from './listItems';
import type { Topic } from '@/domain/forum/models';

function topic(id: string, source: Topic['source']): Topic {
  return {
    source,
    id,
    title: `topic ${id}`,
    author: 'user',
    url: `https://example.com/${id}`,
    createdAt: '2026-05-27T00:00:00.000Z',
    replyCount: 0
  };
}

describe('Android search list items', () => {
  it('keeps repeated first-page cards in order with distinct keys stable through append', () => {
    const first = topic('1', 'linuxdo');
    const second = topic('2', 'linuxdo');
    const group: SearchGroup = { source: 'linuxdo', label: 'linux.do', items: [first, first, second] };
    const rows = (items: Topic[]) =>
      buildSearchListItems({ groups: [{ ...group, items }], mode: 'source' }).filter((item) => item.type === 'topic');
    const initial = rows(group.items);
    expect(initial.map((item) => item.topic.id)).toEqual(['1', '1', '2']);
    expect(new Set(initial.map((item) => item.key)).size).toBe(3);
    expect(
      rows([...group.items, topic('3', 'linuxdo')])
        .slice(0, 3)
        .map((item) => item.key)
    ).toEqual(initial.map((item) => item.key));
  });
});
