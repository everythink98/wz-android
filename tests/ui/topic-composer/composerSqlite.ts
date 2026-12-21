import { afterAll } from '@jest/globals';
import type { DatabaseSync } from 'node:sqlite';
import { createMemorySqliteMock, type SqliteAdapterHooks } from '../../helpers/fileBackedSqlite';

// Reopening a route must see prior writes. Jest gives each suite its own module and connections.
export const mockDatabases = new Map<string, DatabaseSync>();
afterAll(() => mockDatabases.forEach((db) => db.close()));

export function composerSqlite({
  beforeStatement,
  afterRead
}: Pick<SqliteAdapterHooks, 'beforeStatement'> & {
  afterRead?: (sql: string, args: unknown[], found: boolean) => Promise<void> | undefined;
} = {}) {
  const sqlite = createMemorySqliteMock({
    sharedByName: mockDatabases,
    getHooks: () => ({ beforeStatement, onClose: () => undefined })
  });
  if (!afterRead) return sqlite;
  return {
    async openDatabaseAsync(name: string) {
      const db = await sqlite.openDatabaseAsync(name);
      const read = db.getFirstAsync;
      db.getFirstAsync = async (sql, ...args) => {
        const row = await read(sql, ...args);
        const gate = afterRead(sql, args, row !== null);
        if (gate) await gate;
        return row;
      };
      return db;
    }
  };
}
