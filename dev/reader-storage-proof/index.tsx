import { utf8ByteLength } from '@/domain/reader/readerBackup';
import { check } from '../proofCheck';
import '@/platform/diagnostics/diagnosticBootstrap';
import { registerRootComponent } from 'expo';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths } from 'expo-file-system';
import { deleteDatabaseAsync, openDatabaseAsync, SQLiteDatabase } from 'expo-sqlite';
import { useEffect, useState } from 'react';
import { Linking, Text, View } from 'react-native';
import { createEmptyReaderData, MAX_DELETED_RECORDS, type ReaderData } from '@/domain/reader/readerData';
import type { Topic } from '@/domain/forum/models';
import type { ReaderPageRequest } from '@/domain/reader/readerRecordState';
import { readReaderMeta, readReaderPage, readReaderSnapshot } from '@/platform/storage/readerDatabase';
import * as store from '@/platform/storage/readerDataStore';
import { diagnosticBuildContext } from '@/platform/diagnostics/nativeDiagnosticJournal';
import { exercisePollJournal, verifyReopenedPollJournal } from './pollJournal';

// Only the isolated Android runner selects this entry; production has no fault switches.
const marker = 'reader-storage-proof-owner';
const at = '2026-09-10T00:00:00.000Z';
function topic(id: number, padding = 0): Topic {
  return {
    source: 'nodeseek',
    id: String(id),
    title: `测试 😀 " \\ ${id}${'资料'.repeat(padding)}`,
    author: 'fixture',
    category: '日常',
    url: `https://www.nodeseek.com/post-${id}-1`,
    createdAt: id === 0 ? '' : '2026-05-18T11:34:13.000Z',
    replyCount: 2
  };
}
function fixture(profile: string): ReaderData {
  const data = createEmptyReaderData();
  const count = profile === 'ordinary' ? 123 : profile === 'supported' ? 1000 : 5002;
  const padding = profile === 'large' ? 40 : profile === 'overbytes' ? 150 : 0;
  for (let i = 0; i < count; i++)
    data.history[`nodeseek:${i}`] = { topic: topic(i, padding), savedAt: at, visitCount: i + 1 };
  for (let i = 0; i < (profile === 'supported' ? 5000 : 2); i++)
    data.favorites[`nodeseek:${i}`] = { topic: topic(i), savedAt: '2025-01-01T00:00:00.000Z' };
  data.deletedRecords.history['nodeseek:deleted'] = at;
  return data;
}
async function execute(mode: string, profile: string, token: string, status: (text: string) => void) {
  const started = performance.now();
  let restoreInterception: (() => void) | undefined;
  const write = (checkpoint: string, details: object = {}) => {
    const file = new File(Paths.cache, 'reader-storage-proof.json');
    file.create({ overwrite: true });
    file.write(
      JSON.stringify({
        ...diagnosticBuildContext(),
        mode,
        profile,
        token,
        checkpoint,
        isDev: __DEV__,
        isHermes: 'HermesInternal' in globalThis,
        elapsedMs: performance.now() - started,
        ...details
      })
    );
    status(checkpoint);
  };
  try {
    if (mode === 'seed') {
      const keys = await AsyncStorage.getAllKeys();
      check(keys.length === 0 || (await AsyncStorage.getItem(marker)) === 'isolated', 'Refusing unowned fixture data');
      const db = await openDatabaseAsync('reader-data.db');
      await db.closeAsync();
      await deleteDatabaseAsync('reader-data.db');
      const data = fixture(profile);
      await AsyncStorage.setMany({
        [marker]: 'isolated',
        'reader-data': JSON.stringify(data),
        'reader-settings': JSON.stringify(data.settings),
        'reader-storage-unrelated': 'preserved'
      });
      write('passed', { bytes: utf8ByteLength(JSON.stringify(data)), history: Object.keys(data.history).length });
      return;
    }
    check((await AsyncStorage.getItem(marker)) === 'isolated', 'Missing isolated fixture owner');
    if (mode === 'poll-journal-exercise' || mode === 'poll-journal-reopen') {
      const result =
        mode === 'poll-journal-exercise' ? await exercisePollJournal(token) : await verifyReopenedPollJournal();
      write('passed', { capability: 'WRITE-05', ...result });
      return;
    }
    if (['settings-hang', 'cleanup-remove-hang', 'cleanup-keys-hang'].includes(mode)) {
      const originalGet = AsyncStorage.getItem;
      const originalRemove = AsyncStorage.removeMany;
      const originalKeys = AsyncStorage.getAllKeys;
      const pending = Promise.withResolvers<void>();
      let intercepted = false;
      try {
        if (mode === 'settings-hang') {
          const settings = fixture(profile).settings;
          settings.theme = 'dark';
          await AsyncStorage.setItem('reader-settings', JSON.stringify(settings));
          AsyncStorage.getItem = async (key) => {
            if (key !== 'reader-settings') return originalGet.call(AsyncStorage, key);
            intercepted = true;
            await pending.promise;
            return JSON.stringify({ ...createEmptyReaderData().settings, fontScale: 1.8 });
          };
        } else if (mode === 'cleanup-remove-hang') {
          AsyncStorage.removeMany = async () => {
            intercepted = true;
            await pending.promise;
          };
        } else {
          AsyncStorage.getAllKeys = async () => {
            intercepted = true;
            await pending.promise;
            return [];
          };
        }
        const loadStarted = performance.now();
        if (mode === 'settings-hang') {
          const expected = fixture(profile);
          expected.settings.theme = 'dark';
          const legacyData = await originalGet.call(AsyncStorage, 'reader-data');
          const legacySettings = await originalGet.call(AsyncStorage, 'reader-settings');
          const rejected = await store.loadReaderState().then(
            () => false,
            () => true
          );
          const loadMs = performance.now() - loadStarted;
          check(
            rejected && intercepted && loadMs >= 2900 && loadMs < 10000,
            'Settings timeout did not reject migration'
          );
          const db = await openDatabaseAsync('reader-data.db', { useNewConnection: true });
          try {
            const rowCountSql =
              'SELECT (SELECT COUNT(*) FROM reader_meta) + (SELECT COUNT(*) FROM reader_counts) + (SELECT COUNT(*) FROM reader_records) + (SELECT COUNT(*) FROM reader_deleted) AS count';
            check((await readReaderMeta(db)) === null, 'Settings timeout advanced migration state');
            check(
              (await db.getFirstAsync<{ count: number }>(rowCountSql))?.count === 0,
              'Settings timeout wrote ReaderData'
            );
            const keys = await originalKeys.call(AsyncStorage);
            check(
              keys.includes('reader-data') && keys.includes('reader-settings'),
              'Settings timeout removed legacy keys'
            );
            pending.resolve();
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
            check((await readReaderMeta(db)) === null, 'Late settings advanced migration state');
            check(
              (await db.getFirstAsync<{ count: number }>(rowCountSql))?.count === 0,
              'Late settings wrote ReaderData'
            );
            check(
              (await originalGet.call(AsyncStorage, 'reader-data')) === legacyData &&
                (await originalGet.call(AsyncStorage, 'reader-settings')) === legacySettings,
              'Late settings changed legacy data'
            );
            AsyncStorage.getItem = originalGet;
            const restored = await store.loadReaderState();
            check(restored.counts.history === Object.keys(expected.history).length, 'Settings retry lost ReaderData');
            check(
              JSON.stringify(restored.settings) === JSON.stringify(expected.settings),
              'Settings retry changed settings'
            );
            check(
              JSON.stringify(await readReaderSnapshot(db)) === JSON.stringify(expected),
              'Settings retry changed records/order'
            );
            check((await readReaderMeta(db))?.status === 'ready', 'Settings retry did not finish migration');
            const afterKeys = await originalKeys.call(AsyncStorage);
            check(
              !afterKeys.includes('reader-data') && !afterKeys.includes('reader-settings'),
              'Settings retry retained legacy keys'
            );
            write('passed', {
              loadMs,
              history: restored.counts.history,
              initialLoadRejected: true,
              legacyRetained: true,
              lateResultIgnored: true,
              retryRecovered: true,
              cleanupStatus: 'ready'
            });
          } finally {
            await db.closeAsync();
          }
          return;
        }
        const restored = await store.loadReaderState();
        const loadMs = performance.now() - loadStarted;
        check(intercepted && loadMs >= 2900 && loadMs < 10000, 'Legacy I/O did not settle within its own deadline');
        const db = await openDatabaseAsync('reader-data.db', { useNewConnection: true });
        try {
          const expected = fixture(profile);
          check(restored.counts.history === Object.keys(expected.history).length, 'Timed-out sidecar lost ReaderData');
          check(
            JSON.stringify(restored.settings) === JSON.stringify(expected.settings),
            'Timed-out sidecar changed settings'
          );
          const expectedStatus = 'cleanup_pending';
          check((await readReaderMeta(db))?.status === expectedStatus, 'Cleanup state was not retained');
          pending.resolve();
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          check(
            JSON.stringify(await readReaderSnapshot(db)) === JSON.stringify(expected),
            'Late sidecar mutated committed data'
          );
          check((await readReaderMeta(db))?.status === expectedStatus, 'Late cleanup completed a stale transaction');
          write('passed', {
            loadMs,
            history: restored.counts.history,
            lateResultIgnored: true,
            cleanupStatus: expectedStatus
          });
        } finally {
          await db.closeAsync();
        }
      } finally {
        pending.resolve();
        AsyncStorage.getItem = originalGet;
        AsyncStorage.removeMany = originalRemove;
        AsyncStorage.getAllKeys = originalKeys;
      }
      return;
    }
    const pause = async () => {
      write('paused');
      await new Promise<void>(() => undefined);
    };
    if (mode === 'before-commit' || mode === 'after-commit') {
      const original = SQLiteDatabase.prototype.execAsync;
      restoreInterception = () => {
        SQLiteDatabase.prototype.execAsync = original;
      };
      let intercepted = false;
      SQLiteDatabase.prototype.execAsync = async function (sql: string) {
        if (sql === 'COMMIT' && !intercepted) {
          intercepted = true;
          if (mode === 'before-commit') await pause();
          await original.call(this, sql);
          if (mode === 'after-commit') await pause();
          return;
        }
        return original.call(this, sql);
      };
    }
    if (['after-first-delete', 'after-delete', 'cleanup-failure'].includes(mode)) {
      const original = AsyncStorage.removeMany;
      restoreInterception = () => {
        AsyncStorage.removeMany = original;
      };
      AsyncStorage.removeMany = async (keys) => {
        if (mode === 'cleanup-failure') throw new Error('injected cleanup failure');
        if (mode === 'after-first-delete') await AsyncStorage.removeItem(keys[0]);
        else await original.call(AsyncStorage, keys);
        await pause();
      };
    }
    const loadStarted = performance.now();
    const state = await store.loadReaderState();
    const loadMs = performance.now() - loadStarted;
    const db = await openDatabaseAsync('reader-data.db', { useNewConnection: true });
    try {
      const expected = fixture(profile);
      if (mode === 'verify-updated') expected.settings.theme = 'dark';
      const actual = await readReaderSnapshot(db);
      check(JSON.stringify(actual) === JSON.stringify(expected), 'Complete migration contents/order mismatch');
      check((await readReaderMeta(db))?.bytes === utf8ByteLength(JSON.stringify(expected)), 'Logical byte mismatch');
      check((await AsyncStorage.getItem('reader-storage-unrelated')) === 'preserved', 'Other owner changed');
      const keys = await AsyncStorage.getAllKeys();
      if (mode === 'cleanup-failure') {
        check(
          keys.includes('reader-data') && (await readReaderMeta(db))?.status === 'cleanup_pending',
          'Cleanup retry state lost'
        );
        await store.commitReaderCommand({ type: 'settings', patch: { theme: 'dark' } });
        write('passed', { loadMs, counts: state.counts });
        return;
      }
      check(!keys.includes('reader-data') && !keys.includes('reader-settings'), 'Legacy keys retained');
      check((await readReaderMeta(db))?.status === 'ready', 'Cleanup not committed');
      if (mode !== 'exercise') {
        write('passed', { loadMs, counts: state.counts });
        return;
      }
      const queryStarted = performance.now();
      const request: ReaderPageRequest = {
        collection: 'history',
        sources: ['nodeseek', 'linuxdo', 'yaohuo', 'v2ex'],
        source: 'all',
        category: 'all'
      };
      const ids: string[] = [];
      let firstPageMs = 0;
      do {
        const page = await store.queryReaderPage(request);
        if (!ids.length) firstPageMs = performance.now() - queryStarted;
        ids.push(...page.records.map((record) => ('topic' in record ? record.topic.id : '')));
        request.after = page.next;
      } while (request.after);
      check(
        JSON.stringify(ids) === JSON.stringify(Object.values(expected.history).map((record) => record.topic.id)),
        'Cursor omitted/repeated/reordered rows'
      );
      const queryMs = performance.now() - queryStarted;
      const captured: { query: string; params: (string | number)[] }[] = [];
      const getAll = db.getAllAsync;
      db.getAllAsync = new Proxy(getAll, {
        apply(target, receiver, args) {
          const [query, ...argsRest] = args;
          if (typeof query === 'string' && query.startsWith('SELECT value, time, ordinal')) {
            const params = argsRest
              .flatMap((value) => (Array.isArray(value) ? value : [value]))
              .map((value) => {
                if (typeof value !== 'string' && typeof value !== 'number') throw new Error('Unexpected page bind');
                return value;
              });
            captured.push({ query, params });
          }
          return Reflect.apply(target, receiver, args);
        }
      });
      try {
        const first = await readReaderPage(db, { ...request, after: undefined });
        check(first.next, 'Missing first-page cursor');
        const next = await readReaderPage(db, { ...request, after: first.next });
        check(
          JSON.stringify(next.records) === JSON.stringify(Object.values(expected.history).slice(50, 100)),
          'Native cursor page mismatch'
        );
      } finally {
        db.getAllAsync = getAll;
      }
      const queryPlans: string[][] = [];
      for (const { query, params } of captured) {
        const plan = await db.getAllAsync<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        queryPlans.push(plan.map((row) => row.detail));
      }
      check(
        queryPlans[0].some((detail) => detail.includes('reader_order')),
        'Missing indexed ordering'
      );
      check(
        queryPlans[1].some((detail) => detail.includes('reader_order') && detail.includes('time=? AND ordinal>?')) &&
          queryPlans[1].some((detail) => detail.includes('reader_order') && detail.includes('time<?')),
        'Missing native cursor range seeks'
      );
      await db.execAsync(
        "CREATE TRIGGER proof_fail BEFORE UPDATE ON reader_records WHEN NEW.kind='favorites' BEGIN SELECT RAISE(ABORT, 'injected failure'); END"
      );
      let rejected = false;
      try {
        await store.commitReaderCommand({ type: 'visit', topic: { ...topic(0), title: 'updated' }, at });
      } catch {
        rejected = true;
      }
      check(
        rejected && JSON.stringify(await readReaderSnapshot(db)) === JSON.stringify(expected),
        'Atomic history/favorite rollback failed'
      );
      await db.execAsync('DROP TRIGGER proof_fail');
      await db.execAsync('BEGIN IMMEDIATE');
      const lockStarted = performance.now();
      rejected = false;
      try {
        await store.commitReaderCommand({ type: 'visit', topic: topic(0), at });
      } catch {
        rejected = true;
      }
      const lockMs = performance.now() - lockStarted;
      await db.execAsync('ROLLBACK');
      check(rejected && lockMs >= 2800 && lockMs < 6000, 'Bounded native lock wait failed');
      const writeStarted = performance.now();
      await store.commitReaderCommand({ type: 'visit', topic: topic(0), at });
      const writeMs = performance.now() - writeStarted;
      const changed = await readReaderSnapshot(db);
      check(
        changed.history['nodeseek:0'].visitCount === 2 &&
          changed.favorites['nodeseek:0'].savedAt === expected.favorites['nodeseek:0'].savedAt,
        'Visit/favorite contract changed'
      );
      const exportSnapshot = store.exportReaderDataBackup();
      const laterVisit = store.commitReaderCommand({
        type: 'visit',
        topic: topic(90000),
        at: '2026-09-11T00:00:00.000Z'
      });
      const exported = JSON.parse(await exportSnapshot) as ReaderData;
      check(!exported.history['nodeseek:90000'], 'Export included a later queued write');
      for (const collection of ['favorites', 'history'] as const) {
        check(
          exported[collection]['nodeseek:0']?.topic.createdAt === '' &&
            exported[collection]['nodeseek:0']?.topic.lastReplyAt === undefined &&
            exported[collection]['nodeseek:1']?.topic.createdAt === topic(1).createdAt,
          `Export lost or invented topic dates: ${collection}`
        );
      }
      await laterVisit;
      check((await readReaderSnapshot(db)).history['nodeseek:90000'], 'Newer visit was not retained');
      const incoming = createEmptyReaderData();
      incoming.favorites['nodeseek:90001'] = { topic: topic(90001), savedAt: at };
      const importStarted = performance.now();
      const imported = store.importReaderDataBackup(JSON.stringify(incoming));
      const laterDelete = store.commitReaderCommand({
        type: 'delete',
        collection: 'favorites',
        keys: ['nodeseek:90001'],
        at
      });
      await imported;
      const importMs = performance.now() - importStarted;
      await laterDelete;
      const final = await readReaderSnapshot(db);
      for (const collection of ['favorites', 'history'] as const) {
        check(
          final[collection]['nodeseek:0']?.topic.createdAt === '' &&
            final[collection]['nodeseek:0']?.topic.lastReplyAt === undefined &&
            final[collection]['nodeseek:1']?.topic.createdAt === topic(1).createdAt,
          `Import lost or invented topic dates: ${collection}`
        );
      }
      check(
        final.history['nodeseek:90000'] &&
          !final.favorites['nodeseek:90001'] &&
          final.deletedRecords.favorites['nodeseek:90001'] === at,
        'Backup overwrote or omitted a queued operation'
      );
      check(
        (await readReaderMeta(db))?.bytes === utf8ByteLength(JSON.stringify(final)),
        'Bytes drifted after native backup merge'
      );
      const historyKeys = Object.keys(final.history);
      const clearStarted = performance.now();
      const clearedChange = await store.commitReaderCommand({ type: 'clear-history', at: '2026-09-12T00:00:00.000Z' });
      const clearMs = performance.now() - clearStarted;
      const cleared = await readReaderSnapshot(db);
      check(
        Object.keys(cleared.history).length === 0 &&
          clearedChange.membership.length === historyKeys.length &&
          clearedChange.membership.every((item) => item.collection === 'history' && !item.present) &&
          Object.keys(cleared.deletedRecords.history).length ===
            Math.min(MAX_DELETED_RECORDS, new Set([...historyKeys, ...Object.keys(final.deletedRecords.history)]).size),
        'Bulk history deletion lost membership or deletion markers'
      );
      check(
        JSON.stringify(cleared.favorites) === JSON.stringify(final.favorites) &&
          JSON.stringify(cleared.followedUsers) === JSON.stringify(final.followedUsers) &&
          (await readReaderMeta(db))?.bytes === utf8ByteLength(JSON.stringify(cleared)),
        'Bulk history deletion changed other collections or byte accounting'
      );
      write('passed', {
        loadMs,
        firstPageMs,
        queryMs,
        writeMs,
        importMs,
        lockMs,
        clearMs,
        clearedHistoryCount: historyKeys.length,
        counts: state.counts,
        queryPlans,
        sqliteVersion: (await db.getFirstAsync<{ version: string }>('SELECT sqlite_version() AS version'))?.version,
        backupQueuePassed: true
      });
    } finally {
      await db.closeAsync();
    }
  } catch (error) {
    write('failed', { error: error instanceof Error ? error.message : String(error) });
  } finally {
    restoreInterception?.();
  }
}
function ProofApp() {
  const [status, setStatus] = useState('Reader storage proof');
  useEffect(() => {
    void Linking.getInitialURL().then((url) => {
      const match = /^wzreaderproof:\/\/([a-z-]+)\/(ordinary|supported|large|overbytes)\/([a-f0-9]{32})$/.exec(
        url || ''
      );
      if (match) return execute(match[1], match[2], match[3], setStatus);
    });
  }, []);
  return (
    <View>
      <Text>{status}</Text>
    </View>
  );
}
registerRootComponent(ProofApp);
