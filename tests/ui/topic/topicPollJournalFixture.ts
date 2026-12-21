import { beforeEach, jest } from '@jest/globals';
import type { DatabaseSync } from 'node:sqlite';
import AsyncStorage from '@react-native-async-storage/async-storage';

let mockPollDatabase: DatabaseSync | undefined;

export const mockPollSql = { failure: '' };

jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => {
    const { DatabaseSync } = jest.requireActual<typeof import('node:sqlite')>('node:sqlite');
    const db = (mockPollDatabase ??= new DatabaseSync(':memory:'));
    return require('../../helpers/fileBackedSqlite').wrapSqliteDatabaseSync(db, {
      beforeStatement: (sql: string) => {
        if (mockPollSql.failure && sql.includes(mockPollSql.failure)) {
          mockPollSql.failure = '';
          throw new Error('storage unavailable');
        }
      },
      onClose: () => undefined
    });
  }
}));

beforeEach(async () => {
  mockPollSql.failure = '';
  mockPollDatabase?.exec('DELETE FROM nodeseek_poll_journal; DELETE FROM nodeseek_poll_migration;');
  await AsyncStorage.clear();
});
