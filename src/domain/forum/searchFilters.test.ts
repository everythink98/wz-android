import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SEARCH_FILTERS,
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

describe('Android search site filters', () => {
  it('defaults every sortable source to newest topics', () => {
    expect(DEFAULT_SEARCH_FILTERS.v2ex.sort).toBe('time');
    expect(DEFAULT_SEARCH_FILTERS.linuxdo.order).toBe('latest');
    expect(DEFAULT_SEARCH_FILTERS.nodeseek.sort).toBe('postTime');
    expect(DEFAULT_SEARCH_FILTERS.yaohuo).toEqual({ source: 'yaohuo', category: '0' });
  });

  it('summarizes default and selected site filters for the compact entry', () => {
    expect(searchFilterSummary('linuxdo', DEFAULT_SEARCH_FILTERS.linuxdo, categories)).toBe('默认');
    expect(
      searchFilterSummary(
        'linuxdo',
        {
          ...DEFAULT_SEARCH_FILTERS.linuxdo,
          scope: 'title',
          category: '4',
          tags: ['人工智能'],
          username: 'alice',
          timeRange: 'week',
          order: 'relevance'
        },
        categories
      )
    ).toBe('标题 · 开发调优 · 人工智能 · alice · 7天 · 相关');
    expect(
      searchFilterSummary(
        'nodeseek',
        {
          source: 'nodeseek',
          category: 'daily',
          sort: 'replyTime'
        },
        categories
      )
    ).toBe('日常 · 新评论');
    expect(searchFilterSummary('yaohuo', { source: 'yaohuo', category: '177' }, categories)).toBe('妖火茶馆');
  });

  it('builds a real Discourse search query for linux.do filters', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T10:00:00+08:00'));
    try {
      expect(
        buildDiscourseSearchQuery(
          'AI',
          {
            ...DEFAULT_SEARCH_FILTERS.linuxdo,
            scope: 'title',
            category: '4',
            tags: ['人工智能'],
            username: 'alice',
            timeRange: 'week',
            order: 'latest'
          },
          categories
        )
      ).toBe('AI in:title category:4 tags:人工智能 @alice after:2026-06-04 order:latest');
    } finally {
      vi.useRealTimers();
    }
  });

  it('builds linux.do advanced filters from selected values', () => {
    expect(
      buildDiscourseSearchQuery(
        'AI',
        {
          source: 'linuxdo',
          scope: 'title',
          category: '4',
          tags: ['人工智能', '快问快答'],
          tagMatch: 'all',
          username: 'alice',
          visited: ['seen', 'bookmarks', 'likes', 'posted', 'created'],
          status: 'solved',
          timeRange: 'all',
          dateRelation: 'before',
          date: '2026-07-01',
          minPosts: 2,
          maxPosts: 20,
          minViews: 100,
          maxViews: 1000,
          expertResponse: true,
          order: 'latest'
        },
        categories
      )
    ).toBe(
      'AI in:title category:4 tags:人工智能+快问快答 in:seen in:bookmarks in:likes in:posted in:created status:solved @alice before:2026-07-01 min_posts:2 max_posts:20 min_views:100 max_views:1000 with:category_expert_response order:latest'
    );
  });

  it('uses comma for any-tag matching and lets an exact date override the quick range', () => {
    expect(
      buildDiscourseSearchQuery(
        'AI',
        {
          ...DEFAULT_SEARCH_FILTERS.linuxdo,
          tags: ['人工智能', '快问快答'],
          tagMatch: 'any',
          timeRange: 'week',
          dateRelation: 'after',
          date: '2026-07-01',
          order: 'relevance'
        },
        categories
      )
    ).toBe('AI tags:人工智能,快问快答 after:2026-07-01');
  });

  it.each(['open', 'closed', 'public', 'archived', 'noreplies', 'single_user', 'solved', 'unsolved'] as const)(
    'builds the linux.do %s status token',
    (status) => {
      expect(
        buildDiscourseSearchQuery('AI', { ...DEFAULT_SEARCH_FILTERS.linuxdo, status, order: 'relevance' }, categories)
      ).toBe(`AI status:${status}`);
    }
  );

  it('rejects invalid linux.do dates and numeric ranges before applying', () => {
    expect(
      discourseSearchFilterError({
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        date: '2026-02-30'
      })
    ).toEqual({ field: 'date', message: '请选择有效日期' });
    expect(
      discourseSearchFilterError({
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        minPosts: 20,
        maxPosts: 2
      })
    ).toEqual({ field: 'maxPosts', message: '帖子数最小值不能大于最大值' });
    expect(
      discourseSearchFilterError({
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        minViews: 100,
        maxViews: 1000
      })
    ).toBeNull();
    expect(
      discourseSearchFilterError({
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        minViews: -1
      })
    ).toEqual({ field: 'minViews', message: '帖子数和浏览量必须是非负整数' });
    expect(
      discourseSearchFilterError({
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        maxPosts: 1.5
      })
    ).toEqual({ field: 'maxPosts', message: '帖子数和浏览量必须是非负整数' });
    expect(
      discourseSearchFilterError({
        ...DEFAULT_SEARCH_FILTERS.linuxdo,
        minViews: 1000,
        maxViews: 100
      })
    ).toEqual({ field: 'maxViews', message: '浏览量最小值不能大于最大值' });
  });

  it('builds the standard Discourse advanced filters confirmed by the linux.do search UI', () => {
    expect(
      buildDiscourseSearchQuery(
        '寺内',
        {
          ...DEFAULT_SEARCH_FILTERS.linuxdo,
          scope: 'title',
          category: '9',
          tags: ['公告', '反馈'],
          tagMatch: 'all',
          visited: ['seen', 'bookmarks'],
          status: 'solved',
          username: 'alice',
          dateRelation: 'before',
          date: '2026-07-01',
          minPosts: 1,
          maxPosts: 20,
          minViews: 10,
          maxViews: 200,
          order: 'latest'
        },
        categories
      )
    ).toBe(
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
