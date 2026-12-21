import { describe, expect, it, vi } from 'vitest';
import {
  createEmptyReaderData,
  mergeReaderData,
  readReaderBackupContent,
  sanitizeReaderData,
  topicKey,
  userSummary,
  readStoredReaderSnapshot
} from './readerData';
import {
  MAX_BACKUP_JSON_BYTES,
  assertBackupJsonSize,
  exportReaderBackupJson,
  parseReaderBackupJson
} from './readerBackup';
import type { Topic } from '@/domain/forum/models';
import { expectExcludes } from '../../../tests/unit/checks';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

describe('reader JSON backup', () => {
  it('derives private topic identities from the records and keeps scan metadata out of exported backups', () => {
    const data = createEmptyReaderData();
    const savedAt = '2026-05-20T00:00:00Z';
    const topic = createTestTopic('linuxdo', '7', { title: 'Public' });
    data.history[topicKey(topic)] = { topic, savedAt };
    const parsed = parseReaderBackupJson(JSON.stringify({ ...data, privateTopicKeys: ['linuxdo:7'] }));
    const merged = mergeReaderData(createEmptyReaderData(), parsed);
    expect(merged.history['linuxdo:7']?.topic.title).toBe('Public');
    expect(JSON.parse(exportReaderBackupJson(parsed))).not.toHaveProperty('privateTopicKeys');

    data.history['linuxdo:7'] = { topic: { ...topic, isPrivateMessage: true }, savedAt };
    const imported = parseReaderBackupJson(JSON.stringify({ ...data, privateTopicKeys: [] }));
    for (const remote of [data, imported]) expect(mergeReaderData(merged, remote).history).toEqual({});
  });

  it.each(['favorite', 'profile'] as const)('removes every copy of a private topic identified in the %s', (marker) => {
    const data = createEmptyReaderData();
    const topic: Topic = { source: 'linuxdo', id: '7', title: '合成主题', author: 'test', url: '/t/7', createdAt: '' };
    const at = '2026-01-01T00:00:00Z';
    const publicTopic = { ...topic, source: 'v2ex' as const };
    data.favorites['linuxdo:7'] = {
      topic: { ...topic, isPrivateMessage: marker === 'favorite' || undefined },
      savedAt: at
    };
    data.deletedRecords.history['linuxdo:7'] = at;
    data.followedUsers['linuxdo:test'] = {
      user: {
        source: 'linuxdo',
        id: 'test',
        username: 'test',
        url: '/u/test',
        topics: [{ ...topic, isPrivateMessage: marker === 'profile' || undefined }, publicTopic]
      },
      followedAt: at
    };
    for (const clean of [
      JSON.parse(exportReaderBackupJson(data)) as typeof data,
      parseReaderBackupJson(JSON.stringify(data)),
      readStoredReaderSnapshot(data).data
    ]) {
      expect(clean.favorites).toEqual({});
      expect(clean.deletedRecords.history).toEqual({});
      expect(clean.followedUsers['linuxdo:test']?.user.topics.map(topicKey)).toEqual(['v2ex:7']);
    }
    const local = createEmptyReaderData();
    local.history['linuxdo:7'] = { topic, savedAt: at };
    expect(mergeReaderData(local, parseReaderBackupJson(JSON.stringify(data))).history).toEqual({});
    const restored = mergeReaderData(data, parseReaderBackupJson(JSON.stringify(local)));
    expect(restored.history).toEqual({});
    expect(restored.followedUsers['linuxdo:test']?.user.topics.map(topicKey)).toEqual(['v2ex:7']);
  });
  it('drops private LinuxDo topics and matching cross-collection tombstones on export, import and migration', () => {
    const data = createEmptyReaderData();
    const topic: Topic = createTestTopic('linuxdo', '7', { title: 'Private conversation', isPrivateMessage: true });
    const record = { topic, savedAt: '2026-05-20T00:00:00Z' };
    data.favorites['linuxdo:7'] = record;
    data.deletedRecords.history['linuxdo:7'] = record.savedAt;
    data.deletedRecords.history['linuxdo:9'] = record.savedAt;
    const publicTopic = { ...topic, id: '8', url: 'https://linux.do/t/8', title: 'Public', isPrivateMessage: false };
    data.history['linuxdo:8'] = { ...record, topic: publicTopic };

    const exported: typeof data = JSON.parse(exportReaderBackupJson(data));
    for (const result of [
      exported,
      parseReaderBackupJson(JSON.stringify(data)),
      readReaderBackupContent(data),
      sanitizeReaderData(data),
      readStoredReaderSnapshot(data).data
    ]) {
      expect(result.favorites).toEqual({});
      expect(Object.keys(result.history)).toEqual(['linuxdo:8']);
      expect(result.deletedRecords.history).toEqual({ 'linuxdo:9': record.savedAt });
    }
  });

  it.each(['null', '"2026-05-20T00:00:00Z"'])('rejects a __proto__ tombstone with value %s', (value) => {
    const json = `{"version":2,"deletedRecords":{"history":{"__proto__":${value}}}}`;
    expect(() => parseReaderBackupJson(json)).toThrow('备份格式不兼容');
  });

  it('rejects a valid-date __proto__ tombstone during legacy migration', () => {
    const raw: unknown = JSON.parse('{"version":2,"deletedRecords":{"history":{"__proto__":"2026-05-20T00:00:00Z"}}}');
    expect(() => readStoredReaderSnapshot(raw).data).toThrow('删除标记');
  });

  it('rejects a reserved private favorite key with a matching dated tombstone on import', () => {
    const data = {
      ...createEmptyReaderData(),
      favorites: {
        ['__proto__']: {
          topic: createTestTopic('linuxdo', '7', { title: 'Private conversation', isPrivateMessage: true }),
          savedAt: '2026-05-20T00:00:00Z'
        }
      },
      deletedRecords: { history: { ['__proto__']: '2026-05-20T00:00:00Z' } }
    };

    expect(() => parseReaderBackupJson(JSON.stringify(data))).toThrow('备份格式不兼容');
    expect(() => readStoredReaderSnapshot(data).data).toThrow('本机主题记录');
    const exported = JSON.parse(exportReaderBackupJson(data));
    expect(Object.keys(exported.favorites)).toEqual([]);
    expect(Object.keys(exported.deletedRecords.history)).toEqual([]);
  });

  it('imports whitespace-only titles from a verified counterpart or a deterministic fallback', () => {
    const data = createEmptyReaderData();
    const topic: Topic = { source: 'v2ex', id: '7', title: ' ', author: 'alice', url: '/t/7', createdAt: '' };
    const record = { topic, savedAt: '2026-05-20T00:00:00Z', visitCount: 4 };
    data.history['v2ex:7'] = record;
    data.history['v2ex:8'] = { ...record, topic: { ...topic, id: '8', url: '/t/8' } };
    data.favorites['v2ex:7'] = { ...record, topic: { ...topic, title: 'Known title' } };

    expect(parseReaderBackupJson(JSON.stringify(data)).history).toMatchObject({
      'v2ex:7': { topic: { title: 'Known title' }, visitCount: 4 },
      'v2ex:8': { topic: { title: 'V2EX 主题 #8' }, visitCount: 4 }
    });
    data.history['v2ex:9'] = record;
    expect(() => parseReaderBackupJson(JSON.stringify(data))).toThrow('备份格式不兼容');
  });

  it.each([
    [undefined, undefined],
    [0, 0],
    [12, 12],
    [-1, undefined],
    [1.2, undefined],
    ['12', undefined],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    [Number.MAX_SAFE_INTEGER + 1, undefined]
  ] as const)('exports an optional reply watermark of %o as %o', (replyWatermark, expected) => {
    const data = createEmptyReaderData();
    data.history['nodeseek:1'] = {
      topic: {
        source: 'nodeseek',
        id: '1',
        title: 'topic',
        author: 'alice',
        url: 'https://www.nodeseek.com/post-1-1',
        createdAt: '2026-01-01T00:00:00Z',
        replyCount: 2,
        replyWatermark
      } as Topic,
      savedAt: '2026-01-02T00:00:00Z'
    };
    const exported = JSON.parse(exportReaderBackupJson(data));
    expect(exported.history['nodeseek:1'].topic.replyWatermark).toBe(expected);
    expect(exported.history['nodeseek:1'].topic.replyCount).toBe(2);
  });
  it.each(['sidney', 'session-user', 'proxy-reader', 'token-owner'])(
    'preserves the %s identity and deletion key through export and parsing',
    (id) => {
      const user = { source: 'v2ex' as const, id, username: id, url: `https://www.v2ex.com/member/${id}`, topics: [] };
      const followed = createEmptyReaderData();
      followed.followedUsers[`v2ex:${id}`] = { user: userSummary(user), followedAt: '2026-01-01T00:00:00.000Z' };
      expect(parseReaderBackupJson(exportReaderBackupJson(followed))).toMatchObject({
        followedUsers: { [`v2ex:${id}`]: { user: { id } } }
      });

      const deleted = createEmptyReaderData();
      deleted.deletedRecords.followedUsers[`v2ex:${id}`] = '2026-01-02T00:00:00.000Z';
      expect(parseReaderBackupJson(exportReaderBackupJson(deleted))).toMatchObject({
        deletedRecords: { followedUsers: deleted.deletedRecords.followedUsers }
      });
    }
  );

  it('exports sanitized current reader data without sensitive fields', () => {
    const data = {
      ...createEmptyReaderData(),
      nodeseekCookie: 'secret',
      token: 'secret',
      sidyaohuo: 'secret'
    };

    const json = exportReaderBackupJson(data);
    const parsed = JSON.parse(json);

    expect(json).not.toContain('\n');
    expect(parsed.version).toBe(2);
    expect(parsed).not.toHaveProperty('later');
    expect(parsed).not.toHaveProperty('subscriptions');
    expect(parsed.deletedRecords).not.toHaveProperty('subscriptions');
    expectExcludes(json, 'secret', 'nodeseekCookie', 'sidyaohuo');
  });

  it('exports current content source preferences once in their configured order', () => {
    const remote = createEmptyReaderData();
    remote.settings.contentSources = [
      { source: 'linuxdo', enabled: false },
      { source: 'v2ex', enabled: true },
      { source: 'linuxdo', enabled: true },
      { source: 'nodeseek', enabled: true },
      { source: 'yaohuo', enabled: true }
    ];

    const exported = JSON.parse(exportReaderBackupJson(remote));
    expect(exported.settings.contentSources).toEqual([
      { source: 'linuxdo', enabled: false },
      { source: 'v2ex', enabled: true },
      { source: 'nodeseek', enabled: true },
      { source: 'yaohuo', enabled: true }
    ]);
  });

  it('rejects non-current backup versions', () => {
    const oldBackup = {
      version: 1,
      favorites: {},
      history: {},
      later: {},
      progress: {},
      subscriptions: {},
      savedSearches: [{ id: 'all:test', source: 'all', query: 'test', savedAt: '2026-05-20T00:00:00.000Z' }]
    };

    expect(() => parseReaderBackupJson(JSON.stringify(oldBackup))).toThrow('备份格式不兼容');
  });

  it.each([
    {},
    { history: { 'v2ex:7': {} } },
    { history: 'invalid' },
    { favorites: 42 },
    { followedUsers: [] },
    { deletedRecords: { history: null } },
    { settings: false }
  ])('rejects malformed backup sections before merging them (%j)', (fields) => {
    expect(() => parseReaderBackupJson(JSON.stringify({ version: 2, ...fields }))).toThrow('备份格式不兼容');
  });

  it('preserves literal entity text across saving, exporting and importing a topic', () => {
    const data = createEmptyReaderData();
    const title = 'How to print &amp;lt; and &#128512; literally';
    const topic: Topic = createTestTopic('v2ex', '7', { title });
    data.history[topicKey(topic)] = { topic, savedAt: '2026-05-20T00:00:00.000Z' };
    const json = exportReaderBackupJson(data);
    expect(JSON.parse(json).history['v2ex:7'].topic.title).toBe(title);
    expect(exportReaderBackupJson(parseReaderBackupJson(json))).toBe(json);
  });

  it('keeps usable legacy records when another topic has no portable URL', () => {
    const savedAt = '2026-05-20T00:00:00.000Z';
    const valid: Topic = { source: 'v2ex', id: '7', title: '保留', author: 'alice', createdAt: '', url: '/t/7' };
    const blankId = { ...valid, id: ' ' };
    const remote = createEmptyReaderData();
    remote.history[topicKey(valid)] = { topic: valid, savedAt };
    remote.history[topicKey(blankId)] = { topic: blankId, savedAt };
    remote.followedUsers['v2ex:alice'] = {
      user: { source: 'v2ex', id: 'alice', username: 'alice', url: '/member/alice', topics: [blankId, valid] },
      followedAt: savedAt
    };
    const restored = mergeReaderData(createEmptyReaderData(), parseReaderBackupJson(JSON.stringify(remote)));
    expect(Object.keys(restored.history)).toEqual(['v2ex:7']);
    expect(restored.followedUsers['v2ex:alice'].user.topics.map((topic) => topic.id)).toEqual(['7']);
  });

  it('checks unambiguous UTF-8 size limits without allocating an encoded copy', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      assertBackupJsonSize('界'.repeat(Math.floor(MAX_BACKUP_JSON_BYTES / 3)));
      expect(() => parseReaderBackupJson(' '.repeat(MAX_BACKUP_JSON_BYTES + 1))).toThrow('备份文件过大');
      expect(encode.mock.calls.length).toBe(0);
    } finally {
      encode.mockRestore();
    }
  });

  it('uses UTF-8 bytes instead of string length for import size checks', () => {
    expect(() => parseReaderBackupJson('界'.repeat(Math.ceil(MAX_BACKUP_JSON_BYTES / 3) + 1))).toThrow('备份文件过大');
  });

  it('strips sensitive fields recursively while parsing current backups', () => {
    const remote = {
      ...createEmptyReaderData(),
      settings: {
        ...createEmptyReaderData().settings,
        theme: 'dark',
        nodeseekCookie: 'secret'
      },
      nodeseekCookie: 'secret'
    };

    const parsed = parseReaderBackupJson(JSON.stringify(remote));
    expect(parsed).toMatchObject({ settings: { theme: 'dark' } });
    expect(JSON.stringify(parsed)).not.toContain('secret');
  });

  it('keeps yaohuo reader records in current local JSON backups', () => {
    const topic: Topic = createTestTopic('yaohuo', '1', {
      title: '妖火帖子',
      category: '妖火茶馆',
      url: 'https://yaohuo.me/bbs-1.html',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 1
    });
    const data = createEmptyReaderData();
    data.favorites[topicKey(topic)] = { topic, savedAt: '2026-05-20T00:00:00.000Z' };

    const backup = JSON.parse(exportReaderBackupJson(data));

    expect(backup.favorites[topicKey(topic)]?.topic.title).toBe('妖火帖子');
  });

  it('exports canonical record links without portable URL credentials', () => {
    const topic: Topic = {
      source: 'nodeseek',
      id: '42',
      title: '安全备份',
      author: 'alice',
      authorId: '7',
      authorAvatar: 'https://user:pass@cdn.example.com/avatar.png?X-Amz-Signature=fake-amz#profile',
      authorUrl: 'https://user:pass@www.nodeseek.com/space/7?unknown_credential=fake-author#profile',
      url: 'https://user:pass@www.nodeseek.com/post-42-9?unknown_credential=fake-topic#reply',
      createdAt: '2026-05-20T00:00:00.000Z',
      replyCount: 1
    };
    const remote = createEmptyReaderData();
    remote.favorites[topicKey(topic)] = {
      topic,
      savedAt: '2026-05-20T00:00:00.000Z'
    };
    remote.followedUsers['linuxdo:88'] = {
      user: {
        source: 'linuxdo',
        id: '88',
        username: 'alice',
        displayName: 'Alice',
        avatar: 'https://user:pass@cdn.example.com/user.png?Signature=fake-user#profile',
        url: 'https://user:pass@linux.do/u/wrong?unknown_credential=fake-profile#profile',
        topics: []
      },
      followedAt: '2026-05-20T00:00:00.000Z'
    };

    const exported = JSON.parse(exportReaderBackupJson(remote));
    const clean = exported.favorites[topicKey(topic)]?.topic;
    expect(clean?.url).toBe('https://www.nodeseek.com/post-42-1');
    expect(clean?.authorUrl).toBe('https://www.nodeseek.com/space/7');
    expect(clean?.authorAvatar).toBe('https://cdn.example.com/avatar.png');
    expect(exported.followedUsers['linuxdo:88']?.user.url).toBe('https://linux.do/u/alice');
    expect(exported.followedUsers['linuxdo:88']?.user.avatar).toBe('https://cdn.example.com/user.png');
    expect(JSON.stringify(clean)).not.toContain('fake-');
    expect(JSON.stringify(exported.followedUsers)).not.toContain('fake-');
    expect(exported.version).toBe(2);
  });
});
