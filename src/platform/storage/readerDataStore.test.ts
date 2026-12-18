// @vitest-environment node
import { sqliteParameters } from '../../../tests/helpers/sqliteParameters';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEmptyReaderData,
  MAX_DELETED_RECORDS,
  MAX_HISTORY_RECORDS,
  topicKey,
  type ReaderData
} from '@/domain/reader/readerData';
import { MAX_BACKUP_JSON_BYTES } from '@/domain/reader/readerBackup';
import type { Topic, UserDetails } from '@/domain/forum/models';
import type { ReaderCollection, ReaderCommand } from '@/domain/reader/readerRecordState';
import { parseForumTopicLink } from '@/domain/forum/links';
import { forumAccessRequirementText } from '@/domain/forum/presentation';
import { createTestTopic, testForumUser } from '../../../tests/helpers/topicFixtures';

const harness = vi.hoisted(() => ({
  directory: '',
  connections: [] as DatabaseSync[],
  legacy: new Map<string, string>(),
  queries: [] as string[],
  pagePlans: [] as string[][],
  fail: new Array<string>(),
  busyCheckpoint: 0,
  checkpointCalls: 0,
  closeFailure: undefined as Error | undefined
}));
vi.mock('expo-sqlite', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  return {
    openDatabaseAsync: vi.fn(async (name: string) => {
      const db = new DatabaseSync(join(harness.directory, name));
      harness.connections.push(db);
      const check = (sql: string) => {
        harness.queries.push(sql);
        if (harness.fail[0] && sql.includes(harness.fail[0])) {
          harness.fail.shift();
          throw new Error('injected storage failure');
        }
      };
      return {
        execAsync: async (sql: string) => {
          check(sql);
          db.exec(sql);
          if (sql.includes('PRAGMA journal_mode')) {
            // Skip host OS fsyncs during isolated temp-dir tests while preserving WAL, secure_delete, and SQL assertions.
            db.exec('PRAGMA synchronous = OFF;');
          }
        },
        runAsync: async (sql: string, ...args: unknown[]) => {
          check(sql);
          return db.prepare(sql).run(...sqliteParameters(args));
        },
        getAllAsync: async (sql: string, ...args: unknown[]) => {
          check(sql);
          if (sql.startsWith('SELECT value, time, ordinal')) {
            harness.pagePlans.push(
              db
                .prepare(`EXPLAIN QUERY PLAN ${sql}`)
                .all(...sqliteParameters(args))
                .map((row) => String(row.detail))
            );
          }
          return db.prepare(sql).all(...sqliteParameters(args));
        },
        getFirstAsync: async (sql: string, ...args: unknown[]) => {
          check(sql);
          if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)') {
            harness.checkpointCalls++;
            if (harness.checkpointCalls === harness.busyCheckpoint) return { busy: 1, log: 2, checkpointed: 1 };
          }
          return db.prepare(sql).get(...sqliteParameters(args)) ?? null;
        },
        closeAsync: async () => {
          if (harness.closeFailure) {
            const error = harness.closeFailure;
            harness.closeFailure = undefined;
            throw error;
          }
          db.close();
          harness.connections = harness.connections.filter((item) => item !== db);
        }
      };
    })
  };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => harness.legacy.get(key) ?? null),
    removeMany: vi.fn(async (keys: string[]) => {
      for (const key of keys) harness.legacy.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...harness.legacy.keys()])
  }
}));

const topic: Topic = createTestTopic('nodeseek', '1', {
  title: '中文 😀 " \\',
  category: '日常',
  createdAt: '2026-05-18T11:34:13.000Z',
  replyCount: 2
});
const at = '2026-09-10T00:00:00.000Z';
const seed = (data: ReaderData) => {
  harness.legacy.set('reader-data', JSON.stringify(data));
  harness.legacy.set('reader-settings', JSON.stringify(data.settings));
};
const reopen = async () => {
  vi.resetModules();
  return import('./readerDataStore');
};
function withReaderDatabase<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(harness.directory, 'reader-data.db'));
  try {
    return run(db);
  } finally {
    db.close();
  }
}

const inspect = <T>(sql: string): T => withReaderDatabase((db) => db.prepare(sql).get() as T);
const changeStoredValue = (sql: string, value: string) => {
  withReaderDatabase((db) => db.prepare(sql).run(value));
};

function replaceStoredRecord(
  key: string,
  kind: ReaderCollection,
  record: ReaderData[ReaderCollection][string] | string
) {
  withReaderDatabase((db) => {
    const old = db.prepare('SELECT bytes FROM reader_records WHERE kind=? AND key=?').get(kind, key);
    const value = typeof record === 'string' ? record : JSON.stringify(record);
    const bytes = Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(value);
    db.prepare('UPDATE reader_records SET value=?, bytes=? WHERE kind=? AND key=?').run(value, bytes, kind, key);
    db.prepare('UPDATE reader_meta SET bytes=bytes+? WHERE id=1').run(bytes - Number(old?.bytes));
  });
}

function closeTestConnections() {
  for (const connection of harness.connections) connection.close();
  harness.connections = [];
}

function setStoredVersion(version: 1 | 2 | 3) {
  withReaderDatabase((db) => db.exec(`PRAGMA user_version = ${version}`));
}

const privateRecord = {
  topic: {
    ...topic,
    source: 'linuxdo',
    url: 'https://linux.do/t/1',
    title: 'Fixture PM title',
    author: 'Fixture PM author'
  },
  savedAt: at
} satisfies ReaderData['favorites'][string];

async function seedPrivateRecord(data = createEmptyReaderData()) {
  data.favorites['linuxdo:1'] = privateRecord;
  seed(data);
  await (await reopen()).loadReaderState();
  closeTestConnections();
  setStoredVersion(1);
  replaceStoredRecord('linuxdo:1', 'favorites', {
    ...privateRecord,
    topic: { ...privateRecord.topic, isPrivateMessage: true }
  });
  harness.queries = [];
}

it('keeps source edits scoped to their named sites after a previous settings transaction rolls back', async () => {
  const store = await reopen();
  await store.loadReaderState();
  harness.fail.push('UPDATE reader_meta');
  const results = await Promise.allSettled([
    store.commitReaderCommand({
      type: 'settings',
      patch: { kind: 'set-source-enabled', source: 'v2ex', enabled: false }
    }),
    store.commitReaderCommand({
      type: 'settings',
      patch: { kind: 'set-source-enabled', source: 'linuxdo', enabled: false }
    }),
    store.commitReaderCommand({ type: 'settings', patch: { kind: 'move-source', source: 'linuxdo', offset: -1 } }),
    store.commitReaderCommand({
      type: 'settings',
      patch: {
        kind: 'drop-source',
        source: 'v2ex',
        target: 'yaohuo',
        fromOrder: ['linuxdo', 'v2ex', 'nodeseek', 'yaohuo']
      }
    }),
    store.commitReaderCommand({
      type: 'settings',
      patch: {
        kind: 'drop-source',
        source: 'v2ex',
        target: 'nodeseek',
        fromOrder: ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo']
      }
    })
  ]);

  expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
  expect((await (await reopen()).loadReaderSettings()).contentSources).toEqual([
    { source: 'linuxdo', enabled: false },
    { source: 'nodeseek', enabled: true },
    { source: 'yaohuo', enabled: true },
    { source: 'v2ex', enabled: true }
  ]);
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  harness.fail = [];
  harness.busyCheckpoint = 0;
  harness.checkpointCalls = 0;
  harness.closeFailure = undefined;
  harness.queries = [];
  harness.pagePlans = [];
  harness.legacy.clear();
  harness.directory = mkdtempSync(join(tmpdir(), 'reader-store-'));
});
afterEach(() => {
  vi.useRealTimers();
  closeTestConnections();
  rmSync(harness.directory, { recursive: true, force: true });
});

