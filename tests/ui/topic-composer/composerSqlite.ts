import { afterAll } from '@jest/globals';
import type { DatabaseSync } from 'node:sqlite';
import { createMemorySqliteMock, type SqliteAdapterHooks } from '../../helpers/fileBackedSqlite';

// Reopening a route must see prior writes. Jest gives each suite its own module and connections.
const mockDatabases = new Map<string, DatabaseSync>();
afterAll(() => mockDatabases.forEach((db) => db.close()));

export function clearTopicDraftTables() {
  mockDatabases.get('topic-drafts.db')?.exec(`
    DELETE FROM topic_drafts;
    DELETE FROM discarded_topic_drafts;
    DELETE FROM topic_submission_attempts;
    DELETE FROM topic_creation_preferences;
  `);
}

export function composerSqlite({ beforeStatement }: Pick<SqliteAdapterHooks, 'beforeStatement'> = {}) {
  return createMemorySqliteMock({
    sharedByName: mockDatabases,
    getHooks: () => ({ beforeStatement, onClose: () => undefined })
  });
}
