import { jsonResponse } from '../helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';

const { emptySecureStore } = await vi.hoisted(() => import('../helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);

import { getLinuxDoFeed, getLinuxDoTopic } from '@/sources/linuxdo/reader';
import { getNodeSeekFeed, getNodeSeekTopic } from '@/sources/nodeseek/reader';
import { getV2exFeed, getV2exTopic } from '@/sources/v2ex/reader';
import {
  accessRequirementFromObject,
  accessRequirementFromNoticeText,
  accessRequirementFromPlainText,
  accessRequirementFromText
} from '@/domain/forum/accessRequirements';
import { parseYaohuoListHtml, parseYaohuoTopicHtml } from '../helpers/yaohuoHtml';
import { forumAccessRequirementText } from '@/domain/forum/presentation';
import { encodeNodeSeekPayload, encodeNodeSeekPostData, nodeSeekComment } from '../helpers/nodeSeekPayload';

function htmlFetcher(body: string, status = 200) {
  return vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'text/html' } }));
}

const level = { type: 'level', label: '需等级' };
const permission = { type: 'permission', label: '需权限' };
const login = { type: 'login', label: '需登录' };

function insideTopic(postId: number, title: string, username: string) {
  return {
    postId,
    title,
    op: { name: username, userId: 13510 },
    category: { key: 'inside', name: '内版' },
    time: { createdDate: '2026-06-04T06:58:05Z' }
  };
}

