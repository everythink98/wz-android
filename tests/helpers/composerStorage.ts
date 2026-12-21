import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TopicDraft } from '@/domain/forum/topicComposer';
import { openFileBackedSqlite } from './fileBackedSqlite';

export function composerStorage(prefix: string, failureMessage?: string) {
  const store = {
    directory: '',
    connections: [] as DatabaseSync[],
    queries: [] as string[],
    fail: '',
    setup() {
      store.fail = '';
      store.queries = [];
      store.directory = mkdtempSync(join(tmpdir(), prefix));
    },
    openDatabaseAsync: async (name: string) =>
      openFileBackedSqlite(join(store.directory, name), store.connections, (sql) => {
        store.queries.push(sql);
        if (store.fail && sql.includes(store.fail)) {
          store.fail = '';
          throw new Error(failureMessage);
        }
      }),
    inspect(name: string) {
      const db = new DatabaseSync(join(store.directory, name));
      store.connections.push(db);
      return db;
    },
    closeConnections() {
      for (const db of store.connections.splice(0)) db.close();
    },
    dispose() {
      store.closeConnections();
      if (store.directory) rmSync(store.directory, { recursive: true, force: true });
      store.directory = '';
    }
  };
  return store;
}

export function composerDraft(title: string, body: string, revision = 1, identityKey = 'nodeseek:42'): TopicDraft {
  return {
    id: 'draft-one',
    source: 'nodeseek',
    identityKey,
    revision,
    updatedAt: revision,
    title,
    body,
    mode: 'source',
    categoryId: 'daily',
    rank: 0,
    attachments: [],
    pendingNodeSeekPolls: []
  };
}
