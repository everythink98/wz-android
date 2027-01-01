// @vitest-environment node
import { sqliteParameters } from '../../../tests/helpers/sqliteParameters';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { topicKey } from '@/domain/forum/entityKeys';
import { createReaderCommandQueue } from '@/app/readerCommandQueue';
import {
  createEmptyReaderData,
  isUserFollowed,
  MAX_DELETED_RECORDS,
  MAX_HISTORY_RECORDS,
  MAX_READER_STRING_LENGTH,
  topicSummary,
  type ReaderCollection,
  type ReaderData,
  type ReaderSettings
} from '@/domain/reader/readerData';
import { exportReaderBackupJson, MAX_BACKUP_JSON_BYTES } from '@/domain/reader/readerBackup';
import type { Topic, UserDetails } from '@/domain/forum/models';
import {
  applyReaderChange,
  readerCategoryFilterValue,
  type ReaderSettingsUpdate,
  type ReaderCommand,
  type ReaderPageRequest
} from '@/domain/reader/readerRecordState';
import { parseForumTopicLink } from '@/domain/forum/links';
import { createTestTopic, testForumUser } from '../../../tests/helpers/topicFixtures';

type PageRead = {
  plan: string[];
  rows: number;
  inTransaction: boolean;
  readsPayload: boolean;
  records: boolean;
  deleted: boolean;
};
const harness = vi.hoisted(() => ({
  directory: '',
  connections: [] as DatabaseSync[],
  legacy: new Map<string, string>(),
  queries: [] as string[],
  pageReads: undefined as PageRead[] | undefined,
  onOpen: undefined as ((db: DatabaseSync) => void) | undefined,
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
      harness.onOpen?.(db);
      const check = (sql: string) => {
        harness.queries.push(sql);
        if (harness.fail[0] && sql.includes(harness.fail[0])) {
          harness.fail.shift();
          throw new Error('injected storage failure');
        }
      };
      const recordRead = (statement: StatementSync, args: unknown[], rows: number) => {
        if (!harness.pageReads) return;
        const columns = statement.columns();
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${statement.sourceSQL}`)
          .all(...sqliteParameters(args))
          .map((row) => String(row.detail));
        // Column origins survive aliases. Aggregates may expose only a query plan.
        const touches = (table: string) =>
          columns.some((column) => column.table === table) || plan.some((detail) => detail.split(' ').includes(table));
        harness.pageReads.push({
          rows,
          inTransaction: db.isTransaction,
          readsPayload: columns.some(
            ({ table, column }) => (table === 'reader_records' || table === 'reader_deleted') && column === 'value'
          ),
          plan,
          records: touches('reader_records'),
          deleted: touches('reader_deleted')
        });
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
          const statement = db.prepare(sql);
          const rows = statement.all(...sqliteParameters(args));
          recordRead(statement, args, rows.length);
          return rows;
        },
        getFirstAsync: async (sql: string, ...args: unknown[]) => {
          check(sql);
          if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)') {
            harness.checkpointCalls++;
            if (harness.checkpointCalls === harness.busyCheckpoint) return { busy: 1, log: 2, checkpointed: 1 };
          }
          const statement = db.prepare(sql);
          const row = statement.get(...sqliteParameters(args)) ?? null;
          recordRead(statement, args, row ? 1 : 0);
          return row;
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
vi.mock('@react-native-async-storage/async-storage', async () => {
  const { createMemoryAsyncStorage } = await import('../../../tests/helpers/storageMocks');
  const { getItem, removeMany, getAllKeys } = createMemoryAsyncStorage(harness.legacy).default;
  return { default: { getItem, removeMany, getAllKeys } };
});

const topic: Topic = createTestTopic('nodeseek', '1', {
  title: '中文 😀 " \\',
  category: '日常',
  createdAt: '2026-05-18T11:34:13.000Z',
  replyCount: 2
});
const at = '2026-09-10T00:00:00.000Z';
const approveReplacement = { isCurrent: () => true, confirm: async () => true };
const seed = (data: ReaderData) => {
  harness.legacy.set('reader-data', JSON.stringify(data));
  harness.legacy.set('reader-settings', JSON.stringify(data.settings));
};
const readBackgroundSettings = (store: typeof import('./readerDataStore')) =>
  store.withReaderSettings((read) => read());
const reopen = async () => {
  vi.resetModules();
  return import('./readerDataStore');
};
async function openLoadedStore() {
  const store = await reopen();
  await store.loadReaderState();
  return store;
}

async function exportedData(store: typeof import('./readerDataStore')): Promise<ReaderData> {
  return JSON.parse(await store.exportReaderDataBackup());
}

async function observeReads<T>(operation: () => Promise<T>) {
  const reads: PageRead[] = [];
  harness.pageReads = reads;
  try {
    return { result: await operation(), reads };
  } finally {
    harness.pageReads = undefined;
  }
}

async function readIndexedPage(
  store: typeof import('./readerDataStore'),
  request: ReaderPageRequest,
  maxSeeks: number
) {
  const start = harness.queries.length;
  const { result: page, reads } = await observeReads(() => store.queryReaderPage(request));
  expect(harness.queries.length - start).toBeLessThanOrEqual(3); // Begin, read, commit.
  expect(reads).toHaveLength(1);
  const { rows, plan, inTransaction } = reads[0]!;
  expect(inTransaction).toBe(true);
  expect(harness.connections.every((db) => !db.isTransaction)).toBe(true);
  expect(rows).toBeLessThanOrEqual(51); // 50 records and at most one lookahead.
  // Count index searches inside subqueries too, independent of projected columns or index names.
  const searches = plan.filter((detail) => detail.startsWith('SEARCH '));
  expect(searches.length).toBeGreaterThan(0);
  expect(searches.length).toBeLessThanOrEqual(maxSeeks);
  expect(plan.filter((detail) => /^(SCAN |USE TEMP B-TREE)/.test(detail))).toEqual([]);
  if (request.after) {
    for (const search of searches) expect(search).toMatch(/\b(?:ordinal|time)\s*[<>]/i);
  }
  return page;
}

function withReaderDatabase<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(harness.directory, 'reader-data.db'));
  try {
    return run(db);
  } finally {
    db.close();
  }
}

const inspect = <T>(sql: string): T => withReaderDatabase((db) => db.prepare(sql).get() as T);
const totalChanges = (db: DatabaseSync) => Number(db.prepare('SELECT total_changes() AS n').get()!.n);

function expectStoredBytes(json: string) {
  expect(inspect<{ bytes: number }>('SELECT bytes FROM reader_meta').bytes).toBe(Buffer.byteLength(json));
}

function favoritesBackup(bytes: number) {
  const data = createEmptyReaderData();
  const count = Math.ceil(bytes / MAX_READER_STRING_LENGTH);
  for (let i = 1; i <= count; i++) {
    const item = topicSummary({ ...topic, id: String(i), excerpt: 'x' });
    data.favorites[topicKey(item)] = { topic: item, savedAt: at };
  }
  const padding = bytes - Buffer.byteLength(JSON.stringify(data));
  Object.values(data.favorites).forEach(({ topic }, index) => {
    topic.excerpt = 'x'.repeat(1 + Math.floor(padding / count) + Number(index < padding % count));
  });
  const json = exportReaderBackupJson(data);
  expect(Buffer.byteLength(json)).toBe(bytes);
  return json;
}

function expectV1Rollback(path: string, before: Buffer) {
  expect(inspect('PRAGMA user_version')).toEqual({ user_version: 1 });
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(harness.connections).toHaveLength(0);
}

async function expectFrozenStore(store: typeof import('./readerDataStore'), data: ReaderData) {
  expect(harness.queries.at(-1)).toBe('ROLLBACK');
  const queries = [...harness.queries];
  await expect(readBackgroundSettings(store)).rejects.toThrow('事务状态不明');
  await expect(store.readHistoryReplyBaseline(topicKey(topic))).rejects.toThrow('事务状态不明');
  await expect(store.importReaderDataBackup(JSON.stringify(data), approveReplacement)).rejects.toThrow('事务状态不明');
  expect(harness.queries).toEqual(queries);
}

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

async function withFreshLibrary(run: () => Promise<void>) {
  closeTestConnections();
  const source = harness.directory;
  harness.directory = mkdtempSync(join(source, 'receiving-library-'));
  try {
    await run();
  } finally {
    harness.directory = source;
    closeTestConnections();
  }
}

function setStoredVersion(version: number) {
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
  const store = await openLoadedStore();
  harness.fail.push('UPDATE reader_meta');
  const update = (patch: ReaderSettingsUpdate) => store.commitReaderCommand({ type: 'settings', patch });
  const results = await Promise.allSettled([
    update({ kind: 'set-source-enabled', source: 'v2ex', enabled: false }),
    update({ kind: 'set-source-enabled', source: 'linuxdo', enabled: false }),
    update({ kind: 'move-source', source: 'linuxdo', offset: -1 }),
    update({
      kind: 'drop-source',
      source: 'v2ex',
      target: 'yaohuo',
      fromOrder: ['linuxdo', 'v2ex', 'nodeseek', 'yaohuo']
    }),
    update({
      kind: 'drop-source',
      source: 'v2ex',
      target: 'nodeseek',
      fromOrder: ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo']
    })
  ]);

  expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
  expect((await readBackgroundSettings(await reopen())).contentSources).toEqual([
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
  harness.pageReads = undefined;
  harness.onOpen = undefined;
  harness.legacy.clear();
  harness.directory = mkdtempSync(join(tmpdir(), 'reader-store-'));
});
afterEach(() => {
  vi.useRealTimers();
  closeTestConnections();
  rmSync(harness.directory, { recursive: true, force: true });
});

describe('reader data storage authority', () => {
  it('preserves one library through interrupted migration, deletion, reimport and a compatible writer (DATA-01, DATA-02, DATA-03)', async () => {
    const original = createEmptyReaderData();
    original.settings.fontScale = 1.2;
    original.favorites[topicKey(topic)] = { topic, savedAt: at };
    seed(original);
    const backup = exportReaderBackupJson(original);

    harness.fail = ['INSERT INTO reader_records'];
    await expect(openLoadedStore()).rejects.toThrow('injected storage failure');
    expect(harness.legacy.get('reader-data')).toBe(JSON.stringify(original));
    closeTestConnections();

    const migrated = await openLoadedStore();
    const deletedAt = '2026-09-11T00:00:00.000Z';
    await migrated.commitReaderCommand({ type: 'favorite', topic, enabled: false, at: deletedAt });
    await migrated.importReaderDataBackup(backup);
    closeTestConnections();

    const writer = await openLoadedStore();
    const afterDelete = await exportedData(writer);
    expect(afterDelete.favorites).toEqual({});
    expect(afterDelete.deletedRecords.favorites).toEqual({ [topicKey(topic)]: deletedAt });
    const other = createTestTopic('v2ex', topic.id, {});
    const later = '2026-09-12T00:00:00.000Z';
    await writer.commitReaderCommand({ type: 'favorite', topic: other, enabled: true, at: later });
    closeTestConnections();

    const current = await openLoadedStore();
    await current.importReaderDataBackup(backup);
    const restored = await exportedData(current);
    expect(restored.version).toBe(2);
    expect(restored.settings.fontScale).toBe(1.2);
    expect(Object.keys(restored.favorites)).toEqual([topicKey(other)]);
    expect(restored.favorites[topicKey(other)]).toMatchObject({
      savedAt: later,
      topic: { source: 'v2ex', id: topic.id }
    });
    expect(restored.deletedRecords.favorites).toEqual(afterDelete.deletedRecords.favorites);
  });

  it('rejects unknown future databases on every cold entry before changing storage (DATA-02)', async () => {
    const data = createEmptyReaderData();
    seed(data);
    await openLoadedStore();
    closeTestConnections();
    const future = (await import('./readerDatabase')).READER_DATABASE_VERSION + 1;
    setStoredVersion(future);
    seed(data);
    const store = await reopen();
    const json = JSON.stringify(data);
    harness.queries = [];
    await expect(readBackgroundSettings(store)).rejects.toThrow('版本');
    await expect(store.loadReaderState()).rejects.toThrow('版本');
    await expect(store.commitReaderCommand({ type: 'visit', topic, at })).rejects.toThrow('版本');
    await expect(store.importReaderDataBackup(json, approveReplacement)).rejects.toThrow('版本');
    expect(harness.connections).toHaveLength(0);
    expect(inspect('PRAGMA user_version')).toEqual({ user_version: future });
    expect(inspect('SELECT count(*) AS count FROM reader_records')).toEqual({ count: 0 });
    expect(harness.legacy.get('reader-data')).toBe(json);
  });

  it('rolls back an import when its resulting membership cannot be read (DATA-01, DATA-03)', async () => {
    const store = await openLoadedStore();
    const original = await store.exportReaderDataBackup();
    const settings = { theme: 'dark' };
    harness.fail = ['FROM reader_records'];
    await expect(store.importReaderDataBackup(JSON.stringify({ version: 2, settings }))).rejects.toThrow('injected');
    expect(await store.exportReaderDataBackup()).toBe(original);
    expect((await store.importReaderDataBackup(JSON.stringify({ version: 2, settings }))).settings.theme).toBe('dark');
  });

  it('distinguishes missing, zero and known reply baselines without inferring a floor from a count', async () => {
    const store = await openLoadedStore();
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
    const queued = readBackgroundSettings(store).then(settingsLoaded);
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
    await expect(store.importReaderDataBackup(backup, approveReplacement)).rejects.toThrow(
      'payload temporarily unavailable'
    );
    expect(harness.legacy.size).toBe(2);
    await expect(store.importReaderDataBackup(backup, approveReplacement)).resolves.toMatchObject({
      history: { [topicKey(topic)]: true },
      favorites: { [topicKey(imported)]: true },
      settings: { fontScale: 1.3 }
    });
    expect(harness.legacy.size).toBe(0);
    expect((await (await reopen()).loadReaderState()).counts).toEqual({ favorites: 1, history: 1, followedUsers: 0 });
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
      const store = await openLoadedStore();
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
      const json = JSON.stringify(incoming);
      await store.importReaderDataBackup(json);
      const restored = await openLoadedStore();
      const backup = await exportedData(restored);
      expect(backup[collection][topicKey(topic)]).toBeUndefined();
      expect(Object.keys(backup.deletedRecords[collection])).toHaveLength(1000);
      await restored.importReaderDataBackup(json);
      expect(await exportedData(restored)).toEqual(backup);
    }
  );

  it('keeps unconfirmed history when a queued deletion rolls back before clear (LIBRARY-03)', async () => {
    const data = createEmptyReaderData();
    data.history['nodeseek:1'] = { topic, savedAt: at };
    data.history['nodeseek:2'] = { topic: createTestTopic('nodeseek', '2', {}), savedAt: at };
    seed(data);
    const store = await openLoadedStore();
    harness.fail = ['INSERT INTO reader_deleted'];
    const remove = store.commitReaderCommand({ type: 'delete', collection: 'history', keys: ['nodeseek:1'], at });
    const clear = store.commitReaderCommand({ type: 'clear-history', confirmedHistory: { 'nodeseek:2': true }, at });
    await expect(remove).rejects.toThrow('injected');
    await expect(clear).rejects.toThrow('历史记录已变化');
    expect(await exportedData(await reopen())).toEqual(data);
  });

  it('caps new history at the canonical limit and serializes import then clear without restoring deleted entries', async () => {
    const data = createEmptyReaderData();
    for (let index = 0; index < MAX_HISTORY_RECORDS; index++)
      data.history[`nodeseek:${index}`] = {
        topic: { ...topic, id: String(index) },
        savedAt: new Date(Date.UTC(2020, 0, 1, 0, index)).toISOString()
      };
    seed(data);
    const store = await openLoadedStore();
    await store.commitReaderCommand({ type: 'visit', topic: { ...topic, id: 'newest' }, at });
    const saved = await exportedData(store);
    expect(Object.keys(saved.history)).toHaveLength(MAX_HISTORY_RECORDS);
    expect(saved.history['nodeseek:0']).toBeUndefined();
    expect(saved.history['nodeseek:newest'].visitCount).toBe(1);
    const imported = store.importReaderDataBackup(JSON.stringify(saved));
    const updated = store.commitReaderCommand({
      type: 'topic-summary',
      topic: { ...topic, id: 'newest', title: '同一条历史更新标题' }
    });
    const cleared = store.commitReaderCommand({
      type: 'clear-history',
      confirmedHistory: saved.history,
      at: '2026-09-13T00:00:00.000Z'
    });
    await Promise.all([imported, updated, cleared]);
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
    const store = await openLoadedStore();
    const db = harness.connections[0]!;
    const before = totalChanges(db);
    harness.queries = [];
    const change = await store.commitReaderCommand({ type: 'clear-history', confirmedHistory: data.history, at });
    const work = harness.queries.length;
    const writes = totalChanges(db) - before;
    expect(change.membership).toHaveLength(MAX_HISTORY_RECORDS);
    expect(change.counts).toEqual({ history: 0 });
    const reopened = await reopen();
    const saved = await exportedData(reopened);
    expect(saved.history).toEqual({});
    expect(saved.favorites).toEqual(data.favorites);
    const expectedKeys = Object.keys(data.history).sort().slice(0, MAX_DELETED_RECORDS);
    expect(Object.keys(saved.deletedRecords.history)).toEqual(expectedKeys);
    expect(Object.values(saved.deletedRecords.history).every((value) => value === at)).toBe(true);
    expectStoredBytes(JSON.stringify(saved));
    // The exact local clear window costs one row in addition to the portable markers, metadata and counts.
    expect(writes).toBeLessThanOrEqual(MAX_HISTORY_RECORDS + MAX_DELETED_RECORDS + 3);
    expect(work).toBeLessThanOrEqual(30);

    const original = JSON.stringify(data);
    expect((await reopened.importReaderDataBackup(original)).counts.history).toBe(0);
    const restarted = await reopen();
    expect((await restarted.importReaderDataBackup(original)).counts.history).toBe(0);
    const last = data.history['nodeseek:999']!.topic;
    const later = '2026-09-11T00:00:00.000Z';
    await restarted.commitReaderCommand({ type: 'visit', topic: last, at: later });
    await restarted.importReaderDataBackup(original);
    const revisited = await exportedData(restarted);
    expect(Object.keys(revisited.history)).toEqual([topicKey(last)]);
    expect(revisited.history[topicKey(last)]).toMatchObject({ savedAt: later, visitCount: 1 });
  });

  it('only suppresses the cleared keys in older v2 backups and accepts later visits (DATA-03, LIBRARY-03)', async () => {
    const local = createEmptyReaderData();
    for (let index = 0; index < MAX_DELETED_RECORDS + 2; index++) {
      local.history[`nodeseek:${index}`] = { topic: { ...topic, id: String(index) }, savedAt: at };
    }
    seed(local);
    const store = await openLoadedStore();
    const clearedAt = '2026-09-11T00:00:00.000Z';
    await store.commitReaderCommand({ type: 'clear-history', confirmedHistory: local.history, at: clearedAt });
    const newer = '2026-09-12T00:00:00.000Z';
    const legacy = JSON.stringify({
      version: 2,
      history: {
        ...local.history,
        'nodeseek:998': { topic: { ...topic, id: '998' }, savedAt: newer },
        'nodeseek:other': { topic: { ...topic, id: 'other' }, savedAt: at }
      }
    });
    await store.importReaderDataBackup(legacy);
    const first = await store.exportReaderDataBackup();
    const saved: ReaderData = JSON.parse(first);
    expect(Object.keys(saved.history)).toEqual(['nodeseek:998', 'nodeseek:other']);
    expect(saved.history['nodeseek:998']!.savedAt).toBe(newer);
    const restarted = await reopen();
    await restarted.importReaderDataBackup(legacy);
    expect(await restarted.exportReaderDataBackup()).toBe(first);
  });

  it.each(['v2 backup', 'v3 database'] as const)(
    'keeps a local clear across alternating public and private imports from a %s (DATA-03, LIBRARY-03)',
    async (source) => {
      const store = await openLoadedStore();
      const item = createTestTopic('linuxdo', '1', { isPrivateMessage: false });
      const key = topicKey(item);
      await store.commitReaderCommand({ type: 'visit', topic: item, at });
      const original = await store.exportReaderDataBackup();
      const clearedAt = '2026-09-11T00:00:00.000Z';
      await store.commitReaderCommand({
        type: 'clear-history',
        confirmedHistory: (await store.loadReaderState()).history,
        at: clearedAt
      });
      expect((await store.importReaderDataBackup(original)).counts.history).toBe(0);
      const marked = { ...privateRecord, topic: { ...privateRecord.topic, isPrivateMessage: true } };
      if (source === 'v2 backup') {
        await store.importReaderDataBackup(JSON.stringify({ version: 2, favorites: { [key]: marked } }));
      } else {
        // A rollback build can write a private favorite without knowing about the local clear table.
        await store.commitReaderCommand({ type: 'favorite', topic: item, enabled: true, at });
        closeTestConnections();
        setStoredVersion(3);
        replaceStoredRecord(key, 'favorites', marked);
      }
      const cleaned = await (source === 'v2 backup' ? store : await openLoadedStore()).exportReaderDataBackup();
      expect(cleaned).not.toContain(key);
      expect(cleaned).not.toContain(marked.topic.title);
      for (const name of ['reader-data.db', 'reader-data.db-wal']) {
        const file = join(harness.directory, name);
        if (existsSync(file)) expect(readFileSync(file).includes(marked.topic.title)).toBe(false);
      }
      closeTestConnections();
      const restarted = await reopen();
      expect((await restarted.importReaderDataBackup(original)).counts.history).toBe(0);
      expect(await restarted.exportReaderDataBackup()).toBe(cleaned);
      const atBoundary = JSON.stringify({ version: 2, history: { [key]: { topic: item, savedAt: clearedAt } } });
      expect((await restarted.importReaderDataBackup(atBoundary)).counts.history).toBe(0);
      const later = '2026-09-12T00:00:00.000Z';
      await restarted.commitReaderCommand({ type: 'visit', topic: item, at: later });
      await restarted.importReaderDataBackup(original);
      expect((await exportedData(restarted)).history[key]).toMatchObject({ savedAt: later, visitCount: 1 });
    }
  );

  it('rolls back the local clear window together with the portable deletion markers (LIBRARY-03)', async () => {
    const local = createEmptyReaderData();
    local.history[topicKey(topic)] = { topic, savedAt: '2026-09-09T00:00:00.000Z' };
    seed(local);
    const store = await openLoadedStore();
    harness.fail = ['INSERT INTO reader_deleted'];
    const clear = store.commitReaderCommand({ type: 'clear-history', confirmedHistory: local.history, at });
    await expect(clear).rejects.toThrow('injected');
    const restarted = await reopen();
    expect((await restarted.loadReaderState()).counts.history).toBe(1);
    await restarted.importReaderDataBackup(
      JSON.stringify({ version: 2, history: { [topicKey(topic)]: { topic, savedAt: at } } })
    );
    expect((await exportedData(restarted)).history[topicKey(topic)]!.savedAt).toBe(at);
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
      const store = await openLoadedStore();
      harness.queries = [];
      const change = await store.commitReaderCommand(
        type === 'delete'
          ? { type, collection: 'history', keys: ['missing', ...keys, keys[0]!], at }
          : { type, confirmedHistory: data.history, at }
      );
      expect(harness.queries.length).toBeLessThanOrEqual(30);
      expect(change.membership.map(({ key }) => key)).toEqual(keys);
      const saved = await exportedData(await reopen());
      const markers = saved.deletedRecords.history;
      expect(Object.keys(markers)).toEqual([
        'v2ex:recent',
        existing,
        'linuxdo:tie',
        ...keys.slice(0, MAX_DELETED_RECORDS - 3)
      ]);
      expect(markers['v2ex:recent']).toBe(newer);
      expect(markers[existing]).toBe(at);
      expectStoredBytes(JSON.stringify(saved));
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
    const store = await openLoadedStore();
    const keys = ['nodeseek:missing', 'nodeseek:2', ...Object.keys(data.history).reverse(), 'nodeseek:2'];
    harness.fail = ['INSERT INTO reader_deleted'];
    await expect(store.commitReaderCommand({ type: 'delete', collection: 'history', keys, at })).rejects.toThrow(
      'injected'
    );
    expect(await exportedData(await reopen())).toEqual(data);
    const current = await reopen();
    const change = await current.commitReaderCommand({ type: 'delete', collection: 'history', keys, at });
    expect(change.membership).toHaveLength(103);
    const saved = await exportedData(current);
    expect(saved.history).toEqual({});
    expect(saved.deletedRecords.history).toEqual(Object.fromEntries(Object.keys(data.history).map((key) => [key, at])));
    expectStoredBytes(JSON.stringify(saved));
  });

  it('counts an offline link visit without replacing known history or favorite details', async () => {
    const store = await openLoadedStore();
    const known = { ...topic, source: 'linuxdo' as const, url: 'https://linux.do/t/1' };
    const placeholder = parseForumTopicLink(known.url)!;
    await store.commitReaderCommand({ type: 'favorite', topic: known, at, enabled: true });
    const later = '2026-10-01T00:00:00.000Z';
    const visit = { type: 'visit', topic: placeholder, at: later } as const;
    await store.commitReaderCommand(visit);
    await store.commitReaderCommand(visit);
    await store.commitReaderCommand({ type: 'topic-summary', topic: placeholder });
    const snapshot = await exportedData(store);
    expect(snapshot.favorites['linuxdo:1']).toEqual({ topic: known, savedAt: at });
    expect(snapshot.history['linuxdo:1']).toEqual({ topic: known, savedAt: later, visitCount: 2 });

    const fresh = parseForumTopicLink('https://linux.do/t/2')!;
    await store.commitReaderCommand({ ...visit, topic: fresh });
    const favorite = { ...known, id: fresh.id, url: fresh.url, title: 'Saved from feed' };
    await store.commitReaderCommand({ type: 'favorite', topic: favorite, at, enabled: true });
    await store.commitReaderCommand({ ...visit, topic: fresh });
    const revisited = await exportedData(store);
    expect(revisited.history['linuxdo:2']).toMatchObject({ topic: favorite, visitCount: 2 });
    expect(revisited.favorites['linuxdo:2']).toEqual({ topic: favorite, savedAt: at });
    await store.commitReaderCommand({ type: 'topic-summary', topic: { ...known, id: '2', title: 'Loaded' } });
    const updated = await exportedData(store);
    expect(updated.history['linuxdo:2']).toMatchObject({ topic: { title: 'Loaded' }, visitCount: 2, savedAt: later });

    const link = parseForumTopicLink('https://www.v2ex.com/t/2')!;
    const fromHistory = createTestTopic('v2ex', '2', { title: 'Previously read' });
    await store.commitReaderCommand({ type: 'visit', topic: fromHistory, at });
    await store.commitReaderCommand({ ...visit, topic: link });
    await store.commitReaderCommand({ type: 'favorite', topic: topicSummary(link), at: later, enabled: true });
    closeTestConnections();
    const restarted = await openLoadedStore();
    const page = await restarted.queryReaderPage({
      collection: 'favorites',
      sources: ['v2ex'],
      source: 'all',
      category: 'all'
    });
    expect(page.records).toMatchObject([{ topic: { title: fromHistory.title }, savedAt: later }]);
    const saved = await exportedData(restarted);
    expect(saved.favorites['v2ex:2']!.topic).toEqual(saved.history['v2ex:2']!.topic);
    expect(saved.favorites['v2ex:2']!.topic.isSummaryPlaceholder).toBeUndefined();
    expectStoredBytes(JSON.stringify(saved));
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
    expect((await exportedData(restarted)).history[key]).toMatchObject(expected);
    await restarted.importReaderDataBackup(backup);
    await restarted.commitReaderCommand({ type: 'visit', topic, at: later });
    expect((await exportedData(restarted)).history[key]).toMatchObject(expected);
    replaceStoredRecord(key, 'history', { topic, savedAt: later, visitCount: Number.MAX_SAFE_INTEGER + 3 });
    await expect(restarted.exportReaderDataBackup()).rejects.toThrow('本机主题记录无法完整迁移');
  });

  it('restores newer visits without replacing known titles with missing fields (DATA-03)', async () => {
    const store = await reopen();
    const known = { ...topic, accessRequirement: { type: 'login' as const, label: '登录可见' }, replyCount: 7 };
    await store.commitReaderCommand({ type: 'visit', topic: known, at });
    await store.commitReaderCommand({ type: 'visit', topic: known, at });
    const explicitZero = { ...known, id: '98' };
    const untitled = createTestTopic('v2ex', '8', { title: 'Known title' });
    const blank = createTestTopic('v2ex', '9', { title: 'Another title' });
    await store.commitReaderCommand({ type: 'visit', topic: untitled, at });
    await store.commitReaderCommand({ type: 'visit', topic: blank, at });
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
    const history = {
      ...incoming.history,
      [topicKey(untitled)]: { topic: { ...untitled, title: undefined }, savedAt: later },
      [topicKey(blank)]: { topic: { ...blank, title: '   ' }, savedAt: later }
    };
    await (await reopen()).importReaderDataBackup(JSON.stringify({ ...incoming, history }));
    const restored = await reopen();
    const backup = await exportedData(restored);
    const page = await restored.queryReaderPage({
      collection: 'history',
      sources: ['v2ex'],
      source: 'all',
      category: 'all'
    });
    const expected = [untitled, blank].map((topic) => ({ topic, savedAt: later, visitCount: 1 }));
    expect(page.records).toEqual(expected);
    expect([backup.history[topicKey(untitled)], backup.history[topicKey(blank)]]).toEqual(expected);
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

  it('keeps real titles through a second library and a fresh export of untitled visits (DATA-03, LIBRARY-03)', async () => {
    const item = createTestTopic('v2ex', '9', { title: 'V2EX 主题 #99' });
    const key = topicKey(item);
    const later = '2026-12-01T00:00:00Z';
    const source = await openLoadedStore();
    const history = { [key]: { topic: { ...item, title: '' }, savedAt: later, visitCount: 7 } };
    await source.importReaderDataBackup(JSON.stringify({ version: 2, history }));
    closeTestConnections();
    const relay = await (await reopen()).exportReaderDataBackup();
    await withFreshLibrary(async () => {
      const receiver = await openLoadedStore();
      await receiver.commitReaderCommand({ type: 'visit', topic: item, at });
      await receiver.importReaderDataBackup(relay);
      closeTestConnections();
      const restarted = await openLoadedStore();
      const backup = await exportedData(restarted);
      expect(backup.history[key]).toMatchObject({ savedAt: later, visitCount: 7, topic: { title: item.title } });
      expect(backup.history[key]!.topic.isSummaryPlaceholder).toBeUndefined();
      expect(JSON.parse(relay).history[key].topic).toMatchObject({ title: 'V2EX 主题 #9', isSummaryPlaceholder: true });
      await restarted.importReaderDataBackup(relay);
      expect(await exportedData(restarted)).toEqual(backup);
      expectStoredBytes(JSON.stringify(backup));
    });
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
      expect(await exportedData(store)).toEqual(data);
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
      await expect(readBackgroundSettings(restarted)).rejects.toThrow('本机资料设置格式无效');
      await expect(restarted.loadReaderState()).rejects.toThrow('本机资料设置格式无效');
      expect(inspect('SELECT settings FROM reader_meta')).toEqual({ settings: value });
    }
  );

  it('keeps missing sources disabled in background and restores reader defaults on foreground migration', async () => {
    await (await reopen()).loadReaderState();
    changeStoredValue('UPDATE reader_meta SET settings=? WHERE id=1', '{"fontScale":1.3}');

    const expected = { ...createEmptyReaderData().settings, fontFamily: 'system', fontScale: 1.3, uiFontScale: 1.3 };
    const restarted = await reopen();
    await expect(readBackgroundSettings(restarted)).resolves.toEqual({
      ...expected,
      contentSources: expected.contentSources.map(({ source }) => ({ source, enabled: false }))
    });
    await expect(restarted.loadReaderState()).resolves.toMatchObject({ settings: expected });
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

      await expect(
        restarted.importReaderDataBackup(JSON.stringify(backup), cold ? approveReplacement : undefined)
      ).rejects.toThrow('完整迁移');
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

  it('leaves room for settings when local favorites grow without any history (DATA-01)', async () => {
    const defaults = createEmptyReaderData().settings;
    const reserve = 1024 - Buffer.byteLength(JSON.stringify(defaults));
    const suffix = '补全标题';
    const store = await reopen();
    const state = await store.importReaderDataBackup(
      favoritesBackup(MAX_BACKUP_JSON_BYTES - reserve - Buffer.byteLength(suffix))
    );
    expect(state.counts.history).toBe(0);
    const updated = { ...topic, title: topic.title + suffix };
    await store.commitReaderCommand({ type: 'topic-summary', topic: updated });
    const boundary = await store.exportReaderDataBackup();
    expect(Buffer.byteLength(boundary)).toBe(MAX_BACKUP_JSON_BYTES - reserve);
    expectStoredBytes(boundary);

    // This update used to consume the last bytes, leaving even a single enabled → disabled change unable to commit.
    const results = await Promise.allSettled([
      store.commitReaderCommand({
        type: 'topic-summary',
        topic: { ...updated, title: updated.title + 'x'.repeat(reserve) }
      }),
      store.commitReaderCommand({
        type: 'settings',
        patch: { kind: 'set-source-enabled', source: 'nodeseek', enabled: false }
      })
    ]);
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled']);
    const commands: ReaderCommand[] = [
      { type: 'visit', topic: updated, at },
      { type: 'favorite', topic: { ...topic, id: '9000' }, enabled: true, at },
      { type: 'follow', user: testForumUser('nodeseek', '7', 'alice'), enabled: true, at }
    ];
    for (const command of commands) await expect(store.commitReaderCommand(command)).rejects.toThrow('未保存');

    const settings: ReaderSettings = {
      listDensity: 'standard',
      showUnreadDot: false,
      theme: 'light',
      fontScale: 0.85,
      uiFontScale: 1.35,
      nodeSeekRecoveryThreshold: 5,
      lineHeight: 'standard',
      contentWidth: 'standard',
      fontFamily: `WzLocalFont_${'a'.repeat(64)}`,
      uiFontFamily: `WzLocalFont_${'b'.repeat(64)}`,
      contentSources: defaults.contentSources.map(({ source }) => ({ source, enabled: false }))
    };
    expect(Buffer.byteLength(JSON.stringify(settings))).toBeLessThanOrEqual(1024);
    await store.commitReaderCommand({ type: 'settings', patch: settings });
    const next = await reopen();
    const saved = await next.loadReaderState();
    expect(saved.counts).toEqual(state.counts);
    expect(saved.settings).toEqual(settings);
    const exported = await next.exportReaderDataBackup();
    expectStoredBytes(exported);
    expect(JSON.parse(exported).favorites[topicKey(topic)].topic.title).toBe(updated.title);
  });

  it('restores a full legacy backup and permits shrinking it before growing settings (DATA-01)', async () => {
    const store = await reopen();
    await store.importReaderDataBackup(favoritesBackup(MAX_BACKUP_JSON_BYTES), approveReplacement);
    const next = await reopen();
    const full = await next.exportReaderDataBackup();
    expect(Buffer.byteLength(full)).toBe(MAX_BACKUP_JSON_BYTES);
    expectStoredBytes(full);
    const change = () =>
      next.commitReaderCommand({
        type: 'settings',
        patch: { kind: 'set-source-enabled', source: 'nodeseek', enabled: false }
      });
    await expect(change()).rejects.toThrow(/未保存.*5242880/);
    expect(
      (await next.loadReaderState()).settings.contentSources.find(({ source }) => source === 'nodeseek')?.enabled
    ).toBe(true);
    await next.commitReaderCommand({ type: 'topic-summary', topic: { ...topic, title: '短' } });
    await change();
    await next.commitReaderCommand({ type: 'favorite', topic, enabled: false, at });
    const saved = await (await reopen()).exportReaderDataBackup();
    expectStoredBytes(saved);
    expect(JSON.parse(saved).deletedRecords.favorites[topicKey(topic)]).toBe(at);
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
      await expect(ready.loadReaderState()).resolves.toMatchObject({ counts: { history: 51, favorites: 1 } });
      const first = await ready.queryReaderPage(request);
      expect(first.records).toEqual(Object.values(original.history).slice(0, 50));
      expect(first.next).toBeDefined();
      const last = await ready.queryReaderPage({ ...request, after: first.next });
      expect(last.records).toEqual([
        {
          ...original.history['v2ex:51'],
          topic: { ...original.history['v2ex:51']!.topic, title: 'V2EX 主题 #51', isSummaryPlaceholder: true }
        }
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
      expect(page.records).toEqual([
        { ...followed, storageKey: 'linuxdo:alice' },
        { ...other, storageKey: 'linuxdo:bob' }
      ]);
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

    const writes: number[] = [];
    harness.onOpen = (db) => {
      // Each affected row records its bridge call, even for an upsert or a quoted table.
      db.function('noteBatch', () => writes.push(harness.queries.length));
      for (const action of ['INSERT', 'UPDATE']) {
        db.exec(`CREATE TEMP TRIGGER note_${action} AFTER ${action} ON main.reader_records
          WHEN NEW.kind='followedUsers' BEGIN SELECT noteBatch(); END`);
      }
    };
    expect((await store.loadReaderState()).counts.followedUsers).toBe(ids.length);
    expect(writes).toHaveLength(ids.length);
    expect(new Set(writes).size).toBeLessThanOrEqual(2);
    const saved = await exportedData(store);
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
    const current = await exportedData(store);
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
    const restored = await exportedData(await reopen());
    expect(restored.deletedRecords.favorites).toEqual({});
    expect(restored.favorites).toEqual({});
    expect(Object.values(restored.followedUsers).flatMap(({ user }) => user.topics)).toEqual([]);
  });

  it.each(['AsyncStorage', 'SQLite v3'] as const)(
    'carries a private topic identified in %s through a cold backup merge',
    async (from) => {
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
      const imported = await store.importReaderDataBackup(JSON.stringify(incoming));
      expect(imported.counts).toEqual({ favorites: 0, history: 0, followedUsers: 1 });
      const result = await exportedData(store);
      expect(result.deletedRecords.favorites).toEqual({});
      expect(result.followedUsers['linuxdo:test']?.user.topics).toEqual([]);
    }
  );

  it.each(['startup', 'import', 'retry', 'read failure'] as const)(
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
        await expect(store.importReaderDataBackup(JSON.stringify(incoming), approveReplacement)).rejects.toThrow();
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
      else
        await store.importReaderDataBackup(
          JSON.stringify(incoming),
          entry === 'import' ? undefined : approveReplacement
        );
      const restored = await exportedData(store);
      expect(restored.followedUsers['linuxdo:test']?.user.topics.map(({ id }) => id)).toEqual(['2']);
      expect(restored.favorites).toEqual({});
      expect(Object.keys(restored.history)).toEqual(entry === 'startup' ? [] : ['nodeseek:1']);
      expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
      expect(harness.legacy.size).toBe(0);
    }
  );

  it('can retry a failed cold merge without losing the local private marker', async () => {
    await seedPrivateRecord();
    setStoredVersion(3);
    const incoming = createEmptyReaderData();
    incoming.history['linuxdo:1'] = privateRecord;
    incoming.history['nodeseek:1'] = { topic, savedAt: at };
    harness.fail.push('INSERT INTO reader_records');
    const failed = await reopen();
    const backup = JSON.stringify(incoming);
    await expect(failed.importReaderDataBackup(backup)).rejects.toThrow();
    expect(inspect('PRAGMA user_version')).toEqual({ user_version: 3 });
    const retried = await reopen();
    expect((await retried.importReaderDataBackup(backup, approveReplacement)).counts.history).toBe(1);
    expect(Object.keys((await exportedData(retried)).history)).toEqual(['nodeseek:1']);
  });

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
    ['settings', "UPDATE reader_meta SET settings='[]'", '设置格式无效'],
    ['record count', "UPDATE reader_counts SET records=0 WHERE kind='favorites'", '数量核对失败'],
    ['deleted count', "UPDATE reader_counts SET deleted=1 WHERE kind='history'", '删除计数或字节数核对失败'],
    ['bytes', 'UPDATE reader_meta SET bytes=bytes+1', '删除计数或字节数核对失败']
  ])('rolls back before writing the private cleanup when %s is corrupt', async (_field, corruption, error) => {
    await seedPrivateRecord();
    const path = join(harness.directory, 'reader-data.db');
    withReaderDatabase((db) => db.exec(corruption));
    const before = readFileSync(path);
    for (const recovery of [false, true]) {
      harness.queries = [];
      const store = await reopen();
      const opening = recovery
        ? store.importReaderDataBackup('{"version":2,"settings":{}}', approveReplacement)
        : store.loadReaderState();
      await expect(opening).rejects.toThrow(error);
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

    expectV1Rollback(path, before);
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

      expectV1Rollback(path, before);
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
      await expect((await reopen()).loadReaderState()).resolves.toMatchObject({ counts: { favorites: 0 } });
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
    const ready = await openLoadedStore();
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

  it('keeps private markers during a same-process import and retries partial cleanup next launch', async () => {
    const legacy = createEmptyReaderData();
    legacy.favorites['linuxdo:1'] = { ...privateRecord, topic: { ...privateRecord.topic, isPrivateMessage: true } };
    seed(legacy);
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    vi.mocked(storage.removeMany).mockImplementationOnce(async () => {
      harness.legacy.delete('reader-settings');
      throw new Error('cleanup failed');
    });
    const store = await openLoadedStore();
    expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
    const backup = createEmptyReaderData();
    backup.history['linuxdo:1'] = privateRecord;
    backup.history[topicKey(topic)] = { topic, savedAt: at };
    const restored = await store.importReaderDataBackup(JSON.stringify(backup));
    expect(restored.counts.history).toBe(1);
    expect(Object.keys((await exportedData(store)).history)).toEqual([topicKey(topic)]);
    expect(storage.removeMany).toHaveBeenCalledTimes(1);
    const next = await reopen();
    await expect(next.loadReaderState()).resolves.toMatchObject({ counts: { history: 1 } });
    expect(harness.legacy.size).toBe(0);
    expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
  });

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

  it('refuses an unrecognized database state in both foreground and background', async () => {
    await openLoadedStore();
    changeStoredValue('UPDATE reader_meta SET status=?', 'unknown');
    const store = await reopen();
    await expect(readBackgroundSettings(store)).rejects.toThrow('本机资料状态不完整');
    await expect(store.loadReaderState()).rejects.toThrow('本机资料状态不完整');
  });

  it('releases a cold connection even if the worker deadline wins the race with opening it', async () => {
    const store = await reopen();
    let pending: Promise<ReaderSettings> | undefined;
    await expect(
      store.withReaderSettings(async (read) => {
        pending = read();
        throw new Error('background deadline');
      })
    ).rejects.toThrow('background deadline');
    await pending;
    expect(harness.connections).toHaveLength(0);
  });

  it('finishes queued source checks before closing a failed background round', async () => {
    const data = createEmptyReaderData();
    seed(data);
    const store = await reopen();
    let rechecks: Promise<ReaderSettings[]> | undefined;
    await expect(
      store.withReaderSettings(async (read) => {
        expect((await read()).fontScale).toBe(data.settings.fontScale);
        data.settings.fontScale = 1.2;
        seed(data);
        rechecks = Promise.all([read(), read()]);
        throw new Error('background round failed');
      })
    ).rejects.toThrow('background round failed');
    await expect(rechecks).resolves.toMatchObject([{ fontScale: 1.2 }, { fontScale: 1.2 }]);
    expect((await import('expo-sqlite')).openDatabaseAsync).toHaveBeenCalledTimes(1);
    expect(harness.connections).toHaveLength(0);
    expect(harness.legacy.size).toBe(2);
  });

  it('keeps cold settings reads temporary and shares the initialized owner with queued readers', async () => {
    const data = createEmptyReaderData();
    data.settings.fontScale = 1.2;
    data.history[topicKey(topic)] = { topic, savedAt: at };
    seed(data);
    const store = await reopen();

    expect(await readBackgroundSettings(store)).toEqual(data.settings);
    expect(harness.connections).toHaveLength(0);
    expect(harness.legacy.size).toBe(2);
    expect(inspect('SELECT count(*) AS count FROM reader_meta')).toEqual({ count: 0 });

    const [state, settings, page] = await Promise.all([
      store.loadReaderState(),
      readBackgroundSettings(store),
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
    const { openDatabaseAsync } = await import('expo-sqlite');
    vi.mocked(openDatabaseAsync).mockClear();
    await store.withReaderSettings(async (read) => expect((await read()).fontScale).toBe(1.2));
    expect(openDatabaseAsync).not.toHaveBeenCalled();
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
      const store = await openLoadedStore();
      const read = (owner: typeof store) =>
        kind === 'settings'
          ? readBackgroundSettings(owner).then((settings) => settings.contentSources)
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
      expect(await exportedData(next)).toEqual(data);
    }
  );

  it.each(['backup export', 'library page'] as const)(
    'publishes a store freeze from a %s and keeps committed data for the next process',
    async (entry) => {
      const data = createEmptyReaderData();
      data.settings.fontScale = 1.25;
      data.history[topicKey(topic)] = { topic: { ...topic, replyWatermark: 5 }, savedAt: at };
      seed(data);
      const store = await openLoadedStore();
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
      await expect(store.importReaderDataBackup(JSON.stringify(data), approveReplacement)).rejects.toThrow(
        '事务状态不明'
      );
      await expect(store.commitReaderCommand({ type: 'settings', patch: { fontScale: 1.5 } })).rejects.toThrow(
        '事务状态不明'
      );
      expect(harness.queries).toEqual(queries);

      closeTestConnections();
      const next = await reopen();
      const nextListener = vi.fn();
      next.subscribeReaderStorageFreeze(nextListener)();
      expect(nextListener).not.toHaveBeenCalled();
      expect(await exportedData(next)).toEqual(data);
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
      await expectFrozenStore(store, data);
      closeTestConnections();
      const next = await reopen();
      expect(await readBackgroundSettings(next)).toEqual(data.settings);
      expect(await next.readHistoryReplyBaseline(topicKey(topic))).toEqual({ replyCount: topic.replyCount });
      expect(await exportedData(next)).toEqual(data);
    }
  );

  it('bootstraps a ready current-schema database without inspecting history or favorite payloads', async () => {
    const data = createEmptyReaderData();
    data.deletedRecords.history['v2ex:old'] = at;
    seed(data);
    const store = await openLoadedStore();
    const visited = { ...topic, source: 'v2ex' as const, id: '中文😀\0x\n2' };
    const favorite = { ...visited, id: 'a, " \\ 2' };
    await store.commitReaderCommand({ type: 'visit', topic: visited, at });
    await store.commitReaderCommand({ type: 'favorite', topic: favorite, enabled: true, at });
    closeTestConnections();
    // A virtual column fails only when SQLite evaluates it, including inside an expression or a predicate.
    withReaderDatabase((db) => {
      for (const table of ['reader_records', 'reader_deleted']) {
        db.exec(`ALTER TABLE ${table} RENAME COLUMN value TO original;
          ALTER TABLE ${table} ADD COLUMN value TEXT AS (json('!')) VIRTUAL`);
      }
    });
    const result = await (await reopen()).loadReaderState();
    expect(result).toMatchObject({
      history: { [topicKey(visited)]: true },
      favorites: { [topicKey(favorite)]: true },
      counts: { history: 1, favorites: 1 }
    });
  });

  it.each([
    [256, 1],
    [257, 2]
  ])('restores ordered UTF-8 membership after a failed read with a %i-byte key', async (bytes, maxReads) => {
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
    const { result: state, reads } = await observeReads(() => next.loadReaderState());
    expect(Object.keys(state.followedUsers)).toEqual([`linuxdo:${boundary}`, `linuxdo:${escaped}`]);
    expect(reads.filter((read) => read.records).length).toBeLessThanOrEqual(maxReads);
  });

  it('checks backup counts in a single record scan and refuses to merge over a count mismatch', async () => {
    const store = await reopen();
    await store.commitReaderCommand({ type: 'visit', topic, at });
    const { result: backup, reads } = await observeReads(() => store.exportReaderDataBackup());
    expect(JSON.parse(backup).history[topicKey(topic)]).toMatchObject({ topic });
    expect(reads.filter((read) => read.records).length).toBeLessThanOrEqual(1);

    const db = harness.connections[0]!;
    db.exec("UPDATE reader_counts SET records=0 WHERE kind='history'");
    const before = totalChanges(db);
    await expect(store.loadReaderState()).rejects.toThrow('数量核对失败');
    await expect(store.exportReaderDataBackup()).rejects.toThrow('数量核对失败');
    await expect(store.importReaderDataBackup(backup)).rejects.toThrow('数量核对失败');
    expect(totalChanges(db)).toBe(before);
  });

  it('reads a bounded first page without counting and resumes after a deleted cursor (LIBRARY-03)', async () => {
    const data = createEmptyReaderData();
    for (let index = 0; index < 151; index++) {
      const item = { ...topic, id: String(index) };
      data.history[topicKey(item)] = { topic: item, savedAt: at };
    }
    seed(data);
    const store = await openLoadedStore();
    const request = {
      collection: 'history',
      sources: ['nodeseek', 'linuxdo', 'yaohuo', 'v2ex'],
      source: 'all',
      category: 'all'
    } satisfies ReaderPageRequest;
    const first = await readIndexedPage(store, request, 1);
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
    const next = await readIndexedPage(store, { ...request, after: first.next }, 2);
    expect(next.records.map((record) => 'topic' in record && record.topic.id)).toEqual(
      Array.from({ length: 51 }, (_, index) => String(index + 50)).filter((id) => id !== '51')
    );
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
    const next = await readIndexedPage(store, { ...request, after: first.next }, 4);
    expect([...first.records, ...next.records].map((record) => 'topic' in record && record.topic.id)).toEqual(ids);
    expect(next.next).toBeUndefined();
    const mixed = await store.queryReaderPage({ ...request, sources: ['nodeseek', 'linuxdo'], after: first.next });
    expect(mixed).toEqual(next);
    await expect(store.queryReaderPage({ ...request, source: 'linuxdo' })).resolves.toEqual({ records: [] });
  });

  it('updates history and existing favorite summary atomically while preserving favorite time', async () => {
    const store = await openLoadedStore();
    await store.commitReaderCommand({ type: 'favorite', topic, enabled: true, at });
    await store.commitReaderCommand({ type: 'visit', topic: { ...topic, replyCount: 10 }, at: '2026-09-11T00:00:00Z' });
    let snapshot = await exportedData(store);
    expect(snapshot.favorites['nodeseek:1'].savedAt).toBe(at);
    expect(snapshot.favorites['nodeseek:1'].topic.replyCount).toBe(10);
    harness.fail = ['COMMIT'];
    await expect(
      store.commitReaderCommand({ type: 'visit', topic: { ...topic, replyCount: 20 }, at: '2026-09-12T00:00:00Z' })
    ).rejects.toThrow();
    snapshot = await exportedData(store);
    expect(snapshot.history['nodeseek:1'].visitCount).toBe(1);
    expect(snapshot.favorites['nodeseek:1'].topic.replyCount).toBe(10);
  });

  it('reads prior records and deletion markers in one round trip per mutation, even when absent', async () => {
    const store = await openLoadedStore();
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
      const { reads } = await observeReads(() => store.commitReaderCommand(command));
      expect(reads.filter((read) => read.records || read.deleted).length).toBeLessThanOrEqual(1);
      const snapshot = await store.exportReaderDataBackup();
      expectStoredBytes(snapshot);
    }
    const saved = await exportedData(await reopen());
    expect(saved.history[topicKey(topic)]).toMatchObject({ topic, savedAt: at, visitCount: 2 });
    expect(saved.favorites[topicKey(topic)]).toMatchObject({ topic, savedAt: at });
    expect(saved.followedUsers['nodeseek:1'].user.id).toBe('1');
    expect(saved.deletedRecords).toEqual(createEmptyReaderData().deletedRecords);
  });

  it('queues export and import among writes without overwriting later commands', async () => {
    const store = await openLoadedStore();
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
    const final = await exportedData(store);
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
    const store = await openLoadedStore();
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
    const { readVerifiedSnapshot } = await import('./readerDatabase');
    const { openDatabaseAsync } = await import('expo-sqlite');
    const db = await openDatabaseAsync('reader-data.db');
    const { data: saved } = await readVerifiedSnapshot(db);
    await db.closeAsync();

    expect(saved.history).toEqual(local.history);
    expect(saved.favorites['nodeseek:42'].topic).toMatchObject({
      url: 'https://www.nodeseek.com/post-42-1',
      authorUrl: 'https://www.nodeseek.com/space/7',
      authorAvatar: 'https://cdn.example.com/avatar.png'
    });
    expect(saved.favorites['linuxdo:1'].topic.url).toBe('https://linux.do/t/1');
    expect(Object.values(saved.followedUsers)).toMatchObject([
      {
        user: {
          id: '88',
          username: 'alice',
          url: 'https://linux.do/u/alice',
          avatar: 'https://cdn.example.com/user.png'
        }
      }
    ]);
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

  it.each([
    [1, 'v4'],
    [1500, 'v4'],
    [1500, 'warm'],
    [1500, 'cold']
  ] as const)(
    'pages 1500 linux.do follows across unrelated writes (%i numbered, import %s, LIBRARY-02)',
    async (numbered, imported) => {
      const original = createEmptyReaderData();
      for (let i = 0; i < 1500; i++) {
        const username = 'name' + i;
        const id = i < numbered ? String(888 + i) : username;
        original.followedUsers['linuxdo:' + id] = {
          user: { ...testForumUser('linuxdo', id, username), topics: [] },
          followedAt: at
        };
      }
      if (imported === 'v4') seed(original);
      const store = imported === 'cold' ? await reopen() : await openLoadedStore();
      if (imported !== 'v4') await store.importReaderDataBackup(exportReaderBackupJson(original));
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      const ids: string[] = [];
      let after: ReaderPageRequest['after'];
      do {
        if (ids.length === 50) await store.commitReaderCommand({ type: 'visit', topic, at });
        if (ids.length === 150) {
          await store.commitReaderCommand({ type: 'favorite', topic, enabled: true, at });
          await store.commitReaderCommand({ type: 'settings', patch: { theme: 'dark' } });
        }
        const { reads, result: page } = await observeReads(() => store.queryReaderPage({ ...request, after }));
        // A page, its lookahead and a revision. A directory scan cannot fit in this budget.
        expect(reads.reduce((n, read) => n + read.rows, 0)).toBeLessThanOrEqual(52);
        for (const row of page.records) if ('user' in row) ids.push(row.user.id);
        after = page.next;
      } while (after);
      expect(ids).toEqual(Object.values(original.followedUsers).map(({ user }) => user.id));
    }
  );

  it('keeps follow page ownership in sync across rollback, import and deletion (LIBRARY-02)', async () => {
    const data = createEmptyReaderData();
    const follow = (id: string, username: string, followedAt = at) => ({
      user: { ...testForumUser('linuxdo', id, username), topics: [] },
      followedAt
    });
    for (let i = 0; i < 50; i++) data.followedUsers['linuxdo:name' + i] = follow('name' + i, 'name' + i);
    data.followedUsers['linuxdo:alice'] = follow('alice', 'alice');
    data.followedUsers['linuxdo:88'] = follow('88', 'alice');
    seed(data);
    const store = await openLoadedStore();
    const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
    let { next } = await store.queryReaderPage(request);
    expect(next).toBeDefined();
    const tail = async () => (await store.queryReaderPage({ ...request, after: next })).records;
    const [previous] = await tail();
    if (!previous || !('user' in previous)) throw new Error('Missing follow');
    expect(previous).toMatchObject({ user: { id: 'alice' }, linkedUserId: '88' });
    const rename = harness.connections[0]!.prepare(
      "UPDATE reader_records SET value=json_set(value,'$.user.username',?) WHERE kind='followedUsers' AND key='linuxdo:88'"
    );
    rename.run('other');
    await store.commitReaderCommand({ type: 'visit', topic, at });
    expect(await tail()).toMatchObject([{ user: { id: 'alice' } }, { user: { id: '88' } }]);
    rename.run('alice');
    expect(await tail()).toEqual([previous]);
    const added = JSON.stringify({ version: 2, followedUsers: { 'linuxdo:89': follow('89', 'alice') } });
    harness.fail = ['COMMIT'];
    await expect(store.importReaderDataBackup(added)).rejects.toThrow('injected');
    expect(await tail()).toHaveLength(1);
    next = (await store.queryReaderPage(request)).next;
    const secondConnection = await reopen();
    const imported = await secondConnection.importReaderDataBackup(added);
    expect(imported.counts.followedUsers).toBe(53);
    const rows = await tail();
    expect(rows.map((row) => 'user' in row && row.user.id)).toEqual(['alice', '88', '89']);
    const record = rows[1]!;
    next = (await store.queryReaderPage(request)).next;
    if (!('user' in record)) throw new Error('Missing follow');
    const remove = { type: 'unfollow', record, at: '2026-10-01T00:00:00Z' } as const;
    const state = applyReaderChange(imported, await store.commitReaderCommand(remove));
    expect(state.counts.followedUsers).toBe(51);
    expect(await tail()).toMatchObject([{ user: { id: 'alice' }, linkedUserId: '89' }]);
    const stale = { ...remove, record: previous };
    const queue = createReaderCommandQueue();
    queue.restored(state, 'ready');
    const pending = queue.enqueue(stale)!;
    expect(queue.dataRef.current).toEqual(state);
    queue.settled(pending, await store.commitReaderCommand(stale));
    expect(queue.dataRef.current).toEqual(state);
    expect(await store.importReaderDataBackup(added)).toEqual(state);
  });

  it.each([false, true])(
    'prevents silently overwriting a numeric legacy name in v2 (legacy first: %s, DATA-02)',
    async (legacyFirst) => {
      const backup = (username: string, followedAt: string) =>
        JSON.stringify({
          version: 2,
          followedUsers: { 'linuxdo:888': { user: testForumUser('linuxdo', '888', username), followedAt } }
        });
      const store = await openLoadedStore();
      await store.importReaderDataBackup(backup(legacyFirst ? '888' : 'alice', at));
      const before = await store.exportReaderDataBackup();
      await expect(
        store.importReaderDataBackup(backup(legacyFirst ? 'alice' : '888', '2026-10-01T00:00:00Z'))
      ).rejects.toThrow('数字用户名');
      expect(await store.exportReaderDataBackup()).toBe(before);
    }
  );

  it.each([
    ['888', 'profile'],
    ['888', 'list'],
    ['889', 'list']
  ] as const)(
    'keeps the confirmed UID of numeric profile %s when removing via %s (USER-02, DATA-03)',
    async (username, via) => {
      const { getLinuxDoUserDetails } = await import('@/sources/linuxdo/account');
      const user = await getLinuxDoUserDetails(username, username, {
        fetcher: async (url) =>
          Response.json(
            url.endsWith('/summary.json')
              ? { user_summary: { can_see_summary_stats: true, can_see_user_actions: true } }
              : { user: { id: 888, username, name: 'Reader' } }
          )
      });
      expect(user).toMatchObject({ id: username, username, linuxDoUserId: 888 });
      const original = await openLoadedStore();
      await original.commitReaderCommand({ type: 'follow', user, enabled: true, at });
      const active = await original.exportReaderDataBackup();
      expectStoredBytes(active);
      closeTestConnections();
      const store = await openLoadedStore();
      const state = await store.importReaderDataBackup(active);
      expect(isUserFollowed(state, user)).toBe(true);
      expect(isUserFollowed(state, { ...user, id: 'previous', username: 'previous' })).toBe(true);
      expect(isUserFollowed(state, testForumUser('linuxdo', '888', '888'))).toBe(false);
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      const [record] = (await store.queryReaderPage(request)).records;
      if (!record || !('user' in record)) throw new Error('Missing follow');
      const removed = '2026-10-01T00:00:00Z';
      await store.commitReaderCommand(
        via === 'list'
          ? { type: 'unfollow', record, at: removed }
          : { type: 'follow', user, enabled: false, at: removed }
      );
      const older = (name: string) =>
        JSON.stringify({
          version: 2,
          followedUsers: { 'linuxdo:888': { user: testForumUser('linuxdo', '888', name), followedAt: at } }
        });
      for (const json of [older('previous'), active, older('previous')])
        expect((await store.importReaderDataBackup(json)).counts.followedUsers).toBe(0);
      // Same digits without a verified id still describe a legacy username.
      const legacy = await store.importReaderDataBackup(older('888'));
      expect(legacy.counts.followedUsers).toBe(1);
      expect(isUserFollowed(legacy, user)).toBe(false);
      const [unverified] = (await store.queryReaderPage(request)).records;
      if (!unverified || !('user' in unverified)) throw new Error('Missing legacy follow');
      const refollow = { type: 'follow', user, enabled: true, at: '2026-10-03T00:00:00Z' } as const;
      await expect(store.commitReaderCommand(refollow)).rejects.toThrow('关注列表');
      await store.commitReaderCommand({ type: 'unfollow', record: unverified, at: '2026-10-02T00:00:00Z' });
      await store.commitReaderCommand(refollow);
      await store.commitReaderCommand({ type: 'unfollow', record: unverified, at: '2026-10-04T00:00:00Z' });
      expect(isUserFollowed(await store.importReaderDataBackup(older('888')), user)).toBe(true);
      expectStoredBytes(await store.exportReaderDataBackup());
    }
  );

  it.each([false, true])(
    'transfers a list removal without deleting the other owner of a numeric v2 key (remove name %s, DATA-03)',
    async (removeName) => {
      const follow = (username: string) =>
        JSON.stringify({
          version: 2,
          followedUsers: { 'linuxdo:888': { user: testForumUser('linuxdo', '888', username), followedAt: at } }
        });
      const [removed, kept] = removeName ? ['888', 'alice'] : ['alice', '888'];
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      const source = await openLoadedStore();
      await source.importReaderDataBackup(follow(removed));
      const [record] = (await source.queryReaderPage(request)).records;
      if (!record || !('user' in record)) throw new Error('Missing follow');
      await source.commitReaderCommand({ type: 'unfollow', record, at: '2026-10-01T00:00:00Z' });
      const removal = await source.exportReaderDataBackup();
      expectStoredBytes(removal);
      expect((await source.importReaderDataBackup(follow(removed))).counts.followedUsers).toBe(0);
      expect((await source.importReaderDataBackup(follow(kept))).counts.followedUsers).toBe(1);
      await withFreshLibrary(async () => {
        const target = await openLoadedStore();
        const state = await target.importReaderDataBackup(follow(kept));
        expect(await target.importReaderDataBackup(removal)).toEqual(state);
        const result = await target.exportReaderDataBackup();
        expectStoredBytes(result);
        closeTestConnections();
        const restarted = await openLoadedStore();
        for (const json of [removal, follow(removed), follow(kept), result]) {
          expect(await restarted.importReaderDataBackup(json)).toEqual(state);
          expect(await restarted.exportReaderDataBackup()).toBe(result);
        }
        expect((await restarted.queryReaderPage(request)).records).toMatchObject([{ user: { username: kept } }]);
      });
    }
  );

  it('keeps local refollows recoverable across an untyped removal and clock skew (USER-02, DATA-03)', async () => {
    const store = await openLoadedStore();
    const user = { ...testForumUser('linuxdo', 'alice', 'alice'), linuxDoUserId: 757 };
    const markers = { 'linuxdo:757': at, 'linuxdo:alice': at };
    await store.importReaderDataBackup(JSON.stringify({ version: 2, deletedRecords: { followedUsers: markers } }));
    const before = await store.exportReaderDataBackup();
    const refollow = (offset: number) =>
      store.commitReaderCommand({
        type: 'follow',
        user,
        enabled: true,
        at: new Date(Date.parse(at) + offset).toISOString()
      });
    for (const offset of [-1000, 0]) {
      await expect(refollow(offset)).rejects.toThrow('删除标记');
      expect(await store.exportReaderDataBackup()).toBe(before);
    }

    await refollow(1000);
    const active = await store.exportReaderDataBackup();
    expect(JSON.parse(active).deletedRecords.followedUsers).toEqual(markers);
    const history = JSON.stringify({ version: 2, history: { [topicKey(topic)]: { topic, savedAt: at } } });
    expect((await store.importReaderDataBackup(history)).counts).toMatchObject({ history: 1, followedUsers: 1 });
    await withFreshLibrary(async () => {
      const target = await reopen();
      for (const backup of [active, before, active]) {
        expect(isUserFollowed(await target.importReaderDataBackup(backup), user)).toBe(true);
        expect(await target.exportReaderDataBackup()).toBe(active);
      }
    });
  });

  it.each([false, true])(
    'aborts an ambiguous old numeric removal without applying unrelated changes (import removal %s, DATA-03)',
    async (importRemoval) => {
      const follow = createEmptyReaderData();
      follow.followedUsers['linuxdo:87'] = {
        user: { ...testForumUser('linuxdo', '87', 'alice'), topics: [] },
        followedAt: at
      };
      const deletion = createEmptyReaderData();
      deletion.deletedRecords.followedUsers['linuxdo:87'] = at;
      const [local, incoming] = importRemoval ? [follow, deletion] : [deletion, follow];
      incoming.history[topicKey(topic)] = { topic, savedAt: at };
      const store = await openLoadedStore();
      await store.importReaderDataBackup(exportReaderBackupJson(local));
      const before = await store.exportReaderDataBackup();
      await expect(store.importReaderDataBackup(exportReaderBackupJson(incoming))).rejects.toThrow('删除标记');
      expect(await store.exportReaderDataBackup()).toBe(before);
    }
  );

  it.each([false, true])(
    'keeps the other follow when a linux.do username equals a UID (remove by name %s, USER-02)',
    async (removeNumericName) => {
      const alice = { ...testForumUser('linuxdo', 'alice', 'alice'), linuxDoUserId: 888 };
      const numeric = { ...testForumUser('linuxdo', '888', '888'), linuxDoUserId: 999 };
      const [removed, kept] = removeNumericName ? [numeric, alice] : [alice, numeric];
      const store = await openLoadedStore();
      const command = { type: 'follow', enabled: true, at } as const;
      for (const user of [removed, kept]) await store.commitReaderCommand({ ...command, user });
      const backup = await store.exportReaderDataBackup();
      expect(Object.keys(JSON.parse(backup).followedUsers).sort()).toEqual(['linuxdo:888', 'linuxdo:999']);
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      const both = await store.importReaderDataBackup(backup);
      expect((await store.queryReaderPage(request)).records).toHaveLength(2);
      const change = await store.commitReaderCommand({
        ...command,
        user: removed,
        enabled: false,
        at: '2026-10-01T00:00:00Z'
      });
      const state = applyReaderChange(both, change);
      expect(state.counts.followedUsers).toBe(1);
      expect(isUserFollowed(state, removed)).toBe(false);
      expect(isUserFollowed(state, kept)).toBe(true);
      const restarted = await reopen();
      const saved = await restarted.exportReaderDataBackup();
      expect(await restarted.importReaderDataBackup(backup)).toEqual(state);
      expect(await restarted.importReaderDataBackup(backup)).toEqual(state);
      expect(await restarted.exportReaderDataBackup()).toEqual(saved);
      expect((await restarted.queryReaderPage(request)).records).toMatchObject([{ user: { username: kept.username } }]);
      expectStoredBytes(saved);
    }
  );

  it('restores one linux.do follow across profile reads, removal and reimport (USER-02, LIBRARY-02)', async () => {
    const store = await openLoadedStore();
    const { getLinuxDoUserDetails } = await import('@/sources/linuxdo/account');
    const user = { ...testForumUser('linuxdo', '88', 'alice'), topics: [] };
    const json = JSON.stringify({ version: 2, followedUsers: { 'linuxdo:88': { user, followedAt: at } } });
    await store.importReaderDataBackup(json);
    const restored = await reopen();
    const profile = await getLinuxDoUserDetails(user.id, user.username, {
      fetcher: async () =>
        Response.json({
          user_summary: { topic_count: 0, post_count: 0, user: { id: 88, username: 'alice', name: 'Alice' } },
          topics: []
        })
    });
    expect(isUserFollowed(await restored.loadReaderState(), profile)).toBe(true);
    const follow = { type: 'follow', user: profile, at: '2026-10-01T00:00:00Z' } as const;
    await restored.commitReaderCommand({ ...follow, enabled: true });
    const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
    expect((await restored.queryReaderPage(request)).records).toMatchObject([
      { user: { id: '88', username: 'alice' } }
    ]);
    expect(Object.keys((await exportedData(restored)).followedUsers)).toEqual(['linuxdo:88']);
    expect(inspect('SELECT bytes FROM reader_meta')).toEqual({
      bytes: Buffer.byteLength(await restored.exportReaderDataBackup())
    });
    await restored.commitReaderCommand({ ...follow, enabled: false });
    expect((await restored.importReaderDataBackup(json)).counts.followedUsers).toBe(0);
    expect((await restored.queryReaderPage(request)).records).toEqual([]);
    const renamed = json.replaceAll('alice', 'former-name');
    closeTestConnections();
    const restarted = await openLoadedStore();
    expect((await restarted.importReaderDataBackup(renamed)).counts.followedUsers).toBe(0);
    const backup = await restarted.exportReaderDataBackup();
    expectStoredBytes(backup);
    expect(JSON.parse(backup).deletedRecords.followedUsers).toMatchObject({ 'linuxdo-uid:88': follow.at });
    await restarted.importReaderDataBackup(renamed);
    expect(await restarted.exportReaderDataBackup()).toBe(backup);
    await restarted.commitReaderCommand({ ...follow, enabled: true, at: '2026-10-02T00:00:00Z' });
    expect(isUserFollowed(await restarted.importReaderDataBackup(renamed), profile)).toBe(true);
    expect((await restarted.queryReaderPage(request)).records).toHaveLength(1);
  });

  it.each([
    [89, 'alice', 'none'],
    [89, '88', 'none'],
    [88, 'renamed', 'none'],
    [88, 'renamed', 'name only'],
    [88, 'renamed', 'conflict']
  ] as const)(
    'targets the confirmed linux.do account %s/%s across profile toggles (%s, USER-02)',
    async (id, username, extra) => {
      const { getLinuxDoUserDetails } = await import('@/sources/linuxdo/account');
      const profile = await getLinuxDoUserDetails(username, username, {
        fetcher: async () =>
          Response.json({
            user_summary: { can_see_summary_stats: true, can_see_user_actions: true },
            users: [
              { id: 76, username: 'other' },
              { id, username, name: 'Reader' }
            ]
          })
      });
      expect(profile.id).toBe(username);
      const original = createEmptyReaderData();
      original.followedUsers['linuxdo:88'] = {
        user: { ...testForumUser('linuxdo', '88', 'alice'), topics: [] },
        followedAt: at
      };
      if (extra !== 'none')
        original.followedUsers['linuxdo:renamed'] = {
          user: { ...testForumUser('linuxdo', 'renamed', 'renamed'), topics: [] },
          followedAt: at
        };
      if (extra === 'conflict')
        original.followedUsers['linuxdo:89'] = {
          user: { ...testForumUser('linuxdo', '89', 'renamed'), topics: [] },
          followedAt: at
        };
      const backup = exportReaderBackupJson(original);
      const store = await openLoadedStore();
      await store.importReaderDataBackup(backup);
      closeTestConnections();
      const reopened = await openLoadedStore();
      const queue = createReaderCommandQueue();
      queue.restored(await reopened.loadReaderState(), 'ready');
      const wasFollowed = id === 88;
      expect(isUserFollowed(queue.dataRef.current, profile)).toBe(wasFollowed);
      const toggle = async (enabled: boolean, at: string) => {
        const command = { type: 'follow', user: profile, at, enabled } as const;
        const operation = queue.enqueue(command)!;
        expect(isUserFollowed(queue.dataRef.current, profile)).toBe(enabled);
        queue.settled(operation, await reopened.commitReaderCommand(command));
        expect(queue.dataRef.current).toEqual(await reopened.loadReaderState());
        expect(isUserFollowed(queue.dataRef.current, profile)).toBe(enabled);
      };
      if (!wasFollowed) {
        await toggle(true, '2026-10-01T00:00:00Z');
        expect(queue.dataRef.current.counts.followedUsers).toBe(2);
        const saved = await exportedData(reopened);
        expect(saved.followedUsers['linuxdo:89']?.user).toEqual({
          ...testForumUser('linuxdo', '89', username),
          displayName: 'Reader',
          topics: []
        });
        expect(saved.followedUsers['linuxdo:88']).toEqual(original.followedUsers['linuxdo:88']);
      }
      await toggle(false, '2026-10-02T00:00:00Z');
      closeTestConnections();
      const restarted = await openLoadedStore();
      const expected = extra === 'conflict' ? ['linuxdo:89', 'linuxdo:renamed'] : wasFollowed ? [] : ['linuxdo:88'];
      expect((await restarted.importReaderDataBackup(backup)).counts.followedUsers).toBe(expected.length ? 1 : 0);
      const result = await exportedData(restarted);
      expect(Object.keys(result.followedUsers).sort()).toEqual(expected);
      expect(result.deletedRecords.followedUsers['linuxdo-uid:' + id]).toBe('2026-10-02T00:00:00Z');
      expectStoredBytes(JSON.stringify(result));
    }
  );

  it.each([
    ['alice', 'alice', []],
    ['alice', 'alice', [88, 89]],
    ['88', 'alice', []],
    ['88', null, []],
    ['alice', '88', [88]]
  ] as const)(
    'protects an ambiguous linux.do profile %s (old name %s, ids %j, USER-02)',
    async (username, oldName, ids) => {
      const { getLinuxDoUserDetails } = await import('@/sources/linuxdo/account');
      const profile = await getLinuxDoUserDetails(username, username, {
        fetcher: async () =>
          Response.json({
            user_summary: { can_see_summary_stats: true, can_see_user_actions: true },
            users: ids.map((id) => ({ id, username, name: 'Reader' }))
          })
      });
      const original = createEmptyReaderData();
      if (oldName)
        original.followedUsers['linuxdo:88'] = {
          user: { ...testForumUser('linuxdo', '88', oldName), topics: [] },
          followedAt: at
        };
      const store = await openLoadedStore();
      const state = await store.importReaderDataBackup(exportReaderBackupJson(original));
      expect(isUserFollowed(state, profile)).toBe(false);
      const before = await store.exportReaderDataBackup();
      await expect(store.commitReaderCommand({ type: 'follow', user: profile, enabled: true, at })).rejects.toThrow(
        '关注列表'
      );
      expect(await store.exportReaderDataBackup()).toBe(before);
    }
  );

  it.each([
    ['alice', 'same backup'],
    ['alice', 'unrelated history'],
    ['bob', 'same backup']
  ])('keeps another numbered follow (%s) when merging %s after restart (DATA-03, LIBRARY-02)', async (name, replay) => {
    const follow = (id: string, username: string, followedAt = at) =>
      JSON.stringify({
        version: 2,
        followedUsers: { ['linuxdo:' + id]: { user: testForumUser('linuxdo', id, username), followedAt } }
      });
    const first = follow('88', 'alice');
    const second = follow('89', name);
    const removedAt = '2026-10-01T00:00:00Z';
    const source = await openLoadedStore();
    await source.importReaderDataBackup(first);
    await source.commitReaderCommand({
      type: 'follow',
      user: testForumUser('linuxdo', 'alice', 'alice'),
      enabled: false,
      at: removedAt
    });
    const removal = await source.exportReaderDataBackup();
    await withFreshLibrary(async () => {
      const receiver = await openLoadedStore();
      await receiver.importReaderDataBackup(first);
      expect((await receiver.importReaderDataBackup(second)).counts.followedUsers).toBe(2);
      expect((await receiver.importReaderDataBackup(removal)).counts.followedUsers).toBe(1);
      closeTestConnections();
      const restarted = await openLoadedStore();
      const history = JSON.stringify({ version: 2, history: { [topicKey(topic)]: { topic, savedAt: at } } });
      for (const json of [replay === 'same backup' ? removal : history, second, follow('88', 'old-name')]) {
        expect((await restarted.importReaderDataBackup(json)).counts.followedUsers).toBe(1);
        const backup = await exportedData(restarted);
        expect(Object.keys(backup.followedUsers)).toEqual(['linuxdo:89']);
        expect(backup.deletedRecords.followedUsers['linuxdo-uid:88']).toBe(removedAt);
        expect(backup.deletedRecords.followedUsers['linuxdo-uid:89']).toBeUndefined();
      }
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      expect((await restarted.queryReaderPage(request)).records).toMatchObject([
        { user: { id: '89', username: name } }
      ]);
      await restarted.importReaderDataBackup(follow('88', 'new-name', '2026-11-01T00:00:00Z'));
      expect((await restarted.importReaderDataBackup(removal)).counts.followedUsers).toBe(2);
      expectStoredBytes(await restarted.exportReaderDataBackup());
    });
  });

  it.each([false, true])(
    'projects the latest live alias once and retains both v2 identities (newer numeric: %s, LIBRARY-02)',
    async (newerNumeric) => {
      const row = (id: string, username: string, followedAt: string) => ({
        user: { ...testForumUser('linuxdo', id, username), topics: [] },
        followedAt
      });
      const moreRecent = '2026-10-02T00:00:00Z';
      const local = createEmptyReaderData();
      local.followedUsers['linuxdo:88'] = row('88', 'old-name', '2026-09-01T00:00:00Z');
      seed(local);
      const incoming = createEmptyReaderData();
      incoming.followedUsers['linuxdo:88'] = row('88', 'alice', newerNumeric ? moreRecent : at);
      incoming.followedUsers['linuxdo:alice'] = row('alice', 'alice', newerNumeric ? at : moreRecent);
      const backup = exportReaderBackupJson(incoming);
      const store = await openLoadedStore();
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      const state = await store.importReaderDataBackup(backup);
      expect(state.counts.followedUsers).toBe(1);
      expect(isUserFollowed(state, testForumUser('linuxdo', 'alice', 'alice'))).toBe(true);
      expect(isUserFollowed(state, testForumUser('linuxdo', 'old-name', 'old-name'))).toBe(false);
      const merged = await store.exportReaderDataBackup();
      expect(JSON.parse(merged).followedUsers).toEqual(incoming.followedUsers);
      closeTestConnections();
      const restarted = await openLoadedStore();
      expect((await restarted.importReaderDataBackup(backup)).counts.followedUsers).toBe(1);
      expect(await restarted.exportReaderDataBackup()).toBe(merged);
      expectStoredBytes(merged);
      const { records } = await restarted.queryReaderPage(request);
      expect(records).toMatchObject([
        { user: { id: newerNumeric ? '88' : 'alice', username: 'alice' }, followedAt: moreRecent }
      ]);
      const record = records[0]!;
      if (!('user' in record)) throw new Error('Missing follow');
      await restarted.commitReaderCommand({ type: 'unfollow', record, at: '2026-11-01T00:00:00Z' });
      expect((await restarted.importReaderDataBackup(backup)).counts.followedUsers).toBe(0);
      expect((await restarted.importReaderDataBackup(exportReaderBackupJson(local))).counts.followedUsers).toBe(0);
      expect((await restarted.queryReaderPage(request)).records).toEqual([]);
      expectStoredBytes(await restarted.exportReaderDataBackup());
    }
  );

  it.each([false, true])(
    'keeps an older username-only follow when replaying numbered removals (crossed: %s, DATA-03, LIBRARY-02)',
    async (crossed) => {
      const row = (id: string) => ({ user: { ...testForumUser('linuxdo', id, 'alice'), topics: [] }, followedAt: at });
      const local = createEmptyReaderData();
      const remote = createEmptyReaderData();
      const removedAt = '2026-10-01T00:00:00Z';
      local.followedUsers['linuxdo:alice'] = row('alice');
      remote.followedUsers['linuxdo:89'] = row('89');
      if (crossed) {
        local.followedUsers['linuxdo:88'] = row('88');
        local.followedUsers['linuxdo:89'] = row('89');
        remote.deletedRecords.followedUsers['linuxdo-uid:88'] = '2026-10-02T00:00:00Z';
      } else local.deletedRecords.followedUsers['linuxdo-uid:89'] = removedAt;
      seed(local);
      const store = await openLoadedStore();
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      if (crossed) {
        const { records } = await store.queryReaderPage(request);
        const record = records.find((row) => 'user' in row && row.user.id === '89');
        if (!record || !('user' in record)) throw new Error('Missing numbered follow');
        await store.commitReaderCommand({ type: 'unfollow', record, at: removedAt });
      }
      const backup = exportReaderBackupJson(remote);
      expect((await store.importReaderDataBackup(backup)).counts.followedUsers).toBe(1);
      const merged = await store.exportReaderDataBackup();
      closeTestConnections();
      const restarted = await openLoadedStore();
      expect((await restarted.importReaderDataBackup(backup)).counts.followedUsers).toBe(1);
      expect((await restarted.queryReaderPage(request)).records).toMatchObject([{ user: { id: 'alice' } }]);
      expect((await exportedData(restarted)).deletedRecords.followedUsers).toEqual({
        ...remote.deletedRecords.followedUsers,
        'linuxdo-uid:89': removedAt
      });
      expect(await restarted.exportReaderDataBackup()).toBe(merged);
      expectStoredBytes(merged);
    }
  );

  it.each([false, true])(
    'keeps legacy linux.do follow ownership across restart (conflict: %s, LIBRARY-02, DATA-02)',
    async (conflict) => {
      const data = createEmptyReaderData();
      const row = (id: string, followedAt = at) => ({
        user: { ...testForumUser('linuxdo', id, 'alice'), topics: [] },
        followedAt
      });
      data.followedUsers['linuxdo:88'] = row('88');
      const later = '2026-09-11T00:00:00Z';
      data.followedUsers['linuxdo:alice'] = row('alice', later);
      if (conflict) data.followedUsers['linuxdo:89'] = row('89');
      seed(data);
      await openLoadedStore();
      closeTestConnections();
      const store = await openLoadedStore();
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      const state = await store.loadReaderState();
      const page = await store.queryReaderPage(request);
      expect(state.counts.followedUsers).toBe(conflict ? 3 : 1);
      expect(isUserFollowed(state, row('alice').user)).toBe(true);
      expect(page.records).toHaveLength(state.counts.followedUsers);
      expect(page.records[0]).toMatchObject({ followedAt: later });
      const selected = page.records[conflict ? 1 : 0]!;
      if (!('user' in selected)) throw new Error('Missing follow');
      expect(selected.storageKey).toBe(conflict ? 'linuxdo:88' : 'linuxdo:alice');
      const remove = { type: 'unfollow', record: selected, at: '2026-10-01T00:00:00Z' } as const;
      harness.fail = ['INSERT INTO reader_deleted'];
      await expect(store.commitReaderCommand(remove)).rejects.toThrow('injected');
      expect(await store.queryReaderPage(request)).toEqual(page);
      const changed = applyReaderChange(state, await store.commitReaderCommand(remove));
      closeTestConnections();
      const restarted = await openLoadedStore();
      expect(await restarted.loadReaderState()).toEqual(changed);
      const saved = await exportedData(restarted);
      expectStoredBytes(JSON.stringify(saved));
      expect(Object.keys(saved.followedUsers).sort()).toEqual(conflict ? ['linuxdo:89', 'linuxdo:alice'] : []);
      expect(saved.deletedRecords.followedUsers).toEqual(
        conflict ? { 'linuxdo-uid:88': remove.at } : { 'linuxdo-uid:88': remove.at, 'linuxdo:alice': remove.at }
      );
      const next = await restarted.importReaderDataBackup(JSON.stringify(data));
      // A v2 UID deletion cannot carry the username of the removed id. Check both surviving
      // records in the portable data, even if they now have just one identifiable username.
      expect(Object.keys((await exportedData(restarted)).followedUsers).sort()).toEqual(
        Object.keys(saved.followedUsers).sort()
      );
      expect(next.counts.followedUsers).toBe(conflict ? 1 : 0);
      expect(isUserFollowed(next, row('alice').user)).toBe(conflict);
      expect((await restarted.queryReaderPage(request)).records).toHaveLength(next.counts.followedUsers);
      if (!conflict) {
        await restarted.commitReaderCommand({
          type: 'follow',
          user: row('alice').user,
          enabled: true,
          at: '2026-10-02T00:00:00Z'
        });
        await restarted.commitReaderCommand(remove);
        expect((await restarted.loadReaderState()).counts.followedUsers).toBe(1);
      }
    }
  );

  it.each([true, false])(
    'ignores a second removal after the selected row was folded away (newer number %s, LIBRARY-02)',
    async (newerNumber) => {
      const data = createEmptyReaderData();
      for (const id of ['alice', '88', '89']) {
        data.followedUsers['linuxdo:' + id] = {
          user: { ...testForumUser('linuxdo', id, 'alice'), topics: [] },
          followedAt: (id === 'alice') === newerNumber ? at : '2026-09-11T00:00:00Z'
        };
      }
      const store = await openLoadedStore();
      await store.importReaderDataBackup(exportReaderBackupJson(data));
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      const { records } = await store.queryReaderPage(request);
      const remove = (id: string) => {
        const record = records.find((item) => 'user' in item && item.user.id === id);
        if (!record || !('user' in record)) throw new Error('Missing follow');
        return store.commitReaderCommand({ type: 'unfollow', record, at: '2026-10-01T00:00:00Z' });
      };
      await Promise.all([remove('88'), remove(newerNumber ? 'alice' : '89')]);
      expect((await store.queryReaderPage(request)).records).toHaveLength(1);
      const saved = await exportedData(store);
      expect(Object.keys(saved.followedUsers).sort()).toEqual(['linuxdo:89', 'linuxdo:alice']);
      expect(Object.keys(saved.deletedRecords.followedUsers)).toEqual(['linuxdo-uid:88']);
    }
  );

  it('[DATA-02, USER-02] retains newer UID removals when an alias is unfollowed after clock rollback', async () => {
    const day = (n: number) => '2026-02-0' + n + 'T00:00:00Z';
    const user = { ...testForumUser('linuxdo', 'oldname', 'oldname'), linuxDoUserId: 888 };
    const follow = { type: 'follow', user, enabled: true } as const;
    const a = await openLoadedStore();
    await a.commitReaderCommand({ ...follow, at: day(5) });
    const older = await a.exportReaderDataBackup();
    await a.commitReaderCommand({ ...follow, at: day(6), enabled: false });
    const deleted = await a.exportReaderDataBackup();
    await withFreshLibrary(async () => {
      const current = { ...testForumUser('linuxdo', 'alice', 'alice'), linuxDoUserId: 888 };
      const b = await openLoadedStore();
      await b.commitReaderCommand({ ...follow, user: testForumUser('linuxdo', 'alice', 'alice'), at: day(3) });
      await b.importReaderDataBackup(deleted);
      expect((await exportedData(b)).followedUsers['linuxdo:alice']).toBeDefined();
      await b.commitReaderCommand({ ...follow, user: current, at: day(4), enabled: false });
      expect((await exportedData(b)).followedUsers).toEqual({});
      const restored = await openLoadedStore();
      await restored.importReaderDataBackup(older);
      const data = await exportedData(restored);
      expect(data.followedUsers).toEqual({});
      expect(data.deletedRecords.followedUsers['linuxdo-uid:888']).toBe(day(6));
      await restored.commitReaderCommand({ ...follow, at: day(7) });
      expect((await exportedData(await reopen())).followedUsers['linuxdo:888']?.followedAt).toBe(day(7));
    });
  });

  it('keeps a new follow when an old list still offers removal of the same account (LIBRARY-02)', async () => {
    const store = await openLoadedStore();
    const user = testForumUser('linuxdo', '88', 'alice');
    const follow = { type: 'follow', user, enabled: true, at } as const;
    await store.commitReaderCommand(follow);
    const page = await store.queryReaderPage({
      collection: 'followedUsers',
      sources: ['linuxdo'],
      source: 'all',
      category: 'all'
    });
    const [record] = page.records;
    if (!record || !('user' in record)) throw new Error('Missing follow');
    await store.commitReaderCommand({ ...follow, enabled: false, at: '2026-09-11T00:00:00Z' });
    await store.commitReaderCommand({ ...follow, at: '2026-09-12T00:00:00Z' });
    await store.commitReaderCommand({ type: 'unfollow', record, at: '2026-09-13T00:00:00Z' });
    const saved = await exportedData(await reopen());
    expect(saved.followedUsers['linuxdo:88']?.followedAt).toBe('2026-09-12T00:00:00Z');
    expect(saved.deletedRecords.followedUsers).toEqual({ 'linuxdo:alice': '2026-09-11T00:00:00Z' });
  });

  it.each(['linuxdo:88', 'linuxdo:alice'])(
    'removes only the selected row when two numbered accounts share a username (%s)',
    async (storageKey) => {
      const row = (id: string) => ({ user: { ...testForumUser('linuxdo', id, 'alice'), topics: [] }, followedAt: at });
      const original = createEmptyReaderData();
      original.followedUsers = { 'linuxdo:88': row('88'), 'linuxdo:alice': row('89') };
      seed(original);
      const store = await openLoadedStore();
      const request = { collection: 'followedUsers', sources: ['linuxdo'], source: 'all', category: 'all' } as const;
      const state = await store.loadReaderState();
      const page = await store.queryReaderPage(request);
      expect(page.records).toHaveLength(2);
      const selected = page.records.find((record) => 'user' in record && record.storageKey === storageKey);
      if (!selected || !('user' in selected)) throw new Error('Missing selected follow');
      const remove = { type: 'unfollow', record: selected, at: '2026-11-01T00:00:00Z' } as const;
      const next = applyReaderChange(state, await store.commitReaderCommand(remove));
      closeTestConnections();
      const restarted = await openLoadedStore();
      expect(await restarted.loadReaderState()).toEqual(next);
      const backup = await exportedData(restarted);
      const other = selected.user.id === '88' ? '89' : '88';
      expect(Object.keys(backup.followedUsers)).toEqual(['linuxdo:' + other]);
      expect(backup.deletedRecords.followedUsers).toEqual({ ['linuxdo-uid:' + selected.user.id]: remove.at });
      expect((await restarted.importReaderDataBackup(exportReaderBackupJson(original))).counts.followedUsers).toBe(1);
      expect((await restarted.queryReaderPage(request)).records).toMatchObject([{ user: { id: other } }]);
    }
  );

  it.each(['{broken', '{"version":1}'])('rejects invalid backup %s without changing committed data', async (json) => {
    const store = await openLoadedStore();
    await store.commitReaderCommand({ type: 'favorite', topic, enabled: true, at });
    const before = await store.exportReaderDataBackup();
    await expect(async () => store.importReaderDataBackup(json)).rejects.toThrow();
    expect(await (await reopen()).exportReaderDataBackup()).toBe(before);
  });

  it('rolls back a failed bulk backup import before applying later queued writes', async () => {
    const store = await openLoadedStore();
    await store.commitReaderCommand({ type: 'favorite', topic, enabled: true, at });
    const incoming = createEmptyReaderData();
    incoming.deletedRecords.favorites[topicKey(topic)] = at;
    incoming.history['nodeseek:2'] = { topic: { ...topic, id: '2' }, savedAt: at };
    harness.fail = ['INSERT INTO reader_records'];
    const imported = store.importReaderDataBackup(JSON.stringify(incoming));
    const later = store.commitReaderCommand({ type: 'visit', topic: { ...topic, id: '3' }, at });
    await expect(imported).rejects.toThrow('injected storage failure');
    await later;
    const final = await exportedData(await reopen());
    expect(Object.keys(final.favorites)).toEqual(['nodeseek:1']);
    expect(final.deletedRecords.favorites).toEqual({});
    expect(Object.keys(final.history)).toEqual(['nodeseek:3']);
  });

  it.each([topic.title, '更新'])('limits writes for identical and newer backups (%s)', async (title) => {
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
    const before = totalChanges(db);
    // Expressions hide column origins and a query plan may expose only the table alias.
    let reads = 0;
    db.function('readMeta', () => ++reads);
    db.exec(`ALTER TABLE reader_meta RENAME TO saved_meta;
      CREATE VIEW reader_meta AS SELECT * FROM saved_meta WHERE readMeta()`);
    await store.importReaderDataBackup(backup);
    db.exec('DROP VIEW reader_meta; ALTER TABLE saved_meta RENAME TO reader_meta');
    expect(totalChanges(db) - before).toBe(0);
    // One metadata row for the merge and one for the resulting membership.
    expect(reads).toBeLessThanOrEqual(2);

    await store.commitReaderCommand({
      type: 'follow',
      user: { ...testForumUser('linuxdo', 'alice', 'alice'), linuxDoUserId: 88 },
      enabled: true,
      at
    });
    const beforeHistory = totalChanges(db);
    const incoming = await exportedData(store);
    incoming.history['nodeseek:70']!.savedAt = '2026-09-11T00:00:00.000Z';
    incoming.history['nodeseek:70']!.topic.title = title;
    await store.importReaderDataBackup(JSON.stringify({ version: 2, history: incoming.history }));
    // A newer visit can leave the byte count unchanged. Unrelated follows need no writes.
    expect(totalChanges(db) - beforeHistory).toBeLessThanOrEqual(2);
    const saved = await (await reopen()).exportReaderDataBackup();
    const actual: ReaderData = JSON.parse(saved);
    expect(actual).toEqual(incoming);
    expect(Object.keys(actual.history)).toEqual([
      'nodeseek:70',
      ...Object.keys(incoming.history).filter((key) => key !== 'nodeseek:70')
    ]);
    expectStoredBytes(saved);
  });

  describe('unreadable legacy recovery', () => {
    const full = exportReaderBackupJson(createEmptyReaderData());
    beforeEach(() => {
      const local = createEmptyReaderData();
      local.history[topicKey(topic)] = { topic, savedAt: at };
      seed(local);
      harness.legacy.set('reader-data', JSON.stringify(local).slice(0, -1));
    });

    async function expectPreserved(before: Map<string, string>) {
      await expect((await reopen()).loadReaderState()).rejects.toThrow(SyntaxError);
      expect(inspect('SELECT count(*) AS count FROM reader_meta')).toEqual({ count: 0 });
      expect(harness.legacy).toEqual(before);
      expect(harness.connections).toHaveLength(0);
    }

    it.each([
      { version: 2, settings: { theme: 'dark' } },
      { version: 2, history: {} },
      { ...createEmptyReaderData(), deletedRecords: { favorites: {}, history: {} } }
    ])('keeps both originals and never offers replacement on partial import %#', async (partial) => {
      const store = await reopen();
      await expect(store.loadReaderState()).rejects.toThrow(SyntaxError);
      const before = new Map(harness.legacy);
      const confirm = vi.fn(async () => true);
      await expect(
        store.importReaderDataBackup(JSON.stringify(partial), { ...approveReplacement, confirm })
      ).rejects.toThrow(/完整备份.*收藏、关注、历史.*删除记录/);
      expect(confirm).not.toHaveBeenCalled();
      await expectPreserved(before);
    });

    it('requires explicit approval, releases the queue while asking and leaves no marker after cancellation', async () => {
      const store = await reopen();
      const before = new Map(harness.legacy);
      await expect(store.importReaderDataBackup(full)).rejects.toThrow();
      const confirm = vi.fn(async () => {
        expect(harness.connections).toHaveLength(0);
        expect((await readBackgroundSettings(store)).fontScale).toBe(createEmptyReaderData().settings.fontScale);
        return false;
      });
      await expect(store.importReaderDataBackup(full, { ...approveReplacement, confirm })).rejects.toThrow('取消');
      expect(confirm).toHaveBeenCalledTimes(1);
      await expectPreserved(before);
    });

    it.each(['reader-data', 'reader-settings', 'status'])('rejects approval after a change to %s', async (key) => {
      const store = await reopen();
      const expected = new Map(harness.legacy);
      let active = true;
      const confirm = vi.fn(async () => {
        if (key === 'status') active = false;
        else {
          const changed = expected.get(key) + ' ';
          expected.set(key, changed);
          harness.legacy.set(key, changed);
        }
        return true;
      });
      await expect(store.importReaderDataBackup(full, { isCurrent: () => active, confirm })).rejects.toThrow('变化');
      expect(confirm).toHaveBeenCalledTimes(1);
      await expectPreserved(expected);
    });

    it.each(['same', 'another'])('rejects an approval after the %s store has restored the database', async (source) => {
      const store = await reopen();
      const incoming = createEmptyReaderData();
      incoming.settings.fontScale = 1.3;
      const confirm = async () => {
        const other = source === 'same' ? store : await reopen();
        await other.importReaderDataBackup(full, approveReplacement);
        return true;
      };
      await expect(
        store.importReaderDataBackup(exportReaderBackupJson(incoming), { ...approveReplacement, confirm })
      ).rejects.toThrow('变化');
      expect(await (await reopen()).exportReaderDataBackup()).toBe(full);
    });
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

      const local = { ...incoming.settings, theme: 'dark', fontScale: 1.25 };
      harness.legacy.set('reader-settings', JSON.stringify(local));
      const settings = cleanup === 'pending' ? { fontScale: 1.3 } : undefined;
      const backup = JSON.stringify({ ...incoming, settings });
      const expectedSettings = { ...local, ...settings };
      const restored = await store.importReaderDataBackup(backup, approveReplacement);
      expect(restored.settings).toEqual(expectedSettings);
      expect(restored.counts.history).toBe(1);
      await store.importReaderDataBackup(backup);
      expect(harness.connections).toHaveLength(1);
      expect(inspect('SELECT status FROM reader_meta')).toEqual({
        status: cleanup === 'pending' ? 'cleanup_pending' : 'ready'
      });
      await store.commitReaderCommand({ type: 'visit', topic: { ...topic, id: '2' }, at });
      expect((await store.loadReaderState()).counts.history).toBe(2);
      expect(await readBackgroundSettings(store)).toEqual(expectedSettings);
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

    await expect(store.importReaderDataBackup(JSON.stringify(incoming), approveReplacement)).rejects.toThrow(
      '事务状态不明'
    );
    expect(harness.connections).toHaveLength(0);
    expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'cleanup_pending' });
    await expectFrozenStore(store, incoming);

    const next = await reopen();
    expect((await next.loadReaderState()).settings.fontScale).toBe(1.3);
    expect(await exportedData(next)).toEqual(incoming);
    expect(inspect('SELECT status FROM reader_meta')).toEqual({ status: 'ready' });
  });

  it('preserves cold recovery write and connection-close failures together', async () => {
    const incoming = createEmptyReaderData();
    incoming.history[topicKey(topic)] = { topic, savedAt: at };
    const closeFailure = new Error('injected close failure');
    harness.fail = ['INSERT INTO reader_records'];
    harness.closeFailure = closeFailure;
    const store = await reopen();

    const failure: unknown = await store
      .importReaderDataBackup(JSON.stringify(incoming), approveReplacement)
      .catch((error) => error);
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
      const store = await openLoadedStore();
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

  it.each(['favorites', 'history'] as const)(
    'includes label-only legacy rows in the unique %s category across pages but never across sites',
    async (collection) => {
      const data = createEmptyReaderData();
      const ids = Array.from({ length: 53 }, (_, i) => String(i));
      for (const [i, id] of ids.entries()) {
        const item = { ...topic, id, categoryId: i % 2 ? 'daily' : undefined, category: 'Daily' };
        data[collection][topicKey(item)] = { topic: item, savedAt: at };
      }
      data[collection]['linuxdo:1'] = { topic: { ...topic, source: 'linuxdo', category: 'Daily' }, savedAt: at };
      seed(data);
      const store = await openLoadedStore();
      const request = { collection, sources: ['nodeseek', 'linuxdo'], source: 'all' } as const;
      const categories = await store.queryReaderCategories(request);
      expect(categories).toEqual([
        { source: 'linuxdo', id: 'Daily', name: 'Daily' },
        { source: 'nodeseek', id: 'daily', name: 'Daily', legacyCategoryKey: 'nodeseek:Daily' }
      ]);
      const filter = { ...request, category: 'nodeseek:daily', legacyCategoryKey: categories[1]!.legacyCategoryKey };
      const first = await store.queryReaderPage(filter);
      const second = await store.queryReaderPage({ ...filter, after: first.next });
      expect(first.records).toHaveLength(50);
      expect([...first.records, ...second.records].map((row) => 'topic' in row && row.topic.id)).toEqual(ids);
    }
  );

  async function filteredTopicIds(
    store: typeof import('./readerDataStore'),
    request: Omit<ReaderPageRequest, 'category'>
  ) {
    const byId: Record<string, string[]> = {};
    const byName: Record<string, string[]> = {};
    for (const option of await store.queryReaderCategories(request)) {
      const filter = {
        ...request,
        category: readerCategoryFilterValue(option),
        legacyCategoryKey: option.legacyCategoryKey
      };
      const first = await readIndexedPage(store, filter, 2);
      const next = first.next ? await readIndexedPage(store, { ...filter, after: first.next }, 4) : undefined;
      const ids = [...first.records, ...(next?.records ?? [])].map((r) => ('topic' in r ? r.topic.id : ''));
      if (option.match === 'name') byName[option.name] = ids;
      else byId[option.id] = ids;
    }
    return { byId, byName };
  }

  it.each(['favorites', 'history'] as const)(
    'separates label-only %s rows when one of two IDs equals the label (LIBRARY-01, LIBRARY-03)',
    async (collection) => {
      const data = createEmptyReaderData();
      const ids = Array.from({ length: 53 }, (_, i) => String(i + 1));
      for (const id of ids) {
        const categoryId = id === '2' ? 'daily' : id === '3' ? 'other' : undefined;
        const item = createTestTopic('v2ex', id, { category: 'daily', categoryId });
        data[collection][topicKey(item)] = { topic: item, savedAt: at };
      }
      if (collection === 'favorites') {
        seed(data);
        await openLoadedStore();
      } else await (await reopen()).importReaderDataBackup(JSON.stringify(data));
      closeTestConnections();
      const store = await openLoadedStore();
      const request = { collection, sources: ['v2ex'], source: 'all' } as const;
      expect(await filteredTopicIds(store, request)).toEqual({
        byId: { daily: ['2'], other: ['3'] },
        byName: { daily: ids.filter((id) => id !== '2' && id !== '3') }
      });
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
    const store = await openLoadedStore();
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

  it('paginates tied timestamps with stable cursors and filters category fallback', async () => {
    const data = createEmptyReaderData();
    for (let i = 0; i < 123; i++) data.history[`nodeseek:${i}`] = { topic: { ...topic, id: String(i) }, savedAt: at };
    seed(data);
    const store = await openLoadedStore();
    const request = {
      collection: 'history' as const,
      sources: ['nodeseek'] as const,
      source: 'all' as const,
      category: '日常'
    };
    const one = await readIndexedPage(store, request, 2);
    const two = await readIndexedPage(store, { ...request, after: one.next }, 4);
    const three = await readIndexedPage(store, { ...request, after: two.next }, 4);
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
    await store.commitReaderCommand({ type: 'clear-history', confirmedHistory: data.history, at });
    expect((await store.importReaderDataBackup(exported)).counts.history).toBe(0);
    await withFreshLibrary(async () => {
      const fresh = await reopen();
      expect((await fresh.loadReaderState()).counts.history).toBe(0);
      expect((await fresh.importReaderDataBackup(exported)).counts.history).toBe(5002);
      expect((await exportedData(fresh)).history).toEqual(JSON.parse(exported).history);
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
    });
  });

  it.each(['settings', 'records'])('restores only explicit source flags from a %s backup (DATA-03)', async (kind) => {
    const local = createEmptyReaderData();
    for (const source of local.settings.contentSources) source.enabled = false;
    seed(local);
    const store = await openLoadedStore();
    const groups = kind === 'records' ? { history: {} } : {};
    const restore = (settings: unknown) =>
      store.importReaderDataBackup(JSON.stringify({ version: 2, ...groups, settings }));
    for (const settings of [
      {},
      { contentSources: [] },
      { contentSources: [{ source: 'nodeseek', enabled: 'false' }] },
      { contentSources: [{ source: 'v2ex', enabled: false }] }
    ]) {
      expect((await restore(settings)).settings.contentSources).toEqual(local.settings.contentSources);
    }
    await restore({ contentSources: [{ source: 'nodeseek', enabled: true }] });
    const restarted = await reopen();
    const expected = [
      { source: 'nodeseek', enabled: true },
      { source: 'v2ex', enabled: false },
      { source: 'linuxdo', enabled: false },
      { source: 'yaohuo', enabled: false }
    ];
    expect((await readBackgroundSettings(restarted)).contentSources).toEqual(expected);
    expect((await restarted.loadReaderState()).settings.contentSources).toEqual(expected);
  });

  it('imports partial settings without reading or replacing record payloads', async () => {
    const data = createEmptyReaderData();
    data.settings.listDensity = 'compact';
    data.history[topicKey(topic)] = { topic, savedAt: at, visitCount: 3 };
    data.deletedRecords.favorites['nodeseek:7'] = at;
    seed(data);
    const store = await openLoadedStore();
    const db = harness.connections[0]!;
    const before = totalChanges(db);
    const { result, reads } = await observeReads(() =>
      store.importReaderDataBackup(JSON.stringify({ version: 2, settings: { theme: 'dark', listDensity: 'invalid' } }))
    );
    expect(result.settings).toMatchObject({ theme: 'dark', listDensity: 'compact' });
    expect(reads.filter((read) => read.readsPayload)).toEqual([]);
    expect(totalChanges(db) - before).toBe(1); // Only the settings metadata row changed.
    const persisted = await exportedData(await reopen());
    expect(persisted.history[topicKey(topic)].visitCount).toBe(3);
    expect(persisted.deletedRecords.favorites['nodeseek:7']).toBe(at);
    expect(persisted.settings).toEqual(result.settings);
  });

  it('maintains exact UTF-8 JSON bytes through a deterministic random operation sequence', async () => {
    const store = await openLoadedStore();
    const { readVerifiedSnapshot } = await import('./readerDatabase');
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
        const actual = Buffer.byteLength(JSON.stringify((await readVerifiedSnapshot(readerDb)).data), 'utf8');
        const meta = await readerDb.getFirstAsync<{ bytes: number }>('SELECT bytes FROM reader_meta');
        expect(meta?.bytes).toBe(actual);
      }
    } finally {
      await readerDb.closeAsync();
    }
  });
});