describe('Android local access requirement detection', () => {
  it('preserves literal level markers in plain notices and escaped HTML', () => {
    const expected = { ...level, detail: '需要等级 <Lv2> 才能查看' };
    expect(accessRequirementFromNoticeText('需要等级 <Lv2> 才能查看')).toEqual(expected);
    expect(accessRequirementFromText('<p>需要等级 &lt;Lv2&gt; 才能查看</p>')).toEqual(expected);
  });
  it('matches already decoded DOM text without reinterpreting literal markup or entities', () => {
    expect(accessRequirementFromPlainText('<script>权限不足</script>')).toEqual({
      ...permission,
      detail: '<script>权限不足</script>'
    });
    expect(accessRequirementFromPlainText('&#26435;&#38480;&#19981;&#36275;')).toBeUndefined();
    expect(accessRequirementFromPlainText('请先\n登录')).toEqual({ ...login, detail: '请先 登录' });
    expect(accessRequirementFromPlainText('需要 trust level 2 才可查看')).toEqual({
      ...level,
      detail: '需要 trust level 2 才可查看'
    });
    expect(accessRequirementFromText('<script>权限不足</script>')).toBeUndefined();
    expect(accessRequirementFromText('&#26435;&#38480;&#19981;&#36275;')).toEqual({
      ...permission,
      detail: '权限不足'
    });
  });

  it('does not treat ordinary linux.do notification level fields as access requirements', () => {
    expect(
      accessRequirementFromObject({
        id: 1,
        name: '公开分类',
        notification_level: 1
      })
    ).toBeUndefined();
  });

  it('keeps explicit access requirement text detection', () => {
    expect(accessRequirementFromText('需要 trust level 2 才可查看')).toMatchObject(level);
    expect(forumAccessRequirementText(accessRequirementFromText('Requires level 5 to view'))).toBe('需 Lv5');
    expect(accessRequirementFromText('查看本帖需要Lv2，您的权限不足')).toMatchObject({
      ...level,
      detail: '查看本帖需要Lv2，您的权限不足'
    });
    expect(forumAccessRequirementText(accessRequirementFromText('请先登录，查看本帖需要Lv5'))).toBe('需 Lv5');
    expect(forumAccessRequirementText(accessRequirementFromText('该内容需要 6 级后查看'))).toBe('需 Lv6');
    for (const notice of [
      'This topic is private.',
      '当前用户组不可查看该主题',
      '暂无权限查看此内容',
      '本帖已经被用户设为私有，您没有阅读权限',
      '无权限查看此内容',
      '权限不够，无法查看此内容'
    ]) {
      expect(accessRequirementFromText(notice), notice).toMatchObject(permission);
    }
    expect(accessRequirementFromText('登录后可见')).toMatchObject(login);
  });

  it('does not treat ordinary text mentioning level viewing as an access requirement', () => {
    expect(accessRequirementFromText('这里讨论等级查看提示怎么写')).toBeUndefined();
    expect(accessRequirementFromText('This article requires a high level of attention.')).toBeUndefined();
  });

  it('keeps the real level in long access requirement text', () => {
    const requirement = accessRequirementFromText(
      `${'普通摘要文字'.repeat(16)} 查看本帖需要等级达到 6 级后查看，您的权限不足`
    );

    expect(requirement).toMatchObject(level);
    expect(forumAccessRequirementText(requirement)).toBe('需 Lv6');
  });

  it('detects explicit access requirement object fields', () => {
    expect(accessRequirementFromObject({ access_requirement: 'login' })).toMatchObject(login);
    const detail = '查看本帖需要Lv5，您的权限不足';
    expect(accessRequirementFromObject({ accessRequirement: { ...permission, detail } })).toEqual({ ...level, detail });
    const level5 = { ...level, detail: 'Lv5' };
    expect(accessRequirementFromObject({ accessRequirement: 'login', requiredLevel: 5 })).toEqual(level5);
    expect(accessRequirementFromObject({ accessRequirement: { ...level5 }, requiredLevel: 2 })).toEqual(level5);
    expect(accessRequirementFromObject({ required_access: 'private' })).toMatchObject(permission);
    expect(accessRequirementFromObject({ read_restricted: true })).toMatchObject(permission);
    expect(accessRequirementFromObject({ required_trust_level: 2 })).toMatchObject(level);
    expect(accessRequirementFromObject({ readLevel: '6' })).toEqual({ ...level, detail: 'Lv6' });
    expect(accessRequirementFromObject({ requiredLevel: 'Lv5' })).toEqual({ ...level, detail: 'Lv5' });
  });

  const publicTopic = {
    id: 123,
    title: '公开可读主题',
    slug: 'public-topic',
    category_id: 12,
    created_at: '2026-05-22T00:00:00.000Z',
    bumped_at: '2026-05-22T01:00:00.000Z',
    posts_count: 2,
    views: 10
  };
  const notifications = { name: '开发调优', notification_level: 1 };
  const level2 = { ...level, detail: 'Lv2' };
  const level4 = { ...level, detail: 'Lv4' };
  it.each([
    { category: notifications, fields: { notification_level: 1 }, expected: undefined },
    {
      category: { name: 'Lv2 分类', required_trust_level: 2 },
      fields: { title: 'linux.do Lv2 主题', slug: 'level-2-topic' },
      expected: level2
    },
    {
      category: { name: 'Lv4 分类', required_trust_level: 4 },
      fields: { title: 'linux.do Lv4 主题', slug: 'level-4-topic' },
      expected: level4
    },
    {
      category: { name: 'Lv4 分类', required_trust_level: 4 },
      fields: { title: 'linux.do 四级主题', slug: 'level-four-topic', read_restricted: true },
      expected: level4
    }
  ])(
    'uses category trust, not notification settings, for linux.do feed item $fields',
    async ({ category, fields, expected }) => {
      const item = { ...publicTopic, ...fields, last_poster_username: 'alice' };
      const fetcher = vi.fn(async () =>
        jsonResponse({ categories: [{ id: 12, ...category }], topic_list: { topics: [item] }, users: [] })
      );
      const feed = await getLinuxDoFeed({ fetcher, limit: 1 });
      expect(feed.items[0]).toMatchObject({ id: '123', title: item.title });
      expect(feed.items[0].accessRequirement).toEqual(expected);
    }
  );

  it.each([
    { topic: { ...publicTopic, notification_level: 1 }, category: notifications, body: '正文', reply: '回复' },
    {
      topic: {
        ...publicTopic,
        id: 2777081,
        title: '受限分类中的可读主题',
        slug: 'readable-restricted-category-topic',
        created_at: '2026-08-19T00:00:00.000Z',
        bumped_at: '2026-08-19T00:01:00.000Z'
      },
      category: { name: '受限分类', read_restricted: true },
      body: '当前账号可读正文',
      reply: '当前账号可读回复'
    }
  ])('keeps a readable linux.do topic readable in $category.name', async ({ topic, category, body, reply }) => {
    const posts = [body, reply].map((text, i) => ({
      id: i + 1,
      post_number: i + 1,
      username: i ? 'bob' : 'alice',
      cooked: `<p>${text}</p>`,
      created_at: topic.created_at.replace('00:00:00', `00:0${i}:00`)
    }));
    const fetcher = vi.fn(async () =>
      jsonResponse({ ...topic, categories: [{ id: 12, ...category }], post_stream: { stream: [1, 2], posts } })
    );
    const result = await getLinuxDoTopic(String(topic.id), { fetcher });
    expect(result).toMatchObject({
      id: String(topic.id),
      title: topic.title,
      mediaReferrer: { documentUrl: `https://linux.do/t/${topic.slug}/${topic.id}` }
    });
    expect(result.contentHtml).toContain(body);
    expect(result.accessRequirement).toBeUndefined();
  });

  it.each([
    [{}, 'You are not permitted to view this topic.', 'permission', '需权限'],
    [{ accessRequirement: 'permission' }, 'Requires level 5 to view', 'level', '需等级']
  ] as const)('uses the most specific linux.do denial from %j and %s', async (fields, detail, type, label) => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ ...fields, errors: [detail] }), {
          status: 403,
          headers: { 'content-type': 'application/json' }
        })
    );
    const topic = await getLinuxDoTopic('123', { fetcher });
    expect(topic).toMatchObject({
      source: 'linuxdo',
      id: '123',
      title: '受限帖子',
      accessRequirement: { type, label, detail },
      contentHtml: detail
    });
  });

  it('does not mark readable NodeSeek body text as an access requirement', async () => {
    const payload = encodeNodeSeekPostData({
      postId: 101,
      title: '登录教程',
      op: { name: 'alice' },
      comments: [
        nodeSeekComment(1, 'alice', '这篇公开内容说明需要登录后才能同步某个外部服务。', {
          createdDate: '2026-05-22T00:00:00.000Z'
        })
      ]
    });
    const fetcher = vi.fn(async () => {
      const response = new Response(`<script>${payload}</script>`, {
        headers: { 'content-type': 'text/html' }
      });
      Object.defineProperty(response, 'url', {
        value: 'https://www.nodeseek.com/post-101-1?from=redirect'
      });
      return response;
    });

    const topic = await getNodeSeekTopic('101', { fetcher });

    expect(topic.contentHtml).toContain('登录');
    expect(topic.mediaReferrer).toEqual({
      documentUrl: 'https://www.nodeseek.com/post-101-1?from=redirect'
    });
    expect(topic.accessRequirement).toBeUndefined();
  });

  it('does not mark readable yaohuo body text as an access requirement', () => {
    const topic = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] 登录教程 (阅1) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx">alice</a></div>
      <div class="bbscontent"><!--listS--><p>公开说明：需要登录后才能使用另一个网站。</p><!--listE--></div>
    `,
      { id: '1', url: 'https://yaohuo.me/bbs-1.html' }
    );

    expect(topic.contentHtml).toContain('登录');
    expect(topic.accessRequirement).toBeUndefined();
  });

  it.each([
    [
      'keeps access requirement text from yaohuo topic details',
      '2',
      '妖火限制主题',
      '<div class="bbscontent"><!--listS--><p>该内容需要等级达到 6 级后查看</p><!--listE--></div>',
      'level',
      '需等级'
    ],
    [
      'keeps yaohuo login requirement text without marking login tutorials',
      '3',
      '妖火登录限制主题',
      '<div class="bbscontent"><!--listS--><p>未登录用户无法查看该内容</p><!--listE--></div>',
      'login',
      '需登录'
    ],
    [
      'keeps yaohuo detail access requirements outside the main content block',
      '4',
      '妖火外层限制主题',
      '<div class="notice">当前用户组不可查看该主题</div>',
      'permission',
      '需权限'
    ]
  ])('%s', (_name, id, title, body, type, label) => {
    const topic = parseYaohuoTopicHtml(
      `
      <div class="content">[标题] ${title} (阅1) [时间] 2026-05-20 10:00</div>
      <div class="subtitle"><a href="/userinfo.aspx">alice</a></div>
      ${body}
    `,
      { id, url: `https://yaohuo.me/bbs-${id}.html` }
    );
    expect(topic.accessRequirement).toMatchObject({ type, label });
  });

  it.each([
    '使用普通账号读取该文件时，系统提示权限不足，请在文件属性中修改所有者。',
    '权限不足时请用管理员身份运行，再查看'
  ])('does not classify a Yaohuo permission troubleshooting article or a quoted reply as a site notice: %s', (body) => {
    const html =
      '<div class="content"><div class="bbscontent"><!--listS--><p>' +
      body +
      '</p><!--listE--></div></div><div class="recontent"><div class="notice">权限不足</div></div>';
    const topic = parseYaohuoTopicHtml(html, { id: '42' });
    expect(topic.contentHtml).toContain(body);
    expect(topic.accessRequirement).toBeUndefined();
  });

  it('keeps access requirement text from compact yaohuo list rows', () => {
    const feed = parseYaohuoListHtml(
      `
      <div class="list">
        <a href="/bbs-1539321.html">妖火限制主题</a>
        <span>需要等级 6 级后查看</span>
      </div>
    `,
      { classId: '201' }
    );

    expect(feed.items[0].accessRequirement).toMatchObject(level);
  });

  it('keeps real yaohuo list levels without using reply or view counts', () => {
    const feed = parseYaohuoListHtml(
      `
      <div class="listdata">
        <a href="/bbs-1539321.html">妖火限制主题</a>
        / alice / <a href="/bbs/book_re.aspx?id=1539321&classid=201">4</a>/阅102
        <span>查看本帖需要等级达到 6 级后查看</span>
      </div>
    `,
      { classId: '201' }
    );

    expect(feed.items[0].replyCount).toBe(4);
    expect(feed.items[0].viewCount).toBe(102);
    expect(feed.items[0].accessRequirement).toMatchObject({ ...level, detail: expect.stringContaining('6 级') });
  });

  it('does not copy one compact yaohuo row access requirement to sibling topics', () => {
    const feed = parseYaohuoListHtml(
      `
      <div class="list">
        <div><a href="/bbs-1539321.html">妖火公开主题</a></div>
        <div><a href="/bbs-1539322.html">妖火限制主题</a><span>需要等级 6 级后查看</span></div>
      </div>
    `,
      { classId: '201' }
    );

    expect(feed.items[0].accessRequirement).toBeUndefined();
    expect(feed.items[1].accessRequirement).toMatchObject(level);
  });

  it('keeps access requirement text from NodeSeek HTML list fallback rows', async () => {
    const fetcher = htmlFetcher(`
      <div>
        <a href="/post-102-1">受限主题</a>
        <span>需要登录后查看</span>
      </div>
    `);

    const feed = await getNodeSeekFeed({ fetcher });

    expect(feed.items[0].accessRequirement).toMatchObject(login);
  });

  it('turns the real private NodeSeek rendered page into restricted topic details', async () => {
    const fetcher = htmlFetcher(
      `
      <section id="nsk-frame">
        <div id="nsk-body" class="nsk-container">
          <div id="nsk-body-left">
            <div>本帖已经被用户设为私有，您没有阅读权限</div>
          </div>
        </div>
      </section>
    `,
      404
    );

    const topic = await getNodeSeekTopic('777282', { fetcher });

    expect(topic).toMatchObject({
      source: 'nodeseek',
      id: '777282',
      title: '受限帖子',
      accessRequirement: { ...permission, detail: '本帖已经被用户设为私有，您没有阅读权限' }
    });
    expect(topic.contentHtml).toContain('本帖已经被用户设为私有');
  });

  it('does not infer NodeSeek view requirements from inside-category HTML list rows', async () => {
    const fetcher = htmlFetcher(`
      <ul class="post-list">
        <li class="post-list-item">
          <a class="post-title" href="/post-7202-1">新版块“内版”，以及试行版规</a>
          <a href="/categories/inside">内版</a>
        </li>
      </ul>
    `);

    const feed = await getNodeSeekFeed({ fetcher, category: 'inside' });

    expect(feed.items[0]).toMatchObject({
      id: '7202',
      categoryId: 'inside',
      category: '内版'
    });
    expect(feed.items[0].accessRequirement).toBeUndefined();
  });

  it.each([
    { level: 2, postId: 760813, title: '求新闻类app分流域名合集', username: '江shan-123' },
    { level: 5, postId: 760814, title: '需要更高等级的帖子', username: 'alice' }
  ])(
    'keeps NodeSeek embedded read level Lv$level on list topics',
    async ({ level: readLevel, postId, title, username }) => {
      const payload = encodeNodeSeekPayload({ topicList: [{ ...insideTopic(postId, title, username), readLevel }] });
      const fetcher = htmlFetcher(`<script>${payload}</script>`);

      const feed = await getNodeSeekFeed({ fetcher });

      expect(feed.items[0]).toMatchObject({
        id: String(postId),
        categoryId: 'inside',
        accessRequirement: { ...level, detail: `Lv${readLevel}` }
      });
    }
  );

  it('keeps real NodeSeek list read levels from row text', async () => {
    const fetcher = htmlFetcher(`
      <ul class="post-list">
        <li class="post-list-item">
          <a class="post-title" href="/post-760815-1">需要六级的帖子</a>
          <a href="/categories/inside">内版</a>
          <span class="info-comments-count">4</span>
          <span class="info-views">102</span>
          <span>查看本帖需要等级达到 6 级后查看，您的权限不足</span>
        </li>
      </ul>
    `);

    const feed = await getNodeSeekFeed({ fetcher });

    expect(feed.items[0]).toMatchObject({
      id: '760815',
      accessRequirement: { ...level, detail: '查看本帖需要等级达到 6 级后查看，您的权限不足' }
    });
  });

  it.each([
    [
      'does not turn NodeSeek category read levels into topic view requirements',
      { allCategory: [{ key: 'inside', cn_text: '内版', readLevel: 2 }] }
    ],
    ['does not infer NodeSeek view requirements from inside-category embedded topics', {}]
  ] as const)('%s', async (_name, categories) => {
    const payload = encodeNodeSeekPayload({
      ...categories,
      topicList: [insideTopic(760813, '求新闻类app分流域名合集', '江shan-123')]
    });
    const fetcher = htmlFetcher(`<script>${payload}</script>`);
    const feed = await getNodeSeekFeed({ fetcher, category: 'inside' });
    expect(feed.items[0]).toMatchObject({ id: '760813', categoryId: 'inside', category: '内版' });
    expect(feed.items[0].accessRequirement).toBeUndefined();
  });

  it('keeps access requirement text from V2EX HTML list rows', async () => {
    const fetcher = htmlFetcher(`
      <div class="cell">
        <a class="topic-link" href="/t/202#reply1">受限主题</a>
        <a class="node" href="/go/create">分享创造</a>
        <a href="/member/bob">bob</a>
        <span title="2026-05-20 10:00:00"></span>
        <span>permission denied</span>
      </div>
    `);

    const feed = await getV2exFeed({ page: 2, limit: 20, fetcher });

    expect(feed.items[0].accessRequirement).toMatchObject(permission);
  });

  const privateTopic = { ...permission, detail: 'This topic is private.' };
  it.each([
    { id: 202, title: '受限主题', html: '<div class="box">This topic is private.</div>', expected: privateTopic },
    {
      id: 204,
      title: '受限主题',
      html: '<div id="Main"><div class="box"><div class="cell">V2EX Topic</div><div class="problem">This topic is private.</div></div></div>',
      expected: privateTopic
    },
    {
      id: 203,
      title: '公开空正文主题',
      html: '<div id="Main"><div class="box"><div class="topic_content"></div><div class="cell">Please sign in to reply.</div></div></div>',
      expected: undefined
    }
  ])(
    'distinguishes a V2EX topic restriction from a reply login prompt on $id',
    async ({ id, title, html, expected }) => {
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/topics/show.json'))
          return jsonResponse([
            {
              id,
              title,
              member: { username: 'alice' },
              node: { name: 'qna', title: '问与答' },
              created: 1780558980,
              replies: 0,
              content_rendered: ''
            }
          ]);
        if (url.includes('/api/replies/show.json')) return jsonResponse([]);
        return new Response(`<html><body>${html}</body></html>`, { headers: { 'content-type': 'text/html' } });
      });
      const topic = await getV2exTopic(String(id), { fetcher });
      expect(topic.mediaReferrer).toEqual({ documentUrl: `https://www.v2ex.com/t/${id}` });
      if (expected) expect(topic.accessRequirement).toMatchObject(expected);
      else expect(topic.accessRequirement).toBeUndefined();
    }
  );
});
