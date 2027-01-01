import { describe, expect, it } from 'vitest';
import { topicKey, userKey } from '@/domain/forum/entityKeys';
import {
  type TopicRecord,
  createEmptyReaderData,
  MAX_DELETED_RECORDS,
  MAX_HISTORY_RECORDS,
  MAX_READER_STRING_LENGTH,
  mergeReaderData,
  mergeReaderBackupSettings,
  normalizeFontScale,
  readReaderBackupContent,
  sanitizeReaderData,
  sanitizeReaderSettings,
  userSummary,
  readStoredReaderSnapshot
} from './readerData';
import type { Topic, UserProfile } from '@/domain/forum/models';
import { createTestTopic, testForumUser } from '../../../tests/helpers/topicFixtures';

const topic: Topic = createTestTopic('nodeseek', '723704', {
  title: 'NodeSeek topic',
  category: '日常',
  createdAt: '2026-05-18T11:34:13.000Z',
  lastReplyAt: '2026-05-18T12:34:13.000Z',
  replyCount: 2
});

const profile: UserProfile = {
  ...testForumUser('nodeseek', '48872', 'alice'),
  displayName: 'Alice',
  avatar: 'https://www.nodeseek.com/avatar/48872.png',
  topics: []
};

function withStoredSettings(fields: Record<string, unknown>) {
  const data = createEmptyReaderData();
  return sanitizeReaderData({ ...data, settings: { ...data.settings, ...fields } });
}

function sanitizeSavedFavorites(...records: TopicRecord[]) {
  const favorites = Object.fromEntries(records.map((record) => [topicKey(record.topic), record]));
  return sanitizeReaderData({ ...createEmptyReaderData(), favorites });
}

