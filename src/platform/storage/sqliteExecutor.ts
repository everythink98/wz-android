import type { SQLiteDatabase } from 'expo-sqlite';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';

export const SQLITE_PRAGMAS = 'PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;';

export async function sqliteUserVersion(db: SQLiteDatabase) {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  return row?.user_version ?? 0;
}

export async function requireSqliteTables(db: SQLiteDatabase, required: readonly string[], message: string) {
  const tables = await db.getAllAsync<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
  const names = new Set(tables.map((table) => table.name));
  if (required.some((name) => !names.has(name))) throw new Error(message);
}

type SqliteHealth = { phase: 'usable' } | { phase: 'frozen'; cause: AggregateError };

export function createSqliteExecutor(uncertainMessage: string, rollbackMessage: string) {
  const operations = createKeyedSerialRunner<null>();
  const freezeListeners = new Set<() => void>();
  let health: SqliteHealth = { phase: 'usable' };
  const assertUsable = () => {
    if (health.phase === 'frozen') throw new Error(uncertainMessage, { cause: health.cause });
  };
  return {
    assertUsable,
    // Called inside this executor's queue. A failed open leaves the next operation free to retry.
    retainConnection(connect: () => Promise<SQLiteDatabase>) {
      let connection: SQLiteDatabase | undefined;
      return async () => {
        assertUsable();
        connection ??= await connect();
        return connection;
      };
    },
    subscribeToFreeze(listener: () => void) {
      if (health.phase === 'frozen') listener();
      else freezeListeners.add(listener);
      return () => {
        freezeListeners.delete(listener);
      };
    },
    enqueue<T>(operation: () => Promise<T>): Promise<T> {
      return operations.run(null, operation);
    },
    // Each database owns its queue and frozen state; no unrelated work may join a transaction.
    async transaction<T>(
      db: Pick<SQLiteDatabase, 'execAsync'>,
      write: boolean,
      operation: () => Promise<T>
    ): Promise<T> {
      assertUsable();
      await db.execAsync(write ? 'BEGIN IMMEDIATE' : 'BEGIN DEFERRED');
      try {
        const result = await operation();
        await db.execAsync('COMMIT');
        return result;
      } catch (error) {
        try {
          await db.execAsync('ROLLBACK');
        } catch (rollback) {
          const cause = new AggregateError([error, rollback], rollbackMessage);
          health = { phase: 'frozen', cause };
          const listeners = [...freezeListeners];
          freezeListeners.clear();
          for (const listener of listeners) listener();
          throw cause;
        }
        throw error;
      }
    }
  };
}
