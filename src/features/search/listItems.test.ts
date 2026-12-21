import { describe, expect, it } from 'vitest';
import { buildSearchListItems, searchGroupEmptyText } from './listItems';
import { nextSearchPage, type SearchGroup } from '@/platform/query/searchPages';
import type { Topic } from '@/domain/forum/models';

function topic(id: string, source: Topic['source'], category = '默认'): Topic {
  return {
    source,
    id,
    title: `topic ${id}`,
    author: 'user',
    category,
    categoryId: category.toLowerCase(),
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
  it('keeps an undisplayed cached page reachable and rejects a repeated page', () => {
    expect(nextSearchPage({ hasMore: true, nextPage: 3 }, 2)).toBe(3);
    expect(nextSearchPage({ hasMore: true, nextPage: 2 }, 2)).toBeUndefined();
    expect(nextSearchPage({ hasMore: false, nextPage: 3 }, 2)).toBeUndefined();
  });

  it.each([1, -1, 2.5, Infinity])('rejects an invalid forward search page %s', (page) => {
    expect(nextSearchPage({ hasMore: true, nextPage: page }, 2)).toBeUndefined();
  });

  it('uses a two-topic non-paginating preview for the all-source overview', () => {
    const groups = (
      [
        ['v2ex', 'V2EX', 'v'],
        ['linuxdo', 'linux.do', 'l'],
        ['nodeseek', 'NodeSeek', 'n'],
        ['yaohuo', '妖火', 'y']
      ] as const
    ).map(([source, label, prefix]) => ({
      source,
      label,
      items: [1, 2, 3].map((n) => topic(prefix + n, source)),
      hasMore: true,
      nextPage: 2
    }));

    const items = buildSearchListItems({ groups, mode: 'overview' });

    expect(items.filter((item) => item.type === 'groupHeader').map((item) => item.group.source)).toEqual([
      'v2ex',
      'linuxdo',
      'nodeseek',
      'yaohuo'
    ]);
    expect(items.filter((item) => item.type === 'topic').map((item) => item.topic.id)).toEqual([
      'v1',
      'v2',
      'l1',
      'l2',
      'n1',
      'n2',
      'y1',
      'y2'
    ]);
    expect(items.some((item) => item.type === 'groupLoadMore')).toBe(false);
    expect(items[0]).toMatchObject({ type: 'groupHeader', meta: '已载入 3 条' });
  });

  it.each([
    [
      'next page',
      { items: [topic('1', 'linuxdo'), topic('2', 'linuxdo')], hasMore: true, nextPage: 2 },
      ['topic', 'topic', 'groupLoadMore']
    ],
    [
      'refresh',
      { items: [topic('1', 'linuxdo')], loading: true, hasMore: true, nextPage: 2 },
      ['topic', 'groupLoading']
    ]
  ] as const)('shows the full source without a header during %s', (_, group, types) => {
    const items = buildSearchListItems({
      groups: [{ source: 'linuxdo', label: 'linux.do', ...group, items: [...group.items] }],
      mode: 'source'
    });
    expect(items.map((item) => item.type)).toEqual(types);
  });

  const notice = { kind: 'login-required', message: '未登录搜索，结果可能不完整。', tone: 'warning' } as const;
  const node: SearchGroup = { source: 'nodeseek', label: 'NodeSeek', items: [] };
  const verify = 'NodeSeek 要求额外操作';
  const login = '妖火需要登录后使用此功能。';
  it.each([
    {
      name: 'login notice',
      group: { ...node, authNotice: notice },
      body: ['groupAuthNotice', 'groupEmpty'],
      meta: '已载入 0 条'
    },
    {
      name: 'pending identity',
      group: {
        ...node,
        settled: false,
        authNotice: {
          kind: 'verification-required',
          message: 'NodeSeek 登录状态待确认，已暂停新请求和写入。',
          tone: 'warning'
        }
      },
      body: ['groupAuthNotice'],
      meta: '等待账号状态'
    },
    {
      name: 'pending request',
      group: { source: 'v2ex', label: 'V2EX', items: [], settled: false, loading: true },
      body: ['groupLoading'],
      meta: '搜索中'
    },
    {
      name: 'neutral login',
      group: { ...node, authNotice: { kind: 'logged-in', message: '已登录搜索。', tone: 'neutral' } },
      body: ['groupEmpty'],
      meta: '已载入 0 条'
    },
    {
      name: 'login error with the same notice',
      group: {
        source: 'yaohuo',
        label: '妖火',
        items: [],
        authNotice: { kind: 'login-required', message: login, tone: 'warning' },
        error: login,
        errorKind: 'login-required'
      },
      body: ['groupAuthNotice'],
      meta: '需登录'
    },
    {
      name: 'login notice and a separate error',
      group: { ...node, authNotice: notice, error: '请求超时，请稍后重试' },
      body: ['groupAuthNotice', 'groupError'],
      meta: '请求失败'
    },
    {
      name: 'verification error with the same notice',
      group: {
        ...node,
        authNotice: { kind: 'verification-required', message: verify, tone: 'warning' },
        error: verify,
        errorKind: 'verification-required'
      },
      body: ['groupAuthNotice'],
      meta: '需验证'
    }
  ] satisfies { name: string; group: SearchGroup; body: string[]; meta: string }[])(
    'shows the expected header and rows for $name',
    ({ group, body, meta }) => {
      const items = buildSearchListItems({ groups: [group], mode: 'overview' });
      expect(items.map((item) => item.type)).toEqual(['groupHeader', ...body]);
      expect(items[0]).toMatchObject({ type: 'groupHeader', meta });
      if (body.includes('groupAuthNotice')) expect(items[1]).toMatchObject({ group: { authNotice: group.authNotice } });
      if (body.includes('groupEmpty')) expect(searchGroupEmptyText(group)).toBe('NodeSeek 没有匹配结果');
    }
  );

  it('treats an external search as a settled action instead of an empty result', () => {
    const url = 'https://www.google.com/search?q=site%3Alinux.do+codex';
    const groups: SearchGroup[] = [
      { source: 'linuxdo', label: 'linux.do', items: [], externalSearchUrl: url, settled: true }
    ];
    expect(buildSearchListItems({ groups, mode: 'overview' })).toMatchObject([{ type: 'externalSearch', url }]);
  });

  it.each([
    ['第 2 页请求失败', 2, ['topic', 'groupError']],
    ['首屏请求失败', null, ['groupError']]
  ] as const)('retains topics only on a pagination error (%s)', (error, nextPage, types) => {
    const groups: SearchGroup[] = [
      { source: 'v2ex', label: 'V2EX', items: [topic('1', 'v2ex')], error, hasMore: nextPage !== null, nextPage }
    ];
    const items = buildSearchListItems({ groups, mode: 'source' });
    expect(items.map((item) => item.type)).toEqual(types);
    if (nextPage) expect(items[0]).toMatchObject({ type: 'topic', topic: { id: '1' } });
  });
});