describe('reader data storage authority', () => {
  it.each(['regular', 'recovery'] as const)('stores only portable avatar URLs during %s import', async (mode) => {
    const store = await reopen();
    if (mode === 'regular') await store.loadReaderState();
    const data = createEmptyReaderData();
    const expected: Record<string, string> = {};
    for (let i = 1; i <= 64; i++) {
      const avatar = `https://cdn.example.com/avatar-${i % 2}.png`;
      const item = { ...topic, id: String(i), authorAvatar: `${avatar}?private=discard#photo` };
      data.history[topicKey(item)] = { topic: item, savedAt: at };
      expected[topicKey(item)] = avatar;
    }
    const state = await store.importReaderDataBackup(JSON.stringify(data), mode === 'recovery');
    expect(state.counts.history).toBe(64);
    const row = inspect<{ valuesJson: string }>(
      "SELECT json_group_object(key, json_extract(value, '$.topic.authorAvatar')) AS valuesJson FROM reader_records WHERE kind='history'"
    );
    expect(JSON.parse(row.valuesJson)).toEqual(expected);
  });

  it.each(['exported', 'empty'] as const)(
    'retains untimed source topics after merging an %s backup and reopening',
    async (backup) => {
      // sourceUserRead.test.ts owns the parser contract that missing source dates stay unknown.
      const profile: UserDetails = testForumUser('nodeseek', '48872', 'alice');
      const untimed: Topic = {
        ...topic,
        id: '101',
        url: 'https://www.nodeseek.com/post-101-1',
        createdAt: '',
        lastReplyAt: '',
        replyCount: 0
      };
      const store = await reopen();
      await store.loadReaderState();
      await store.commitReaderCommand({ type: 'visit', topic: untimed, at });
      await store.commitReaderCommand({ type: 'favorite', topic: untimed, enabled: true, at });
      await store.commitReaderCommand({ type: 'follow', user: { ...profile, topics: [untimed] }, enabled: true, at });
      const json =
        backup === 'exported' ? await store.exportReaderDataBackup() : JSON.stringify(createEmptyReaderData());
      if (backup === 'exported') {
        const exported: ReaderData = JSON.parse(json);
        expect(exported.favorites['nodeseek:101'].topic.createdAt).toBe('');
        expect(exported.history['nodeseek:101'].topic.createdAt).toBe('');
        expect(exported.followedUsers['nodeseek:48872'].user.topics[0].createdAt).toBe('');
      }
      await store.importReaderDataBackup(json);
      expect((await (await reopen()).loadReaderState()).counts).toEqual({ favorites: 1, history: 1, followedUsers: 1 });
      for (const kind of ['favorites', 'history'] as const) {
        const row = inspect<{ value: string }>(
          `SELECT value FROM reader_records WHERE kind='${kind}' AND key='nodeseek:101'`
        );
        expect(JSON.parse(row.value)).toMatchObject({ savedAt: at, topic: { createdAt: '', replyCount: 0 } });
      }
      const followed = inspect<{ value: string }>(
        "SELECT value FROM reader_records WHERE kind='followedUsers' AND key='nodeseek:48872'"
      );
      expect(JSON.parse(followed.value).user.topics).toMatchObject([{ createdAt: '' }]);
      expect(await store.readHistoryReplyBaseline('nodeseek:101')).toEqual({ replyCount: 0 });
    }
  );

  it('distinguishes missing, zero and known reply baselines without inferring a floor from a count', async () => {
    const store = await reopen();
    await store.loadReaderState();
    expect(await store.readHistoryReplyBaseline(topicKey(topic))).toBeUndefined();
    await store.commitReaderCommand({ type: 'visit', topic: { ...topic, replyCount: 0 }, at });
    expect(await store.readHistoryReplyBaseline(topicKey(topic))).toEqual({ replyCount: 0 });
    await store.commitReaderCommand({ type: 'visit', topic: { ...topic, replyCount: 2, replyWatermark: 7 }, at });
    expect(await store.readHistoryReplyBaseline(topicKey(topic))).toEqual({ replyCount: 2, replyWatermark: 7 });
    const backup = await store.exportReaderDataBackup();
    await store.importReaderDataBackup(backup);
    expect(await store.readHistoryReplyBaseline(topicKey(topic))).toEqual({ replyCount: 2, replyWatermark: 7 });
    await store.commitReaderCommand({ type: 'visit', topic: { ...topic, replyCount: undefined }, at });
    expect(await store.readHistoryReplyBaseline(topicKey(topic))).toEqual({ replyCount: 2, replyWatermark: 7 });
  });

  it.each(['rejected', 'timed-out'])(
    'preserves legacy data after a %s settings read and restores the settings on retry',
    async (failure) => {
      if (failure === 'timed-out') vi.useFakeTimers();
      const data = createEmptyReaderData();
      data.settings.fontScale = 1.2;
      data.history[topicKey(topic)] = { topic, savedAt: at };
      seed(data);
      const settings: ReaderData['settings'] = { ...data.settings, fontScale: 1.3, theme: 'dark' };
      settings.contentSources = settings.contentSources.map((item) => ({
        ...item,
        enabled: item.source !== 'linuxdo'
      }));
      harness.legacy.set('reader-settings', JSON.stringify(settings));
      const storage = (await import('@react-native-async-storage/async-storage')).default;
      let resolveSettings: ((value: string) => void) | undefined;
      vi.mocked(storage.getItem).mockImplementationOnce(async () => JSON.stringify(data));
      if (failure === 'rejected') vi.mocked(storage.getItem).mockRejectedValueOnce(new Error('settings read failed'));
      else
        vi.mocked(storage.getItem).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSettings = resolve;
            })
        );
      const store = await reopen();
      const loading = store.loadReaderState().then(
        () => undefined,
        (error: unknown) => error
      );
      if (failure === 'timed-out') await vi.advanceTimersByTimeAsync(3_000);
      const error = await loading;
      resolveSettings?.(JSON.stringify({ ...settings, fontScale: 1.1 }));
      expect(error).toMatchObject({ message: failure === 'rejected' ? 'settings read failed' : '旧资料存储读取超时' });
      expect(harness.legacy.size).toBe(2);
      expect(inspect('SELECT count(*) AS count FROM reader_meta')).toEqual({ count: 0 });
      expect(await store.loadReaderState()).toMatchObject({ counts: { history: 1 }, settings });
      expect(harness.legacy.size).toBe(0);
      expect((await (await reopen()).loadReaderState()).settings).toEqual(settings);
    }
  );

  it.each([null, '{broken', '[]'])(
    'keeps the established source defaults for missing or malformed legacy settings: %j',
    async (settings) => {
      const data = createEmptyReaderData();
      data.settings.fontScale = 1.2;
      data.settings.contentSources[0].enabled = false;
      seed(data);
      if (settings === null) harness.legacy.delete('reader-settings');
      else harness.legacy.set('reader-settings', settings);
      expect((await (await reopen()).loadReaderState()).settings).toEqual({
        ...data.settings,
        contentSources: createEmptyReaderData().settings.contentSources
      });
      expect(harness.legacy.size).toBe(0);
    }
  );

  it('releases startup and queued reads when the legacy payload read stalls', async () => {
    vi.useFakeTimers();
    const data = createEmptyReaderData();
    data.history[topicKey(topic)] = { topic, savedAt: at };
    seed(data);
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const pending = Promise.withResolvers<string>();
    vi.mocked(storage.getItem).mockImplementationOnce(() => pending.promise);
    const store = await reopen();
    const loadingFailed = vi.fn();
    const settingsLoaded = vi.fn();
    const loading = store.loadReaderState().catch(loadingFailed);
    const queued = store.loadReaderSettings().then(settingsLoaded);
    try {
      await vi.advanceTimersByTimeAsync(3_000);
      expect(loadingFailed).toHaveBeenCalledWith(expect.objectContaining({ message: '旧资料存储读取超时' }));
      expect(settingsLoaded).toHaveBeenCalledWith(data.settings);
    } finally {
      pending.resolve(JSON.stringify(data));
      await Promise.all([loading, queued]);
    }
    expect(harness.legacy.size).toBe(2);
    expect((await store.loadReaderState()).counts.history).toBe(1);
  });

  it('merges readable legacy records and settings when importing after a temporary migration fault', async () => {
    const local = createEmptyReaderData();
    local.history[topicKey(topic)] = { topic, savedAt: at };
    local.settings.fontScale = 1.3;
    seed(local);
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    vi.mocked(storage.getItem)
      .mockResolvedValueOnce(JSON.stringify(local))
      .mockRejectedValueOnce(new Error('settings unavailable'));
    const store = await reopen();
    await expect(store.loadReaderState()).rejects.toThrow('settings unavailable');
    const imported = { ...topic, id: '2' };
    const backup = JSON.stringify({
      version: 2,
      favorites: { [topicKey(imported)]: { topic: imported, savedAt: at } }
    });
    vi.mocked(storage.getItem).mockRejectedValueOnce(new Error('payload temporarily unavailable'));
    await expect(store.importReaderDataBackup(backup, true)).rejects.toThrow('payload temporarily unavailable');
    expect(harness.legacy.size).toBe(2);
    await expect(store.importReaderDataBackup(backup, true)).resolves.toMatchObject({
      history: { [topicKey(topic)]: true },
      favorites: { [topicKey(imported)]: true },
      settings: { fontScale: 1.3 }
    });
    expect(harness.legacy.size).toBe(0);
    expect((await (await reopen()).loadReaderState()).counts).toEqual({ favorites: 1, history: 1, followedUsers: 0 });
  });

  it('preserves legacy keys when the main data read fails and retries without a committed marker', async () => {
    const data = createEmptyReaderData();
    data.settings.fontScale = 1.2;
    seed(data);
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    vi.mocked(storage.getItem).mockRejectedValueOnce(new Error('main read failed'));
    const store = await reopen();
    await expect(store.loadReaderState()).rejects.toThrow('main read failed');
    expect(harness.legacy.size).toBe(2);
    expect(inspect('SELECT count(*) AS count FROM reader_meta')).toEqual({ count: 0 });
    expect((await store.loadReaderState()).settings).toEqual(data.settings);
  });

  it.each(['removeMany', 'getAllKeys'] as const)(
    'releases committed data when legacy %s hangs without a late database write',
    async (method) => {
      vi.useFakeTimers();
      seed(createEmptyReaderData());
      const storage = (await import('@react-native-async-storage/async-storage')).default;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (method === 'removeMany') vi.mocked(storage.removeMany).mockImplementationOnce(() => pending);
      else
        vi.mocked(storage.getAllKeys).mockImplementationOnce(async () => {
          await pending;
          return [];
        });
      const store = await reopen();
      let restored = false;
      const loading = store.loadReaderState().then(() => {
        restored = true;
      });
      await vi.advanceTimersByTimeAsync(3_000);
      try {
        expect(restored).toBe(true);
        expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
        await store.commitReaderCommand({ type: 'visit', topic, at });
      } finally {
        release();
        await loading;
      }
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
      expect((await store.loadReaderState()).counts.history).toBe(1);
      await (await reopen()).loadReaderState();
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
    }
  );
  it.each(['favorites', 'history', 'followedUsers'] as const)(
    'does not resurrect deleted %s after importing excess markers and reopening',
    async (collection) => {
      const local = createEmptyReaderData();
      local.deletedRecords[collection][topicKey(topic)] = '2026-06-02T00:00:00Z';
      seed(local);
      const store = await reopen();
      await store.loadReaderState();
      const incoming = createEmptyReaderData();
      if (collection === 'followedUsers')
        incoming.followedUsers[topicKey(topic)] = {
          user: {
            source: topic.source,
            id: topic.id,
            username: 'alice',
            url: 'https://www.nodeseek.com/space/1',
            topics: []
          },
          followedAt: '2026-06-01T00:00:00Z'
        };
      else incoming[collection][topicKey(topic)] = { topic, savedAt: '2026-06-01T00:00:00Z' };
      for (let index = 0; index < 1000; index++) {
        incoming.deletedRecords[collection][`nodeseek:other-${index}`] = '2026-07-01T00:00:00Z';
      }
      await store.importReaderDataBackup(JSON.stringify(incoming));
      const restored = await reopen();
      await restored.loadReaderState();
      const backup = JSON.parse(await restored.exportReaderDataBackup()) as ReaderData;
      expect(backup[collection][topicKey(topic)]).toBeUndefined();
      expect(Object.keys(backup.deletedRecords[collection])).toHaveLength(1000);
    }
  );

  it('keeps only canonical summaries through favorite, follow, delete and refavorite commands', async () => {
    const store = await reopen();
    await store.loadReaderState();
    const item = {
      ...topic,
      contentHtml: '<p>not stored</p>',
      displayTimeText: '今天',
      authorLevelLabel: 'Lv2',
      accessRequirement: { type: 'level' as const, label: '需等级', detail: 'Lv2' },
      token: 'PRIVATE_TOKEN'
    };
    const user = {
      source: 'linuxdo' as const,
      id: 'alice',
      username: 'alice',
      url: '',
      topics: [],
      levelLabel: 'Lv2',
      token: 'PRIVATE_TOKEN'
    };
    await store.commitReaderCommand({ type: 'favorite', topic: item, enabled: true, at });
    await store.commitReaderCommand({ type: 'follow', user, enabled: true, at });
    await store.commitReaderCommand({ type: 'visit', topic: item, at });
    const first = JSON.parse(await store.exportReaderDataBackup());
    expect(first.favorites['nodeseek:1'].topic).not.toHaveProperty('contentHtml');
    expect(first.favorites['nodeseek:1'].topic.accessRequirement).toEqual(item.accessRequirement);
    expect(first.favorites['nodeseek:1'].topic.authorLevelLabel).toBe('Lv2');
    expect(first.history['nodeseek:1'].topic).not.toHaveProperty('displayTimeText');
    expect(first.followedUsers['linuxdo:alice'].user).toMatchObject({
      id: 'alice',
      url: 'https://linux.do/u/alice',
      levelLabel: 'Lv2'
    });
    expect(JSON.stringify(first)).not.toContain('PRIVATE_TOKEN');
    const later = '2026-09-11T00:00:00.000Z';
    await store.commitReaderCommand({ type: 'favorite', topic, enabled: false, at: later });
    await store.commitReaderCommand({ type: 'follow', user, enabled: false, at: later });
    const deleted = JSON.parse(await store.exportReaderDataBackup());
    expect(deleted.deletedRecords.favorites['nodeseek:1']).toBe(later);
    expect(deleted.deletedRecords.followedUsers['linuxdo:alice']).toBe(later);
    expect(deleted.followedUsers).toEqual({});
    const newest = '2026-09-12T00:00:00.000Z';
    await store.commitReaderCommand({ type: 'favorite', topic, enabled: true, at: newest });
    const restored = JSON.parse(await store.exportReaderDataBackup());
    expect(restored.favorites['nodeseek:1'].savedAt).toBe(newest);
    expect(restored.deletedRecords.favorites['nodeseek:1']).toBeUndefined();
  });

  it('caps new history at the canonical limit and serializes import then clear without restoring deleted entries', async () => {
    const data = createEmptyReaderData();
    for (let index = 0; index < MAX_HISTORY_RECORDS; index++)
      data.history[`nodeseek:${index}`] = {
        topic: { ...topic, id: String(index) },
        savedAt: new Date(Date.UTC(2020, 0, 1, 0, index)).toISOString()
      };
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    await store.commitReaderCommand({ type: 'visit', topic: { ...topic, id: 'newest' }, at });
    const saved = JSON.parse(await store.exportReaderDataBackup());
    expect(Object.keys(saved.history)).toHaveLength(MAX_HISTORY_RECORDS);
    expect(saved.history['nodeseek:0']).toBeUndefined();
    expect(saved.history['nodeseek:newest'].visitCount).toBe(1);
    const imported = store.importReaderDataBackup(JSON.stringify(saved));
    const cleared = store.commitReaderCommand({ type: 'clear-history', at: '2026-09-13T00:00:00.000Z' });
    await Promise.all([imported, cleared]);
    expect((await store.loadReaderState()).counts.history).toBe(0);
  });

  it('clears full history with bounded SQL work while retaining the same deletion window after reopen', async () => {
    const data = createEmptyReaderData();
    for (let i = 0; i < MAX_HISTORY_RECORDS; i++)
      data.history[`nodeseek:${i}`] = {
        topic: { ...topic, id: String(i), url: `https://www.nodeseek.com/post-${i}-1` },
        savedAt: at
      };
    data.favorites['nodeseek:kept'] = {
      topic: { ...topic, id: 'kept', url: 'https://www.nodeseek.com/post-kept-1' },
      savedAt: at
    };
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    const db = harness.connections[0]!;
    const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n);
    const before = changes();
    harness.queries = [];
    const change = await store.commitReaderCommand({ type: 'clear-history', at });
    const work = harness.queries.length;
    const writes = changes() - before;
    expect(change.membership).toHaveLength(MAX_HISTORY_RECORDS);
    expect(change.counts).toEqual({ history: 0 });
    const reopened = await reopen();
    const saved: ReaderData = JSON.parse(await reopened.exportReaderDataBackup());
    expect(saved.history).toEqual({});
    expect(saved.favorites).toEqual(data.favorites);
    const expectedKeys = Object.keys(data.history).sort().slice(0, MAX_DELETED_RECORDS);
    expect(Object.keys(saved.deletedRecords.history)).toEqual(expectedKeys);
    expect(Object.values(saved.deletedRecords.history).every((value) => value === at)).toBe(true);
    expect(inspect<{ bytes: number }>('SELECT bytes FROM reader_meta').bytes).toBe(
      Buffer.byteLength(JSON.stringify(saved), 'utf8')
    );
    // Remove the records, persist the retained markers and update metadata and counts.
    expect(writes).toBeLessThanOrEqual(MAX_HISTORY_RECORDS + MAX_DELETED_RECORDS + 2);
    expect(work).toBeLessThanOrEqual(30);
  });

  it.each(['clear-history', 'delete'] as const)(
    'preserves prior marker ordinals and newer deletions across the %s retention boundary',
    async (type) => {
      const data = createEmptyReaderData();
      for (let i = 0; i < MAX_DELETED_RECORDS + 12; i++) {
        const id = String(i);
        data.history[`nodeseek:${id}`] = { topic: { ...topic, id }, savedAt: at };
      }
      const keys = Object.keys(data.history).sort();
      if (type === 'delete') keys.reverse();
      const older = '2026-09-09T00:00:00.000Z';
      const newer = '2026-09-11T00:00:00.000Z';
      const existing = keys.at(-1)!;
      data.deletedRecords.history = { 'v2ex:old': older, 'v2ex:recent': newer, [existing]: older, 'linuxdo:tie': at };
      seed(data);
      const store = await reopen();
      await store.loadReaderState();
      harness.queries = [];
      const change = await store.commitReaderCommand(
        type === 'delete' ? { type, collection: 'history', keys: ['missing', ...keys, keys[0]!], at } : { type, at }
      );
      expect(harness.queries.length).toBeLessThanOrEqual(30);
      expect(change.membership.map(({ key }) => key)).toEqual(keys);
      const saved: ReaderData = JSON.parse(await (await reopen()).exportReaderDataBackup());
      const markers = saved.deletedRecords.history;
      expect(Object.keys(markers)).toEqual([
        'v2ex:recent',
        existing,
        'linuxdo:tie',
        ...keys.slice(0, MAX_DELETED_RECORDS - 3)
      ]);
      expect(markers['v2ex:recent']).toBe(newer);
      expect(markers[existing]).toBe(at);
      expect(inspect<{ bytes: number }>('SELECT bytes FROM reader_meta').bytes).toBe(
        Buffer.byteLength(JSON.stringify(saved))
      );
    }
  );

  it('rolls back a failed bulk deletion and preserves duplicate, missing and existing tombstone semantics', async () => {
    const data = createEmptyReaderData();
    for (let i = 0; i < 103; i++)
      data.history[`nodeseek:${i}`] = {
        topic: { ...topic, id: String(i), url: `https://www.nodeseek.com/post-${i}-1` },
        savedAt: at
      };
    data.deletedRecords.history['nodeseek:1'] = '2026-09-09T00:00:00.000Z';
    data.deletedRecords.history['nodeseek:2'] = at;
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    const keys = ['nodeseek:missing', 'nodeseek:2', ...Object.keys(data.history).reverse(), 'nodeseek:2'];
    harness.fail = ['INSERT INTO reader_deleted'];
    await expect(store.commitReaderCommand({ type: 'delete', collection: 'history', keys, at })).rejects.toThrow(
      'injected'
    );
    expect(JSON.parse(await (await reopen()).exportReaderDataBackup())).toEqual(data);
    const current = await reopen();
    const change = await current.commitReaderCommand({ type: 'delete', collection: 'history', keys, at });
    expect(change.membership).toHaveLength(103);
    const saved: ReaderData = JSON.parse(await current.exportReaderDataBackup());
    expect(saved.history).toEqual({});
    expect(saved.deletedRecords.history).toEqual(Object.fromEntries(Object.keys(data.history).map((key) => [key, at])));
    expect(inspect<{ bytes: number }>('SELECT bytes FROM reader_meta').bytes).toBe(
      Buffer.byteLength(JSON.stringify(saved), 'utf8')
    );
  });
  it('completes a visited topic summary without changing its visit count or exporting account reading fields', async () => {
    const store = await reopen();
    await store.loadReaderState();
    const item = { ...topic, source: 'linuxdo' as const };
    await store.commitReaderCommand({ type: 'visit', topic: item, at });
    await store.commitReaderCommand({
      type: 'topic-summary',
      topic: {
        ...item,
        title: 'loaded',
        replyCount: 9,
        reading: { topicId: item.id, lastReadPostNumber: 8, highestPostNumber: 10 }
      }
    });
    const saved = JSON.parse(await store.exportReaderDataBackup()).history['linuxdo:1'];
    expect(saved).toMatchObject({ savedAt: at, visitCount: 1, topic: { title: 'loaded', replyCount: 9 } });
    expect(saved.topic).not.toHaveProperty('reading');
  });

  it('counts an offline link visit without replacing known history or favorite details', async () => {
    const store = await reopen();
    await store.loadReaderState();
    const known = { ...topic, source: 'linuxdo' as const, url: 'https://linux.do/t/1' };
    const placeholder = parseForumTopicLink(known.url)!;
    await store.commitReaderCommand({ type: 'favorite', topic: known, at, enabled: true });
    const later = '2026-10-01T00:00:00.000Z';
    const visit = { type: 'visit', topic: placeholder, at: later } as const;
    await store.commitReaderCommand(visit);
    await store.commitReaderCommand(visit);
    await store.commitReaderCommand({ type: 'topic-summary', topic: placeholder });
    const snapshot: ReaderData = JSON.parse(await store.exportReaderDataBackup());
    expect(snapshot.favorites['linuxdo:1']).toEqual({ topic: known, savedAt: at });
    expect(snapshot.history['linuxdo:1']).toEqual({ topic: known, savedAt: later, visitCount: 2 });

    const fresh = parseForumTopicLink('https://linux.do/t/2')!;
    await store.commitReaderCommand({ ...visit, topic: fresh });
    const favorite = { ...known, id: fresh.id, url: fresh.url, title: 'Saved from feed' };
    await store.commitReaderCommand({ type: 'favorite', topic: favorite, at, enabled: true });
    await store.commitReaderCommand({ ...visit, topic: fresh });
    const revisited: ReaderData = JSON.parse(await store.exportReaderDataBackup());
    expect(revisited.history['linuxdo:2']).toMatchObject({ topic: favorite, visitCount: 2 });
    expect(revisited.favorites['linuxdo:2']).toEqual({ topic: favorite, savedAt: at });
    await store.commitReaderCommand({ type: 'topic-summary', topic: { ...known, id: '2', title: 'Loaded' } });
    const updated: ReaderData = JSON.parse(await store.exportReaderDataBackup());
    expect(updated.history['linuxdo:2']).toMatchObject({ topic: { title: 'Loaded' }, visitCount: 2, savedAt: later });
  });

  it('uses known history fields when favoriting a titled sparse topic', async () => {
    const store = await reopen();
    const known = {
      ...topic,
      replyCount: 0,
      viewCount: 12,
      lastReplyAt: '2026-05-20T00:00:00.000Z',
      accessRequirement: { type: 'login' as const, label: '登录可见' }
    };
    await store.commitReaderCommand({ type: 'visit', topic: known, at });
    const sparse = { ...topic, title: 'Updated title', createdAt: '', replyCount: undefined, viewCount: 0 };
    await store.commitReaderCommand({ type: 'favorite', topic: sparse, enabled: true, at });
    const backup: ReaderData = JSON.parse(await (await reopen()).exportReaderDataBackup());
    expect(backup.favorites[topicKey(topic)].topic).toMatchObject({
      title: 'Updated title',
      createdAt: known.createdAt,
      lastReplyAt: known.lastReplyAt,
      replyCount: 0,
      viewCount: 0,
      accessRequirement: known.accessRequirement
    });
  });

  it('discards unusable access labels on import and when reading existing records', async () => {
    const store = await reopen();
    await store.loadReaderState();
    const labelValues = [{ text: 'Lv2' }, ['Lv2'], true, '   ', 'x'.repeat(33)];
    const records = Object.fromEntries(
      labelValues.map((label, index) => {
        const entry = { ...topic, id: String(index + 1), accessRequirement: { type: 'level', label } };
        return [`nodeseek:${entry.id}`, { topic: entry, savedAt: at }];
      })
    );
    const imported = await store.importReaderDataBackup(JSON.stringify({ version: 2, favorites: records }));
    expect(imported.counts.favorites).toBe(labelValues.length);
    const exported: ReaderData = JSON.parse(await store.exportReaderDataBackup());
    for (const record of Object.values(exported.favorites)) expect(record.topic.accessRequirement).toBeUndefined();

    for (const [key, record] of Object.entries(records)) replaceStoredRecord(key, 'favorites', JSON.stringify(record));
    const user = testForumUser('nodeseek', '48872', 'alice');
    await store.commitReaderCommand({ type: 'follow', user, enabled: true, at });
    replaceStoredRecord(
      'nodeseek:48872',
      'followedUsers',
      JSON.stringify({
        user: { ...user, topics: Object.values(records).map((record) => record.topic) },
        followedAt: at
      })
    );
    const restarted = await reopen();
    const page = await restarted.queryReaderPage({
      collection: 'favorites',
      sources: ['nodeseek'],
      source: 'all',
      category: 'all'
    });
    expect(page.records).toHaveLength(labelValues.length);
    for (const row of page.records) {
      if (!('topic' in row)) throw new Error('Expected a favorite');
      expect(forumAccessRequirementText(row.topic.accessRequirement)).toBe('');
    }
    const followed = await restarted.queryReaderPage({
      collection: 'followedUsers',
      sources: ['nodeseek'],
      source: 'all',
      category: 'all'
    });
    const row = followed.records[0];
    if (!row || !('user' in row)) throw new Error('Expected a followed user');
    expect(row.user.topics).toHaveLength(labelValues.length);
    for (const entry of row.user.topics) expect(forumAccessRequirementText(entry.accessRequirement)).toBe('');
  });

  it('saturates history visits across import, another visit and a legacy overflow', async () => {
    const key = topicKey(topic);
    const history = { [key]: { topic, savedAt: at, visitCount: Number.MAX_SAFE_INTEGER } };
    const store = await reopen();
    await store.importReaderDataBackup(JSON.stringify({ version: 2, history }));
    const later = '2026-09-11T00:00:00.000Z';
    await store.commitReaderCommand({ type: 'visit', topic, at: later });
    const request = { collection: 'history', sources: ['nodeseek'], source: 'all', category: 'all' } as const;
    const expected = { savedAt: later, visitCount: Number.MAX_SAFE_INTEGER };
    expect((await store.queryReaderPage(request)).records).toMatchObject([expected]);
    const backup = await store.exportReaderDataBackup();
    expect(JSON.parse(backup).history[key]).toMatchObject(expected);
    replaceStoredRecord(key, 'history', { topic, savedAt: later, visitCount: Number.MAX_SAFE_INTEGER + 1 });
    const restarted = await reopen();
    expect((await restarted.queryReaderPage(request)).records).toMatchObject([expected]);
    expect(JSON.parse(await restarted.exportReaderDataBackup()).history[key]).toMatchObject(expected);
    await restarted.importReaderDataBackup(backup);
    await restarted.commitReaderCommand({ type: 'visit', topic, at: later });
    expect(JSON.parse(await restarted.exportReaderDataBackup()).history[key]).toMatchObject(expected);
    replaceStoredRecord(key, 'history', { topic, savedAt: later, visitCount: Number.MAX_SAFE_INTEGER + 3 });
    await expect(restarted.exportReaderDataBackup()).rejects.toThrow('本机主题记录无法完整迁移');
  });

  it.each([false, true])('merges a sparse backup over SQLite history (recovery=%s)', async (recovery) => {
    const store = await reopen();
    const known = { ...topic, accessRequirement: { type: 'login' as const, label: '登录可见' }, replyCount: 7 };
    await store.commitReaderCommand({ type: 'visit', topic: known, at });
    await store.commitReaderCommand({ type: 'visit', topic: known, at });
    const explicitZero = { ...known, id: '98' };
    const removed = { ...known, id: '99' };
    await store.commitReaderCommand({ type: 'favorite', topic: removed, enabled: true, at });
    const later = '2026-12-01T00:00:00.000Z';
    await store.commitReaderCommand({ type: 'favorite', topic: removed, enabled: false, at: later });
    const incoming = createEmptyReaderData();
    incoming.history[topicKey(topic)] = {
      topic: { ...topic, title: 'Restored title', createdAt: '', replyCount: 0 },
      savedAt: later
    };
    incoming.history[topicKey(explicitZero)] = { topic: explicitZero, savedAt: later, visitCount: 0 };
    incoming.favorites[topicKey(removed)] = { topic: removed, savedAt: at };
    incoming.history['linuxdo:100'] = {
      topic: { ...topic, source: 'linuxdo', id: '100', isPrivateMessage: true },
      savedAt: later
    };
    await (await reopen()).importReaderDataBackup(JSON.stringify(incoming), recovery);
    const backup: ReaderData = JSON.parse(await (await reopen()).exportReaderDataBackup());
    expect(backup.history[topicKey(topic)]).toMatchObject({
      savedAt: later,
      visitCount: 2,
      topic: {
        title: 'Restored title',
        replyCount: 0,
        createdAt: known.createdAt,
        accessRequirement: known.accessRequirement
      }
    });
    expect(backup.history[topicKey(explicitZero)].visitCount).toBe(0);
    expect(backup.history['linuxdo:100']).toBeUndefined();
    expect(backup.favorites[topicKey(removed)]).toBeUndefined();
    expect(backup.deletedRecords.favorites[topicKey(removed)]).toBe(later);
  });

  it.each([
    ['v2ex', 'https://www.v2ex.com/t/1'],
    ['linuxdo', 'https://linux.do/t/1'],
    ['nodeseek', 'https://www.nodeseek.com/post-1-1'],
    ['yaohuo', 'https://www.yaohuo.me/bbs-1.html']
  ] as const)(
    'keeps %s publication time unknown through offline reopen and fills it from detail',
    async (source, url) => {
      const store = await reopen();
      const stub = parseForumTopicLink(url)!;
      await store.commitReaderCommand({ type: 'visit', topic: stub, at });
      const restarted = await reopen();
      const later = '2026-10-01T00:00:00.000Z';
      await restarted.commitReaderCommand({ type: 'visit', topic: stub, at: later });
      const before: ReaderData = JSON.parse(await restarted.exportReaderDataBackup());
      expect(before.history[`${source}:1`]).toMatchObject({ visitCount: 2, savedAt: later, topic: { createdAt: '' } });

      const opening = { ...topic, source, url, title: 'Old topic loaded' };
      await restarted.commitReaderCommand({ type: 'topic-summary', topic: opening });
      const after: ReaderData = JSON.parse(await restarted.exportReaderDataBackup());
      expect(after.history[`${source}:1`]).toMatchObject({
        visitCount: 2,
        savedAt: later,
        topic: { createdAt: opening.createdAt }
      });
    }
  );

  it('does not trim grandfathered deletion markers when deletion changes no record', async () => {
    const data = createEmptyReaderData();
    for (let i = 0; i < 1002; i++) data.deletedRecords.history[`nodeseek:${i}`] = at;
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    harness.queries = [];
    await store.commitReaderCommand({ type: 'delete', collection: 'history', keys: ['nodeseek:absent'], at });
    await store.commitReaderCommand({ type: 'clear-history', at });
    expect(harness.queries.some((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false);
    expect(JSON.parse(await store.exportReaderDataBackup())).toEqual(data);
  });

  it.each(['2026-05-18T11:34:13.000Z', ''])(
    'migrates complete records with publication date %j and keeps unrelated legacy keys',
    async (createdAt) => {
      const data = createEmptyReaderData();
      const item = { ...topic, createdAt };
      data.history[topicKey(item)] = { topic: item, savedAt: at, visitCount: 12 };
      data.favorites[topicKey(item)] = { topic: { ...item, title: '独立收藏快照' }, savedAt: '2025-01-01T00:00:00Z' };
      data.deletedRecords.history['nodeseek:deleted'] = at;
      seed(data);
      harness.legacy.set('session-marker', 'preserved');
      const store = await reopen();
      const state = await store.loadReaderState();
      expect(state.history).toEqual({ 'nodeseek:1': true });
      expect(JSON.parse(await store.exportReaderDataBackup())).toEqual(data);
      expect([...harness.legacy.keys()]).toEqual(['session-marker']);
      const storage = (await import('@react-native-async-storage/async-storage')).default;
      vi.mocked(storage.getItem).mockClear();
      await (await reopen()).loadReaderState();
      expect(storage.getItem).not.toHaveBeenCalled();
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
    }
  );

  it('rolls back a failed migration and retains both legacy keys for retry', async () => {
    const data = createEmptyReaderData();
    data.history[topicKey(topic)] = { topic, savedAt: at };
    seed(data);
    harness.fail = ['INSERT INTO reader_records'];
    const store = await reopen();
    await expect(store.loadReaderState()).rejects.toThrow('injected');
    expect(harness.legacy.size).toBe(2);
    expect(inspect('SELECT count(*) AS count FROM reader_meta')).toEqual({ count: 0 });
    await expect(store.loadReaderState()).resolves.toMatchObject({ counts: { history: 1 } });
  });

  it.each(['null', '[]', '"not settings"'])(
    'rejects committed settings encoded as %s during startup',
    async (value) => {
      await (await reopen()).loadReaderState();
      changeStoredValue('UPDATE reader_meta SET settings=? WHERE id=1', value);

      const restarted = await reopen();
      await expect(restarted.loadReaderSettings()).rejects.toThrow('本机资料设置格式无效');
      await expect(restarted.loadReaderState()).rejects.toThrow('本机资料设置格式无效');
      expect(inspect('SELECT settings FROM reader_meta')).toEqual({ settings: value });
    }
  );

  it('restores omitted fields from the reader defaults for an older SQLite settings object', async () => {
    await (await reopen()).loadReaderState();
    changeStoredValue('UPDATE reader_meta SET settings=? WHERE id=1', '{"fontScale":1.3}');

    const expected = { ...createEmptyReaderData().settings, fontFamily: 'system', fontScale: 1.3, uiFontScale: 1.3 };
    const restarted = await reopen();
    await expect(restarted.loadReaderSettings()).resolves.toEqual(expected);
    await expect(restarted.loadReaderState()).resolves.toMatchObject({ settings: expected });
  });

  it('commits migrated typography from an old reader-data snapshot without reader-settings', async () => {
    harness.legacy.set(
      'reader-data',
      JSON.stringify({ ...createEmptyReaderData(), settings: { fontScale: 1.3, fontFamily: 'serif' } })
    );
    const store = await reopen();
    await expect(store.loadReaderState()).resolves.toMatchObject({
      settings: { fontScale: 1.3, fontFamily: 'system', uiFontFamily: 'app', uiFontScale: 1.3 }
    });
    expect(harness.legacy.has('reader-data')).toBe(false);
    await expect((await reopen()).loadReaderSettings()).resolves.toMatchObject({
      fontScale: 1.3,
      fontFamily: 'system',
      uiFontScale: 1.3
    });
  });

  it('inherits a complete old backup on a fresh SQLite database and preserves an explicit UI size on reimport', async () => {
    const oldBackup = JSON.stringify({
      ...createEmptyReaderData(),
      settings: {
        listDensity: 'standard',
        theme: 'light',
        fontScale: 1.3,
        lineHeight: 'standard',
        contentWidth: 'standard',
        fontFamily: 'sans'
      }
    });
    const store = await reopen();
    await expect(store.importReaderDataBackup(oldBackup)).resolves.toMatchObject({
      settings: { fontScale: 1.3, uiFontScale: 1.3, fontFamily: 'system' }
    });
    await store.commitReaderCommand({ type: 'settings', patch: { uiFontScale: 1 } });
    await expect(store.importReaderDataBackup(oldBackup)).resolves.toMatchObject({
      settings: { fontScale: 1.3, uiFontScale: 1, fontFamily: 'system' }
    });
  });

  it.each(['invalid JSON', '{"topic":{},"savedAt":"2026-09-10T00:00:00.000Z"}'])(
    'keeps the legacy copy while pending migration verification finds an invalid committed history payload %s',
    async (value) => {
      const original = createEmptyReaderData();
      original.history[topicKey(topic)] = { topic, savedAt: at };
      seed(original);
      harness.fail = ['BEGIN DEFERRED'];
      await expect((await reopen()).loadReaderState()).rejects.toThrow('injected');
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
      changeStoredValue("UPDATE reader_records SET value=? WHERE kind='history'", value);

      const restarted = await reopen();
      await expect(restarted.loadReaderState()).rejects.toThrow();
      expect(harness.legacy.get('reader-data')).toBe(JSON.stringify(original));
      expect(harness.legacy.get('reader-settings')).toBe(JSON.stringify(original.settings));
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
    }
  );

  it.each(['cold records', 'cold settings', 'ordinary records'] as const)(
    'keeps committed data and any legacy copy when %s finds invalid stored history',
    async (mode) => {
      const original = createEmptyReaderData();
      original.history[topicKey(topic)] = { topic, savedAt: at };
      seed(original);
      const cold = mode !== 'ordinary records';
      if (cold) {
        harness.fail = ['BEGIN DEFERRED'];
        await expect((await reopen()).loadReaderState()).rejects.toThrow('injected');
      } else {
        await (await reopen()).loadReaderState();
      }
      const invalid = '{"topic":{},"savedAt":"2026-09-10T00:00:00.000Z"}';
      changeStoredValue("UPDATE reader_records SET value=? WHERE kind='history'", invalid);

      const restarted = await reopen();
      if (cold) await expect(restarted.loadReaderState()).rejects.toThrow('完整迁移');
      const incoming = createEmptyReaderData();
      incoming.settings.fontScale = 1.3;
      const backup = mode === 'cold settings' ? { version: 2, settings: { fontScale: 1.3 } } : incoming;

      await expect(restarted.importReaderDataBackup(JSON.stringify(backup), cold)).rejects.toThrow('完整迁移');
      expect(
        inspect("SELECT status, settings, value FROM reader_meta JOIN reader_records WHERE kind='history'")
      ).toEqual({
        status: cold ? 'cleanup_pending' : 'ready',
        settings: JSON.stringify(original.settings),
        value: invalid
      });
      expect(harness.legacy.get('reader-data')).toBe(cold ? JSON.stringify(original) : undefined);
      expect(harness.legacy.get('reader-settings')).toBe(cold ? JSON.stringify(original.settings) : undefined);
    }
  );

  it('preserves a known title when a titleless V2EX topic is visited, saved or refreshed', async () => {
    const store = await reopen();
    const known = { ...topic, source: 'v2ex' as const, url: 'https://www.v2ex.com/t/1' };
    const incomplete = { ...known, title: '', replyCount: 4 };
    await store.loadReaderState();
    await store.commitReaderCommand({ type: 'visit', topic: known, at });
    await store.commitReaderCommand({ type: 'favorite', topic: incomplete, enabled: true, at });
    await store.commitReaderCommand({ type: 'visit', topic: incomplete, at });
    await store.commitReaderCommand({ type: 'topic-summary', topic: incomplete });
    const data: ReaderData = JSON.parse(await store.exportReaderDataBackup());
    expect(data.favorites['v2ex:1']).toMatchObject({ savedAt: at, topic: { title: known.title, replyCount: 4 } });
    expect(data.history['v2ex:1']).toMatchObject({ savedAt: at, visitCount: 2, topic: { title: known.title } });
  });

  it.each(['near', 'over', 'cleanup pending'] as const)(
    'projects titleless SQLite records read-only at %s backup capacity and persists them on import',
    async (capacity) => {
      const original = createEmptyReaderData();
      const siteTopic = { ...topic, source: 'v2ex' as const, url: 'https://www.v2ex.com/t/1', title: 'Known title' };
      original.history['v2ex:1'] = { topic: siteTopic, savedAt: at, visitCount: 8 };
      original.favorites['v2ex:1'] = { topic: siteTopic, savedAt: '2026-09-09T00:00:00.000Z' };
      for (let id = 2; id <= 51; id++) {
        original.history[`v2ex:${id}`] = {
          topic: { ...siteTopic, id: String(id), url: `https://www.v2ex.com/t/${id}` },
          savedAt: at,
          visitCount: 1
        };
      }
      const legacy = original.history['v2ex:2']!;
      const titleByteDelta = 2 * Buffer.byteLength(siteTopic.title) - 2;
      const growth =
        MAX_BACKUP_JSON_BYTES -
        Buffer.byteLength(JSON.stringify(original)) -
        Buffer.byteLength(',"legacyBody":""') +
        titleByteDelta +
        (capacity === 'near' ? -1 : 1);
      const padded = { ...legacy.topic, legacyBody: 'x'.repeat(growth) };
      legacy.topic = padded;
      seed(original);
      await (await reopen()).loadReaderState();
      for (const id of ['1', '51']) {
        const record = original.history[`v2ex:${id}`]!;
        replaceStoredRecord(`v2ex:${id}`, 'history', { ...record, topic: { ...record.topic, title: ' ' } });
      }
      if (capacity === 'cleanup pending') changeStoredValue('UPDATE reader_meta SET status=?', 'cleanup_pending');
      const raw = () =>
        inspect("SELECT value, ordinal, bytes FROM reader_records WHERE kind='history' AND key='v2ex:51'");
      const meta = () => inspect<{ bytes: number }>('SELECT settings, bytes, nextOrdinal FROM reader_meta');
      const before = { row: raw(), meta: meta() };
      expect(before.meta.bytes).toBe(MAX_BACKUP_JSON_BYTES + (capacity === 'near' ? -1 : 1));

      const ready = await reopen();
      const request = { collection: 'history', sources: ['v2ex'], source: 'v2ex', category: 'all' } as const;
      const requestWithSources = { ...request, sources: [...request.sources] };
      await expect(ready.loadReaderState()).resolves.toMatchObject({ counts: { history: 51, favorites: 1 } });
      const first = await ready.queryReaderPage(requestWithSources);
      expect(first.records).toEqual(Object.values(original.history).slice(0, 50));
      expect(first.next).toBeDefined();
      const last = await ready.queryReaderPage({ ...requestWithSources, after: first.next });
      expect(last.records).toEqual([
        { ...original.history['v2ex:51'], topic: { ...original.history['v2ex:51']!.topic, title: 'V2EX 主题 #51' } }
      ]);
      const backup = await ready.exportReaderDataBackup();
      expect({ row: raw(), meta: meta() }).toEqual(before);
      if (capacity === 'cleanup pending')
        expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
      await ready.importReaderDataBackup(JSON.stringify({ version: 2, history: {} }));
      expect(raw()).toMatchObject({ value: expect.stringContaining('V2EX 主题 #51') });
      expect(meta().bytes).toBeLessThan(before.meta.bytes);
      expect(await (await reopen()).exportReaderDataBackup()).toBe(backup);
    }
  );

  it.each([false, true])('accepts whitespace-only AsyncStorage titles in recovery=%s', async (recovery) => {
    const original = createEmptyReaderData();
    original.history['nodeseek:1'] = { topic: { ...topic, title: ' ' }, savedAt: at, visitCount: 8 };
    original.favorites['nodeseek:1'] = { topic, savedAt: at };
    seed(original);
    const store = await reopen();
    if (recovery) await store.importReaderDataBackup(JSON.stringify({ version: 2, history: {} }), true);
    else await store.loadReaderState();
    expect(JSON.parse(await (await reopen()).exportReaderDataBackup()).history['nodeseek:1']).toMatchObject({
      topic: { title: topic.title },
      visitCount: 8
    });
    expect(harness.legacy.has('reader-data')).toBe(false);
  });

  it('rejects private topic commands and backup records before they enter the shared Library', async () => {
    const store = await reopen();
    const privateTopic: Topic = { ...topic, source: 'linuxdo', url: 'https://linux.do/t/1', isPrivateMessage: true };
    const original = createEmptyReaderData();
    original.history['linuxdo:1'] = { topic: privateTopic, savedAt: at };
    original.favorites['linuxdo:1'] = { topic: privateTopic, savedAt: at };
    await store.loadReaderState();
    await store.commitReaderCommand({ type: 'visit', topic: privateTopic, at });
    await store.commitReaderCommand({ type: 'favorite', topic: privateTopic, enabled: true, at });
    await store.commitReaderCommand({ type: 'topic-summary', topic: privateTopic });
    expect(await store.loadReaderState()).toMatchObject({ counts: { history: 0, favorites: 0 } });
    await store.importReaderDataBackup(JSON.stringify(original));
    const reopened = await reopen();
    for (const collection of ['history', 'favorites'] as const) {
      expect(
        await reopened.queryReaderPage({ collection, sources: ['linuxdo'], source: 'linuxdo', category: 'all' })
      ).toEqual({ records: [] });
    }
    expect(inspect('SELECT COUNT(*) AS count FROM reader_records')).toEqual({ count: 0 });
  });

  it.each(['AsyncStorage', 1, 2] as const)(
    'scrubs private topics from followed users migrated from %s',
    async (from) => {
      const data = createEmptyReaderData();
      const publicTopic = {
        ...privateRecord.topic,
        id: '2',
        author: 'alice',
        title: '公开主题 🔖',
        url: 'https://linux.do/t/2'
      };
      const secondTopic = { ...publicTopic, id: '3', url: 'https://linux.do/t/3', isPrivateMessage: false };
      const followed = {
        user: {
          source: 'linuxdo',
          id: 'alice',
          username: 'alice',
          url: 'https://linux.do/u/alice',
          topics: [publicTopic, secondTopic],
          legacyLabel: '保留原字段'
        },
        followedAt: at
      } satisfies ReaderData['followedUsers'][string] & { user: { legacyLabel: string } };
      const legacy = {
        ...followed,
        user: {
          ...followed.user,
          topics: [publicTopic, { ...privateRecord.topic, isPrivateMessage: true }, secondTopic]
        }
      };
      const other = {
        ...followed,
        user: { ...followed.user, id: 'bob', username: 'bob', url: 'https://linux.do/u/bob', topics: [] }
      };
      data.followedUsers = { 'linuxdo:alice': from === 'AsyncStorage' ? legacy : followed, 'linuxdo:bob': other };
      seed(data);

      const aliceRow =
        "SELECT value, ordinal, bytes FROM reader_records WHERE kind='followedUsers' AND key='linuxdo:alice'";
      const bobRow =
        "SELECT value, ordinal, bytes FROM reader_records WHERE kind='followedUsers' AND key='linuxdo:bob'";
      let before: { alice: { ordinal: number }; bob: unknown } | undefined;
      if (from !== 'AsyncStorage') {
        await (await reopen()).loadReaderState();
        closeTestConnections();
        replaceStoredRecord('linuxdo:alice', 'followedUsers', legacy);
        replaceStoredRecord('linuxdo:bob', 'followedUsers', JSON.stringify(other, null, 2));
        setStoredVersion(from);
        before = { alice: inspect(aliceRow), bob: inspect(bobRow) };
      }

      const store = await reopen();
      await expect(store.loadReaderState()).resolves.toMatchObject({ counts: { followedUsers: 2 } });
      const alice = inspect<{ value: string; ordinal: number }>(aliceRow);
      expect(JSON.parse(alice.value)).toEqual(followed);
      if (before) {
        expect(alice.ordinal).toBe(before.alice.ordinal);
        expect(inspect(bobRow)).toEqual(before.bob);
      }
      expect(inspect('PRAGMA user_version')).toEqual({ user_version: 4 });
      expect(inspect('SELECT COUNT(*) AS count FROM reader_deleted')).toEqual({ count: 0 });
      closeTestConnections();

      const restarted = await reopen();
      const page = await restarted.queryReaderPage({
        collection: 'followedUsers',
        sources: ['linuxdo'],
        source: 'linuxdo',
        category: 'all'
      });
      expect(page.records).toEqual([followed, other]);
      const exportJson = await restarted.exportReaderDataBackup();
      expect(exportJson).not.toContain(privateRecord.topic.title);
      expect(JSON.parse(exportJson)).toMatchObject({ version: 2 });
      const bob = inspect<{ value: string }>(bobRow);
      data.followedUsers['linuxdo:alice'] = followed;
      const rawBytes =
        Buffer.byteLength(JSON.stringify(data)) +
        Buffer.byteLength(bob.value) -
        Buffer.byteLength(JSON.stringify(other));
      expect(inspect('SELECT bytes FROM reader_meta')).toEqual({ bytes: rawBytes });
      expect(readFileSync(join(harness.directory, 'reader-data.db')).includes(privateRecord.topic.title)).toBe(false);
    }
  );

  it.each(['favorite', 'profile'] as const)(
    'scrubs v3 unmarked copies of a topic identified as private in the %s',
    async (marker) => {
      const data = createEmptyReaderData();
      const entry = privateRecord.topic;
      const followed = {
        user: {
          source: 'linuxdo' as const,
          id: 'test',
          username: 'test',
          url: '/u/test',
          topics: [entry, { ...entry, id: '2', title: '保留主题', url: 'https://linux.do/t/2' }]
        },
        followedAt: at
      };
      data.favorites['linuxdo:1'] = privateRecord;
      data.followedUsers['linuxdo:test'] = followed;
      seed(data);
      await (await reopen()).loadReaderState();
      closeTestConnections();
      if (marker === 'favorite')
        replaceStoredRecord('linuxdo:1', 'favorites', {
          ...privateRecord,
          topic: { ...entry, isPrivateMessage: true }
        });
      else
        replaceStoredRecord('linuxdo:test', 'followedUsers', {
          ...followed,
          user: { ...followed.user, topics: [{ ...entry, isPrivateMessage: true }, followed.user.topics[1]!] }
        });
      setStoredVersion(3);
      const store = await reopen();
      expect((await store.loadReaderState()).counts).toEqual({ history: 0, favorites: 0, followedUsers: 1 });
      const saved = JSON.parse(await store.exportReaderDataBackup()) as ReaderData;
      expect(saved.followedUsers['linuxdo:test']?.user.topics.map(({ id }) => id)).toEqual(['2']);
      expect(readFileSync(join(harness.directory, 'reader-data.db')).includes(entry.title)).toBe(false);
      expect((await (await reopen()).loadReaderState()).counts.followedUsers).toBe(1);
    }
  );

  it('rolls back and retries private-topic cleanup across batches of followed users', async () => {
    const data = createEmptyReaderData();
    const ids = Array.from({ length: 151 }, (_, index) => `reader${index}`);
    for (const id of ids) {
      data.followedUsers[`linuxdo:${id}`] = {
        user: { source: 'linuxdo', id, username: id, url: `/u/${id}`, topics: [privateRecord.topic] },
        followedAt: at
      };
    }
    await seedPrivateRecord(data);
    const last = () => inspect("SELECT value, ordinal, bytes FROM reader_records WHERE key='linuxdo:reader150'");
    const before = last();
    const store = await reopen();
    harness.fail.push('UPDATE reader_meta SET bytes');
    await expect(store.loadReaderState()).rejects.toThrow('injected storage failure');
    expect(last()).toEqual(before);
    expect(inspect('PRAGMA user_version')).toEqual({ user_version: 1 });

    harness.queries = [];
    expect((await store.loadReaderState()).counts.followedUsers).toBe(ids.length);
    expect(harness.queries.filter((sql) => /UPDATE reader_records/.test(sql))).toHaveLength(2);
    const saved: ReaderData = JSON.parse(await store.exportReaderDataBackup());
    const users = Object.values(saved.followedUsers).map((record) => record.user);
    expect(users.map((user) => user.id)).toEqual(ids);
    expect(users.every((user) => user.topics.length === 0)).toBe(true);
  });

  it('excludes all copies of a private topic while following a user and removes a matching local favorite during backup restore', async () => {
    const store = await reopen();
    const entry = privateRecord.topic;
    const marked = { ...entry, isPrivateMessage: true };
    const user = { source: 'linuxdo' as const, id: 'test', username: 'test', url: '/u/test', topics: [entry, marked] };
    await store.commitReaderCommand({ type: 'follow', user, enabled: true, at });
    const current = JSON.parse(await store.exportReaderDataBackup()) as ReaderData;
    expect(current.followedUsers['linuxdo:test']?.user.topics).toEqual([]);

    await store.commitReaderCommand({ type: 'favorite', topic: entry, enabled: true, at });
    const incoming = createEmptyReaderData();
    incoming.followedUsers['linuxdo:other'] = {
      user: { ...user, id: 'other', username: 'other', topics: [marked] },
      followedAt: at
    };
    expect((await store.importReaderDataBackup(JSON.stringify(incoming))).counts).toEqual({
      favorites: 0,
      history: 0,
      followedUsers: 2
    });
    const restored = JSON.parse(await (await reopen()).exportReaderDataBackup()) as ReaderData;
    expect(restored.deletedRecords.favorites).toEqual({});
    expect(restored.favorites).toEqual({});
    expect(Object.values(restored.followedUsers).flatMap(({ user }) => user.topics)).toEqual([]);
  });

  it.each([
    { from: 'AsyncStorage', recovery: false },
    { from: 'AsyncStorage', recovery: true },
    { from: 'SQLite v3', recovery: false },
    { from: 'SQLite v3', recovery: true }
  ] as const)(
    'carries a private topic identified in $from through a cold backup merge (recovery=$recovery)',
    async ({ from, recovery }) => {
      const local = createEmptyReaderData();
      local.favorites['linuxdo:1'] = privateRecord;
      const marked = { ...privateRecord, topic: { ...privateRecord.topic, isPrivateMessage: true } };
      if (from === 'AsyncStorage') {
        local.favorites['linuxdo:1'] = marked;
        seed(local);
      } else {
        seed(local);
        await (await reopen()).loadReaderState();
        closeTestConnections();
        replaceStoredRecord('linuxdo:1', 'favorites', marked);
        setStoredVersion(3);
      }
      const incoming = createEmptyReaderData();
      incoming.history['linuxdo:1'] = privateRecord;
      incoming.deletedRecords.favorites['linuxdo:1'] = at;
      const user = {
        source: 'linuxdo' as const,
        id: 'test',
        username: 'test',
        url: '/u/test',
        topics: [privateRecord.topic]
      };
      incoming.followedUsers['linuxdo:test'] = { user, followedAt: at };
      const store = await reopen();
      const imported = await store.importReaderDataBackup(JSON.stringify(incoming), recovery);
      expect(imported.counts).toEqual({ favorites: 0, history: 0, followedUsers: 1 });
      const result: ReaderData = JSON.parse(await store.exportReaderDataBackup());
      expect(result.deletedRecords.favorites).toEqual({});
      expect(result.followedUsers['linuxdo:test']?.user.topics).toEqual([]);
    }
  );

  it.each(['startup', 'import', 'recovery', 'retry', 'read failure'] as const)(
    'uses remaining private markers before finishing a v3 legacy handoff on %s',
    async (entry) => {
      const data = createEmptyReaderData();
      const copy = privateRecord.topic;
      const publicSnapshot = { ...copy, id: '2', title: '保留的公开主题', url: 'https://linux.do/t/2' };
      data.followedUsers['linuxdo:test'] = {
        user: { source: 'linuxdo', id: 'test', username: 'test', url: '/u/test', topics: [copy, publicSnapshot] },
        followedAt: at
      };
      seed(data);
      await (await reopen()).loadReaderState();
      closeTestConnections();
      setStoredVersion(3);
      changeStoredValue('UPDATE reader_meta SET status=?', 'cleanup_pending');
      const legacy = createEmptyReaderData();
      legacy.favorites['linuxdo:1'] = { ...privateRecord, topic: { ...copy, isPrivateMessage: true } };
      legacy.favorites['linuxdo:unrelated'] = { topic: { ...copy, id: 'unrelated' }, savedAt: at };
      seed(legacy);
      let store = await reopen();
      const incoming = createEmptyReaderData();
      incoming.history['linuxdo:1'] = privateRecord;
      incoming.history['nodeseek:1'] = { topic, savedAt: at };
      if (entry === 'retry') {
        harness.fail.push('INSERT INTO reader_records');
        await expect(store.importReaderDataBackup(JSON.stringify(incoming), true)).rejects.toThrow();
        expect(harness.legacy.has('reader-data')).toBe(true);
        expect(inspect('PRAGMA user_version')).toEqual({ user_version: 3 });
        store = await reopen();
      }
      if (entry === 'read failure') {
        const storage = (await import('@react-native-async-storage/async-storage')).default;
        vi.mocked(storage.getItem).mockRejectedValueOnce(new Error('legacy temporarily unavailable'));
        await expect(store.loadReaderState()).rejects.toThrow('legacy temporarily unavailable');
        expect(inspect('PRAGMA user_version')).toEqual({ user_version: 3 });
        expect(harness.legacy.has('reader-data')).toBe(true);
        store = await reopen();
      }
      if (entry === 'startup') await store.loadReaderState();
      else await store.importReaderDataBackup(JSON.stringify(incoming), entry !== 'import');
      const restored: ReaderData = JSON.parse(await store.exportReaderDataBackup());
      expect(restored.followedUsers['linuxdo:test']?.user.topics.map(({ id }) => id)).toEqual(['2']);
      expect(restored.favorites).toEqual({});
      expect(Object.keys(restored.history)).toEqual(entry === 'startup' ? [] : ['nodeseek:1']);
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
      expect(harness.legacy.size).toBe(0);
    }
  );

  it.each(['startup', 'import', 'recovery'] as const)(
    'ignores the obsolete legacy copy once v3 migration is ready on %s',
    async (entry) => {
      const data = createEmptyReaderData();
      data.history['linuxdo:1'] = privateRecord;
      seed(data);
      await (await reopen()).loadReaderState();
      closeTestConnections();
      setStoredVersion(3);
      const stale = createEmptyReaderData();
      stale.favorites['linuxdo:1'] = { ...privateRecord, topic: { ...privateRecord.topic, isPrivateMessage: true } };
      seed(stale);
      const storage = (await import('@react-native-async-storage/async-storage')).default;
      vi.mocked(storage.getItem).mockClear();
      const store = await reopen();
      if (entry === 'startup') await store.loadReaderState();
      else await store.importReaderDataBackup(JSON.stringify(createEmptyReaderData()), entry === 'recovery');
      expect(JSON.parse(await store.exportReaderDataBackup()).history['linuxdo:1']).toBeDefined();
      expect(storage.getItem).not.toHaveBeenCalledWith('reader-data');
      expect(harness.legacy.get('reader-data')).toBe(JSON.stringify(stale));
    }
  );

  it.each([true, false])(
    'can retry a failed cold merge without losing the local private marker (recovery=%s)',
    async (recovery) => {
      await seedPrivateRecord();
      setStoredVersion(3);
      const incoming = createEmptyReaderData();
      incoming.history['linuxdo:1'] = privateRecord;
      incoming.history['nodeseek:1'] = { topic, savedAt: at };
      harness.fail.push('INSERT INTO reader_records');
      const failed = await reopen();
      await expect(failed.importReaderDataBackup(JSON.stringify(incoming), recovery)).rejects.toThrow();
      expect(inspect('PRAGMA user_version')).toEqual({ user_version: 3 });
      const retried = await reopen();
      expect((await retried.importReaderDataBackup(JSON.stringify(incoming), recovery)).counts.history).toBe(1);
      expect(Object.keys(JSON.parse(await retried.exportReaderDataBackup()).history)).toEqual(['nodeseek:1']);
    }
  );

  it('removes private SQLite records and matching cross-collection tombstones and recomputes counts and bytes', async () => {
    const original = createEmptyReaderData();
    const placeholder = parseForumTopicLink('https://linux.do/t/2')!;
    original.history['linuxdo:2'] = { topic: placeholder, savedAt: at, visitCount: 1 };
    original.deletedRecords.history['nodeseek:4'] = at;
    original.deletedRecords.history['linuxdo:1'] = at;
    await seedPrivateRecord(original);
    delete original.favorites['linuxdo:1'];
    delete original.deletedRecords.history['linuxdo:1'];
    const migrated = await reopen();
    expect(await migrated.loadReaderState()).toMatchObject({
      history: { 'linuxdo:2': true },
      favorites: {},
      counts: { history: 1, favorites: 0 }
    });
    expect(harness.queries).toContain('BEGIN IMMEDIATE');
    expect(inspect('SELECT COUNT(*) AS count FROM reader_records')).toEqual({ count: 1 });
    expect(inspect("SELECT records, deleted FROM reader_counts WHERE kind='history'")).toEqual({
      records: 1,
      deleted: 1
    });
    expect(inspect("SELECT records, deleted FROM reader_counts WHERE kind='favorites'")).toEqual({
      records: 0,
      deleted: 0
    });
    expect(inspect('SELECT bytes FROM reader_meta')).toEqual({ bytes: Buffer.byteLength(JSON.stringify(original)) });
    expect(inspect("SELECT key FROM reader_deleted WHERE kind='history'")).toEqual({ key: 'nodeseek:4' });
  });

  it.each([
    ['settings', "UPDATE reader_meta SET settings='[]'"],
    ['record count', "UPDATE reader_counts SET records=0 WHERE kind='favorites'"],
    ['deleted count', "UPDATE reader_counts SET deleted=1 WHERE kind='history'"],
    ['bytes', 'UPDATE reader_meta SET bytes=bytes+1']
  ])('rolls back before writing the private cleanup when %s is corrupt', async (_field, corruption) => {
    await seedPrivateRecord();
    const path = join(harness.directory, 'reader-data.db');
    const corrupt = new DatabaseSync(path);
    corrupt.exec(corruption);
    corrupt.close();
    const before = readFileSync(path);
    for (const recovery of [false, true]) {
      const store = await reopen();
      const opening = recovery
        ? store.importReaderDataBackup('{"version":2,"settings":{}}', true)
        : store.loadReaderState();
      await expect(opening).rejects.toThrow();
      expect(harness.queries).toContain('ROLLBACK');
      expect(
        harness.queries.filter((sql) => /^(?:INSERT|UPDATE|DELETE|VACUUM|PRAGMA user_version\s*=)/i.test(sql))
      ).toEqual([]);
      expect(readFileSync(path).equals(before)).toBe(true);
      expect(harness.connections).toHaveLength(0);
    }
  });

  it.each([
    ['invalid JSON', '{"topic":', 0],
    ['invalid retained history schema', JSON.stringify({ topic: {}, savedAt: at }), 0],
    ['incorrect UTF-8 row bytes', JSON.stringify({ topic, savedAt: at }), -1]
  ])('leaves the v1 database unchanged before PM cleanup with %s', async (_defect, value, byteOffset) => {
    const original = createEmptyReaderData();
    const key = topicKey(topic);
    original.history[key] = { topic, savedAt: at };
    await seedPrivateRecord(original);
    const path = join(harness.directory, 'reader-data.db');
    withReaderDatabase((legacy) => {
      const bytes = Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(value) + byteOffset;
      legacy
        .prepare("UPDATE reader_meta SET bytes=bytes+?-(SELECT bytes FROM reader_records WHERE kind='history')")
        .run(bytes);
      const updated = legacy
        .prepare("UPDATE reader_records SET value=?, bytes=? WHERE kind='history'")
        .run(value, bytes);
      expect(updated.changes).toBe(1);
    });
    const before = readFileSync(path);

    await expect((await reopen()).loadReaderState()).rejects.toThrow();

    expect(harness.queries).toContain('BEGIN IMMEDIATE');
    expect(harness.queries).toContain('ROLLBACK');
    expect(
      harness.queries.filter((sql) =>
        /^(?:INSERT|UPDATE|DELETE|VACUUM|PRAGMA (?:user_version\s*=|wal_checkpoint))/i.test(sql)
      )
    ).toEqual([]);
    expect(inspect('PRAGMA user_version')).toEqual({ user_version: 1 });
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(harness.connections).toHaveLength(0);
  });

  it.each([
    ['__proto__', 'null', false, '删除标记'],
    ['__proto__', JSON.stringify(at), false, '删除标记'],
    ['__proto__', JSON.stringify(at), true, '保留键'],
    ['linuxdo:1', '{', false, 'JSON']
  ])(
    'rolls back v1 PM cleanup for tombstone %s with value %s and matching key=%s',
    async (key, value, matching, error) => {
      await seedPrivateRecord();
      const path = join(harness.directory, 'reader-data.db');
      withReaderDatabase((legacy) => {
        if (matching) {
          // Both keys use the same number of bytes.
          legacy.prepare("UPDATE reader_records SET key=? WHERE kind='favorites' AND key='linuxdo:1'").run(key);
        }
        const bytes = Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(value);
        legacy
          .prepare(
            "INSERT INTO reader_deleted (kind, key, value, time, ordinal, bytes) VALUES ('history', ?, ?, 0, 1, ?)"
          )
          .run(key, value, bytes);
        legacy.exec("UPDATE reader_counts SET deleted=1 WHERE kind='history'");
        legacy.prepare('UPDATE reader_meta SET bytes=bytes+?').run(bytes);
      });
      const before = readFileSync(path);

      await expect((await reopen()).loadReaderState()).rejects.toThrow(error);

      expect(harness.queries).toContain('ROLLBACK');
      expect(
        harness.queries.filter((sql) =>
          /^(?:INSERT|UPDATE|DELETE|VACUUM|PRAGMA (?:user_version\s*=|wal_checkpoint))/i.test(sql)
        )
      ).toEqual([]);
      expect(inspect('PRAGMA user_version')).toEqual({ user_version: 1 });
      expect(readFileSync(path).equals(before)).toBe(true);
      expect(harness.connections).toHaveLength(0);
    }
  );

  it('upgrades a v1 PM database while keeping the retained blank title bytes on disk', async () => {
    const original = createEmptyReaderData();
    const key = topicKey(topic);
    original.history[key] = { topic, savedAt: at };
    await seedPrivateRecord(original);
    replaceStoredRecord(key, 'history', { topic: { ...topic, title: '' }, savedAt: at });
    const before = inspect("SELECT value, bytes FROM reader_records WHERE kind='history'");

    const store = await reopen();
    await expect(store.loadReaderState()).resolves.toMatchObject({ counts: { favorites: 0, history: 1 } });

    expect(harness.queries).toContain('VACUUM');
    expect(harness.queries.filter((sql) => sql === 'PRAGMA wal_checkpoint(TRUNCATE)')).toHaveLength(2);
    expect(inspect('PRAGMA user_version')).toEqual({ user_version: 4 });
    expect(inspect("SELECT value, bytes FROM reader_records WHERE kind='history'")).toEqual(before);
    const page = await store.queryReaderPage({
      collection: 'history',
      sources: ['nodeseek'],
      source: 'nodeseek',
      category: 'all'
    });
    expect(page.records).toMatchObject([{ topic: { title: 'NodeSeek 主题 #1' } }]);
  });

  it.each(['initialization', 'backup recovery'] as const)(
    'upgrades a schema-only v1 database during its first %s',
    async (entry) => {
      await (await reopen()).loadReaderSettings();
      withReaderDatabase((legacy) => {
        expect(legacy.prepare('SELECT COUNT(*) AS count FROM reader_meta').get()).toEqual({ count: 0 });
        legacy.exec('PRAGMA user_version = 1');
      });

      const store = await reopen();
      if (entry === 'initialization') await store.loadReaderState();
      else await store.importReaderDataBackup(JSON.stringify(createEmptyReaderData()), true);

      expect(inspect('PRAGMA user_version')).toEqual({ user_version: 4 });
      expect(harness.queries).toContain('VACUUM');
      expect(harness.queries.filter((sql) => sql === 'PRAGMA wal_checkpoint(TRUNCATE)')).toHaveLength(2);
    }
  );

  it.each(['live PM', 'logically deleted PM', 'PM with a duplicate flag'] as const)(
    'scrubs v1 database pages and WAL with a %s',
    async (legacyState) => {
      await seedPrivateRecord();
      const path = join(harness.directory, 'reader-data.db');
      const wal = `${path}-wal`;
      const legacy = new DatabaseSync(path);
      const updated = { title: 'Updated private fixture title', author: 'Updated private fixture author' };
      try {
        legacy.exec('PRAGMA secure_delete = OFF; PRAGMA wal_autocheckpoint = 0;');
        expect(legacy.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
        expect(readFileSync(path).includes(privateRecord.topic.title)).toBe(true);
        const record = JSON.stringify({
          ...privateRecord,
          topic: { ...privateRecord.topic, ...updated, isPrivateMessage: true }
        });
        const value =
          legacyState === 'PM with a duplicate flag'
            ? record.replace('"isPrivateMessage":true', '"isPrivateMessage":false,"isPrivateMessage":true')
            : record;
        replaceStoredRecord('linuxdo:1', 'favorites', value);
        if (legacyState === 'logically deleted PM') {
          legacy.exec('DELETE FROM reader_records; UPDATE reader_counts SET records=0;');
          legacy
            .prepare('UPDATE reader_meta SET bytes=?')
            .run(Buffer.byteLength(JSON.stringify(createEmptyReaderData())));
        }
        expect(readFileSync(wal).includes(updated.title)).toBe(true);

        const store = await reopen();
        expect(await store.loadReaderState()).toMatchObject({ counts: { favorites: 0 } });
        if (legacyState === 'logically deleted PM') {
          expect(harness.queries.filter((sql) => /^(?:DELETE|UPDATE reader_(?:counts|meta))/i.test(sql))).toEqual([]);
        }
        const binaries = [readFileSync(path), existsSync(wal) ? readFileSync(wal) : Buffer.alloc(0)];
        for (const marker of [privateRecord.topic.title, privateRecord.topic.author, updated.title, updated.author]) {
          expect(
            binaries.some((binary) => binary.includes(marker)),
            marker
          ).toBe(false);
        }
        expect(inspect('PRAGMA user_version')).toEqual({ user_version: 4 });
        expect(binaries[1]).toHaveLength(0);
      } finally {
        legacy.close();
      }
    }
  );

  it.each([
    { version: 1, checkpoint: 1, failure: 'interrupted' },
    { version: 1, checkpoint: 1, failure: 'busy' },
    { version: 1, checkpoint: 2, failure: 'busy' },
    { version: 2, checkpoint: 2, failure: 'busy' }
  ] as const)(
    'retries the physical scrub of v$version after $failure checkpoint $checkpoint',
    async ({ version, checkpoint, failure }) => {
      await seedPrivateRecord();
      if (version !== 1) setStoredVersion(version);
      changeStoredValue('UPDATE reader_meta SET status=?', 'cleanup_pending');
      if (failure === 'interrupted') harness.fail.push('PRAGMA wal_checkpoint(TRUNCATE)');
      else harness.busyCheckpoint = checkpoint;

      await expect((await reopen()).loadReaderState()).rejects.toThrow();
      expect(inspect('PRAGMA user_version')).toEqual({ user_version: version });
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
      expect(inspect('SELECT COUNT(*) AS count FROM reader_records')).toEqual({ count: 0 });
      expect(harness.connections).toHaveLength(0);
      if (checkpoint === 2) {
        expect(harness.queries.slice(-2)).toEqual([
          'PRAGMA wal_checkpoint(TRUNCATE)',
          `PRAGMA user_version = ${version}`
        ]);
      }

      harness.queries.length = 0;
      await expect((await reopen()).loadReaderState()).resolves.toMatchObject({ counts: { favorites: 0 } });
      expect(harness.queries).toContain('VACUUM');
      expect(inspect('PRAGMA user_version')).toEqual({ user_version: 4 });
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
    }
  );

  it('rejects a full export if stored records cannot be represented faithfully', async () => {
    const original = createEmptyReaderData();
    original.history[topicKey(topic)] = { topic, savedAt: at };
    seed(original);
    await (await reopen()).loadReaderState();
    const invalid = '{"topic":{},"savedAt":"2026-09-10T00:00:00.000Z"}';
    changeStoredValue("UPDATE reader_records SET value=? WHERE kind='history'", invalid);
    const ready = await reopen();
    await expect(ready.loadReaderState()).resolves.toMatchObject({ counts: { history: 1 } });

    await expect(ready.exportReaderDataBackup()).rejects.toThrow('完整迁移');
    expect(inspect("SELECT value FROM reader_records WHERE kind='history'")).toEqual({ value: invalid });
  });

  it.each(['history', 'favorites', 'followedUsers'] as const)(
    'rejects an invalid stored %s record as a Library read error',
    async (collection) => {
      const original = createEmptyReaderData();
      const key = topicKey(topic);
      original.history[key] = { topic, savedAt: at };
      original.favorites[key] = { topic, savedAt: at };
      original.followedUsers[key] = {
        user: {
          source: 'nodeseek',
          id: topic.id,
          username: 'alice',
          url: 'https://www.nodeseek.com/space/1',
          topics: []
        },
        followedAt: at
      };
      seed(original);
      await (await reopen()).loadReaderState();
      changeStoredValue(`UPDATE reader_records SET value=? WHERE kind='${collection}'`, 'null');
      const ready = await reopen();
      await expect(ready.loadReaderState()).resolves.toMatchObject({ counts: { [collection]: 1 } });

      await expect(
        ready.queryReaderPage({ collection, sources: ['nodeseek'], source: 'all', category: 'all' })
      ).rejects.toThrow('完整迁移');
      expect(inspect(`SELECT value FROM reader_records WHERE kind='${collection}'`)).toEqual({ value: 'null' });
    }
  );

  it('isolates malformed rows from another source and the healthy preceding page', async () => {
    const original = createEmptyReaderData();
    for (let id = 1; id <= 51; id++) {
      const item = { ...topic, id: String(id) };
      original.history[topicKey(item)] = { topic: item, savedAt: at };
    }
    const other = { ...topic, source: 'v2ex' as const, url: 'https://www.v2ex.com/t/1' };
    original.history[topicKey(other)] = { topic: other, savedAt: at };
    seed(original);
    const ready = await reopen();
    await ready.loadReaderState();
    const change = "UPDATE reader_records SET value=? WHERE kind='history' AND key='nodeseek:51'";
    changeStoredValue(change, '{}');
    const request = { collection: 'history', sources: ['nodeseek'], source: 'all', category: 'all' } as const;

    const first = await ready.queryReaderPage(request);
    expect(first.records).toHaveLength(50);
    expect(first.next).toBeDefined();
    await expect(ready.queryReaderPage({ ...request, sources: ['v2ex'] })).resolves.toEqual({
      records: [original.history[topicKey(other)]]
    });
    const next = { ...request, after: first.next };
    await expect(ready.queryReaderPage(next)).rejects.toThrow('完整迁移');
    expect(inspect("SELECT value FROM reader_records WHERE key='nodeseek:51'")).toEqual({ value: '{}' });

    changeStoredValue(change, JSON.stringify(original.history['nodeseek:51']));
    await expect(ready.queryReaderPage(next)).resolves.toEqual({ records: [original.history['nodeseek:51']] });
  });

  it('rejects an unsupported record instead of dropping it and announcing migration success', async () => {
    const data = createEmptyReaderData();
    data.history['wrong-key'] = { topic, savedAt: at };
    seed(data);
    const store = await reopen();
    await expect(store.loadReaderState()).rejects.toThrow('完整迁移');
    expect(harness.legacy.size).toBe(2);
  });

  it('uses committed data after partial cleanup and retries cleanup once next process', async () => {
    seed(createEmptyReaderData());
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    vi.mocked(storage.removeMany).mockImplementationOnce(async () => {
      harness.legacy.delete('reader-data');
      throw new Error('cleanup failed');
    });
    const store = await reopen();
    await store.loadReaderState();
    expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
    await store.commitReaderCommand({ type: 'visit', topic, at });
    await store.loadReaderState();
    expect(storage.removeMany).toHaveBeenCalledTimes(1);
    const next = await reopen();
    await expect(next.loadReaderState()).resolves.toMatchObject({ counts: { history: 1 } });
    expect(harness.legacy.size).toBe(0);
    expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
  });

  it.each([null, '{broken', '{}', '{"contentSources":[]}'])(
    'does not authorize background sources from missing legacy preferences during recovery: %j',
    async (rawSettings) => {
      harness.legacy.set('reader-data', '{broken');
      if (rawSettings !== null) harness.legacy.set('reader-settings', rawSettings);
      const store = await reopen();
      await expect(store.loadReaderState()).rejects.toThrow();
      await store.withReaderSettings(async (read) => {
        expect((await read()).contentSources.filter(({ enabled }) => enabled)).toEqual([]);
      });
      expect(harness.legacy.get('reader-data')).toBe('{broken');
    }
  );

  it('authorizes only explicit SQLite preferences in a background round while recovery is required', async () => {
    await (await reopen()).loadReaderState();
    changeStoredValue('UPDATE reader_meta SET settings=? WHERE id=1', '{"fontScale":1.3}');
    changeStoredValue('DELETE FROM reader_counts WHERE kind=?', 'history');
    const restarted = await reopen();
    await expect(restarted.loadReaderState()).rejects.toThrow('本机资料计数不完整');
    await restarted.withReaderSettings(async (read) => {
      expect((await read()).contentSources.filter(({ enabled }) => enabled)).toEqual([]);
      const contentSources = [
        { source: 'nodeseek', enabled: true },
        { source: 'linuxdo', enabled: false },
        { source: 'yaohuo', enabled: 'true' }
      ];
      changeStoredValue('UPDATE reader_meta SET settings=? WHERE id=1', JSON.stringify({ contentSources }));
      expect((await read()).contentSources.filter(({ enabled }) => enabled)).toEqual([contentSources[0]]);
    });
  });

  it('reads current database settings in a fresh background lifecycle after legacy cleanup', async () => {
    const store = await reopen();
    await store.loadReaderState();
    await store.commitReaderCommand({
      type: 'settings',
      patch: { fontScale: 1.2, contentSources: [{ source: 'nodeseek', enabled: false }] }
    });
    expect(
      (await (await reopen()).loadReaderSettings()).contentSources.find((item) => item.source === 'nodeseek')?.enabled
    ).toBe(false);
    expect(harness.legacy.size).toBe(0);
  });

  it('rechecks live settings on one cold connection per background round and closes it on failure', async () => {
    const data = createEmptyReaderData();
    seed(data);
    const store = await reopen();
    await expect(
      store.withReaderSettings(async (read) => {
        expect((await read()).fontScale).toBe(data.settings.fontScale);
        data.settings.fontScale = 1.2;
        seed(data);
        expect((await read()).fontScale).toBe(1.2);
        throw new Error('background round failed');
      })
    ).rejects.toThrow('background round failed');
    expect(harness.queries.filter((sql) => sql === 'PRAGMA user_version')).toHaveLength(1);
    expect(harness.connections).toHaveLength(0);
    expect(harness.legacy.size).toBe(2);
  });

  it('keeps cold settings reads temporary and shares the initialized owner with queued readers', async () => {
    const data = createEmptyReaderData();
    data.settings.fontScale = 1.2;
    data.history[topicKey(topic)] = { topic, savedAt: at };
    seed(data);
    const store = await reopen();

    expect(await store.loadReaderSettings()).toEqual(data.settings);
    expect(harness.connections).toHaveLength(0);
    expect(harness.legacy.size).toBe(2);
    expect(inspect('SELECT count(*) AS count FROM reader_meta')).toEqual({ count: 0 });

    const [state, settings, page] = await Promise.all([
      store.loadReaderState(),
      store.loadReaderSettings(),
      store.queryReaderPage({ collection: 'history', sources: ['nodeseek'], source: 'all', category: 'all' })
    ]);
    expect(state.counts.history).toBe(1);
    expect(settings).toEqual(data.settings);
    expect(page.records).toMatchObject([{ topic }]);
    expect(harness.connections).toHaveLength(1);
    expect(harness.legacy.size).toBe(0);
  });

  it('allows foreground settings writes during a background round and preserves the foreground connection', async () => {
    const store = await reopen();
    await store.withReaderSettings(async (read) => {
      await read();
      await store.commitReaderCommand({ type: 'settings', patch: { fontScale: 1.2 } });
      expect((await read()).fontScale).toBe(1.2);
    });
    expect(harness.connections).toHaveLength(1);
    const checks = () => harness.queries.filter((sql) => sql === 'PRAGMA user_version').length;
    const before = checks();
    await store.withReaderSettings(async (read) => expect((await read()).fontScale).toBe(1.2));
    expect(checks()).toBe(before);
    expect(harness.connections).toHaveLength(1);
  });

  it.each(['settings', 'history'] as const)(
    'rejects queued and subsequent %s reads after an uncertain write and reopens committed data',
    async (kind) => {
      const data = createEmptyReaderData();
      data.settings.contentSources = data.settings.contentSources.map((item) => ({
        ...item,
        enabled: item.source !== 'nodeseek'
      }));
      data.history[topicKey(topic)] = { topic: { ...topic, replyWatermark: 7 }, savedAt: at };
      seed(data);
      const store = await reopen();
      await store.loadReaderState();
      const read = (owner: typeof store) =>
        kind === 'settings'
          ? owner.loadReaderSettings().then((settings) => settings.contentSources)
          : owner.readHistoryReplyBaseline(topicKey(topic));
      const committed = await read(store);
      harness.fail = ['COMMIT', 'ROLLBACK'];
      const failedWrite = store.commitReaderCommand(
        kind === 'settings'
          ? { type: 'settings', patch: { contentSources: [{ source: 'nodeseek', enabled: true }] } }
          : { type: 'visit', topic: { ...topic, replyCount: 20, replyWatermark: 30 }, at }
      );
      const [write, queuedRead] = await Promise.allSettled([failedWrite, read(store)]);
      expect(write).toMatchObject({ status: 'rejected', reason: { message: '本机资料事务无法确认，已停止修改。' } });
      expect(queuedRead).toMatchObject({
        status: 'rejected',
        reason: { message: '本机资料事务状态不明，请重新启动后恢复。' }
      });
      expect(harness.queries.slice(harness.queries.lastIndexOf('ROLLBACK') + 1)).toEqual([]);
      const queries = [...harness.queries];
      await expect(read(store)).rejects.toThrow('事务状态不明');
      await expect(store.loadReaderState()).rejects.toThrow('事务状态不明');
      expect(harness.queries).toEqual(queries);
      closeTestConnections();
      const next = await reopen();
      expect(await read(next)).toEqual(committed);
      expect(JSON.parse(await next.exportReaderDataBackup())).toEqual(data);
    }
  );

  it.each(['backup export', 'library page'] as const)(
    'publishes a store freeze from a %s and keeps committed data for the next process',
    async (entry) => {
      const data = createEmptyReaderData();
      data.settings.fontScale = 1.25;
      data.history[topicKey(topic)] = { topic: { ...topic, replyWatermark: 5 }, savedAt: at };
      seed(data);
      const store = await reopen();
      await store.loadReaderState();
      const read = () =>
        entry === 'backup export'
          ? store.exportReaderDataBackup()
          : store.queryReaderPage({ collection: 'history', source: 'all', sources: ['nodeseek'], category: 'all' });
      const listener = vi.fn();
      const unsubscribed = vi.fn();
      const unsubscribe = store.subscribeReaderStorageFreeze(listener);
      store.subscribeReaderStorageFreeze(unsubscribed)();

      harness.fail = ['COMMIT'];
      await expect(read()).rejects.toThrow('injected storage failure');
      expect(listener).not.toHaveBeenCalled();
      await expect(read()).resolves.toBeDefined();

      harness.fail = ['COMMIT', 'ROLLBACK'];
      await expect(read()).rejects.toBeInstanceOf(AggregateError);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(unsubscribed).not.toHaveBeenCalled();
      const late = vi.fn();
      store.subscribeReaderStorageFreeze(late)();
      expect(late).toHaveBeenCalledTimes(1);
      unsubscribe();

      const queries = [...harness.queries];
      await expect(store.importReaderDataBackup(JSON.stringify(data), true)).rejects.toThrow('事务状态不明');
      await expect(store.commitReaderCommand({ type: 'settings', patch: { fontScale: 1.5 } })).rejects.toThrow(
        '事务状态不明'
      );
      expect(harness.queries).toEqual(queries);

      closeTestConnections();
      const next = await reopen();
      const nextListener = vi.fn();
      next.subscribeReaderStorageFreeze(nextListener)();
      expect(nextListener).not.toHaveBeenCalled();
      expect(JSON.parse(await next.exportReaderDataBackup())).toEqual(data);
    }
  );

  it.each(['migration', 'cleanup'] as const)(
    'stops direct reads and recovery SQL when %s freezes the first database lifecycle',
    async (phase) => {
      const data = createEmptyReaderData();
      data.history[topicKey(topic)] = { topic, savedAt: at };
      seed(data);
      if (phase === 'migration') harness.fail = ['COMMIT', 'ROLLBACK'];
      else {
        const storage = (await import('@react-native-async-storage/async-storage')).default;
        vi.mocked(storage.removeMany).mockImplementationOnce(async (keys) => {
          for (const key of keys) harness.legacy.delete(key);
          harness.fail = ['COMMIT', 'ROLLBACK'];
        });
      }
      const store = await reopen();
      await expect(store.readHistoryReplyBaseline(topicKey(topic))).rejects.toThrow('事务');
      expect(harness.queries.slice(harness.queries.lastIndexOf('ROLLBACK') + 1)).toEqual([]);
      const queries = [...harness.queries];
      await expect(store.loadReaderSettings()).rejects.toThrow('事务状态不明');
      await expect(store.readHistoryReplyBaseline(topicKey(topic))).rejects.toThrow('事务状态不明');
      await expect(store.importReaderDataBackup(JSON.stringify(data), true)).rejects.toThrow('事务状态不明');
      expect(harness.queries).toEqual(queries);
      closeTestConnections();
      const next = await reopen();
      expect(await next.loadReaderSettings()).toEqual(data.settings);
      expect(await next.readHistoryReplyBaseline(topicKey(topic))).toEqual({ replyCount: topic.replyCount });
      expect(JSON.parse(await next.exportReaderDataBackup())).toEqual(data);
    }
  );

  it('bootstraps a ready v2 database without inspecting history or favorite payloads', async () => {
    const store = await reopen();
    await store.loadReaderState();
    const visited = { ...topic, source: 'v2ex' as const, id: '中文😀\0x\n2' };
    const favorite = { ...visited, id: 'a, " \\ 2' };
    await store.commitReaderCommand({ type: 'visit', topic: visited, at });
    await store.commitReaderCommand({ type: 'favorite', topic: favorite, enabled: true, at });
    closeTestConnections();
    harness.queries = [];
    await expect((await reopen()).loadReaderState()).resolves.toMatchObject({
      history: { [topicKey(visited)]: true },
      favorites: { [topicKey(favorite)]: true },
      counts: { history: 1, favorites: 1 }
    });
    expect(harness.queries.filter((sql) => /\bvalue\b|json_valid|json_type/i.test(sql))).toEqual([]);
  });

  it('keeps distinct history keys with the same prefix when a long key forces a per-row read', async () => {
    const store = await reopen();
    const ids = ['中文😀', '中文😀\0a', '中文😀\0b', 'x'.repeat(257) + '\0end'];
    const topics = ids.map((id) => ({ ...topic, source: 'v2ex' as const, id }));
    for (const item of topics) await store.commitReaderCommand({ type: 'visit', topic: item, at });
    closeTestConnections();

    const state = await (await reopen()).loadReaderState();
    expect(state.counts.history).toBe(topics.length);
    expect(Object.keys(state.history).sort()).toEqual(topics.map(topicKey).sort());
  });

  it.each([
    [256, 1],
    [257, 2]
  ])('restores ordered UTF-8 membership after a failed read with a %i-byte key', async (bytes, reads) => {
    const store = await reopen();
    const escaped = '读者\t😀\n甲';
    const boundary = '中' + 'x'.repeat(bytes - Buffer.byteLength('linuxdo:中'));
    for (const id of [escaped, boundary]) {
      const user: UserDetails = { source: 'linuxdo', id, username: id, url: 'https://linux.do/u/reader' };
      await store.commitReaderCommand({ type: 'follow', user, enabled: true, at });
    }
    closeTestConnections();
    const next = await reopen();
    harness.fail.push('COMMIT');
    await expect(next.loadReaderState()).rejects.toThrow('injected');
    harness.queries = [];
    const state = await next.loadReaderState();
    expect(Object.keys(state.followedUsers)).toEqual([`linuxdo:${boundary}`, `linuxdo:${escaped}`]);
    expect(harness.queries.filter((sql) => /FROM reader_records\b/.test(sql))).toHaveLength(reads);
  });

  it('checks backup counts in a single record scan and refuses to merge over a count mismatch', async () => {
    const store = await reopen();
    await store.commitReaderCommand({ type: 'visit', topic, at });
    harness.queries = [];
    const backup = await store.exportReaderDataBackup();
    expect(harness.queries.filter((sql) => /FROM reader_records\b/.test(sql))).toHaveLength(1);

    const db = harness.connections[0]!;
    db.exec("UPDATE reader_counts SET records=0 WHERE kind='history'");
    const before = db.prepare('SELECT total_changes() AS n').get();
    await expect(store.loadReaderState()).rejects.toThrow('数量核对失败');
    await expect(store.exportReaderDataBackup()).rejects.toThrow('数量核对失败');
    await expect(store.importReaderDataBackup(backup)).rejects.toThrow('数量核对失败');
    expect(db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
  });

  it('reads the unfiltered first page in a single query without counting records', async () => {
    const store = await reopen();
    await store.loadReaderState();
    await store.commitReaderCommand({ type: 'visit', topic, at });
    harness.queries = [];
    const page = await store.queryReaderPage({
      collection: 'history',
      sources: ['nodeseek', 'linuxdo', 'yaohuo', 'v2ex'],
      source: 'all',
      category: 'all'
    });
    expect(page.records).toMatchObject([{ topic: { id: topic.id } }]);
    expect(harness.queries.filter((sql) => /^SELECT/i.test(sql))).toHaveLength(1);
  });

  it('seeks both cursor ranges in the existing index and preserves deleted-boundary paging', async () => {
    const data = createEmptyReaderData();
    for (let index = 0; index < 151; index++) {
      const item = { ...topic, id: String(index) };
      data.history[topicKey(item)] = { topic: item, savedAt: at };
    }
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    const request = {
      collection: 'history',
      sources: ['nodeseek', 'linuxdo', 'yaohuo', 'v2ex'],
      source: 'all',
      category: 'all'
    } satisfies import('@/domain/reader/readerRecordState').ReaderPageRequest;
    const first = await store.queryReaderPage(request);
    expect(first.records.map((record) => 'topic' in record && record.topic.id)).toEqual(
      Array.from({ length: 50 }, (_, index) => String(index))
    );
    expect(first.next).toBeDefined();
    await store.commitReaderCommand({
      type: 'delete',
      collection: 'history',
      keys: ['nodeseek:49', 'nodeseek:51'],
      at
    });
    harness.pagePlans = [];
    harness.queries = [];
    const next = await store.queryReaderPage({ ...request, after: first.next });
    expect(next.records.map((record) => 'topic' in record && record.topic.id)).toEqual(
      Array.from({ length: 51 }, (_, index) => String(index + 50)).filter((id) => id !== '51')
    );
    const plan = harness.pagePlans.flat();
    expect(plan.some((detail) => detail.includes('reader_order') && detail.includes('time=? AND ordinal>?'))).toBe(
      true
    );
    expect(plan.some((detail) => detail.includes('reader_order') && detail.includes('time<?'))).toBe(true);
    expect(harness.queries).toHaveLength(3); // BEGIN, page, COMMIT.
  });

  it('merges enabled source pages in global cursor order without repeating a requested source', async () => {
    const data = createEmptyReaderData();
    const enabled = ['nodeseek', 'linuxdo', 'nodeseek'] as const;
    for (let i = 0; i < 70; i++) {
      const item = { ...topic, source: enabled[i % 2]!, id: String(i) };
      data.history[topicKey(item)] = { topic: item, savedAt: at };
    }
    seed(data);
    const store = await reopen();
    const request = { collection: 'history', sources: enabled, source: 'all', category: 'all' } as const;
    const first = await store.queryReaderPage(request);
    const last = await store.queryReaderPage({ ...request, after: first.next });
    expect([...first.records, ...last.records].map((r) => 'topic' in r && r.topic.id)).toEqual(
      Array.from({ length: 70 }, (_, i) => String(i))
    );
    const only = await store.queryReaderPage({ ...request, source: 'nodeseek' });
    expect(only.records.map((r) => 'topic' in r && r.topic.id)).toEqual(
      Array.from({ length: 35 }, (_, i) => String(i * 2))
    );
  });

  it('merges category keys and legacy labels once in cursor order across both indexes', async () => {
    const data = createEmptyReaderData();
    const category = 'nodeseek:dev';
    const ids = Array.from({ length: 55 }, (_, i) => String(i));
    for (const [i, id] of ids.entries()) {
      const item = {
        ...topic,
        id,
        categoryId: i % 3 === 0 ? 'other' : 'dev',
        category: i % 3 === 1 ? 'Dev' : category
      };
      data.history[topicKey(item)] = { topic: item, savedAt: i < 52 ? at : '2025-01-01T00:00:00Z' };
    }
    data.history['linuxdo:1'] = { topic: { ...topic, source: 'linuxdo', category }, savedAt: at };
    seed(data);
    const store = await reopen();
    const request = { collection: 'history', sources: ['nodeseek'], source: 'all', category } as const;
    const first = await store.queryReaderPage(request);
    const next = await store.queryReaderPage({ ...request, after: first.next });
    expect([...first.records, ...next.records].map((record) => 'topic' in record && record.topic.id)).toEqual(ids);
    expect(next.next).toBeUndefined();
    const plan = harness.pagePlans.at(-1)!;
    for (const index of ['reader_category_order', 'reader_category_label']) {
      expect(plan.some((detail) => detail.includes(index) && detail.includes('time=? AND ordinal>?'))).toBe(true);
      expect(plan.some((detail) => detail.includes(index) && detail.includes('time<?'))).toBe(true);
    }
    await expect(store.queryReaderPage({ ...request, source: 'linuxdo' })).resolves.toEqual({ records: [] });
  });

  it('updates history and existing favorite summary atomically while preserving favorite time', async () => {
    const store = await reopen();
    await store.loadReaderState();
    await store.commitReaderCommand({ type: 'favorite', topic, enabled: true, at });
    await store.commitReaderCommand({ type: 'visit', topic: { ...topic, replyCount: 10 }, at: '2026-09-11T00:00:00Z' });
    let snapshot = JSON.parse(await store.exportReaderDataBackup());
    expect(snapshot.favorites['nodeseek:1'].savedAt).toBe(at);
    expect(snapshot.favorites['nodeseek:1'].topic.replyCount).toBe(10);
    harness.fail = ['COMMIT'];
    await expect(
      store.commitReaderCommand({ type: 'visit', topic: { ...topic, replyCount: 20 }, at: '2026-09-12T00:00:00Z' })
    ).rejects.toThrow();
    snapshot = JSON.parse(await store.exportReaderDataBackup());
    expect(snapshot.history['nodeseek:1'].visitCount).toBe(1);
    expect(snapshot.favorites['nodeseek:1'].topic.replyCount).toBe(10);
  });

  it('reads prior records and deletion markers in one round trip per mutation, even when absent', async () => {
    const store = await reopen();
    await store.loadReaderState();
    const user: UserDetails = testForumUser('nodeseek', '1', 'alice');
    const commands: ReaderCommand[] = [
      { type: 'favorite', topic, enabled: true, at },
      { type: 'follow', user, enabled: true, at },
      { type: 'visit', topic, at },
      { type: 'topic-summary', topic: { ...topic, replyCount: 10 } },
      { type: 'favorite', topic, enabled: false, at },
      { type: 'follow', user, enabled: false, at },
      { type: 'favorite', topic, enabled: false, at },
      { type: 'follow', user, enabled: false, at },
      { type: 'favorite', topic, enabled: true, at },
      { type: 'follow', user, enabled: true, at },
      { type: 'visit', topic, at }
    ];
    for (const command of commands) {
      harness.queries = [];
      await store.commitReaderCommand(command);
      const recordReads = harness.queries.filter((sql) => /^SELECT\b.*\bFROM reader_(?:records|deleted)\b/is.test(sql));
      expect(recordReads).toHaveLength(1);
      const snapshot = await store.exportReaderDataBackup();
      expect(inspect<{ bytes: number }>('SELECT bytes FROM reader_meta').bytes).toBe(Buffer.byteLength(snapshot));
    }
    const saved: ReaderData = JSON.parse(await (await reopen()).exportReaderDataBackup());
    expect(saved.history[topicKey(topic)]).toMatchObject({ topic, savedAt: at, visitCount: 2 });
    expect(saved.favorites[topicKey(topic)]).toMatchObject({ topic, savedAt: at });
    expect(saved.followedUsers['nodeseek:1'].user.id).toBe('1');
    expect(saved.deletedRecords).toEqual(createEmptyReaderData().deletedRecords);
  });

  it('queues export and import among writes without overwriting later commands', async () => {
    const store = await reopen();
    await store.loadReaderState();
    const first = store.commitReaderCommand({ type: 'visit', topic, at });
    const exported = store.exportReaderDataBackup();
    const second = store.commitReaderCommand({ type: 'visit', topic: { ...topic, id: '2' }, at });
    await first;
    expect(Object.keys(JSON.parse(await exported).history)).toEqual(['nodeseek:1']);
    await second;
    const incoming = createEmptyReaderData();
    incoming.favorites['nodeseek:3'] = { topic: { ...topic, id: '3' }, savedAt: at };
    const imported = store.importReaderDataBackup(JSON.stringify(incoming));
    const deleted = store.commitReaderCommand({ type: 'delete', collection: 'favorites', keys: ['nodeseek:3'], at });
    await imported;
    await deleted;
    const final = JSON.parse(await store.exportReaderDataBackup());
    expect(Object.keys(final.history)).toHaveLength(2);
    expect(final.favorites).toEqual({});
    expect(final.deletedRecords.favorites['nodeseek:3']).toBe(at);
  });

  it('persists sanitized backup records and merges local data, settings and identity deletion markers', async () => {
    const local = createEmptyReaderData();
    local.history[topicKey(topic)] = { topic, savedAt: at };
    const ids = ['sidney', 'session-user', 'proxy-reader', 'token-owner'];
    for (const id of ids) {
      local.followedUsers[`v2ex:${id}`] = {
        user: { source: 'v2ex', id, username: id, url: `https://www.v2ex.com/member/${id}`, topics: [] },
        followedAt: '2026-01-01T00:00:00.000Z'
      };
    }
    seed(local);
    const store = await reopen();
    await store.loadReaderState();
    const unsafeTopic = {
      ...topic,
      id: '42',
      authorId: '7',
      url: 'https://user:pass@www.nodeseek.com/post-42-9?unknown_credential=fake-topic#reply',
      authorUrl: 'https://user:pass@www.nodeseek.com/space/7?unknown_credential=fake-author#profile',
      authorAvatar: 'https://user:pass@cdn.example.com/avatar.png?X-Amz-Signature=fake-amz#profile',
      authorization: 'fake-authorization'
    };
    const incoming = {
      ...createEmptyReaderData(),
      favorites: {
        'nodeseek:42': { topic: unsafeTopic, savedAt: at },
        'linuxdo:1': {
          topic: { ...topic, source: 'linuxdo', url: 'https://linux.do/t/slug/1?session=fake-session&safe=1' },
          savedAt: at
        }
      },
      followedUsers: {
        'linuxdo:88': {
          user: {
            source: 'linuxdo',
            id: '88',
            username: 'alice',
            url: 'https://user:pass@linux.do/u/wrong?unknown_credential=fake-profile#profile',
            avatar: 'https://user:pass@cdn.example.com/user.png?Signature=fake-user#profile',
            topics: []
          },
          followedAt: at
        }
      },
      deletedRecords: {
        ...createEmptyReaderData().deletedRecords,
        followedUsers: Object.fromEntries(ids.map((id) => [`v2ex:${id}`, at])),
        subscriptions: { 'v2ex:create': at }
      },
      settings: {
        theme: 'dark',
        contentSources: [{ source: 'linuxdo', enabled: false }],
        token: 'fake-token',
        trackedKeywords: ['linux'],
        blockedKeywords: ['广告'],
        blockedUsers: ['spammer'],
        blockedCategories: ['v2ex:create']
      },
      subscriptions: { 'v2ex:create': { source: 'v2ex', id: 'create' } },
      secret: 'fake-secret'
    };
    await store.importReaderDataBackup(JSON.stringify(incoming));
    const restored = await reopen();
    expect((await restored.loadReaderState()).counts).toEqual({ favorites: 2, history: 1, followedUsers: 1 });
    const { readReaderSnapshot } = await import('./readerDatabase');
    const { openDatabaseAsync } = await import('expo-sqlite');
    const db = await openDatabaseAsync('reader-data.db');
    const saved = await readReaderSnapshot(db);
    await db.closeAsync();

    expect(saved.history).toEqual(local.history);
    expect(saved.favorites['nodeseek:42'].topic).toMatchObject({
      url: 'https://www.nodeseek.com/post-42-1',
      authorUrl: 'https://www.nodeseek.com/space/7',
      authorAvatar: 'https://cdn.example.com/avatar.png'
    });
    expect(saved.favorites['linuxdo:1'].topic.url).toBe('https://linux.do/t/1');
    expect(saved.followedUsers['linuxdo:88'].user).toMatchObject({
      url: 'https://linux.do/u/alice',
      avatar: 'https://cdn.example.com/user.png'
    });
    expect(saved.deletedRecords.followedUsers).toEqual(incoming.deletedRecords.followedUsers);
    expect(saved.settings).toEqual({
      ...local.settings,
      theme: 'dark',
      contentSources: [
        { source: 'linuxdo', enabled: false },
        { source: 'v2ex', enabled: true },
        { source: 'nodeseek', enabled: true },
        { source: 'yaohuo', enabled: true }
      ]
    });
    expect(JSON.stringify(saved)).not.toMatch(/fake-|authorization|subscriptions/);
  });

  it.each(['{broken', '{"version":1}'])('rejects invalid backup %s without changing committed data', async (json) => {
    const store = await reopen();
    await store.loadReaderState();
    await store.commitReaderCommand({ type: 'favorite', topic, enabled: true, at });
    const before = await store.exportReaderDataBackup();
    await expect(async () => store.importReaderDataBackup(json)).rejects.toThrow();
    expect(await (await reopen()).exportReaderDataBackup()).toBe(before);
  });

  it('rolls back a failed bulk backup import before applying later queued writes', async () => {
    const store = await reopen();
    await store.loadReaderState();
    await store.commitReaderCommand({ type: 'favorite', topic, enabled: true, at });
    const incoming = createEmptyReaderData();
    incoming.deletedRecords.favorites[topicKey(topic)] = at;
    incoming.history['nodeseek:2'] = { topic: { ...topic, id: '2' }, savedAt: at };
    harness.fail = ['INSERT INTO reader_records'];
    const imported = store.importReaderDataBackup(JSON.stringify(incoming));
    const later = store.commitReaderCommand({ type: 'visit', topic: { ...topic, id: '3' }, at });
    await expect(imported).rejects.toThrow('injected storage failure');
    await later;
    const final = JSON.parse(await (await reopen()).exportReaderDataBackup());
    expect(Object.keys(final.favorites)).toEqual(['nodeseek:1']);
    expect(final.deletedRecords.favorites).toEqual({});
    expect(Object.keys(final.history)).toEqual(['nodeseek:3']);
  });

  it('leaves SQLite rows untouched on an identical full backup and writes only a newer history entry', async () => {
    const store = await reopen();
    const data = createEmptyReaderData();
    for (let i = 0; i < 128; i++) {
      const item = { ...topic, id: String(i) };
      data.history[topicKey(item)] = { topic: item, savedAt: at };
    }
    data.deletedRecords.favorites['v2ex:7'] = at;
    data.deletedRecords.favorites['v2ex:测试"\\😀'] = at;
    await store.importReaderDataBackup(JSON.stringify(data));
    const backup = await store.exportReaderDataBackup();
    const db = harness.connections[0]!;
    const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n);
    const before = changes();
    harness.queries = [];
    await store.importReaderDataBackup(backup);
    expect(changes() - before).toBe(0);
    // One metadata row for the merge and one for the resulting membership.
    expect(harness.queries.filter((sql) => /FROM reader_meta\b/.test(sql)).length).toBeLessThanOrEqual(2);

    const incoming: ReaderData = JSON.parse(backup);
    incoming.history['nodeseek:70']!.savedAt = '2026-09-11T00:00:00.000Z';
    incoming.history['nodeseek:70']!.topic.title = '更新';
    await store.importReaderDataBackup(JSON.stringify(incoming));
    // Only the changed row and the logical byte count need a write.
    expect(changes() - before).toBe(2);
    const saved = await (await reopen()).exportReaderDataBackup();
    const actual: ReaderData = JSON.parse(saved);
    expect(actual).toEqual(incoming);
    expect(Object.keys(actual.history)).toEqual([
      'nodeseek:70',
      ...Object.keys(incoming.history).filter((key) => key !== 'nodeseek:70')
    ]);
    expect(inspect<{ bytes: number }>('SELECT bytes FROM reader_meta').bytes).toBe(Buffer.byteLength(saved));
  });

  it('rewrites a retained legacy summary when merging removes fields from its stored representation', async () => {
    const data = createEmptyReaderData();
    const legacy = { ...topic, url: 'https://www.nodeseek.com/post-1-8', contentHtml: '<p>legacy body</p>' };
    data.history[topicKey(legacy)] = { topic: legacy, savedAt: at };
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    const stored = () => inspect<{ value: string }>("SELECT value FROM reader_records WHERE kind='history'").value;
    expect(JSON.parse(stored()).topic).toEqual(legacy);
    await store.importReaderDataBackup(JSON.stringify({ version: 2, history: {} }));
    expect(JSON.parse(stored()).topic).toEqual(topic);
    expect(inspect<{ bytes: number }>('SELECT bytes FROM reader_meta').bytes).toBe(
      Buffer.byteLength(await store.exportReaderDataBackup())
    );
  });

  it.each(['complete', 'pending'] as const)(
    'retains a verified cold backup after %s legacy cleanup and accepts later writes',
    async (cleanup) => {
      const incoming = createEmptyReaderData();
      incoming.settings.fontScale = 1.3;
      incoming.history[topicKey(topic)] = { topic, savedAt: at };
      harness.legacy.set('reader-data', '{unreadable');
      const storage = (await import('@react-native-async-storage/async-storage')).default;
      if (cleanup === 'pending') vi.mocked(storage.removeMany).mockRejectedValueOnce(new Error('cleanup failed'));
      const store = await reopen();

      await expect(store.importReaderDataBackup(JSON.stringify(incoming), true)).resolves.toMatchObject({
        settings: { fontScale: 1.3 },
        counts: { history: 1 }
      });
      expect(harness.connections).toHaveLength(1);
      expect(inspect('SELECT status FROM reader_meta')).toEqual({
        status: cleanup === 'pending' ? 'cleanup_pending' : 'ready'
      });
      await store.commitReaderCommand({ type: 'visit', topic: { ...topic, id: '2' }, at });
      expect((await store.loadReaderState()).counts.history).toBe(2);
      expect(await store.loadReaderSettings()).toEqual(incoming.settings);
      const exported = await store.exportReaderDataBackup();
      expect(harness.connections).toHaveLength(1);
      expect(await (await reopen()).exportReaderDataBackup()).toBe(exported);
      expect(harness.legacy.size).toBe(0);
    }
  );

  it('rejects cold backup recovery when cleanup cannot confirm its transaction and reopens committed data', async () => {
    const incoming = createEmptyReaderData();
    incoming.settings.fontScale = 1.3;
    incoming.history[topicKey(topic)] = { topic, savedAt: at };
    harness.legacy.set('reader-data', '{unreadable');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    vi.mocked(storage.removeMany).mockImplementationOnce(async (keys) => {
      for (const key of keys) harness.legacy.delete(key);
      harness.fail = ['COMMIT', 'ROLLBACK'];
    });
    const store = await reopen();

    await expect(store.importReaderDataBackup(JSON.stringify(incoming), true)).rejects.toThrow('事务状态不明');
    expect(harness.connections).toHaveLength(0);
    expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
    expect(harness.queries.slice(harness.queries.lastIndexOf('ROLLBACK') + 1)).toEqual([]);
    const queries = [...harness.queries];
    await expect(store.loadReaderSettings()).rejects.toThrow('事务状态不明');
    await expect(store.readHistoryReplyBaseline(topicKey(topic))).rejects.toThrow('事务状态不明');
    await expect(store.importReaderDataBackup(JSON.stringify(incoming), true)).rejects.toThrow('事务状态不明');
    expect(harness.queries).toEqual(queries);

    const next = await reopen();
    expect((await next.loadReaderState()).settings.fontScale).toBe(1.3);
    expect(JSON.parse(await next.exportReaderDataBackup())).toEqual(incoming);
    expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
  });

  it('preserves cold recovery write and connection-close failures together', async () => {
    const incoming = createEmptyReaderData();
    incoming.history[topicKey(topic)] = { topic, savedAt: at };
    const closeFailure = new Error('injected close failure');
    harness.fail = ['INSERT INTO reader_records'];
    harness.closeFailure = closeFailure;
    const store = await reopen();

    const failure: unknown = await store.importReaderDataBackup(JSON.stringify(incoming), true).catch((error) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error('Missing storage failure details');
    expect(failure.errors).toHaveLength(2);
    expect(failure.errors[0]).toMatchObject({ message: 'injected storage failure' });
    expect(failure.errors[1]).toBe(closeFailure);
    expect(inspect('SELECT count(*) AS count FROM reader_meta')).toEqual({ count: 0 });
  });

  it.each(['favorites', 'history'] as const)(
    'reads the complete local %s taxonomy beyond the first page',
    async (collection) => {
      const data = createEmptyReaderData();
      for (let i = 0; i < 51; i++)
        data[collection][`nodeseek:${i}`] = {
          topic: { ...topic, id: String(i), categoryId: 'dev', category: 'Dev' },
          savedAt: at
        };
      data[collection]['nodeseek:51'] = {
        topic: { ...topic, id: '51', categoryId: 'trade', category: '交易' },
        savedAt: at
      };
      seed(data);
      const store = await reopen();
      await store.loadReaderState();
      const request = { collection, sources: ['nodeseek'] as const, source: 'all' as const, category: 'all' };
      const first = await store.queryReaderPage(request);
      expect(first.records).toHaveLength(50);
      expect(first.records.every((record) => 'topic' in record && record.topic.categoryId === 'dev')).toBe(true);

      await expect(store.queryReaderCategories(request)).resolves.toEqual([
        { source: 'nodeseek', id: 'dev', name: 'Dev' },
        { source: 'nodeseek', id: 'trade', name: '交易' }
      ]);
      const second = await store.queryReaderPage({ ...request, after: first.next });
      expect(second.records.some((record) => 'topic' in record && record.topic.categoryId === 'trade')).toBe(true);
    }
  );

  it('keeps identical category ids from different enabled sources and excludes disabled sources', async () => {
    const data = createEmptyReaderData();
    for (const source of ['nodeseek', 'linuxdo', 'yaohuo'] as const)
      data.history[`${source}:1`] = {
        topic: { ...topic, source, categoryId: 'dev', category: 'Dev' },
        savedAt: at
      };
    data.history['nodeseek:2'] = {
      topic: { ...topic, id: '2', categoryId: 'dev', category: 'Dev' },
      savedAt: at
    };
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    const request = { collection: 'history' as const, sources: ['nodeseek', 'linuxdo'] as const };

    await expect(store.queryReaderCategories(request)).resolves.toEqual([
      { source: 'linuxdo', id: 'dev', name: 'Dev' },
      { source: 'nodeseek', id: 'dev', name: 'Dev' }
    ]);
    await expect(store.queryReaderCategories({ ...request, sources: ['linuxdo', 'nodeseek'] })).resolves.toEqual([
      { source: 'linuxdo', id: 'dev', name: 'Dev' },
      { source: 'nodeseek', id: 'dev', name: 'Dev' }
    ]);
  });

  it('uses stored category labels or ids without including empty identities or another collection', async () => {
    const data = createEmptyReaderData();
    const topics = [
      { ...topic, id: '1', categoryId: 'dev', category: '' },
      { ...topic, id: '2', categoryId: 'dev', category: 'Dev' },
      { ...topic, id: '3', categoryId: 'id-only', category: '' },
      { ...topic, id: '4', categoryId: undefined, category: '日常' },
      { ...topic, id: '5', categoryId: undefined, category: '' }
    ];
    for (const value of topics) data.history[topicKey(value)] = { topic: value, savedAt: at };
    data.favorites['nodeseek:6'] = {
      topic: { ...topic, id: '6', categoryId: 'favorite-only', category: '收藏类别' },
      savedAt: at
    };
    seed(data);
    const store = await reopen();
    await store.loadReaderState();

    await expect(store.queryReaderCategories({ collection: 'history', sources: ['nodeseek'] })).resolves.toEqual([
      { source: 'nodeseek', id: 'dev', name: 'Dev' },
      { source: 'nodeseek', id: 'id-only', name: 'id-only' },
      { source: 'nodeseek', id: '日常', name: '日常' }
    ]);
  });

  it('does not query category metadata for followed users or when every source is disabled', async () => {
    const store = await reopen();
    await store.loadReaderState();
    await store.commitReaderCommand({ type: 'visit', topic, at });
    harness.queries = [];

    await expect(store.queryReaderCategories({ collection: 'followedUsers', sources: ['nodeseek'] })).resolves.toEqual(
      []
    );
    await expect(store.queryReaderCategories({ collection: 'history', sources: [] })).resolves.toEqual([]);
    expect(harness.queries.some((sql) => /FROM reader_records/.test(sql))).toBe(false);
  });

  it('uses the latest recorded nonempty category name after a rename', async () => {
    const store = await reopen();
    for (const [id, category, savedAt] of [
      ['1', '旧名称', '2025-01-01T08:00:00Z'],
      ['4', '同一时间较早写入', '2025-02-01T08:00:00Z'],
      ['2', '新名称', '2025-02-01T08:00:00Z'],
      ['3', '', '2025-03-01T08:00:00Z']
    ] as const) {
      await store.commitReaderCommand({
        type: 'favorite',
        enabled: true,
        at: savedAt,
        topic: { ...topic, id, categoryId: 'same', category }
      });
    }
    for (const sources of [['nodeseek'], ['linuxdo', 'nodeseek', 'v2ex', 'yaohuo']] as const) {
      expect(await store.queryReaderCategories({ collection: 'favorites', sources })).toEqual([
        { source: 'nodeseek', id: 'same', name: '新名称' }
      ]);
    }
  });

  it('clears old access badges in history and favorites when a full readable detail arrives', async () => {
    const store = await reopen();
    const restricted: Topic = { ...topic, accessRequirement: { type: 'permission', label: '需权限' } };
    await store.commitReaderCommand({ type: 'favorite', enabled: true, topic: restricted, at });
    await store.commitReaderCommand({ type: 'visit', topic: restricted, at });
    const detail = { ...topic, contentHtml: '<p>公开正文</p>', replies: [] };
    await store.commitReaderCommand({ type: 'topic-summary', topic: detail });
    const saved: ReaderData = JSON.parse(await store.exportReaderDataBackup());
    for (const collection of ['favorites', 'history'] as const) {
      expect(saved[collection][topicKey(topic)]?.topic).not.toHaveProperty('accessRequirement');
    }
  });

  it('paginates tied timestamps with stable cursors and filters category fallback', async () => {
    const data = createEmptyReaderData();
    for (let i = 0; i < 123; i++) data.history[`nodeseek:${i}`] = { topic: { ...topic, id: String(i) }, savedAt: at };
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    const request = {
      collection: 'history' as const,
      sources: ['nodeseek'] as const,
      source: 'all' as const,
      category: '日常'
    };
    const one = await store.queryReaderPage(request);
    harness.queries = [];
    const two = await store.queryReaderPage({ ...request, after: one.next });
    const three = await store.queryReaderPage({ ...request, after: two.next });
    expect(harness.queries.filter((sql) => /COUNT\s*\(|FROM reader_counts/i.test(sql))).toEqual([]);
    expect([one.records.length, two.records.length, three.records.length]).toEqual([50, 50, 23]);
    expect(three.next).toBeUndefined();
    const records = [...one.records, ...two.records, ...three.records];
    expect(records.map((record) => ('topic' in record ? record.topic.id : ''))).toEqual(
      Array.from({ length: 123 }, (_, i) => String(i))
    );
  });

  it('restores exported over-cap history to a fresh database and shrinks only after explicit deletions', async () => {
    const data = createEmptyReaderData();
    for (let i = 0; i < 5002; i++)
      data.history[`nodeseek:${i}`] = {
        topic: { ...topic, id: String(i) },
        savedAt: new Date(1_700_000_000_000 + i).toISOString()
      };
    seed(data);
    const store = await reopen();
    expect((await store.loadReaderState()).counts.history).toBe(5002);
    const exported = await store.exportReaderDataBackup();
    const sourceDirectory = harness.directory;
    harness.directory = join(sourceDirectory, 'fresh-install');
    mkdirSync(harness.directory);
    try {
      const fresh = await reopen();
      expect((await fresh.loadReaderState()).counts.history).toBe(0);
      expect((await fresh.importReaderDataBackup(exported)).counts.history).toBe(5002);
      expect(JSON.parse(await fresh.exportReaderDataBackup()).history).toEqual(JSON.parse(exported).history);
      await fresh.commitReaderCommand({ type: 'visit', topic: { ...topic, id: 'new' }, at });
      expect((await fresh.loadReaderState()).counts.history).toBe(5002);
      await fresh.commitReaderCommand({
        type: 'delete',
        collection: 'history',
        keys: ['nodeseek:1', 'nodeseek:2'],
        at
      });
      await fresh.commitReaderCommand({ type: 'visit', topic: { ...topic, id: 'another' }, at });
      expect((await fresh.loadReaderState()).counts.history).toBe(5000);
    } finally {
      harness.directory = sourceDirectory;
    }
  });

  it('imports partial settings without reading or replacing record payloads', async () => {
    const data = createEmptyReaderData();
    data.settings.listDensity = 'compact';
    data.history[topicKey(topic)] = { topic, savedAt: at, visitCount: 3 };
    data.deletedRecords.favorites['nodeseek:7'] = at;
    seed(data);
    const store = await reopen();
    await store.loadReaderState();
    harness.queries = [];
    const result = await store.importReaderDataBackup(
      JSON.stringify({
        version: 2,
        settings: { theme: 'dark', listDensity: 'invalid' }
      })
    );
    expect(result.settings).toMatchObject({ theme: 'dark', listDensity: 'compact' });
    expect(
      harness.queries.filter((sql) =>
        /SELECT kind, key, value|(?:INSERT INTO|DELETE FROM|UPDATE) reader_(?:records|deleted)\b/i.test(sql)
      )
    ).toEqual([]);
    const persisted = JSON.parse(await (await reopen()).exportReaderDataBackup());
    expect(persisted.history[topicKey(topic)].visitCount).toBe(3);
    expect(persisted.deletedRecords.favorites['nodeseek:7']).toBe(at);
    expect(persisted.settings).toEqual(result.settings);
  });

  it('maintains exact UTF-8 JSON bytes through a deterministic random operation sequence', async () => {
    const store = await reopen();
    await store.loadReaderState();
    const { readReaderSnapshot } = await import('./readerDatabase');
    const { openDatabaseAsync } = await import('expo-sqlite');
    const readerDb = await openDatabaseAsync('reader-data.db');
    try {
      let random = 42;
      for (let i = 0; i < 120; i++) {
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
        const item = { ...topic, id: `${random % 13}😀"\\` };
        const op = random % 4;
        await store.commitReaderCommand(
          op === 0
            ? { type: 'visit', topic: item, at }
            : op === 1
              ? { type: 'favorite', topic: item, enabled: true, at }
              : op === 2
                ? { type: 'delete', collection: 'history', keys: [topicKey(item)], at }
                : { type: 'favorite', topic: item, enabled: false, at }
        );
        const actual = Buffer.byteLength(JSON.stringify(await readReaderSnapshot(readerDb)), 'utf8');
        const meta = await readerDb.getFirstAsync<{ bytes: number }>('SELECT bytes FROM reader_meta');
        expect(meta?.bytes).toBe(actual);
      }
    } finally {
      await readerDb.closeAsync();
    }
  });
});
