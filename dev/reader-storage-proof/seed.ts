import type { ReaderData } from '@/domain/reader/readerData';
import { READER_DATABASE_VERSION } from '@/platform/storage/readerDatabase';
import { check } from '../proofCheck';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { assertProofStorageBindings } from './bindings';
import namespace from './namespace.json';
import { openDatabaseAsync, defaultDatabaseDirectory } from 'expo-sqlite';

export const ownerKey = 'reader-storage-proof-owner';

export async function stageProofReader(data: ReaderData, token: string, allowFresh: boolean) {
  assertProofStorageBindings(token);
  const keys = await AsyncStorage.getAllKeys();
  const ownedKeys = (await AsyncStorage.getItem(ownerKey)) === 'isolated';
  check(ownedKeys || (allowFresh && !keys.length), 'Refusing unowned proof sidecar');
  const db = await openDatabaseAsync('reader-data.db', { useNewConnection: true });
  try {
    check(db.databasePath === defaultDatabaseDirectory + '/reader-data.db', 'Unexpected proof database path');
    await db.execAsync('BEGIN IMMEDIATE');
    try {
      const owner = await db.getFirstAsync<{ application_id: number }>('PRAGMA application_id');
      const version = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
      const object = await db.getFirstAsync("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1");
      const fresh = allowFresh && owner?.application_id === 0 && version?.user_version === 0 && !object;
      check(
        fresh || (owner?.application_id === namespace.applicationId && ownedKeys),
        'Refusing unowned proof database'
      );
      check(version && version.user_version <= READER_DATABASE_VERSION, 'Unsupported proof database version');
      await db.execAsync(`
        DROP TABLE IF EXISTS reader_deleted;
        DROP TABLE IF EXISTS reader_records;
        DROP TABLE IF EXISTS reader_counts;
        DROP TABLE IF EXISTS reader_meta;
        PRAGMA user_version = 0;
        PRAGMA application_id = ${namespace.applicationId};
      `);
      // Complete the sidecar write before releasing the database lock; a failed write leaves the old Reader rows intact.
      await AsyncStorage.setMany({
        [ownerKey]: 'isolated',
        'reader-data': JSON.stringify(data),
        'reader-settings': JSON.stringify(data.settings),
        ...(allowFresh ? { 'reader-storage-unrelated': 'preserved' } : {})
      });
      await db.execAsync('COMMIT');
    } catch (error) {
      await db.execAsync('ROLLBACK');
      throw error;
    }
  } finally {
    await db.closeAsync();
  }
}

export const seedReaderProof = (data: ReaderData, token: string) => stageProofReader(data, token, true);
