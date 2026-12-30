import AsyncStorage from '@react-native-async-storage/async-storage';
import { openDatabaseAsync, type SQLiteDatabase } from 'expo-sqlite';
import type { Topic } from '@/domain/forum/models';
import { isRecord } from '@/domain/shared/record';
import { normalizeContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import {
  createEmptyReaderData,
  mergeReaderBackupSettings,
  mergeReaderData,
  privateReaderTopicKeys,
  readStoredReaderSnapshot,
  sanitizeReaderSettings,
  type ReaderSettings
} from '@/domain/reader/readerData';
import {
  exportReaderBackupJson,
  parseReaderBackupJson,
  ReaderBackupCanceledError,
  utf8ByteLength
} from '@/domain/reader/readerBackup';
import {
  readerStorageRestartMessage,
  type ReaderCommand,
  type ReaderPageRequest
} from '@/domain/reader/readerRecordState';
import { recordStartupPhase } from '@/platform/diagnostics/startupTiming';
import { createTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { createSqliteExecutor, requireSqliteTables, SQLITE_PRAGMAS, sqliteUserVersion } from './sqliteExecutor';
import {
  readerSchema,
  READER_DATABASE_VERSION,
  ReaderTransaction,
  readReaderMeta,
  readVerifiedSnapshot,
  readReaderBootstrap,
  readReaderCategories,
  readReaderPage,
  readHistoryClears,
  validatePrivateReaderCleanupInput,
  removePrivateReaderRecords,
  verifyPrivateReaderCleanup,
  parseStoredReaderSettings
} from './readerDatabase';

const { assertUsable, enqueue, transaction, subscribeToFreeze } = createSqliteExecutor(
  readerStorageRestartMessage,
  '本机资料事务无法确认，已停止修改。'
);
export const subscribeReaderStorageFreeze = subscribeToFreeze;
const keys = ['reader-data', 'reader-settings'];
type Backup = ReturnType<typeof parseReaderBackupJson>;
type Meta = NonNullable<Awaited<ReturnType<typeof readReaderMeta>>>;
type Replacement = { isCurrent: () => boolean; confirm: () => Promise<boolean> };
type Original = { records: string | null; settings: string | null };
type Import = { backup: Backup; approved?: Original; replacement?: Replacement };
let foreground: SQLiteDatabase | undefined;

async function bounded<T>(read: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('旧资料存储读取超时')), 3000);
  });
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function legacySettings(raw: string | null) {
  if (raw !== null)
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) return parsed;
    } catch {
      return;
    }
}

class NeedsReplacement extends Error {
  constructor(readonly original: Original) {
    super('旧资料损坏，需要确认替换。');
  }
}
function changed(): never {
  throw new Error('本机资料或恢复状态已变化，请重新确认。');
}

async function initialize(db: SQLiteDatabase, job?: Import) {
  const [records, settings] = await bounded(
    Promise.all([AsyncStorage.getItem('reader-data'), AsyncStorage.getItem('reader-settings')])
  );
  const { backup, approved, replacement } = job ?? {};
  if (approved && (approved.records !== records || approved.settings !== settings || !replacement?.isCurrent()))
    changed();

  let value: unknown = createEmptyReaderData();
  if (records !== null && !approved) {
    try {
      value = JSON.parse(records);
    } catch (error) {
      if (!replacement || !(error instanceof SyntaxError)) throw error;
      if (!backup?.hasFullRecordScope)
        throw new Error('替换损坏的本机资料需要完整备份，须包含收藏、关注、历史及各自的删除记录。');
      throw new NeedsReplacement({ records, settings });
    }
  }
  const snapshot = readStoredReaderSnapshot(value);
  const { data } = snapshot;
  const settingsValue = legacySettings(settings);
  data.settings = settingsValue
    ? sanitizeReaderSettings(settingsValue)
    : { ...data.settings, contentSources: createEmptyReaderData().settings.contentSources };
  const seed = backup ? mergeReaderData(snapshot, backup) : data;
  const writer = await ReaderTransaction.initialize(db, seed.settings);
  await writer.seed(seed);
  await writer.finish({ previousBytes: utf8ByteLength(JSON.stringify(data)) });
}

