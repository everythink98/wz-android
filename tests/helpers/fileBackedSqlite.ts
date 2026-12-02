import { DatabaseSync } from 'node:sqlite';
import { sqliteParameters } from './sqliteParameters';

type SqliteOperation = 'exec' | 'run' | 'get' | 'all';

export function openFileBackedSqlite(
  path: string,
  connections: { close(): void }[],
  beforeStatement?: (sql: string, operation: SqliteOperation) => void
) {
  const db = new DatabaseSync(path);
  connections.push(db);
  const prepare = (sql: string, operation: SqliteOperation) => {
    beforeStatement?.(sql, operation);
    return db.prepare(sql);
  };
  return {
    execAsync: async (sql: string) => {
      beforeStatement?.(sql, 'exec');
      db.exec(sql);
    },
    runAsync: async (sql: string, ...args: unknown[]) => prepare(sql, 'run').run(...sqliteParameters(args)),
    getFirstAsync: async (sql: string, ...args: unknown[]) =>
      prepare(sql, 'get').get(...sqliteParameters(args)) ?? null,
    getAllAsync: async (sql: string, ...args: unknown[]) => prepare(sql, 'all').all(...sqliteParameters(args)),
    closeAsync: async () => {
      db.close();
      connections.splice(connections.indexOf(db), 1);
    }
  };
}
