import { createSqliteExecutor, requireSqliteTables, SQLITE_PRAGMAS, sqliteUserVersion } from './sqliteExecutor';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import {
  createEmptyReaderData,
  mergeReaderData,
  privateReaderTopicKeys,
  readerDataVersion,
  sanitizeReaderSettings,
  readStoredReaderSnapshot,
  type ReaderData,
  type ReaderSettings
} from '@/domain/reader/readerData';
import { exportReaderBackupJson, parseReaderBackupJson, utf8ByteLength } from '@/domain/reader/readerBackup';
import {
  readerStorageRestartMessage,
  type ReaderCommand,
  type ReaderPageRequest
} from '@/domain/reader/readerRecordState';
import type { Topic } from '@/domain/forum/models';
import { isRecord } from '@/domain/forum/html';
import { normalizeContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { createTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { recordStartupPhase } from '@/platform/diagnostics/startupTiming';
import {
  parseStoredReaderSettings,
  readerSchema,
  readReaderBootstrap,
  readReaderCategories,
  readReaderMeta,
  readReaderPage,
  readReaderSnapshot,
  readVerifiedSnapshot,
  READER_DATABASE_VERSION,
  removePrivateReaderRecords,
  validatePrivateReaderCleanupInput,
  verifyPrivateReaderCleanup,
  ReaderTransaction
} from './readerDatabase';

const DATABASE_NAME = 'reader-data.db';
const LEGACY_KEYS = ['reader-data', 'reader-settings'];
type ReaderConnectionOwner = { kind: 'cold' } | { kind: 'retained'; db: SQLiteDatabase };
let connection: ReaderConnectionOwner = { kind: 'cold' };
const { enqueue, transaction, assertUsable, subscribeToFreeze } = createSqliteExecutor(
  readerStorageRestartMessage,
  '本机资料事务无法确认，已停止修改。'
);
export const subscribeReaderStorageFreeze = subscribeToFreeze;

async function connect() {
  assertUsable();
  const db = await openDatabaseAsync(DATABASE_NAME, { useNewConnection: true });
  try {
    await db.execAsync(`${SQLITE_PRAGMAS} PRAGMA secure_delete = ON;`);
    const userVersion = await sqliteUserVersion(db);
    if (userVersion > READER_DATABASE_VERSION) throw new Error('本机资料版本较新，未修改原资料。');
    if (!userVersion) {
      await db.execAsync(readerSchema);
      return { db, userVersion: READER_DATABASE_VERSION };
    }
    await requireSqliteTables(
      db,
      ['reader_meta', 'reader_counts', 'reader_records', 'reader_deleted'],
      '本机数据库不完整，未回退或重置资料。'
    );
    return { db, userVersion };
  } catch (error) {
    return closeAfterFailure(db, error);
  }
}

async function closeAfterFailure(db: SQLiteDatabase, error: unknown): Promise<never> {
  try {
    await db.closeAsync();
  } catch (closeError) {
    throw new AggregateError([error, closeError], '本机资料操作失败，且连接无法关闭。');
  }
  throw error;
}

async function withTemporaryDatabase<T>(read: (db: SQLiteDatabase) => Promise<T>): Promise<T> {
  const { db } = await connect();
  let result: T;
  try {
    result = await read(db);
  } catch (error) {
    return closeAfterFailure(db, error);
  }
  await db.closeAsync();
  return result;
}

function retainDatabase(db: SQLiteDatabase) {
  assertUsable();
  connection = { kind: 'retained', db };
  return db;
}

async function boundedLegacyIo<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('旧资料存储读取超时')), 3_000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readLegacySettings() {
  const trace = createTrace('reader-data', 'load-settings');
  const raw = await boundedLegacyIo(AsyncStorage.getItem('reader-settings')).catch((error) => {
    finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
    throw error;
  });
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const valid = isRecord(parsed);
    finishDiagnosticTrace(trace, valid ? 'success' : raw === null ? 'noop' : 'partial', {
      state: valid ? 'restored' : raw === null ? 'missing' : 'fallback'
    });
    return valid ? parsed : null;
  } catch (error) {
    finishDiagnosticTrace(trace, 'partial', { state: 'fallback', reason: normalizeDiagnosticReason(error) });
    return null;
  }
}

