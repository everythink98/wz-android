import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SEARCH_FILTERS,
  type DiscourseSearchFilter,
  buildDiscourseSearchQuery,
  discourseSearchFilterError,
  filterSearchResponseItems,
  parseSearchExpression,
  searchFilterSummary
} from './searchFilters';
import type { Category, SearchTopic } from './models';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

const topic: SearchTopic = createTestTopic('linuxdo', '1', {
  title: 'Hello VPS',
  author: '山月',
  authorId: 'reader_one',
  url: 'https://example.com/1',
  createdAt: '2026-05-20T00:00:00.000Z'
});

const categories: Category[] = [
  { source: 'linuxdo', id: '4', name: '开发调优', slug: 'dev' },
  { source: 'linuxdo', id: '9', name: '闲聊', slug: 'chat' },
  { source: 'nodeseek', id: 'daily', name: '日常' },
  { source: 'yaohuo', id: '177', name: '妖火茶馆' }
];

const titleSearch = {
  ...DEFAULT_SEARCH_FILTERS.linuxdo,
  scope: 'title' as const,
  category: '4',
  tags: ['人工智能'],
  username: 'alice',
  timeRange: 'week' as const
};

describe('Android search site filters', () => {
  it('defaults every sortable source to newest topics', () => {
    expect(DEFAULT_SEARCH_FILTERS.v2ex.sort).toBe('time');
    expect(DEFAULT_SEARCH_FILTERS.linuxdo.order).toBe('latest');
    expect(DEFAULT_SEARCH_FILTERS.nodeseek.sort).toBe('postTime');
    expect(DEFAULT_SEARCH_FILTERS.yaohuo).toEqual({ source: 'yaohuo', category: '0' });
  });

  it('summarizes default and selected site filters for the compact entry', () => {
    expect(searchFilterSummary('linuxdo', DEFAULT_SEARCH_FILTERS.linuxdo, categories)).toBe('默认');
    expect(searchFilterSummary('linuxdo', { ...titleSearch, order: 'relevance' }, categories)).toBe(
      '标题 · 开发调优 · 人工智能 · alice · 7天 · 相关'
    );
    const replies = { source: 'nodeseek', category: 'daily', sort: 'replyTime' } as const;
    expect(searchFilterSummary('nodeseek', replies, categories)).toBe('日常 · 新评论');
    expect(searchFilterSummary('yaohuo', { source: 'yaohuo', category: '177' }, categories)).toBe('妖火茶馆');
  });

  it('builds a real Discourse search query for linux.do filters', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T10:00:00+08:00'));
    try {
      expect(buildDiscourseSearchQuery('AI', { ...titleSearch, order: 'latest' }, categories)).toBe(
        'AI in:title category:4 tags:人工智能 @alice after:2026-06-04 order:latest'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  const advanced = {
    scope: 'title',
    tagMatch: 'all',
    username: 'alice',
    status: 'solved',
    dateRelation: 'before',
    date: '2026-07-01',
    maxPosts: 20,
    order: 'latest'
  } as const;

  it('builds linux.do advanced filters from selected values', () => {
    const filters: DiscourseSearchFilter = {
      ...advanced,
      source: 'linuxdo',
      category: '4',
      tags: ['人工智能', '快问快答'],
      visited: ['seen', 'bookmarks', 'likes', 'posted', 'created'],
      timeRange: 'all',
      minPosts: 2,
      minViews: 100,
      maxViews: 1000,
      expertResponse: true
    };
    expect(buildDiscourseSearchQuery('AI', filters, categories)).toBe(
      'AI in:title category:4 tags:人工智能+快问快答 in:seen in:bookmarks in:likes in:posted in:created status:solved @alice before:2026-07-01 min_posts:2 max_posts:20 min_views:100 max_views:1000 with:category_expert_response order:latest'
    );
  });

  it('uses comma for any-tag matching and lets an exact date override the quick range', () => {
    const filters: DiscourseSearchFilter = {
      ...DEFAULT_SEARCH_FILTERS.linuxdo,
      tags: ['人工智能', '快问快答'],
      tagMatch: 'any',
      timeRange: 'week',
      dateRelation: 'after',
      date: '2026-07-01',
      order: 'relevance'
    };
    expect(buildDiscourseSearchQuery('AI', filters, categories)).toBe('AI tags:人工智能,快问快答 after:2026-07-01');
  });

  it.each(['open', 'closed', 'public', 'archived', 'noreplies', 'single_user', 'solved', 'unsolved'] as const)(
    'builds the linux.do %s status token',
    (status) => {
      expect(
        buildDiscourseSearchQuery('AI', { ...DEFAULT_SEARCH_FILTERS.linuxdo, status, order: 'relevance' }, categories)
      ).toBe(`AI status:${status}`);
    }
  );

  it.each([
    [{ date: '2026-02-30' }, 'date', '请选择有效日期'],
    [{ minPosts: 20, maxPosts: 2 }, 'maxPosts', '帖子数最小值不能大于最大值'],
    [{ minViews: -1 }, 'minViews', '帖子数和浏览量必须是非负整数'],
    [{ maxPosts: 1.5 }, 'maxPosts', '帖子数和浏览量必须是非负整数'],
    [{ minViews: 1000, maxViews: 100 }, 'maxViews', '浏览量最小值不能大于最大值']
  ] as const)('rejects invalid linux.do filters %j before applying', (values, field, message) => {
    expect(discourseSearchFilterError({ ...DEFAULT_SEARCH_FILTERS.linuxdo, ...values })).toEqual({ field, message });
  });
  it('accepts a valid view range', () => {
    expect(discourseSearchFilterError({ ...DEFAULT_SEARCH_FILTERS.linuxdo, minViews: 100, maxViews: 1000 })).toBeNull();
  });

  it('builds the standard Discourse advanced filters confirmed by the linux.do search UI', () => {
    const filters: DiscourseSearchFilter = {
      ...DEFAULT_SEARCH_FILTERS.linuxdo,
      ...advanced,
      category: '9',
      tags: ['公告', '反馈'],
      visited: ['seen', 'bookmarks'],
      minPosts: 1,
      minViews: 10,
      maxViews: 200
    };
    expect(buildDiscourseSearchQuery('寺内', filters, categories)).toBe(
      '寺内 in:title category:9 tags:公告+反馈 in:seen in:bookmarks status:solved @alice before:2026-07-01 min_posts:1 max_posts:20 min_views:10 max_views:200 order:latest'
    );
  });

  it('keeps both the linux.do nickname and account searchable for local exclusion terms', () => {
    const items = [topic, { ...topic, source: 'nodeseek' as const }];
    expect(filterSearchResponseItems(items, undefined, parseSearchExpression('VPS -山月')).items).toEqual([]);
    expect(filterSearchResponseItems(items, undefined, parseSearchExpression('VPS -READER_ONE')).items).toEqual(
      items.slice(1)
    );
  });

  it('keeps child-category results returned by a linux.do parent-category search', () => {
    const items = [
      { ...topic, title: '父分类主题', categoryId: '4' },
      { ...topic, title: '子分类主题', categoryId: '15' }
    ];

    expect(
      filterSearchResponseItems(
        items,
        { ...DEFAULT_SEARCH_FILTERS.linuxdo, category: '4' },
        parseSearchExpression('主题')
      ).items
    ).toEqual(items);
  });

  it('preserves Discourse title search phrases and inline filters', () => {
    const items = [
      { ...topic, title: 'red fox today' },
      { ...topic, title: 'different topic' }
    ];
    const filter = { ...DEFAULT_SEARCH_FILTERS.linuxdo, scope: 'title' as const };
    for (const query of ['red fox', '"red fox"', '"red fox" before:2026-01-01']) {
      expect(filterSearchResponseItems(items, filter, parseSearchExpression(query)).items).toEqual(items.slice(0, 1));
    }
  });
});