async function mergeBackup(db: SQLiteDatabase, current: Meta, backup: Backup, excluded: ReadonlySet<string>) {
  const writer = await ReaderTransaction.open(db, current);
  if (backup.kind === 'settings') {
    writer.setSettings(mergeReaderBackupSettings(parseStoredReaderSettings(current.settings), backup));
  } else {
    const snapshot = await readVerifiedSnapshot(db, current);
    for (const key of excluded) snapshot.privateTopicKeys.add(key);
    const merged = mergeReaderData(snapshot, backup, await readHistoryClears(db));
    await writer.writeSnapshot(merged, snapshot.rows);
  }
  await writer.finish({ previousBytes: current.bytes });
}

async function prepare(db: SQLiteDatabase, version: number, job?: Import) {
  const result = await transaction(db, true, async () => {
    const current = await readReaderMeta(db);
    if (!current) {
      if (foreground) changed();
      await initialize(db, job);
    } else {
      if (job?.approved) changed();
      const cleanup = current.status === 'cleanup_pending';
      const incoming = job?.backup;
      const excluded = new Set<string>();
      const upgrading = version < READER_DATABASE_VERSION;
      // A completed schema upgrade can still leave the old copy pending removal.
      if (cleanup && (upgrading || (incoming && incoming.kind !== 'settings'))) {
        const raw = await bounded(AsyncStorage.getItem('reader-data'));
        if (raw !== null) {
          try {
            for (const key of privateReaderTopicKeys(JSON.parse(raw))) excluded.add(key);
          } catch (error) {
            // A confirmed replacement can leave its malformed original pending cleanup.
            if (upgrading || !(error instanceof SyntaxError)) throw error;
          }
        }
      }
      if (upgrading) {
        const plan = await validatePrivateReaderCleanupInput(db, excluded);
        for (const key of plan.privateKeys) excluded.add(key);
        await removePrivateReaderRecords(db, plan);
        await verifyPrivateReaderCleanup(db, excluded);
      }
      if (incoming) {
        if (cleanup && incoming.kind === 'settings') await readVerifiedSnapshot(db);
        const meta = upgrading ? await readReaderMeta(db) : current;
        if (!meta) changed();
        await mergeBackup(db, meta, incoming, excluded);
      }
    }
    // Publish exactly the index produced by this commit. A failed projection aborts the import.
    const imported = job ? await readReaderBootstrap(db) : undefined;
    return { pending: current?.status !== 'ready', imported };
  });
  if (version < READER_DATABASE_VERSION) await scrub(db, version);
  if (!foreground && result.pending) await releaseLegacy(db);
  return { db, imported: result.imported };
}

async function scrub(db: SQLiteDatabase, version: number) {
  async function checkpoint() {
    const receipt = await db.getFirstAsync<{ busy: number }>('PRAGMA wal_checkpoint(TRUNCATE)');
    if (receipt?.busy !== 0) throw new Error('本机资料清理未完成，请重试。');
  }
  await checkpoint();
  await db.execAsync('VACUUM');
  await db.execAsync('PRAGMA user_version = ' + READER_DATABASE_VERSION);
  try {
    await checkpoint();
  } catch (error) {
    await db.execAsync('PRAGMA user_version = ' + version);
    throw error;
  }
}

async function releaseLegacy(db: SQLiteDatabase) {
  await transaction(db, false, () => readVerifiedSnapshot(db));
  const trace = createTrace('reader-data', 'migration-cleanup');
  try {
    await bounded(AsyncStorage.removeMany(keys));
    const remaining = await bounded(AsyncStorage.getAllKeys());
    if (keys.some((key) => remaining.includes(key))) throw new Error('旧资料清理未完成');
    await transaction(db, true, () => db.runAsync("UPDATE reader_meta SET status='ready' WHERE id=1"));
    finishDiagnosticTrace(trace, 'success');
  } catch (error) {
    finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
    assertUsable();
  }
}

async function closeReader(db: SQLiteDatabase, failure?: { error: unknown }) {
  try {
    await db.closeAsync();
  } catch (close) {
    if (!failure) throw close;
    throw new AggregateError([failure.error, close], '本机资料操作与关闭均失败');
  }
}

