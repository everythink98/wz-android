import { describe, expect, it } from 'vitest';
import {
  parseForumTopicDestination,
  parseForumTopicLink,
  parseForumUserLink,
  parseTopicOpenLink,
  resolveTopicBodyLink
} from './links';

describe('forum links', () => {
  it('does not take a NodeSeek UID from a matching author in another forum (NAV-02, USER-01)', () => {
    const href = 'https://www.nodeseek.com/member?t=alice';
    const topic = { ...parseForumTopicLink('https://linux.do/t/42')!, author: 'alice', authorId: '123' };
    const destination = resolveTopicBodyLink(href, topic, null);
    expect(destination).toMatchObject({ kind: 'user', user: { source: 'nodeseek', username: 'alice' } });
    if (destination?.kind !== 'user') throw Error('expected a user');
    expect(destination.user.id).toBeUndefined();
    expect(resolveTopicBodyLink(href, { ...topic, source: 'nodeseek' }, null)).toMatchObject({
      kind: 'user',
      user: { id: '123' }
    });
  });
  it('locates numeric Discourse slugs and case-insensitive Yaohuo reply routes', () => {
    expect(parseForumTopicDestination('https://linux.do/t/2026/987654/12')).toMatchObject({
      topic: { id: '987654' },
      location: { kind: 'reply', target: { floor: 12 } }
    });
    expect(parseForumTopicDestination('https://www.yaohuo.me/book_re.aspx?ID=35&CLASSID=177&TOFLOOR=3')).toMatchObject({
      topic: { id: '35', categoryId: '177' },
      location: { kind: 'reply', target: { floor: 3 } }
    });
  });
  it.each(['https://linux.do/t/456/1', 'https://linux.do/t/topic/456/1', '/t/topic/456/1'])(
    'preserves an explicit opening destination for %s',
    (href) => {
      expect(parseForumTopicDestination(href, 'https://linux.do/t/42')).toMatchObject({
        topic: { source: 'linuxdo', id: '456' },
        location: { kind: 'opening' }
      });
    }
  );

  it.each([
    'https://linux.do/t/456',
    'https://linux.do/t/topic/456',
    'https://www.nodeseek.com/post-123-16',
    'https://www.nodeseek.com/post-123-1#0',
    'https://www.v2ex.com/t/789?p=2',
    'https://www.v2ex.com/t/789#reply12',
    'https://www.yaohuo.me/bbs-321.html',
    'https://www.yaohuo.me/bbs/book_re.aspx?id=321&page=3'
  ])('does not create a location from an ordinary topic or page link: %s', (href) => {
    expect(parseForumTopicDestination(href)?.topic).toMatchObject({ isSummaryPlaceholder: true, createdAt: '' });
    expect(parseForumTopicDestination(href)?.location).toBeUndefined();
  });
  it('keeps the exact Yaohuo full-reply floor from the original link', () => {
    expect(
      parseForumTopicDestination(
        'https://www.yaohuo.me/bbs/book_re.aspx?classid=177&id=1560939&tofloor=90&fromuserid=1000'
      )?.location
    ).toEqual({ kind: 'reply', target: { floor: 90 } });
    for (const floor of ['0', '1.5']) {
      const url = 'https://www.yaohuo.me/bbs/book_re.aspx?id=1&tofloor=' + floor;
      expect(parseForumTopicDestination(url)?.location).toBeUndefined();
    }
    expect(parseForumTopicDestination('https://www.yaohuo.me/bbs-1.html?tofloor=90')?.location).toBeUndefined();
    expect(parseForumTopicDestination('https://evil.example/bbs/book_re.aspx?id=1&tofloor=90')).toBeNull();
  });

  it.each([
    [
      'NodeSeek',
      'https://www.nodeseek.com/post-123-16#155',
      { source: 'nodeseek', id: '123' },
      { floor: 155, pageHint: 16 }
    ],
    ['linux.do', 'https://linux.do/t/topic/456/90', { source: 'linuxdo', id: '456' }, { floor: 90 }],
    [
      'V2EX with page',
      'https://www.v2ex.com/t/789?p=2#r_12345',
      { source: 'v2ex', id: '789' },
      { commentId: 12345, pageHint: 2 }
    ],
    ['V2EX', 'https://www.v2ex.com/t/789#r_12345', { source: 'v2ex', id: '789' }, { commentId: 12345 }],
    [
      '妖火',
      'https://www.yaohuo.me/bbs/book_re.aspx?id=321&classid=177&tofloor=90',
      { source: 'yaohuo', id: '321' },
      { floor: 90 }
    ]
  ] as const)('preserves the %s reply anchor in native and internal links', (_site, url, topic, target) => {
    const deepLink = 'exp+wz-android://open-topic?url=' + encodeURIComponent(url);
    const expected = { topic, location: { kind: 'reply', target } };
    expect(parseForumTopicDestination(url)).toMatchObject(expected);
    expect(parseTopicOpenLink(deepLink)).toEqual(parseTopicOpenLink(url));
    expect(parseTopicOpenLink(deepLink)).toMatchObject(expected);
  });

  it.each(['#reply12', '#reply0', '#r_0', '#r_1.5', '#r_9007199254740992'])(
    'does not invent a V2EX target from %s',
    (hash) => {
      expect(parseForumTopicDestination(`https://www.v2ex.com/t/789${hash}`)).toMatchObject({
        topic: { source: 'v2ex', id: '789' }
      });
      expect(parseForumTopicDestination(`https://www.v2ex.com/t/789${hash}`)?.location).toBeUndefined();
    }
  );

  it('maps all 12 live Yaohuo browse board names in topic links (#16)', () => {
    const liveBoards = [
      ['177', '妖火茶馆'],
      ['213', '悬赏问答'],
      ['201', '资源共享'],
      ['197', '综合技术'],
      ['204', '活动线报'],
      ['203', '免流讨论'],
      ['240', '贴图视频'],
      ['299', '拼团互助'],
      ['221', '站内活动'],
      ['198', '投诉建议'],
      ['199', '站务处理'],
      ['288', '网站公告']
    ] as const;
    for (const [id, name] of liveBoards) {
      expect(parseForumTopicLink(`https://www.yaohuo.me/bbs/book_view.aspx?id=42&classid=${id}`)).toMatchObject({
        source: 'yaohuo',
        id: '42',
        categoryId: id,
        category: name
      });
    }
  });

  it('hardens Yaohuo user links against id=0, conflicting params, and supports /userinfo/<id> (#28)', () => {
    for (const url of ['https://www.yaohuo.me/userinfo/30878', 'https://yaohuo.me/bbs/userinfo/30878']) {
      expect(parseForumUserLink(url)).toMatchObject({
        source: 'yaohuo',
        id: '30878',
        url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=30878'
      });
    }
    expect(parseForumUserLink('https://www.yaohuo.me/bbs/userinfo.aspx?touserid=30878&userid=30878')).toMatchObject({
      source: 'yaohuo',
      id: '30878'
    });
    expect(parseForumUserLink('https://www.yaohuo.me/bbs/userinfo.aspx?touserid=0')).toBeNull();
    expect(parseForumUserLink('https://www.yaohuo.me/userinfo/0')).toBeNull();
    expect(parseForumUserLink('https://www.yaohuo.me/bbs/userinfo.aspx?touserid=1&userid=2')).toBeNull();
    expect(parseForumUserLink('https://www.yaohuo.me/bbs/userinfo.aspx?touserid=1&touserid=2')).toBeNull();
    expect(parseForumUserLink('https://www.yaohuo.me/bbs/userinfo.aspx?touserid=1&userid=0')).toBeNull();
    expect(parseForumUserLink('https://www.yaohuo.me/userinfo/1?touserid=2')).toBeNull();
  });

  it('recognizes Discourse /users and activity sub-routes plus V2EX member topics/replies links (P3-VX-4)', () => {
    for (const path of [
      'users/alice',
      'users/alice/summary',
      'u/alice/activity/topics',
      'users/alice/activity/replies'
    ]) {
      expect(parseForumUserLink(`https://linux.do/${path}`)).toMatchObject({
        source: 'linuxdo',
        id: 'alice',
        url: 'https://linux.do/u/alice'
      });
    }
    expect(parseForumUserLink('https://linux.do/users/alice/preferences')).toBeNull();
    for (const activity of ['topics', 'replies']) {
      expect(parseForumUserLink(`https://www.v2ex.com/member/danbai/${activity}`)).toMatchObject({
        source: 'v2ex',
        id: 'danbai',
        url: 'https://www.v2ex.com/member/danbai'
      });
    }
    expect(parseForumUserLink('https://www.v2ex.com/member/danbai/unknown')).toBeNull();
  });
});
