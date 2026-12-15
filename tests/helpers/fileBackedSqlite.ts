import { DatabaseSync } from 'node:sqlite';
import { sqliteParameters } from './sqliteParameters';

export type SqliteOperation = 'exec' | 'run' | 'get' | 'all' | 'close';

export type SqliteAdapterHooks = {
  beforeStatement?: (sql: string, operation: Exclude<SqliteOperation, 'close'>) => void | Promise<void>;
  onExec?: (db: DatabaseSync, sql: string) => void | Promise<void>;
  onClose?: (db: DatabaseSync) => void | Promise<void>;
};

export function wrapSqliteDatabaseSync(db: DatabaseSync, hooks: SqliteAdapterHooks = {}) {
  const prepare = async (sql: string, operation: 'run' | 'get' | 'all') => {
    await hooks.beforeStatement?.(sql, operation);
    return db.prepare(sql);
  };
  return {
    execAsync: async (sql: string) => {
      if (hooks.onExec) {
        await hooks.onExec(db, sql);
        return;
      }
      await hooks.beforeStatement?.(sql, 'exec');
      db.exec(sql);
    },
    runAsync: async (sql: string, ...args: unknown[]) => (await prepare(sql, 'run')).run(...sqliteParameters(args)),
    getFirstAsync: async (sql: string, ...args: unknown[]) =>
      (await prepare(sql, 'get')).get(...sqliteParameters(args)) ?? null,
    getAllAsync: async (sql: string, ...args: unknown[]) => (await prepare(sql, 'all')).all(...sqliteParameters(args)),
    closeAsync: async () => {
      if (hooks.onClose) {
        await hooks.onClose(db);
        return;
      }
      db.close();
    }
  };
}

export function openFileBackedSqlite(
  path: string,
  connections: { close(): void }[],
  beforeStatement?: (sql: string, operation: Exclude<SqliteOperation, 'close'>) => void
) {
  const db = new DatabaseSync(path);
  connections.push(db);
  return wrapSqliteDatabaseSync(db, {
    beforeStatement,
    onClose: (connection) => {
      connection.close();
      connections.splice(connections.indexOf(connection), 1);
    }
  });
}

export function createMemorySqliteMock(
  options: {
    getHooks?: (name: string, db: DatabaseSync) => SqliteAdapterHooks | undefined;
    onOpen?: (name: string, db: DatabaseSync) => void;
    sharedByName?: Map<string, DatabaseSync>;
  } = {}
) {
  return {
    openDatabaseAsync: async (name: string) => {
      let db = options.sharedByName?.get(name);
      if (!db) {
        db = new DatabaseSync(':memory:');
        options.sharedByName?.set(name, db);
      }
      options.onOpen?.(name, db);
      return wrapSqliteDatabaseSync(db, options.getHooks?.(name, db));
    }
  };
}
