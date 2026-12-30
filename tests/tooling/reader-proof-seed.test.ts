// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import namespace from '../../dev/reader-storage-proof/namespace.json';
import { readerSchema } from '@/platform/storage/readerDatabase';

const harness = vi.hoisted(() => ({
  root: '',
  sandbox: '',
  failWrite: false,
  processIdentity: 'process-' + 'b'.repeat(32),
  validBuild: true
}));
function storage() {
  function withSidecar<T>(read: (db: DatabaseSync) => T): T {
    const directory = path.join(harness.root, '../../databases');
    mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(path.join(directory, 'AsyncStorage'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS Storage(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      return read(db);
    } finally {
      db.close();
    }
  }
  return {
    getItem: async (key: string) =>
      withSidecar((db) => db.prepare('SELECT value FROM Storage WHERE key=?').get(key)?.value ?? null),
    getAllKeys: async () =>
      withSidecar((db) =>
        db
          .prepare('SELECT key FROM Storage ORDER BY key')
          .all()
          .map((row) => row.key)
      ),
    setMany: async (data: Record<string, string>) => {
      if (harness.failWrite) throw new Error('sidecar write failed');
      withSidecar((db) => {
        const statement = db.prepare('INSERT OR REPLACE INTO Storage(key,value) VALUES (?,?)');
        for (const [key, value] of Object.entries(data)) statement.run(key, value);
      });
    }
  };
}
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: storage()
}));
vi.mock('expo-sqlite', async () => {
  const { wrapSqliteDatabaseSync } = await import('../helpers/fileBackedSqlite');
  return {
    get defaultDatabaseDirectory() {
      return harness.root;
    },
    deleteDatabaseAsync: async (name: string, directory = harness.root) => rmSync(path.join(directory, name)),
    openDatabaseAsync: async (name: string, _options?: unknown, directory = harness.root) => {
      mkdirSync(directory, { recursive: true });
      const databasePath = directory + '/' + name;
      return {
        databasePath,
        ...wrapSqliteDatabaseSync(new DatabaseSync(databasePath))
      };
    }
  };
});
vi.mock('@/platform/diagnostics/nativeDiagnosticJournal', () => ({
  diagnosticBuildContext: () =>
    harness.validBuild ? { buildId: 'a'.repeat(32), processSessionId: harness.processIdentity } : {}
}));

function existingRecords(directory: string) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, 'reader-data.db'));
  try {
    db.exec('CREATE TABLE reader_records (kind TEXT, key TEXT, value TEXT, PRIMARY KEY(kind, key))');
    const add = db.prepare('INSERT INTO reader_records VALUES (?, ?, ?)');
    for (const [kind, count] of [
      ['favorites', 13],
      ['history', 42]
    ] as const) {
      for (let i = 0; i < count; i++)
        add.run(kind, String(i), JSON.stringify({ title: `合成的原始标题 ${kind} ${i}` }));
    }
  } finally {
    db.close();
  }
}
function rows(directory: string) {
  const db = new DatabaseSync(path.join(directory, 'reader-data.db'), { readOnly: true });
  try {
    return db.prepare('SELECT * FROM reader_records ORDER BY kind, key').all();
  } finally {
    db.close();
  }
}
beforeEach(() => {
  harness.sandbox = mkdtempSync(path.join(tmpdir(), 'wz-reader-proof-seed-')).replaceAll('\\', '/');
  harness.root = harness.sandbox + '/' + namespace.package + '/files/SQLite';
  harness.validBuild = true;
  harness.failWrite = false;
});
it.each(['com.wz.reader', 'com.wz.reader.e2e', 'com.wz.reader.probe.other'])(
  'declines a proof in %s before opening storage',
  async (pkg) => {
    harness.root = harness.sandbox + '/' + pkg + '/files/SQLite';
    const { seedReaderProof } = await import('../../dev/reader-storage-proof/seed');
    await expect(seedReaderProof(createEmptyReaderData(), '8'.repeat(32))).rejects.toThrow(
      'Missing isolated proof storage bindings'
    );
    expect(existsSync(path.join(harness.sandbox, pkg))).toBe(false);
  }
);
it.each(['empty', 'stale marker'])('refuses an occupied private database with %s', async (mode) => {
  const { seedReaderProof, ownerKey } = await import('../../dev/reader-storage-proof/seed');
  const directory = harness.root;
  existingRecords(directory);
  if (mode === 'stale marker') await storage().setMany({ [ownerKey]: 'isolated' });
  const before = rows(directory);
  await expect(seedReaderProof(createEmptyReaderData(), '2'.repeat(32))).rejects.toThrow('unowned proof database');
  expect(rows(directory)).toEqual(before);
  expect(await storage().getItem('reader-data')).toBeNull();
});
it('requires authenticated storage for recovery and a valid run identity before claiming a new database', async () => {
  const { stageProofReader } = await import('../../dev/reader-storage-proof/seed');
  const data = createEmptyReaderData();
  await expect(stageProofReader(data, '3'.repeat(32), false)).rejects.toThrow('unowned proof sidecar');
  await expect(stageProofReader(data, 'bad', true)).rejects.toThrow('run identity');
  harness.validBuild = false;
  await expect(stageProofReader(data, '3'.repeat(32), true)).rejects.toThrow('run identity');
  expect(existsSync(harness.root)).toBe(false);
});
it('seeds a fresh private store, preserves migrated data on write failure, then restages only its owned database', async () => {
  const { seedReaderProof, stageProofReader } = await import('../../dev/reader-storage-proof/seed');
  const { openDatabaseAsync } = await import('expo-sqlite');
  const data = createEmptyReaderData();
  await seedReaderProof(data, '4'.repeat(32));
  const sidecar = storage();
  expect(JSON.parse(String(await sidecar.getItem('reader-data')))).toEqual(data);
  const db = await openDatabaseAsync('reader-data.db');
  try {
    await db.execAsync(readerSchema);
    await db.execAsync("INSERT INTO reader_counts(kind, records, deleted) VALUES('history', 42, 0)");
    harness.failWrite = true;
    await expect(seedReaderProof(data, '5'.repeat(32))).rejects.toThrow('sidecar write failed');
    expect(await db.getFirstAsync("SELECT records FROM reader_counts WHERE kind='history'")).toEqual({ records: 42 });
    harness.failWrite = false;
    data.settings.theme = 'dark';
    await stageProofReader(data, '6'.repeat(32), false);
    expect(await db.getFirstAsync('PRAGMA application_id')).toEqual({ application_id: namespace.applicationId });
    expect(await db.getFirstAsync('PRAGMA user_version')).toEqual({ user_version: 0 });
    expect(await db.getFirstAsync("SELECT name FROM sqlite_schema WHERE name='reader_counts'")).toBeNull();
    expect(JSON.parse(String(await sidecar.getItem('reader-settings')))).toEqual(data.settings);
    await seedReaderProof(data, '7'.repeat(32));
    expect(await db.getFirstAsync('PRAGMA application_id')).toEqual({ application_id: namespace.applicationId });
  } finally {
    await db.closeAsync();
  }
});
afterEach(() => {
  expect(path.dirname(path.resolve(harness.sandbox))).toBe(path.resolve(tmpdir()));
  rmSync(harness.sandbox, { recursive: true, force: true });
});