describe('Android reader data helpers', () => {
  it('preserves an explicit unread-dot setting and ignores older backups without that setting', () => {
    const empty = createEmptyReaderData();
    expect(empty.settings).toMatchObject({ showUnreadDot: true });
    const local = { ...empty, settings: { ...empty.settings, showUnreadDot: false } };
    expect(sanitizeReaderSettings(local.settings)).toMatchObject({ showUnreadDot: false });
    expect(sanitizeReaderSettings({ showUnreadDot: 'false' })).toMatchObject({ showUnreadDot: true });
    const older = readReaderBackupContent({ version: 2, settings: { theme: 'dark' } });
    expect(mergeReaderBackupSettings(local.settings, older)).toMatchObject({ theme: 'dark', showUnreadDot: false });
    expect(mergeReaderBackupSettings(empty.settings, readReaderBackupContent(local))).toMatchObject({
      showUnreadDot: false
    });
  });

  it('keeps independent, valid local font references through settings and backup restoration', () => {
    const uiFontFamily = `WzLocalFont_${'a'.repeat(64)}`;
    const fontFamily = `WzLocalFont_${'b'.repeat(64)}`;
    const empty = createEmptyReaderData();
    const settings = { ...empty.settings, uiFontFamily, fontFamily };
    expect(sanitizeReaderSettings(settings)).toMatchObject({ uiFontFamily, fontFamily });
    const backup = readReaderBackupContent({ ...empty, settings });
    expect(mergeReaderBackupSettings(empty.settings, backup)).toMatchObject({ uiFontFamily, fontFamily });
    expect(sanitizeReaderSettings({ uiFontFamily: 'WzLocalFont_../font' }).uiFontFamily).toBe('app');
  });

  it('inherits the previous shared size when migrating local settings, including a reader-data-only snapshot', () => {
    const oldSettings = { fontScale: 1.3, fontFamily: 'serif' };
    const local = readStoredReaderSnapshot({ ...createEmptyReaderData(), settings: oldSettings }).data;
    expect(local.settings).toEqual(sanitizeReaderSettings(oldSettings));
    expect(local.settings).toMatchObject({
      fontScale: 1.3,
      fontFamily: 'system',
      uiFontScale: 1.3,
      uiFontFamily: 'app'
    });
    expect(sanitizeReaderSettings({ ...oldSettings, uiFontScale: null }).uiFontScale).toBeNull();
  });

  it('only derives the interface size from a complete old backup and preserves a local explicit choice', () => {
    const empty = createEmptyReaderData();
    const oldSettings = {
      theme: 'dark',
      listDensity: 'loose',
      fontFamily: 'sans',
      fontScale: 1.3,
      lineHeight: 'standard',
      contentWidth: 'standard'
    };
    const complete = readReaderBackupContent({ ...empty, settings: oldSettings });
    const partial = readReaderBackupContent({ version: 2, history: {}, settings: { fontScale: 1.3 } });
    const completeRecordsWithPartialSettings = readReaderBackupContent({ ...empty, settings: { fontScale: 1.3 } });
    const partialRecordsWithCompleteSettings = readReaderBackupContent({
      version: 2,
      history: {},
      settings: oldSettings
    });
    const local = { ...empty, settings: { ...empty.settings, uiFontScale: 1 } };
    const modern = readReaderBackupContent({ ...empty, settings: { ...oldSettings, uiFontScale: null } });
    const modernMissingScale = readReaderBackupContent({
      ...empty,
      settings: { ...oldSettings, uiFontFamily: 'system' }
    });

    expect(empty.settings).toMatchObject({ uiFontScale: null, uiFontFamily: 'app', fontFamily: 'app' });
    expect(mergeReaderBackupSettings(empty.settings, complete)).toMatchObject({ fontScale: 1.3, uiFontScale: 1.3 });
    expect(mergeReaderBackupSettings(local.settings, complete)).toMatchObject({ fontScale: 1.3, uiFontScale: 1 });
    for (const backup of [partial, completeRecordsWithPartialSettings, partialRecordsWithCompleteSettings]) {
      expect(mergeReaderBackupSettings(empty.settings, backup)).toMatchObject({ fontScale: 1.3, uiFontScale: null });
      expect(mergeReaderBackupSettings(local.settings, backup)).toMatchObject({ fontScale: 1.3, uiFontScale: 1 });
    }
    expect(mergeReaderBackupSettings(empty.settings, modernMissingScale)).toMatchObject({
      fontScale: 1.3,
      uiFontFamily: 'system',
      uiFontScale: null
    });
    expect(mergeReaderBackupSettings(local.settings, modern)).toMatchObject({ fontScale: 1.3, uiFontScale: null });
  });

  it('retains valid summaries around bad publication dates during backup sanitization', () => {
    const savedAt = '2026-09-20T00:00:00.000Z';
    for (const patch of [
      { createdAt: undefined },
      { createdAt: null },
      { createdAt: 123 },
      { createdAt: 'not-a-date' },
      { lastReplyAt: 'not-a-date' }
    ]) {
      const data = {
        ...createEmptyReaderData(),
        favorites: { [topicKey(topic)]: { topic: { ...topic, ...patch }, savedAt } }
      };
      expect(() => readStoredReaderSnapshot(data).data).toThrow('主题记录');
      expect(sanitizeReaderData(data).favorites[topicKey(topic)]?.topic).toMatchObject({ id: topic.id });
    }
    const item = { ...topic, createdAt: '', lastReplyAt: '' };
    for (const invalid of [
      { favorites: { [topicKey(item)]: { topic: item, savedAt: '' } } },
      { followedUsers: { [userKey(profile)]: { user: profile, followedAt: '' } } },
      { deletedRecords: { favorites: { [topicKey(item)]: '' } } }
    ]) {
      const data = { ...createEmptyReaderData(), ...invalid };
      expect(() => readStoredReaderSnapshot(data).data).toThrow();
      const clean = sanitizeReaderData(data);
      expect(clean.favorites).toEqual({});
      expect(clean.followedUsers).toEqual({});
      expect(clean.deletedRecords.favorites).toEqual({});
    }
  });

  it('normalizes font scale to 5% steps between 85% and 140%', () => {
    expect(normalizeFontScale(0.2)).toBe(0.85);
    expect(normalizeFontScale(2)).toBe(1.4);
    expect(normalizeFontScale(1.12)).toBe(1.1);
    expect(normalizeFontScale(1.13)).toBe(1.15);
    expect(normalizeFontScale(1.2)).toBe(1.2);
    expect(normalizeFontScale(Number.NaN, 1.05)).toBe(1.05);
  });

  function savedAccess(fields: Partial<Topic>) {
    const saved = { ...topic, ...fields };
    const data = sanitizeSavedFavorites({ topic: saved, savedAt: '2026-06-04T06:59:04.776Z' });
    return data.favorites[topicKey(saved)].topic.accessRequirement;
  }

  it.each([
    ['7202', '新版块“内版”，以及试行版规', '为什么会有这个版块，以及这里的试行版规。'],
    ['760813', '求新闻类app分流域名合集', '']
  ])('keeps the NodeSeek inside-category level only without a readable excerpt (%s)', (id, title, excerpt) => {
    const level = { type: 'level', label: '需等级', detail: 'Lv2' } as const;
    const access = savedAccess({
      id,
      title,
      categoryId: 'inside',
      category: '内版',
      excerpt,
      accessRequirement: { ...level }
    });
    if (excerpt) expect(access).toBeUndefined();
    else expect(access).toEqual(level);
  });

  it('never creates a NodeSeek followed-user key from a username', () => {
    expect(() => userKey({ source: 'nodeseek', id: 'xy' })).toThrow('NodeSeek 用户 ID 必须是数字');
    expect(userKey({ source: 'nodeseek', id: '8052' })).toBe('nodeseek:8052');
  });

  it('checks privacy through the last topic and only builds the first 50 usable follow summaries', () => {
    const avatarReads = new Set<number>();
    const topics = Array.from({ length: 1000 }, (_, index) => ({
      ...createTestTopic('linuxdo', String(index + 1), {}),
      get authorAvatar() {
        avatarReads.add(index);
        return 'https://cdn.example.com/avatar.png';
      }
    }));
    const saved = userSummary({
      ...testForumUser('linuxdo', '1', 'alice'),
      topics: [
        topics[0]!,
        createTestTopic('linuxdo', '2', { url: '' }),
        topics[2]!,
        ...topics.slice(2),
        createTestTopic('linuxdo', '1', { isPrivateMessage: true })
      ]
    });
    expect(saved.topics.map((item) => item.id)).toEqual(['3', ...topics.slice(2, 51).map((item) => item.id)]);
    expect(saved.topics.every((topic) => topic.authorAvatar === 'https://cdn.example.com/avatar.png')).toBe(true);
    expect([...avatarReads].some((index) => index >= 51)).toBe(false);
  });

  it('keeps a Yaohuo nickname distinct from the account id and copied author name', () => {
    const saved = userSummary({
      source: 'yaohuo',
      id: '7',
      username: '7',
      displayName: '今天不下雨',
      url: '/bbs/userinfo.aspx?touserid=7',
      topics: [{ ...topic, source: 'yaohuo', author: '动态规划' }]
    });
    expect(saved.displayName).toBe('今天不下雨');
    expect(saved.topics[0]?.author).toBe('动态规划');
  });

  it('drops polluted yaohuo followed user display names during sanitizing', () => {
    const polluted = '369256小时前正在论坛查询标题:醒图7小时前查看更多动态人气值4,443空间人气6今日人气留言板';
    const profileUrl = 'https://yaohuo.me/bbs/userinfo.aspx?touserid=36925';
    const data = sanitizeReaderData({
      version: 2,
      favorites: {},
      history: {},
      followedUsers: {
        'yaohuo:36925': {
          user: {
            source: 'yaohuo',
            id: '36925',
            username: '李慕婉o',
            displayName: polluted,
            url: profileUrl,
            topicCount: 1659,
            replyCount: 3698222,
            postCount: 3699881,
            topics: [
              {
                ...topic,
                source: 'yaohuo',
                id: '1540797',
                author: polluted,
                authorId: '36925',
                authorUrl: profileUrl,
                url: 'https://yaohuo.me/bbs/book_view.aspx?siteid=1000&classid=201&id=1540797'
              }
            ]
          },
          followedAt: '2026-05-28T15:31:33.012Z'
        }
      },
      deletedRecords: { favorites: {}, history: {}, followedUsers: {} }
    });

    expect(data.followedUsers['yaohuo:36925']?.user.displayName).toBe('李慕婉o');
    expect(data.followedUsers['yaohuo:36925']?.user.topicCount).toBe(1659);
    expect(data.followedUsers['yaohuo:36925']?.user.replyCount).toBeUndefined();
    expect(data.followedUsers['yaohuo:36925']?.user.postCount).toBeUndefined();
    expect(data.followedUsers['yaohuo:36925']?.user.topics[0].author).toBe('李慕婉o');
  });

  it('drops sensitive NodeSeek fields while sanitizing reader data', () => {
    const data = sanitizeReaderData({
      ...createEmptyReaderData(),
      settings: {
        ...createEmptyReaderData().settings,
        listDensity: 'compact'
      },
      nodeseekCookie: 'secret',
      nodeseekPassword: 'secret'
    });

    expect(data).not.toHaveProperty('nodeseekCookie');
    expect(data).not.toHaveProperty('nodeseekPassword');
    expect(data.settings.listDensity).toBe('compact');
  });

  it('sanitizes the NodeSeek read-channel recovery threshold for storage and backup data', () => {
    expect(createEmptyReaderData().settings.nodeSeekRecoveryThreshold).toBe(1);
    for (const [nodeSeekRecoveryThreshold, expected] of [
      [3.6, 4],
      [-10, 1],
      [99, 5]
    ]) {
      expect(withStoredSettings({ nodeSeekRecoveryThreshold }).settings.nodeSeekRecoveryThreshold).toBe(expected);
    }
  });

  it('merges current reader data without overwriting newer local or remote records', () => {
    const localOnly: Topic = { ...topic, id: '1', title: 'Local only' };
    const remoteOnly: Topic = { ...topic, id: '2', title: 'Remote only' };
    const sharedLocal: Topic = { ...topic, id: '3', title: 'Local newer' };
    const sharedRemote: Topic = { ...topic, id: '3', title: 'Remote older' };
    const local = sanitizeSavedFavorites(
      { topic: localOnly, savedAt: '2026-05-20T02:00:00.000Z' },
      { topic: sharedLocal, savedAt: '2026-05-20T03:00:00.000Z' }
    );
    const remote = sanitizeSavedFavorites(
      { topic: remoteOnly, savedAt: '2026-05-20T04:00:00.000Z' },
      { topic: sharedRemote, savedAt: '2026-05-20T01:00:00.000Z' }
    );

    const merged = mergeReaderData(readStoredReaderSnapshot(local), readReaderBackupContent(remote));

    expect(merged.favorites[topicKey(localOnly)]?.topic.title).toBe('Local only');
    expect(merged.favorites[topicKey(remoteOnly)]?.topic.title).toBe('Remote only');
    expect(merged.favorites[topicKey(sharedLocal)]?.topic.title).toBe('Local newer');
    expect(local.favorites[topicKey(remoteOnly)]).toBeUndefined();
    expect(remote.favorites[topicKey(localOnly)]).toBeUndefined();
  });

  it('keeps a newer username follow independent of deleted linux.do ids across backup replay (LIBRARY-02)', () => {
    const local = createEmptyReaderData();
    const incoming = createEmptyReaderData();
    const earlier = '2026-05-20T00:00:00Z';
    const later = '2026-05-21T00:00:00Z';
    const follow = (id: string, username: string, followedAt: string) => ({
      user: { ...testForumUser('linuxdo', id, username), displayName: 'Reader', topics: [] },
      followedAt
    });
    incoming.followedUsers['linuxdo:alice'] = follow('alice', 'alice', later);
    incoming.followedUsers['linuxdo:88'] = follow('88', 'alice', earlier);
    incoming.followedUsers['linuxdo:89'] = follow('89', 'bob', earlier);
    local.followedUsers['linuxdo:91'] = follow('91', 'previous', earlier);
    incoming.followedUsers['linuxdo:91'] = follow('91', 'current', later);
    local.deletedRecords.followedUsers = {
      'linuxdo-uid:88': earlier,
      'linuxdo-uid:89': later,
      'linuxdo-uid:90': later
    };
    const backup = readReaderBackupContent(incoming);
    const merged = mergeReaderData(readStoredReaderSnapshot(local), backup);
    expect(sanitizeReaderData(merged).followedUsers).toEqual({
      'linuxdo:alice': follow('alice', 'alice', later),
      'linuxdo:91': follow('91', 'current', later)
    });
    expect(mergeReaderData(readStoredReaderSnapshot(merged), backup)).toEqual(merged);
    const restored = mergeReaderData(
      readStoredReaderSnapshot(createEmptyReaderData()),
      readReaderBackupContent(sanitizeReaderData(merged))
    );
    const old = createEmptyReaderData();
    old.followedUsers['linuxdo:88'] = follow('88', 'former-name', earlier);
    old.followedUsers['linuxdo:89'] = follow('89', 'former-bob', earlier);
    old.followedUsers['linuxdo:90'] = follow('90', 'other', earlier);
    old.followedUsers['linuxdo:bob'] = follow('bob', 'bob', earlier);
    const replay = readReaderBackupContent(old);
    const result = mergeReaderData(readStoredReaderSnapshot(restored), replay);
    expect(result.followedUsers).toEqual({ ...merged.followedUsers, 'linuxdo:bob': follow('bob', 'bob', earlier) });
    expect(mergeReaderData(readStoredReaderSnapshot(result), replay)).toEqual(result);
    expect(mergeReaderData(readStoredReaderSnapshot(result), backup)).toEqual(result);
    const refollow = createEmptyReaderData();
    refollow.followedUsers['linuxdo:88'] = follow('88', 'new-name', later);
    const updated = mergeReaderData(readStoredReaderSnapshot(result), readReaderBackupContent(refollow));
    expect(sanitizeReaderData(mergeReaderData(readStoredReaderSnapshot(updated), replay)).followedUsers).toEqual({
      ...sanitizeReaderData(result).followedUsers,
      'linuxdo:88': follow('88', 'new-name', later)
    });
  });

  it.each(['52', 'renamed'])(
    'checks only surviving linux.do follows against old numeric removals (%s, DATA-03)',
    (username) => {
      const before = '2026-06-01T00:00:00Z';
      const at = '2026-06-02T00:00:00Z';
      const after = '2026-06-03T00:00:00Z';
      const legacy = createEmptyReaderData();
      legacy.deletedRecords.followedUsers = { 'linuxdo:52': at, 'linuxdo:alice': at };
      const backup = readReaderBackupContent(legacy);
      const original = createEmptyReaderData();
      const row = { user: { ...testForumUser('linuxdo', '52', username), topics: [] }, followedAt: before };
      original.followedUsers['linuxdo:52'] = row;
      expect(() => mergeReaderData(readStoredReaderSnapshot(original), backup)).toThrow('删除标记');
      const owner = username === '52' ? 'linuxdo-name:52' : 'linuxdo-uid:52';
      // A pre-upgrade client can return a typed cancellation alongside the stale row.
      original.deletedRecords.followedUsers[owner] = at;
      const canceled = mergeReaderData(readStoredReaderSnapshot(original), backup);
      expect(canceled.followedUsers).toEqual({});
      expect(canceled.deletedRecords.followedUsers[owner]).toEqual(at);
      row.followedAt = after;
      const newer = mergeReaderData(readStoredReaderSnapshot(original), backup);
      expect(sanitizeReaderData(newer).followedUsers).toEqual(original.followedUsers);
      expect(newer.deletedRecords.followedUsers[owner]).toBeUndefined();
      expect(mergeReaderData(readStoredReaderSnapshot(newer), backup)).toEqual(newer);
    }
  );

  it.each([999, 1000, 1001])('resolves deletion conflicts before retaining %s markers', (count) => {
    for (const collection of ['favorites', 'history', 'followedUsers'] as const) {
      for (const day of [1, 2, 3]) {
        const local = createEmptyReaderData();
        const remote = createEmptyReaderData();
        const key = collection === 'followedUsers' ? userKey(profile) : topicKey(topic);
        local.deletedRecords[collection][key] = '2026-06-02T00:00:00Z';
        for (let index = 0; index < count - 1; index++) {
          remote.deletedRecords[collection][`nodeseek:other-${index}`] = '2026-07-01T00:00:00Z';
        }
        const at = `2026-06-0${day}T00:00:00Z`;
        if (collection === 'followedUsers') remote.followedUsers[key] = { user: profile, followedAt: at };
        else remote[collection][key] = { topic, savedAt: at };
        const backup = readReaderBackupContent(remote);
        const merged = mergeReaderData(readStoredReaderSnapshot(local), backup);
        expect(Boolean(merged[collection][key]), `${collection}: day ${day}`).toBe(day > 2);
        expect(Object.keys(merged.deletedRecords[collection]).length).toBeLessThanOrEqual(MAX_DELETED_RECORDS);
        expect(mergeReaderData(readStoredReaderSnapshot(merged), backup)).toEqual(merged);
      }
    }
  });

  it('retains the full window of local deletions needed to replay a backup (DATA-03)', () => {
    const local = createEmptyReaderData();
    const remote = createEmptyReaderData();
    for (let index = 0; index < MAX_DELETED_RECORDS; index++) {
      const item = { ...topic, id: String(index) };
      const key = topicKey(item);
      local.deletedRecords.history[key] = '2026-06-02T00:00:00Z';
      remote.history[key] = { topic: item, savedAt: '2026-06-01T00:00:00Z' };
      remote.deletedRecords.history[`nodeseek:other-${index}`] = '2026-07-01T00:00:00Z';
    }
    remote.deletedRecords.history['nodeseek:0'] = '2026-05-01T00:00:00Z';
    const backup = readReaderBackupContent(remote);
    const merged = mergeReaderData(readStoredReaderSnapshot(local), backup);
    expect(merged.history).toEqual({});
    expect(merged.deletedRecords.history).toEqual(local.deletedRecords.history);
    expect(mergeReaderData(readStoredReaderSnapshot(merged), backup)).toEqual(merged);
  });

  it('validates history without trimming existing records', () => {
    const history: Record<string, unknown> = {};
    for (let index = 0; index < MAX_HISTORY_RECORDS + 20; index += 1) {
      const item = {
        ...topic,
        id: String(index),
        title: `Topic ${index}`
      };
      const time = new Date(Date.UTC(2026, 4, 20, 0, index)).toISOString();
      history[topicKey(item)] = { topic: item, savedAt: time };
    }

    const data = sanitizeReaderData({
      ...createEmptyReaderData(),
      history
    });

    expect(Object.keys(data.history)).toHaveLength(MAX_HISTORY_RECORDS + 20);
    expect(data.history['nodeseek:0']).toBeDefined();
    expect(data.history[`nodeseek:${MAX_HISTORY_RECORDS + 19}`]?.topic.title).toBe(`Topic ${MAX_HISTORY_RECORDS + 19}`);
  });

  it('drops local topic records with unsafe missing links or timestamps', () => {
    const data = sanitizeReaderData({
      ...createEmptyReaderData(),
      favorites: {
        'nodeseek:broken': {
          topic: {
            source: 'nodeseek',
            id: 'broken',
            title: 'Broken topic'
          },
          savedAt: '2026-05-20T02:00:00.000Z'
        },
        [topicKey(topic)]: {
          topic,
          savedAt: '2026-05-20T03:00:00.000Z'
        }
      }
    });

    expect(data.favorites['nodeseek:broken']).toBeUndefined();
    expect(data.favorites[topicKey(topic)]?.topic.url).toBe(topic.url);
  });

  it.each([
    {
      label: 'a Yaohuo URL with remote query credentials',
      source: 'yaohuo' as const,
      id: '1',
      suppliedUrl: 'https://yaohuo.me/bbs/book_view.aspx?id=1&classid=177&sid=secret&token=hidden',
      expectedUrl: 'https://www.yaohuo.me/bbs-1.html'
    },
    {
      label: 'a NodeSeek URL with userinfo, token variants and a fragment',
      source: 'nodeseek' as const,
      id: 'unsafe-url',
      suppliedUrl:
        'https://user:pass@www.nodeseek.com/post-723704-1?access_token=secret&auth_token=secret&csrf_token=secret&ok=1#reply',
      expectedUrl: 'https://www.nodeseek.com/post-unsafe-url-1'
    },
    {
      label: 'a relative URL',
      source: 'nodeseek' as const,
      id: 'relative',
      suppliedUrl: '/post-723704-1?session=secret&tab=1',
      expectedUrl: 'https://www.nodeseek.com/post-relative-1'
    },
    {
      label: 'an unsafe URL scheme',
      source: 'nodeseek' as const,
      id: 'unsafe-link',
      suppliedUrl: 'javascript:alert(1)',
      expectedUrl: 'https://www.nodeseek.com/post-unsafe-link-1'
    }
  ])('rebuilds $label from source identity only', ({ expectedUrl, id, source, suppliedUrl }) => {
    const unsafeTopic: Topic = {
      ...topic,
      source,
      id,
      url: suppliedUrl
    };

    const data = sanitizeSavedFavorites({
      topic: unsafeTopic,
      savedAt: '2026-05-20T03:00:00.000Z'
    });

    const url = data.favorites[topicKey(unsafeTopic)]?.topic.url || '';
    const parsed = new URL(url);
    expect(url).toBe(expectedUrl);
    expect(parsed.username).toBe('');
    expect(parsed.password).toBe('');
    expect(parsed.hash).toBe('');
    expect([...parsed.searchParams]).toEqual([]);
    expect(url).not.toMatch(/secret|hidden|alert/);
  });

  it('drops unsafe object fields and non-finite numbers while sanitizing topic records', () => {
    const unsafeTopic = {
      ...topic,
      id: 'unsafe-fields',
      author: { name: 'object author' },
      authorId: ['bad'],
      authorAvatar: 42,
      authorLevelLabel: { label: 'Lv6' },
      category: { label: 'bad' },
      replyCount: Number.POSITIVE_INFINITY,
      viewCount: Number.NaN,
      excerpt: { text: 'bad' }
    };

    const data = sanitizeReaderData({
      ...createEmptyReaderData(),
      favorites: {
        'nodeseek:unsafe-fields': {
          topic: unsafeTopic,
          savedAt: '2026-05-20T03:00:00.000Z',
          visitCount: Number.POSITIVE_INFINITY
        }
      }
    });

    const clean = data.favorites['nodeseek:unsafe-fields'];
    expect(clean?.topic.author).toBe('');
    for (const field of [
      'authorId',
      'authorAvatar',
      'authorLevelLabel',
      'category',
      'replyCount',
      'viewCount',
      'excerpt'
    ] as const) {
      expect(clean?.topic[field], field).toBeUndefined();
    }
    expect(clean?.visitCount).toBeUndefined();
  });

  it('rejects records with strings beyond the local backup field limit', () => {
    const unsafeTopic: Topic = {
      ...topic,
      id: 'too-long',
      title: 'x'.repeat(MAX_READER_STRING_LENGTH + 1)
    };

    const data = sanitizeSavedFavorites({
      topic: unsafeTopic,
      savedAt: '2026-05-20T03:00:00.000Z'
    });

    expect(data.favorites[topicKey(unsafeTopic)]).toBeUndefined();
  });

  it('merges reader settings field by field and keeps local values for invalid remote fields', () => {
    const local = withStoredSettings({
      theme: 'dark',
      listDensity: 'compact',
      fontScale: 1.1,
      nodeSeekRecoveryThreshold: 1
    });
    const remote = {
      ...createEmptyReaderData(),
      settings: {
        theme: 'blue',
        listDensity: 'wide',
        fontScale: 1.2,
        lineHeight: 'loose',
        nodeSeekRecoveryThreshold: 3
      }
    };

    const merged = mergeReaderBackupSettings(local.settings, readReaderBackupContent(remote));

    expect(merged.theme).toBe('dark');
    expect(merged.listDensity).toBe('compact');
    expect(merged.fontScale).toBe(1.2);
    expect(merged.lineHeight).toBe('loose');
    expect(merged.nodeSeekRecoveryThreshold).toBe(3);
  });

  it('merges a valid remote content source selection into reader settings', () => {
    const local = createEmptyReaderData();
    const remote = {
      ...createEmptyReaderData(),
      settings: {
        contentSources: [
          { source: 'linuxdo', enabled: false },
          { source: 'v2ex', enabled: true }
        ]
      }
    };

    expect(mergeReaderBackupSettings(local.settings, readReaderBackupContent(remote)).contentSources).toEqual([
      { source: 'linuxdo', enabled: false },
      { source: 'v2ex', enabled: true },
      { source: 'nodeseek', enabled: true },
      { source: 'yaohuo', enabled: true }
    ]);
  });

  it('keeps omitted source order and flags after explicitly ordered backup sources (DATA-03)', () => {
    const local = createEmptyReaderData();
    local.settings.contentSources.reverse();
    for (const source of local.settings.contentSources) source.enabled = false;
    const settings = {
      contentSources: [
        { source: 'yaohuo', enabled: true },
        { source: 'v2ex', enabled: 'true' },
        { source: 'linuxdo', enabled: false },
        { source: 'yaohuo', enabled: false }
      ]
    };
    const backup = { ...createEmptyReaderData(), settings };
    const merged = mergeReaderBackupSettings(local.settings, readReaderBackupContent(backup));
    expect(merged.contentSources).toEqual([
      { source: 'yaohuo', enabled: true },
      { source: 'linuxdo', enabled: false },
      { source: 'nodeseek', enabled: false },
      { source: 'v2ex', enabled: false }
    ]);
    expect(readStoredReaderSnapshot(backup).data.settings.contentSources).toEqual([
      { source: 'yaohuo', enabled: true },
      { source: 'linuxdo', enabled: false },
      { source: 'v2ex', enabled: true },
      { source: 'nodeseek', enabled: true }
    ]);
  });

  it('keeps a newer category and explicit zero counts while filling a partial history record (DATA-03)', () => {
    const local = createEmptyReaderData();
    const backup = createEmptyReaderData();
    const key = topicKey(topic);
    const savedAt = '2026-05-20T00:00:00Z';
    local.history[key] = {
      topic: { ...topic, categoryId: 'old', category: '日常', replyCount: 7 },
      savedAt,
      visitCount: 4
    };
    backup.history[key] = {
      topic: { ...topic, categoryId: 'new', category: undefined, createdAt: '', replyCount: 0 },
      savedAt: '2026-05-21T00:00:00Z',
      visitCount: 0
    };
    const incoming = readReaderBackupContent(backup);
    const merged = mergeReaderData(readStoredReaderSnapshot(local), incoming);
    expect(merged.history[key]).toMatchObject({
      topic: { categoryId: 'new', createdAt: topic.createdAt, replyCount: 0 },
      visitCount: 0
    });
    expect(merged.history[key].topic.category).toBeUndefined();
    expect(mergeReaderData(readStoredReaderSnapshot(merged), incoming)).toEqual(merged);
  });

  it('orders a restored visit before older ties and only applies local clears to the imported copy (LIBRARY-03)', () => {
    const local = createEmptyReaderData();
    const incoming = createEmptyReaderData();
    const savedAt = '2026-05-20T00:00:00Z';
    for (const id of ['1', '2', '3']) {
      const item = createTestTopic('nodeseek', id, {});
      local.history[topicKey(item)] = { topic: item, savedAt };
    }
    incoming.history['nodeseek:2'] = {
      topic: createTestTopic('nodeseek', '2', {}),
      savedAt: '2026-05-21T00:00:00Z'
    };
    incoming.history['nodeseek:3'] = {
      topic: createTestTopic('nodeseek', '3', { title: 'Cleared copy', viewCount: 18 }),
      savedAt
    };
    const cleared = new Map([['nodeseek:3', Date.parse(savedAt)]]);
    const merged = mergeReaderData(readStoredReaderSnapshot(local), readReaderBackupContent(incoming), cleared);
    expect(Object.keys(merged.history)).toEqual(['nodeseek:2', 'nodeseek:1', 'nodeseek:3']);
    expect(merged.history['nodeseek:3']).toEqual(local.history['nodeseek:3']);
  });
});
