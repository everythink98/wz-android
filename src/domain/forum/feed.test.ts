import { forumTopicUrl } from './links';
import { describe, expect, it } from 'vitest';
import { balanceTopicsBySource, mergeTopics, TopicMerge, createTopicPageProjection } from './feed';
import type { Topic } from './models';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

describe('Android feed logic helpers', () => {
  const topic: Topic = createTestTopic('nodeseek', '1', {
    title: 'Hello VPS',
    url: forumTopicUrl('nodeseek', '1'),
    createdAt: '2026-05-20T00:00:00.000Z',
    replyCount: 1
  });

  it.each([false, true])(
    'recomputes a replaced page without mutating earlier topic projections (search=%s)',
    (retain) => {
      const project = createTopicPageProjection(retain);
      const first = [topic, { ...topic, title: 'second match' }];
      const second = [
        { ...topic, source: 'v2ex' as const, url: forumTopicUrl('v2ex', '1') },
        { ...topic, id: 'changed', url: 'https://example.com/2' }
      ];
      const original = project([first]);
      const extended = project([first, second]);
      expect(extended).toEqual(new TopicMerge(retain ? first : [], [first, second]).items);
      expect(original.map((item) => item.title)).toEqual(retain ? ['Hello VPS', 'second match'] : ['Hello VPS']);
      expect(original).toEqual(retain ? first : [topic]);
      expect(project([second, first])).toEqual([...second, topic]);
      expect(project([])).toEqual([]);
    }
  );

  it('round-robins uneven buckets in first-source order without changing input', () => {
    const items: Topic[] = [topic, { ...topic, id: '2' }, { ...topic, source: 'v2ex', id: '3' }, { ...topic, id: '4' }];
    expect(balanceTopicsBySource(items).map(({ id }) => id)).toEqual(['1', '3', '2', '4']);
    expect(items.map(({ id }) => id)).toEqual(['1', '2', '3', '4']);
    expect(balanceTopicsBySource([])).toEqual([]);
  });

  const permission = { type: 'permission', label: '需权限', detail: 'This topic is private.' } as const;
  const generic = { type: 'level', label: '需等级' } as const;
  const level2 = { ...generic, detail: 'Lv2' };
  const level5 = { ...generic, detail: 'Lv5' };
  it.each([
    ['missing permission', undefined, permission, permission],
    ['stale numeric level', level2, level5, level5],
    ['less specific level', level5, generic, level5]
  ] as const)('merges duplicate topics with %s', (_case, current, incoming, expected) => {
    const first = current ? { ...topic, accessRequirement: { ...current } } : topic;
    const merged = mergeTopics([first], [{ ...topic, accessRequirement: { ...incoming } }]);
    expect(merged).toHaveLength(1);
    expect(merged[0].accessRequirement).toEqual(expected);
  });

  it('keeps site identities separate and preserves existing labels when access changes', () => {
    const incoming = (['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const).map((source) => ({
      ...topic,
      source,
      url: forumTopicUrl(source, topic.id, 'https://example.com/shared')
    }));
    const tagged = { ...incoming[0]!, duplicateSources: ['V2EX'] };
    const merged = mergeTopics([tagged], [...incoming, { ...topic, accessRequirement: level5 }]);
    expect(new Set(incoming.map(({ url }) => url)).size).toBe(4);
    expect(merged).toEqual([{ ...tagged, accessRequirement: level5 }, ...incoming.slice(1)]);
  });
});
