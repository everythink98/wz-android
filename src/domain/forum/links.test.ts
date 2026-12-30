import { describe, expect, it } from 'vitest';
import {
  parseForumTopicDestination,
  parseForumTopicLink,
  parseForumUserLink,
  parseTopicOpenLink,
  resolveTopicBodyLink
} from './links';

describe('forum links', () => {
  it('recognizes four-site topic links that should stay inside the app', () => {
    const nodeSeekTopic = parseForumTopicLink(
      'https://www.nodeseek.com/post-123-2#reply',
      'https://www.nodeseek.com/post-99-1'
    );
    expect(nodeSeekTopic).toMatchObject({
      source: 'nodeseek',
      id: '123',
      title: 'NodeSeek 主题',
      url: 'https://www.nodeseek.com/post-123-1'
    });
    expect(nodeSeekTopic).not.toHaveProperty('replyCount');
    for (const path of ['/t/a-topic/456/2#post_8', '/t/456/2#post_8']) {
      expect(parseForumTopicLink(path, 'https://linux.do/t/current/1'), path).toMatchObject({
        source: 'linuxdo',
        id: '456',
        title: 'linux.do 主题',
        url: 'https://linux.do/t/456'
      });
    }
    expect(parseForumTopicLink('https://v2ex.com/t/789#reply1', 'https://www.v2ex.com/t/1')).toMatchObject({
      source: 'v2ex',
      id: '789',
      title: 'V2EX 主题',
      url: 'https://www.v2ex.com/t/789'
    });
    const yaohuoBase = 'https://www.yaohuo.me/bbs-1.html';
    for (const [link, id, categoryId, category] of [
      ['book_re.aspx?id=321&classid=177&reply=1', '321', '177', '妖火茶馆'],
      ['https://www.yaohuo.me/bbs/view.aspx?id=654&classid=213', '654', '213', '悬赏问答'],
      ['/bbs/book_view.aspx?id=655&classid=201', '655', '201', '资源共享']
    ]) {
      expect(parseForumTopicLink(link, yaohuoBase), link).toMatchObject({
        source: 'yaohuo',
        id,
        title: '妖火主题',
        categoryId,
        category,
        url: `https://www.yaohuo.me/bbs-${id}.html`
      });
    }
  });

  it('rejects unsupported app links', () => {
    expect(
      parseTopicOpenLink(`exp+wz-android://open-topic?url=${encodeURIComponent('https://example.com/t/123456')}`)
    ).toBeNull();
    expect(
      parseTopicOpenLink('exp+wz-android://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081')
    ).toBeNull();
  });

  it('keeps NodeSeek member mentions internal when the numeric user id hint is absent', () => {
    const base = 'https://www.nodeseek.com/post-793572-1';
    expect(
      parseForumUserLink('https://www.nodeseek.com/member?t=%E7%94%B5%E5%8A%A8%E9%9D%A2%E5%8C%85', base, [
        {
          author: '电动面包',
          authorId: '32398',
          authorAvatar: 'https://www.nodeseek.com/avatar/32398.png',
          authorUrl: 'https://www.nodeseek.com/space/32398'
        }
      ])
    ).toMatchObject({
      source: 'nodeseek',
      id: '32398',
      username: '电动面包',
      displayName: '电动面包',
      avatar: 'https://www.nodeseek.com/avatar/32398.png',
      url: 'https://www.nodeseek.com/space/32398'
    });
    expect(parseForumUserLink('https://www.nodeseek.com/member?t=jasperwill', base)).toMatchObject({
      source: 'nodeseek',
      username: 'jasperwill',
      displayName: 'jasperwill',
      url: 'https://www.nodeseek.com/member?t=jasperwill'
    });
    for (const [username, candidate] of [
      ['missing', { author: 'jasperwill', authorId: '54270', authorUrl: 'https://www.nodeseek.com/space/54270' }],
      ['broken', { author: 'broken', authorId: 'not-a-uid', authorUrl: 'https://www.nodeseek.com/space/not-a-uid' }]
    ] as const) {
      const url = 'https://www.nodeseek.com/member?t=' + username;
      const user = parseForumUserLink(url, base, [candidate]);
      expect(user).toMatchObject({ source: 'nodeseek', username, url });
      expect(user).not.toHaveProperty('id');
    }
    for (const link of [
      'https://www.nodeseek.com/member?t=',
      'https://www.nodeseek.com/member?q=xy',
      'https://www.nodeseek.com.evil.example/member?t=xy'
    ]) {
      expect(parseForumUserLink(link, base), link).toBeNull();
    }
  });

  it.each([
    [{ authorId: '11' }, { authorId: '22' }],
    [{ authorId: '11', authorUrl: 'https://www.nodeseek.com/space/22' }],
    [{ authorUrl: 'https://example.org/space/22' }]
  ])('keeps a username pending when the numeric identity is ambiguous (USER-01)', (...hints) => {
    const link = 'https://www.nodeseek.com/member?t=alice';
    const user = parseForumUserLink(
      link,
      undefined,
      hints.map((hint) => ({ ...hint, author: 'alice' }))
    );
    expect(user).toMatchObject({ source: 'nodeseek', username: 'alice', url: link });
    expect(user?.id).toBeUndefined();
  });
  it('accepts independent links for one NodeSeek UID (USER-01)', () => {
    const user = parseForumUserLink('https://www.nodeseek.com/member?t=alice', undefined, [
      { author: 'alice', authorId: '11' },
      { author: 'alice', authorUrl: '/space/11' },
      {
        author: 'alice',
        authorUrl: 'https://nodeseek.com/space/11',
        authorAvatar: 'https://www.nodeseek.com/avatar/11.png'
      }
    ]);
    expect(user).toMatchObject({
      source: 'nodeseek',
      username: 'alice',
      id: '11',
      url: 'https://www.nodeseek.com/space/11'
    });
  });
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
  it.each(['/book_re.aspx?id=35&ID=36', '/bbs/book_view.aspx?ID=35&id=35', '/bbs-35.html?ID=36'])(
    'rejects an ambiguous Yaohuo topic before converting it to a canonical link: %s',
    (path) => {
      expect(parseForumTopicDestination('https://www.yaohuo.me' + path)).toBeNull();
    }
  );
  it('omits ambiguous optional Yaohuo reply targets without guessing a board or floor', () => {
    const url = 'https://www.yaohuo.me/book_re.aspx?ID=35&CLASSID=177&classid=8&TOFLOOR=3&tofloor=4';
    const parsed = parseForumTopicDestination(url);
    expect(parsed?.topic.id).toBe('35');
    expect(parsed?.topic.categoryId).toBeUndefined();
    expect(parsed?.location).toBeUndefined();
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
    'https://www.yaohuo.me/bbs-321.html',
    'https://www.yaohuo.me/bbs/book_re.aspx?id=321&page=3'
  ])('does not create a location from an ordinary topic or page link: %s', (href) => {
    const destination = parseForumTopicDestination(href);
    expect(destination?.topic).toMatchObject({ isSummaryPlaceholder: true, createdAt: '' });
    expect(destination?.location).toBeUndefined();
    expect(parseTopicOpenLink('exp+wz-android://open-topic?url=' + encodeURIComponent(href))).toEqual(destination);
  });
  it.each([
    ['https://linux.do/t/topic/456/0x10', '456'],
    ['https://www.yaohuo.me/bbs/book_re.aspx?id=321&tofloor=1e2', '321']
  ])('keeps the topic without guessing a non-decimal floor from %s', (url, id) => {
    const destination = parseForumTopicDestination(url);
    expect(destination?.topic.id).toBe(id);
    expect(destination?.location).toBeUndefined();
  });

  it('drops a non-decimal V2EX page hint without losing the reply anchor', () => {
    expect(parseForumTopicDestination('https://www.v2ex.com/t/789?p=0x10#r_123')?.location).toEqual({
      kind: 'reply',
      target: { commentId: 123 }
    });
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
    expect(parseTopicOpenLink(url)).toMatchObject(expected);
    expect(parseTopicOpenLink(deepLink)).toMatchObject(expected);
  });

  it.each(['#reply12', '#reply0', '#r_0', '#r_1.5', '#r_9007199254740992'])(
    'does not invent a V2EX target from %s',
    (hash) => {
      const destination = parseForumTopicDestination(`https://www.v2ex.com/t/789${hash}`);
      expect(destination).toMatchObject({
        topic: { source: 'v2ex', id: '789' }
      });
      expect(destination?.location).toBeUndefined();
    }
  );

  it('maps known Yaohuo board names in topic links', () => {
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

  it('hardens Yaohuo user links against id=0, conflicting params, and supports /userinfo/<id>', () => {
    for (const [url, id, base] of [
      ['/bbs/userinfo.aspx?touserid=30878', '30878', 'https://www.yaohuo.me/bbs-1540797.html'],
      ['https://www.yaohuo.me/userinfo.aspx?userid=42', '42'],
      ['https://www.yaohuo.me/userinfo/30878', '30878'],
      ['https://yaohuo.me/bbs/userinfo/30878', '30878'],
      ['https://www.yaohuo.me/userinfo?userid=30878', '30878'],
      ['https://yaohuo.me/bbs/userinfo?touserid=30878', '30878'],
      ['https://www.yaohuo.me/bbs/userinfo.aspx?touserid=30878&userid=30878', '30878']
    ] as const) {
      expect(parseForumUserLink(url, base), url).toMatchObject({
        source: 'yaohuo',
        id,
        username: id,
        url: `https://www.yaohuo.me/bbs/userinfo.aspx?touserid=${id}`
      });
    }
    for (const url of [
      'https://www.yaohuo.me/bbs/userinfo.aspx',
      'https://evil.example/bbs/userinfo.aspx?touserid=30878',
      'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=0',
      'https://www.yaohuo.me/userinfo/0',
      'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=1&userid=2',
      'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=1&touserid=2',
      'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=1&userid=0',
      'https://www.yaohuo.me/userinfo/1?touserid=2'
    ]) {
      expect(parseForumUserLink(url), url).toBeNull();
    }
    for (const url of [
      '/userinfo',
      '/userinfo?userid=0',
      '/bbs/userinfo?touserid=1&userid=2',
      '//evil.org/userinfo?userid=1'
    ]) {
      expect(parseForumUserLink(url, 'https://www.yaohuo.me/bbs-1.html')).toBeNull();
    }
  });

  it('normalizes names, encoded paths and relative links for V2EX and linux.do members', () => {
    const v2ex = 'https://www.v2ex.com/t/1222389';
    const linuxdo = 'https://linux.do/t/123456';
    for (const [link, base, source, id, url] of [
      ['https://www.v2ex.com/member/lijianan', v2ex, 'v2ex', 'lijianan', 'https://www.v2ex.com/member/lijianan'],
      ['/member/cc77', v2ex, 'v2ex', 'cc77', 'https://www.v2ex.com/member/cc77'],
      ['/u/alice', linuxdo, 'linuxdo', 'alice', 'https://linux.do/u/alice'],
      [
        'https://www.linux.do/u/%E5%BC%A0%E4%B8%89',
        undefined,
        'linuxdo',
        '张三',
        'https://linux.do/u/%E5%BC%A0%E4%B8%89'
      ]
    ] as const) {
      expect(parseForumUserLink(link, base), link).toMatchObject({ source, id, username: id, displayName: id, url });
    }
    for (const link of [v2ex, 'mailto:test@example.com', 'https://www.v2ex.com/member/%E0%A4%A']) {
      expect(parseForumUserLink(link, v2ex), link).toBeNull();
    }
    expect(parseForumUserLink(linuxdo)).toBeNull();
    expect(parseForumUserLink('https://evil.example/u/alice', linuxdo)).toBeNull();
  });

  it('recognizes Discourse /users and activity sub-routes plus V2EX member topics/replies links', () => {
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