async function connect<T>(open: (db: SQLiteDatabase, version: number) => Promise<T>) {
  assertUsable();
  const db = await openDatabaseAsync('reader-data.db', { useNewConnection: true });
  try {
    const version = await sqliteUserVersion(db);
    if (version > READER_DATABASE_VERSION || version < 0) throw new Error('本机资料数据库版本不兼容，请升级应用。');
    await db.execAsync(SQLITE_PRAGMAS + ' PRAGMA secure_delete = ON;');
    if (!version) await db.execAsync(readerSchema);
    else
      await requireSqliteTables(
        db,
        ['reader_meta', 'reader_counts', 'reader_records', 'reader_deleted'],
        '本机资料表不完整'
      );
    return await open(db, version || READER_DATABASE_VERSION);
  } catch (error) {
    await closeReader(db, { error });
    throw error;
  }
}

// Foreground operations reach this function only at the head of the SQLite queue.
// A cold import shares the migration transaction so a failed merge cannot lose old privacy evidence.
async function database(job?: Import) {
  assertUsable();
  if (foreground) {
    if (job?.approved) changed();
    return job ? prepare(foreground, READER_DATABASE_VERSION, job) : { db: foreground, imported: undefined };
  }
  const trace = createTrace('reader-data', 'migrate');
  try {
    const result = await connect((db, version) => prepare(db, version, job));
    foreground = result.db;
    finishDiagnosticTrace(trace, 'success');
    return result;
  } catch (error) {
    finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(error) });
    throw error;
  }
}

function read<T>(query: (db: SQLiteDatabase) => Promise<T>) {
  return enqueue(async () => {
    const { db } = await database();
    return transaction(db, false, () => query(db));
  });
}
export function loadReaderState() {
  return read((db) => {
    recordStartupPhase('reader-read');
    return readReaderBootstrap(db);
  });
}
export function commitReaderCommand(command: ReaderCommand) {
  return enqueue(async () => {
    const { db } = await database();
    return transaction(db, true, async () => {
      const writer = await ReaderTransaction.open(db);
      await writer.apply(command);
      return writer.finish({ reserveForSettings: command.type !== 'settings' });
    });
  });
}
export function queryReaderPage(request: ReaderPageRequest) {
  return read((db) => readReaderPage(db, request));
}
export function queryReaderCategories(request: Pick<ReaderPageRequest, 'collection' | 'sources'>) {
  return read((db) => readReaderCategories(db, request));
}
export function readHistoryReplyBaseline(key: string) {
  return read(async (db): Promise<Pick<Topic, 'replyCount' | 'replyWatermark'> | undefined> => {
    const row = await db.getFirstAsync<{ value: string }>(
      "SELECT value FROM reader_records WHERE kind='history' AND key=?",
      key
    );
    if (!row) return;
    const { replyCount, replyWatermark } = JSON.parse(row.value).topic as Topic;
    return { replyCount, replyWatermark };
  });
}
export function exportReaderDataBackup() {
  return read(async (db) => exportReaderBackupJson((await readVerifiedSnapshot(db)).data));
}

export async function importReaderDataBackup(json: string, replacement?: Replacement) {
  const backup = parseReaderBackupJson(json);
  const apply = (approved?: Original) =>
    enqueue(async () => {
      const { imported } = await database({ backup, replacement, approved });
      return imported!;
    });
  try {
    return await apply();
  } catch (error) {
    if (!(error instanceof NeedsReplacement) || !replacement) throw error;
    if (!replacement.isCurrent()) changed();
    if (!(await replacement.confirm())) throw new ReaderBackupCanceledError();
    return apply(error.original);
  }
}

export async function withReaderSettings<T>(run: (read: () => Promise<ReaderSettings>) => Promise<T>) {
  let temporary: SQLiteDatabase | undefined;
  let failure: { error: unknown } | undefined;
  function explicit(settings: Record<string, unknown>) {
    return {
      ...sanitizeReaderSettings(settings),
      contentSources: normalizeContentSourcePreferences(settings.contentSources, false)
    };
  }
  try {
    return await run(() =>
      enqueue(async () => {
        assertUsable();
        const db = foreground ?? (temporary ??= await connect(async (db) => db));
        const row = await readReaderMeta(db);
        return row
          ? parseStoredReaderSettings(row.settings, explicit)
          : explicit(legacySettings(await bounded(AsyncStorage.getItem('reader-settings'))) ?? {});
      })
    );
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    // The worker's deadline can expire during open or a subsequent read.
    await enqueue(async () => {
      if (temporary) await closeReader(temporary, failure);
    });
  }
}
