// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { sqliteParameters } from '../helpers/sqliteParameters';
import namespace from '../../dev/reader-storage-proof/namespace.json';
import { readerSchema } from '@/platform/storage/readerDatabase';

const harness = vi.hoisted(() => ({
  root: '',
  sandbox: '',
  failWrite: false,
  crossDriverOpens: 0,
  wrongBinding: false,
  processIdentity: 'process-' + 'b'.repeat(32),
  validBuild: true,
  nativeSidecar: ''
}));
function storage(name: string) {
  function withSidecar<T>(read: (db: DatabaseSync) => T): T {
    const directory = path.join(harness.sandbox, 'databases');
    mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(path.join(directory, name || harness.nativeSidecar));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS Storage(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      return read(db);
    } finally {
      db.close();
    }
  }
  return {
    getItem: async (key: string) => {
      const probe = !name && /^reader-storage-proof-binding:process-[a-f0-9]{32}:[a-f0-9]{32}$/u.test(key);
      if (probe && harness.nativeSidecar !== namespace.sidecar) return null;
      return withSidecar((db) => {
        const row = db.prepare('SELECT value FROM Storage WHERE key=?').get(key);
        if (probe) {
          if (row) throw new Error('Occupied proof binding');
          const file = harness.wrongBinding ? 'default' : namespace.sidecar;
          return `${harness.sandbox}/databases/${file}:${key}`;
        }
        return row?.value ?? null;
      });
    },
    removeItem: async (key: string) =>
      withSidecar((db) => {
        db.prepare('DELETE FROM Storage WHERE key=?').run(key);
      }),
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
  default: storage('')
}));
vi.mock('expo-sqlite', () => ({
  get defaultDatabaseDirectory() {
    return harness.root;
  },
  deleteDatabaseAsync: async (name: string, directory = harness.root) => rmSync(path.join(directory, name)),
  openDatabaseAsync: async (name: string, _options?: unknown, directory = harness.root) => {
    if (name === namespace.sidecar) harness.crossDriverOpens++;
    mkdirSync(directory, { recursive: true });
    const databasePath = directory + '/' + name;
    const db = new DatabaseSync(databasePath);
    return {
      databasePath,
      execAsync: async (sql: string) => db.exec(sql),
      runAsync: async (sql: string, ...args: unknown[]) => {
        return db.prepare(sql).run(...sqliteParameters(args));
      },
      getFirstAsync: async (sql: string, ...args: unknown[]) => db.prepare(sql).get(...sqliteParameters(args)) ?? null,
      getAllAsync: async (sql: string, ...args: unknown[]) => db.prepare(sql).all(...sqliteParameters(args)),
      closeAsync: async () => db.close()
    };
  }
}));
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
  harness.root = harness.sandbox + '/files/SQLite';
  harness.nativeSidecar = namespace.sidecar;
  harness.validBuild = true;
  harness.failWrite = false;
  harness.crossDriverOpens = 0;
  harness.wrongBinding = false;
  harness.processIdentity = 'process-' + 'b'.repeat(32);
  existingRecords(harness.root);
});
it('checks the same live Room database twice without opening its WAL with a second SQLite driver', async () => {
  const { assertPrivateSidecar } = await import('../../dev/reader-storage-proof/asyncStorage');
  const sidecar = storage(namespace.sidecar);
  await assertPrivateSidecar('3'.repeat(32));
  await assertPrivateSidecar('3'.repeat(32));
  expect(harness.crossDriverOpens).toBe(0);
  expect(await sidecar.getAllKeys()).toEqual([]);
});
it('rejects a mismatched native path before removing any interrupted challenge or seeding data', async () => {
  const { seedReaderProof } = await import('../../dev/reader-storage-proof/seed');
  const sidecar = storage(namespace.sidecar);
  const key = 'reader-storage-proof-sidecar-challenge';
  const previous = `v2:process-${'c'.repeat(32)}:${'7'.repeat(32)}`;
  await sidecar.setMany({ [key]: previous });
  harness.wrongBinding = true;
  await expect(seedReaderProof(createEmptyReaderData(), '8'.repeat(32))).rejects.toThrow('outside the private');
  expect(await sidecar.getItem(key)).toBe(previous);
  expect(existsSync(path.join(harness.root, namespace.directory))).toBe(false);
});
it('can seed after an older process died between probe insertion and removal without touching original records', async () => {
  const { seedReaderProof } = await import('../../dev/reader-storage-proof/seed');
  const original = rows(harness.root);
  const sidecar = storage(namespace.sidecar);
  const key = 'reader-storage-proof-sidecar-challenge';
  await sidecar.setMany({ [key]: `v2:process-${'c'.repeat(32)}:${'7'.repeat(32)}` });
  await seedReaderProof(createEmptyReaderData(), '8'.repeat(32));
  expect(await sidecar.getItem(key)).toBeNull();
  expect(rows(harness.root)).toEqual(original);
});
it.each(['unrelated', `v2:process-${'b'.repeat(32)}:${'1'.repeat(32)}`])(
  'preserves a foreign or live sidecar challenge',
  async (value) => {
    const { seedReaderProof } = await import('../../dev/reader-storage-proof/seed');
    const sidecar = storage(namespace.sidecar);
    const key = 'reader-storage-proof-sidecar-challenge';
    await sidecar.setMany({ [key]: value });
    await expect(seedReaderProof(createEmptyReaderData(), '9'.repeat(32))).rejects.toThrow('Unowned or active');
    expect(await sidecar.getItem(key)).toBe(value);
    expect(rows(harness.root)).toHaveLength(55);
  }
);
it.each(['empty', 'stale marker'])('refuses an occupied private database with %s', async (mode) => {
  const { seedReaderProof, ownerKey } = await import('../../dev/reader-storage-proof/seed');
  const directory = path.join(harness.root, namespace.directory);
  existingRecords(directory);
  if (mode === 'stale marker') await storage(namespace.sidecar).setMany({ [ownerKey]: 'isolated' });
  const before = rows(directory);
  await expect(seedReaderProof(createEmptyReaderData(), '2'.repeat(32))).rejects.toThrow('unowned proof database');
  expect(rows(directory)).toEqual(before);
  expect(await storage(namespace.sidecar).getItem('reader-data')).toBeNull();
});
it('requires authenticated storage for recovery and a valid run identity before claiming a new database', async () => {
  const { stageProofReader } = await import('../../dev/reader-storage-proof/seed');
  const data = createEmptyReaderData();
  await expect(stageProofReader(data, '3'.repeat(32), false)).rejects.toThrow('unowned proof sidecar');
  await expect(stageProofReader(data, 'bad', true)).rejects.toThrow('run identity');
  harness.validBuild = false;
  await expect(stageProofReader(data, '3'.repeat(32), true)).rejects.toThrow('run identity');
  expect(existsSync(path.join(harness.root, namespace.directory))).toBe(false);
});
it('seeds a fresh private store, preserves migrated data on write failure, then restages only its owned database', async () => {
  const { seedReaderProof, stageProofReader } = await import('../../dev/reader-storage-proof/seed');
  const { openDatabaseAsync } = await import('../../dev/reader-storage-proof/sqlite');
  const original = rows(harness.root);
  const data = createEmptyReaderData();
  await seedReaderProof(data, '4'.repeat(32));
  const sidecar = storage(namespace.sidecar);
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
    expect(rows(harness.root)).toEqual(original);
  } finally {
    await db.closeAsync();
  }
});
it('refuses a proof entry compiled against the default application stores', async () => {
  const { assertProofStorageBindings } = await import('../../dev/reader-storage-proof/bindings');
  await expect(assertProofStorageBindings('8'.repeat(32))).rejects.toThrow('Missing isolated proof storage bindings');
});
afterEach(() => {
  expect(path.dirname(path.resolve(harness.sandbox))).toBe(path.resolve(tmpdir()));
  rmSync(harness.sandbox, { recursive: true, force: true });
});
it.each(['empty', 'stale marker'])(
  'preserves every existing record with %s in the production sidecar',
  async (mode) => {
    const { seedReaderProof, ownerKey } = await import('../../dev/reader-storage-proof/seed');
    if (mode === 'stale marker') await storage('default').setMany({ [ownerKey]: 'isolated', 'keep-me': 'original' });
    const previous = rows(harness.root);
    const previousKeys = await storage('default').getAllKeys();
    await seedReaderProof(createEmptyReaderData(), '1'.repeat(32));
    expect(rows(harness.root)).toEqual(previous);
    expect(await storage('default').getAllKeys()).toEqual(previousKeys);
  }
);
it('rejects a mixed build before the first probe can create the default database', async () => {
  const { seedReaderProof } = await import('../../dev/reader-storage-proof/seed');
  harness.nativeSidecar = 'default';
  const original = rows(harness.root);
  await expect(seedReaderProof(createEmptyReaderData(), '9'.repeat(32))).rejects.toThrow('outside the private');
  expect(existsSync(path.join(harness.sandbox, 'databases', 'default'))).toBe(false);
  expect(existsSync(path.join(harness.root, namespace.directory))).toBe(false);
  expect(rows(harness.root)).toEqual(original);
});
it('does not accept a stored binding value in place of a live private connection', async () => {
  const { seedReaderProof } = await import('../../dev/reader-storage-proof/seed');
  const token = 'a'.repeat(32);
  const key = `reader-storage-proof-binding:${harness.processIdentity}:${token}`;
  const value = `${harness.sandbox}/databases/${namespace.sidecar}:${key}`;
  const sidecar = storage(namespace.sidecar);
  await sidecar.setMany({ [key]: value });
  await expect(seedReaderProof(createEmptyReaderData(), token)).rejects.toThrow('Occupied proof binding');
  expect(await sidecar.getItem(key)).toBe(value);
  expect(existsSync(path.join(harness.root, namespace.directory))).toBe(false);
});
it('rejects a mixed build even with stale private and default sidecar markers', async () => {
  const { seedReaderProof, ownerKey } = await import('../../dev/reader-storage-proof/seed');
  await storage(namespace.sidecar).setMany({ [ownerKey]: 'isolated' });
  harness.nativeSidecar = 'default';
  await storage('default').setMany({ [ownerKey]: 'isolated', 'reader-data': 'user-sidecar' });
  await expect(seedReaderProof(createEmptyReaderData(), '9'.repeat(32))).rejects.toThrow('outside the private');
  expect(await storage('default').getItem('reader-data')).toBe('user-sidecar');
  expect(await storage(namespace.sidecar).getAllKeys()).toEqual([ownerKey]);
  expect(rows(harness.root)).toHaveLength(55);
});
