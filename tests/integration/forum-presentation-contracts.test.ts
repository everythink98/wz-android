import { describe, expect, it } from 'vitest';
import {
  forumAccessRequirementText,
  sourceLabel,
  topicListDisplayTime,
  topicListDisplayTimeText
} from '@/domain/forum/presentation';
import { isCanceledRequest } from '@/platform/network/errors';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { parseForumTopicLink, parseTopicOpenLink, parseForumUserLink } from '@/domain/forum/links';
import { YAOHUO_CATEGORIES } from '@/domain/forum/yaohuoCategories';
import { RequestCanceledError } from '@/platform/network/request';

describe('Android app utils', () => {
  it('formats source labels and canceled request errors', () => {
    expect(sourceLabel('all')).toBe('全部');
    expect(sourceLabel('linuxdo')).toBe('linux.do');
    expect(sourceLabel('nodeseek')).toBe('NodeSeek');
    expect(sourceLabel('yaohuo')).toBe('妖火');
    expect(sourceLabel('v2ex')).toBe('V2EX');
    expect(isCanceledRequest(new RequestCanceledError())).toBe(true);
  });

  it('formats level access requirements with explicit Lv labels for lists', () => {
    for (const [detail, expected] of [
      ['trust level 2', '需 Lv2'],
      ['回复 4 查看 102 查看本帖需要等级达到 6 级后查看', '需 Lv6'],
      ['Minimum level of 5 required', '需 Lv5']
    ]) {
      expect(forumAccessRequirementText({ type: 'level', label: '需等级', detail }), detail).toBe(expected);
    }
    expect(forumAccessRequirementText({ type: 'permission', label: '需权限', detail: '权限不足' })).toBe('需权限');
  });

  it('identifies linux.do Cloudflare verification errors', () => {
    const cloudflare = Object.assign(new Error('linux.do 需要完成 Cloudflare 验证'), {
      source: 'linuxdo',
      reason: 'cloudflare'
    });
    const ordinary = Object.assign(new Error('linux.do 主题不存在'), {
      source: 'linuxdo'
    });

    expect(isLinuxDoCloudflareError(cloudflare)).toBe(true);
    expect(isLinuxDoCloudflareError(ordinary)).toBe(false);
  });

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
    for (const board of YAOHUO_CATEGORIES) {
      const link = `/bbs/book_view.aspx?id=655&classid=${board.id}`;
      expect(parseForumTopicLink(link, yaohuoBase), link).toMatchObject({ categoryId: board.id, category: board.name });
    }
  });

  it('keeps bare-domain Yaohuo topic links inside the app', () => {
    expect(parseForumTopicLink('https://yaohuo.me/bbs-654.html')).toMatchObject({
      source: 'yaohuo',
      id: '654',
      url: 'https://www.yaohuo.me/bbs-654.html'
    });
  });

  it('opens only supported forum topics from the internal app link', () => {
    const targets = [
      ['linuxdo', '123456', 'https://linux.do/t/topic/123456'],
      ['nodeseek', '2578075', 'https://www.nodeseek.com/post-2578075-1'],
      ['v2ex', '789', 'https://www.v2ex.com/t/789'],
      ['yaohuo', '654', 'https://www.yaohuo.me/bbs-654.html']
    ] as const;

    for (const [source, id, target] of targets) {
      expect(parseTopicOpenLink(`exp+wz-android://open-topic?url=${encodeURIComponent(target)}`)).toMatchObject({
        topic: { source, id }
      });
    }
    expect(
      parseTopicOpenLink(`exp+wz-android://open-topic?url=${encodeURIComponent('https://example.com/t/123456')}`)
    ).toBeNull();
    expect(
      parseTopicOpenLink('exp+wz-android://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081')
    ).toBeNull();
  });

  it('does not treat ordinary external links or non-topic forum links as app topics', () => {
    expect(parseForumTopicLink('https://github.com/openai/codex', 'https://linux.do/t/1')).toBeNull();
    expect(parseForumTopicLink('https://linux.do/u/alice', 'https://linux.do/t/1')).toBeNull();
    expect(parseForumTopicLink('https://linux.do/t/not-a-topic', 'https://linux.do/t/1')).toBeNull();
    expect(parseForumTopicLink('https://www.v2ex.com/member/lijianan', 'https://www.v2ex.com/t/1222389')).toBeNull();
    expect(parseForumTopicLink('https://www.v2ex.com/go/create', 'https://www.v2ex.com/t/1')).toBeNull();
    expect(parseForumTopicLink('mailto:test@example.com', 'https://www.nodeseek.com/post-1-1')).toBeNull();
  });

  it('recognizes V2EX member links as app users', () => {
    const base = 'https://www.v2ex.com/t/1222389';
    for (const [link, id] of [
      ['https://www.v2ex.com/member/lijianan', 'lijianan'],
      ['/member/cc77', 'cc77']
    ]) {
      expect(parseForumUserLink(link, base), link).toMatchObject({
        source: 'v2ex',
        id,
        username: id,
        displayName: id,
        url: `https://www.v2ex.com/member/${id}`
      });
    }
    for (const link of [base, 'mailto:test@example.com', 'https://www.v2ex.com/member/%E0%A4%A']) {
      expect(parseForumUserLink(link, base), link).toBeNull();
    }
  });

  it('recognizes linux.do user links as app users', () => {
    expect(parseForumUserLink('/u/alice', 'https://linux.do/t/123456')).toMatchObject({
      source: 'linuxdo',
      id: 'alice',
      username: 'alice',
      displayName: 'alice',
      url: 'https://linux.do/u/alice'
    });
    expect(parseForumUserLink('https://www.linux.do/u/%E5%BC%A0%E4%B8%89')).toMatchObject({
      source: 'linuxdo',
      id: '张三',
      username: '张三',
      url: 'https://linux.do/u/%E5%BC%A0%E4%B8%89'
    });
    expect(parseForumUserLink('https://linux.do/t/123456')).toBeNull();
    expect(parseForumUserLink('https://evil.example/u/alice', 'https://linux.do/t/123456')).toBeNull();
  });

  it('opens public Discourse profile tabs as app users', () => {
    for (const [id, tab] of [
      ['alice', 'summary'],
      ['temple-user', 'activity']
    ]) {
      const url = `https://linux.do/u/${id}`;
      expect(parseForumUserLink(`${url}/${tab}`)).toMatchObject({ source: 'linuxdo', id, url });
    }
    expect(parseForumUserLink('https://linux.do/u/alice/preferences')).toBeNull();
  });

  it('recognizes NodeSeek user links that should stay inside the app', () => {
    const user = { source: 'nodeseek', id: '12345', url: 'https://www.nodeseek.com/space/12345' };
    expect(parseForumUserLink('/space/12345', 'https://www.nodeseek.com/post-793572-1')).toMatchObject(user);
    expect(parseForumUserLink('https://www.nodeseek.com/space/12345#/discussions')).toMatchObject(user);
    expect(parseForumUserLink('https://www.nodeseek.com/space/name')).toBeNull();
    expect(parseForumUserLink('https://github.com/openai/codex', 'https://www.nodeseek.com/post-1-1')).toBeNull();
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
    expect(
      parseForumUserLink('https://www.nodeseek.com/member?t=missing', base, [
        { author: 'jasperwill', authorId: '54270', authorUrl: 'https://www.nodeseek.com/space/54270' }
      ])
    ).toMatchObject({ source: 'nodeseek', username: 'missing' });
    expect(
      parseForumUserLink('https://www.nodeseek.com/member?t=broken', base, [
        { author: 'broken', authorId: 'not-a-uid', authorUrl: 'https://www.nodeseek.com/space/not-a-uid' }
      ])
    ).toMatchObject({ source: 'nodeseek', username: 'broken' });
    for (const link of [
      'https://www.nodeseek.com/member?t=',
      'https://www.nodeseek.com/member?q=xy',
      'https://www.nodeseek.com.evil.example/member?t=xy'
    ]) {
      expect(parseForumUserLink(link, base), link).toBeNull();
    }
  });

  it('recognizes Yaohuo user links as app users', () => {
    const base = 'https://www.yaohuo.me/bbs-1540797.html';
    expect(parseForumUserLink('/bbs/userinfo.aspx?touserid=30878', base)).toMatchObject({
      source: 'yaohuo',
      id: '30878',
      username: '30878',
      url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=30878'
    });
    expect(parseForumUserLink('https://www.yaohuo.me/userinfo.aspx?userid=42', base)).toMatchObject({
      source: 'yaohuo',
      id: '42',
      url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=42'
    });
    expect(parseForumUserLink('https://www.yaohuo.me/bbs/userinfo.aspx', base)).toBeNull();
    expect(parseForumUserLink('https://evil.example/bbs/userinfo.aspx?touserid=30878', base)).toBeNull();
  });

  it('keeps bare-domain Yaohuo user links inside the app', () => {
    expect(parseForumUserLink('https://yaohuo.me/bbs/userinfo.aspx?touserid=30878')).toMatchObject({
      source: 'yaohuo',
      id: '30878',
      url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=30878'
    });
  });

  it('uses active time for V2EX list display time', () => {
    const createdAt = '2026-05-24T08:50:00.000Z';
    for (const [source, lastReplyAt] of [
      ['v2ex', '2026-05-24T06:00:00.000Z'],
      ['linuxdo', '2026-05-24T09:00:00.000Z']
    ] as const) {
      expect(topicListDisplayTime({ source, createdAt, lastReplyAt }), source).toBe(lastReplyAt);
    }
  });

  it('uses source-provided list time text before formatting relative time', () => {
    expect(
      topicListDisplayTimeText({
        source: 'yaohuo',
        createdAt: '2026-05-24T23:30:00.000Z',
        lastReplyAt: '2026-05-24T23:30:00.000Z',
        displayTimeText: '今天 午夜'
      })
    ).toBe('今天 午夜');
  });
});