async function cleanupLegacy(db: SQLiteDatabase) {
  const started = performance.now();
  const trace = createTrace('reader-data', 'migration-cleanup');
  try {
    await boundedLegacyIo(
      (async () => {
        await AsyncStorage.removeMany(LEGACY_KEYS);
        const remaining = await AsyncStorage.getAllKeys();
        if (LEGACY_KEYS.some((key) => remaining.includes(key))) throw new Error('旧资料清理尚未完成。');
      })()
    );
    // Only the owner queue may mark ready; a late legacy operation never reaches SQLite.
    await transaction(db, true, () => db.runAsync("UPDATE reader_meta SET status='ready' WHERE id=1"));
    finishDiagnosticTrace(trace, 'success', { state: 'ready', elapsedMs: performance.now() - started });
  } catch (error) {
    finishDiagnosticTrace(trace, 'partial', {
      state: 'cleanup-pending',
      elapsedMs: performance.now() - started,
      reason: normalizeDiagnosticReason(error)
    });
    assertUsable();
  }
}

async function truncateReaderWal(db: SQLiteDatabase) {
  const result = await db.getFirstAsync<{ busy: number; log: number; checkpointed: number }>(
    'PRAGMA wal_checkpoint(TRUNCATE)'
  );
  if (result?.busy !== 0 || result.checkpointed !== result.log) throw new Error('本机私信清理尚未完成 WAL 截断。');
}

async function readPendingLegacyPrivateKeys() {
  const raw = await boundedLegacyIo(AsyncStorage.getItem('reader-data'));
  if (raw === null) return;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    // An earlier explicit recovery can leave malformed JSON awaiting removal.
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (isRecord(value) && value.version === readerDataVersion) return privateReaderTopicKeys(value);
}

async function removeKnownPrivateRows(db: SQLiteDatabase, knownPrivateKeys?: ReadonlySet<string>) {
  const cleanup = await validatePrivateReaderCleanupInput(db, knownPrivateKeys);
  await removePrivateReaderRecords(db, cleanup);
  return cleanup.privateKeys;
}

async function finishPrivateReaderCleanup(db: SQLiteDatabase, userVersion: number, cleanedKeys: readonly string[]) {
  // Older schemas may still contain private bytes after logical deletion or an interrupted scrub.
  await withTemporaryDatabase((fresh) =>
    transaction(fresh, false, () => verifyPrivateReaderCleanup(fresh, new Set(cleanedKeys)))
  );
  await db.execAsync('VACUUM');
  await truncateReaderWal(db);
  await db.execAsync(`PRAGMA user_version = ${READER_DATABASE_VERSION}`);
  try {
    await truncateReaderWal(db);
  } catch (error) {
    await db.execAsync(`PRAGMA user_version = ${userVersion}`);
    throw error;
  }
}

async function cleanupPrivateRecords(db: SQLiteDatabase, userVersion: number, knownPrivateKeys?: ReadonlySet<string>) {
  if (userVersion >= READER_DATABASE_VERSION && !knownPrivateKeys?.size) return;
  const cleanedKeys = await transaction(db, true, () => removeKnownPrivateRows(db, knownPrivateKeys));
  await finishPrivateReaderCleanup(db, userVersion, cleanedKeys);
}

async function verifyCommitted(expected?: ReaderData | Pick<ReaderData, 'settings'>) {
  await withTemporaryDatabase((db) =>
    transaction(db, false, async () => {
      // A resumed cleanup may follow a failed readback in the previous process.
      const { data: snapshot } = await readVerifiedSnapshot(db);
      if (!expected) return;
      const actual = 'version' in expected ? snapshot : { settings: snapshot.settings };
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error('已提交资料核对失败，未清理旧资料。');
      }
    })
  );
}

