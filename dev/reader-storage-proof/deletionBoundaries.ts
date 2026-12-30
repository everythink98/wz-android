import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import { createEmptyReaderData, type ReaderData } from '@/domain/reader/readerData';
import { ReaderTransaction, readVerifiedSnapshot } from '@/platform/storage/readerDatabase';
import { importReaderDataBackup, loadReaderState } from '@/platform/storage/readerDataStore';

// The existing isolated proof owns the fixture database. Preserve its contents
// and use a separate native connection to verify every committed import.
export async function withReaderFixture(
  run: (db: SQLiteDatabase, replace: (data: ReaderData) => Promise<void>) => Promise<void>
) {
  await loadReaderState();
  const db = await openDatabaseAsync('reader-data.db', { useNewConnection: true });
  async function replace(data: ReaderData) {
    await db.execAsync('BEGIN IMMEDIATE');
    try {
      await db.execAsync('DELETE FROM reader_records; DELETE FROM reader_deleted;');
      await db.execAsync(
        'DROP TABLE IF EXISTS reader_history_clears; UPDATE reader_meta SET nextOrdinal=1 WHERE id=1;'
      );
      const writer = await ReaderTransaction.open(db);
      await writer.writeSnapshot(data, { records: [], deleted: [] });
      await writer.finish();
      await db.execAsync('COMMIT');
    } catch (error) {
      try {
        await db.execAsync('ROLLBACK');
      } catch (rollback) {
        throw new AggregateError([error, rollback], 'Fixture write and rollback both failed');
      }
      throw error;
    }
  }
  const failures: unknown[] = [];
  try {
    const { data: original } = await readVerifiedSnapshot(db);
    try {
      await run(db, replace);
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        await replace(original);
        if (JSON.stringify((await readVerifiedSnapshot(db)).data) !== JSON.stringify(original))
          throw new Error('Fixture restoration mismatch');
      } catch (error) {
        failures.push(error);
      }
    }
  } catch (error) {
    failures.push(error);
  } finally {
    try {
      await db.closeAsync();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Fixture verification and cleanup failed');
}

export async function verifyDeletionBoundaries() {
  const results: { count: number; day: number; collection: string; present: boolean }[] = [];
  await withReaderFixture(async (_db, replace) => {
    for (const count of [999, 1000, 1001]) {
      for (const day of [1, 2, 3]) {
        const local = createEmptyReaderData();
        const incoming = createEmptyReaderData();
        const key = 'nodeseek:917';
        for (const collection of ['favorites', 'history', 'followedUsers'] as const) {
          local.deletedRecords[collection][key] = '2026-06-02T00:00:00Z';
          for (let i = 0; i < count - 1; i++)
            incoming.deletedRecords[collection][`nodeseek:other-${i}`] = '2026-07-01T00:00:00Z';
          const at = `2026-06-0${day}T00:00:00Z`;
          if (collection === 'followedUsers') {
            incoming.followedUsers[key] = {
              user: {
                source: 'nodeseek',
                id: '917',
                username: 'fixture',
                topics: [],
                url: 'https://www.nodeseek.com/space/917'
              },
              followedAt: at
            };
          } else {
            incoming[collection][key] = {
              topic: {
                source: 'nodeseek',
                id: '917',
                title: 'Device boundary',
                url: 'https://www.nodeseek.com/post-917-1',
                author: 'fixture',
                category: '日常',
                createdAt: '2026-06-01T00:00:00Z',
                replyCount: 0
              },
              savedAt: at
            };
          }
        }
        await replace(local);
        const backup = JSON.stringify(incoming);
        const shouldRetain = day > 2;
        const expectedCount = Math.min(shouldRetain ? count - 1 : count, 1000);
        for (const attempt of [1, 2]) {
          await importReaderDataBackup(backup);
          const reopened = await openDatabaseAsync('reader-data.db', { useNewConnection: true });
          try {
            const { data: actual } = await readVerifiedSnapshot(reopened);
            for (const collection of ['favorites', 'history', 'followedUsers'] as const) {
              const present = Boolean(actual[collection][key]);
              const deleted = actual.deletedRecords[collection];
              const expectedMarker = shouldRetain ? undefined : local.deletedRecords[collection][key];
              if (
                present !== shouldRetain ||
                deleted[key] !== expectedMarker ||
                Object.keys(deleted).length !== expectedCount
              )
                throw new Error(`Native import conflict: ${collection}/${count}/${day}, attempt ${attempt}`);
              if (attempt === 2) results.push({ count, day, collection, present });
            }
          } catch (error) {
            try {
              await reopened.closeAsync();
            } catch (close) {
              throw new AggregateError([error, close], 'Fixture read and connection close both failed');
            }
            throw error;
          }
          await reopened.closeAsync();
        }
      }
    }
  });
  return results;
}
