import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReaderCommandQueue } from '@/app/readerCommandQueue';
import type { Topic } from '@/domain/forum/models';
import type { ForumNotification } from '@/domain/notifications/models';
import { sourceCatalog, sourceValues } from '@/domain/forum/sourceCatalog';
import { topicKey } from '@/domain/forum/entityKeys';
import {
  createEmptyReaderData,
  MAX_HISTORY_RECORDS,
  sanitizeReaderData,
  type ReaderData
} from '@/domain/reader/readerData';
import { MAX_BACKUP_JSON_BYTES } from '@/domain/reader/readerBackup';
import type { ReaderPageRequest } from '@/domain/reader/readerRecordState';
import { createNotificationPageProjection } from '@/features/notifications/notificationPresentation';
import { advanceNotificationDelivery } from '@/platform/notifications/notificationStore';
import { informationNotification } from '../../helpers/notificationFixtures';

// The production store, SQL, transactions and serialization run unchanged; only the Expo bridge is replaced.
const harness = vi.hoisted(() => ({ directory: '', connections: [] as { close(): void }[], calls: 0 }));
vi.mock('expo-sqlite', async () => {
  const { openFileBackedSqlite } = await import('../../helpers/fileBackedSqlite');
  return {
    openDatabaseAsync: async (name: string) =>
      openFileBackedSqlite(join(harness.directory, name), harness.connections, () => {
        harness.calls++;
      })
  };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, removeMany: async () => undefined, getAllKeys: async () => [] }
}));

const epoch = Date.UTC(2026, 0, 1);
const date = (index: number) => new Date(epoch + index * 1000).toISOString();
const topic = (index: number, title = `压力样本 ${index} 😀`): Topic => {
  // Rotate by pairs so sampling every second and every tenth record both reach all four sources.
  const source = sourceValues[Math.floor(index / 2) % sourceValues.length]!;
  return {
    source,
    id: String(index + 1),
    title,
    author: `reader-${index % 100}`,
    category: `分区 ${Math.floor(index / 4) % 3}`,
    categoryId: String(Math.floor(index / 4) % 3),
    url: `${sourceCatalog[source].baseUrl}/t/${index + 1}`,
    createdAt: date(index),
    replyCount: index % 100
  };
};

function dataset(count: number) {
  const data = createEmptyReaderData();
  for (let index = 0; index < count; index++) {
    const item = topic(index);
    const record = { topic: item, savedAt: date(Math.floor(index / 8)), visitCount: 1 };
    data.history[topicKey(item)] = record;
    if (index % 2 === 0) data.favorites[topicKey(item)] = record;
    if (index % 10 === 0) {
      data.followedUsers[topicKey(item)] = {
        user: {
          source: item.source,
          id: item.id,
          username: `reader-${index}`,
          url: `${sourceCatalog[item.source].baseUrl}/u/${index}`,
          topics: []
        },
        followedAt: record.savedAt
      };
    }
  }
  return data;
}

async function measure<T>(name: string, operation: () => T | Promise<T>, samples = 7) {
  await operation();
  const timings: number[] = [];
  const queries: number[] = [];
  let result!: T;
  for (let index = 0; index < samples; index++) {
    const calls = harness.calls;
    const start = performance.now();
    result = await operation();
    timings.push(performance.now() - start);
    queries.push(harness.calls - calls);
  }
  timings.sort((left, right) => left - right);
  queries.sort((left, right) => left - right);
  process.stdout.write(
    'PERF ' +
      JSON.stringify({
        name,
        samples,
        medianMs: Number(timings[Math.floor(samples / 2)]!.toFixed(3)),
        p95Ms: Number(timings[Math.ceil(samples * 0.95) - 1]!.toFixed(3)),
        sqlCalls: queries[Math.floor(samples / 2)]
      }) +
      '\n'
  );
  return result;
}

function closeConnections() {
  for (const connection of harness.connections) connection.close();
  harness.connections.length = 0;
}