async function readLegacySnapshot(recoverMalformedJson = false) {
  const [raw, settings] = await Promise.all([
    boundedLegacyIo(AsyncStorage.getItem('reader-data')),
    readLegacySettings()
  ]);
  let value: unknown = createEmptyReaderData();
  if (raw !== null) {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      // Only explicit recovery can replace unparseable JSON. A failed read or unknown schema must be retried intact.
      if (!recoverMalformedJson || !(error instanceof SyntaxError)) throw error;
    }
  }
  const snapshot = readStoredReaderSnapshot(value);
  snapshot.data.settings = settings
    ? sanitizeReaderSettings(settings)
    : { ...snapshot.data.settings, contentSources: createEmptyReaderData().settings.contentSources };
  return snapshot;
}

async function initializeDatabase() {
  const { db, userVersion } = await connect();
  try {
    const meta = await readReaderMeta(db);
    if (meta && !['ready', 'cleanup_pending'].includes(meta.status)) throw new Error('本机资料状态不完整，未重置。');
    if (meta) {
      const knownPrivateKeys = meta.status === 'cleanup_pending' ? await readPendingLegacyPrivateKeys() : undefined;
      await cleanupPrivateRecords(db, userVersion, knownPrivateKeys);
    }
    if (!meta) {
      const started = performance.now();
      const trace = createTrace('reader-data', 'migrate');
      try {
        // Migration has no total timeout: a large but valid transaction must finish.
        const { data } = await readLegacySnapshot();
        await transaction(db, true, async () => {
          const writer = await ReaderTransaction.initialize(db, data.settings);
          await writer.seed(data);
          await writer.finish(Infinity);
          const actual = await readReaderSnapshot(db);
          if (JSON.stringify(actual) !== JSON.stringify(data)) throw new Error('资料迁移核对失败，未清理旧资料。');
        });
        await verifyCommitted(data);
        if (userVersion < READER_DATABASE_VERSION) await cleanupPrivateRecords(db, userVersion);
        finishDiagnosticTrace(trace, 'success', { state: 'cleanup-pending', elapsedMs: performance.now() - started });
      } catch (error) {
        finishDiagnosticTrace(trace, 'failure', {
          elapsedMs: performance.now() - started,
          reason: normalizeDiagnosticReason(error)
        });
        throw error;
      }
    }
    if (!meta || meta.status === 'cleanup_pending') {
      if (meta) await verifyCommitted();
      await cleanupLegacy(db);
    }
    return db;
  } catch (error) {
    return closeAfterFailure(db, error);
  }
}

async function database() {
  assertUsable();
  if (connection.kind === 'retained') return connection.db;
  // Public operations share the executor queue, so no second opener can overlap initialization.
  return retainDatabase(await initializeDatabase());
}

export function loadReaderState() {
  return enqueue(async () => {
    recordStartupPhase('reader-start');
    const trace = createTrace('reader-data', 'restore');
    try {
      const db = await database();
      const state = await transaction(db, false, () => readReaderBootstrap(db));
      recordStartupPhase('reader-read');
      finishDiagnosticTrace(trace, 'success', {
        state: 'restored',
        count: state.counts.favorites + state.counts.history + state.counts.followedUsers
      });
      return state;
    } catch (error) {
      finishDiagnosticTrace(trace, 'failure', { state: 'recovery-mode', reason: normalizeDiagnosticReason(error) });
      throw error;
    }
  });
}

export function commitReaderCommand(command: ReaderCommand) {
  return enqueue(async () => {
    const db = await database();
    return transaction(db, true, async () => {
      const writer = await ReaderTransaction.open(db);
      await writer.apply(command);
      return writer.finish();
    });
  });
}

