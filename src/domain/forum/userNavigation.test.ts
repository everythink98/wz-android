import { describe, expect, it } from 'vitest';
import {
  nodeSeekUserIdFromValue,
  normalizeUserReference,
  topicWithAuthorFallback,
  userFromReply,
  userFromTopic
} from './userNavigation';
import type { Reply, Topic, TopicDetail } from './models';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

const savedFields = { createdAt: '2026-06-04T06:58:00.000Z', replyCount: 0 };
const privateTopic = { type: 'permission', label: '需权限', detail: 'This topic is private.' } as const;
const level2 = { type: 'level', label: '需等级', detail: 'Lv2' } as const;
const bugsSpaceUrl = 'https://www.nodeseek.com/space/15105#/discussions';

function bugsTopic() {
  return createTestTopic('nodeseek', '746779', {
    title: 'NodeSeek topic',
    author: 'Bugs',
    createdAt: '2026-05-25T03:34:00.000Z',
    replyCount: 9
  });
}

function mergeDetail(list: Topic, contentHtml: string, fields: Partial<Topic>) {
  const detail: TopicDetail = { ...list, ...fields, contentHtml, replies: [] };
  return topicWithAuthorFallback(detail, list);
}

describe('Android user navigation helpers', () => {
  it.each([
    ['avatar/ab/cd/123_xlarge.png?m=7', 'avatar/ab/cd/123_large.png?m=7'],
    ['gravatar/abc?s=48&d=retro', 'gravatar/abc?s=73&d=retro']
  ])('keeps the displayed V2EX avatar when only its requested size changes (%s)', (listPath, detailPath) => {
    const base = 'https://cdn.v2ex.com/';
    const list: Topic = createTestTopic('v2ex', '1', { title: 'Topic', authorAvatar: base + listPath });
    const detail = { ...list, authorAvatar: base + detailPath };
    expect(topicWithAuthorFallback(detail, list)?.authorAvatar).toBe(list.authorAvatar);
    const updated = { ...detail, authorAvatar: detail.authorAvatar + '&revision=2' };
    expect(topicWithAuthorFallback(updated, list)).toBe(updated);
    const otherAuthor = { ...detail, author: 'bob' };
    expect(topicWithAuthorFallback(otherAuthor, list)).toBe(otherAuthor);
  });

  it('extracts NodeSeek numeric user IDs from space URLs with discussion hashes', () => {
    expect(nodeSeekUserIdFromValue(bugsSpaceUrl)).toBe('15105');
    expect(nodeSeekUserIdFromValue('/space/15105#/discussions')).toBe('15105');
    expect(nodeSeekUserIdFromValue('Bugs')).toBe('');
  });

  it('normalizes serializable route references without treating a username as a NodeSeek ID', () => {
    expect(
      normalizeUserReference({
        source: 'nodeseek',
        id: bugsSpaceUrl,
        username: ' Bugs ',
        url: bugsSpaceUrl
      })
    ).toMatchObject({ source: 'nodeseek', id: '15105', username: 'Bugs' });
    expect(
      normalizeUserReference({
        source: 'nodeseek',
        username: ' Bugs ',
        url: 'https://www.nodeseek.com/member?t=Bugs'
      })
    ).toMatchObject({ source: 'nodeseek', username: 'Bugs' });
    expect(normalizeUserReference({ source: 'v2ex', username: ' ', url: '' })).toBeNull();
  });

  it('keeps NodeSeek author navigation available when detail data loses the list author ID', () => {
    const listTopic = { ...bugsTopic(), authorId: '15105', authorLevelLabel: 'Lv6', authorUrl: bugsSpaceUrl };
    const merged = mergeDetail(listTopic, '<p>body</p>', { authorId: undefined, authorUrl: undefined });
    expect(merged).not.toBeNull();
    const user = userFromTopic(merged!);

    expect(merged?.authorId).toBe('15105');
    expect(merged?.authorLevelLabel).toBe('Lv6');
    expect(user).toMatchObject({
      source: 'nodeseek',
      id: '15105',
      username: 'Bugs',
      url: bugsSpaceUrl
    });
  });

  it('does not backfill a NodeSeek detail count from a list snapshot', () => {
    const listTopic: Topic = createTestTopic('nodeseek', '808101', {
      title: 'NodeSeek topic',
      author: 'sk',
      authorId: '36081',
      createdAt: '2026-07-05T07:33:37.000Z',
      replyCount: 14
    });
    const { replyCount: _listReplyCount, ...detailFields } = listTopic;
    const detailTopic: TopicDetail = {
      ...detailFields,
      contentHtml: '<p>body</p>',
      replies: Array.from({ length: 10 }, (_, index) => ({
        author: `user-${index + 1}`,
        contentHtml: `<p>reply ${index + 1}</p>`,
        createdAt: '2026-07-05T07:34:00.000Z'
      }))
    };

    const merged = topicWithAuthorFallback(detailTopic, listTopic);

    expect(merged).not.toHaveProperty('replyCount');
  });

  it('keeps the saved NodeSeek topic title and category when restricted detail uses a placeholder title', () => {
    const listTopic: Topic = createTestTopic('nodeseek', '760813', {
      title: '求新闻类app分流域名合集',
      author: '江shan-123',
      authorId: '123',
      categoryId: 'inside',
      category: '内版',
      ...savedFields
    });
    const merged = mergeDetail(listTopic, '<p>查看本帖需要Lv2</p>', {
      title: '受限帖子',
      categoryId: 'daily',
      category: '日常',
      accessRequirement: { type: 'level', label: '需权限', detail: '查看本帖需要Lv2' }
    });
    expect(merged?.title).toBe('求新闻类app分流域名合集');
    expect(merged?.author).toBe('江shan-123');
    expect(merged?.categoryId).toBe('inside');
    expect(merged?.category).toBe('内版');
  });

  it('keeps a list access requirement when a V2EX detail response omits it', () => {
    const listTopic = createTestTopic('v2ex', '123', {
      ...savedFields,
      title: 'V2EX restricted topic',
      accessRequirement: { ...privateTopic }
    });
    const merged = mergeDetail(listTopic, '<p>This topic is private.</p>', { accessRequirement: undefined });
    expect(merged?.accessRequirement).toEqual(listTopic.accessRequirement);
  });

  it.each([
    [
      'ordinary NodeSeek prose',
      'nodeseek',
      '7202',
      '新版块“内版”，以及试行版规',
      level2,
      '<p>为什么会有这个版块，以及这里的试行版规。</p>'
    ],
    [
      'NodeSeek prose mentioning login',
      'nodeseek',
      '7203',
      '登录教程',
      level2,
      '<p>这篇公开内容说明需要登录后才能同步某个外部服务。</p>'
    ],
    [
      'long V2EX prose mentioning a private topic',
      'v2ex',
      '7204',
      '权限说明讨论',
      privateTopic,
      `<p>${'公开正文'.repeat(60)} Some users call this a private topic, but this page is readable.</p>`
    ],
    [
      'short V2EX prose mentioning a private topic',
      'v2ex',
      '7205',
      '权限说明讨论',
      privateTopic,
      '<p>We call this a private topic in our docs.</p>'
    ]
  ] as const)(
    'keeps a readable detail free of a stale list access requirement: %s',
    (_case, source, id, title, accessRequirement, contentHtml) => {
      const listTopic = createTestTopic(source, id, {
        ...savedFields,
        title,
        accessRequirement: { ...accessRequirement }
      });
      const merged = mergeDetail(listTopic, contentHtml, { accessRequirement: undefined });
      expect(merged).toMatchObject({ source, id, contentHtml });
      expect(merged?.accessRequirement).toBeUndefined();
    }
  );

  const listLevel = { type: 'level', label: '需等级', detail: 'Lv5' } as const;
  const detailLevel = { type: 'level', label: '需等级', detail: '查看本帖需要Lv2' } as const;
  it.each([
    ['760814', '受限帖子', { type: 'permission', label: '需权限', detail: '权限不足' }, '权限不足', listLevel],
    ['760816', '受限帖子', { type: 'level', label: '需等级' }, '权限不足', listLevel],
    ['760815', '旧收藏里的帖子', detailLevel, '查看本帖需要Lv2', detailLevel]
  ] as const)(
    'prefers the specific detail level and otherwise keeps the saved one for %s',
    (id, title, accessRequirement, notice, expected) => {
      const listTopic = createTestTopic('nodeseek', id, {
        title: '需要更高等级的帖子',
        ...savedFields,
        accessRequirement: listLevel
      });
      const merged = mergeDetail(listTopic, '<p>' + notice + '</p>', { title, accessRequirement });
      expect(merged?.accessRequirement).toEqual(expected);
    }
  );

  it('keeps a linux.do list title when a restricted detail uses a placeholder title', () => {
    const listTopic = createTestTopic('linuxdo', '123', {
      ...savedFields,
      title: 'linux.do 限制主题',
      categoryId: '12',
      category: '开发调优',
      url: 'https://linux.do/t/topic/123'
    });
    const notice = 'You are not permitted to view this topic.';
    const merged = mergeDetail(listTopic, notice, {
      title: '受限帖子',
      accessRequirement: { type: 'permission', label: '需权限', detail: notice }
    });
    expect(merged?.title).toBe('linux.do 限制主题');
    expect(merged?.category).toBe('开发调优');
  });

  it('keeps a NodeSeek username as a non-canonical user reference', () => {
    const topic = bugsTopic();
    const reply: Reply = {
      author: 'Bugs',
      contentHtml: '<p>reply</p>',
      createdAt: '2026-05-25T03:35:00.000Z'
    };

    expect(userFromTopic(topic)).toMatchObject({ source: 'nodeseek', username: 'Bugs' });
    expect(userFromTopic(topic)).not.toHaveProperty('id');
    expect(userFromReply(reply, 'nodeseek')).toMatchObject({ source: 'nodeseek', username: 'Bugs' });
    expect(userFromReply(reply, 'nodeseek')).not.toHaveProperty('id');
  });

  it('does not guess a Discourse username from a display label', () => {
    const displayOnlyReply: Reply = {
      author: 'Alice Display',
      contentHtml: '<p>reply</p>',
      createdAt: '2026-05-25T03:35:00.000Z'
    };
    const explicitReply: Reply = {
      ...displayOnlyReply,
      authorId: 'alice'
    };

    expect(userFromReply(displayOnlyReply, 'linuxdo')).toBeNull();
    expect(userFromReply(explicitReply, 'linuxdo')).toMatchObject({
      source: 'linuxdo',
      id: 'alice',
      username: 'alice',
      displayName: 'Alice Display'
    });
  });
});