beforeEach(() => {
  vi.resetModules();
  harness.calls = 0;
  harness.directory = mkdtempSync(join(tmpdir(), 'wz-data-stress-'));
});
afterEach(() => {
  closeConnections();
  rmSync(harness.directory, { recursive: true, force: true });
});

describe('production data stress (host SQLite timings, not Android frame or bridge timings)', () => {
  it.each([0, 1, 49, 50, 51, 100, 1000, 5000])(
    'preserves cursor boundaries, source/category filters and counts with %i tied records',
    async (count) => {
      const data = sanitizeReaderData(dataset(count));
      for (const records of [data.history, data.favorites]) {
        for (const record of Object.values(records)) record.savedAt = date(0);
      }
      for (const record of Object.values(data.followedUsers)) record.followedAt = date(0);
      const store = await import('@/platform/storage/readerDataStore');
      await store.loadReaderState();
      await store.importReaderDataBackup(JSON.stringify(data));
      const before = await store.exportReaderDataBackup();
      for (const collection of ['history', 'favorites', 'followedUsers'] as const) {
        const records = Object.entries(data[collection]).map(([key, record]) => {
          if ('topic' in record) return record;
          const storageKey = record.user.source === 'linuxdo' ? 'linuxdo:' + record.user.username : key;
          return { ...record, storageKey };
        });
        if (count >= 100) {
          const sites = records.map((record) => ('topic' in record ? record.topic.source : record.user.source));
          expect(new Set(sites)).toEqual(new Set(sourceValues));
        }
        for (const sources of [sourceValues, ['linuxdo', 'nodeseek'] as const, []]) {
          const all = records.filter((record) =>
            sources.some((source) => source === ('topic' in record ? record.topic.source : record.user.source))
          );
          for (const filter of [
            { source: 'all', category: 'all' },
            { source: 'linuxdo', category: 'all' },
            { source: 'all', category: 'linuxdo:1' },
            { source: 'all', category: '分区 1' }
          ] satisfies Pick<ReaderPageRequest, 'source' | 'category'>[]) {
            const expected = all.filter((record) => {
              const source = 'topic' in record ? record.topic.source : record.user.source;
              if (filter.source !== 'all' && filter.source !== source) return false;
              return (
                collection === 'followedUsers' ||
                filter.category === 'all' ||
                ('topic' in record &&
                  (filter.category === `${source}:${record.topic.categoryId}` ||
                    filter.category === record.topic.category))
              );
            });
            if (count >= 100 && sources.length) expect(expected.length).toBeGreaterThan(0);
            const request: ReaderPageRequest = { collection, sources: [...sources], ...filter };
            const actual: typeof expected = [];
            let pages = 0;
            do {
              const page = await store.queryReaderPage(request);
              const offset = pages * 50;
              expect(page.records).toEqual(expected.slice(offset, offset + 50));
              if (expected.length > offset + 50) {
                expect(page.next?.time).toBe(Date.parse(date(0)));
                if (request.after) expect(page.next?.ordinal).toBeGreaterThan(request.after.ordinal);
              } else expect(page.next).toBeUndefined();
              actual.push(...page.records);
              request.after = page.next;
              pages++;
              expect(pages).toBeLessThanOrEqual(Math.ceil(count / 50) + 1);
            } while (request.after);
            expect(actual).toEqual(expected);
          }
        }
      }
      expect(await store.exportReaderDataBackup()).toBe(before);
    },
    30_000
  );
  it.each([100, 1000, MAX_HISTORY_RECORDS])(
    'preserves all three collections, stable filtered pages and backups with %i history records',
    async (count) => {
      const data = dataset(count);
      const json = JSON.stringify(data);
      let store = await import('@/platform/storage/readerDataStore');
      await store.loadReaderState();
      await measure(`reader.merge-import.${count}`, () => store.importReaderDataBackup(json), 5);
      closeConnections();
      vi.resetModules();
      store = await import('@/platform/storage/readerDataStore');
      const reopenStarted = performance.now();
      await store.loadReaderState();
      process.stdout.write(
        `PERF ${JSON.stringify({ name: `reader.reopen.${count}`, samples: 1, elapsedMs: Number((performance.now() - reopenStarted).toFixed(3)) })}\n`
      );
      const state = await measure(`reader.bootstrap.${count}`, () => store.loadReaderState());
      expect(state.counts).toEqual({ history: count, favorites: count / 2, followedUsers: count / 10 });
      for (const collection of ['history', 'favorites', 'followedUsers'] as const) {
        const records = Object.values(data[collection]);
        const expected = records.toSorted(
          (left, right) =>
            Date.parse('savedAt' in right ? right.savedAt : right.followedAt) -
            Date.parse('savedAt' in left ? left.savedAt : left.followedAt)
        );
        const request: ReaderPageRequest = { collection, sources: sourceValues, source: 'all', category: 'all' };
        const collected: string[] = [];
        do {
          const page = await store.queryReaderPage(request);
          expect(page.records.length).toBeLessThanOrEqual(50);
          collected.push(...page.records.map((record) => ('topic' in record ? record.topic.id : record.user.id)));
          request.after = page.next;
        } while (request.after);
        expect(collected).toEqual(expected.map((record) => ('topic' in record ? record.topic.id : record.user.id)));
        await measure(`reader.first-page.${collection}.${count}`, () =>
          store.queryReaderPage({ ...request, after: undefined })
        );
        if (collection !== 'followedUsers') {
          const categories = await measure(`reader.categories.${collection}.${count}`, () =>
            store.queryReaderCategories({ collection, sources: sourceValues })
          );
          const expectedCategories = sourceValues
            .toSorted()
            .flatMap((source) =>
              ['0', '1', '2']
                .filter((id) =>
                  records.some(
                    (record) => 'topic' in record && record.topic.source === source && record.topic.categoryId === id
                  )
                )
                .map((id) => ({ source, id, name: `分区 ${id}` }))
            );
          expect(categories).toEqual(expectedCategories);
        }
      }
      for (const source of sourceValues) {
        const filtered = await measure(`reader.filter.${source}.${count}`, () =>
          store.queryReaderPage({ collection: 'history', sources: sourceValues, source, category: '分区 1' })
        );
        const expected = Object.values(data.history)
          .filter((record) => record.topic.source === source && record.topic.category === '分区 1')
          .toSorted((left, right) => Date.parse(right.savedAt) - Date.parse(left.savedAt))
          .slice(0, 50);
        expect(filtered.records).toMatchObject(
          expected.map(({ topic: { source, id, category } }) => ({ topic: { source, id, category } }))
        );
      }
      const exported = await measure(`reader.export.${count}`, () => store.exportReaderDataBackup(), 5);
      const restored: ReaderData = JSON.parse(exported);
      expect(Object.keys(restored.history).sort()).toEqual(Object.keys(data.history).sort());
      expect(Object.keys(restored.favorites).sort()).toEqual(Object.keys(data.favorites).sort());
      expect(Object.keys(restored.followedUsers).sort()).toEqual(Object.keys(data.followedUsers).sort());
      for (const index of [0, count - 1]) {
        expect(restored.history[topicKey(topic(index))]).toMatchObject({
          savedAt: data.history[topicKey(topic(index))]!.savedAt,
          visitCount: 1,
          topic: { title: topic(index).title, replyCount: index % 100 }
        });
      }
      process.stdout.write(
        `PERF ${JSON.stringify({ name: `reader.backup.${count}`, bytes: Buffer.byteLength(exported) })}\n`
      );
    },
    60_000
  );

  it.each([MAX_HISTORY_RECORDS, MAX_HISTORY_RECORDS + 2])(
    'keeps %i records through distinct pending visits, rollback and SQLite eviction',
    async (count) => {
      const store = await import('@/platform/storage/readerDataStore');
      const queue = createReaderCommandQueue();
      const base = await store.importReaderDataBackup(JSON.stringify(dataset(count)));
      queue.restored(base, 'ready');
      const burst = Array.from({ length: 10 }, (_, offset) => {
        const command = { type: 'visit' as const, topic: topic(count + offset), at: date(100000 + offset) };
        const operation = queue.enqueue(command)!;
        expect(queue.dataRef.current.history[topicKey(command.topic)]).toBeTruthy();
        expect(queue.snapshot.data.counts.history).toBe(count);
        return { command, operation };
      });
      const clear = queue.enqueue({
        type: 'clear-history',
        confirmedHistory: queue.snapshot.data.history,
        at: date(110000)
      })!;
      expect(queue.snapshot.data.counts.history).toBe(0);
      queue.settled(clear);
      for (const [index, { command, operation }] of burst.entries()) {
        queue.settled(operation, index === 3 ? undefined : await store.commitReaderCommand(command));
        expect(queue.snapshot.data.counts.history).toBe(count);
      }
      const final = await store.loadReaderState();
      expect(queue.snapshot.data.history).toEqual(final.history);
      expect(final.history[topicKey(topic(count + 3))]).toBeUndefined();
      expect(Object.keys(final.history)).toHaveLength(count);
      expect(Object.keys(base.history)).toHaveLength(count);
    },
    30000
  );

  it('serializes bursts of visits at the history limit and clears every record without resurrection', async () => {
    const store = await import('@/platform/storage/readerDataStore');
    const data = dataset(MAX_HISTORY_RECORDS);
    await store.importReaderDataBackup(JSON.stringify(data));
    const burstSize = 100;
    const samples = 5;
    const burstQueries: number[] = [];
    await measure(
      'reader.100-concurrent-visits.at-5000',
      async () => {
        const calls = harness.calls;
        await Promise.all(
          Array.from({ length: burstSize }, () =>
            store.commitReaderCommand({ type: 'visit', topic: topic(0), at: date(100_000) })
          )
        );
        burstQueries.push(harness.calls - calls);
      },
      samples
    );
    const measuredQueries = burstQueries.slice(1);
    expect(measuredQueries).toHaveLength(samples);
    for (const count of measuredQueries) expect(count).toBeLessThanOrEqual(8 * burstSize);
    const exported: ReaderData = JSON.parse(await store.exportReaderDataBackup());
    expect(exported.history[topicKey(topic(0))]!.visitCount).toBe(1 + burstSize * (samples + 1));
    expect(Object.keys(exported.history)).toHaveLength(MAX_HISTORY_RECORDS);
    const started = performance.now();
    const calls = harness.calls;
    const cleared = await store.commitReaderCommand({
      type: 'clear-history',
      confirmedHistory: exported.history,
      at: date(200_000)
    });
    process.stdout.write(
      `PERF ${JSON.stringify({ name: 'reader.clear.5000', samples: 1, elapsedMs: Number((performance.now() - started).toFixed(3)), sqlCalls: harness.calls - calls })}\n`
    );
    expect(cleared.membership).toHaveLength(MAX_HISTORY_RECORDS);
    closeConnections();
    vi.resetModules();
    const reopened = await import('@/platform/storage/readerDataStore');
    expect((await reopened.loadReaderState()).counts).toEqual({ history: 0, favorites: 2500, followedUsers: 500 });
    const after: ReaderData = JSON.parse(await reopened.exportReaderDataBackup());
    expect(Object.keys(after.deletedRecords.history)).toHaveLength(1000);
    expect(after.history).toEqual({});
  }, 60_000);

  it('rolls back a merge exceeding 5 MiB and accepts subsequent writes in the same queue', async () => {
    const store = await import('@/platform/storage/readerDataStore');
    const data = createEmptyReaderData();
    for (let index = 0; index < 1280; index++) {
      const item = topic(index, '界'.repeat(1200));
      data.favorites[topicKey(item)] = { topic: item, savedAt: date(index) };
    }
    const json = JSON.stringify(data);
    expect(Buffer.byteLength(json)).toBeGreaterThan(MAX_BACKUP_JSON_BYTES * 0.9);
    expect(Buffer.byteLength(json)).toBeLessThan(MAX_BACKUP_JSON_BYTES);
    await store.importReaderDataBackup(json);
    const before = await store.exportReaderDataBackup();
    const incoming = createEmptyReaderData();
    for (let index = 1280; index < 1450; index++) {
      const item = topic(index, '界'.repeat(1200));
      incoming.favorites[topicKey(item)] = { topic: item, savedAt: date(index) };
    }
    await measure(
      'reader.capacity-rejected-merge',
      async () => {
        await expect(store.importReaderDataBackup(JSON.stringify(incoming))).rejects.toThrow('超过备份容量');
      },
      5
    );
    expect(await store.exportReaderDataBackup()).toBe(before);
    await store.commitReaderCommand({ type: 'settings', patch: { theme: 'dark' } });
    closeConnections();
    vi.resetModules();
    const reopened = await import('@/platform/storage/readerDataStore');
    expect((await reopened.loadReaderState()).counts.favorites).toBe(1280);
    expect((await reopened.loadReaderState()).settings.theme).toBe('dark');
  }, 60_000);

  it.each([1000, 10_000, 50_000])(
    'sorts %i mixed-time notifications without losing stable unknown-time ordering',
    async (count) => {
      const items: ForumNotification[] = Array.from({ length: count }, (_, position) => {
        const index = (position * 7919) % count;
        return informationNotification({
          source: 'nodeseek',
          id: String(index),
          actor: { name: 'reader' },
          title: `消息 ${index}`,
          createdAt: index % 17 ? date(index % 97) : null,
          unread: true
        });
      });
      const originalIds = items.map((item) => item.id);
      const positions = new Map(originalIds.map((id, index) => [id, index]));
      const unknownIds = items.filter((item) => item.createdAt === null).map((item) => item.id);
      const sorted = await measure(`notifications.sort.${count}`, () =>
        createNotificationPageProjection()([{ items, errors: {}, hasMore: false, nextPage: {} }])
      );
      expect(items.map((item) => item.id)).toEqual(originalIds);
      expect(sorted).toHaveLength(count);
      expect(new Set(sorted.map((item) => item.id)).size).toBe(count);
      const known = sorted.filter((item) => item.createdAt !== null);
      expect(sorted.slice(known.length).map((item) => item.id)).toEqual(unknownIds);
      for (let index = 1; index < known.length; index++) {
        const previous = known[index - 1]!;
        const current = known[index]!;
        expect(Date.parse(previous.createdAt!)).toBeGreaterThanOrEqual(Date.parse(current.createdAt!));
        if (previous.createdAt === current.createdAt)
          expect(positions.get(previous.id)!).toBeLessThan(positions.get(current.id)!);
      }
    }
  );

  it('keeps delivery state bounded over 1000 overlapping scans and silences repeated scans', async () => {
    const scan = () => {
      let state = advanceNotificationDelivery(undefined, 'nodeseek:load', []).state;
      let delivered = 0;
      for (let round = 0; round < 1000; round++) {
        const ids = Array.from({ length: 60 }, (_, index) => String(round * 40 + index));
        const advanced = advanceNotificationDelivery(state, 'nodeseek:load', [...ids, ...ids.slice(0, 5)]);
        delivered += advanced.newIds.length;
        state = advanced.state;
      }
      return { state, delivered };
    };
    const { state, delivered } = await measure('notifications.delivery.1000-rounds', scan);
    expect(delivered).toBe(40_020);
    expect(state.deliveredIds).toHaveLength(200);
    expect(new Set(state.deliveredIds).size).toBe(200);
    expect(advanceNotificationDelivery(state, 'nodeseek:load', state.deliveredIds).newIds).toEqual([]);
    expect(advanceNotificationDelivery(state, 'nodeseek:other', state.deliveredIds).newIds).toEqual([]);
  });
});