export function queryReaderPage(request: ReaderPageRequest) {
  return enqueue(async () => {
    const db = await database();
    return transaction(db, false, () => readReaderPage(db, request));
  });
}

export function queryReaderCategories(request: Pick<ReaderPageRequest, 'collection' | 'sources'>) {
  return enqueue(async () => {
    const db = await database();
    return transaction(db, false, () => readReaderCategories(db, request));
  });
}

export function readHistoryReplyBaseline(
  key: string
): Promise<Pick<Topic, 'replyCount' | 'replyWatermark'> | undefined> {
  return enqueue(async () => {
    const db = await database();
    assertUsable();
    const row = await db.getFirstAsync<{ value: string }>(
      "SELECT value FROM reader_records WHERE kind='history' AND key=?",
      key
    );
    if (!row) return undefined;
    const record: import('@/domain/reader/readerData').TopicRecord = JSON.parse(row.value);
    const { replyCount, replyWatermark } = record.topic;
    return {
      replyCount: Number.isSafeInteger(replyCount) && replyCount! >= 0 ? replyCount : undefined,
      replyWatermark: Number.isSafeInteger(replyWatermark) && replyWatermark! >= 0 ? replyWatermark : undefined
    };
  });
}

export function exportReaderDataBackup() {
  return enqueue(async () => {
    const db = await database();
    const { data } = await transaction(db, false, () => readVerifiedSnapshot(db));
    return exportReaderBackupJson(data);
  });
}

async function mergeBackup(
  db: SQLiteDatabase,
  parsed: ReturnType<typeof parseReaderBackupJson>,
  cold?: { legacy?: ReturnType<typeof readStoredReaderSnapshot>; userVersion: number }
) {
  const result = await transaction(db, true, async () => {
    const meta = await readReaderMeta(db);
    const pendingPrivateKeys = meta?.status === 'cleanup_pending' ? await readPendingLegacyPrivateKeys() : undefined;
    const userVersion = cold?.userVersion ?? READER_DATABASE_VERSION;
    const scrubVersion = userVersion < READER_DATABASE_VERSION || pendingPrivateKeys?.size ? userVersion : undefined;
    // Keep the old privacy markers until this same transaction can commit the merged records.
    const cleanedKeys = meta && scrubVersion !== undefined ? await removeKnownPrivateRows(db, pendingPrivateKeys) : [];
    // A scrub can change the byte count. Only reuse the preflight row in an untouched transaction.
    const unchangedMeta = scrubVersion === undefined && meta ? meta : undefined;
    const stored =
      meta && (cold || parsed.kind !== 'settings') ? await readVerifiedSnapshot(db, unchangedMeta) : undefined;
    const current = stored?.data ?? cold?.legacy?.data;
    if (meta && parsed.kind === 'settings') {
      const settings = { ...(current?.settings ?? parseStoredReaderSettings(meta.settings)), ...parsed.settings };
      const writer = await ReaderTransaction.open(db, unchangedMeta);
      writer.setSettings(settings);
      await writer.finish();
      return { state: await readReaderBootstrap(db), merged: { settings }, scrubVersion, cleanedKeys };
    }
    if (!current) throw new Error('本机资料尚未完成迁移。');
    const knownLocalKeys = new Set(stored?.privateTopicKeys ?? cold?.legacy?.privateTopicKeys);
    for (const key of cleanedKeys) knownLocalKeys.add(key);
    const merged = mergeReaderData(current, parsed, knownLocalKeys);
    const writer = meta
      ? await ReaderTransaction.open(db, unchangedMeta)
      : await ReaderTransaction.initialize(db, merged.settings);
    if (stored) await writer.writeSnapshot(merged, stored.rows);
    else await writer.seed(merged);
    await writer.finish(meta ? undefined : utf8ByteLength(JSON.stringify(current)));
    return { state: await readReaderBootstrap(db), merged, scrubVersion, cleanedKeys };
  });
  if (cold) await verifyCommitted(result.merged);
  if (result.scrubVersion !== undefined) await finishPrivateReaderCleanup(db, result.scrubVersion, result.cleanedKeys);
  return result.state;
}

