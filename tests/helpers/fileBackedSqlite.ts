import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export function openFileBackedSqlite(
  path: string,
  connections: { close(): void }[],
  beforeStatement?: (sql: string) => void
) {
  const db = new DatabaseSync(path);
  connections.push(db);
  const prepare = (sql: string) => {
    beforeStatement?.(sql);
    return db.prepare(sql);
  };
  return {
    execAsync: async (sql: string) => {
      beforeStatement?.(sql);
      db.exec(sql);
    },
    runAsync: async (sql: string, ...args: SQLInputValue[]) => prepare(sql).run(...args),
    getFirstAsync: async (sql: string, ...args: SQLInputValue[]) => prepare(sql).get(...args) ?? null,
    getAllAsync: async (sql: string, ...args: SQLInputValue[]) => prepare(sql).all(...args),
    closeAsync: async () => {
      db.close();
      connections.splice(connections.indexOf(db), 1);
    }
  };
}