async function importColdBackup(parsed: ReturnType<typeof parseReaderBackupJson>, recovery: boolean) {
  // This branch owns the connection until committed readback and cleanup permit retention.
  const { db, userVersion } = await connect();
  try {
    const meta = await readReaderMeta(db);
    if (meta && !['ready', 'cleanup_pending'].includes(meta.status)) throw new Error('本机资料状态不完整，未重置。');
    const needsRecovery = recovery || meta?.status !== 'ready' || userVersion < READER_DATABASE_VERSION;
    const legacy = meta ? undefined : await readLegacySnapshot(recovery);
    const state = await mergeBackup(db, parsed, needsRecovery ? { legacy, userVersion } : undefined);
    if (!meta || meta.status === 'cleanup_pending') await cleanupLegacy(db);
    retainDatabase(db);
    return state;
  } catch (error) {
    return closeAfterFailure(db, error);
  }
}

export function importReaderDataBackup(json: string, recovery = false) {
  const parsed = parseReaderBackupJson(json);
  return enqueue(async () => {
    assertUsable();
    // Explicit recovery may replace unreadable legacy data, never a corrupt committed database.
    if (connection.kind === 'retained') return mergeBackup(connection.db, parsed);
    return importColdBackup(parsed, recovery);
  });
}

// A background task can run even if the foreground failed to load the rest of the library.
// Only saved preferences can authorize sources, including on older SQLite schemas.
function backgroundSettings(value: Record<string, unknown> | null): ReaderSettings {
  return {
    ...sanitizeReaderSettings(value),
    contentSources: normalizeContentSourcePreferences(value?.contentSources, false)
  };
}

async function readSettings(db: SQLiteDatabase, parse: (raw: string) => ReaderSettings) {
  assertUsable();
  const meta = await readReaderMeta(db);
  if (meta) {
    if (!['ready', 'cleanup_pending'].includes(meta.status)) throw new Error('本机资料状态不完整。');
    return parse(meta.settings);
  }
  return backgroundSettings(await readLegacySettings());
}

function currentSettings(parse: (raw: string) => ReaderSettings) {
  // Headless startup borrows retained authority or owns a temporary connection, without migrating payloads.
  return enqueue(() =>
    connection.kind === 'retained'
      ? readSettings(connection.db, parse)
      : withTemporaryDatabase((db) => readSettings(db, parse))
  );
}

export function loadReaderSettings() {
  return currentSettings(parseStoredReaderSettings);
}

export async function withReaderSettings<T>(run: (read: () => Promise<ReaderSettings>) => Promise<T>): Promise<T> {
  const owner = await enqueue(async () => {
    if (connection.kind === 'retained') return connection;
    const { db } = await connect();
    return { kind: 'temporary' as const, db };
  });
  // Keep every guard read ordered with foreground writes. Only reuse the decoded immutable value.
  let previous: { raw: string; settings: ReaderSettings } | undefined;
  const parse = (raw: string) => {
    if (previous?.raw === raw) return previous.settings;
    const settings = parseStoredReaderSettings(raw, backgroundSettings);
    for (const source of settings.contentSources) Object.freeze(source);
    Object.freeze(settings.contentSources);
    previous = { raw, settings: Object.freeze(settings) };
    return previous.settings;
  };
  if (owner.kind === 'retained') return run(() => currentSettings(parse));
  // Queue each read separately so foreground settings writes can run while the worker waits on the network.
  let result: T;
  try {
    result = await run(() => enqueue(() => readSettings(owner.db, parse)));
  } catch (error) {
    return enqueue(() => closeAfterFailure(owner.db, error));
  }
  await enqueue(() => owner.db.closeAsync());
  return result;
}
